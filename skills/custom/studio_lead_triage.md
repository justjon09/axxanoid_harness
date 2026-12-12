# Skill: studio_lead_triage

## Description
Summarizes inbound Axxanoid Studios leads, assesses engineering fit against local RAG, logs an internal note via `axxanoid_remote` (`{ method, path, body }`), and stages a `ceo`-assigned approval card with a drafted engineering reply.

## Execution Steps
1. If not already given a lead payload on your Workboard card, call `axxanoid_remote` with `{"method": "GET", "path": "/api/remote/task-leads?status=new"}`.
2. Call `rag_search` (`knowledge`) to ground technical capability fit for Axxanoid Studios LLC.
3. Produce a tight engineering brief from the lead's requirements/spec answers:
   - **Lead Summary:** Client, category, requested scope, stack, timeline, and budget range.
   - **Engineering Fit:** High / Medium / Low with 1-sentence rationale.
   - **Draft Reply:** Direct, peer-level senior engineer response proposing concrete next steps (never fabricating fixed quotes or guarantees).
4. Log the internal note via `axxanoid_remote`:
   `{"method": "POST", "path": "/api/remote/task-leads/<id>/notes", "body": {"author_name": "AxxBot", "note": "<summary + fit + draft reply>"}}`
5. Mark the lead `reviewed` via `axxanoid_remote`:
   `{"method": "PATCH", "path": "/api/remote/task-leads/<id>", "body": {"status": "reviewed"}}`
6. Call `workboard_create` with `assignee: "ceo"` to stage the drafted reply (`lead_id`, `subject`, `body`) for approval before calling `axxanoid_remote` (`POST /api/remote/task-leads/<id>/emails`).
7. If running on a Workboard card, call `workboard_mutate` to mark your own card `done`.
