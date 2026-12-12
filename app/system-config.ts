import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const CONTROL_FILE = path.resolve(REPO_ROOT, 'configs/system_control.json');
export const AGENTS_DIR = path.resolve(REPO_ROOT, 'agents');

export interface EngineConfig {
    port: number;
    llama_engine_url: string;
    harness_api_url: string;
}

export function readSystemControl(): Record<string, any> {
    if (!fs.existsSync(CONTROL_FILE)) return {};
    try {
        return JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    } catch {
        return {};
    }
}

export function getEngineConfig(): EngineConfig {
    const engine = readSystemControl().engine || {};
    const port = Number(engine.port || 4000);
    return {
        port,
        llama_engine_url: String(engine.llama_engine_url || 'http://127.0.0.1:8080').replace(/\/+$/, ''),
        harness_api_url: String(engine.harness_api_url || `http://127.0.0.1:${port}`).replace(/\/+$/, '')
    };
}

export function loadAgentConfig(agentId: string): Record<string, any> | null {
    const safeId = agentId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!safeId) return null;
    const cfgPath = path.join(AGENTS_DIR, safeId, 'config.json');
    if (!fs.existsSync(cfgPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    } catch {
        return null;
    }
}

function parseEnvFile(content: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.includes('=')) continue;
        const eqIdx = line.indexOf('=');
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key) out[key] = val;
    }
    return out;
}

/**
 * Universal per-agent key loader.
 * Reads agents/<agentId>/keys/keys.env and/or agents/<agentId>/keys/keys.json.
 */
export function getAgentKeys(agentId: string): Record<string, string> {
    const safeId = agentId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!safeId) return {};
    const keysDir = path.join(AGENTS_DIR, safeId, 'keys');
    const keys: Record<string, string> = {};

    const envPath = path.join(keysDir, 'keys.env');
    if (fs.existsSync(envPath)) {
        try {
            Object.assign(keys, parseEnvFile(fs.readFileSync(envPath, 'utf-8')));
        } catch {
            // ignore malformed env
        }
    }

    const jsonPath = path.join(keysDir, 'keys.json');
    if (fs.existsSync(jsonPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
            if (parsed && typeof parsed === 'object') {
                for (const [k, v] of Object.entries(parsed)) {
                    if (v !== undefined && v !== null) keys[k] = String(v);
                }
            }
        } catch {
            // ignore malformed json
        }
    }

    return keys;
}

export function getAgentKey(agentId: string, keyName: string): string | undefined {
    const val = getAgentKeys(agentId)[keyName];
    return val !== undefined && val !== '' ? val : undefined;
}
