import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { broadcastUpdate } from '../web/ws-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_ROOT = path.resolve(__dirname, '../../');
const CONTROL_FILE = path.resolve(REPO_ROOT, 'configs/system_control.json');
const DB_PATH = path.resolve(REPO_ROOT, 'memory.db');
const activeIntervals = new Map<string, NodeJS.Timeout>();

export type CronMode = 'raw' | 'workboard_stage';

export function syncCrons() {
    if (!fs.existsSync(CONTROL_FILE)) return;

    const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    const crons = config.crons || {};

    // Clear intervals for crons that were removed or disabled
    for (const [existingId, timer] of activeIntervals.entries()) {
        if (!crons[existingId] || !crons[existingId].enabled) {
            clearInterval(timer);
            activeIntervals.delete(existingId);
        }
    }

    for (const [cronId, data] of Object.entries<any>(crons)) {
        // Clear existing interval to reset state
        if (activeIntervals.has(cronId)) {
            clearInterval(activeIntervals.get(cronId));
            activeIntervals.delete(cronId);
        }

        if (data.enabled) {
            const mode: CronMode = data.mode === 'workboard_stage' ? 'workboard_stage' : 'raw';
            const timer = setInterval(
                () => runCronScript(cronId, data.script, Boolean(data.debug), mode),
                data.interval_ms
            );
            activeIntervals.set(cronId, timer);
            console.log(`>>> [CRON] Mounted and active: ${cronId} [${mode}] (${data.interval_ms}ms)`);
        }
    }
}

async function runCronScript(
    cronId: string,
    scriptPath: string,
    debugMode: boolean = false,
    mode: CronMode = 'raw'
) {
    const absolutePath = path.resolve(REPO_ROOT, scriptPath);
    const venvPython = path.resolve(REPO_ROOT, 'axx_env/bin/python');
    const pythonExec = fs.existsSync(venvPython) ? venvPython : 'python3';

    if (!fs.existsSync(absolutePath)) {
        console.warn(`>>> [CRON ERROR] Script not found: ${absolutePath}`);
        broadcastUpdate('telemetry_log', `[CRON ERROR] Script not found for '${cronId}': ${scriptPath}`);
        return;
    }

    broadcastUpdate('telemetry_log', `[CRON] Executing pipeline '${cronId}' (mode=${mode})`);

    const port = process.env.PORT || '8000';
    const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        CRON_ID: cronId,
        CRON_MODE: mode,
        HARNESS_ROOT: REPO_ROOT,
        HARNESS_DB_PATH: DB_PATH,
        HARNESS_API_URL: process.env.HARNESS_API_URL || `http://127.0.0.1:${port}`,
        LLAMA_ENGINE_URL: process.env.LLAMA_ENGINE_URL || 'http://127.0.0.1:8080',
        PYTHONUNBUFFERED: '1'
    };

    // Spawn completely detached from the Node event loop
    const child = spawn(pythonExec, [absolutePath], {
        detached: true,
        cwd: path.dirname(absolutePath),
        env: childEnv
    });

    child.stdout.on('data', (data) => {
        const out = data.toString().trim();
        if (out) {
            console.log(`[${cronId}] ${out}`);
            if (debugMode) broadcastUpdate('telemetry_log', `[${cronId}] ${out}`);
        }
    });

    child.stderr.on('data', (data) => {
        const errOut = data.toString().trim();
        if (errOut) {
            console.error(`[${cronId} ERROR] ${errOut}`);
            if (debugMode) broadcastUpdate('telemetry_log', `[${cronId} ERROR] ${errOut}`);
        }
    });

    child.on('exit', (code) => {
        if (code !== 0) {
            broadcastUpdate('telemetry_log', `[CRON ERROR] '${cronId}' exited with code ${code}`);
        } else if (debugMode) {
            broadcastUpdate('telemetry_log', `[CRON] '${cronId}' completed cleanly.`);
        }
    });

    child.unref();
}

export async function forceRunCron(cronId: string) {
    if (!fs.existsSync(CONTROL_FILE)) return false;

    const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    if (config.crons && config.crons[cronId]) {
        const entry = config.crons[cronId];
        const mode: CronMode = entry.mode === 'workboard_stage' ? 'workboard_stage' : 'raw';
        await runCronScript(cronId, entry.script, Boolean(entry.debug), mode);
        return true;
    }
    return false;
}