#!/usr/bin/env python3
"""
Phase 6 — Local "tasks" Agent (M4 Pro -> /api/remote/task-leads)

Polls GET /api/remote/task-leads (and optionally IMAP AgentTaskNotification emails),
executes tasks locally on M4 Pro (Qwen 2.5 14B / Llama 3.1 8B + local ChromaDB RAG),
posts structured engineering notes, updates lead status, and either:
  - CRON_MODE=workboard_stage (default): stages a CEO review card on the Harness Kanban board
  - CRON_MODE=raw: sends the tracked client email via /api/remote/leads/{id}/email and marks completed
"""

import email
import imaplib
import json
import re
from typing import Any, Dict, List

from config import (
    CRON_MODE,
    IMAP_HOST,
    IMAP_PASS,
    IMAP_PORT,
    IMAP_SUBJECT_FILTER,
    IMAP_USER,
    STUDIO_API_BASE,
    TASKS_MODEL,
)
from remote_client import (
    LocalStateStore,
    StudioRemoteClient,
    broadcast_chat,
    call_local_llm,
    query_local_rag,
    stage_workboard_card,
)

AGENT_NAME = "axxanoid_studio_tasks"

SYSTEM_PROMPT = """You are the Axxanoid Studios LLC Local Tasks Agent running on an Apple M4 Pro.
Given an inbound `agent_task` lead and Axxanoid Studios local RAG knowledge, execute the task thoroughly
and respond with STRICT JSON (no markdown fences) containing:
{
  "execution_summary": "Concise 2-3 sentence summary of what you completed.",
  "internal_note": "Detailed technical/engineering note to store on the lead record.",
  "client_email_subject": "Clear, professional email subject line.",
  "client_email_body": "Ready-to-send tracked client email body signed by Axxanoid Studios LLC."
}
Never invent external links, prices, or promises not grounded in the provided context."""


def _parse_json_reply(raw: str) -> Dict[str, str]:
    cleaned = raw.strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, re.IGNORECASE)
    if fence:
        cleaned = fence.group(1).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return {
                "execution_summary": str(parsed.get("execution_summary", "")).strip(),
                "internal_note": str(parsed.get("internal_note", cleaned)).strip(),
                "client_email_subject": str(parsed.get("client_email_subject", "Update from Axxanoid Studios")).strip(),
                "client_email_body": str(parsed.get("client_email_body", "")).strip(),
            }
    except Exception:
        pass
    return {
        "execution_summary": "Executed task locally on M4 Pro.",
        "internal_note": cleaned,
        "client_email_subject": "Update from Axxanoid Studios",
        "client_email_body": cleaned,
    }


def poll_imap_notifications(state: LocalStateStore) -> List[Dict[str, Any]]:
    """Optional IMAP check for AgentTaskNotification emails."""
    if not (IMAP_HOST and IMAP_USER and IMAP_PASS):
        return []

    found: List[Dict[str, Any]] = []
    try:
        mail = imaplib.IMAP4_SSL(IMAP_HOST, IMAP_PORT)
        mail.login(IMAP_USER, IMAP_PASS)
        mail.select("INBOX")
        typ, data = mail.search(None, f'(UNSEEN SUBJECT "{IMAP_SUBJECT_FILTER}")')
        if typ == "OK" and data and data[0]:
            for num in data[0].split():
                uid = num.decode("utf-8", errors="ignore")
                if state.is_processed(f"{AGENT_NAME}_imap", uid):
                    continue
                _, msg_data = mail.fetch(num, "(RFC822)")
                raw_msg = msg_data[0][1]
                parsed = email.message_from_bytes(raw_msg)
                subject = parsed.get("Subject", "")
                sender = parsed.get("From", "")
                body_text = ""
                if parsed.is_multipart():
                    for part in parsed.walk():
                        if part.get_content_type() == "text/plain":
                            body_text = part.get_payload(decode=True).decode("utf-8", errors="replace")
                            break
                else:
                    body_text = parsed.get_payload(decode=True).decode("utf-8", errors="replace")
                found.append({"uid": uid, "subject": subject, "from": sender, "body": body_text[:4000]})
        mail.logout()
    except Exception as exc:
        print(f"[STUDIO_TASKS] IMAP poll skipped/failed: {exc}")
    return found


