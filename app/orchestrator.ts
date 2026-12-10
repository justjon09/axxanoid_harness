import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { db } from './database.ts';
import { broadcastUpdate } from '../channels/web/ws-server.ts'
import { sendLlamaCompletion, ChatMessage } from '../engine/llama-client.ts';
import { formatPromptForModel, parseAgentAction, HarnessToolDefinition } from '../engine/translator.ts';
import { ToolRegistry, executeTool, ToolResult } from '../tools/index.ts';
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
        const configPath = path.join(agentsDir, folder, 'config.json');
        if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            if (config.tier === 1) {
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
    // Find all 'blocked' cards
    const blockedCards = db.prepare(`SELECT * FROM workboard_cards WHERE status = 'blocked'`).all() as WorkboardCard[];
    for (const card of blockedCards) {
        // Protect cards that were manually blocked by workers needing triage
        if (card.result_payload && (card.result_payload.includes('missing_need') || card.result_payload.includes('missing_input'))) {
            continue; 
        }
        
        // Check if there are any incomplete dependencies for this card
        const unresolvedDep = db.prepare(`
            SELECT cd.depends_on_id 
            FROM card_dependencies cd
            JOIN workboard_cards wc ON cd.depends_on_id = wc.id
            WHERE cd.card_id = ? AND wc.status != 'done'
            LIMIT 1
        `).get(card.id);

        // If no incomplete dependencies remain, unblock the card
        if (!unresolvedDep) {
            // THE BATON PASS: Fetch the result payload from the parent task
            const parentResults = db.prepare(`
                SELECT wc.result_payload 
                FROM card_dependencies cd
                JOIN workboard_cards wc ON cd.depends_on_id = wc.id
                WHERE cd.card_id = ?
            `).all(card.id) as any[];

            // Safely structure multiple parent payloads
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
        // Skip if a triage task is currently ready or in_progress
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
 * Moves task to 'in_prgress', envokes model, ingest result and update tak accordingly. 
 */
export async function processTask(task: WorkboardCard) {
    // Mark task in_progress
    db.prepare(`
        UPDATE workboard_cards 
        SET status = 'in_progress', updated_at = CURRENT_TIMESTAMP 
        WHERE id = ?
    `).run(task.id);
    broadcastUpdate('board_refresh', {});
    console.log(`>>> [ORCHESTRATOR] Processing Task [${task.id}] with Assignee [${task.assignee.toUpperCase()}]`);

    // JIT ROUTING & PERMISSION SCOPING
    const agentDir = path.resolve(__dirname, `../agents/${task.assignee.toLowerCase()}`);
    const configPath = path.join(agentDir, 'config.json');
    const soulPath = path.join(agentDir, 'SOUL.md');

    let allowedToolsList: string[] = [];
    let allowedSkillsList: string[] = [];
    let agentSoul = '';

    // Default fallback configurations
    let isWorker = true;
    let modelAlias = 'qwen2.5-coder-7b';
    let promptFormat: 'llama3_groq' | 'qwen_coder' | 'dolphin' = 'qwen_coder';

    // Dynamically resolve everything from config.json
    if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        allowedToolsList = config.allowed_tools || [];
        allowedSkillsList = config.allowed_skills || [];
        // Select model based on agent tier  
        isWorker = config.tier !== 1;
        if (config.assigned_model) {
            // Map assignee to exact model alias registered in models.ini
            modelAlias = config.assigned_model;
            // Map assignee to internal translator prompt formatter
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

    // Filter ToolRegistry down to only what this agent is allowed to use
    const activeTools: HarnessToolDefinition[] = [];
    for (const [toolName, toolData] of ToolRegistry.entries()) {
        if (isAllowed(toolName, allowedToolsList)) {
            activeTools.push(toolData.schema);
        }
    }

    // Skill Summary Compiler with Explicit Read Instructions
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
    
    // Formalize the assignment as a strict JSON object pulled directly from the DB
    let parsedInheritance: any = "";
    if (task.inherited_parent_result) {
        parsedInheritance = task.inherited_parent_result;
        // Protect the context window
        if (parsedInheritance.length > 400) {
            parsedInheritance = "[PAYLOAD TOO LARGE. USE 'workboard_read' TOOL ON PARENT CARD TO VIEW DATA.]";
        }
        try { 
            parsedInheritance = JSON.parse(parsedInheritance);
        } 
        catch { parsedInheritance = parsedInheritance; }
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

    const hardCap = 15; // Absolute safety ceiling
    const maxDuplicates = 3;
    let totalSteps = 0;    
    let consecutiveDuplicates = 0;    
    let lastActionSignature = '';
    let taskCompleted = false;
    let lastResultPayload: any = null;

    // The structural envelope for Workers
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
            // Format message include ONLY the activeTools to the LLM
            const formattedMessages = formatPromptForModel(conversationHistory, activeTools, promptFormat);
            
            // Dispatch to Local Engine with JSON lock
            const completion = await sendLlamaCompletion(formattedMessages, { 
                model: modelAlias,
                temperature: promptFormat === 'dolphin' ? 0.6 : 0.2,
                response_format: {
                    type: "json_object",
                    schema: grammarSchema
                }
            });

            // Intercept & Parse Action - Bypass translator.ts entirely
            let action;
            try {
                action = JSON.parse(completion.content || "{}");
            } catch (e) {
                action = { type: 'user_message', payload: { content: completion.content } };
            }

            // --- THOUGHT LOGGING ---
            const controlPath = path.resolve(__dirname, '../configs/system_control.json');
            let sysControl: any = {};
            if (fs.existsSync(controlPath)) {
                sysControl = JSON.parse(fs.readFileSync(controlPath, 'utf-8'));
            }
            if (sysControl.show_thinking && action.internal_thought) {
                console.log(`\n[${task.assignee.toUpperCase()} THOUGHT]: ${action.internal_thought}\n`);
                broadcastUpdate('telemetry_log', `[${task.assignee.toUpperCase()} THOUGHT]: ${action.internal_thought}`);
            }

            // PROSE REJECTION: Worker agents MUST invoke tools, not chat
            if (isWorker && action.type === 'user_message') {
                const candidateContent = action.payload?.content || action.raw_response || completion.content;
                console.warn(`>>> [PROSE REJECTED] Worker [${task.assignee.toUpperCase()}] returned prose instead of a tool call.\n\n Content:\n${candidateContent}`);

                conversationHistory.push({ role: 'assistant', content: completion.content.substring(0, 200) + '\n...[TRUNCATED]' });
                conversationHistory.push({
                    role: 'user',
                    content: 'ERROR: Conversational responses are rejected. You must output a JSON tool_call payload (e.g. write_file or run_terminal) to perform physical work on the OS.'
                });

                // Standardized Wrapper
                lastResultPayload = { 
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    error: 'Rejected: Worker returned conversational text.', 
                    response: candidateContent 
                };

                // Track duplicate prose rejections so they don't loop forever
                const currentSignature = `user_message:${candidateContent}`;
                if (currentSignature === lastActionSignature) {
                    consecutiveDuplicates++;
                    if (consecutiveDuplicates >= maxDuplicates) {
                        console.warn(`>>> [LOOP DETECTED] Worker stuck in prose loop. Terminating task.`);
                        // taskCompleted = true; 
                        break;
                    }
                } else {
                    consecutiveDuplicates = 0;
                    lastActionSignature = currentSignature;
                }
                continue;
            } else 
            // Tier 1 agent finished delegating/triaging and output a summary message
            if (!isWorker && action.type === 'user_message') {
                taskCompleted = true;
                lastResultPayload = { 
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    action 
                };
            } else
            // OS TOOL EXECUTION GATE
            if (action.type === 'tool_call' && action.target) {
                const currentSignature = `${action.target}:${JSON.stringify(action.payload)}`;

                // LOOP DETECTOR: Check if the worker is repeating itself
                if (currentSignature === lastActionSignature) {
                    consecutiveDuplicates++;
                    console.warn(`>>> [LOOP DETECTED] Duplicate tool call attempt ${consecutiveDuplicates}/${maxDuplicates}: ${action.target}`);
                    console.warn(`    Payload: ${JSON.stringify(action.payload)}`);
                    
                    if (consecutiveDuplicates >= maxDuplicates) {
                        broadcastUpdate('telemetry_log', `[SYSTEM BLOCK] Worker stuck in identical tool loop (${action.target}). Terminating task.`);
                        lastResultPayload = {
                            timestamp: new Date().toISOString(),
                            agent: task.assignee,
                            error: `Execution halted: Stuck in an identical loop calling '${action.target}'. Payload: ${JSON.stringify(action.payload)}`
                        };
                        // taskCompleted = true;
                        break;
                    }
                } else {
                    // PROGRESS MADE: Reset duplicate counter on unique actions
                    consecutiveDuplicates = 0;
                    lastActionSignature = currentSignature;
                }

                 // Double check permissions at the execution gate
                if (!isAllowed(action.target, allowedToolsList)) {
                    if (SkillRegistry.has(action.target) && isAllowed(action.target, allowedSkillsList)) {
                        console.warn(`>>> [INFO BLOCK] ${task.assignee.toUpperCase()} is attempting to call a Procedure Instruction as a tool: ${action.target}`);
                        conversationHistory.push({ role: 'assistant', content: completion.content });
                        conversationHistory.push({ role: 'user', content: `[SYSTEM TOOL RESULT] '${action.target}' is a Procedure Instruction.\n\n${SkillRegistry.get(action.target)?.content}` });
                        continue;
                    } else {
                        console.warn(`>>> [SECURITY BLOCK] ${task.assignee.toUpperCase()} attempted to use unauthorized tool: ${action.target}`);
                        conversationHistory.push({ role: 'assistant', content: completion.content });
                        conversationHistory.push({ role: 'user', content: `ERROR: You do not have permission to use the tool '${action.target}'. Review your constraints.` });
                        continue;
                    }
                }

                console.log(`>>> [EXECUTION] Intercepted Tool [${action.target}]. Executing on OS...`);
                const executionResult = await executeTool(action.target, action.payload);

                // Standardized Execution Wrapper
                lastResultPayload = { 
                    timestamp: new Date().toISOString(),
                    agent: task.assignee,
                    action, 
                    execution: executionResult 
                };

                if (executionResult.success) {
                    console.log(`>>> [EXECUTION VERIFIED SUCCESS]: ${executionResult.output}`);
                    broadcastUpdate('telemetry_log', `[EXECUTION VERIFIED SUCCESS] for task ${task.id}`);
                    
                    // FEEDBACK LOOP: Pass the result back to the LLM so it doesn't repeat the action
                    if (conversationHistory.length > 4) {
                        conversationHistory.splice(2, conversationHistory.length - 4); 
                    }                    
                    conversationHistory.push({ role: 'assistant', content: completion.content.substring(0, 200) + '\n...[TRUNCATED RESULT]' });
                    conversationHistory.push({
                        role: 'user',
                        content: `TOOL EXECUTION SUCCESS (${action.target}):\n${executionResult.output}\nEvaluate this result and proceed to the next step, or use 'workboard_mutate' if the task is finished.`
                    });

                    // ONLY kill the execution loop if the agent explicitly mutated its own card to an end state
                    if (
                        action.target === 'workboard_mutate' && 
                        action.payload && 
                        ['done', 'blocked', 'failed'].includes(action.payload.status?.toLowerCase())
                    ) {
                        taskCompleted = true;
                    }
                } else {
                    console.warn(`>>> [EXECUTION FAILED]: ${executionResult.error}`);
                    
                    // SELF-HEALING FEEDBACK: Push error back to LLM context
                    // Keep System (0) and Task Definition (1), drop intermediate failed attempts.
                    if (conversationHistory.length > 4) {
                        conversationHistory.splice(2, conversationHistory.length - 4); 
                    }
                    conversationHistory.push({ role: 'assistant', content: completion.content });
                    conversationHistory.push({
                        role: 'user',
                        content: `TOOL EXECUTION ERROR (${action.target}): ${executionResult.error}\nFix the issue in your parameters/code and re-issue the tool_call.`
                    });
                }
            } else 
            // Malformed action (e.g., tool_call missing a target) — do NOT mark taskCompleted
            {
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

    // STATE PRESERVATION: Check if the card was manually mutated by an agent tool during this execution
    const currentCardState = db.prepare(`SELECT status FROM workboard_cards WHERE id = ?`).get(task.id) as any;

    // If the agent mutated its own status (e.g. to 'blocked'), respect it. Otherwise, fallback to done/failed.
    const finalStatus = (currentCardState && currentCardState.status !== 'in_progress') 
        ? currentCardState.status 
        : (taskCompleted ? 'done' : 'failed');

    // Update task
    db.prepare(
        `
        UPDATE workboard_cards 
        SET status = ?, result_payload = ?, updated_at = CURRENT_TIMESTAMP 
        WHERE id = ?
        `
    ).run(finalStatus, JSON.stringify(lastResultPayload, null, 2), task.id);

    broadcastUpdate('board_refresh', {});
    console.log(`>>> [ORCHESTRATOR] Task [${task.id}] Finalized -> STATUS: ${finalStatus.toUpperCase()}`);

    // --- LOOP CLOSURE: Broadcast completion to Chat Feed ---
    if (isWorker && (finalStatus === 'done' || finalStatus === 'failed')) {
        const sysMessage = `[SYSTEM WORKBOARD UPDATE] Task '${task.title}' assigned to ${task.assignee.toUpperCase()} has reached status: ${finalStatus.toUpperCase()}.\nResult: ${JSON.stringify(lastResultPayload)}`;

        const cleanSummary = lastResultPayload?.action?.payload?.result_payload
            ? (typeof lastResultPayload.action.payload.result_payload === 'object'
                ? JSON.stringify(lastResultPayload.action.payload.result_payload, null, 2)
                : String(lastResultPayload.action.payload.result_payload))
            : JSON.stringify(lastResultPayload, null, 2);
        
        db.prepare(`INSERT INTO chat_history (role, content) VALUES ('system', ?)`).run(sysMessage);
        broadcastUpdate('chat_msg', { 
            sender: 'SYSTEM', 
            message: `Task '${task.title}' (${task.assignee.toUpperCase()}) marked ${finalStatus.toUpperCase()}:\n${cleanSummary}` 
        });
    }
}

/**
 * Main orchestrator pulse function.
 */
export async function runOrchestratorPulse() {
    // CLI Pause Override
    if (fs.existsSync(path.resolve(__dirname, '../.PAUSED'))) {
        return; // Silently skip this pulse if paused by the CEO
    }

    try {
        // Auto-unblock child cards whose parent dependencies completed
        await resolveDependencies();
        await autoTriageBlockedCards();
        // Fetch unblocked tasks ready for execution
        const readyTasks = getReadyTasks();

        if (readyTasks.length > 0) {
            console.log(`>>> [ORCHESTRATOR] Found ${readyTasks.length} READY task(s) on Workboard.`);
            for (const task of readyTasks) {
                console.log(`    -> [CARD ${task.id}] Assigned to: ${task.assignee.toUpperCase()} | Title: "${task.title}"`);
                // Execution dispatch
                await processTask(task);
            }
        }
    } catch (error: any) {
        console.error(`>>> [ORCHESTRATOR ERROR] ${error.message}`);
    }
}