#!/usr/bin/env python3
"""
Phase 6 — Thin Axxanoid Studios Poller (Zero LLM Calls)

Polls:
  1. GET /api/remote/task-leads?status=new  -> enqueues Workboard card for @AxxBot (studio_task_execution)
  2. GET /api/remote/leads?status=new       -> enqueues Workboard card for @AxxBot (studio_lead_triage)
  3. Optional IMAP AgentTaskNotification    -> enqueues Workboard card for @AxxBot

All reasoning, RAG retrieval, tool execution (web_fetch, write_file, axxanoid_remote),
and CEO QA card staging happen inside @AxxBot's real multi-step orchestrator loop.
"""

import email
import imaplib
import json
from typing import Any, Dict, List

from config import (
    IMAP_ALIAS,
    IMAP_FOLDER,
    IMAP_HOST,
    IMAP_PASS,
    IMAP_PORT,
    IMAP_SUBJECT_FILTER,
    IMAP_USER,
    POLL_ALL_LEADS,
    STUDIO_API_BASE,
    STUDIO_REMOTE_API_KEY,
)
from remote_client import (
    LocalStateStore,
    StudioRemotePollerClient,
    broadcast_chat,
    enqueue_axxbot_card,
)


def poll_imap_notifications(state: LocalStateStore) -> List[Dict[str, Any]]:
    if not (IMAP_HOST and IMAP_USER and IMAP_PASS):
        return []
    found: List[Dict[str, Any]] = []
    try:
        mail = imaplib.IMAP4_SSL(IMAP_HOST, IMAP_PORT)
        mail.login(IMAP_USER, IMAP_PASS)
        mail.select(IMAP_FOLDER)
        criteria = f'(UNSEEN SUBJECT "{IMAP_SUBJECT_FILTER}"'
        if IMAP_ALIAS:
            criteria += f' TO "{IMAP_ALIAS}"'
        criteria += ")"
        typ, data = mail.search(None, criteria)
        if typ == "OK" and data and data[0]:
            for num in data[0].split():
                uid = num.decode("utf-8", errors="ignore")
                if state.is_seen("imap_task_alert", uid):
                    continue
                _, msg_data = mail.fetch(num, "(RFC822)")
                parsed = email.message_from_bytes(msg_data[0][1])
                body_text = ""
                if parsed.is_multipart():
                    for part in parsed.walk():
                        if part.get_content_type() == "text/plain":
                            body_text = part.get_payload(decode=True).decode("utf-8", errors="replace")
                            break
                else:
                    body_text = parsed.get_payload(decode=True).decode("utf-8", errors="replace")
                found.append(
                    {
                        "uid": uid,
                        "subject": parsed.get("Subject", ""),
                        "from": parsed.get("From", ""),
                        "body": body_text[:4000],
                    }
                )
        mail.logout()
    except Exception as exc:
        print(f"[STUDIO_POLLER] IMAP poll skipped/failed: {exc}")
    return found


def enqueue_task_lead(state: LocalStateStore, lead: Dict[str, Any]) -> None:
    lead_id = str(lead.get("id") or lead.get("lead_id") or "")
    if not lead_id or state.is_seen("task_lead", lead_id):
        return

    client_name = lead.get("name") or lead.get("client_name") or "Client"
    task_slug = lead.get("task_slug") or (lead.get("task_payload") or {}).get("task_slug") or "agent_task"

    description = (
        f"Execute the `studio_task_execution` skill for Axxanoid Studios task lead #{lead_id} ({task_slug}).\n\n"
        f"Lead Payload:\n{json.dumps(lead, indent=2)[:6000]}"
    )
    card_id = enqueue_axxbot_card(
        title=f"[STUDIO TASK] #{lead_id} — {task_slug} ({client_name})",
        description=description,
        result_payload={"source": "api/remote/task-leads", "lead_id": lead_id, "task_slug": task_slug},
    )
    state.mark_seen("task_lead", lead_id, card_id)
    broadcast_chat("STUDIO_POLLER", f"Queued new task lead #{lead_id} ({task_slug}) for @AxxBot -> [{card_id}]")
    print(f"[STUDIO_POLLER] Enqueued task lead #{lead_id} -> {card_id}")


def enqueue_contact_lead(state: LocalStateStore, lead: Dict[str, Any]) -> None:
    lead_id = str(lead.get("id") or lead.get("lead_id") or "")
    if not lead_id:
        return

    # Skip agent_task leads (handled via /api/remote/task-leads)
    category = str(lead.get("service_category") or lead.get("type") or "").lower()
    if category == "agent_task" or state.is_seen("task_lead", lead_id) or state.is_seen("contact_lead", lead_id):
        return

    client_name = lead.get("name") or "Prospect"
    label = category or "contact"

    description = (
        f"Execute the `studio_lead_triage` skill for inbound Contact.jsx lead #{lead_id} ({label}).\n\n"
        f"Lead Payload:\n{json.dumps(lead, indent=2)[:6000]}"
    )
    card_id = enqueue_axxbot_card(
        title=f"[LEAD TRIAGE] #{lead_id} — {label} ({client_name})",
        description=description,
        result_payload={"source": "api/remote/leads", "lead_id": lead_id, "service_category": label},
    )
    state.mark_seen("contact_lead", lead_id, card_id)
    broadcast_chat("STUDIO_POLLER", f"Queued Contact.jsx lead #{lead_id} ({client_name}) for @AxxBot -> [{card_id}]")
    print(f"[STUDIO_POLLER] Enqueued contact lead #{lead_id} -> {card_id}")


def main() -> None:
    if not (STUDIO_API_BASE and STUDIO_REMOTE_API_KEY):
        print("[STUDIO_POLLER] AXXANOID_STUDIO_API_BASE or AXXANOID_REMOTE_API_KEY not set in .env. Skipping poll.")
        return

    client = StudioRemotePollerClient()
    state = LocalStateStore()

    # 1. Poll /api/remote/task-leads
    try:
        task_leads = client.get_task_leads(status="new")
        print(f"[STUDIO_POLLER] /api/remote/task-leads -> {len(task_leads)} new lead(s).")
        for lead in task_leads:
            enqueue_task_lead(state, lead)
    except Exception as exc:
        print(f"[STUDIO_POLLER ERROR] task-leads poll failed: {exc}")

    # 2. Poll /api/remote/leads (all Contact.jsx leads, optional if route mounted)
    if POLL_ALL_LEADS:
        try:
            all_leads = client.get_all_leads(status="new")
            if all_leads is None:
                print("[STUDIO_POLLER] /api/remote/leads returned 404 (not mounted yet); skipping.")
            else:
                print(f"[STUDIO_POLLER] /api/remote/leads -> {len(all_leads)} new lead(s).")
                for lead in all_leads:
                    enqueue_contact_lead(state, lead)
        except Exception as exc:
            print(f"[STUDIO_POLLER ERROR] leads poll failed: {exc}")

    # 3. Optional IMAP AgentTaskNotification check
    for alert in poll_imap_notifications(state):
        card_id = enqueue_axxbot_card(
            title=f"[IMAP TASK ALERT] {alert['subject']}",
            description=(
                f"Execute `studio_task_execution` for this AgentTaskNotification email.\n\n"
                f"From: {alert['from']}\n\n{alert['body']}"
            ),
            result_payload=alert,
        )
        state.mark_seen("imap_task_alert", alert["uid"], card_id)
        broadcast_chat("STUDIO_POLLER", f"Ingested IMAP AgentTaskNotification -> @AxxBot card [{card_id}]")


if __name__ == "__main__":
    main()
