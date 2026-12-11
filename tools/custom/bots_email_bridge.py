#!/usr/bin/env python3
"""
Zero-dependency Python stdlib IMAP/SMTP bridge for tools/custom/bots_email.ts.
Strictly scopes all IMAP reads to TO <alias_email> and all SMTP sends From <alias_email>.
Reads JSON on stdin so credentials never appear in CLI process arguments.
"""

import email
import imaplib
import json
import smtplib
import ssl
import sys
from email.header import decode_header
from email.message import EmailMessage
from email.utils import formataddr


def decode_mime(value: str) -> str:
    if not value:
        return ""
    parts = decode_header(value)
    out = []
    for chunk, enc in parts:
        if isinstance(chunk, bytes):
            out.append(chunk.decode(enc or "utf-8", errors="replace"))
        else:
            out.append(str(chunk))
    return "".join(out)


def extract_plain_body(msg: email.message.Message) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type()
            disp = str(part.get("Content-Disposition") or "")
            if ctype == "text/plain" and "attachment" not in disp.lower():
                payload = part.get_payload(decode=True)
                if payload is not None:
                    charset = part.get_content_charset() or "utf-8"
                    return payload.decode(charset, errors="replace").strip()
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                payload = part.get_payload(decode=True)
                if payload is not None:
                    charset = part.get_content_charset() or "utf-8"
                    return payload.decode(charset, errors="replace").strip()
        return ""
    payload = msg.get_payload(decode=True)
    if payload is None:
        return ""
    charset = msg.get_content_charset() or "utf-8"
    return payload.decode(charset, errors="replace").strip()


def connect_imap(cfg: dict) -> imaplib.IMAP4_SSL:
    mail = imaplib.IMAP4_SSL(cfg["imap_host"], int(cfg["imap_port"]))
    mail.login(cfg["login_email"], cfg["app_password"])
    folder = cfg.get("imap_folder") or "INBOX"
    status, _ = mail.select(f'"{folder}"' if " " in folder else folder)
    if status != "OK":
        raise RuntimeError(f"Could not select IMAP folder '{folder}'")
    return mail


def list_messages(cfg: dict, unseen_only: bool, query: str, limit: int) -> list:
    alias = cfg["alias_email"].strip()
    mail = connect_imap(cfg)
    try:
        criteria = [f'TO "{alias}"']
        if unseen_only:
            criteria.insert(0, "UNSEEN")
        if query:
            safe_q = query.replace('"', "")
            criteria.append(f'TEXT "{safe_q}"')

        search_str = "(" + " ".join(criteria) + ")"
        typ, data = mail.uid("search", None, search_str)
        if typ != "OK" or not data or not data[0]:
            return []

        uids = data[0].split()
        # Most recent first, capped at limit
        selected = list(reversed(uids))[:limit]
        results = []
        for uid_bytes in selected:
            uid_str = uid_bytes.decode("utf-8", errors="ignore")
            typ2, msg_data = mail.uid("fetch", uid_bytes, "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)])")
            if typ2 != "OK" or not msg_data or not msg_data[0]:
                continue
            raw_hdr = msg_data[0][1]
            parsed = email.message_from_bytes(raw_hdr)
            results.append(
                {
                    "uid": uid_str,
                    "from": decode_mime(parsed.get("From", "")),
                    "to": decode_mime(parsed.get("To", "")),
                    "subject": decode_mime(parsed.get("Subject", "")),
                    "date": parsed.get("Date", ""),
                    "message_id": parsed.get("Message-ID", ""),
                }
            )
        return results
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def read_email_by_uid(cfg: dict, uid: str) -> dict:
    alias = cfg["alias_email"].strip().lower()
    mail = connect_imap(cfg)
    try:
        typ, msg_data = mail.uid("fetch", str(uid).encode("utf-8"), "(RFC822)")
        if typ != "OK" or not msg_data or not msg_data[0] or not isinstance(msg_data[0], tuple):
            raise RuntimeError(f"Message UID '{uid}' not found.")

        parsed = email.message_from_bytes(msg_data[0][1])
        # Strict alias isolation check across recipient headers
        recipient_headers = " ".join(
            [
                decode_mime(parsed.get("To", "")),
                decode_mime(parsed.get("Cc", "")),
                decode_mime(parsed.get("Delivered-To", "")),
                decode_mime(parsed.get("X-Original-To", "")),
            ]
        ).lower()
        if alias not in recipient_headers:
            raise PermissionError(
                f"Access denied: message UID '{uid}' is not addressed to this agent's alias ({alias})."
            )

        body = extract_plain_body(parsed)
        if len(body) > 8000:
            body = body[:8000] + "\n...[TRUNCATED AT 8000 CHARS]"

        return {
            "uid": str(uid),
            "from": decode_mime(parsed.get("From", "")),
            "to": decode_mime(parsed.get("To", "")),
            "subject": decode_mime(parsed.get("Subject", "")),
            "date": parsed.get("Date", ""),
            "message_id": parsed.get("Message-ID", ""),
            "body": body,
        }
    finally:
        try:
            mail.logout()
        except Exception:
            pass


def send_smtp_email(cfg: dict, req: dict) -> dict:
    to_addr = str(req.get("to") or "").strip()
    subject = str(req.get("subject") or "").strip()
    body = str(req.get("body") or "").strip()
    if not (to_addr and subject and body):
        raise ValueError("send_email requires 'to', 'subject', and 'body'.")

    alias = cfg["alias_email"].strip()
    display_name = cfg.get("display_name") or alias

    msg = EmailMessage()
    msg["From"] = formataddr((display_name, alias))
    msg["Reply-To"] = alias
    msg["To"] = to_addr
    msg["Subject"] = subject
    if req.get("reply_to_message_id"):
        msg["In-Reply-To"] = str(req["reply_to_message_id"])
        msg["References"] = str(req["reply_to_message_id"])
    msg.set_content(body)

    context = ssl.create_default_context()
    with smtplib.SMTP(cfg["smtp_host"], int(cfg["smtp_port"]), timeout=20) as server:
        server.ehlo()
        server.starttls(context=context)
        server.ehlo()
        server.login(cfg["login_email"], cfg["app_password"])
        server.send_message(msg, from_addr=alias, to_addrs=[to_addr])

    return {"sent": True, "from": alias, "to": to_addr, "subject": subject}


def main() -> None:
    data = json.loads(sys.stdin.read())
    cfg = data["config"]
    req = data["request"]
    action = str(req.get("action") or "").strip()

    if action == "list_unread":
        limit = min(max(int(req.get("limit") or 10), 1), 25)
        msgs = list_messages(cfg, unseen_only=True, query="", limit=limit)
        print(json.dumps({"success": True, "output": json.dumps(msgs, indent=2)}))
    elif action == "search_inbox":
        limit = min(max(int(req.get("limit") or 10), 1), 25)
        query = str(req.get("query") or "").strip()
        msgs = list_messages(cfg, unseen_only=False, query=query, limit=limit)
        print(json.dumps({"success": True, "output": json.dumps(msgs, indent=2)}))
    elif action == "read_email":
        uid = req.get("uid")
        if not uid:
            raise ValueError("read_email requires 'uid'.")
        msg = read_email_by_uid(cfg, str(uid))
        print(json.dumps({"success": True, "output": json.dumps(msg, indent=2)}))
    elif action == "send_email":
        res = send_smtp_email(cfg, req)
        print(json.dumps({"success": True, "output": json.dumps(res, indent=2)}))
    else:
        raise ValueError(f"Unknown action '{action}'. Use: list_unread, search_inbox, read_email, send_email.")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}))
        sys.exit(0)
