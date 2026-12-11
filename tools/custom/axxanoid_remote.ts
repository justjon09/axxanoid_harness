import { getEngineConfig, loadAgentKeyFile } from '../../app/system-config.ts';
import { HarnessToolDefinition } from '../../engine/translator.ts';
import { ToolExecutionContext, ToolResult } from '../index.ts';

const VALID_LEAD_STATUSES = ['new', 'reviewed', 'dispatched', 'closed'] as const;

interface StudioRemoteKeyFile {
    api_base?: string;
    agent_id?: string;
    api_key?: string;
}

export const schema: HarnessToolDefinition = {
    name: 'axxanoid_remote',
    description: 'Interact with the Axxanoid Studios Laravel backend (/api/remote/*) using per-agent credentials from agents/<agent>/keys/studio_remote.json (X-API-AID + X-API-KEY). Use this for Axxanoid Studios CRM task leads, notes, status updates, and click/open-tracked client emails.',
    type: 'tool',
    parameters: {
        action: {
            type: 'string',
            description: 'One of: get_task_use | get_task | create_or_update_task | list_task_leads | list_leads | update_lead_status | add_lead_note | send_lead_email',
            required: true
        },
        lead_id: {
            type: 'string',
            description: 'Lead ID (required for update_lead_status, add_lead_note, send_lead_email).',
            required: false
        },
        slug: {
            type: 'string',
            description: 'Task slug (required for get_task; optional for create_or_update_task).',
            required: false
        },
        task_slug: {
            type: 'string',
            description: 'Optional task_slug filter for list_task_leads.',
            required: false
        },
        status: {
            type: 'string',
            description: 'Filter for list_task_leads/list_leads (new|reviewed|dispatched|closed|all) OR new status for update_lead_status (new|reviewed|dispatched|closed).',
            required: false
        },
        note: {
            type: 'string',
            description: 'Internal note text for add_lead_note (max 5000 chars).',
            required: false
        },
        author_name: {
            type: 'string',
            description: 'Optional author_name for add_lead_note (max 100 chars, defaults to AxxBot).',
            required: false
        },
        subject: {
            type: 'string',
            description: 'Email subject for send_lead_email (max 255 chars).',
            required: false
        },
        body: {
            type: 'string',
            description: 'Email body for send_lead_email (http/https links auto-wrapped for click tracking + open pixel).',
            required: false
        },
        title: {
            type: 'string',
            description: 'Task title for create_or_update_task (max 255 chars).',
            required: false
        },
        is_published: {
            type: 'boolean',
            description: 'Optional publish flag for create_or_update_task (defaults to true).',
            required: false
        },
        data: {
            type: 'object',
            description: 'Task data object for create_or_update_task (data.agent_id defaults to X-API-AID).',
            required: false
        }
    },
    handler_type: 'typescript'
};

function resolveCredentials(callerAgentId?: string) {
    const agentFolder = (callerAgentId || 'axxbot').toLowerCase();
    const engine = getEngineConfig();
    const keyFile = loadAgentKeyFile<StudioRemoteKeyFile>(agentFolder, 'studio_remote');

    const baseUrl = String(keyFile?.api_base || engine.studio_api_base || '').replace(/\/+$/, '');
    const agentId = String(keyFile?.agent_id || process.env.AXXANOID_REMOTE_AGENT_ID || agentFolder);
    const apiKey = String(keyFile?.api_key || process.env.AXXANOID_REMOTE_API_KEY || '');

    return { agentFolder, baseUrl, agentId, apiKey };
}

