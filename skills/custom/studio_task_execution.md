# Skill: studio_task_execution

## Description
Executes inbound `agent_task` leads from Axxanoid Studios (`GET /api/remote/task-leads`) using local M4 Pro inference, local RAG, and `axxanoid_remote`, logs structured notes, updates status (`reviewed` / `dispatched` / `closed`), and stages a `ceo` QA card for tracked email approval.

## Execution Steps
1. If not already given a specific `lead_id` and payload on your Workboard card, call `axxanoid_remote` with `{"action": "list_task_leads", "status": "new"}`. If you need the task template definition, call `axxanoid_remote` with `{"action": "get_task", "slug": "<task_slug>"}`.
2. Call `rag_search` (`knowledge`) to retrieve Axxanoid Studios capabilities and brand guardrails.
3. Evaluate the requested task:
   - **Non-coding deliverable (audit, research, content, analysis):** Use `web_fetch` (if a URL was provided) and `write_file` under `axxanoid_studios/tasks/lead_<lead_id>.md` to produce the full deliverable.
   - **Multi-file coding request:** Do NOT code inside the Harness—write a `PLAN.md` under `specs/lead_<lead_id>_PLAN.md` and stage a `ceo`-assigned `[PROMPT]` card for Continue.dev.
4. Call `axxanoid_remote` with `{"action": "add_lead_note", "lead_id": "<id>", "author_name": "AxxBot", "note": "<summary + deliverable notes + draft email>"}`.
5. Call `axxanoid_remote` with `{"action": "update_lead_status", "lead_id": "<id>", "status": "reviewed"}`.
6. Stage a `ceo`-assigned QA review card via `workboard_create` containing the drafted `subject`, `body`, and `lead_id` so the CEO can approve before you call `send_lead_email` (and subsequently update status to `dispatched`).
7. If running on a Workboard card, call `workboard_mutate` to mark your own card `done` with a concise summary.
