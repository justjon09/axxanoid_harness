# Phase 6: Mac-Side Local AI Agents (`M4 Pro -> /api/remote/*`)

This module connects your local Apple Silicon M4 Pro inference stack (`llama-server` on `:8080` + ChromaDB/Nomic RAG on `:8081`) directly to the **Axxanoid Studios** remote backend (`/api/remote/*`).

## Components
1. **`tasks_agent.py` (Local "tasks" Agent)** — Polls `GET /api/remote/task-leads` (and optionally IMAP `AgentTaskNotification` emails), executes tasks locally using `Qwen 2.5 14B` / `Llama 3.1 8B` + local RAG, posts structured engineering notes, updates lead status, and either stages a `ceo` QA card (`workboard_stage`, default) or dispatches tracked client emails (`raw`).
2. **`admin_assistant.py` (Local Admin Engineering Assistant)** — Polls `GET /api/remote/leads` (all inbound `Contact.jsx` leads, skipping `agent_task`), summarizes scope/stack/fit via local RAG, drafts replies, posts internal notes, and stages `ceo` review cards on the Harness Kanban board.
3. **`tools/custom/axxanoid_remote.ts`** — Gives `@AxxBot` interactive chat & Workboard access to the same `/api/remote/*` endpoints so you can inspect leads or dispatch approved emails directly from the Command Center.

## Expected Axxanoid Studios Backend Contract (`/api/remote/*`)
All requests send both `X-API-Key: <AXXANOID_REMOTE_API_KEY>` and `Authorization: Bearer <AXXANOID_REMOTE_API_KEY>`.

| Method & Endpoint | Purpose | Request / Response Shape |
| :--- | :--- | :--- |
| `GET /api/remote/task-leads?status=new` | Poll `agent_task` leads | Returns JSON array or `{ "leads": [...] }` |
| `GET /api/remote/leads?status=new` | Poll all inbound `Contact.jsx` leads | Add alongside `/api/remote/task-leads`; returns JSON array or `{ "leads": [...] }` |
| `POST /api/remote/leads/:id/notes` | Log internal agent/engineering notes | Body: `{ "note": "...", "author": "..." }` |
| `PATCH /api/remote/leads/:id/status` | Update lead/task lifecycle status | Body: `{ "status": "in_progress" \| "awaiting_review" \| "completed" \| "replied" }` |
| `POST /api/remote/leads/:id/email` | Send tracked client email via Studio backend | Body: `{ "subject": "...", "body": "...", "tracked": true }` |

## Quick Activation
1. Copy `.env.example` to `.env` in the repo root and set `AXXANOID_STUDIO_API_BASE` and `AXXANOID_REMOTE_API_KEY`.
2. Open the Harness Command Center (`http://127.0.0.1:8000`) -> **System Controls** -> enable `axxanoid_studio_tasks` and/or `axxanoid_studio_admin` (keep `MODE: WORKBOARD_STAGE` until you verify live output, then optionally switch to `RAW`).
