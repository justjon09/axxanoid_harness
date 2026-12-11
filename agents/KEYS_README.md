# Per-Agent Keys Directory (`/agents/*/keys/`)

All agent-specific secrets live directly inside each agent's own folder under `agents/<agent_id>/keys/` and are git-ignored by `/agents/*/keys/*` in `.gitignore`. Non-secret system and engine settings live in `configs/system_control.json` under `"engine"`.

## 1. Per-Agent Email (`bots_email`)
Copy `configs/templates/keys/email.example.json` into each bot's `keys/` directory:

* `agents/axxbot/keys/email.json`
* `agents/lagbot/keys/email.json`
* `agents/averagebot/keys/email.json`

Set `login_email` + `app_password` to your Google Workspace bot-parent mailbox (with 2FA App Password), and set `alias_email` to that specific bot's Google Workspace alias (e.g., `axxbot@axxanoidstudios.com`, `lagbot@axxanoidstudios.com`, `averagebot@axxanoidstudios.com`).

> **How alias isolation works:** `tools/custom/bots_email.ts` resolves `agentId` from the active Harness execution context (never from LLM arguments), loads only `agents/<agentId>/keys/email.json`, filters IMAP queries with `TO "<alias_email>"`, verifies recipient headers before returning any message body, and sends via SMTP with `From: <Display Name> <<alias_email>>` and `Reply-To: <alias_email>`.

## 2. Axxanoid Studios Remote API (`axxanoid_remote` + `studio_poller.py`)
Copy `configs/templates/keys/studio_remote.example.json` to:

* `agents/axxbot/keys/studio_remote.json`

Fill in `agent_id` (`X-API-AID`, matching `users.name` in Laravel) and `api_key` (`X-API-KEY`, agent password or `TASKS_API_KEY`).

## 3. Clean Hybrid Email Pattern
* **Axxanoid Studios CRM leads (`/api/remote/task-leads`):** `@AxxBot` uses `axxanoid_remote` (`send_lead_email`) so Laravel logs the thread and injects open-pixel + click tracking.
* **Direct alias inbox & non-CRM correspondence:** `@AxxBot`, `@LagBot`, and `@AverageBot` use `bots_email`.
