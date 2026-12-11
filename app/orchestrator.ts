import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { db } from './database.ts';
import { isChatTurnActive } from './engine-lock.ts';
import { broadcastUpdate } from '../channels/web/ws-server.ts';
import { sendLlamaCompletion, ChatMessage } from '../engine/llama-client.ts';
import { formatPromptForModel, HarnessToolDefinition } from '../engine/translator.ts';
import { ToolRegistry, executeTool } from '../tools/index.ts';
import { SkillRegistry } from '../skills/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface WorkboardCard {
    id: string;
    title: string;
    description: string | null;
    assignee: string;
    status: 'ready' | 'in_progress' | 'blocked' | 'done' | 'failed';
    parent_id: string | null;
    result_payload: string | null;
    inherited_parent_result: string | null;
    created_at: string;
    updated_at: string;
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

// --- HELPER: Dynamically Discover the Tier 1 Routing Agent ---
function getTier1AgentId(): string {
    const agentsDir = path.resolve(__dirname, '../agents');
    if (!fs.existsSync(agentsDir)) return 'unknown';

    const folders = fs.readdirSync(agentsDir);
    for (const folder of folders) {
        if (folder.startsWith('_')) continue;
        const configPath = path.join(agentsDir, folder, 'config.json');
        if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            if (config.enabled !== false && config.tier === 1) {
                return config.agent_id;
            }
        }
    }
    return 'unknown';
}

/**
 * Sweeps the database for blocked tasks whose dependencies are all complete,
 * automatically promoting them to 'ready' (The Domino Effect).
 */
