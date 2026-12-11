import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const CONTROL_FILE = path.resolve(REPO_ROOT, 'configs/system_control.json');
export const AGENTS_DIR = path.resolve(REPO_ROOT, 'agents');

export interface EngineSettings {
    port: number;
    llama_engine_url: string;
    harness_api_url: string;
    studio_api_base: string;
    studio_poll_all_leads: boolean;
}

const DEFAULT_ENGINE: EngineSettings = {
    port: 4000,
    llama_engine_url: 'http://127.0.0.1:8080',
    harness_api_url: 'http://127.0.0.1:4000',
    studio_api_base: 'https://axxanoidstudios.com',
    studio_poll_all_leads: true
};

export function readSystemControl(): Record<string, any> {
    if (!fs.existsSync(CONTROL_FILE)) return {};
    try {
        return JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    } catch {
        return {};
    }
}

export function getEngineConfig(): EngineSettings {
    const ctrl = readSystemControl();
    const eng = ctrl.engine || {};
    const port = Number(process.env.PORT || eng.port || DEFAULT_ENGINE.port);
    return {
        port,
        llama_engine_url: String(process.env.LLAMA_ENGINE_URL || eng.llama_engine_url || DEFAULT_ENGINE.llama_engine_url).replace(/\/+$/, ''),
        harness_api_url: String(process.env.HARNESS_API_URL || eng.harness_api_url || `http://127.0.0.1:${port}`).replace(/\/+$/, ''),
        studio_api_base: String(process.env.AXXANOID_STUDIO_API_BASE || eng.studio_api_base || DEFAULT_ENGINE.studio_api_base).replace(/\/+$/, ''),
        studio_poll_all_leads: eng.studio_poll_all_leads !== undefined ? Boolean(eng.studio_poll_all_leads) : DEFAULT_ENGINE.studio_poll_all_leads
    };
}

/**
 * Loads a git-ignored per-agent key JSON file from agents/<agentId>/keys/<keyName>.json
 */
export function loadAgentKeyFile<T = Record<string, any>>(agentId: string, keyName: string): T | null {
    const cleanAgent = agentId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const cleanKey = keyName.replace(/\.json$/i, '').replace(/[^a-z0-9_-]/gi, '');
    const keyPath = path.join(AGENTS_DIR, cleanAgent, 'keys', `${cleanKey}.json`);
    if (!fs.existsSync(keyPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(keyPath, 'utf-8')) as T;
    } catch {
        return null;
    }
}

export function loadAgentConfig(agentId: string): Record<string, any> | null {
    const cleanAgent = agentId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const cfgPath = path.join(AGENTS_DIR, cleanAgent, 'config.json');
    if (!fs.existsSync(cfgPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    } catch {
        return null;
    }
}
