import crypto from 'crypto';
import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { db } from '../app/database.ts';
import { acquireChatLock, releaseChatLock } from '../app/engine-lock.ts';
import { broadcastUpdate } from '../channels/web/ws-server.ts';
import { sendLlamaCompletion, ChatMessage } from '../engine/llama-client.ts';
import { formatPromptForModel, HarnessToolDefinition } from '../engine/translator.ts';
import { SkillRegistry } from '../skills/index.ts';
import { ToolRegistry, executeTool } from '../tools/index.ts';
import { syncCrons, forceRunCron } from '../channels/cron/manager.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PAUSE_FILE = path.resolve(__dirname, '../.PAUSED');
const CONTROL_FILE = path.resolve(__dirname, '../configs/system_control.json');
const AGENTS_DIR = path.resolve(__dirname, '../agents');

export interface AgentSummary {
    agent_id: string;
    display_name: string;
    brand: string;
    tier: number;
    assigned_model: string;
}

// --- HELPER: Discover all active agents dynamically ---
function getActiveAgents(): AgentSummary[] {
    if (!fs.existsSync(AGENTS_DIR)) return [];
    const results: AgentSummary[] = [];

    for (const folder of fs.readdirSync(AGENTS_DIR)) {
        if (folder.startsWith('_')) continue;
        const configPath = path.join(AGENTS_DIR, folder, 'config.json');
        if (!fs.existsSync(configPath)) continue;

        try {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            if (config.enabled === false) continue;
            results.push({
                agent_id: config.agent_id || folder,
                display_name: config.display_name || (config.agent_id || folder).toUpperCase(),
                brand: config.brand || 'System Core',
                tier: config.tier ?? 2,
                assigned_model: config.assigned_model || 'qwen2.5-coder-14b-instruct'
            });
        } catch {
            // Skip malformed configs
        }
    }

    return results.sort((a, b) => a.tier - b.tier || a.agent_id.localeCompare(b.agent_id));
}

// --- HELPER: Discover Tier 1 Agent dynamically ---
function getTier1AgentId(): string {
    const agents = getActiveAgents();
    const tier1 = agents.find(a => a.tier === 1);
    return tier1 ? tier1.agent_id : (agents[0]?.agent_id || 'unknown');
}

// --- HELPER: Resolve target agent from UI selector or @mention prefix ---
function resolveTargetAgent(requestedTarget: string | undefined, message: string): { agentId: string; cleanedMessage: string } {
    const agents = getActiveAgents();
    const validIds = new Set(agents.map(a => a.agent_id.toLowerCase()));

    // Explicit UI selector takes precedence unless set to 'auto'
    if (requestedTarget && requestedTarget.toLowerCase() !== 'auto') {
        const cleanTarget = requestedTarget.toLowerCase().replace(/^@/, '');
        if (validIds.has(cleanTarget)) {
            return { agentId: cleanTarget, cleanedMessage: message };
        }
    }

    // Check for inline @agent prefix in auto mode (e.g. "@lagbot audit lagginglogic.com")
    const mentionMatch = message.trim().match(/^@([a-z0-9_-]+)\s+([\s\S]+)$/i);
    if (mentionMatch) {
        const mentioned = mentionMatch[1].toLowerCase();
        if (validIds.has(mentioned)) {
            return { agentId: mentioned, cleanedMessage: mentionMatch[2].trim() };
        }
    }

    // Default to Tier 1 (AxxBot)
    return { agentId: getTier1AgentId(), cleanedMessage: message };
}

// --- HELPER: Wildcard Permission Matcher ---
function isAllowed(name: string, allowedList: string[]): boolean {
    return allowedList.some(pattern => {
        if (pattern.endsWith('*')) {
            return name.startsWith(pattern.slice(0, -1));
        }
        return name === pattern;
    });
}

export const restRouter = Router();

