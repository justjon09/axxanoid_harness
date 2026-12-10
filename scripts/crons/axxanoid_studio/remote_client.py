import json
import sqlite3
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib import error, parse, request

from config import (
    HARNESS_API_URL,
    HARNESS_DB_PATH,
    LLAMA_ENGINE_URL,
    RAG_BRIDGE_PATH,
    STATE_DB_PATH,
    STUDIO_API_BASE,
    STUDIO_REMOTE_API_KEY,
)


class LocalStateStore:
    """Tracks processed lead IDs and IMAP UIDs so pollers never double-process."""

    def __init__(self, db_path: Path = STATE_DB_PATH):
        self.db_path = db_path
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS processed_items (
                agent_name TEXT NOT NULL,
                item_key TEXT NOT NULL,
                status TEXT NOT NULL,
                processed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (agent_name, item_key)
            )
            """
        )
        self.conn.commit()

    def is_processed(self, agent_name: str, item_key: str) -> bool:
        cur = self.conn.execute(
            "SELECT 1 FROM processed_items WHERE agent_name = ? AND item_key = ?",
            (agent_name, str(item_key)),
        )
        return cur.fetchone() is not None

    def mark_processed(self, agent_name: str, item_key: str, status: str = "done") -> None:
        self.conn.execute(
            """
            INSERT OR REPLACE INTO processed_items (agent_name, item_key, status, processed_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (agent_name, str(item_key), status),
        )
        self.conn.commit()


class StudioRemoteClient:
    """HTTP client for Axxanoid Studios /api/remote/* endpoints (zero external deps)."""

    def __init__(self, base_url: str = STUDIO_API_BASE, api_key: str = STUDIO_REMOTE_API_KEY):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    def _headers(self) -> Dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "AxxanoidHarness-MacAgent/1.0",
        }
        if self.api_key:
            headers["X-API-Key"] = self.api_key
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def _request(self, method: str, path: str, payload: Optional[Dict[str, Any]] = None) -> Any:
        if not self.base_url:
            raise RuntimeError("AXXANOID_STUDIO_API_BASE is not set in .env.")
        url = f"{self.base_url}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = request.Request(url, data=data, headers=self._headers(), method=method)
        try:
            with request.urlopen(req, timeout=20) as resp:
                raw = resp.read().decode("utf-8").strip()
                return json.loads(raw) if raw else {}
        except error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:400]
            raise RuntimeError(f"HTTP {exc.code} {method} {url}: {body}") from exc
        except error.URLError as exc:
            raise RuntimeError(f"Network error {method} {url}: {exc.reason}") from exc

    @staticmethod
    def _unwrap_list(resp: Any) -> List[Dict[str, Any]]:
        if isinstance(resp, list):
            return resp
        if isinstance(resp, dict):
            for key in ("leads", "tasks", "data", "items", "results"):
                if isinstance(resp.get(key), list):
                    return resp[key]
        return []

    def get_task_leads(self, status: Optional[str] = "new") -> List[Dict[str, Any]]:
        qs = f"?{parse.urlencode({'status': status})}" if status else ""
        resp = self._request("GET", f"/api/remote/task-leads{qs}")
        return self._unwrap_list(resp)

    def get_all_leads(self, status: Optional[str] = "new") -> List[Dict[str, Any]]:
        qs = f"?{parse.urlencode({'status': status})}" if status else ""
        try:
            resp = self._request("GET", f"/api/remote/leads{qs}")
            return self._unwrap_list(resp)
        except RuntimeError as exc:
            if "HTTP 404" in str(exc):
                raise RuntimeError(
                    "GET /api/remote/leads returned 404. Add /api/remote/leads alongside "
                    "/api/remote/task-leads on the Axxanoid Studios backend to cover all Contact.jsx leads."
                ) from exc
            raise

    def post_note(self, lead_id: str, note: str, author: str = "mac-local-agent") -> Any:
        return self._request(
            "POST",
            f"/api/remote/leads/{parse.quote(str(lead_id))}/notes",
            {"note": note, "author": author},
        )

    def update_status(self, lead_id: str, status: str) -> Any:
        return self._request(
            "PATCH",
            f"/api/remote/leads/{parse.quote(str(lead_id))}/status",
            {"status": status},
        )

    def send_tracked_email(self, lead_id: str, subject: str, body: str) -> Any:
        return self._request(
            "POST",
            f"/api/remote/leads/{parse.quote(str(lead_id))}/email",
            {"subject": subject, "body": body, "tracked": True},
        )


def query_local_rag(query: str, collection: str = "knowledge", limit: int = 3) -> str:
    """Queries the Harness local ChromaDB + Nomic (:8081) RAG bridge."""
    if not RAG_BRIDGE_PATH.exists():
        return ""
    payload = json.dumps({"query": query, "collection": collection, "limit": limit})
    try:
        proc = subprocess.run(
            [sys.executable, str(RAG_BRIDGE_PATH), "search", payload],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return ""
        parsed = json.loads(proc.stdout.strip())
        if parsed.get("success"):
            return str(parsed.get("output", ""))[:6000]
    except Exception:
        return ""
    return ""


def call_local_llm(
    system_prompt: str,
    user_prompt: str,
    model: str,
    temperature: float = 0.25,
    max_tokens: int = 2048,
) -> str:
    """Calls local llama-server (M4 Pro Metal) on port 8080."""
    url = f"{LLAMA_ENGINE_URL}/v1/chat/completions"
    body = {
        "model": model,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }
    req = request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"].strip()


def stage_workboard_card(
    title: str,
    description: str,
    assignee: str = "ceo",
    result_payload: Optional[Dict[str, Any]] = None,
) -> str:
    """Stages a review card on the Harness Kanban board (API first, SQLite WAL fallback)."""
    payload = {
        "title": title,
        "description": description,
        "assignee": assignee,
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
        VALUES (?, ?, ?, ?, 'ready', ?)
        """,
        (
            card_id,
            title,
            description,
            assignee.lower(),
            json.dumps(result_payload, indent=2) if result_payload else None,
        ),
    )
    conn.commit()
    conn.close()
    return card_id


def broadcast_chat(sender: str, message: str) -> None:
    """Posts a non-blocking sender-badged status update into the Harness Command Center."""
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
