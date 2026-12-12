import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { loadAgentConfig, REPO_ROOT } from '../../app/system-config.ts';
import { HarnessToolDefinition } from '../../engine/translator.ts';
import { ToolExecutionContext, ToolResult } from '../index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_SCRIPT = path.resolve(__dirname, 'bots_email_bridge.py');

// Shared Google Workspace settings (do not change per agent; not secrets)
const IMAP_HOST = 'imap.gmail.com';
const IMAP_PORT = 993;
const SMTP_HOST = 'smtp.gmail.com';
const SMTP_PORT = 587;
const IMAP_FOLDER = 'INBOX';

export const schema: HarnessToolDefinition = {
    name: 'bots_email',
    description: 'Read and send email strictly scoped to THIS agent\'s Google Workspace alias using EMAIL_LOGIN, EMAIL_APP_PASSWORD, and EMAIL_ALIAS from this agent\'s key file. For Axxanoid Studios CRM leads, use axxanoid_remote (send_lead_email) so Laravel keeps open/click tracking.',
    type: 'tool',
    parameters: {
        action: {
            type: 'string',
            description: 'One of: list_unread | search_inbox | read_email | mark_read | send_email',
            required: true
        },
        query: {
            type: 'string',
            description: 'Optional subject/keyword filter for search_inbox.',
            required: false
        },
        limit: {
            type: 'number',
            description: 'Max messages to return for list_unread/search_inbox (default: 10, max: 25).',
            required: false
        },
        uid: {
            type: 'string',
            description: 'IMAP message UID (required for read_email and mark_read).',
            required: false
        },
        to: {
            type: 'string',
            description: 'Recipient email address (required for send_email).',
            required: false
        },
        subject: {
            type: 'string',
            description: 'Email subject line (required for send_email).',
            required: false
        },
        body: {
            type: 'string',
            description: 'Plain-text email body (required for send_email).',
            required: false
        },
        reply_to_message_id: {
            type: 'string',
            description: 'Optional Message-ID header to thread a reply properly.',
            required: false
        }
    },
    handler_type: 'python_sandbox'
};

export async function execute(
    payload: Record<string, any>,
    context?: ToolExecutionContext
): Promise<ToolResult> {
    const agentId = (context?.agentId || '').toLowerCase();
    if (!agentId || !context) {
        return {
            success: false,
            output: '',
            error: 'bots_email requires an active agent execution context.'
        };
    }

    const loginEmail = context.getAgentKey('EMAIL_LOGIN');
    const appPassword = context.getAgentKey('EMAIL_APP_PASSWORD');
    const agentCfg = loadAgentConfig(agentId);
    const aliasEmail = context.getAgentKey('EMAIL_ALIAS') || String(agentCfg?.agent_email || '').trim();

    if (!loginEmail || !appPassword || !aliasEmail) {
        return {
            success: false,
            output: '',
            error: `Missing EMAIL_LOGIN, EMAIL_APP_PASSWORD, or EMAIL_ALIAS in agents/${agentId}/keys/keys.env (or keys.json).`
        };
    }

    const displayName = String(agentCfg?.display_name || agentId.toUpperCase());
    const venvPython = path.resolve(REPO_ROOT, 'axx_env/bin/python');
    const pythonExec = fs.existsSync(venvPython) ? venvPython : 'python3';

    const bridgeInput = {
        config: {
            imap_host: IMAP_HOST,
            imap_port: IMAP_PORT,
            smtp_host: SMTP_HOST,
            smtp_port: SMTP_PORT,
            login_email: loginEmail,
            app_password: appPassword,
            alias_email: aliasEmail,
            display_name: displayName,
            imap_folder: IMAP_FOLDER
        },
        request: payload
    };

    const proc = spawnSync(pythonExec, [BRIDGE_SCRIPT], {
        input: JSON.stringify(bridgeInput),
        encoding: 'utf-8',
        timeout: 30000
    });

    if (proc.error) {
        return {
            success: false,
            output: '',
            error: `bots_email bridge execution error: ${proc.error.message}`
        };
    }

    const stdout = (proc.stdout || '').trim();
    const stderr = (proc.stderr || '').trim();

    try {
        const parsed = JSON.parse(stdout);
        return {
            success: Boolean(parsed.success),
            output: parsed.output ? String(parsed.output) : '',
            error: parsed.error ? String(parsed.error) : undefined
        };
    } catch {
        return {
            success: false,
            output: '',
            error: `bots_email bridge returned non-JSON output (exit ${proc.status}): ${stderr || stdout}`
        };
    }
}
