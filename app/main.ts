import cors from 'cors';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { runHeartbeat } from './daemon-control.ts';
import { getEngineConfig } from './system-config.ts';
import { initChatSchema, initWorkboardSchema } from './database.ts';
import { isChatTurnActive } from './engine-lock.ts';
import { runOrchestratorPulse } from './orchestrator.ts';
import { restRouter } from '../api/router.ts';
import { initWebSocketServer } from '../channels/web/ws-server.ts';
import { initializeSkillEngine } from '../skills/index.ts';
import { initializeToolEngine } from '../tools/index.ts';
import { syncCrons } from '../channels/cron/manager.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Scaffold the directory structure automatically
const sharedDir = path.resolve(__dirname, '../workspaces/shared');
const agentsDir = path.resolve(__dirname, '../workspaces/agents');
if (!fs.existsSync(sharedDir)) fs.mkdirSync(sharedDir, { recursive: true });
if (!fs.existsSync(agentsDir)) fs.mkdirSync(agentsDir, { recursive: true });

// Lock the OS process to the shared factory floor
process.chdir(sharedDir);

const app = express();
const PORT = getEngineConfig().port;

// Critical: Allow the local UI to communicate with this backend
app.use(cors({
    origin: '*', // Lock down to localhost if exposed beyond loopback
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['*'],
    credentials: true
}));

app.use(express.json());

// Serve the static frontend dashboard
app.use(express.static(path.join(__dirname, '../channels/web/public')));

// Mount the API routes
app.use('/api', restRouter);

let heartbeatInterval: NodeJS.Timeout;
let orchestratorInterval: NodeJS.Timeout;
let isOrchestratorRunning = false;

const startBackgroundLoops = () => {
    console.log(">>> [SYSTEM] Initializing background heartbeat (15m pulse)...");
    heartbeatInterval = setInterval(async () => {
        console.log("\n>>> [SYSTEM] Triggering 15-Minute Heartbeat...");
        await runHeartbeat();
    }, 900000);

    console.log(">>> [SYSTEM] Initializing Workboard Orchestrator (5s pulse)...");
    orchestratorInterval = setInterval(async () => {
        // Yield to active interactive chat turns so port 8080 never collides
        if (isOrchestratorRunning || isChatTurnActive()) return;

        isOrchestratorRunning = true;
        try {
            await runOrchestratorPulse();
        } finally {
            isOrchestratorRunning = false;
        }
    }, 5000);
};

// --- MASTER BOOT SEQUENCE ---
async function bootHarness() {
    try {
        // Initialize SQLite Schemas (Synchronous and Decoupled)
        initWorkboardSchema();
        initChatSchema();

        // Dynamically Load Tool Modules (Asynchronous)
        await initializeToolEngine();

        // Dynamically Load Skill Playbooks
        await initializeSkillEngine();

        // Initialize Crons and Controller
        syncCrons();

        // Initialize the master application
        const server = app.listen(PORT, () => {
            console.log(`>>> Booting Axxanoid Harness (Option 3 Brand-Lane + Phase 6 Studio Agents)...`);
            console.log(`>>> API Listening on http://127.0.0.1:${PORT}`);
            // Initialize WebSockets
            initWebSocketServer(server);
            console.log(">>> [SYSTEM] Initializing startup heartbeat...");
            runHeartbeat();
            startBackgroundLoops();
        });

        // Graceful Shutdown
        process.on('SIGINT', () => {
            console.log("\n>>> [SYSTEM] Shutting down daemon, Terminating heartbeat...");
            clearInterval(heartbeatInterval);
            clearInterval(orchestratorInterval);
            server.close(() => {
                process.exit(0);
            });
        });

    } catch (error) {
        console.error(">>> [FATAL BOOT ERROR] Failed to initialize Axxanoid Harness:", error);
        process.exit(1);
    }
}

// Ignite the engine
bootHarness();