import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { REPO_ROOT } from '../../app/system-config.ts';
import { HarnessToolDefinition } from '../../engine/translator.ts';
import { ToolExecutionContext, ToolResult } from '../index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HELPER_SCRIPT = path.resolve(__dirname, 'nav_sitemap_diff.py');

export const schema: HarnessToolDefinition = {
    name: 'nav_sitemap_diff',
    description: 'Run a deterministic Desktop & Mobile Navigation vs. Sitemap.xml URL comparison for a website (up to 50 nav routes). Use this tool whenever a task or lead asks to compare navigation links against sitemap.xml. Returns a verified side-by-side comparison table and optionally saves lead_<id>_audit.md in this agent\'s workspace.',
    type: 'tool',
    parameters: {
        url: {
            type: 'string',
            description: 'Target website URL or domain (e.g., https://death-clock.org or death-clock.org).',
            required: true
        },
        max_nav_pages: {
            type: 'number',
            description: 'Maximum internal navigation routes to compare (default: 50, max: 100).',
            required: false
        },
        lead_id: {
            type: 'string',
            description: 'Optional lead ID (e.g., "18") to save the audit report as lead_<id>_audit.md in this agent\'s workspace.',
            required: false
        }
    },
    handler_type: 'python_sandbox'
};

export async function execute(
    payload: Record<string, any>,
    context?: ToolExecutionContext
): Promise<ToolResult> {
    const rawUrl = String(payload?.url || '').trim();
    if (!rawUrl) {
        return { success: false, output: '', error: 'nav_sitemap_diff requires "url".' };
    }

    const agentId = (context?.agentId || 'axxbot').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const maxNavPages = Math.min(Math.max(Number(payload?.max_nav_pages) || 50, 1), 100);
    const leadId = payload?.lead_id !== undefined && payload?.lead_id !== null
        ? String(payload.lead_id).replace(/[^a-zA-Z0-9_-]/g, '')
        : '';

    let savePath = '';
    if (leadId) {
        const agentWorkspace = path.resolve(REPO_ROOT, 'workspaces/agents', agentId);
        fs.mkdirSync(agentWorkspace, { recursive: true });
        savePath = path.join(agentWorkspace, `lead_${leadId}_audit.md`);
    }

    const venvPython = path.resolve(REPO_ROOT, 'axx_env/bin/python');
    const pythonExec = fs.existsSync(venvPython) ? venvPython : 'python3';

    const helperInput = {
        url: rawUrl,
        max_nav_pages: maxNavPages,
        save_path: savePath
    };

    const proc = spawnSync(pythonExec, [HELPER_SCRIPT], {
        input: JSON.stringify(helperInput),
        encoding: 'utf-8',
        timeout: 45000
    });

    if (proc.error) {
        return {
            success: false,
            output: '',
            error: `nav_sitemap_diff helper error: ${proc.error.message}`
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
            error: `nav_sitemap_diff returned non-JSON output (exit ${proc.status}): ${stderr || stdout}`
        };
    }
}
