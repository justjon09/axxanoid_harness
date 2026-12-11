# Phase 6: Consolidated Axxanoid Studios Poller -> `@AxxBot`

Instead of running separate single-shot LLM Python agents, Phase 6 uses a **single thin poller (`studio_poller.py`, zero LLM calls)** that feeds **`@AxxBot`**'s real multi-step Workboard loop (with `rag_search`, `web_fetch`, `write_file`, `axxanoid_remote`, and `bots_email`).

## Configuration (No `.env` Required)
* **Non-secret settings** live in `configs/system_control.json` under `"engine"` (`port`, `harness_api_url`, `studio_api_base`, `studio_poll_all_leads`).
* **Laravel API credentials** live in git-ignored `agents/axxbot/keys/studio_remote.json` (template: `configs/templates/keys/studio_remote.example.json`).
* **Optional IMAP credentials** live in git-ignored `agents/axxbot/keys/email.json` (template: `configs/templates/keys/email.example.json`).

## How It Works
1. **`studio_poller.py`** polls:
   * `GET /api/remote/task-leads?status=new` -> creates a `ready` card for `@AxxBot` (`studio_task_execution` skill).
   * `GET /api/remote/leads?status=new` (if mounted on Laravel) -> creates a `ready` card for `@AxxBot` (`studio_lead_triage` skill).
   * Optional IMAP `AgentTaskNotification` emails (strictly filtered to AxxBot's `alias_email`) -> creates a `ready` card for `@AxxBot`.
2. **`@AxxBot`** picks up the card on the 5-second orchestrator pulse, executes the task (or writes a `PLAN.md` + `ceo` `[PROMPT]` card for Continue.dev if it requires multi-file coding), logs notes via `axxanoid_remote` (`add_lead_note`), marks status `reviewed` (`update_lead_status`), and stages a `ceo` QA card with the drafted tracked email before calling `send_lead_email`.

## Exact Laravel `/api/remote/*` Contract (`tools/custom/axxanoid_remote.ts`)
Headers sent on every call: `X-API-AID` (`agent_id`), `X-API-KEY` (`api_key`), `Accept: application/json`, `Content-Type: application/json`.

* `GET /api/remote/task-use` (`get_task_use`)
* `GET /api/remote/tasks/{slug}` (`get_task`)
* `POST /api/remote/tasks` (`create_or_update_task`)
* `GET /api/remote/task-leads?status=new|reviewed|dispatched|closed|all&task_slug=...` (`list_task_leads`)
* `GET /api/remote/leads?status=...` (`list_leads`, optional route for all `Contact.jsx` leads)
* `PATCH /api/remote/task-leads/{id}` (`update_lead_status` -> `new | reviewed | dispatched | closed`)
* `POST /api/remote/task-leads/{id}/notes` (`add_lead_note` -> `{ note, author_name }`)
* `POST /api/remote/task-leads/{id}/emails` (`send_lead_email` -> `{ subject, body }`)