export async function resolveDependencies() {
    const blockedCards = db.prepare(`SELECT * FROM workboard_cards WHERE status = 'blocked'`).all() as WorkboardCard[];
    for (const card of blockedCards) {
        if (card.result_payload && (card.result_payload.includes('missing_need') || card.result_payload.includes('missing_input'))) {
            continue;
        }

        const unresolvedDep = db.prepare(`
            SELECT cd.depends_on_id
            FROM card_dependencies cd
            JOIN workboard_cards wc ON cd.depends_on_id = wc.id
            WHERE cd.card_id = ? AND wc.status != 'done'
            LIMIT 1
        `).get(card.id);

        if (!unresolvedDep) {
            const parentResults = db.prepare(`
                SELECT wc.result_payload
                FROM card_dependencies cd
                JOIN workboard_cards wc ON cd.depends_on_id = wc.id
                WHERE cd.card_id = ?
            `).all(card.id) as any[];

            const inheritedPayload = JSON.stringify(parentResults.map(p => {
                try { return JSON.parse(p.result_payload); } catch { return p.result_payload; }
            }));

            db.prepare(`
                UPDATE workboard_cards
                SET status = 'ready', inherited_parent_result = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(inheritedPayload || null, card.id);

            broadcastUpdate('board_refresh', {});
            console.log(`>>> [ORCHESTRATOR] Unblocked card "${card.title}" (${card.id}) -> Promoted to READY`);
        }
    }
}

// Auto-Triage Loop
export async function autoTriageBlockedCards() {
    const tier1Agent = getTier1AgentId();
    if (tier1Agent === 'unknown') return;

    const blockedCards = db.prepare(`SELECT * FROM workboard_cards WHERE status = 'blocked' AND result_payload LIKE '%missing_need%'`).all() as WorkboardCard[];

    for (const card of blockedCards) {
        const existing = db.prepare(`
            SELECT id FROM workboard_cards
            WHERE assignee = ? AND title = ? AND status IN ('ready', 'in_progress')
        `).get(tier1Agent, `Triage Blocked Card: ${card.id}`);

        if (!existing) {
            const triageId = `task-${crypto.randomUUID().slice(0, 8)}`;
            db.prepare(`
                INSERT INTO workboard_cards (id, title, description, assignee, status)
                VALUES (?, ?, ?, ?, 'ready')
            `).run(
                triageId,
                `Triage Blocked Card: ${card.id}`,
                `Card ${card.id} is blocked with a missing need. Execute the triage_blocked procedure: inspect the payload, spawn a remediation task, monitor its progress, and unblock card ${card.id} once verified.`,
                tier1Agent
            );

            broadcastUpdate('board_refresh', {});
            console.log(`>>> [ORCHESTRATOR] Auto-Spawned Triage Task [${triageId}] for Blocked Card [${card.id}] assigned to [${tier1Agent.toUpperCase()}]`);
        }
    }
}

/**
 * Fetches the next available 'ready' cards assigned to worker agents.
 */
export function getReadyTasks(): WorkboardCard[] {
    return db.prepare(`
        SELECT * FROM workboard_cards
        WHERE status = 'ready'
        AND LOWER(assignee) NOT IN ('ceo', 'human')
        AND updated_at <= datetime('now', '-15 seconds')
        ORDER BY created_at ASC
    `).all() as WorkboardCard[];
}

/**
 * Moves task to 'in_progress', invokes model, ingests result and updates task accordingly.
 */
export async function processTask(task: WorkboardCard) {
    db.prepare(`
        UPDATE workboard_cards
        SET status = 'in_progress', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).run(task.id);
    broadcastUpdate('board_refresh', {});
    console.log(`>>> [ORCHESTRATOR] Processing Task [${task.id}] with Assignee [${task.assignee.toUpperCase()}]`);

    const agentDir = path.resolve(__dirname, `../agents/${task.assignee.toLowerCase()}`);
    const configPath = path.join(agentDir, 'config.json');
    const soulPath = path.join(agentDir, 'SOUL.md');

    let allowedToolsList: string[] = [];
    let allowedSkillsList: string[] = [];
    let agentSoul = '';

    let isWorker = true;
    let modelAlias = 'qwen2.5-coder-14b-instruct';
    let promptFormat: 'llama3_groq' | 'qwen_coder' | 'dolphin' = 'qwen_coder';

    if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        allowedToolsList = config.allowed_tools || [];
        allowedSkillsList = config.allowed_skills || [];
        isWorker = config.tier !== 1;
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

    let parsedInheritance: any = "";
    if (task.inherited_parent_result) {
        parsedInheritance = task.inherited_parent_result;
        if (parsedInheritance.length > 400) {
            parsedInheritance = "[PAYLOAD TOO LARGE. USE 'workboard_read' TOOL ON PARENT CARD TO VIEW DATA.]";
        }
        try {
            parsedInheritance = JSON.parse(parsedInheritance);
        } catch {
            parsedInheritance = parsedInheritance;
        }
    }

    const taskAssignment = {
        task_id: task.id,
        title: task.title,
        description: task.description,
        inherited_parent_result: parsedInheritance
    };

    const conversationHistory: ChatMessage[] = [
        {
            role: 'system',
            content: `${agentSoul}\n\n${skillContext}`
        },
        {
            role: 'user',
            content: `Workboard Task:\n${JSON.stringify(taskAssignment, null, 2)}`
        }
    ];

    const hardCap = 15;
    const maxDuplicates = 3;
    let totalSteps = 0;
    let consecutiveDuplicates = 0;
    let lastActionSignature = '';
    let taskCompleted = false;
    let lastResultPayload: any = null;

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

    while (totalSteps < hardCap && !taskCompleted) {
        totalSteps++;
        console.log(`>>> [ORCHESTRATOR] Task [${task.id}] Execution Step ${totalSteps}/${hardCap}`);
        broadcastUpdate('telemetry_log', `[ORCHESTRATOR] Task [${task.id}] Execution Step ${totalSteps}/${hardCap}`);

        try {
            const formattedMessages = formatPromptForModel(conversationHistory, activeTools, promptFormat);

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

            const controlPath = path.resolve(__dirname, '../configs/system_control.json');
            let sysControl: any = {};
            if (fs.existsSync(controlPath)) {
                sysControl = JSON.parse(fs.readFileSync(controlPath, 'utf-8'));
            }
            if (sysControl.show_thinking && action.internal_thought) {
                console.log(`\n[${task.assignee.toUpperCase()} THOUGHT]: ${action.internal_thought}\n`);
                broadcastUpdate('telemetry_log', `[${task.assignee.toUpperCase()} THOUGHT]: ${action.internal_thought}`);
            }

            if (isWorker && action.type === 'user_message') {
                const candidateContent = action.payload?.content || action.raw_response || completion.content;
                console.warn(`>>> [PROSE REJECTED] Worker [${task.assignee.toUpperCase()}] returned prose instead of a tool call.`);

                conversationHistory.push({ role: 'assistant', content: completion.content.substring(0, 200) + '\n...[TRUNCATED]' });
                conversationHistory.push({
                    role: 'user',
                    content: 'ERROR: Conversational responses are rejected on Workboard cards. Use a tool_call (e.g. write_file, web_fetch, or workboard_mutate with status "done" and your summary in result_payload).'
                });

                lastResultPayload = {
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    error: 'Rejected: Worker returned conversational text.',
                    response: candidateContent
                };

                const currentSignature = `user_message:${candidateContent}`;
                if (currentSignature === lastActionSignature) {
                    consecutiveDuplicates++;
                    if (consecutiveDuplicates >= maxDuplicates) {
                        console.warn(`>>> [LOOP DETECTED] Worker stuck in prose loop. Terminating task.`);
                        break;
                    }
                } else {
                    consecutiveDuplicates = 0;
                    lastActionSignature = currentSignature;
                }
                continue;
            } else if (!isWorker && action.type === 'user_message') {
                taskCompleted = true;
                lastResultPayload = {
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    action
                };
            } else if (action.type === 'tool_call' && action.target) {
                const currentSignature = `${action.target}:${JSON.stringify(action.payload)}`;

                if (currentSignature === lastActionSignature) {
                    consecutiveDuplicates++;
                    console.warn(`>>> [LOOP DETECTED] Duplicate tool call attempt ${consecutiveDuplicates}/${maxDuplicates}: ${action.target}`);

                    if (consecutiveDuplicates >= maxDuplicates) {
                        broadcastUpdate('telemetry_log', `[SYSTEM BLOCK] Worker stuck in identical tool loop (${action.target}). Terminating task.`);
                        lastResultPayload = {
                            timestamp: new Date().toISOString(),
                            agent: task.assignee,
                            error: `Execution halted: Stuck in an identical loop calling '${action.target}'.`
                        };
                        break;
                    }
                } else {
                    consecutiveDuplicates = 0;
                    lastActionSignature = currentSignature;
                }

                if (!isAllowed(action.target, allowedToolsList)) {
                    if (SkillRegistry.has(action.target) && isAllowed(action.target, allowedSkillsList)) {
                        console.warn(`>>> [INFO BLOCK] ${task.assignee.toUpperCase()} attempted to call Procedure Instruction as tool: ${action.target}`);
                        conversationHistory.push({ role: 'assistant', content: completion.content });
                        conversationHistory.push({ role: 'user', content: `[SYSTEM TOOL RESULT] '${action.target}' is a Procedure Instruction.\n\n${SkillRegistry.get(action.target)?.content}` });
                        continue;
                    } else {
                        console.warn(`>>> [SECURITY BLOCK] ${task.assignee.toUpperCase()} attempted unauthorized tool: ${action.target}`);
                        conversationHistory.push({ role: 'assistant', content: completion.content });
                        conversationHistory.push({ role: 'user', content: `ERROR: You do not have permission to use the tool '${action.target}'. Review your constraints.` });
                        continue;
                    }
                }

                console.log(`>>> [EXECUTION] Intercepted Tool [${action.target}]. Executing on OS...`);
                const executionResult = await executeTool(action.target, action.payload, { agentId: task.assignee.toLowerCase() });

                lastResultPayload = {
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    action,
                    execution: executionResult
                };

                if (executionResult.success) {
                    console.log(`>>> [EXECUTION VERIFIED SUCCESS]: ${executionResult.output}`);
                    broadcastUpdate('telemetry_log', `[EXECUTION VERIFIED SUCCESS] for task ${task.id}`);

                    if (conversationHistory.length > 4) {
                        conversationHistory.splice(2, conversationHistory.length - 4);
                    }
                    conversationHistory.push({ role: 'assistant', content: completion.content.substring(0, 200) + '\n...[TRUNCATED RESULT]' });
                    conversationHistory.push({
                        role: 'user',
                        content: `TOOL EXECUTION SUCCESS (${action.target}):\n${executionResult.output}\nEvaluate this result and proceed to the next step, or use 'workboard_mutate' if the task is finished.`
                    });

                    if (
                        action.target === 'workboard_mutate' &&
                        action.payload &&
                        ['done', 'blocked', 'failed'].includes(action.payload.status?.toLowerCase())
                    ) {
                        taskCompleted = true;
                    }
                } else {
                    console.warn(`>>> [EXECUTION FAILED]: ${executionResult.error}`);

                    if (conversationHistory.length > 4) {
                        conversationHistory.splice(2, conversationHistory.length - 4);
                    }
                    conversationHistory.push({ role: 'assistant', content: completion.content });
                    conversationHistory.push({
                        role: 'user',
                        content: `TOOL EXECUTION ERROR (${action.target}): ${executionResult.error}\nFix the issue in your parameters/code and re-issue the tool_call.`
                    });
                }
            } else {
                console.warn(`>>> [MALFORMED ACTION] ${task.assignee.toUpperCase()} output an incomplete action payload.`);
                lastResultPayload = {
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    error: 'Malformed action: missing target or invalid type.',
                    action
                };
                conversationHistory.push({ role: 'assistant', content: completion.content });
                conversationHistory.push({
                    role: 'user',
                    content: `ERROR: Malformed action payload. You must specify a valid 'target' tool name when type is 'tool_call'.`
                });
            }
        } catch (error: any) {
            console.error(`>>> [INFERENCE ERROR] Step ${totalSteps} failed: ${error.message}`);
            lastResultPayload = {
                timestamp: new Date().toISOString(),
                agent: task.assignee,
                error: error.message
            };
        }
    }

    const currentCardState = db.prepare(`SELECT status FROM workboard_cards WHERE id = ?`).get(task.id) as any;

    const finalStatus = (currentCardState && currentCardState.status !== 'in_progress')
        ? currentCardState.status
        : (taskCompleted ? 'done' : 'failed');

    db.prepare(`
        UPDATE workboard_cards
        SET status = ?, result_payload = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).run(finalStatus, JSON.stringify(lastResultPayload, null, 2), task.id);

    broadcastUpdate('board_refresh', {});
    console.log(`>>> [ORCHESTRATOR] Task [${task.id}] Finalized -> STATUS: ${finalStatus.toUpperCase()}`);

    // --- LOOP CLOSURE: Non-blocking sender-badged broadcast to unified Chat Feed ---
    if (finalStatus === 'done' || finalStatus === 'failed') {
        const senderBadge = task.assignee.toUpperCase();
        const cleanSummary = lastResultPayload?.action?.payload?.result_payload
            ? (typeof lastResultPayload.action.payload.result_payload === 'object'
                ? JSON.stringify(lastResultPayload.action.payload.result_payload, null, 2)
                : String(lastResultPayload.action.payload.result_payload))
            : (lastResultPayload?.action?.payload?.content || JSON.stringify(lastResultPayload, null, 2));

        const chatMessage = `Task '${task.title}' marked ${finalStatus.toUpperCase()}:\n${cleanSummary}`;

        db.prepare(`INSERT INTO chat_history (role, sender, content) VALUES ('system', ?, ?)`).run(senderBadge, chatMessage);
        broadcastUpdate('chat_msg', {
            sender: senderBadge,
            message: chatMessage
        });
    }
}

/**
 * Main orchestrator pulse function.
 */
export async function runOrchestratorPulse() {
    if (fs.existsSync(path.resolve(__dirname, '../.PAUSED')) || isChatTurnActive()) {
        return;
    }

    try {
        await resolveDependencies();
        await autoTriageBlockedCards();
        const readyTasks = getReadyTasks();

        if (readyTasks.length > 0) {
            console.log(`>>> [ORCHESTRATOR] Found ${readyTasks.length} READY task(s) on Workboard.`);
            for (const task of readyTasks) {
                if (isChatTurnActive()) {
                    console.log(`>>> [ORCHESTRATOR] Yielding remaining queue to active chat turn.`);
                    break;
                }
                console.log(`    -> [CARD ${task.id}] Assigned to: ${task.assignee.toUpperCase()} | Title: "${task.title}"`);
                await processTask(task);
            }
        }
    } catch (error: any) {
        console.error(`>>> [ORCHESTRATOR ERROR] ${error.message}`);
    }
}