# Skill: studio_task_execution

## Description
Executes inbound `agent_task` leads from Axxanoid Studios (`/api/remote/task-leads`) using local M4 Pro inference and local RAG, logs structured engineering notes, updates lead status, and stages or sends tracked client emails.

## Execution Steps
1. Call `axxanoid_remote` with `{"action": "list_task_leads", "status": "new"}` (or omit `status` if reviewing all pending tasks).
2. For each actionable task lead, call `rag_search` (`knowledge`) to retrieve Axxanoid Studios service capabilities, policies, and relevant technical context.
3. Execute the requested analysis, audit, or deliverable locally (using `web_fetch` if the client provided a URL, and `write_file` under `axxanoid_studios/tasks/<lead_id>.md` for any generated artifact).
4. Post a clear internal execution summary via `axxanoid_remote` (`action: "post_note"`).
5. Update the lead status via `axxanoid_remote` (`action: "update_status"`, `status: "awaiting_review"`).
6. Stage a `ceo`-assigned QA card via `workboard_create` containing the drafted client email (`subject` and `body`), OR call `axxanoid_remote` (`action: "send_email"`) only if the CEO explicitly authorized immediate dispatch.
