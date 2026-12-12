#!/usr/bin/env python3
"""
Alias-scoped IMAP/SMTP bridge for tools/custom/bots_email.ts (Python stdlib only).
Reads JSON from stdin so credentials never appear in process argv.
"""

import email
from email.header import decode_header
from email.message import EmailMessage
from email.utils import formataddr
import imaplib
import json
import smtplib
import sys
from typing import Any, Dict, List


def _decode_mime(value: str) -> str:
    if not value:
        return ""
    parts = decode_header(value)
    decoded: List[str] = []
    for chunk, charset in parts:
        if isinstance(chunk, bytes):
            decoded.append(chunk.decode(charset or "utf-8", errors="replace"))
        else:
            decoded.append(str(chunk))
    return "".join(decoded).strip()


def _extract_body(msg: email.message.Message) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type()
            disp = str(part.get("Content-Disposition") or "")
            if ctype == "text/plain" and "attachment" not in disp.lower():
                payload = part.get_payload(decode=True)
                if payload is not None:
                    return payload.decode(part.get_content_charset() or "utf-8", errors="replace")
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                payload = part.get_payload(decode=True)
                if payload is not None:
                    return payload.decode(part.get_content_charset() or "utf-8", errors="replace")
        return ""
    payload = msg.get_payload(decode=True)
    if payload is None:
        return ""
    return payload.decode(msg.get_content_charset() or "utf-8", errors="replace")


def _matches_alias(msg: email.message.Message, alias_email: str) -> bool:
    alias = alias_email.lower().strip()
    recipient_headers = [
        str(msg.get("To") or ""),
        str(msg.get("Cc") or ""),
        str(msg.get("Delivered-To") or ""),
        str(msg.get("X-Original-To") or ""),
    ]
    return any(alias in hdr.lower() for hdr in recipient_headers)


def _imap_connect(cfg: Dict[str, Any]) -> imaplib.IMAP4_SSL:
    mail = imaplib.IMAP4_SSL(cfg["imap_host"], int(cfg.get("imap_port", 993)))
    mail.login(cfg["login_email"], cfg["app_password"])
    mail.select(cfg.get("imap_folder", "INBOX"))
    return mail


