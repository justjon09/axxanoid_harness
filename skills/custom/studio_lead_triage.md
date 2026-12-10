# Skill: studio_lead_triage

## Description
Summarizes inbound `Contact.jsx` leads from Axxanoid Studios (`/api/remote/leads`), drafts tailored engineering replies, logs internal notes, and stages CEO approval cards.

## Execution Steps
1. Call `axxanoid_remote` with `{"action": "list_leads", "status": "new"}` to fetch recent inbound contact inquiries.
2. Call `rag_search` (`knowledge`) to ground technical capability fit and positioning for Axxanoid Studios LLC.
3. For each new lead, produce:
   - **Lead Summary:** Sender, company, requested scope, tech stack, urgency, and fit assessment.
   - **Draft Reply:** Concise, peer-level engineering response with concrete next steps.
4. Call `axxanoid_remote` (`action: "post_note"`) to attach the summary and draft reply to the lead record.
5. Call `workboard_create` with `assignee: "ceo"` to stage the drafted reply for one-click review before sending via `axxanoid_remote` (`action: "send_email"`).
