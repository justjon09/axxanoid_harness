/**
 * Shared in-process concurrency guard between interactive Command Center chat
 * turns and the 5-second background Workboard Orchestrator pulse.
 *
 * Prevents simultaneous requests to local llama-server (port 8080) on 24GB
 * Apple Silicon unified memory.
 */

let activeChatTurns = 0;

export function acquireChatLock(): void {
    activeChatTurns++;
}

export function releaseChatLock(): void {
    activeChatTurns = Math.max(0, activeChatTurns - 1);
}

export function isChatTurnActive(): boolean {
    return activeChatTurns > 0;
}
