import json
import os
from pathlib import Path
from typing import Any, Dict

SCRIPT_DIR = Path(__file__).resolve().parent
HARNESS_ROOT = Path(os.environ.get("HARNESS_ROOT", SCRIPT_DIR.parents[2])).resolve()


def _read_json(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


# 1. Load non-secret engine settings from configs/system_control.json
_SYSTEM_CONTROL = _read_json(HARNESS_ROOT / "configs" / "system_control.json")
_ENGINE = _SYSTEM_CONTROL.get("engine") if isinstance(_SYSTEM_CONTROL.get("engine"), dict) else {}

# 2. Load AxxBot per-agent secrets from git-ignored agents/axxbot/keys/
_AXXBOT_KEYS_DIR = HARNESS_ROOT / "agents" / "axxbot" / "keys"
_STUDIO_REMOTE_KEYS = _read_json(_AXXBOT_KEYS_DIR / "studio_remote.json")
_EMAIL_KEYS = _read_json(_AXXBOT_KEYS_DIR / "email.json")
_AXXBOT_CFG = _read_json(HARNESS_ROOT / "agents" / "axxbot" / "config.json")

# Axxanoid Studios Laravel Remote Backend (/api/remote/*)
STUDIO_API_BASE = str(
    os.environ.get("AXXANOID_STUDIO_API_BASE")
    or _STUDIO_REMOTE_KEYS.get("api_base")
    or _ENGINE.get("studio_api_base")
    or "https://axxanoidstudios.com"
).rstrip("/")

STUDIO_REMOTE_AGENT_ID = str(
    os.environ.get("AXXANOID_REMOTE_AGENT_ID")
    or _STUDIO_REMOTE_KEYS.get("agent_id")
    or "axxbot"
)

STUDIO_REMOTE_API_KEY = str(
    os.environ.get("AXXANOID_REMOTE_API_KEY")
    or _STUDIO_REMOTE_KEYS.get("api_key")
    or ""
)

# Optional polling of GET /api/remote/leads alongside /api/remote/task-leads
_raw_poll_all = os.environ.get("STUDIO_POLL_ALL_LEADS")
if _raw_poll_all is not None:
    POLL_ALL_LEADS = _raw_poll_all.strip().lower() in ("1", "true", "yes")
else:
    POLL_ALL_LEADS = bool(_ENGINE.get("studio_poll_all_leads", True))

# Local Harness Endpoints
_default_port = int(_ENGINE.get("port", 4000))
HARNESS_API_URL = str(
    os.environ.get("HARNESS_API_URL")
    or _ENGINE.get("harness_api_url")
    or f"http://127.0.0.1:{_default_port}"
).rstrip("/")

HARNESS_DB_PATH = Path(os.environ.get("HARNESS_DB_PATH", HARNESS_ROOT / "memory.db"))

# Optional IMAP Polling for AgentTaskNotification Emails (loaded from agents/axxbot/keys/email.json)
IMAP_HOST = str(os.environ.get("STUDIO_IMAP_HOST") or _EMAIL_KEYS.get("imap_host") or "")
IMAP_PORT = int(os.environ.get("STUDIO_IMAP_PORT") or _EMAIL_KEYS.get("imap_port") or 993)
IMAP_USER = str(os.environ.get("STUDIO_IMAP_USER") or _EMAIL_KEYS.get("login_email") or "")
IMAP_PASS = str(os.environ.get("STUDIO_IMAP_PASS") or _EMAIL_KEYS.get("app_password") or "")
IMAP_ALIAS = str(
    os.environ.get("STUDIO_IMAP_ALIAS")
    or _EMAIL_KEYS.get("alias_email")
    or _AXXBOT_CFG.get("agent_email")
    or ""
)
IMAP_FOLDER = str(os.environ.get("STUDIO_IMAP_FOLDER") or _EMAIL_KEYS.get("imap_folder") or "INBOX")
IMAP_SUBJECT_FILTER = str(os.environ.get("STUDIO_IMAP_SUBJECT_FILTER") or "AgentTaskNotification")

# Local SQLite Deduplication Store
STATE_DB_PATH = SCRIPT_DIR / "studio_poller_state.db"
