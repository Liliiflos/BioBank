"""Centralized, working-directory-independent paths for MathBank.

Application code and process state are local. Data and user preferences
resolve from the same selected root for servers and command-line tools.
"""

import hashlib
import os
from pathlib import Path
from mathbank.data_location import active_path, backup_home, backup_path, split, compact, IMAGES, MARKER, BANK, TEACHING, database, preference_path


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_ROOT = active_path(PROJECT_ROOT)
SEPARATE_DATA = DATA_ROOT != PROJECT_ROOT and (not (DATA_ROOT / MARKER).exists() or compact(DATA_ROOT))
USER_SETTINGS_FILE = preference_path(DATA_ROOT)
TEACHING_FILE = database(DATA_ROOT,TEACHING)


def project_instance_id(root: Path = PROJECT_ROOT) -> str:
    """Identify this checkout over localhost without disclosing its path.

    This is a routing hint, not an authentication credential or a PID identity.
    Resolving aliases keeps a symlinked launcher on the same library instance.
    """
    canonical = os.path.normcase(str(Path(root).resolve()))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

STATIC_DIR = PROJECT_ROOT / "static"
STATIC_JS_DIR = STATIC_DIR / "js"
STATIC_CSS_DIR = STATIC_DIR / "css"
UPLOADS_DIR = DATA_ROOT / (IMAGES if SEPARATE_DATA else "static/uploads")
TEST_UPLOADS_DIR = STATIC_DIR / "test_uploads"

TEMPLATES_DIR = PROJECT_ROOT / "templates"
DATA_BACKUP_DIR = backup_path(PROJECT_ROOT, DATA_ROOT)
METADATA_FILE = (DATA_ROOT if SEPARATE_DATA else DATA_ROOT / "data_backup") / "custom_metadata.json"
FULL_BACKUP_DIR = DATA_BACKUP_DIR / "snapshots"
PRE_RESTORE_BACKUP_DIR = DATA_BACKUP_DIR / "pre_restore"
SCHEMA_SNAPSHOT_DIR = DATA_BACKUP_DIR / "schema_snapshots"
SYSTEM_GENERATED_DIR = PROJECT_ROOT / ".system_generated"
DATA_STATE_DIR = DATA_ROOT if SEPARATE_DATA else DATA_ROOT / ".system_generated"
# Import jobs may be recovered on restart only in their original data directory.
TRANSFER_STATE_DIR = SYSTEM_GENERATED_DIR / "sessions" / DATA_BACKUP_DIR.name
LOCAL_CONTENT_SOURCES_PATH = DATA_STATE_DIR / "content_sources.local.json"
DOCUMENT_TASKS_DIR = DATA_STATE_DIR / "document_tasks"
DOCUMENT_PROJECTS_DIR = DATA_STATE_DIR / "document_projects"
RETAINED_UPLOADS_DIR = (DATA_BACKUP_DIR if SEPARATE_DATA else DATA_STATE_DIR) / "retained_uploads"
if SEPARATE_DATA and split(DATA_ROOT):
    legacy_retained = backup_home(PROJECT_ROOT) / DATA_BACKUP_DIR.name / "retained_uploads"
    if legacy_retained.is_dir():
        RETAINED_UPLOADS_DIR = legacy_retained
TIERED_STORAGE_DIR = SYSTEM_GENERATED_DIR / "tiered_storage"
TIERED_STORAGE_CONFIG = TIERED_STORAGE_DIR / "config.json"
RECEIVED_DOCUMENTS_DIR = DATA_STATE_DIR / "received_documents"
EXPORT_PREFLIGHTS_DIR = TRANSFER_STATE_DIR / "export_preflights"

DATABASE_FILE = database(DATA_ROOT,BANK)
DATABASE_PATH = DATABASE_FILE
ENV_FILE = PROJECT_ROOT / ".env"
ENV_EXAMPLE_FILE = PROJECT_ROOT / ".env.example"

DIST_DIR = PROJECT_ROOT / "dist"
BUILD_CACHE_DIR = PROJECT_ROOT / ".build_cache"
CURRICULUMS_DIR = Path(__file__).resolve().parent / "resources" / "curriculums"
KNOWLEDGE_PROMPT_PROFILES_DIR = PROJECT_ROOT / "mathbank" / "resources" / "knowledge_prompt_profiles"


def project_path(*parts: str) -> Path:
    """Return an absolute path below the MathBank project root."""

    return PROJECT_ROOT.joinpath(*parts)


def sqlite_url(path: Path = DATABASE_FILE) -> str:
    """Build a cross-platform SQLAlchemy URL for an absolute SQLite path."""

    return f"sqlite:///{path.resolve().as_posix()}"
