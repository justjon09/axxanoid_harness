import { HarnessToolDefinition } from '../../engine/translator.ts';

export interface ToolResult {
    success: boolean;
    output: string;
    error?: string;
}

export const schema: HarnessToolDefinition = {
    name: 'axxanoid_remote',
    description: 'Interact with the Axxanoid Studios remote backend (/api/remote/*) to poll agent task-leads, fetch all inbound Contact.jsx leads, post internal notes, update lead/task status, or send tracked client emails.',
    type: 'tool',
    parameters: {
        action: {
            type: 'string',
            description: 'One of: list_task_leads | list_leads | post_note | update_status | send_email',
            required: true
        },
        lead_id: {
            type: 'string',
            description: 'Required for post_note, update_status, and send_email.',
            required: false
        },
        status: {
            type: 'string',
            description: 'Optional status filter (for list_task_leads/list_leads) or new status value (for update_status, e.g. in_progress, awaiting_review, completed, replied).',
            required: false
        },
        note: {
            type: 'string',
            description: 'Note content for post_note.',
            required: false
        },
        subject: {
            type: 'string',
            description: 'Email subject for send_email.',
            required: false
        },
        body: {
            type: 'string',
            description: 'Email body text for send_email.',
            required: false
        }
    },
    handler_type: 'typescript'
};

function getConfig() {
    const baseUrl = (process.env.AXXANOID_STUDIO_API_BASE || '').replace(/\/+$/, '');
    const apiKey = process.env.AXXANOID_REMOTE_API_KEY || '';
    return { baseUrl, apiKey };
}

export async function execute(payload: Record<string, any>): Promise<ToolResult> {
    const { baseUrl, apiKey } = getConfig();
    if (!baseUrl) {
        return {
            success: false,
            output: '',
            error: 'AXXANOID_STUDIO_API_BASE is not configured in .env. Set it (e.g., https://axxanoidstudios.com) before calling axxanoid_remote.'
        };
    }

    const action = String(payload?.action || '').trim();
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };
    if (apiKey) {
        headers['X-API-Key'] = apiKey;
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

    let endpoint = '';
    let method = 'GET';
    let bodyObj: Record<string, any> | undefined;

    if (action === 'list_task_leads') {
        const qs = payload.status ? `?status=${encodeURIComponent(payload.status)}` : '';
        endpoint = `${baseUrl}/api/remote/task-leads${qs}`;
        method = 'GET';
    } else if (action === 'list_leads') {
        const qs = payload.status ? `?status=${encodeURIComponent(payload.status)}` : '';
        endpoint = `${baseUrl}/api/remote/leads${qs}`;
        method = 'GET';
    } else if (action === 'post_note') {
        if (!payload.lead_id || !payload.note) {
            return { success: false, output: '', error: 'post_note requires both "lead_id" and "note".' };
        }
        endpoint = `${baseUrl}/api/remote/leads/${encodeURIComponent(payload.lead_id)}/notes`;
        method = 'POST';
        bodyObj = { note: payload.note, author: 'axxbot-local-m4' };
    } else if (action === 'update_status') {
        if (!payload.lead_id || !payload.status) {
            return { success: false, output: '', error: 'update_status requires both "lead_id" and "status".' };
        }
        endpoint = `${baseUrl}/api/remote/leads/${encodeURIComponent(payload.lead_id)}/status`;
        method = 'PATCH';
        bodyObj = { status: payload.status };
    } else if (action === 'send_email') {
        if (!payload.lead_id || !payload.subject || !payload.body) {
            return { success: false, output: '', error: 'send_email requires "lead_id", "subject", and "body".' };
        }
        endpoint = `${baseUrl}/api/remote/leads/${encodeURIComponent(payload.lead_id)}/email`;
        method = 'POST';
        bodyObj = { subject: payload.subject, body: payload.body, tracked: true };
    } else {
        return {
            success: false,
            output: '',
            error: `Unknown action "${action}". Valid actions: list_task_leads, list_leads, post_note, update_status, send_email.`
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
            return {
                success: false,
                output: '',
                error: `Remote API HTTP ${res.status} (${method} ${endpoint}): ${text.slice(0, 400)}`
            };
        }

        return {
            success: true,
            output: text.slice(0, 10000)
        };
    } catch (err: any) {
        return {
            success: false,
            output: '',
            error: `Remote API request failed (${endpoint}): ${err.message || String(err)}`
        };
    }
}
