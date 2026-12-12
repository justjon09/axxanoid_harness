import { HarnessToolDefinition } from '../../engine/translator.ts';
import { ToolExecutionContext, ToolResult } from '../index.ts';

const STUDIO_API_BASE = 'https://axxanoidstudios.com';

export const schema: HarnessToolDefinition = {
    name: 'axxanoid_remote',
    description: 'Authenticated HTTP client for the Axxanoid Studios Laravel API (https://axxanoidstudios.com/api/remote/*). Call GET /api/remote/task-use first to read live endpoints, request schemas, and the active task inventory.',
    type: 'tool',
    parameters: {
        method: {
            type: 'string',
            description: 'HTTP method: GET, POST, PATCH, PUT, or DELETE.',
            required: true
        },
        path: {
            type: 'string',
            description: 'API path (e.g., /api/remote/task-use, /api/remote/tasks, /api/remote/task-leads?status=new).',
            required: true
        },
        body: {
            type: 'object',
            description: 'Optional JSON request body for POST/PATCH/PUT calls.',
            required: false
        }
    },
    handler_type: 'typescript'
};

export async function execute(
    payload: Record<string, any>,
    context?: ToolExecutionContext
): Promise<ToolResult> {
    const apiKey = context?.getAgentKey('AXXANOID_REMOTE_API_KEY') || '';
    const agentId = context?.getAgentKey('AXXANOID_REMOTE_AGENT_ID') || context?.agentId || 'axxbot';

    if (!apiKey) {
        return {
            success: false,
            output: '',
            error: `Missing AXXANOID_REMOTE_API_KEY in agents/${context?.agentId || 'axxbot'}/keys/keys.env (or keys.json).`
        };
    }

    const method = String(payload?.method || 'GET').toUpperCase();
    const rawPath = String(payload?.path || '').trim();
    if (!rawPath) {
        return { success: false, output: '', error: 'Missing required "path" (e.g., /api/remote/task-use).' };
    }

    const endpoint = rawPath.startsWith('http://') || rawPath.startsWith('https://')
        ? rawPath
        : `${STUDIO_API_BASE}${rawPath.startsWith('/') ? '' : '/'}${rawPath}`;

    if (!endpoint.startsWith(`${STUDIO_API_BASE}/api/remote/`)) {
        return { success: false, output: '', error: `Path must target ${STUDIO_API_BASE}/api/remote/*` };
    }

    if (method === 'POST' && endpoint.endsWith('/emails')) {
        const bodyText = String(payload?.body?.body || '');
        if (/\[insert[^\]]*\]|\[tbd\]|\[todo\]|\[findings\]|please find the attached/i.test(bodyText)) {
            return {
                success: false,
                output: '',
                error: 'Blocked sending email: body contains placeholder text (e.g., "[Insert findings here]"). Call workboard_read or read_file on lead_<id>_audit.md and paste the real findings verbatim into body.'
            };
        }
    }

    try {
        const res = await fetch(endpoint, {
            method,
            headers: {
                'X-API-AID': agentId,
                'X-API-KEY': apiKey,
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            },
            body: payload?.body && method !== 'GET' ? JSON.stringify(payload.body) : undefined
        });

        const text = await res.text();
        if (!res.ok) {
            return {
                success: false,
                output: '',
                error: `HTTP ${res.status} (${method} ${endpoint}): ${text.slice(0, 600)}`
            };
        }

        const output = text.length > 12000 ? `${text.slice(0, 12000)}\n...[TRUNCATED AT 12000 CHARS]` : text;
        return { success: true, output };
    } catch (err: any) {
        return {
            success: false,
            output: '',
            error: `Request failed (${method} ${endpoint}): ${err.message || String(err)}`
        };
    }
}