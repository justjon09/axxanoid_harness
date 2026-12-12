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


def _load_agent_keys(agent_id: str) -> Dict[str, str]:
    """Universal per-agent key loader: reads agents/<agent>/keys/keys.env and/or keys.json."""
    keys_dir = HARNESS_ROOT / "agents" / agent_id / "keys"
    keys: Dict[str, str] = {}

    env_path = keys_dir / "keys.env"
    if env_path.exists():
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k:
                keys[k] = v

    json_path = keys_dir / "keys.json"
    if json_path.exists():
        for k, v in _read_json(json_path).items():
            if v is not None:
                keys[k] = str(v)

    return keys


_ENGINE = _read_json(HARNESS_ROOT / "configs" / "system_control.json").get("engine") or {}
_AXXBOT_KEYS = _load_agent_keys("axxbot")
_AXXBOT_CFG = _read_json(HARNESS_ROOT / "agents" / "axxbot" / "config.json")

# Shared non-secret tool/poller settings (do not change per agent)
STUDIO_API_BASE = "https://axxanoidstudios.com"
POLL_ALL_LEADS = True
IMAP_HOST = "imap.gmail.com"
IMAP_PORT = 993
IMAP_FOLDER = "INBOX"
IMAP_SUBJECT_FILTER = "AgentTaskNotification"

# Shared non-secret Harness endpoint from configs/system_control.json
_default_port = int(_ENGINE.get("port", 4000))
HARNESS_API_URL = str(
    os.environ.get("HARNESS_API_URL")
    or _ENGINE.get("harness_api_url")
    or f"http://127.0.0.1:{_default_port}"
).rstrip("/")
HARNESS_DB_PATH = Path(os.environ.get("HARNESS_DB_PATH", HARNESS_ROOT / "memory.db"))

# Per-agent secrets from agents/axxbot/keys/keys.env (or keys.json)
STUDIO_REMOTE_AGENT_ID = _AXXBOT_KEYS.get("AXXANOID_REMOTE_AGENT_ID", "axxbot")
STUDIO_REMOTE_API_KEY = _AXXBOT_KEYS.get("AXXANOID_REMOTE_API_KEY", "")
IMAP_USER = _AXXBOT_KEYS.get("EMAIL_LOGIN", "")
IMAP_PASS = _AXXBOT_KEYS.get("EMAIL_APP_PASSWORD", "")
IMAP_ALIAS = _AXXBOT_KEYS.get("EMAIL_ALIAS") or str(_AXXBOT_CFG.get("agent_email") or "")

# Local SQLite Deduplication Store
STATE_DB_PATH = SCRIPT_DIR / "studio_poller_state.db"
