import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { loadAgentConfig, loadAgentKeyFile, REPO_ROOT } from '../../app/system-config.ts';
import { HarnessToolDefinition } from '../../engine/translator.ts';
import { ToolExecutionContext, ToolResult } from '../index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_SCRIPT = path.resolve(__dirname, 'bots_email_bridge.py');

interface BotEmailKeyFile {
    imap_host?: string;
    imap_port?: number;
    smtp_host?: string;
    smtp_port?: number;
    login_email?: string;
    app_password?: string;
    alias_email?: string;
    imap_folder?: string;
}

export const schema: HarnessToolDefinition = {
    name: 'bots_email',
    description: 'Read and send email strictly scoped to THIS agent\'s dedicated Google Workspace alias (loaded from agents/<agent>/keys/email.json). Cannot access other bots or personal mail. For Axxanoid Studios CRM task leads, prefer axxanoid_remote (send_lead_email) so Laravel tracks opens/clicks.',
    type: 'tool',
    parameters: {
        action: {
            type: 'string',
            description: 'One of: list_unread | search_inbox | read_email | send_email',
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
            description: 'IMAP message UID (required for read_email).',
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
    if (!agentId) {
        return {
            success: false,
            output: '',
            error: 'bots_email requires an active agent execution context (agentId).'
        };
    }

    const agentCfg = loadAgentConfig(agentId);
    const keyFile = loadAgentKeyFile<BotEmailKeyFile>(agentId, 'email');

    if (!keyFile || !keyFile.login_email || !keyFile.app_password) {
        return {
            success: false,
            output: '',
            error: `Email credentials not found for '${agentId}'. Create agents/${agentId}/keys/email.json (see configs/templates/keys/email.example.json).`
        };
    }

    const aliasEmail = String(keyFile.alias_email || agentCfg?.agent_email || '').trim();
    if (!aliasEmail) {
        return {
            success: false,
            output: '',
            error: `Missing alias_email in agents/${agentId}/keys/email.json or agent_email in agents/${agentId}/config.json.`
        };
    }

    const displayName = String(agentCfg?.display_name || agentId.toUpperCase());
    const venvPython = path.resolve(REPO_ROOT, 'axx_env/bin/python');
    const pythonExec = fs.existsSync(venvPython) ? venvPython : 'python3';

    const bridgeInput = {
        config: {
            imap_host: keyFile.imap_host || 'imap.gmail.com',
            imap_port: Number(keyFile.imap_port || 993),
            smtp_host: keyFile.smtp_host || 'smtp.gmail.com',
            smtp_port: Number(keyFile.smtp_port || 587),
            login_email: keyFile.login_email,
            app_password: keyFile.app_password,
            alias_email: aliasEmail,
            display_name: displayName,
            imap_folder: keyFile.imap_folder || 'INBOX'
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