export async function execute(
    payload: Record<string, any>,
    context?: ToolExecutionContext
): Promise<ToolResult> {
    const { agentFolder, baseUrl, agentId, apiKey } = resolveCredentials(context?.agentId);
    if (!baseUrl) {
        return {
            success: false,
            output: '',
            error: `studio_api_base is not configured in configs/system_control.json (engine.studio_api_base) or agents/${agentFolder}/keys/studio_remote.json.`
        };
    }
    if (!apiKey) {
        return {
            success: false,
            output: '',
            error: `Missing api_key. Create agents/${agentFolder}/keys/studio_remote.json with {"agent_id": "...", "api_key": "..."} (see configs/templates/keys/studio_remote.example.json).`
        };
    }

    const action = String(payload?.action || '').trim();
    const headers: Record<string, string> = {
        'X-API-AID': agentId,
        'X-API-KEY': apiKey,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
    };

    let endpoint = '';
    let method = 'GET';
    let bodyObj: Record<string, any> | undefined;

    switch (action) {
        case 'get_task_use': {
            endpoint = `${baseUrl}/api/remote/task-use`;
            method = 'GET';
            break;
        }
        case 'get_task': {
            if (!payload.slug) {
                return { success: false, output: '', error: 'get_task requires "slug".' };
            }
            endpoint = `${baseUrl}/api/remote/tasks/${encodeURIComponent(String(payload.slug))}`;
            method = 'GET';
            break;
        }
        case 'create_or_update_task': {
            if (!payload.title || !payload.data || typeof payload.data !== 'object') {
                return { success: false, output: '', error: 'create_or_update_task requires "title" (string) and "data" (object).' };
            }
            endpoint = `${baseUrl}/api/remote/tasks`;
            method = 'POST';
            bodyObj = {
                title: String(payload.title).slice(0, 255),
                ...(payload.slug ? { slug: String(payload.slug).slice(0, 255) } : {}),
                is_published: payload.is_published !== undefined ? Boolean(payload.is_published) : true,
                data: {
                    agent_id: agentId,
                    ...payload.data
                }
            };
            break;
        }
        case 'list_task_leads': {
            const params = new URLSearchParams();
            if (payload.status) params.set('status', String(payload.status));
            if (payload.task_slug) params.set('task_slug', String(payload.task_slug));
            const qs = params.toString() ? `?${params.toString()}` : '';
            endpoint = `${baseUrl}/api/remote/task-leads${qs}`;
            method = 'GET';
            break;
        }
        case 'list_leads': {
            const params = new URLSearchParams();
            if (payload.status) params.set('status', String(payload.status));
            const qs = params.toString() ? `?${params.toString()}` : '';
            endpoint = `${baseUrl}/api/remote/leads${qs}`;
            method = 'GET';
            break;
        }
        case 'update_lead_status': {
            const status = String(payload.status || '').toLowerCase();
            if (!payload.lead_id || !VALID_LEAD_STATUSES.includes(status as any)) {
                return {
                    success: false,
                    output: '',
                    error: `update_lead_status requires "lead_id" and "status" in: ${VALID_LEAD_STATUSES.join(', ')}.`
                };
            }
            endpoint = `${baseUrl}/api/remote/task-leads/${encodeURIComponent(String(payload.lead_id))}`;
            method = 'PATCH';
            bodyObj = { status };
            break;
        }
        case 'add_lead_note': {
            if (!payload.lead_id || !payload.note) {
                return { success: false, output: '', error: 'add_lead_note requires "lead_id" and "note".' };
            }
            endpoint = `${baseUrl}/api/remote/task-leads/${encodeURIComponent(String(payload.lead_id))}/notes`;
            method = 'POST';
            bodyObj = {
                note: String(payload.note).slice(0, 5000),
                author_name: String(payload.author_name || 'AxxBot').slice(0, 100)
            };
            break;
        }
        case 'send_lead_email': {
            if (!payload.lead_id || !payload.subject || !payload.body) {
                return { success: false, output: '', error: 'send_lead_email requires "lead_id", "subject", and "body".' };
            }
            endpoint = `${baseUrl}/api/remote/task-leads/${encodeURIComponent(String(payload.lead_id))}/emails`;
            method = 'POST';
            bodyObj = {
                subject: String(payload.subject).slice(0, 255),
                body: String(payload.body)
            };
            break;
        }
        default:
            return {
                success: false,
                output: '',
                error: `Unknown action "${action}". Valid actions: get_task_use, get_task, create_or_update_task, list_task_leads, list_leads, update_lead_status, add_lead_note, send_lead_email.`
            };
    }

    try {
        const res = await fetch(endpoint, {
            method,
            headers,
            body: bodyObj ? JSON.stringify(bodyObj) : undefined
        });

        const text = await res.text();
        if (!res.ok) {
            const hint = action === 'list_leads' && res.status === 404
                ? ' (Mount GET /api/remote/leads on Laravel alongside /api/remote/task-leads to inspect all Contact.jsx leads.)'
                : '';
            return {
                success: false,
                output: '',
                error: `Remote API HTTP ${res.status} (${method} ${endpoint}): ${text.slice(0, 400)}${hint}`
            };
        }

        const maxChars = action === 'get_task_use' ? 11000 : 9500;
        const output = text.length > maxChars
            ? `${text.slice(0, maxChars)}\n...[TRUNCATED AT ${maxChars} CHARS]`
            : text;

        return { success: true, output };
    } catch (err: any) {
        return {
            success: false,
            output: '',
            error: `Remote API request failed (${endpoint}): ${err.message || String(err)}`
        };
    }
}
