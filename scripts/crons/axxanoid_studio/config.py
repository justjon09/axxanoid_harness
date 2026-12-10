import os
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
HARNESS_ROOT = Path(os.environ.get("HARNESS_ROOT", SCRIPT_DIR.parents[2])).resolve()


def _load_dotenv_file(env_path: Path) -> None:
    """Minimal zero-dependency .env loader (does not overwrite existing env vars)."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_dotenv_file(HARNESS_ROOT / ".env")

# Axxanoid Studios Laravel Remote Backend (/api/remote/*)
STUDIO_API_BASE = os.environ.get("AXXANOID_STUDIO_API_BASE", "").rstrip("/")
STUDIO_REMOTE_AGENT_ID = os.environ.get("AXXANOID_REMOTE_AGENT_ID", "axxbot")
STUDIO_REMOTE_API_KEY = os.environ.get("AXXANOID_REMOTE_API_KEY", "")

# Optional polling of GET /api/remote/leads alongside /api/remote/task-leads
POLL_ALL_LEADS = os.environ.get("STUDIO_POLL_ALL_LEADS", "true").strip().lower() in ("1", "true", "yes")

# Local Harness Endpoints
HARNESS_API_URL = os.environ.get("HARNESS_API_URL", "http://127.0.0.1:8000").rstrip("/")
HARNESS_DB_PATH = Path(os.environ.get("HARNESS_DB_PATH", HARNESS_ROOT / "memory.db"))

# Optional IMAP Polling for AgentTaskNotification Emails
IMAP_HOST = os.environ.get("STUDIO_IMAP_HOST", "")
IMAP_PORT = int(os.environ.get("STUDIO_IMAP_PORT", "993"))
IMAP_USER = os.environ.get("STUDIO_IMAP_USER", "")
IMAP_PASS = os.environ.get("STUDIO_IMAP_PASS", "")
IMAP_SUBJECT_FILTER = os.environ.get("STUDIO_IMAP_SUBJECT_FILTER", "AgentTaskNotification")

# Local SQLite Deduplication Store
STATE_DB_PATH = SCRIPT_DIR / "studio_poller_state.db"