def _list_messages(cfg: Dict[str, Any], req: Dict[str, Any], unread_only: bool) -> Dict[str, Any]:
    limit = max(1, min(int(req.get("limit", 10)), 25))
    alias = cfg["alias_email"]
    query = str(req.get("query") or "").replace('"', "").strip()

    criteria_parts: List[str] = [f'TO "{alias}"']
    if unread_only:
        criteria_parts.append("UNSEEN")
    if query:
        criteria_parts.append(f'TEXT "{query}"')
    search_expr = "(" + " ".join(criteria_parts) + ")"

    mail = _imap_connect(cfg)
    try:
        status, data = mail.uid("search", None, search_expr)
        if status != "OK":
            return {"success": False, "error": f"IMAP search failed: {status}"}

        uids = data[0].split() if data and data[0] else []
        uids = list(reversed(uids))[:limit]
        items: List[Dict[str, Any]] = []

        for uid_bytes in uids:
            uid_str = uid_bytes.decode("utf-8", errors="ignore")
            f_status, msg_data = mail.uid("fetch", uid_str, "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)])")
            if f_status != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                continue
            hdr_msg = email.message_from_bytes(msg_data[0][1])
            items.append({
                "uid": uid_str,
                "from": _decode_mime(str(hdr_msg.get("From") or "")),
                "to": _decode_mime(str(hdr_msg.get("To") or "")),
                "subject": _decode_mime(str(hdr_msg.get("Subject") or "")),
                "date": str(hdr_msg.get("Date") or ""),
                "message_id": str(hdr_msg.get("Message-ID") or ""),
            })

        return {
            "success": True,
            "output": json.dumps({"alias": alias, "count": len(items), "messages": items}, indent=2)
        }
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def _read_email(cfg: Dict[str, Any], req: Dict[str, Any]) -> Dict[str, Any]:
    uid = str(req.get("uid") or "").strip()
    if not uid:
        return {"success": False, "error": "read_email requires 'uid'."}

    alias = cfg["alias_email"]
    mail = _imap_connect(cfg)
    try:
        status, msg_data = mail.uid("fetch", uid, "(RFC822)")
        if status != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
            return {"success": False, "error": f"Message UID {uid} not found."}

        parsed = email.message_from_bytes(msg_data[0][1])
        if not _matches_alias(parsed, alias):
            return {"success": False, "error": f"Access denied: UID {uid} is not addressed to {alias}."}

        # Explicitly mark as Seen so Gmail IMAP removes it from list_unread
        mail.uid("store", uid, "+FLAGS", r"(\Seen)")

        result = {
            "uid": uid,
            "alias": alias,
            "from": _decode_mime(str(parsed.get("From") or "")),
            "to": _decode_mime(str(parsed.get("To") or "")),
            "subject": _decode_mime(str(parsed.get("Subject") or "")),
            "date": str(parsed.get("Date") or ""),
            "message_id": str(parsed.get("Message-ID") or ""),
            "body": _extract_body(parsed)[:8000],
        }
        return {"success": True, "output": json.dumps(result, indent=2)}
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def _mark_read(cfg: Dict[str, Any], req: Dict[str, Any]) -> Dict[str, Any]:
    uid = str(req.get("uid") or "").strip()
    if not uid:
        return {"success": False, "error": "mark_read requires 'uid'."}

    alias = cfg["alias_email"]
    mail = _imap_connect(cfg)
    try:
        status, msg_data = mail.uid("fetch", uid, "(BODY.PEEK[HEADER.FIELDS (TO CC DELIVERED-TO X-ORIGINAL-TO)])")
        if status != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
            return {"success": False, "error": f"Message UID {uid} not found."}

        parsed = email.message_from_bytes(msg_data[0][1])
        if not _matches_alias(parsed, alias):
            return {"success": False, "error": f"Access denied: UID {uid} is not addressed to {alias}."}

        mail.uid("store", uid, "+FLAGS", r"(\Seen)")
        return {"success": True, "output": json.dumps({"marked_read": True, "uid": uid, "alias": alias}, indent=2)}
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def _send_email(cfg: Dict[str, Any], req: Dict[str, Any]) -> Dict[str, Any]:
    to_addr = str(req.get("to") or "").strip()
    subject = str(req.get("subject") or "").strip()
    body = str(req.get("body") or "").strip()
    reply_to_id = str(req.get("reply_to_message_id") or "").strip()

    if not to_addr or not subject or not body:
        return {"success": False, "error": "send_email requires 'to', 'subject', and 'body'."}

    alias = cfg["alias_email"]
    display_name = cfg.get("display_name") or alias

    msg = EmailMessage()
    msg["From"] = formataddr((display_name, alias))
    msg["Reply-To"] = alias
    msg["To"] = to_addr
    msg["Subject"] = subject
    if reply_to_id:
        msg["In-Reply-To"] = reply_to_id
        msg["References"] = reply_to_id
    msg.set_content(body)

    with smtplib.SMTP(cfg["smtp_host"], int(cfg.get("smtp_port", 587)), timeout=20) as server:
        server.ehlo()
        server.starttls()
        server.ehlo()
        server.login(cfg["login_email"], cfg["app_password"])
        server.send_message(msg)

    return {
        "success": True,
        "output": json.dumps({"sent": True, "from": alias, "to": to_addr, "subject": subject}, indent=2)
    }


def main() -> None:
    try:
        raw = sys.stdin.read()
        data = json.loads(raw)
        cfg = data["config"]
        req = data["request"]
        action = str(req.get("action") or "").strip()

        if action == "list_unread":
            res = _list_messages(cfg, req, unread_only=True)
        elif action == "search_inbox":
            res = _list_messages(cfg, req, unread_only=False)
        elif action == "read_email":
            res = _read_email(cfg, req)
        elif action == "mark_read":
            res = _mark_read(cfg, req)
        elif action == "send_email":
            res = _send_email(cfg, req)
        else:
            res = {"success": False, "error": f"Unknown action '{action}'. Use: list_unread, search_inbox, read_email, mark_read, send_email."}
    except Exception as exc:
        res = {"success": False, "error": str(exc)}

    sys.stdout.write(json.dumps(res))


if __name__ == "__main__":
    main()
