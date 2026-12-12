# Skill: studio_task_execution

## Description
Executes inbound `agent_task` leads from Axxanoid Studios (`GET /api/remote/task-leads`), logs one structured internal note, sets status to `reviewed`, and stages a self-contained `ceo` QA Workboard card with the full deliverable and drafted requester email for human-in-the-loop approval before any email is sent.

## Phase 1 — Verify, Execute & Stage for CEO Approval
1. **Load lead details:** If not already given the full lead payload, call `axxanoid_remote` with `{"method": "GET", "path": "/api/remote/task-leads?status=new"}` (or `GET /api/remote/tasks/<slug>` for task definition).
2. **Verify feasibility:** Confirm all required inputs are present and the task is doable. Query `rag_search` (`knowledge`) if needed to stay aligned with Axxanoid Studios capabilities.
3. **Execute the task:**
   - **Non-coding deliverable (audit, research, content, analysis):** Run `web_fetch` (if a URL was provided) and produce the complete deliverable (optionally saving long outputs via `write_file` under `axxanoid_studios/tasks/lead_<lead_id>.md`).
   - **If `web_fetch` fails or required info is missing:** Record the exact error returned by `web_fetch` (do not guess) and draft a concise, polite email to the requester asking them to confirm the live URL or missing details.
   - **Multi-file coding request:** Do NOT write code inside the Harness—write a `PLAN.md` under `specs/lead_<lead_id>_PLAN.md` and stage a `ceo`-assigned `[PROMPT]` card for Continue.dev.
4. **Log ONE internal note on the lead:**
   `axxanoid_remote` -> `{"method": "POST", "path": "/api/remote/task-leads/<id>/notes", "body": {"author_name": "AxxBot", "note": "<concise summary of findings or exact blocker + note that CEO QA card was staged>"}}`
   Do NOT post duplicate notes.
5. **Set lead status to `reviewed`:**
   `axxanoid_remote` -> `{"method": "PATCH", "path": "/api/remote/task-leads/<id>", "body": {"status": "reviewed"}}`
   (Valid statuses are strictly `new`, `reviewed`, `dispatched`, `closed`. Never send `blocked`, and never set `dispatched` before the requester email is actually sent.)
6. **Create a self-contained `ceo` QA Workboard card (`workboard_create` with `assignee: "ceo"`):**
   The card `description` MUST include all 4 sections so the CEO can approve without opening any other file:
   - **Lead:** `#<id>` — `<Requester Name>` (`<requester_email>`)
   - **Task & Input:** `<task title>` / `<submitted URL or inputs>`
   - **Findings / Output:** Full concise audit output (or exact `web_fetch` error / missing info)
   - **Draft Email to Requester:**
     - **To:** `<requester_email>`
     - **Subject:** `<exact subject line>`
     - **Body:** `<complete, ready-to-send email body addressed to the requester>`
7. **HARD STOP — DO NOT SEND EMAIL YET:**
   - **NEVER** call `POST /api/remote/task-leads/<id>/emails` in Phase 1 (that endpoint emails the **external requester**, NOT the CEO).
   - **ONLY** call `workboard_mutate` to mark your own card `done` if this run was triggered by an existing Workboard card whose exact `card_id` was provided in your prompt. If triggered in chat, **NEVER** call `workboard_mutate` and **NEVER** invent a card ID.
   - Reply to the CEO in chat stating the `ceo` QA card ID and asking for approval or edits, then STOP.

## Phase 2 — Send After Explicit CEO Approval in Chat
Only after the CEO explicitly approves the drafted email (or provides edits) in chat:
1. Send the agreed email **to the requester** via `axxanoid_remote`:
   `{"method": "POST", "path": "/api/remote/task-leads/<id>/emails", "body": {"subject": "<approved subject>", "body": "<approved body>"}}`
   (Or via `bots_email` if the CEO explicitly instructs sending directly from your alias.)
2. Log one sent note via `axxanoid_remote` (`POST /api/remote/task-leads/<id>/notes`).
3. Update lead status to `dispatched` via `axxanoid_remote` (`PATCH /api/remote/task-leads/<id>` with `{"status": "dispatched"}`).
