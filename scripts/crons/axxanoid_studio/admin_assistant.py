#!/usr/bin/env python3
"""
Phase 6 — Local Admin Engineering Assistant (M4 Pro -> /api/remote/leads)

Polls GET /api/remote/leads (covering all inbound Contact.jsx leads, not just agent_task),
summarizes each inbound inquiry against Axxanoid Studios local RAG, drafts a ready-to-send
engineering reply, posts internal notes back to /api/remote/leads/{id}/notes, and stages
a CEO review card on the Harness Kanban board.
"""

import json
import re
from typing import Any, Dict

from config import ADMIN_MODEL, CRON_MODE, STUDIO_API_BASE
from remote_client import (
    LocalStateStore,
    StudioRemoteClient,
    broadcast_chat,
    call_local_llm,
    query_local_rag,
    stage_workboard_card,
)

AGENT_NAME = "axxanoid_studio_admin"

SYSTEM_PROMPT = """You are the Axxanoid Studios LLC Local Admin Engineering Assistant running on an Apple M4 Pro.
Given an inbound Contact.jsx lead and Axxanoid Studios local RAG context, respond with STRICT JSON (no markdown fences):
{
  "lead_summary": "Bullet or 2-3 sentence summary of who reached out, project scope, tech stack, and urgency.",
  "engineering_fit": "High | Medium | Low — concise rationale against Axxanoid Studios capabilities.",
  "draft_reply_subject": "Concise reply subject line.",
  "draft_reply_body": "Warm, peer-level engineering reply ready for Jeremy to review and send."
}
Never fabricate pricing quotes or delivery dates not explicitly provided."""


def _parse_json_reply(raw: str) -> Dict[str, str]:
    cleaned = raw.strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, re.IGNORECASE)
    if fence:
        cleaned = fence.group(1).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return {
                "lead_summary": str(parsed.get("lead_summary", "")).strip(),
                "engineering_fit": str(parsed.get("engineering_fit", "Medium")).strip(),
                "draft_reply_subject": str(parsed.get("draft_reply_subject", "Re: Your inquiry to Axxanoid Studios")).strip(),
                "draft_reply_body": str(parsed.get("draft_reply_body", "")).strip(),
            }
    except Exception:
        pass
    return {
        "lead_summary": cleaned[:500],
        "engineering_fit": "Review needed",
        "draft_reply_subject": "Re: Your inquiry to Axxanoid Studios",
        "draft_reply_body": cleaned,
    }


def process_contact_lead(client: StudioRemoteClient, state: LocalStateStore, lead: Dict[str, Any]) -> None:
    lead_id = str(lead.get("id") or lead.get("_id") or lead.get("lead_id") or "")
    if not lead_id:
        return

    # Let tasks_agent.py handle agent_task leads so work is never duplicated
    lead_type = str(lead.get("type") or lead.get("category") or lead.get("source") or "").lower()
    if lead_type == "agent_task":
        return

    if state.is_processed(AGENT_NAME, lead_id):
        return

    sender_name = lead.get("name") or "Prospect"
    sender_email = lead.get("email") or ""
    message_text = lead.get("message") or lead.get("details") or json.dumps(lead)

    print(f"[STUDIO_ADMIN] Summarizing inbound Contact.jsx lead #{lead_id} ({sender_name}) on {ADMIN_MODEL}...")

    rag_context = query_local_rag(f"Axxanoid Studios engineering services and capabilities for: {message_text[:300]}")
    user_prompt = (
        f"Lead ID: {lead_id}\n"
        f"Name: {sender_name}\n"
        f"Email: {sender_email}\n"
        f"Raw Contact.jsx Payload:\n{json.dumps(lead, indent=2)}\n\n"
        f"Local RAG Context (Axxanoid Studios):\n{rag_context or 'No additional RAG hits.'}"
    )

    raw_output = call_local_llm(SYSTEM_PROMPT, user_prompt, model=ADMIN_MODEL, temperature=0.3)
    result = _parse_json_reply(raw_output)

    note_body = (
        f"[M4 Pro Admin Engineering Assistant | {ADMIN_MODEL}]\n\n"
        f"Fit: {result['engineering_fit']}\n"
        f"Summary: {result['lead_summary']}\n\n"
        f"--- DRAFT REPLY ---\n"
        f"Subject: {result['draft_reply_subject']}\n\n"
        f"{result['draft_reply_body']}"
    )
    client.post_note(lead_id, note_body, author="m4-admin-engineering-assistant")

    if CRON_MODE == "raw" and result["draft_reply_body"]:
        client.send_tracked_email(lead_id, result["draft_reply_subject"], result["draft_reply_body"])
        client.update_status(lead_id, "replied")
        state.mark_processed(AGENT_NAME, lead_id, "replied_raw")
        broadcast_chat(
            "STUDIO_ADMIN",
            f"Summarized & replied to Contact.jsx lead #{lead_id} ({sender_name}). Fit: {result['engineering_fit']}",
        )
    else:
        card_id = stage_workboard_card(
            title=f"[LEAD TRIAGE] #{lead_id} — {sender_name} ({result['engineering_fit']})",
            description=(
                f"Inbound Contact.jsx lead summarized and logged to Axxanoid Studios notes.\n\n"
                f"Summary: {result['lead_summary']}\n\n"
                f"Inspect the drafted reply in Result Payload and send via @AxxBot (`axxanoid_remote` -> `send_email`) when ready."
            ),
            assignee="ceo",
            result_payload={
                "lead_id": lead_id,
                "name": sender_name,
                "email": sender_email,
                "engineering_fit": result["engineering_fit"],
                "lead_summary": result["lead_summary"],
                "draft_reply_subject": result["draft_reply_subject"],
                "draft_reply_body": result["draft_reply_body"],
            },
        )
        state.mark_processed(AGENT_NAME, lead_id, "staged_ceo")
        broadcast_chat(
            "STUDIO_ADMIN",
            f"New Contact.jsx lead #{lead_id} ({sender_name}) triaged -> CEO review card [{card_id}].\nFit: {result['engineering_fit']}",
        )


def main() -> None:
    if not STUDIO_API_BASE:
        print("[STUDIO_ADMIN] AXXANOID_STUDIO_API_BASE not configured in .env. Skipping poll.")
        return

    client = StudioRemoteClient()
    state = LocalStateStore()

    try:
        leads = client.get_all_leads(status="new")
        print(f"[STUDIO_ADMIN] Polled /api/remote/leads -> {len(leads)} lead(s) returned.")
        for lead in leads:
            process_contact_lead(client, state, lead)
    except Exception as exc:
        print(f"[STUDIO_ADMIN ERROR] {exc}")


if __name__ == "__main__":
    main()
