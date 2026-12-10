# Skill: studio_lead_triage

## Description
Summarizes inbound `Contact.jsx` spec-wizard leads (`hours | task | project`), assesses engineering fit against local RAG, logs an internal note via `axxanoid_remote`, and stages a `ceo`-assigned approval card with a drafted engineering reply.

## Execution Steps
1. If not already given a lead payload on your Workboard card, call `axxanoid_remote` with `{"action": "list_leads", "status": "new"}` (or `list_task_leads` if inspecting task leads).
2. Call `rag_search` (`knowledge`) to ground technical capability fit for Axxanoid Studios LLC.
3. Produce a tight engineering brief from `spec_answers` (`project_types`, `stack`, `timeline`, `system_state`, `budget_range`, `requirements`):
   - **Lead Summary:** Client, category, requested scope, stack, timeline, and budget range.
   - **Engineering Fit:** High / Medium / Low with 1-sentence rationale.
   - **Draft Reply:** Direct, peer-level senior engineer response proposing concrete next steps (never fabricating fixed quotes or guarantees).
4. Call `axxanoid_remote` with `{"action": "add_lead_note", "lead_id": "<id>", "author_name": "AxxBot", "note": "<summary + fit + draft reply>"}`.
5. Call `axxanoid_remote` with `{"action": "update_lead_status", "lead_id": "<id>", "status": "reviewed"}`.
6. Call `workboard_create` with `assignee: "ceo"` to stage the drafted reply for approval before calling `send_lead_email`.
7. If running on a Workboard card, call `workboard_mutate` to mark your own card `done`.