// --- AGENTS ROSTER ROUTE ---
restRouter.get('/agents', (req, res) => {
    try {
        res.json({ success: true, data: getActiveAgents() });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- KANBAN ROUTES ---

// GET all Kanban cards
restRouter.get('/cards', (req, res) => {
    try {
        const cards = db.prepare(`SELECT * FROM workboard_cards ORDER BY updated_at DESC`).all();
        res.json({ success: true, data: cards });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST a new manual or cron-staged task
restRouter.post('/cards', (req, res) => {
    try {
        const { title, description, assignee, status, result_payload } = req.body;
        const id = `task-${crypto.randomUUID().slice(0, 8)}`;

        const targetAssignee = assignee ? assignee.toLowerCase() : getTier1AgentId();
        const initialStatus = status ? status.toLowerCase() : 'ready';
        const serializedPayload = result_payload
            ? (typeof result_payload === 'string' ? result_payload : JSON.stringify(result_payload, null, 2))
            : null;

        db.prepare(`
            INSERT INTO workboard_cards (id, title, description, assignee, status, result_payload)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, title, description || 'Created via Web UI', targetAssignee, initialStatus, serializedPayload);

        broadcastUpdate('board_refresh', { card_id: id });
        res.json({ success: true, id, message: 'Card added successfully' });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// PUT to manually update card status via UI
restRouter.put('/cards/:id/status', (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        const result = db.prepare(`UPDATE workboard_cards SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(status.toLowerCase(), id);

        if (result.changes === 0) {
            return res.status(404).json({ success: false, message: 'Card not found' });
        }

        broadcastUpdate('board_refresh', { card_id: id, status });
        res.json({ success: true, message: 'Card status updated' });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- CHAT / COMMAND ROUTES ---

// GET chat history for UI refresh
restRouter.get('/chat', (req, res) => {
    try {
        const history = db.prepare(`SELECT role, sender, content, timestamp FROM chat_history ORDER BY id ASC`).all();
        res.json({ success: true, data: history });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST a non-blocking system/cron notification directly into the unified chat feed
restRouter.post('/chat/broadcast', (req, res) => {
    try {
        const { sender, message } = req.body;
        if (!message) {
            return res.status(400).json({ success: false, error: 'Missing message' });
        }
        const badge = (sender || 'SYSTEM').toUpperCase();
        db.prepare(`INSERT INTO chat_history (role, sender, content) VALUES ('system', ?, ?)`).run(badge, message);
        broadcastUpdate('chat_msg', { sender: badge, message });
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

restRouter.post('/chat', async (req, res) => {
    acquireChatLock();
    try {
        const { message, target_agent } = req.body;
        if (!message || !String(message).trim()) {
            return res.status(400).json({ success: false, error: 'Message cannot be empty.' });
        }

        const { agentId: activeAgentId, cleanedMessage } = resolveTargetAgent(target_agent, String(message));
        if (activeAgentId === 'unknown') {
            return res.status(400).json({ success: false, error: 'No active agents found in configurations.' });
        }

        const agentBadge = activeAgentId.toUpperCase();
        const userDisplayMessage = target_agent && target_agent !== 'auto'
            ? `[-> @${activeAgentId}] ${cleanedMessage}`
            : String(message);

        // Save the user's message to the DB
        db.prepare(`INSERT INTO chat_history (role, sender, content) VALUES ('user', 'CEO', ?)`).run(userDisplayMessage);
        broadcastUpdate('chat_msg', { sender: 'CEO', message: userDisplayMessage });

        const agentDir = path.join(AGENTS_DIR, activeAgentId);
        const configPath = path.join(agentDir, 'config.json');
        const soulPath = path.join(agentDir, 'SOUL.md');
        const identityPath = path.join(agentDir, 'IDENTITY.md');

        let allowedSkillsList: string[] = [];
        let allowedToolsList: string[] = [];
        let agentSoul = '';
        let agentIdentity = '';
        let modelAlias = 'qwen2.5-coder-14b-instruct';
        let promptFormat: 'llama3_groq' | 'qwen_coder' | 'dolphin' = 'qwen_coder';

        if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            allowedToolsList = config.allowed_tools || [];
            allowedSkillsList = config.allowed_skills || [];
            if (config.assigned_model) {
                modelAlias = config.assigned_model;
                const lowerModel = modelAlias.toLowerCase();
                if (lowerModel.includes('dolphin')) {
                    promptFormat = 'dolphin';
                } else if (lowerModel.includes('llama') || lowerModel.includes('groq')) {
                    promptFormat = 'llama3_groq';
                } else {
                    promptFormat = 'qwen_coder';
                }
            }
        }

        if (fs.existsSync(soulPath)) {
            agentSoul = fs.readFileSync(soulPath, 'utf-8');
        }

        if (fs.existsSync(identityPath)) {
            agentIdentity = fs.readFileSync(identityPath, 'utf-8');
        }

        const activeTools: HarnessToolDefinition[] = [];
        for (const [toolName, toolData] of ToolRegistry.entries()) {
            if (isAllowed(toolName, allowedToolsList)) {
                activeTools.push(toolData.schema);
            }
        }

        let skillContext = '';
        if (allowedSkillsList.length > 0) {
            skillContext += `# Available Procedure Instructions\n`;
            skillContext += `The following are predefined Procedure Instructions. Procedure Instructions are NOT executable. To follow a Procedure Instruction, you MUST use the 'read_file' tool on the specified Instruction File Path to load the full instructions into context before taking action.\n\n`;
            for (const [skillId, skillData] of SkillRegistry.entries()) {
                if (isAllowed(skillId, allowedSkillsList)) {
                    const descMatch = skillData.content.match(/## Description\s*([\s\S]*?)(?=\n##|$)/);
                    const description = descMatch ? descMatch[1].trim() : "Procedure Instruction";
                    const absPath = path.resolve(__dirname, '../skills', skillData.sourceDir, `${skillId}.md`);
                    skillContext += `- Procedure Instruction: ${skillId}\n  Description: ${description}\n  Instruction File Path: ${absPath}\n\n`;
                }
            }
        }

        const pastMessagesRaw = db.prepare(`
            SELECT role, sender, content FROM (
                SELECT id, role, sender, content FROM chat_history ORDER BY id DESC LIMIT 15
            ) ORDER BY id ASC
        `).all() as { role: string; sender: string; content: string }[];

        const pastMessages: ChatMessage[] = pastMessagesRaw.map(msg => {
            if (msg.role === 'system') {
                return { role: 'user', content: `[SYSTEM UPDATE - ${msg.sender}]: ${msg.content}` };
            }
            if (msg.role === 'assistant' && msg.sender && msg.sender !== agentBadge) {
                return { role: 'user', content: `[OTHER AGENT - ${msg.sender}]: ${msg.content}` };
            }
            return { role: msg.role as 'user' | 'assistant', content: msg.content };
        });

        const conversationHistory: ChatMessage[] = [
            {
                role: 'system',
                content: `${agentIdentity}\n\n${agentSoul}\n\n${skillContext}`
            },
            ...pastMessages
        ];

        const formattedMessages = formatPromptForModel(conversationHistory, activeTools, promptFormat);

        const maxDuplicates = 3;
        const hardCap = 15;
        let finalReply = '';
        let roleToSave = 'assistant';
        let totalSteps = 0;
        let consecutiveDuplicates = 0;
        let lastActionSignature = '';
        let requestResolved = false;

        const grammarSchema = {
            type: "object",
            properties: {
                internal_thought: { type: "string", description: "Your step-by-step logical deduction to determine your next action." },
                type: { type: "string", enum: ["tool_call", "user_message"] },
                target: { type: "string", description: "The exact name of the tool being called, or 'chat' if type is user_message." },
                payload: { type: "object", description: "The arguments for the tool, or { 'content': 'message' } if user_message." }
            },
            required: ["internal_thought", "type", "target", "payload"]
        };

        broadcastUpdate('telemetry_log', `[CHAT] Routing turn directly to [${agentBadge}] (model=${modelAlias})`);

        while (totalSteps < hardCap && !requestResolved) {
            totalSteps++;

            const completion = await sendLlamaCompletion(formattedMessages, {
                model: modelAlias,
                temperature: promptFormat === 'dolphin' ? 0.6 : 0.2,
                response_format: {
                    type: "json_object",
                    schema: grammarSchema
                }
            });

            let action;
            try {
                action = JSON.parse(completion.content || "{}");
            } catch {
                action = { type: 'user_message', payload: { content: completion.content } };
            }

            let sysControl: any = {};
            if (fs.existsSync(CONTROL_FILE)) {
                sysControl = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
            }
            if (sysControl.show_thinking && action.internal_thought) {
                console.log(`\n[${agentBadge} THOUGHT]: ${action.internal_thought}\n`);
                broadcastUpdate('telemetry_log', `[${agentBadge} THOUGHT]: ${action.internal_thought}`);
            }

            if (action.type === 'user_message') {
                const candidateContent = action.payload?.content || action.raw_response || completion.content;

                if (candidateContent.includes('{"name":') || candidateContent.includes('{"type":') || candidateContent.includes('```json')) {
                    const errMsg = `[PARSER ERROR] ${agentBadge} hallucinated bad syntax. Forcing self-correction...`;
                    console.warn(`>>> ${errMsg}`);
                    broadcastUpdate('telemetry_log', errMsg);

                    formattedMessages.push({ role: 'assistant', content: completion.content });
                    formattedMessages.push({ role: 'user', content: '[SYSTEM ERROR] You output malformed JSON or raw tool-call syntax. Use the exact required JSON schema or reply with clean conversational text.' });
                } else {
                    finalReply = candidateContent;
                    roleToSave = 'assistant';
                    requestResolved = true;
                }
            } else if (action.type === 'tool_call' && action.target) {
                const currentSignature = `${action.target}:${JSON.stringify(action.payload)}`;

                if (currentSignature === lastActionSignature) {
                    consecutiveDuplicates++;
                    if (consecutiveDuplicates >= maxDuplicates) {
                        broadcastUpdate('telemetry_log', `[SYSTEM BLOCK] ${agentBadge} stuck in identical tool loop (${action.target}). Terminating.`);
                        finalReply = `[SYSTEM DIAGNOSTIC] Execution halted: Stuck in an identical loop calling '${action.target}'.`;
                        requestResolved = true;
                        break;
                    }
                } else {
                    consecutiveDuplicates = 0;
                    lastActionSignature = currentSignature;
                }

                if (!isAllowed(action.target, allowedToolsList)) {
                    if (SkillRegistry.has(action.target) && isAllowed(action.target, allowedSkillsList)) {
                        broadcastUpdate('telemetry_log', `[INFO BLOCK] ${agentBadge} loading Procedure Instruction: ${action.target}`);
                        formattedMessages.push({ role: 'assistant', content: completion.content });
                        formattedMessages.push({ role: 'user', content: `[SYSTEM TOOL RESULT] '${action.target}' is a Procedure Instruction.\n\n${SkillRegistry.get(action.target)?.content}` });
                    } else {
                        broadcastUpdate('telemetry_log', `[SECURITY BLOCK] ${agentBadge} unauthorized tool attempt: ${action.target}`);
                        formattedMessages.push({ role: 'assistant', content: completion.content });
                        formattedMessages.push({ role: 'user', content: `ERROR: You do not have permission to use the tool '${action.target}'. Review your constraints.` });
                    }
                } else {
                    broadcastUpdate('telemetry_log', `[SYSTEM] ${agentBadge} executing ${action.target}...`);
                    const executionResult = await executeTool(action.target, action.payload, { agentId: activeAgentId });

                    formattedMessages.push({ role: 'assistant', content: completion.content });
                    if (executionResult.success) {
                        broadcastUpdate('telemetry_log', `[SYSTEM] ${action.target} executed successfully.`);
                        broadcastUpdate('board_refresh', {});

                        formattedMessages.push({
                            role: 'user',
                            content: `[SYSTEM TOOL RESULT - ${action.target}]\n${executionResult.output}`
                        });
                    } else {
                        broadcastUpdate('telemetry_log', `[ERROR] ${action.target} failed: ${executionResult.error}`);
                        formattedMessages.push({
                            role: 'user',
                            content: `[SYSTEM TOOL ERROR - ${action.target}]\n${executionResult.error}`
                        });
                    }
                }
            } else {
                finalReply = completion.content;
                roleToSave = 'assistant';
                requestResolved = true;
            }
        }

        if (!requestResolved) {
            finalReply = `[SYSTEM DIAGNOSTIC] ${agentBadge} reached the maximum step limit without finalizing a response. Please refine or reset the task.`;
            roleToSave = 'assistant';
        }

        if (finalReply) {
            const finalSender = roleToSave === 'system' ? 'SYSTEM' : agentBadge;
            db.prepare(`INSERT INTO chat_history (role, sender, content) VALUES (?, ?, ?)`).run(roleToSave, finalSender, finalReply);
            broadcastUpdate('chat_msg', {
                sender: finalSender,
                message: finalReply
            });
        }

        res.json({ success: true, agent: activeAgentId, message: 'Message processed' });
    } catch (err: any) {
        broadcastUpdate('telemetry_log', `[ERROR] Chat routing failed: ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        releaseChatLock();
    }
});

// --- SYSTEM CONTROLS ---
restRouter.get('/system/status', (req, res) => {
    const isPaused = fs.existsSync(PAUSE_FILE);
    let controls = { tools: {}, skills: {} };
    if (fs.existsSync(CONTROL_FILE)) {
        controls = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    }
    res.json({ success: true, paused: isPaused, controls });
});

restRouter.post('/system/pause', (req, res) => {
    fs.writeFileSync(PAUSE_FILE, 'paused');
    broadcastUpdate('system_status', { paused: true });
    broadcastUpdate('telemetry_log', `[SYSTEM] Orchestrator PAUSED by CEO.`);
    res.json({ success: true, paused: true });
});

restRouter.post('/system/resume', (req, res) => {
    if (fs.existsSync(PAUSE_FILE)) fs.unlinkSync(PAUSE_FILE);
    broadcastUpdate('system_status', { paused: false });
    broadcastUpdate('telemetry_log', `[SYSTEM] Orchestrator RESUMED by CEO.`);
    res.json({ success: true, paused: false });
});

restRouter.get('/crons', (req, res) => {
    let crons = {};
    if (fs.existsSync(CONTROL_FILE)) {
        const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
        crons = config.crons || {};
    }
    res.json({ success: true, data: crons });
});

restRouter.post('/crons/:id/toggle', (req, res) => {
    try {
        const { id } = req.params;
        const { enabled } = req.body;
        const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));

        if (!config.crons || !config.crons[id]) {
            return res.status(404).json({ success: false, message: "Cron ID not found" });
        }

        config.crons[id].enabled = enabled;
        fs.writeFileSync(CONTROL_FILE, JSON.stringify(config, null, 2));

        syncCrons();
        broadcastUpdate('telemetry_log', `[SYSTEM] Cron '${id}' toggled ${enabled ? 'ON' : 'OFF'}.`);
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

restRouter.post('/crons/:id/mode', (req, res) => {
    try {
        const { id } = req.params;
        const { mode } = req.body;
        if (mode !== 'raw' && mode !== 'workboard_stage') {
            return res.status(400).json({ success: false, message: "Invalid mode. Use 'raw' or 'workboard_stage'." });
        }
        const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));

        if (!config.crons || !config.crons[id]) {
            return res.status(404).json({ success: false, message: "Cron ID not found" });
        }

        config.crons[id].mode = mode;
        fs.writeFileSync(CONTROL_FILE, JSON.stringify(config, null, 2));

        syncCrons();
        broadcastUpdate('telemetry_log', `[SYSTEM] Cron '${id}' mode set to '${mode}'.`);
        res.json({ success: true, mode });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

restRouter.post('/crons/:id/run', async (req, res) => {
    try {
        const { id } = req.params;
        const success = await forceRunCron(id);

        if (success) {
            broadcastUpdate('telemetry_log', `[SYSTEM] Manual trigger for cron '${id}' initiated by CEO.`);
            res.json({ success: true, message: `Cron ${id} triggered.` });
        } else {
            res.status(404).json({ success: false, message: "Cron ID not found" });
        }
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});

restRouter.post('/crons/:id/debug', (req, res) => {
    try {
        const { id } = req.params;
        const { debug } = req.body;
        const config = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));

        if (!config.crons || !config.crons[id]) {
            return res.status(404).json({ success: false, message: "Cron ID not found" });
        }

        config.crons[id].debug = debug;
        fs.writeFileSync(CONTROL_FILE, JSON.stringify(config, null, 2));

        syncCrons();
        broadcastUpdate('telemetry_log', `[SYSTEM] Cron '${id}' UI Debug mode toggled ${debug ? 'ON' : 'OFF'}.`);
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    }
});