def process_task_lead(client: StudioRemoteClient, state: LocalStateStore, lead: Dict[str, Any]) -> None:
    lead_id = str(lead.get("id") or lead.get("_id") or lead.get("lead_id") or "")
    if not lead_id:
        return
    if state.is_processed(AGENT_NAME, lead_id):
        return

    client_name = lead.get("name") or lead.get("client_name") or "Client"
    client_email = lead.get("email") or ""
    task_message = lead.get("message") or lead.get("task") or lead.get("description") or json.dumps(lead)

    print(f"[STUDIO_TASKS] Processing task lead #{lead_id} ({client_name}) on {TASKS_MODEL}...")

    try:
        client.update_status(lead_id, "in_progress")
    except Exception as exc:
        print(f"[STUDIO_TASKS] Warning: could not mark #{lead_id} in_progress: {exc}")

    rag_context = query_local_rag(f"Axxanoid Studios capabilities and context for: {task_message[:300]}")
    user_prompt = (
        f"Lead ID: {lead_id}\n"
        f"Client: {client_name} <{client_email}>\n"
        f"Lead Payload:\n{json.dumps(lead, indent=2)}\n\n"
        f"Local RAG Context (Axxanoid Studios):\n{rag_context or 'No additional RAG hits.'}"
    )

    raw_output = call_local_llm(SYSTEM_PROMPT, user_prompt, model=TASKS_MODEL, temperature=0.2)
    result = _parse_json_reply(raw_output)

    # Post structured internal note back to Axxanoid Studios backend
    client.post_note(
        lead_id,
        f"[M4 Pro Local Tasks Agent | {TASKS_MODEL}]\n\n"
        f"Summary: {result['execution_summary']}\n\n"
        f"Engineering Notes:\n{result['internal_note']}\n\n"
        f"Draft Client Email Subject: {result['client_email_subject']}\n"
        f"Draft Client Email Body:\n{result['client_email_body']}",
        author="m4-local-tasks-agent",
    )

    if CRON_MODE == "raw" and result["client_email_body"]:
        client.send_tracked_email(lead_id, result["client_email_subject"], result["client_email_body"])
        client.update_status(lead_id, "completed")
        state.mark_processed(AGENT_NAME, lead_id, "completed_raw")
        broadcast_chat(
            "STUDIO_TASKS",
            f"Completed task lead #{lead_id} ({client_name}) & sent tracked email.\nSummary: {result['execution_summary']}",
        )
    else:
        client.update_status(lead_id, "awaiting_review")
        card_id = stage_workboard_card(
            title=f"[STUDIO TASK QA] Lead #{lead_id} — {client_name}",
            description=(
                f"Local Tasks Agent executed task lead #{lead_id} and posted internal notes.\n\n"
                f"Summary: {result['execution_summary']}\n\n"
                f"Review the drafted tracked email in Result Payload, then approve dispatch via @AxxBot (`axxanoid_remote` -> `send_email`)."
            ),
            assignee="ceo",
            result_payload={
                "lead_id": lead_id,
                "client_name": client_name,
                "client_email": client_email,
                "email_subject": result["client_email_subject"],
                "email_body": result["client_email_body"],
                "internal_note": result["internal_note"],
            },
        )
        state.mark_processed(AGENT_NAME, lead_id, "staged_ceo")
        broadcast_chat(
            "STUDIO_TASKS",
            f"Staged CEO QA card [{card_id}] for task lead #{lead_id} ({client_name}).\nSummary: {result['execution_summary']}",
        )


def main() -> None:
    if not STUDIO_API_BASE:
        print("[STUDIO_TASKS] AXXANOID_STUDIO_API_BASE not configured in .env. Skipping poll.")
        return

    client = StudioRemoteClient()
    state = LocalStateStore()

    # 1. Poll /api/remote/task-leads
    try:
        leads = client.get_task_leads(status="new")
        print(f"[STUDIO_TASKS] Polled /api/remote/task-leads -> {len(leads)} lead(s) returned.")
        for lead in leads:
            process_task_lead(client, state, lead)
    except Exception as exc:
        print(f"[STUDIO_TASKS ERROR] {exc}")

    # 2. Optional IMAP AgentTaskNotification check
    imap_alerts = poll_imap_notifications(state)
    for alert in imap_alerts:
        card_id = stage_workboard_card(
            title=f"[IMAP TASK ALERT] {alert['subject']}",
            description=f"From: {alert['from']}\n\n{alert['body']}",
            assignee="axxbot",
            result_payload=alert,
        )
        state.mark_processed(f"{AGENT_NAME}_imap", alert["uid"], "staged")
        broadcast_chat("STUDIO_TASKS", f"Ingested AgentTaskNotification email -> staged card [{card_id}].")


if __name__ == "__main__":
    main()
