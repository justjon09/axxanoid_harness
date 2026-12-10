import json
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib import error, parse, request

from config import (
    HARNESS_API_URL,
    HARNESS_DB_PATH,
    STATE_DB_PATH,
    STUDIO_API_BASE,
    STUDIO_REMOTE_AGENT_ID,
    STUDIO_REMOTE_API_KEY,
)


class LocalStateStore:
    """Tracks ingested lead IDs and IMAP UIDs so studio_poller never duplicates cards."""

    def __init__(self, db_path: Path = STATE_DB_PATH):
        self.db_path = db_path
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS seen_items (
                source TEXT NOT NULL,
                item_key TEXT NOT NULL,
                card_id TEXT,
                seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (source, item_key)
            )
            """
        )
        self.conn.commit()

    def is_seen(self, source: str, item_key: str) -> bool:
        cur = self.conn.execute(
            "SELECT 1 FROM seen_items WHERE source = ? AND item_key = ?",
            (source, str(item_key)),
        )
        return cur.fetchone() is not None

    def mark_seen(self, source: str, item_key: str, card_id: str) -> None:
        self.conn.execute(
            """
            INSERT OR REPLACE INTO seen_items (source, item_key, card_id, seen_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (source, str(item_key), card_id),
        )
        self.conn.commit()


class StudioRemotePollerClient:
    """Zero-dependency HTTP poller for Axxanoid Studios Laravel /api/remote/* endpoints."""

    def __init__(
        self,
        base_url: str = STUDIO_API_BASE,
        agent_id: str = STUDIO_REMOTE_AGENT_ID,
        api_key: str = STUDIO_REMOTE_API_KEY,
    ):
        self.base_url = base_url.rstrip("/")
        self.agent_id = agent_id
        self.api_key = api_key

    def _headers(self) -> Dict[str, str]:
        return {
            "X-API-AID": self.agent_id,
            "X-API-KEY": self.api_key,
            "Accept": "application/json",
            "Content-Type": "application/json",
            "User-Agent": "AxxanoidHarness-StudioPoller/1.0",
        }

    def _get_json(self, path: str) -> Any:
        if not self.base_url or not self.api_key:
            raise RuntimeError("AXXANOID_STUDIO_API_BASE and AXXANOID_REMOTE_API_KEY must be set in .env.")
        url = f"{self.base_url}{path}"
        req = request.Request(url, headers=self._headers(), method="GET")
        try:
            with request.urlopen(req, timeout=20) as resp:
                raw = resp.read().decode("utf-8").strip()
                return json.loads(raw) if raw else {}
        except error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:400]
            raise RuntimeError(f"HTTP {exc.code} GET {url}: {body}") from exc
        except error.URLError as exc:
            raise RuntimeError(f"Network error GET {url}: {exc.reason}") from exc

    @staticmethod
    def _unwrap_list(resp: Any) -> List[Dict[str, Any]]:
        if isinstance(resp, list):
            return resp
        if isinstance(resp, dict):
            for key in ("leads", "task_leads", "data", "items", "results"):
                if isinstance(resp.get(key), list):
                    return resp[key]
        return []

    def get_task_leads(self, status: str = "new", task_slug: Optional[str] = None) -> List[Dict[str, Any]]:
        params: Dict[str, str] = {"status": status}
        if task_slug:
            params["task_slug"] = task_slug
        resp = self._get_json(f"/api/remote/task-leads?{parse.urlencode(params)}")
        return self._unwrap_list(resp)

    def get_all_leads(self, status: str = "new") -> Optional[List[Dict[str, Any]]]:
        """Returns list of inbound Contact.jsx leads, or None if /api/remote/leads is not yet mounted (404)."""
        try:
            resp = self._get_json(f"/api/remote/leads?{parse.urlencode({'status': status})}")
            return self._unwrap_list(resp)
        except RuntimeError as exc:
            if "HTTP 404" in str(exc):
                return None
            raise


def enqueue_axxbot_card(
    title: str,
    description: str,
    result_payload: Optional[Dict[str, Any]] = None,
) -> str:
    """Enqueues a 'ready' Workboard card assigned directly to @AxxBot."""
    payload = {
        "title": title,
        "description": description,
        "assignee": "axxbot",
        "status": "ready",
        "result_payload": result_payload,
    }
    try:
        req = request.Request(
            f"{HARNESS_API_URL}/api/cards",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with request.urlopen(req, timeout=5) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            if res.get("id"):
                return str(res["id"])
    except Exception:
        pass

    # Direct SQLite WAL fallback if Harness web server is offline
    card_id = f"task-{uuid.uuid4().hex[:8]}"
    conn = sqlite3.connect(str(HARNESS_DB_PATH), timeout=5.0)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute(
        """
        INSERT INTO workboard_cards (id, title, description, assignee, status, result_payload)
        VALUES (?, ?, ?, 'axxbot', 'ready', ?)
        """,
        (
            card_id,
            title,
            description,
            json.dumps(result_payload, indent=2) if result_payload else None,
        ),
    )
    conn.commit()
    conn.close()
    return card_id


def broadcast_chat(sender: str, message: str) -> None:
    """Posts a non-blocking status notification into the Harness Command Center."""
    try:
        req = request.Request(
            f"{HARNESS_API_URL}/api/chat/broadcast",
            data=json.dumps({"sender": sender, "message": message}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with request.urlopen(req, timeout=5):
            pass
    except Exception:
        pass
