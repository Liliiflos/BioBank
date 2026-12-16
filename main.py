import os
import atexit
import sys
import uuid
import json
import hashlib
import time
import re
import signal
import datetime
import threading
from functools import wraps
import tempfile
import shutil
from contextlib import asynccontextmanager
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
import secrets
from mathbank import data_location

IS_TESTING = "pytest" in sys.modules or any("pytest" in arg for arg in sys.argv)
_DATA_SESSION = None if IS_TESTING else data_location.DataSession(Path(__file__).resolve().parent).start()
if _DATA_SESSION is not None:
    atexit.register(_DATA_SESSION.close)

from mathbank.storage_access import (
    check_startup_storage, check_directory_access, check_database_write_access,
)

# Catch protected/readonly portable installs before locks, SQLite initialization
# or other domain modules create persistent runtime files. Heartbeats stay light.
if not IS_TESTING:
    check_startup_storage()

from typing import List, Optional
from fastapi import FastAPI, Depends, HTTPException, UploadFile, File, Form, BackgroundTasks, Request, Response, Header, Query
from fastapi.responses import FileResponse, JSONResponse, HTMLResponse
from fastapi.middleware.cors import CORSMiddleware
from starlette.background import BackgroundTask
from sqlalchemy.orm import Session, selectinload
from sqlalchemy import and_, func
from dotenv import load_dotenv
from mathbank.paths import ENV_FILE

# Freeze shared request policies only after the saved local environment is read.
load_dotenv(ENV_FILE)
from mathbank.processing_timeouts import TIKZ_COMPILE_TIMEOUT_SECONDS
from mathbank.processing_limits import public_processing_limits

from mathbank.database import (
    BioQuestionGroup,
    BioQuestionOrigin,
    BioQuestionProfile,
    FIGURE_ALIGN_VALUES,
    FIGURE_SIZE_VALUES,
    Question,
    QuestionCurriculum,
    QuestionKnowledgePoint,
    KnowledgePointCurriculum,
    QuestionSubKnowledge,
    QuestionFingerprint as StoredQuestionFingerprint,
    Paper,
    PaperQuestion,
    engine,
    get_db,
    init_db,
    normalize_figure_size,
)
from mathbank.sub_knowledge import detect_curriculum_version, normalize_sub_knowledge
from mathbank.bio_api import create_bio_router
from mathbank import question_deletion
from mathbank.bio_difficulty import LEVEL_IDS, UNRATED, difficulty_level_expression, estimate_difficulty
from mathbank.bio_review import clear_duplicate_candidates, pending_duplicate_backfill, refresh_duplicate_candidates, update_visual_profile
from mathbank.bio_taxonomy import apply_bio_filters, normalize_bio_topics, replace_bio_topics
from mathbank.bio_sources import LEAGUE_SOURCE, normalize_citation, source_and_year
from mathbank.database import BioQuestionCitation
from mathbank.question_reads import find_association_candidates, question_summary_load_options
from mathbank.question_queries import QuestionReadSnapshot, page_questions
from mathbank.agent_api import create_agent_router
from mathbank.knowledge_points import (
    apply_knowledge_point_filters,
    create_local_point,
    list_catalog,
    normalize_question_points,
    replace_question_points,
)
from mathbank.question_references import (
    export_reference_text,
    reference_payloads,
    refresh_reference_targets_for_labels,
    sync_question_references,
    sync_question_source_labels,
)
from mathbank.question_duplicates import (
    QuestionDuplicateInput,
    build_question_fingerprint,
)
from mathbank.question_duplicate_service import (
    batch_local_matches,
    exact_duplicate_ids,
    bio_recall_index,
    find_indexed_candidates,
    fingerprint_for_question,
    index_status as duplicate_index_status,
    rebuild_all_missing_fingerprints,
    select_answer_images,
    select_visible_question_images,
    tikz_signatures as build_tikz_signatures,
    upsert_question_fingerprint,
    visible_image_signatures as build_visible_image_signatures,
)
from mathbank.export_preflight import ExportPreflightError, preflight_paper_export, read_export_preflight
from mathbank.paper_helper import (
    build_latex_document,
    build_answer_sheet_latex,
    compile_tex_to_pdf,
    create_tex_zip_package,
    create_full_bundle_zip_package,
    build_restricted_tex_environment,
)
from mathbank.word_export_helper import create_word_bundle_zip
from mathbank import word_native
from mathbank.print_proof import cached_proof, page_png, proof_info
from mathbank.office_pdf import editable_word as build_word_document, find_office, render_office_pdf, PdfRenderError
from mathbank.runtime_components import (
    PANDOC_INSTALL_MANAGER,
    pandoc_status,
)
from mathbank.sync_helper import export_database_to_files
from mathbank.background_export import DatabaseExportQueue
from mathbank.backup import (
    acquire_runtime_lock, backup_asset_warnings, create_full_backup, create_full_backup_if_due,
)
from mathbank.library_transfer import (
    MAX_ARCHIVE_BYTES as MAX_LIBRARY_ARCHIVE_BYTES,
    MAX_QUESTIONS as MAX_LIBRARY_QUESTIONS,
    export_library_zip,
    import_library_zip,
    prepare_library_import,
    preview_library_questions,
    select_library_question_ids,
)
from mathbank.library_transfer_tasks import (
    LibraryTransferTasks, RepeatLibraryImport, SynchronousImportInProgress, TransferTaskConflict, TransferTaskError,
    TransferTaskQueueFull, log_transfer_error, normalize_transfer_task_id,
    transfer_error,
)
from mathbank.library_transfer_upload import create_library_transfer_upload_router
from mathbank.health import readiness_report
from mathbank.fraction_style import normalize_fraction_style
from mathbank.latex_diagnostics import build_local_latex_diagnostic
from mathbank.curriculums import (
    build_default_metadata,
    build_curriculum_routing_index,
    get_curriculum_preset,
    load_curriculum,
    route_curriculum_location,
)
from mathbank.question_types import normalize_section_order
from mathbank.paper_layout import MAX_PAPER_QUESTIONS, normalize_paper_layout, normalize_paper_score, normalize_solution_space_cm
from mathbank.image_layout import normalize_image_layouts
import shutil
from mathbank.tikz_circle_review import (
    add_anchor_probes, circumcircles, review_compiled_circles, wants_circle_review,
)
from mathbank.tikz_label_layout import LabelReview, TikzPreview, review_compiled_labels
from mathbank.paths import (
    DATABASE_PATH,
    DATA_BACKUP_DIR,
    DATA_ROOT,
    METADATA_FILE as USER_METADATA_FILE,
    ENV_FILE,
    PROJECT_ROOT,
    STATIC_CSS_DIR,
    STATIC_DIR,
    STATIC_JS_DIR,
    SYSTEM_GENERATED_DIR,
    TRANSFER_STATE_DIR,
    TEST_UPLOADS_DIR,
    UPLOADS_DIR,
)
from mathbank.asset_security import (
    AssetSecurityError,
    InvalidImageError,
    MAX_SINGLE_IMAGE_BYTES,
    UploadTooLargeError,
    harden_private_path,
    normalize_answer_tikz_assets,
    normalize_content_tikz_assets,
    normalize_optional_upload_asset_reference,
    normalize_raster_image,
    normalize_upload_asset_reference,
    normalize_upload_asset_references,
    read_stream_limited,
    resolve_upload_asset,
    write_private_text_atomic,
)
from mathbank.asset_lifecycle import (
    ASSET_LIFECYCLE_LOCK,
    AssetLifecycleError,
    RetainedUploadStaticFiles,
    quarantine_asset,
    register_asset_store,
    serialize_asset_lifecycle,
)
from mathbank.paths import RETAINED_UPLOADS_DIR
from mathbank.question_assets import (
    embedded_question_assets,
    rewrite_image_layout_paths,
    rewrite_question_asset_paths,
    rewrite_structured_asset_paths,
    structured_question_assets,
)

# Local environment was loaded before importing business request policies.
harden_private_path(ENV_FILE)

# The Windows launcher injects an unguessable UUID hex value and binds its
# health/shutdown checks to the exact child it created.  Reject arbitrary
# environment text because this value is also embedded into the local HTML.
_ENV_LAUNCH_ID = os.environ.get("MATHBANK_LAUNCH_ID", "").strip().lower()
SERVER_INSTANCE_ID = (
    _ENV_LAUNCH_ID
    if re.fullmatch(r"[0-9a-f]{32}", _ENV_LAUNCH_ID)
    else uuid.uuid4().hex
)
_SHUTDOWN_SCHEDULED = threading.Event()
_SHUTDOWN_SCHEDULE_LOCK = threading.Lock()
_METADATA_SAVE_LOCK = threading.Lock()

# Hold an OS-backed project lock before the first database access.  The restore
# CLI takes the same lock, so a manually started uvicorn process is protected
# even when no launcher PID file exists.  Unit tests use isolated databases and
# exercise the lock helper directly instead of holding the production lock.
_RUNTIME_LOCK = None if IS_TESTING else acquire_runtime_lock()
if _RUNTIME_LOCK is not None:
    atexit.register(_RUNTIME_LOCK.close)

# Initialize DB
init_db()
if not IS_TESTING:
    from mathbank.bio_catalog_upgrade import upgrade_archives
    from mathbank.database import SessionLocal as CatalogueSession
    with CatalogueSession.begin() as catalogue_db:
        reviewed_count = upgrade_archives(catalogue_db)
        if reviewed_count:
            print(f"[BioBank] 已按考查范围修订版更新 {reviewed_count} 道联赛题。")


def _report_database_export_error(exc: Exception, operation: str) -> None:
    print(
        f"[Database Export] Post-commit export failed for {operation} "
        f"(type={type(exc).__name__}); the next write can retry."
    )


DATABASE_EXPORT_QUEUE = DatabaseExportQueue(
    lambda: export_database_to_files(), on_error=_report_database_export_error
)


def schedule_database_export(
    background_tasks: BackgroundTasks, *, operation: str
) -> None:
    """Best-effort export scheduling after a database transaction commits."""

    def run_export_safely() -> None:
        try:
            if IS_TESTING:
                # Isolated API tests finish their export before disposing the
                # request's in-memory database; production uses one worker.
                export_database_to_files()
            else:
                DATABASE_EXPORT_QUEUE.request(operation=operation)
        except Exception as exc:
            print(
                f"[Database Export] Post-commit export failed for {operation} "
                f"(type={type(exc).__name__}); the next write/startup export can retry."
            )

    try:
        background_tasks.add_task(run_export_safely)
    except Exception as exc:
        print(
            f"[Database Export] Post-commit scheduling failed for {operation} "
            f"(type={type(exc).__name__}); the next write/startup export can retry."
        )


def schedule_question_fingerprint_retry(
    background_tasks: BackgroundTasks,
    *,
    question_id: int,
    operation: str,
) -> None:
    def retry_safely() -> None:
        from mathbank.database import SessionLocal

        retry_db = SessionLocal()
        try:
            with ASSET_LIFECYCLE_LOCK:
                question = retry_db.get(Question, question_id)
                if question is None:
                    return
                fingerprint = fingerprint_for_question(question, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
                upsert_question_fingerprint(retry_db, question, fingerprint)
                refresh_duplicate_candidates(retry_db, question, fingerprint, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
                retry_db.commit()
        except Exception as exc:
            retry_db.rollback()
            print(
                f"[Duplicate Index] Post-commit retry failed for {operation} "
                f"(question_id={question_id}, type={type(exc).__name__}); "
                "startup backfill will retry."
            )
        finally:
            retry_db.close()

    try:
        background_tasks.add_task(retry_safely)
    except Exception as exc:
        print(
            f"[Duplicate Index] Retry scheduling failed for {operation} "
            f"(question_id={question_id}, type={type(exc).__name__}); "
            "startup backfill will retry."
        )


def print_startup_diagnostics():
    """打印不扫描 PATH、不阻塞就绪的基础启动诊断。"""
    is_venv = sys.prefix != sys.base_prefix
    env_type = f"虚拟环境 ({os.path.basename(sys.prefix)})" if is_venv else "全局/系统环境"

    print("=" * 64, flush=True)
    print("      生物竞赛题库 (BioBank) 启动诊断", flush=True)
    print("=" * 64, flush=True)
    print(f"  • Python 运行环境   : {sys.version.split()[0]} [{env_type}]", flush=True)
    print(f"  • Python 可执行路径 : {sys.executable}", flush=True)
    if is_venv:
        print(f"  • 虚拟环境根目录   : {sys.prefix}", flush=True)
    print("  • 可选排版工具   : 服务就绪后后台检测", flush=True)
    print(f"  • SQLite 本地数据库 : {DATABASE_PATH}", flush=True)
    print(f"  • 项目静态与根路径 : {PROJECT_ROOT}", flush=True)
    print("=" * 64, flush=True)


print_startup_diagnostics()


def print_optional_tool_diagnostics():
    """服务就绪后再扫描可选工具，避免慢 PATH 阻断启动。"""

    latex_engine = shutil.which("xelatex")
    pandoc_path = os.getenv("MATHBANK_PANDOC_PATH", "").strip() or shutil.which("pandoc")
    try:
        import pymupdf  # noqa: F401

        pymupdf_status = "ready"
    except ImportError:
        pymupdf_status = "missing"
    print(
        "[Optional Tools] "
        f"latex={latex_engine or 'missing'}, "
        f"writer={find_office() or 'missing'}, "
        f"pandoc={pandoc_path or 'missing'}, "
        f"pymupdf={pymupdf_status}",
        flush=True,
    )

def heal_database_curriculum_names():
    """Normalize proven book aliases without deleting stored knowledge labels.

    Historical imports may use chapter-level or custom labels, and a mirror can
    belong to another textbook version.  Absence from the current preset is not
    evidence that a stored label is invalid.  Startup must preserve those values;
    classification changes belong to an explicit user edit or reviewed migration.
    """
    from mathbank.database import SessionLocal
    db = SessionLocal()
    try:
        mappings = {
            "选择性必修一": "选修一",
            "选择性必修二": "选修二",
            "选择性必修三": "选修三",
            "必修第一册": "必修一",
            "必修第二册": "必修二",
            "必修第三册": "必修三",
            "必修第四册": "必修四",
        }
        updated_questions = 0
        for old, new in mappings.items():
            res = db.query(Question).filter(Question.category_compulsory == old).update(
                {Question.category_compulsory: new}, synchronize_session=False
            )
            updated_questions += res
            
        updated_mappings = 0
        for old, new in mappings.items():
            res = db.query(QuestionCurriculum).filter(QuestionCurriculum.compulsory == old).update(
                {QuestionCurriculum.compulsory: new}, synchronize_session=False
            )
            updated_mappings += res

        if updated_questions > 0 or updated_mappings > 0:
            db.commit()
            print(f"[Self-Healing DB] Migrated book aliases for {updated_questions} questions and {updated_mappings} mappings; preserved all knowledge labels.")
    except Exception as e:
        db.rollback()
        print(f"[Self-Healing DB Error] Failed to run database book names migration: {e}")
    finally:
        db.close()

UPLOAD_DIR_REL = "static/test_uploads" if IS_TESTING else "static/uploads"
UPLOAD_DIR = str(TEST_UPLOADS_DIR if IS_TESTING else UPLOADS_DIR)
register_asset_store(UPLOAD_DIR, RETAINED_UPLOADS_DIR / ("test" if IS_TESTING else "uploads"))

def load_or_create_local_token() -> str:
    token_dir = str(SYSTEM_GENERATED_DIR)
    os.makedirs(token_dir, exist_ok=True)
    harden_private_path(token_dir, directory=True)
    token_file = os.path.join(token_dir, "local_token")
    if os.path.exists(token_file):
        try:
            harden_private_path(token_file)
            with open(token_file, "r", encoding="utf-8") as f:
                token = f.read().strip()
                if token and len(token) >= 16:
                    return token
        except Exception as e:
            print(f"[Security] Failed to read persistent token: {e}")
            
    # Generate new token
    token = secrets.token_hex(16)
    try:
        write_private_text_atomic(token_file, token)
    except Exception as e:
        print(f"[Security] Failed to write persistent token: {e}")
    return token

LOCAL_TOKEN = load_or_create_local_token()


@asynccontextmanager
async def app_lifespan(_app: FastAPI):
    """在模块完整导入后再启动低优先级维护任务。"""

    if IS_TESTING:
        yield
        return

    from mathbank.tiered_storage import get_storage
    tiered_storage = get_storage()
    if tiered_storage:
        tiered_storage.start()

    if (TRANSFER_STATE_DIR / "library_transfer_tasks").is_dir():
        # Recover durable receipts before accepting requests, without replaying
        # any previously queued or potentially committed import.
        _library_transfer_tasks()
    maintenance = threading.Thread(
        target=start_startup_cleanup,
        name="mathbank-post-startup-maintenance",
        daemon=True,
    )
    maintenance.start()
    try:
        yield
    finally:
        import asyncio
        await asyncio.to_thread(maintenance.join)
        await asyncio.to_thread(word_native.shutdown)
        if tiered_storage:
            await asyncio.to_thread(tiered_storage.close)
        if _LIBRARY_TRANSFER_TASKS is not None:
            import asyncio

            # Accepted append operations drain before the service exits. A
            # forceful external interruption is recovered without replay.
            await asyncio.to_thread(_LIBRARY_TRANSFER_TASKS.close)
        if DATABASE_EXPORT_QUEUE.started:
            import asyncio

            await asyncio.to_thread(DATABASE_EXPORT_QUEUE.close)
        await asyncio.to_thread(engine.dispose)
        await asyncio.to_thread(_DATA_SESSION.close)


from mathbank.bio_analysis import router as biology_analysis_router
from mathbank.bio_selection import router as biology_selection_router

app = FastAPI(title="生物竞赛题库 API", lifespan=app_lifespan)
from mathbank import campus, preferences
campus.register(app)
preferences.register(app, SERVER_INSTANCE_ID)
data_location.register(app, _DATA_SESSION)
from mathbank import github_updates
github_updates.register(app)
app.include_router(biology_analysis_router)
app.include_router(biology_selection_router)
from mathbank.tiered_storage import StorageActivityMiddleware
app.add_middleware(StorageActivityMiddleware)


@app.get("/api/storage/status")
def external_storage_status():
    from mathbank.tiered_storage import storage_status
    return storage_status()

# Enable CORS for local development (restrict allowed origins)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:8000",
        "http://localhost:8000",
        "http://127.0.0.1",
        "http://localhost",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ----------------- Heartbeat & Security Middleware -----------------
LAST_ACTIVE_TIME = time.time()

@app.middleware("http")
async def security_and_heartbeat_middleware(request: Request, call_next):
    global LAST_ACTIVE_TIME
    LAST_ACTIVE_TIME = time.time()
    
    # Verify local security token for modifying operations
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        if request.url.path != "/api/heartbeat":
            token = request.headers.get("X-Local-Token")
            if not token or not secrets.compare_digest(token, LOCAL_TOKEN):
                print(f"[Security Alert] Blocked {request.method} {request.url.path} - invalid local token")
                return JSONResponse(
                    status_code=403,
                    content={"status": "error", "message": "Forbidden: Invalid or missing local token."}
                )
                
    response = await call_next(request)
    return response

@app.post("/api/heartbeat")
def api_heartbeat():
    global LAST_ACTIVE_TIME
    LAST_ACTIVE_TIME = time.time()
    return {"status": "success", "timestamp": LAST_ACTIVE_TIME}

def watchdog_loop():
    global LAST_ACTIVE_TIME
    # 1小时闲置超时 (3600秒)
    TIMEOUT_LIMIT = 3600
    while True:
        time.sleep(15) # 每 15 秒轻量巡检一次
        elapsed = time.time() - LAST_ACTIVE_TIME
        if elapsed > TIMEOUT_LIMIT:
            print(f"[Watchdog] 检测到网页已关闭且超过 1 小时无任何动作 (已静默 {int(elapsed)} 秒)，正在自动安全关闭题库程序...")
            # 进程内触发 SIGINT，让 uvicorn 执行正常 lifespan 关闭。
            signal.raise_signal(signal.SIGINT)
            break

# 启动看门狗后台守护线程 (daemon=True 确保主线程消亡时其也随之释放)
# threading.Thread(target=watchdog_loop, daemon=True).start()

# ----------------- 启动自愈：后台静默清理孤儿临时图片 -----------------
@serialize_asset_lifecycle
def clean_orphaned_images():
    """Retain unregistered images recoverably; old browser drafts remain usable."""
    try:
        from mathbank.database import SessionLocal, Question
        db = SessionLocal()
        try:
            referenced_images = _referenced_question_assets(db)
            # 2. 遍历本地图片目录及 tmp 子目录
            upload_dir = UPLOAD_DIR
            if not os.path.exists(upload_dir):
                return
                
            cleaned_count = 0
            now = time.time()
            one_hour_seconds = 3600
            
            # 清理 static/uploads/ 根目录下未引用的孤儿图片
            for filename in os.listdir(upload_dir):
                full_path = os.path.join(upload_dir, filename)
                if os.path.isfile(full_path) and not filename.startswith("."):
                    if Path(full_path).resolve() not in referenced_images:
                        try:
                            mtime = os.path.getmtime(full_path)
                            if now - mtime > one_hour_seconds:
                                cleaned_count += int(quarantine_asset(
                                    f"/{UPLOAD_DIR_REL}/{filename}", uploads_dir=UPLOAD_DIR,
                                    url_prefix=UPLOAD_DIR_REL, reason="startup-unregistered",
                                ))
                        except Exception:
                            pass

            # 清理 static/uploads/tmp/ 子目录下残留的所有旧拆卷/OCR临时切片图
            tmp_dir = os.path.join(upload_dir, "tmp")
            if os.path.exists(tmp_dir):
                for filename in os.listdir(tmp_dir):
                    full_path = os.path.join(tmp_dir, filename)
                    if os.path.isfile(full_path) and not filename.startswith("."):
                        if Path(full_path).resolve() not in referenced_images:
                            try:
                                mtime = os.path.getmtime(full_path)
                                if now - mtime > 600:  # 超过 10 分钟未被使用的 tmp 切片立即清理
                                    cleaned_count += int(quarantine_asset(
                                        f"/{UPLOAD_DIR_REL}/tmp/{filename}", uploads_dir=UPLOAD_DIR,
                                        url_prefix=UPLOAD_DIR_REL, reason="startup-temporary",
                                    ))
                            except Exception:
                                pass
                        
            if cleaned_count > 0:
                print(f"[Storage Retention] 已将 {cleaned_count} 个暂未登记图片移入可恢复保留区；原地址访问时自动恢复，未永久删除。")
        finally:
            db.close()
    except Exception as e:
        print(f"[Storage Cleanup Error] 执行静默图片净化时发生异常: {str(e)}")

def recalibrate_usage_counts():
    """自动校准全库题目的引用频次 usage_count，修正由于历史删除试卷遗留的计数差异"""
    try:
        from mathbank.database import SessionLocal, Question, PaperQuestion
        from sqlalchemy import func
        db = SessionLocal()
        try:
            actual_ref = db.query(func.count(PaperQuestion.id)).filter(
                PaperQuestion.question_id == Question.id
            ).correlate(Question).scalar_subquery()
            # One SQL statement sees current paper references and never loads
            # question text or the implicitly eager knowledge-point evidence.
            changed = db.query(Question).filter(
                func.coalesce(Question.usage_count, 0) != actual_ref
            ).update({Question.usage_count: actual_ref}, synchronize_session=False)
            if changed:
                db.commit()
        finally:
            db.close()
    except Exception as e:
        print(f"[Usage Calibration Error] {e}")

def start_startup_cleanup():
    # Lifespan 已确保模块完整导入；再让出短暂时间给首屏请求。
    time.sleep(2.5)
    try:
        backup_path = create_full_backup_if_due()
        if backup_path:
            print(f"[Backup] 已创建并验证每日完整备份: {backup_path.name}")
    except Exception as exc:
        print(f"[Backup Error] 每日完整备份失败: {type(exc).__name__}: {exc}")
        print_optional_tool_diagnostics()
        return
    heal_database_curriculum_names()
    clean_orphaned_images()
    recalibrate_usage_counts()
    try:
        from mathbank.database import SessionLocal

        fingerprint_result = rebuild_all_missing_fingerprints(
            SessionLocal,
            uploads_dir=UPLOAD_DIR,
            url_prefix=UPLOAD_DIR_REL,
            batch_size=250,
        )
        if fingerprint_result.get("backfilled"):
            print(
                "[Duplicate Index] Backfill complete: "
                f"{fingerprint_result['indexed']}/{fingerprint_result['total']}"
            )
        pending_duplicate_backfill(SessionLocal, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
    except Exception as exc:
        print(
            "[Duplicate Index] Background backfill failed "
            f"(type={type(exc).__name__}); duplicate checks will report partial coverage."
        )
    print_optional_tool_diagnostics()


# Ensure directories exist
os.makedirs(UPLOAD_DIR, exist_ok=True)
TMP_UPLOAD_DIR = os.path.join(UPLOAD_DIR, "tmp")

def get_seq_mapping(db: Session, question_ids=None):
    from mathbank.question_ordering import sequence_mapping
    return sequence_mapping(db, question_ids)

# ----------------- Static Files & Index -----------------


@app.get("/healthz", include_in_schema=False)
def healthz():
    from mathbank.paths import project_instance_id

    report = readiness_report(engine)
    report["server_instance_id"] = SERVER_INSTANCE_ID
    report["project_instance_id"] = project_instance_id()
    return JSONResponse(report, status_code=200 if report["ready"] else 503)

@app.get("/")
def read_index():
    index_path = str(STATIC_DIR / "index.html")
    if os.path.exists(index_path):
        with open(index_path, "r", encoding="utf-8") as f:
            html_content = f.read()
        html_content = html_content.replace('</body>', '<script src="/static/js/storage-status.js"></script></body>')
        # Inject dynamic cache-busting version parameter based on file mtime
        js_files = [
            "preferences.js", "data-location.js", "github-updates.js", "storage-status.js", "visual-theme.js", "paper-choices.js", "auto-paper.js",
            "api.js", "editor.js", "question-actions.js", "image-tools.js", "image-viewer.js", "bio.js",
            "paper.js", "print-proof.js", "bank-delete.js", "dashboard.js", "analysis.js", "workspace.js", "bio-sources.js", "campus.js", "gradebook.js", "roster.js", "insights.js", "study-export.js",
        ]
        for js in js_files:
            js_path = str(STATIC_JS_DIR / js)
            mtime = int(os.path.getmtime(js_path)) if os.path.exists(js_path) else 0
            # Replace template version parameter
            html_content = html_content.replace(f"/static/js/{js}?v=1.0.1", f"/static/js/{js}?v={mtime}")
            # Also handle plain scripts references if they exist
            html_content = html_content.replace(f'src="/static/js/{js}"', f'src="/static/js/{js}?v={mtime}"')
            
        for name in ("github-updates.css", "flow.css", "visual-theme.css", "math-fonts.css", "image-viewer.css", "paper-choices.css", "auto-paper.css", "app.css", "bio.css", "studio.css", "source-tags.css", "bio-sources.css", "paper-layout.css", "bank-delete.css", "analysis.css", "campus.css", "roster.css", "insights.css", "study-export.css", "gradebook.css"):
            css_path = STATIC_CSS_DIR / name
            css_mtime = int(css_path.stat().st_mtime) if css_path.is_file() else 0
            html_content = html_content.replace(f'/static/css/{name}', f'/static/css/{name}?v={css_mtime}')

        for icon in ("/static/favicon.png", "/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"):
            path = STATIC_DIR / Path(icon).name
            if path.is_file():
                html_content = html_content.replace(f'"{icon}"', f'"{icon}?v={int(path.stat().st_mtime)}"')
            
        # Inject the token and server_instance_id directly into index.html to bypass any cookie blocking policies
        token_script = f'<script>window.__localToken = "{LOCAL_TOKEN}"; window.__serverInstanceId = "{SERVER_INSTANCE_ID}"; window.__processingLimits = {json.dumps(public_processing_limits())};</script>'
        from mathbank.paths import USER_SETTINGS_FILE, DATA_ROOT
        boot = preferences.bootstrap(USER_SETTINGS_FILE, DATA_ROOT in (PROJECT_ROOT, data_location.default_path(PROJECT_ROOT)))
        # Escape markup inside user drafts before inserting into an inline script.
        encoded = json.dumps(boot, ensure_ascii=True).replace("<", "\\u003c")
        html_content = html_content.replace('<head>', f'<head>\n    {token_script}<script>window.__bioPreferences={encoded};</script>')
            
        res = HTMLResponse(content=html_content)
        res.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        res.headers["Pragma"] = "no-cache"
        res.headers["Expires"] = "0"
        
        res.set_cookie(
            key="local_token",
            value=LOCAL_TOKEN,
            httponly=False,  # JavaScript must be able to read this cookie to send it back via headers
            samesite="lax",
            secure=False
        )
        return res
    return JSONResponse(
        content={"status": "error", "message": "static/index.html not found. Please create it."},
        status_code=404
    )

@app.get("/favicon.ico", include_in_schema=False)
def read_favicon():
    favicon_path = str(STATIC_DIR / "favicon.ico")
    if os.path.exists(favicon_path):
        res = FileResponse(favicon_path, media_type="image/x-icon")
        res.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        res.headers["Pragma"] = "no-cache"
        res.headers["Expires"] = "0"
        return res
    favicon_png_path = str(STATIC_DIR / "favicon.png")
    if os.path.exists(favicon_png_path):
        res = FileResponse(favicon_png_path, media_type="image/png")
        res.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        res.headers["Pragma"] = "no-cache"
        res.headers["Expires"] = "0"
        return res
    return JSONResponse(
        content={"status": "error", "message": "favicon not found."},
        status_code=404
    )

@app.get("/favicon.svg", include_in_schema=False)
def read_favicon_svg():
    svg_path = str(STATIC_DIR / "favicon.svg")
    if os.path.exists(svg_path):
        res = FileResponse(svg_path, media_type="image/svg+xml")
        res.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        res.headers["Pragma"] = "no-cache"
        res.headers["Expires"] = "0"
        return res
    return JSONResponse(
        content={"status": "error", "message": "favicon.svg not found."},
        status_code=404
    )

@app.get("/apple-touch-icon.png", include_in_schema=False)
@app.get("/apple-touch-icon-precomposed.png", include_in_schema=False)
def read_apple_touch_icon():
    for name in ["apple-touch-icon.png", "favicon.png"]:
        icon_path = str(STATIC_DIR / name)
        if os.path.exists(icon_path):
            res = FileResponse(icon_path, media_type="image/png")
            res.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            res.headers["Pragma"] = "no-cache"
            res.headers["Expires"] = "0"
            return res
    return JSONResponse(
        content={"status": "error", "message": "apple touch icon not found."},
        status_code=404
    )

@app.post("/api/format/fractions")
def format_fraction_style(text: str = Form("", max_length=200000)):
    """Format an editor snapshot without reading or writing stored questions."""
    normalized = normalize_fraction_style(text)
    return {"text": normalized, "changed": normalized != text}


# ----------------- Upload API -----------------

@app.post("/api/upload")
def upload_image(file: UploadFile = File(...)):
    try:
        raw = read_stream_limited(file.file, MAX_SINGLE_IMAGE_BYTES)
        normalized = normalize_raster_image(raw)

        # Never trust the client suffix.  The server-generated extension and
        # re-encoded bytes prevent HTML/SVG/polyglot files being served same-origin.
        filename = f"{uuid.uuid4().hex}{normalized.extension}"
        filepath = os.path.join(UPLOAD_DIR, filename)

        with open(filepath, "wb") as f:
            f.write(normalized.data)

        relative_path = f"/{UPLOAD_DIR_REL}/{filename}"
        return {
            "status": "success",
            "file_path": relative_path,
            "filename": file.filename
        }
    except UploadTooLargeError:
        return JSONResponse(
            content={"status": "error", "message": f"图片过大，请上传 {MAX_SINGLE_IMAGE_BYTES // (1024 * 1024)}MB 以内的文件。"},
            status_code=413,
        )
    except InvalidImageError as e:
        return JSONResponse(
            content={"status": "error", "message": f"图片上传失败: {str(e)}"},
            status_code=400,
        )
    except Exception as e:
        print(f"[Upload Error] {type(e).__name__}: {e}")
        return JSONResponse(
            content={"status": "error", "message": "文件上传失败，请检查文件后重试。"},
            status_code=500
        )

@app.get("/api/version")
def get_version_info():
    """Return local version info."""
    from mathbank import __version__, GITHUB_REPO
    from mathbank.paths import project_instance_id
    is_git_repo = (PROJECT_ROOT / ".git").exists()
    return {
        "current_version": __version__,
        "repo": GITHUB_REPO,
        "is_git_repo": is_git_repo,
        "server_instance_id": SERVER_INSTANCE_ID,
        "project_instance_id": project_instance_id(),
    }

def compile_tikz_to_png(tikz_code: str, *, context="", circle_review=None, label_review=None) -> str:
    """
    编译 TikZ 代码为 PNG 并存放在静态资源目录中。
    如果编译成功，返回相对路径（如 /static/uploads/tikz_xxx.png）。
    如果编译失败，抛出 Exception 详细说明原因。
    """
    import shutil
    import uuid
    import subprocess
    import os
    import platform

    # 1. 检查 xelatex
    # macOS 特有处理：如果系统是 macOS 且标准 MacTeX 路径存在，确保其在 PATH 中，防止 GUI/后台进程环境变量丢失
    if platform.system() == "Darwin":
        mactex_bin = "/Library/TeX/texbin"
        if os.path.exists(mactex_bin) and mactex_bin not in os.environ.get("PATH", ""):
            os.environ["PATH"] = os.environ.get("PATH", "") + os.path.pathsep + mactex_bin

    if not shutil.which("xelatex"):
        raise RuntimeError("系统未检测到 'xelatex' 编译器。请确保您的系统已安装 MacTeX/TeX Live 并将其加入 PATH。")

    # 2. 检查 PyMuPDF
    try:
        import pymupdf as fitz
    except ImportError:
        raise RuntimeError("Python 环境中未安装 'pymupdf'，无法将 PDF 转换为图像，请运行 'pip install pymupdf' 安装。")

    # 3. 创建临时文件夹
    temp_dir = str(TRANSFER_STATE_DIR / "tikz_temp")
    os.makedirs(temp_dir, exist_ok=True)

    unique_id = uuid.uuid4().hex
    tex_path = os.path.join(temp_dir, f"{unique_id}.tex")
    pdf_path = os.path.join(temp_dir, f"{unique_id}.pdf")
    png_path = os.path.join(temp_dir, f"{unique_id}.png")
    aux_path = os.path.join(temp_dir, f"{unique_id}.aux")
    log_path = os.path.join(temp_dir, f"{unique_id}.log")
    requirements = circumcircles(context)
    token = "MBA" + unique_id[:12]
    instrumented = add_anchor_probes(tikz_code, requirements, token)

    # 拼装完整的 TeX 模板
    tex_content = f"""\\documentclass[tikz, border=2mm]{{standalone}}
\\usepackage{{ctex}}
\\usepackage{{amsmath}}
\\usepackage{{amssymb}}
\\usepackage{{tikz}}
\\usepackage{{pgfplots}}
\\pgfplotsset{{compat=1.16}}
\\usetikzlibrary{{patterns}}
\\usetikzlibrary{{calc,positioning,intersections,arrows}}
\\usetikzlibrary{{shapes.geometric,through,decorations.pathmorphing,arrows.meta,quotes,mindmap,shapes.symbols,shapes.arrows,automata,angles,3d,trees,shadows,shapes.callouts,decorations.pathreplacing,decorations.markings}}
\\begin{{document}}
{instrumented or tikz_code}
\\end{{document}}"""

    try:
        # 写入临时 tex 文件
        with open(tex_path, "w", encoding="utf-8") as f:
            f.write(tex_content)

        # 调用 xelatex 编译
        result = subprocess.run(
            [
                "xelatex",
                "-no-shell-escape",
                "-interaction=nonstopmode",
                "-halt-on-error",
                "-file-line-error",
                "-output-directory=.",
                os.path.basename(tex_path),
            ],
            cwd=temp_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TIKZ_COMPILE_TIMEOUT_SECONDS,
            env=build_restricted_tex_environment(temp_dir),
        )

        if result.returncode != 0:
            # 尝试提取编译错误原因
            log_content = ""
            if os.path.exists(log_path):
                try:
                    with open(log_path, "rb") as lf:
                        raw_log = lf.read()
                        try:
                            log_text = raw_log.decode("utf-8")
                        except UnicodeDecodeError:
                            log_text = raw_log.decode("gbk", errors="replace")
                        lines = log_text.splitlines()
                        # 找到包含 ! 的报错行
                        error_lines = [line.strip() for line in lines if line.startswith("!")]
                        if error_lines:
                            log_content = "\n".join(error_lines[:3])
                except Exception:
                    pass
            error_msg = log_content if log_content else "LaTeX 语法错误，编译失败。"
            raise RuntimeError(f"编译错误: {error_msg}")

        if not os.path.exists(pdf_path):
            raise RuntimeError("编译未生成 PDF 文件。")

        # 使用 PyMuPDF 将 PDF 转换成 PNG，并确保异常路径也会关闭文档。
        with fitz.open(pdf_path) as doc:
            if len(doc) == 0:
                raise RuntimeError("生成的 PDF 文件为空。")
            page = doc.load_page(0)
            if instrumented and len(doc) == 1:
                audit = review_compiled_circles(page, result.stdout.decode(errors="replace"), token, requirements)
                if circle_review is not None:
                    circle_review.update(audit)
            elif circle_review is not None and (requirements or wants_circle_review(tikz_code)):
                circle_review.update(status="unverified", message="圆未能与题设中的已知点绑定，请核对预览。")
            if label_review is not None and len(doc) == 1:
                label_review["layout"] = review_compiled_labels(page, tikz_code, suggest=label_review["suggest"])
            pix = page.get_pixmap(dpi=150)
            pix.save(png_path)

        if not os.path.exists(png_path):
            raise RuntimeError("PDF 转换 PNG 失败。")

        # 将最终生成的图片拷贝到 uploads 目录下
        final_filename = f"tikz_{unique_id}.png"
        final_dest = os.path.join(UPLOAD_DIR, final_filename)
        shutil.copy2(png_path, final_dest)

        # 返回相对路径
        return f"/{UPLOAD_DIR_REL}/{final_filename}"

    except subprocess.TimeoutExpired:
        raise RuntimeError(f"编译等待超过 {TIKZ_COMPILE_TIMEOUT_SECONDS} 秒，请检查绘图复杂度、循环或本地 LaTeX 状态。")
    except Exception as e:
        raise RuntimeError(str(e))
    finally:
        # 清理临时文件
        for temp_file in [tex_path, pdf_path, png_path, aux_path, log_path]:
            if os.path.exists(temp_file):
                try:
                    os.remove(temp_file)
                except Exception:
                    pass

def compile_tikz_with_label_review(code, *, context="", adjust=False, circle_review=None):
    first = {"suggest": adjust}
    image_path = compile_tikz_to_png(code, context=context, circle_review=circle_review, label_review=first)
    layout = first.get("layout", LabelReview())
    if layout.adjustment:
        second = {"suggest": False}
        updated_circles = {} if circle_review is not None else None
        try:
            updated_path = compile_tikz_to_png(layout.adjustment, context=context,
                                               circle_review=updated_circles, label_review=second)
        except RuntimeError:
            return TikzPreview(image_path, code, layout.collisions)
        verified = second.get("layout")
        if verified is not None and not verified.collisions:
            (Path(UPLOAD_DIR) / Path(image_path).name).unlink(missing_ok=True)
            if circle_review is not None:
                circle_review.clear()
                circle_review.update(updated_circles)
            return TikzPreview(updated_path, layout.adjustment)
        (Path(UPLOAD_DIR) / Path(updated_path).name).unlink(missing_ok=True)
    return TikzPreview(image_path, code, layout.collisions)


@app.post("/api/render_tikz")
def render_tikz_endpoint(tikz_code: str = Form(...), context: str = Form(""),
                         review_labels: bool = Form(False), adjust_labels: bool = Form(False)):
    """接收 TikZ 代码并编译成静态 PNG，返回其相对路径"""
    try:
        circle_review = {}
        if review_labels or adjust_labels:
            preview = compile_tikz_with_label_review(tikz_code, context=context, adjust=adjust_labels,
                                                    circle_review=circle_review)
            response = {"status": "success", "image_path": preview.image_path}
            if preview.code != tikz_code:
                response["tikz_code"] = preview.code
            if preview.collisions:
                response["label_collisions"] = preview.collisions
        else:
            image_path = (compile_tikz_to_png(tikz_code, context=context, circle_review=circle_review)
                          if context or wants_circle_review(tikz_code) else compile_tikz_to_png(tikz_code))
            response = {"status": "success", "image_path": image_path}
        if circle_review:
            response["circle_review"] = circle_review
        return response
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

def curriculum_filter_expression(
    compulsory=None, chapter=None, knowledge=None, *,
    include_sub_knowledge=False, version_code=None,
):
    """Filter only the stored single-value classification, preserving relations."""

    if include_sub_knowledge:
        raise HTTPException(status_code=400, detail="细分关系仅作为历史证据保留，请使用原单值小节筛选")
    fields = {"compulsory": compulsory, "chapter": chapter, "knowledge": knowledge}
    fields = {field: value for field, value in fields.items() if value}
    if not fields:
        return None
    return and_(*(getattr(Question, f"category_{field}") == value for field, value in fields.items()))


def apply_curriculum_filters(query, compulsory=None, chapter=None, knowledge=None, *,
                             include_sub_knowledge=False, sub_knowledge=None,
                             sub_knowledge_mode="any", version_code=None):
    expression = curriculum_filter_expression(
        compulsory, chapter, knowledge, include_sub_knowledge=include_sub_knowledge,
        version_code=version_code,
    )
    if expression is not None:
        query = query.filter(expression)
    if sub_knowledge_mode not in {"any", "all"}:
        raise HTTPException(status_code=400, detail="细分知识点筛选模式必须是 any 或 all")
    paths = normalize_sub_knowledge(sub_knowledge if sub_knowledge is not None else [])
    if paths:
        raise HTTPException(status_code=400, detail="细分关系仅作为历史证据保留，请使用原单值小节筛选")
    return query


def require_expected_curriculum_version(expected_version_code):
    if expected_version_code is not None:
        expected = str(expected_version_code).strip().upper()
        if expected != get_active_version_code():
            raise HTTPException(status_code=409, detail="教材版本已切换，请重新载入分类后保存")


def serialize_curriculum_write(function):
    """Bind a synchronous question write to one active textbook version."""
    @wraps(function)
    def serialized(*args, **kwargs):
        with _METADATA_SAVE_LOCK:
            return function(*args, **kwargs)
    return serialized


@app.get("/api/knowledge-points")
def knowledge_point_catalog(
    q: str = "", version_code: Optional[str] = None,
    compulsory: str = "", chapter: str = "", knowledge: str = "",
    limit: int = 700, offset: int = 0, db: Session = Depends(get_db),
):
    try:
        return list_catalog(
            db, version_code=version_code or get_active_version_code(), q=q,
            compulsory=compulsory, chapter=chapter, knowledge=knowledge,
            limit=limit, offset=offset,
        )
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/knowledge-points")
def create_knowledge_point(
    payload: dict, background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    require_expected_curriculum_version(payload.get("expected_version_code"))
    try:
        result = create_local_point(db, payload)
        db.commit()
    except Exception as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"创建知识点失败: {exc}") from exc
    schedule_database_export(background_tasks, operation="create_knowledge_point")
    return result


@app.post("/api/library-transfer/preview")
def preview_library_transfer(payload: dict, db: Session = Depends(get_db)):
    """Read one compact page for the sharing selector, without full answers."""
    if set(payload) - {"filters", "question_ids", "page", "page_size"}:
        raise HTTPException(status_code=400, detail="题目预览参数无效")
    if "question_ids" in payload and not isinstance(payload["question_ids"], list):
        raise HTTPException(status_code=400, detail="勾选题目须为 ID 列表")
    try:
        return preview_library_questions(
            db, filters=payload.get("filters"), question_ids=payload.get("question_ids"),
            page=payload.get("page", 1), page_size=payload.get("page_size", 10),
            active_version=get_active_version_code(),
        )
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/library-transfer/select-ids")
def select_library_transfer_ids(payload: dict, db: Session = Depends(get_db)):
    """Read only stable IDs when selecting all results across pages."""
    if set(payload) - {"filters"}:
        raise HTTPException(status_code=400, detail="全选筛选结果参数无效")
    try:
        ids = select_library_question_ids(
            db, filters=payload.get("filters"), active_version=get_active_version_code(),
        )
        return {"ids": ids, "total": len(ids)}
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/library-transfer/export")
@serialize_asset_lifecycle
def export_library_transfer(payload: dict, db: Session = Depends(get_db)):
    """Download a self-contained sharing archive from one database snapshot."""
    if set(payload) - {"source_keywords", "question_ids"}:
        raise HTTPException(status_code=400, detail="题库分享导出参数无效")
    if "question_ids" in payload and not isinstance(payload["question_ids"], list):
        raise HTTPException(status_code=400, detail="勾选题目须为 ID 列表")
    workspace = None
    try:
        transfer_root = SYSTEM_GENERATED_DIR / "library_transfer"
        transfer_root.mkdir(parents=True, exist_ok=True)
        workspace = Path(tempfile.mkdtemp(prefix="export-", dir=transfer_root))
        archive = workspace / "library.zip"
        summary = export_library_zip(
            db, archive, uploads_dir=Path(UPLOAD_DIR),
            source_keywords=payload.get("source_keywords", []),
            question_ids=payload.get("question_ids"),
            active_version=get_active_version_code(),
        )
        timestamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        return FileResponse(
            archive, media_type="application/zip",
            filename=f"BioBank-{summary['question_count']}questions-{timestamp}.zip",
            headers={"Cache-Control": "no-store"},
            background=BackgroundTask(shutil.rmtree, workspace, ignore_errors=True),
        )
    except Exception as exc:
        if workspace is not None:
            shutil.rmtree(workspace, ignore_errors=True)
        if isinstance(exc, ValueError):
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        raise HTTPException(status_code=500, detail="题库分享包生成失败，请检查图片文件和本地存储空间。") from exc


_LIBRARY_TRANSFER_TASKS = None
_LIBRARY_TRANSFER_TASKS_LOCK = threading.Lock()
_LIBRARY_TRANSFER_UPLOAD_ROUTER = create_library_transfer_upload_router(
    lambda: TRANSFER_STATE_DIR / "library_transfer_uploads",
)


def _sharing_backup():
    try:
        return create_full_backup(
            database_path=Path(DATABASE_PATH), uploads_dir=Path(UPLOAD_DIR),
            metadata_path=USER_METADATA_FILE,
            output_dir=DATA_BACKUP_DIR / "snapshots", retention=None, allow_missing_uploads=True,
        )
    except Exception as exc:
        raise TransferTaskError("backup", "导入前自动备份失败，尚未导入题目。请检查备份目录、存储空间和现有图片。") from exc


def _sharing_post_commit_export():
    try:
        if IS_TESTING:
            export_database_to_files()
        else:
            DATABASE_EXPORT_QUEUE.request(operation="library_transfer")
    except Exception as exc:
        # A derived export failure must never invite a second append.
        log_transfer_error("post-commit", "import", "database_export", exc)


def _check_library_import_storage(prepared):
    # Do this before the full backup and any destination image/SQL writes.
    # A readonly input image directory is sufficient for export/text-only ZIPs.
    check_database_write_access(Path(DATABASE_PATH))
    if prepared.summary["image_count"]:
        check_directory_access(Path(UPLOAD_DIR), label="题目图片目录（static/uploads）")


def _run_library_import_task(directory, progress, *, confirm_repeat_sha256=None):
    from mathbank.database import SessionLocal

    archive = directory / "input.zip"
    with prepare_library_import(archive, workspace_dir=directory / "prepared", progress=progress) as prepared:
        # The upload, validation and fingerprint preparation hold neither lock.
        # Keep a consistent backup and import under the mutation locks.
        progress("waiting")
        with ASSET_LIFECYCLE_LOCK, _METADATA_SAVE_LOCK:
            _library_transfer_tasks().check_import(
                prepared.archive_sha256, confirm_repeat_sha256, current_task_id=directory.name,
            )
            _check_library_import_storage(prepared)
            import_version = get_active_version_code()
            progress("backup")
            backup_path = _sharing_backup()
            backup_warnings = backup_asset_warnings(backup_path)
            progress("backup", current=1, total=1, result={
                "backup_path": str(backup_path), "active_version_code": import_version,
                "backup_warnings": backup_warnings,
            })
            with SessionLocal() as db:
                result = import_library_zip(
                    db, archive, uploads_dir=Path(UPLOAD_DIR), active_version=import_version,
                    prepared=prepared, progress=progress,
                )
    _sharing_post_commit_export()
    return {"imported_count": result["imported_count"], "image_count": result["image_count"],
            "backup_path": str(backup_path), "active_version_code": import_version,
            "backup_warnings": backup_warnings}


def _run_library_export_task(directory, payload, progress):
    from mathbank.database import SessionLocal

    progress("waiting")
    with ASSET_LIFECYCLE_LOCK, _METADATA_SAVE_LOCK, SessionLocal() as db:
        result = export_library_zip(
            db, directory / "library.zip", uploads_dir=Path(UPLOAD_DIR),
            source_keywords=payload.get("source_keywords", []), question_ids=payload.get("question_ids"),
            active_version=get_active_version_code(), progress=progress,
        )
    return {"question_count": result["question_count"], "image_count": result["image_count"],
            "download_url": f"/api/library-transfer/tasks/{directory.name}/download"}


def _lookup_library_import(archive_sha256):
    from mathbank.database import LibraryImportReceipt, SessionLocal

    with SessionLocal() as db:
        return db.get(LibraryImportReceipt, archive_sha256) is not None


def _library_transfer_tasks():
    global _LIBRARY_TRANSFER_TASKS
    root = TRANSFER_STATE_DIR / "library_transfer_tasks"
    with _LIBRARY_TRANSFER_TASKS_LOCK:
        if _LIBRARY_TRANSFER_TASKS is not None and _LIBRARY_TRANSFER_TASKS.root != root:
            # Isolated API tests replace the root without sharing sessions.
            _LIBRARY_TRANSFER_TASKS.close()
            _LIBRARY_TRANSFER_TASKS = None
        if _LIBRARY_TRANSFER_TASKS is None:
            _LIBRARY_TRANSFER_TASKS = LibraryTransferTasks(
                root, run_import=_run_library_import_task, run_export=_run_library_export_task,
                lookup_import=_lookup_library_import,
            )
        return _LIBRARY_TRANSFER_TASKS


def _receive_library_archive(file, archive):
    if Path(file.filename or "").suffix.lower() != ".zip":
        raise HTTPException(status_code=400, detail="请选择本题库导出功能生成的 ZIP 分享包。")
    digest, size = hashlib.sha256(), 0
    with archive.open("xb") as output:
        harden_private_path(archive)
        while chunk := file.file.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_LIBRARY_ARCHIVE_BYTES:
                raise HTTPException(status_code=413, detail="请按来源分批导出，每个 ZIP 上限为 2 GiB。")
            digest.update(chunk)
            output.write(chunk)
        output.flush()
        os.fsync(output.fileno())
    return digest.hexdigest()


def _transfer_task_http_error(exc):
    if isinstance(exc, TransferTaskConflict):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, TransferTaskQueueFull):
        return HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": "2"})
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    log_transfer_error("request", "sharing", "submission", exc)
    error = transfer_error(exc)
    return HTTPException(status_code=500, detail=error["message"])


def _library_import_conflict_response(exc):
    if isinstance(exc, RepeatLibraryImport):
        return JSONResponse(exc.details(), status_code=409, headers={"Cache-Control": "no-store"})
    if isinstance(exc, SynchronousImportInProgress):
        return JSONResponse({"code": "import_in_progress", "detail": str(exc)}, status_code=409,
                            headers={"Cache-Control": "no-store"})
    if exc.active_task_id:
        return JSONResponse(
            {"detail": str(exc), "active_task_id": exc.active_task_id, "code": "active_import"},
            status_code=409, headers={"Cache-Control": "no-store"},
        )
    raise _transfer_task_http_error(exc) from exc


@_LIBRARY_TRANSFER_UPLOAD_ROUTER.post("/api/library-transfer/tasks/import")
def start_library_import_task(
    file: UploadFile = File(...), client_request_id: str = Form(...),
    confirm_repeat_sha256: Optional[str] = Form(None),
):
    try:
        task_id = normalize_transfer_task_id(client_request_id)
        tasks = _library_transfer_tasks()
        with tasks.upload_workspace() as workspace:
            archive = workspace / "upload.zip"
            digest = _receive_library_archive(file, archive)
            result, created = tasks.submit_import(task_id, archive, digest,
                                                  confirm_repeat_sha256=confirm_repeat_sha256, retain_repeat=True)
        return JSONResponse(result, status_code=202 if created else 200, headers={"Cache-Control": "no-store"})
    except HTTPException:
        raise
    except TransferTaskConflict as exc:
        return _library_import_conflict_response(exc)
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc
    finally:
        try:
            file.file.close()
        except OSError:
            pass


@app.post("/api/library-transfer/tasks/{task_id}/confirm-import")
def confirm_library_import_task(task_id: str):
    try:
        result, created = _library_transfer_tasks().confirm_repeat(task_id)
        return JSONResponse(result, status_code=202 if created else 200, headers={"Cache-Control": "no-store"})
    except FileNotFoundError as exc:
        raise HTTPException(status_code=410, detail="分享包暂存已失效，请重新选择并上传 ZIP。") from exc
    except TransferTaskConflict as exc:
        return _library_import_conflict_response(exc)
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc


@app.delete("/api/library-transfer/tasks/{task_id}/confirm-import", status_code=204)
def cancel_library_import_confirmation(task_id: str):
    try:
        _library_transfer_tasks().cancel_repeat(task_id)
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc


@app.post("/api/library-transfer/tasks/export")
def start_library_export_task(payload: dict):
    try:
        if set(payload) - {"client_request_id", "source_keywords", "question_ids"}:
            raise ValueError("题库分享导出参数无效")
        task_id = normalize_transfer_task_id(payload.get("client_request_id"))
        options = {key: value for key, value in payload.items() if key != "client_request_id"}
        if "question_ids" in options:
            ids = options["question_ids"]
            if (not isinstance(ids, list) or not 0 < len(ids) <= MAX_LIBRARY_QUESTIONS
                    or any(type(value) is not int or not 1 <= value <= 2**63 - 1 for value in ids)
                    or len(set(ids)) != len(ids)):
                raise ValueError("勾选题目须为不重复的正整数 ID 列表")
        keywords = options.get("source_keywords", [])
        if (not isinstance(keywords, list) or len(keywords) > 50
                or any(not isinstance(value, str) or not value.strip() or len(value) > 200 for value in keywords)):
            raise ValueError("来源筛选最多支持 50 个非空关键词")
        result, created = _library_transfer_tasks().submit_export(task_id, options)
        return JSONResponse(result, status_code=202 if created else 200, headers={"Cache-Control": "no-store"})
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc


@app.get("/api/library-transfer/tasks/{task_id}")
def get_library_transfer_task(task_id: str):
    try:
        result = _library_transfer_tasks().get(task_id)
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc
    if result is None:
        raise HTTPException(status_code=404, detail="未找到题库分享任务")
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@app.get("/api/library-transfer/tasks/{task_id}/download")
def download_library_transfer_task(task_id: str):
    try:
        archive, summary = _library_transfer_tasks().download(task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="未找到题库分享任务") from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=410, detail="导出文件已不存在，请重新导出") from exc
    except Exception as exc:
        raise _transfer_task_http_error(exc) from exc
    return FileResponse(
        archive, media_type="application/zip",
        filename=f"BioBank-{summary.get('question_count', 0)}questions-{task_id}.zip",
        headers={"Cache-Control": "no-store"},
    )


@_LIBRARY_TRANSFER_UPLOAD_ROUTER.post("/api/library-transfer/import")
def import_library_transfer(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    confirm_repeat_sha256: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    """Validate and append; a previously imported archive needs confirmation."""
    workspace = None
    try:
        transfer_root = SYSTEM_GENERATED_DIR / "library_transfer"
        transfer_root.mkdir(parents=True, exist_ok=True)
        workspace = Path(tempfile.mkdtemp(prefix="import-", dir=transfer_root))
        archive = workspace / "library.zip"
        digest = _receive_library_archive(file, archive)
        tasks = _library_transfer_tasks()
        # Invalid packages must fail before any backup or destination write.
        with tasks.reserve_synchronous_import(digest, confirm_repeat_sha256), \
                prepare_library_import(archive, workspace_dir=workspace) as prepared:
            with ASSET_LIFECYCLE_LOCK, _METADATA_SAVE_LOCK:
                if prepared.archive_sha256 != digest:
                    raise ValueError("分享包在接收后发生变化，请重新选择文件。")
                _check_library_import_storage(prepared)
                import_version = get_active_version_code()
                backup_path = _sharing_backup()
                backup_warnings = backup_asset_warnings(backup_path)
                result = import_library_zip(
                    db, archive, uploads_dir=Path(UPLOAD_DIR), active_version=import_version,
                    prepared=prepared,
                )
        # The module has committed. Follow-up exports cannot turn a successful
        # append into an error that invites an accidental second import.
        schedule_database_export(background_tasks, operation="library_transfer")
        return {
            "status": "success", "imported_count": result["imported_count"],
            "image_count": result["image_count"], "backup_path": str(backup_path),
            "active_version_code": import_version,
            "backup_warnings": backup_warnings,
        }
    except HTTPException:
        raise
    except TransferTaskConflict as exc:
        return _library_import_conflict_response(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        log_transfer_error("synchronous", "import", "importing", exc)
        error = transfer_error(exc)
        raise HTTPException(status_code=500, detail=error["message"]) from exc
    finally:
        if workspace is not None:
            shutil.rmtree(workspace, ignore_errors=True)
        try:
            file.file.close()
        except OSError:
            pass


app.include_router(_LIBRARY_TRANSFER_UPLOAD_ROUTER)

app.include_router(create_agent_router(
    database_path=lambda: DATABASE_PATH,
    uploads_dir=lambda: UPLOAD_DIR,
    metadata_path=lambda: Path(METADATA_FILE),
    active_version_code=lambda: get_active_version_code(),
))


@app.get("/api/bio/filter-options")
def get_bio_filter_options(db: Session = Depends(get_db)):
    from mathbank.question_search import bio_filter_options
    return bio_filter_options(db)


@app.get("/api/questions")
def list_questions(
    q: str = None,
    search: str = None,
    search_rule: Optional[List[str]] = Query(None),
    compulsory: str = None,
    category_compulsory: str = None,
    chapter: str = None,
    category_chapter: str = None,
    knowledge: str = None,
    category_knowledge: str = None,
    include_sub_knowledge: bool = False,
    sub_knowledge: Optional[List[str]] = Query(None),
    sub_knowledge_mode: str = "any",
    knowledge_point_codes: Optional[List[str]] = Query(None),
    knowledge_point_mode: str = "any",
    knowledge_point_role: str = "main",
    knowledge_point_status: str = "all",
    knowledge_point_unlabeled: bool = False,
    qtype: str = None,
    question_type: str = None,
    difficulty: str = None,
    source: str = None,
    topic: str = None,
    topic_role: str = None,
    topic_state: str = None,
    bio_section: str = None,
    discipline: str = None,
    paper_year: int = None,
    bio_year: int = None,
    bio_year_from: int = None,
    bio_year_to: int = None,
    bio_usage: str = None,
    bio_source: Optional[List[str]] = Query(None),
    bio_exclude_source: Optional[List[str]] = Query(None),
    original_number: str = None,
    paper_id: str = None,
    has_visual: bool = None,
    possible_duplicate: bool = None,
    duplicate_level: str = None,
    for_cart: bool = False,
    for_delete: bool = False,
    page: Optional[int] = None,
    page_size: int = 20,
    sort: str = "desc",
    db: Session = Depends(get_db)
):
    search_q = q or search
    comp_val = compulsory or category_compulsory
    chap_val = chapter or category_chapter
    know_val = knowledge or category_knowledge
    type_val = qtype or question_type

    # Pin the DB and the effective textbook version together, then release the
    # settings lock before the potentially longer text search.
    with _METADATA_SAVE_LOCK:
        read_snapshot = QuestionReadSnapshot(db)
        active_version = get_active_version_code()
    try:
        query = db.query(Question)
        if page is not None:
            query = query.options(*question_summary_load_options())
        else:
            # Legacy consumers of the unpaginated API retain full evidence.
            query = query.options(
                selectinload(Question.curriculum_mappings).selectinload(QuestionCurriculum.sub_knowledge_rows),
                selectinload(Question.knowledge_points),
            )

        from mathbank.question_ordering import library_list_order
        from mathbank.question_search import (
            apply_question_search, apply_question_search_rules, citation_match, decode_question_search_rule,
            MAX_SEARCH_RULES,
        )

        query = apply_question_search(query, search_q, order_plan=read_snapshot.order_plan)
        try:
            if search_rule and len(search_rule) > MAX_SEARCH_RULES:
                raise ValueError(f"最多可添加 {MAX_SEARCH_RULES} 条关键词条件")
            query = apply_question_search_rules(query, [decode_question_search_rule(rule) for rule in search_rule or []])
            paths = [json.loads(path) for path in (sub_knowledge or [])]
            query = apply_curriculum_filters(
                query, comp_val, chap_val, know_val,
                include_sub_knowledge=include_sub_knowledge,
                sub_knowledge=paths, sub_knowledge_mode=sub_knowledge_mode,
            )
            query = apply_knowledge_point_filters(
                query, knowledge_point_codes or [], match_mode=knowledge_point_mode,
                role_scope=knowledge_point_role, status_scope=knowledge_point_status,
                unlabeled=knowledge_point_unlabeled,
            )
            source_name, source_year = source_and_year(source)
            if bio_year is not None and paper_year is not None and bio_year != paper_year:
                raise ValueError("请为原题选择同一个年份。")
            query = apply_bio_filters(query, topic=topic, role=topic_role, discipline=discipline,
                                      section=bio_section,
                                      year=bio_year if bio_year is not None else paper_year,
                                      year_from=bio_year_from, year_to=bio_year_to,
                                      usage=bio_usage, source=bio_source, exclude_source=bio_exclude_source,
                                      paper_id=paper_id, topic_state=topic_state, original_number=original_number)
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if type_val:
            query = query.filter(Question.question_type == type_val)
        if difficulty == UNRATED:
            query = query.filter(~Question.bio_profile.has(difficulty_level_expression().in_(LEVEL_IDS)))
        elif difficulty in LEVEL_IDS:
            query = query.filter(Question.bio_profile.has(difficulty_level_expression() == difficulty))
        elif difficulty:
            query = query.filter(Question.difficulty == difficulty)
        if source_name == LEAGUE_SOURCE:
            query = query.filter(Question.source == LEAGUE_SOURCE)
        elif source_name:
            query = query.filter(Question.source.contains(source_name, autoescape=True))
        if source_year is not None:
            query = query.filter(citation_match(year=source_year))
        if has_visual is not None:
            query = query.filter(Question.bio_profile.has(BioQuestionProfile.has_visual.is_(has_visual)))
        if duplicate_level in ("exact", "probable", "possible_variant"):
            from mathbank.database import BioDuplicatePair
            pairs = BioDuplicatePair.__table__
            query = query.filter(Question.id.in_(
                db.query(pairs.c.left_id).filter(pairs.c.classification == duplicate_level).union(
                    db.query(pairs.c.right_id).filter(pairs.c.classification == duplicate_level))))
        elif duplicate_level in ("any", "clear"):
            possible_duplicate = duplicate_level == "any"
        elif duplicate_level:
            raise HTTPException(422, "请选择查重分类。")
        if possible_duplicate is not None:
            query = query.filter((Question.possible_duplicate_count > 0) if possible_duplicate
                                 else (Question.possible_duplicate_count == 0))

        descending = str(sort).lower() != "asc"
        if for_delete:
            return {"ids": [qid for (qid,) in query.with_entities(Question.id).order_by(
                *library_list_order(db, descending=descending, order_plan=read_snapshot.order_plan))]}
        if for_cart:
            # Capture every match in one snapshot. The cart loads complete
            # questions and shared materials in batches as needed.
            rows = (query.with_entities(Question.id, Question.question_type, BioQuestionOrigin.score)
                    .outerjoin(BioQuestionOrigin, BioQuestionOrigin.question_id == Question.id)
                    .order_by(*library_list_order(db, descending=descending, order_plan=read_snapshot.order_plan))
                    .limit(MAX_PAPER_QUESTIONS + 1).all())
            if len(rows) > MAX_PAPER_QUESTIONS:
                raise HTTPException(422, f"每份试卷可选 {MAX_PAPER_QUESTIONS} 道题，请缩小筛选范围。")
            return {"cart_limit": MAX_PAPER_QUESTIONS,
                    "items": [{"id": row.id, "question_type": row.question_type, "score": row.score} for row in rows]}
        if page is not None:
            result = page_questions(
                query, read_snapshot, page=page, page_size=page_size,
                descending=descending, single_scan=bool(search_rule or str(search_q or "").strip()),
            )
            questions = result.items
        else:
            questions = query.order_by(*library_list_order(
                db, descending=descending, order_plan=read_snapshot.order_plan)).all()
        refs_by_id = reference_payloads(db, questions, read_snapshot=read_snapshot)
        seq_map = read_snapshot.sequences([item.id for item in questions])
        items = [
            {**item.to_summary_dict(active_version, compact_knowledge_points=page is not None),
             "question_references": refs_by_id.get(item.id, []),
             "seq_num": seq_map.get(item.id), "version_code": active_version,
             "active_version_code": active_version}
            for item in questions
        ]
        if page is None:
            return items
        return {
            "items": items, "total": result.total, "page": result.page,
            "page_size": result.page_size, "total_pages": result.total_pages,
        }
    finally:
        read_snapshot.close()

def _duplicate_payload_list(value, *, field_name: str, max_items: int = 50):
    if value is None:
        return []
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{field_name} 格式无效") from exc
    if not isinstance(value, list):
        raise ValueError(f"{field_name} 必须是数组")
    if len(value) > max_items:
        raise ValueError(f"{field_name} 数量超过 {max_items} 项")
    return value


def _duplicate_input_from_payload(item: dict) -> QuestionDuplicateInput:
    content = normalize_fillin_macro(str(item.get("content") or ""))
    if not content.strip():
        raise ValueError("题干内容不能为空")
    if len(content) > 200_000:
        raise ValueError("单题题干过长")
    answer_markdown = str(item.get("answer_markdown") or "")
    if len(answer_markdown) > 500_000:
        raise ValueError("单题解析过长")
    image_paths = [
        str(path or "").strip()
        for path in _duplicate_payload_list(
            item.get("image_paths"), field_name="image_paths"
        )
        if str(path or "").strip()
    ]
    content_assets = _duplicate_payload_list(
        item.get("content_tikz_assets"),
        field_name="content_tikz_assets",
    )
    answer_assets = _duplicate_payload_list(
        item.get("answer_tikz_assets"),
        field_name="answer_tikz_assets",
    )
    legacy_reference = str(item.get("tikz_reference_image_path") or "").strip()
    hidden_references = {legacy_reference}
    for asset in [*content_assets, *answer_assets]:
        if isinstance(asset, dict):
            hidden_references.add(str(asset.get("reference_image_path") or "").strip())
    hidden_references.discard("")
    evidence_image_paths = [
        path for path in image_paths if path not in hidden_references
    ]
    visible_paths = select_visible_question_images(
        content,
        answer_markdown,
        evidence_image_paths,
        content_assets,
        review=str(item.get("review") or ""),
    )
    return QuestionDuplicateInput(
        content=content,
        answer_markdown=answer_markdown,
        question_type=str(item.get("question_type") or ""),
        visible_image_signatures=build_visible_image_signatures(
            visible_paths,
            uploads_dir=UPLOAD_DIR,
            url_prefix=UPLOAD_DIR_REL,
        ),
        tikz_signatures=build_tikz_signatures(
            content_assets,
            str(item.get("tikz_code") or ""),
        ),
        answer_asset_signatures=(
            build_visible_image_signatures(
                select_answer_images(
                    answer_markdown,
                    evidence_image_paths,
                    answer_assets,
                ),
                uploads_dir=UPLOAD_DIR,
                url_prefix=UPLOAD_DIR_REL,
            )
            + build_tikz_signatures(answer_assets)
        ),
    )


def _prompt_visible_image_paths(question: Question) -> list[str]:
    return select_visible_question_images(
        question.content or "",
        question.answer_markdown or "",
        question.display_image_paths,
        question.content_tikz_assets,
        review=question.review or "",
    )


@app.post("/api/questions/check-duplicates")
def check_question_duplicates(payload: dict, db: Session = Depends(get_db)):
    """Check only when a teacher initiates a save/import; never during parsing."""

    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="查重请求格式无效")
    items = payload.get("items")
    if not isinstance(items, list) or not items:
        raise HTTPException(status_code=400, detail="items 必须是非空题目数组")
    if len(items) > 500:
        raise HTTPException(status_code=400, detail="单次最多查重 500 道题")
    max_candidates = max(1, min(int(payload.get("max_candidates") or 5), 10))

    try:
        prepared = []
        total_content_size = 0
        for index, raw_item in enumerate(items):
            if not isinstance(raw_item, dict):
                raise ValueError(f"第 {index + 1} 道题格式无效")
            duplicate_input = _duplicate_input_from_payload(raw_item)
            total_content_size += len(duplicate_input.content) + len(
                duplicate_input.answer_markdown
            )
            if total_content_size > 5_000_000:
                raise ValueError("本次查重内容总量过大")
            exclude_id = raw_item.get("exclude_id")
            if exclude_id not in (None, ""):
                exclude_id = int(exclude_id)
                if exclude_id <= 0:
                    raise ValueError("exclude_id 必须是正整数")
            else:
                exclude_id = None
            client_key = str(raw_item.get("client_key") or index)
            if len(client_key) > 128:
                raise ValueError("client_key 过长")
            prepared.append(
                {
                    "client_key": client_key,
                    "exclude_id": exclude_id,
                    "input": duplicate_input,
                    "fingerprint": build_question_fingerprint(duplicate_input),
                }
            )
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        fingerprints = [item["fingerprint"] for item in prepared]
        batch_matches, batch_diagnostics = batch_local_matches(fingerprints)
        candidate_cache = {}
        raw_results = []
        all_candidate_ids = set()
        truncated_recall_band_count = 0
        bio_index = bio_recall_index(db)
        for index, item in enumerate(prepared):
            recall_diagnostics = {}
            candidates = find_indexed_candidates(
                db,
                item["fingerprint"],
                uploads_dir=UPLOAD_DIR,
                url_prefix=UPLOAD_DIR_REL,
                exclude_id=item["exclude_id"],
                limit=max_candidates,
                fingerprint_cache=candidate_cache,
                bio_index=bio_index,
                diagnostics=recall_diagnostics,
            )
            truncated_recall_band_count += int(
                recall_diagnostics.get("truncated_band_count") or 0
            )
            all_candidate_ids.update(candidate.question.id for candidate in candidates)
            raw_results.append((index, item, candidates))
        seq_map = get_seq_mapping(db, all_candidate_ids)
        rank = {"exact": 3, "probable": 2, "possible_variant": 1, "none": 0}
        response_items = []
        for index, item, candidates in raw_results:
            candidate_payloads = []
            levels = []
            needs_visual_review = False
            for candidate in candidates:
                comparison = candidate.comparison.to_dict()
                levels.append(comparison["level"])
                needs_visual_review = (
                    needs_visual_review or comparison["needs_visual_review"]
                )
                question = candidate.question
                content_preview = str(question.content or "")[:500]
                candidate_images = _prompt_visible_image_paths(question)
                candidate_payloads.append(
                    {
                        "id": question.id,
                        "seq_num": seq_map.get(question.id),
                        "content": content_preview,
                        "content_truncated": len(str(question.content or "")) > 500,
                        "source": question.source or "",
                        "question_type": question.question_type or "",
                        "has_answer": bool((question.answer_markdown or "").strip()),
                        "image_paths": candidate_images[:4],
                        "image_count": len(candidate_images),
                        "snapshot_hash": candidate.fingerprint.content_revision_hash,
                        **comparison,
                    }
                )
            local_payloads = []
            for local_match in batch_matches.get(index, []):
                other_index = int(local_match["other_index"])
                local_payload = {
                    **local_match,
                    "other_client_key": prepared[other_index]["client_key"],
                }
                local_payloads.append(local_payload)
                levels.append(str(local_match["level"]))
                needs_visual_review = (
                    needs_visual_review
                    or bool(local_match.get("needs_visual_review"))
                )
            level = max(levels, key=lambda value: rank.get(value, 0)) if levels else "none"
            response_items.append(
                {
                    "client_key": item["client_key"],
                    "snapshot_hash": item["fingerprint"].content_revision_hash,
                    "level": level,
                    "candidates": candidate_payloads,
                    "batch_matches": local_payloads,
                    "needs_visual_review": needs_visual_review,
                }
            )
        status = duplicate_index_status(db)
        if truncated_recall_band_count:
            status = {
                **status,
                "ready": False,
                "warning": (
                    "近似候选分桶过宽，已为保持速度停止扩展；"
                    "本次结果可能不完整。"
                ),
            }
        if not batch_diagnostics.get("index_complete", True):
            status = {
                **status,
                "ready": False,
                "warning": "批内近似候选过多，结果可能不完整",
            }
        return {
            "status": "success",
            "index": status,
            "batch_diagnostics": batch_diagnostics,
            "items": response_items,
        }
    except Exception as exc:
        db.rollback()
        print(
            "[Duplicate Check] Failed "
            f"(type={type(exc).__name__}); saving remains available."
        )
        raise HTTPException(status_code=503, detail="查重暂不可用，可选择继续保存") from exc


@app.get("/api/questions/association-candidates")
def list_association_candidates(
    q: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1),
    exclude_id: Optional[int] = Query(None, ge=1),
    seq_num: Optional[int] = Query(None, ge=1),
    question_id: Optional[int] = Query(None, ge=1),
    db: Session = Depends(get_db),
):
    result = find_association_candidates(
        db, q=q, page=page, page_size=page_size, exclude_id=exclude_id,
        seq_num=seq_num, question_id=question_id,
    )
    sequences = get_seq_mapping(db, [item["id"] for item in result["items"]])
    for item in result["items"]:
        item["seq_num"] = sequences.get(item["id"])
    return result


@app.get("/api/questions/{question_id}")
def get_question(question_id: int, db: Session = Depends(get_db)):
    q = db.query(Question).filter(Question.id == question_id).first()
    if not q:
        raise HTTPException(status_code=404, detail="未找到对应的题目")
    seq_map = get_seq_mapping(db, [q.id])
    q_dict = q.to_dict(get_active_version_code())
    q_dict["question_references"] = reference_payloads(db, [q]).get(q.id, [])
    q_dict["version_code"] = get_active_version_code()
    q_dict["active_version_code"] = get_active_version_code()
    q_dict["curriculum_mappings"] = [mapping.to_dict() for mapping in q.curriculum_mappings]
    q_dict["seq_num"] = seq_map.get(q.id)
    return q_dict

def normalize_fillin_macro(text: str) -> str:
    """Normalize proven blank lines; preserve literal TeX, subscripts and macros.

    Keep the legacy callable available to internal tools; new math-shell
    handling lives in the shared backend module and never migrates old rows.
    """
    if not text or not isinstance(text, str):
        return text or ""
    spans = []

    def escaped(position):
        previous = position - 1
        while previous >= 0 and text[previous] == "\\":
            previous -= 1
        return (position - previous - 1) % 2 == 1

    def covered(position):
        return any(start <= position < end for start, end, _ in spans)

    def group_end(position):
        stack = ["]" if text[position] == "[" else "}"]
        for index in range(position + 1, len(text)):
            if escaped(index):
                continue
            char = text[index]
            if char in "[{":
                stack.append("]" if char == "[" else "}")
            elif char in "]}":
                if char != stack[-1]:
                    return len(text)
                stack.pop()
                if not stack:
                    return index + 1
        return len(text)

    # Code/HTML literals, links, URLs and asset paths cannot supply blank lines.
    literal = re.compile(
        r"<(?P<literal_tag>code|pre|mathbank-math)\b[^>]*>[\s\S]*?</(?P=literal_tag)\s*>|<!--[\s\S]*?(?:-->|\Z)|"
        r"!?\[[^\]\n]*\]\([^\n)]*\)|(?:https?|ftp)://[^\s<>\"']+|"
        r"</?[A-Za-z][A-Za-z0-9:_-]*(?:\s+[^<>]*|/?)>", re.IGNORECASE)
    spans.extend((m.start(), m.end(), None) for m in literal.finditer(text))
    cursor = 0
    while match := re.search(r"`+|(?m:^[ \t]{0,3}~{3,})", text[cursor:]):
        start, end = cursor + match.start(), cursor + match.end()
        token = match.group().lstrip(" \t")
        if covered(start) or escaped(start):
            cursor = end
            continue
        line_start = text.rfind("\n", 0, start) + 1
        fence = len(token) >= 3 and not text[line_start:start].strip()
        if fence:
            newline = text.find("\n", end)
            body = newline + 1 if newline >= 0 else len(text)
            closing = re.search(r"(?m)^[ \t]{0,3}" + re.escape(token[0]) + "{" + str(len(token)) + r",}[ \t]*(?:\n|\Z)", text[body:])
            end = body + closing.end() if closing else len(text)
        else:
            closing = next((m for m in re.finditer(r"`+", text[end:]) if len(m.group()) == len(token)), None)
            end = end + closing.end() if closing else len(text)
        spans.append((start, end, None))
        cursor = end
    # Conservatively retain Markdown indented code. Lists' own content stays
    # active; four additional columns establish an indented literal block.
    offset, previous_blank, code_start, list_indent = 0, True, None, None
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        leading = re.match(r"[ \t]*", body).group()
        indent = len(leading.expandtabs(4))
        marker = re.match(r"(?:[-+*]|[0-9]{1,9}[.)])[ \t]+", body[len(leading):])
        threshold = list_indent + 4 if list_indent is not None else 4
        if not body.strip():
            previous_blank = True
        elif indent >= threshold and (previous_blank or code_start is not None):
            if code_start is None:
                code_start = offset
            previous_blank = False
        else:
            if code_start is not None:
                spans.append((code_start, offset, None))
                code_start = None
            if marker:
                list_indent = indent + len(marker.group().expandtabs(4))
            elif indent < 4:
                list_indent = None
            previous_blank = False
        offset += len(line)
    if code_start is not None:
        spans.append((code_start, len(text), None))

    environments = re.compile(r"\\begin\s*\{(tikzpicture|verbatim\*?|Verbatim\*?|lstlisting|minted)\}")
    for match in environments.finditer(text):
        if covered(match.start()) or escaped(match.start()):
            continue
        closing = re.search(r"\\end\s*\{" + re.escape(match.group(1)) + r"\}", text[match.end():])
        spans.append((match.start(), match.end() + closing.end() if closing else len(text), None))
    commands = re.compile(r"\\(verb|Verb|lstinline|mintinline|detokenize|texttt|url|path|includegraphics|fillin|underline)(?![A-Za-z])\*?")
    for match in commands.finditer(text):
        if covered(match.start()):
            continue
        name, cursor = match.group(1), match.end()
        while cursor < len(text) and text[cursor] in " \t":
            cursor += 1
        if name in {"verb", "Verb", "lstinline", "mintinline"}:
            if cursor < len(text) and text[cursor] == "[":
                cursor = group_end(cursor)
            if name == "mintinline" and text[cursor:cursor + 1] == "{":
                cursor = group_end(cursor)
            while cursor < len(text) and text[cursor] in " \t":
                cursor += 1
            if cursor < len(text) and not text[cursor].isspace():
                if text[cursor] == "{":
                    end = group_end(cursor)
                else:
                    closing = text.find(text[cursor], cursor + 1)
                    end = closing + 1 if closing >= 0 else len(text)
                spans.append((match.start(), end, None))
            continue
        arguments, end = [], match.end()
        while cursor < len(text) and text[cursor] in "[{":
            stop = group_end(cursor)
            arguments.append((cursor, stop))
            end = stop
            cursor = stop
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
        replacement = None
        if name == "underline" and not escaped(match.start()) and len(arguments) == 1:
            left, right = arguments[0]
            if text[left] == "{" and text[right - 1:right] == "}":
                inner = text[left + 1:right - 1]
                blank = re.fullmatch(r"(?:\s|_|\\_|~|\\(?:quad|qquad|strut)|\\hspace\{[0-9.]+(?:cm|mm|pt|em|ex|in)\})*", inner)
                if blank:
                    replacement = r"\fillin"
        # Preserve explicit fillin parameters/braces and nonblank underline.
        spans.append((match.start(), end, replacement))

    # An underscore inside a real subscript group is not an inferred blank.
    stack = []
    for index, char in enumerate(text):
        if char not in "{}" or escaped(index) or covered(index):
            continue
        if char == "{":
            stack.append((index, index > 0 and text[index - 1] == "_" and not escaped(index - 1)))
        elif stack:
            start, is_subscript = stack.pop()
            if is_subscript:
                spans.append((start + 1, index, None))
    spans.extend((start + 1, len(text), None) for start, is_subscript in stack if is_subscript)

    def normalize_segment(segment, base):
        def blank(match):
            start, end = base + match.start(), base + match.end()
            if escaped(start):
                return match.group()
            left = text[start - 1:start]
            right = text[end:end + 1]
            if re.fullmatch(r"[A-Za-z0-9_\u0370-\u03ff]", left) or re.fullmatch(r"[A-Za-z0-9_\u0370-\u03ff]", right):
                return match.group()
            if match.group().startswith("\\") and len(match.group()) < 6:
                # Single/double escaped glyphs need a declared value slot. This
                # covers the real textbook S_n = \_ without guessing literal _.
                before = text[max(0, start - 24):start].rstrip()
                after = text[end:]
                if not re.search(r"(?:=|为|是|等于|填写)\s*$", before) or not re.match(r"\s*(?:\$|\\[)\]]|[。，,；;.!?！？]|\Z)", after):
                    return match.group()
            return r"\fillin"
        return re.sub(r"(?:\\_)+|_{3,}", blank, segment)

    result, cursor = [], 0
    for start, end, replacement in sorted(spans, key=lambda row: (row[0], -row[1])):
        if start < cursor:
            continue
        result.append(normalize_segment(text[cursor:start], cursor))
        result.append(text[start:end] if replacement is None else replacement)
        cursor = end
    result.append(normalize_segment(text[cursor:], cursor))
    from mathbank.fillin import normalize_fillin_math_wrappers
    from mathbank.fillin_placeholders import normalize_fillin_placeholder_clusters
    return normalize_fillin_placeholder_clusters(normalize_fillin_math_wrappers("".join(result)))


def committed_question_response(
    db: Session,
    db_question: Question,
    question_id: int,
    *,
    operation: str,
) -> dict:
    """Serialize a committed write without ever misreporting it as failed."""

    try:
        db.refresh(db_question)
        seq_map = get_seq_mapping(db, [question_id])
        question = db_question.to_dict(get_active_version_code())
        question["question_references"] = reference_payloads(db, [db_question]).get(question_id, [])
        question["version_code"] = get_active_version_code()
        question["active_version_code"] = get_active_version_code()
        question["seq_num"] = seq_map.get(question_id)
        return {"status": "success", "question": question}
    except Exception as exc:
        # The durable transaction is already complete.  End any failed read
        # transaction and return enough identity for the client to continue;
        # a later list/detail refresh can obtain the full representation.
        try:
            db.rollback()
        except Exception:
            pass
        print(
            f"[Question Write] Post-commit {operation} response degraded "
            f"(type={type(exc).__name__})."
        )
        return {"status": "success", "question": {"id": question_id}}


def prepare_question_assets(
    content: str,
    answer_markdown: str,
    image_paths: str,
    content_tikz_assets: Optional[str],
    tikz_reference_image_path: str,
    answer_tikz_assets: str,
    tikz_code: str = "",
    *,
    review: str = "",
    promotion_log: list[tuple[Path, Path]],
    path_map: dict[str, str] | None = None,
) -> tuple[
    str,
    str,
    list[str],
    str,
    str,
    list[dict[str, str]],
    list[dict[str, str]],
]:
    """Promote and validate all visible and AI-only assets in one policy path."""

    parsed_img_paths = json.loads(image_paths) if image_paths else []
    if not isinstance(parsed_img_paths, list):
        raise AssetSecurityError("image_paths 必须是插图路径数组。")
    parsed_img_paths.extend(embedded_question_assets(review))
    parsed_img_paths.extend(structured_question_assets(
        content_tikz_assets, answer_tikz_assets,
        legacy_reference=tikz_reference_image_path,
    ))
    replacements: dict[str, str] = {}
    content, answer_markdown, parsed_img_paths = promote_question_temp_assets(
        content,
        answer_markdown,
        parsed_img_paths,
        promotion_log=promotion_log,
        path_map=replacements,
    )
    if path_map is not None:
        path_map.update(replacements)
    content_tikz_assets = rewrite_structured_asset_paths(content_tikz_assets, replacements)
    answer_tikz_assets = rewrite_structured_asset_paths(answer_tikz_assets, replacements)
    tikz_reference_image_path = replacements.get(tikz_reference_image_path, tikz_reference_image_path)
    parsed_img_paths = normalize_upload_asset_references(
        parsed_img_paths,
        uploads_dir=UPLOAD_DIR,
        url_prefix=UPLOAD_DIR_REL,
    )
    parsed_answer_tikz_assets = normalize_answer_tikz_assets(
        answer_tikz_assets,
        allowed_image_paths=parsed_img_paths,
        uploads_dir=UPLOAD_DIR,
        url_prefix=UPLOAD_DIR_REL,
    )
    if content_tikz_assets is None:
        # Compatibility for clients and existing drafts created before v5.
        parsed_content_tikz_assets: list[dict[str, str]] = []
        parsed_tikz_code = str(tikz_code or "").strip()
        parsed_tikz_reference_image_path = normalize_optional_upload_asset_reference(
            tikz_reference_image_path,
            allowed_image_paths=parsed_img_paths,
            uploads_dir=UPLOAD_DIR,
            url_prefix=UPLOAD_DIR_REL,
        )
    else:
        parsed_content_tikz_assets = normalize_content_tikz_assets(
            content_tikz_assets,
            allowed_image_paths=parsed_img_paths,
            uploads_dir=UPLOAD_DIR,
            url_prefix=UPLOAD_DIR_REL,
        )
        first_content_asset = (
            parsed_content_tikz_assets[0] if parsed_content_tikz_assets else {}
        )
        parsed_tikz_code = str(first_content_asset.get("tikz_code") or "")
        parsed_tikz_reference_image_path = str(
            first_content_asset.get("reference_image_path") or ""
        )
    return (
        content,
        answer_markdown,
        parsed_img_paths,
        parsed_tikz_code,
        parsed_tikz_reference_image_path,
        parsed_content_tikz_assets,
        parsed_answer_tikz_assets,
    )


def build_prepared_question_fingerprint(
    *,
    content: str,
    answer_markdown: str,
    question_type: str,
    image_paths: list[str],
    content_tikz_assets: list[dict[str, str]],
    answer_tikz_assets: list[dict[str, str]],
    tikz_code: str,
    tikz_reference_image_path: str,
    review: str = "",
):
    hidden_references = {str(tikz_reference_image_path or "").strip()}
    for asset in [*content_tikz_assets, *answer_tikz_assets]:
        if isinstance(asset, dict):
            hidden_references.add(str(asset.get("reference_image_path") or "").strip())
    hidden_references.discard("")
    registered_visible_paths = [
        path for path in image_paths if path not in hidden_references
    ]
    visible_paths = select_visible_question_images(
        content,
        answer_markdown,
        registered_visible_paths,
        content_tikz_assets,
        review=review,
    )
    return build_question_fingerprint(
        QuestionDuplicateInput(
            content=content,
            answer_markdown=answer_markdown,
            question_type=question_type,
            visible_image_signatures=build_visible_image_signatures(
                visible_paths,
                uploads_dir=UPLOAD_DIR,
                url_prefix=UPLOAD_DIR_REL,
            ),
            tikz_signatures=build_tikz_signatures(
                content_tikz_assets,
                tikz_code,
            ),
            answer_asset_signatures=(
                build_visible_image_signatures(
                    select_answer_images(
                        answer_markdown,
                        image_paths,
                        answer_tikz_assets,
                    ),
                    uploads_dir=UPLOAD_DIR,
                    url_prefix=UPLOAD_DIR_REL,
                )
                + build_tikz_signatures(answer_tikz_assets)
            ),
        )
    )


def index_bio_question(db, question):
    fingerprint = build_prepared_question_fingerprint(
        content=question.content, answer_markdown=question.answer_markdown,
        question_type=question.question_type, image_paths=question.image_paths,
        content_tikz_assets=[], answer_tikz_assets=[], tikz_code="", tikz_reference_image_path="",
    )
    upsert_question_fingerprint(db, question, fingerprint)
    refresh_duplicate_candidates(db, question, fingerprint, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
    sync_question_source_labels(db, question)
    sync_question_references(db, question)


from mathbank.bio_review import index_bio_batch
index_bio_question.index_bio_batch = index_bio_batch


app.include_router(create_bio_router(uploads_dir=UPLOAD_DIR, uploads_prefix=UPLOAD_DIR_REL,
                                    index_question=index_bio_question, schedule_export=schedule_database_export))


def duplicate_review_required_response(
    db: Session,
    *,
    fingerprint,
    question_ids: list[int],
    message: str,
    code: str = "duplicate_review_required",
):
    questions = db.query(Question).filter(Question.id.in_(question_ids)).all()
    seq_map = get_seq_mapping(db, question_ids)
    return JSONResponse(
        status_code=409,
        content={
            "status": "error",
            "code": code,
            "message": message,
            "snapshot_hash": fingerprint.content_revision_hash,
            "candidates": [
                {
                    "id": question.id,
                    "seq_num": seq_map.get(question.id),
                    "content": str(question.content or "")[:500],
                    "content_truncated": len(str(question.content or "")) > 500,
                    "source": question.source or "",
                    "question_type": question.question_type or "",
                    "image_paths": _prompt_visible_image_paths(question)[:4],
                }
                for question in questions
            ],
        },
    )


def _manual_citation(source, year, number, *, previous=None):
    """Require complete provenance on entry and on deliberate citation edits."""
    values = normalize_citation(source, year, number)
    if values == previous:
        return values
    name, year, number = values
    placeholders = {"待补", "待补充", "待定", "未知", "未分类", "手工录入", "来源待补", "原题号待补"}
    if name in placeholders or not any(ch.isalnum() for ch in name):
        raise ValueError("入库前请填写来源，例如联赛题目或校内选拔赛。")
    if year is None or year < 1000:
        raise ValueError("入库前请填写四位年份。")
    if not number or number in placeholders or not any(ch.isalnum() for ch in number):
        raise ValueError("入库前请填写原题号，例如 30 或 2（1）。")
    return values


@app.post("/api/questions")
@serialize_asset_lifecycle
@serialize_curriculum_write
def create_question(
    background_tasks: BackgroundTasks,
    content: str = Form(...),
    question_type: str = Form(...),
    category_compulsory: str = Form(""),
    category_chapter: str = Form(""),
    category_knowledge: str = Form(""),
    sub_knowledge: str = Form("[]"),
    knowledge_points: Optional[str] = Form(None),
    bio_topics: Optional[str] = Form(None),
    expected_version_code: Optional[str] = Form(None),
    difficulty: str = Form(...),
    difficulty_assessment: Optional[str] = Form(None),
    source: str = Form(""),
    source_year: Optional[int] = Form(None),
    original_number: Optional[str] = Form(None),
    answer_markdown: str = Form(""),
    review: str = Form(""),
    tikz_code: str = Form(""),
    content_tikz_assets: Optional[str] = Form(None),
    tikz_reference_image_path: str = Form(""),
    answer_tikz_assets: str = Form("[]"),
    figure_align: str = Form("right"),
    figure_align_custom: bool = Form(False),
    figure_size: str = Form("auto"),
    image_layouts: str = Form("{}"),
    tags: str = Form(""),
    related_question_id: str = Form(""),
    image_paths: str = Form("[]"),  # JSON array string
    duplicate_snapshot_hash: str = Form(""),
    duplicate_override: str = Form(""),
    db: Session = Depends(get_db)
):
    require_expected_curriculum_version(expected_version_code)
    asset_promotions: list[tuple[Path, Path]] = []
    asset_path_map: dict[str, str] = {}
    duplicate_warning = ""
    try:
        assessment = json.loads(difficulty_assessment) if difficulty_assessment is not None else None
        estimate = estimate_difficulty(assessment) if assessment is not None else None
        if estimate:
            difficulty = estimate["level"]
        parsed_sub_knowledge = normalize_sub_knowledge(sub_knowledge)
        parsed_bio_topics = normalize_bio_topics(json.loads(bio_topics) if bio_topics is not None else [])
        source, source_year, original_number = _manual_citation(source, source_year, original_number)
        parsed_knowledge_points = normalize_question_points(
            json.loads(knowledge_points) if knowledge_points is not None else [], db,
        )
        duplicate_snapshot_hash = str(duplicate_snapshot_hash or "").strip()
        duplicate_override = str(duplicate_override or "").strip()
        if duplicate_override not in {"", "independent"}:
            raise ValueError("无效的查重处理方式")
        if duplicate_override and not duplicate_snapshot_hash:
            raise ValueError("独立保存确认缺少题目快照")
        if duplicate_snapshot_hash and not re.fullmatch(
            r"[0-9a-f]{64}", duplicate_snapshot_hash
        ):
            raise ValueError("查重题目快照格式无效")
        figure_size = str(figure_size or "").strip()
        if figure_size not in FIGURE_SIZE_VALUES:
            raise ValueError("无效的插图尺寸")
        # 规范化填空题下划线为 \fillin 宏
        content = normalize_fillin_macro(content)

        (
            content,
            answer_markdown,
            parsed_img_paths,
            parsed_tikz_code,
            parsed_tikz_reference_image_path,
            parsed_content_tikz_assets,
            parsed_answer_tikz_assets,
        ) = prepare_question_assets(
            content,
            answer_markdown,
            image_paths,
            content_tikz_assets,
            tikz_reference_image_path,
            answer_tikz_assets,
            tikz_code,
            review=review,
            promotion_log=asset_promotions,
            path_map=asset_path_map,
        )
        review = rewrite_question_asset_paths(review, asset_path_map)
        
        # 1. Fallback if third level is empty, default to chapter
            
        db_question = Question(
            content=content,
            bio_citation=BioQuestionCitation(year=source_year, number=original_number),
            question_type=question_type,
            category_compulsory=category_compulsory,
            category_chapter=category_chapter,
            category_knowledge=category_knowledge,
            difficulty=difficulty,
            source=source,
            answer_markdown=answer_markdown,
            review=review,
            tikz_code=parsed_tikz_code,
            tikz_reference_image_path=parsed_tikz_reference_image_path,
            figure_align=figure_align if figure_align in FIGURE_ALIGN_VALUES else "right",
            figure_align_custom=bool(figure_align_custom),
            figure_size=figure_size,
            tags=tags
        )
        db_question.image_layouts = rewrite_image_layout_paths(image_layouts, asset_path_map)
        db_question.image_paths = parsed_img_paths
        db_question.content_tikz_assets = parsed_content_tikz_assets
        db_question.answer_tikz_assets = parsed_answer_tikz_assets
        
        # Handle related question association (transitive relation)
        related_id_int = int(related_question_id) if related_question_id and related_question_id.strip() else None
        if related_id_int:
            q_related = db.query(Question).filter(Question.id == related_id_int).first()
            if q_related:
                g2 = q_related.association_group_id
                if not g2:
                    new_grp = str(uuid.uuid4())
                    q_related.association_group_id = new_grp
                    db_question.association_group_id = new_grp
                else:
                    db_question.association_group_id = g2
        
        db.add(db_question)
        db.flush()

        try:
            question_fingerprint = build_prepared_question_fingerprint(
                content=content,
                answer_markdown=answer_markdown,
                question_type=question_type,
                image_paths=parsed_img_paths,
                content_tikz_assets=parsed_content_tikz_assets,
                answer_tikz_assets=parsed_answer_tikz_assets,
                tikz_code=parsed_tikz_code,
                tikz_reference_image_path=parsed_tikz_reference_image_path,
                review=review,
            )
        except Exception as fingerprint_exc:
            question_fingerprint = None
            duplicate_warning = "题目已保存，但本次查重指纹未生成；后台将尝试补建，失败时下次启动继续。"
            print(
                "[Duplicate Index] Create fingerprint failed open "
                f"(type={type(fingerprint_exc).__name__}); background backfill will retry."
            )
        if duplicate_snapshot_hash and question_fingerprint is not None:
            if duplicate_snapshot_hash != question_fingerprint.content_revision_hash:
                response = duplicate_review_required_response(
                    db,
                    fingerprint=question_fingerprint,
                    question_ids=[],
                    message="题目在查重后已发生变化，请重新查重后保存。",
                    code="duplicate_snapshot_stale",
                )
                db.rollback()
                rollback_question_asset_promotions(asset_promotions)
                return response
            exact_ids = exact_duplicate_ids(
                db,
                question_fingerprint,
                exclude_id=db_question.id,
            )
            if exact_ids and duplicate_override != "independent":
                response = duplicate_review_required_response(
                    db,
                    fingerprint=question_fingerprint,
                    question_ids=exact_ids,
                    message="入库前发现新的疑似已收录题，请核对后再决定。",
                )
                db.rollback()
                rollback_question_asset_promotions(asset_promotions)
                return response
        if question_fingerprint is not None:
            upsert_question_fingerprint(db, db_question, question_fingerprint)
            refresh_duplicate_candidates(db, db_question, question_fingerprint, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
        update_visual_profile(db_question).difficulty_estimate = estimate

        # Save the question and its active curriculum mirror atomically.
        active_version = get_active_version_code()
        curriculum_map = QuestionCurriculum(
            question_id=db_question.id,
            version_code=active_version,
            compulsory=category_compulsory,
            chapter=category_chapter,
            knowledge=category_knowledge
        )
        curriculum_map.sub_knowledge = parsed_sub_knowledge
        db.add(curriculum_map)
        replace_question_points(db_question, parsed_knowledge_points, db)
        replace_bio_topics(db, db_question, parsed_bio_topics)
        sync_question_source_labels(db, db_question)
        sync_question_references(db, db_question)
        committed_question_id = db_question.id
        db.commit()
    except HTTPException:
        db.rollback()
        rollback_question_asset_promotions(asset_promotions)
        raise
    except Exception as e:
        db.rollback()
        rollback_question_asset_promotions(asset_promotions)
        raise HTTPException(status_code=400, detail=f"保存题目失败: {str(e)}")

    # Everything below is compensating or response work after the durable
    # success boundary; none of it may turn the write into a misleading 400.
    schedule_database_export(background_tasks, operation="create_question")
    if duplicate_warning:
        schedule_question_fingerprint_retry(
            background_tasks,
            question_id=committed_question_id,
            operation="create_question",
        )
    response = committed_question_response(
        db,
        db_question,
        committed_question_id,
        operation="create_question",
    )
    if duplicate_warning:
        response["warning"] = duplicate_warning
    if asset_path_map:
        response["asset_path_map"] = asset_path_map
    return response

@app.put("/api/questions/{question_id}")
@serialize_asset_lifecycle
@serialize_curriculum_write
def update_question(
    question_id: int,
    background_tasks: BackgroundTasks,
    content: str = Form(...),
    question_type: str = Form(...),
    category_compulsory: str = Form(""),
    category_chapter: str = Form(""),
    category_knowledge: str = Form(""),
    sub_knowledge: Optional[str] = Form(None),
    knowledge_points: Optional[str] = Form(None),
    bio_topics: Optional[str] = Form(None),
    expected_version_code: Optional[str] = Form(None),
    difficulty: str = Form(...),
    difficulty_assessment: Optional[str] = Form(None),
    source: Optional[str] = Form(None),
    source_year: Optional[int] = Form(None),
    original_number: Optional[str] = Form(None),
    replace_source_tags: bool = Form(False),
    answer_markdown: str = Form(""),
    review: str = Form(""),
    tikz_code: str = Form(""),
    content_tikz_assets: Optional[str] = Form(None),
    tikz_reference_image_path: str = Form(""),
    answer_tikz_assets: str = Form("[]"),
    figure_align: str = Form("right"),
    figure_align_custom: Optional[bool] = Form(None),
    figure_size: Optional[str] = Form(None),
    image_layouts: Optional[str] = Form(None),
    tags: str = Form(""),
    related_question_id: str = Form(""),
    image_paths: str = Form("[]"),
    duplicate_snapshot_hash: str = Form(""),
    duplicate_override: str = Form(""),
    db: Session = Depends(get_db)
):
    require_expected_curriculum_version(expected_version_code)
    db_question = db.query(Question).filter(Question.id == question_id).first()
    if not db_question:
        raise HTTPException(status_code=404, detail="未找到对应的题目")
        
    asset_promotions: list[tuple[Path, Path]] = []
    asset_path_map: dict[str, str] = {}
    duplicate_warning = ""
    old_images = list(db_question.image_paths)
    if question_type == "experimental" and db_question.bio_profile and db_question.bio_profile.group_id:
        raise HTTPException(422, "请将整项实验的材料、图表和各小问合并为一道独立实验题。")
    previous_task = (db_question.content, db_question.answer_markdown, db_question.question_type, db_question.difficulty)
    try:
        assessment = json.loads(difficulty_assessment) if difficulty_assessment is not None else None
        estimate = estimate_difficulty(assessment) if assessment is not None else None
        if estimate:
            difficulty = estimate["level"]
        parsed_sub_knowledge = normalize_sub_knowledge(sub_knowledge) if sub_knowledge is not None else None
        parsed_bio_topics = None
        if bio_topics is None:
            normalize_bio_topics([{"id": row.topic_id, "role": row.role} for row in db_question.bio_topics])
        else:
            parsed_bio_topics = normalize_bio_topics(json.loads(bio_topics))
        citation = db_question.bio_citation
        if citation is None:
            citation = db_question.bio_citation = BioQuestionCitation()
        previous_citation = normalize_citation(db_question.source, citation.year, citation.number)
        if not replace_source_tags:
            source = source or previous_citation[0]
            source_year = previous_citation[1] if source_year is None else source_year
            original_number = previous_citation[2] if original_number is None else original_number
        source, source_year, original_number = _manual_citation(
            source, source_year, original_number, previous=previous_citation,
        )
        parsed_knowledge_points = (
            normalize_question_points(json.loads(knowledge_points), db)
            if knowledge_points is not None else None
        )
        duplicate_snapshot_hash = str(duplicate_snapshot_hash or "").strip()
        duplicate_override = str(duplicate_override or "").strip()
        if duplicate_override not in {"", "independent"}:
            raise ValueError("无效的查重处理方式")
        if duplicate_override and not duplicate_snapshot_hash:
            raise ValueError("独立保存确认缺少题目快照")
        if duplicate_snapshot_hash and not re.fullmatch(
            r"[0-9a-f]{64}", duplicate_snapshot_hash
        ):
            raise ValueError("查重题目快照格式无效")
        if figure_size is not None:
            figure_size = str(figure_size).strip()
            if figure_size not in FIGURE_SIZE_VALUES:
                raise ValueError("无效的插图尺寸")
        # 规范化填空题下划线为 \fillin 宏
        content = normalize_fillin_macro(content)

        (
            content,
            answer_markdown,
            parsed_img_paths,
            parsed_tikz_code,
            parsed_tikz_reference_image_path,
            parsed_content_tikz_assets,
            parsed_answer_tikz_assets,
        ) = prepare_question_assets(
            content,
            answer_markdown,
            image_paths,
            content_tikz_assets,
            tikz_reference_image_path,
            answer_tikz_assets,
            tikz_code,
            review=review,
            promotion_log=asset_promotions,
            path_map=asset_path_map,
        )
        review = rewrite_question_asset_paths(review, asset_path_map)
        
        # 1. Fallback if third level is empty, default to chapter
            
        db_question.content = content
        db_question.question_type = question_type
        db_question.category_compulsory = category_compulsory
        db_question.category_chapter = category_chapter
        db_question.category_knowledge = category_knowledge
        db_question.difficulty = difficulty
        db_question.source = source
        citation.year = source_year
        citation.number = original_number
        db_question.answer_markdown = answer_markdown
        db_question.review = review
        db_question.tikz_code = parsed_tikz_code
        db_question.tikz_reference_image_path = parsed_tikz_reference_image_path
        if figure_align in FIGURE_ALIGN_VALUES:
            db_question.figure_align = figure_align
        if figure_align_custom is not None:
            db_question.figure_align_custom = bool(figure_align_custom)
        if figure_size is not None:
            db_question.figure_size = figure_size
        db_question.tags = tags
        # Physical cleanup happens only after the database commit succeeds.
        removed_images = set(old_images) - set(parsed_img_paths)

        db_question.image_layouts = rewrite_image_layout_paths(
            image_layouts if image_layouts is not None else db_question.image_layouts,
            asset_path_map,
        )
        db_question.image_paths = parsed_img_paths
        db_question.content_tikz_assets = parsed_content_tikz_assets
        db_question.answer_tikz_assets = parsed_answer_tikz_assets
        
        # Handle related question association updates (transitive relation)
        related_id_int = int(related_question_id) if related_question_id and related_question_id.strip() else None
        if related_id_int:
            q_related = db.query(Question).filter(Question.id == related_id_int).first()
            if q_related and q_related.id != db_question.id:
                g1 = db_question.association_group_id
                g2 = q_related.association_group_id
                
                if not g1 and not g2:
                    new_grp = str(uuid.uuid4())
                    db_question.association_group_id = new_grp
                    q_related.association_group_id = new_grp
                elif g1 and not g2:
                    q_related.association_group_id = g1
                elif not g1 and g2:
                    db_question.association_group_id = g2
                else:
                    if g1 != g2:
                        db.query(Question).filter(Question.association_group_id == g1).update(
                            {Question.association_group_id: g2}, synchronize_session=False
                        )
                        db_question.association_group_id = g2
        
        # Update or create active QuestionCurriculum mapping
        active_version = get_active_version_code()
        curriculum_map = db.query(QuestionCurriculum).filter(
            QuestionCurriculum.question_id == db_question.id,
            QuestionCurriculum.version_code == active_version
        ).first()
        if not curriculum_map:
            curriculum_map = QuestionCurriculum(
                question_id=db_question.id,
                version_code=active_version
            )
            db.add(curriculum_map)
        curriculum_map.compulsory = category_compulsory
        curriculum_map.chapter = category_chapter
        curriculum_map.knowledge = category_knowledge
        if parsed_sub_knowledge is not None:
            curriculum_map.sub_knowledge = parsed_sub_knowledge
        if parsed_knowledge_points is not None:
            replace_question_points(db_question, parsed_knowledge_points, db)
        replace_bio_topics(db, db_question, parsed_bio_topics)

        db.flush()
        try:
            question_fingerprint = build_prepared_question_fingerprint(
                content=content,
                answer_markdown=answer_markdown,
                question_type=question_type,
                image_paths=parsed_img_paths,
                content_tikz_assets=parsed_content_tikz_assets,
                answer_tikz_assets=parsed_answer_tikz_assets,
                tikz_code=parsed_tikz_code,
                tikz_reference_image_path=parsed_tikz_reference_image_path,
                review=review,
            )
        except Exception as fingerprint_exc:
            question_fingerprint = None
            duplicate_warning = "题目已更新，但本次查重指纹未生成；后台将尝试补建，失败时下次启动继续。"
            db.query(StoredQuestionFingerprint).filter(
                StoredQuestionFingerprint.question_id == db_question.id
            ).delete(synchronize_session=False)
            print(
                "[Duplicate Index] Update fingerprint failed open "
                f"(type={type(fingerprint_exc).__name__}); background backfill will retry."
            )
        if duplicate_snapshot_hash and question_fingerprint is not None:
            if duplicate_snapshot_hash != question_fingerprint.content_revision_hash:
                response = duplicate_review_required_response(
                    db,
                    fingerprint=question_fingerprint,
                    question_ids=[],
                    message="题目在查重后已发生变化，请重新查重后保存。",
                    code="duplicate_snapshot_stale",
                )
                db.rollback()
                rollback_question_asset_promotions(asset_promotions)
                return response
            exact_ids = exact_duplicate_ids(
                db,
                question_fingerprint,
                exclude_id=db_question.id,
            )
            if exact_ids and duplicate_override != "independent":
                response = duplicate_review_required_response(
                    db,
                    fingerprint=question_fingerprint,
                    question_ids=exact_ids,
                    message="更新后的题目与题库已有题相同，请核对后再决定。",
                )
                db.rollback()
                rollback_question_asset_promotions(asset_promotions)
                return response
        if question_fingerprint is not None:
            upsert_question_fingerprint(db, db_question, question_fingerprint)
            refresh_duplicate_candidates(db, db_question, question_fingerprint, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL)
        else:
            clear_duplicate_candidates(db, db_question)
        profile = update_visual_profile(db_question)
        if difficulty_assessment is not None or previous_task != (content, answer_markdown, question_type, difficulty):
            profile.difficulty_estimate = estimate
        
        sync_question_source_labels(db, db_question)
        sync_question_references(db, db_question)
        db.commit()
    except Exception as e:
        db.rollback()
        rollback_question_asset_promotions(asset_promotions)
        raise HTTPException(status_code=400, detail=f"更新题目失败: {str(e)}")

    # The question is already durably updated at this point.  Best-effort
    # cleanup and response assembly must not turn success into a false failure.
    try:
        delete_unreferenced_question_assets(db, removed_images)
    except Exception as cleanup_exc:
        print(
            "[Storage Cleanup] Post-commit update cleanup failed "
            f"(type={type(cleanup_exc).__name__}); it will be retried by "
            "the startup orphan cleanup."
        )
    schedule_database_export(background_tasks, operation="update_question")
    if duplicate_warning:
        schedule_question_fingerprint_retry(
            background_tasks,
            question_id=question_id,
            operation="update_question",
        )
    response = committed_question_response(
        db,
        db_question,
        question_id,
        operation="update_question",
    )
    if duplicate_warning:
        response["warning"] = duplicate_warning
    if asset_path_map:
        response["asset_path_map"] = asset_path_map
    return response

@app.post("/api/questions/{question_id}/figure_align")
def update_question_figure_align(
    question_id: int,
    background_tasks: BackgroundTasks,
    figure_align: str = Form("right"),
    db: Session = Depends(get_db)
):
    db_question = db.query(Question).filter(Question.id == question_id).first()
    if not db_question:
        raise HTTPException(status_code=404, detail="未找到对应的题目")
    if figure_align not in FIGURE_ALIGN_VALUES:
        figure_align = "right"
    db_question.figure_align = figure_align
    db_question.figure_align_custom = True
    db.commit()
    db.refresh(db_question)
    schedule_database_export(background_tasks, operation="update_figure_align")
    return {
        "status": "success",
        "question_id": question_id,
        "figure_align": figure_align,
        "figure_align_custom": True,
    }


@app.post("/api/questions/{question_id}/figure_layout")
def update_question_figure_layout(
    question_id: int,
    background_tasks: BackgroundTasks,
    figure_align: str = Form(...),
    figure_size: str = Form(...),
    db: Session = Depends(get_db),
):
    db_question = db.query(Question).filter(Question.id == question_id).first()
    if not db_question:
        raise HTTPException(status_code=404, detail="未找到对应的题目")
    if figure_align not in FIGURE_ALIGN_VALUES:
        raise HTTPException(status_code=400, detail="无效的插图排版位置")
    figure_size = str(figure_size or "").strip()
    if figure_size not in FIGURE_SIZE_VALUES:
        raise HTTPException(status_code=400, detail="无效的插图尺寸")
    db_question.figure_align = figure_align
    db_question.figure_align_custom = True
    db_question.figure_size = figure_size
    db.commit()
    db.refresh(db_question)
    schedule_database_export(background_tasks, operation="update_figure_layout")
    return {
        "status": "success",
        "question_id": question_id,
        "figure_align": db_question.figure_align,
        "figure_align_custom": True,
        "figure_size": normalize_figure_size(db_question.figure_size),
    }

@app.get("/api/questions/{question_id}/associated")
def get_associated_questions(question_id: int, db: Session = Depends(get_db)):
    q = db.query(Question.id, Question.association_group_id).filter(Question.id == question_id).first()
    if not q:
        raise HTTPException(status_code=404, detail="未找到题目")
        
    grp = q.association_group_id
    if not grp or grp.strip() == "":
        return []
        
    associated = db.query(Question).options(*question_summary_load_options()).filter(
        Question.association_group_id == grp,
        Question.id != question_id
    ).all()
    
    seq_map = get_seq_mapping(db, [item.id for item in associated])
    refs_by_id = reference_payloads(db, associated)
    return [{**item.to_summary_dict(get_active_version_code(), compact_knowledge_points=True), "question_references": refs_by_id.get(item.id, []), "seq_num": seq_map.get(item.id)} for item in associated]

@app.post("/api/questions/{question_id}/associate")
def associate_questions_endpoint(
    background_tasks: BackgroundTasks,
    question_id: int,
    target_id: int = Form(...),
    db: Session = Depends(get_db)
):
    q1 = db.query(Question).filter(Question.id == question_id).first()
    q2 = db.query(Question).filter(Question.id == target_id).first()
    if not q1 or not q2:
        raise HTTPException(status_code=404, detail="未找到对应题目")
        
    if q1.id == q2.id:
        raise HTTPException(status_code=400, detail="不能自己和自己关联")
        
    g1 = q1.association_group_id
    g2 = q2.association_group_id
    
    try:
        if not g1 and not g2:
            new_grp = str(uuid.uuid4())
            q1.association_group_id = new_grp
            q2.association_group_id = new_grp
        elif g1 and not g2:
            q2.association_group_id = g1
        elif not g1 and g2:
            q1.association_group_id = g2
        else:
            if g1 != g2:
                db.query(Question).filter(Question.association_group_id == g1).update(
                    {Question.association_group_id: g2}, synchronize_session=False
                )
                q1.association_group_id = g2
                
        db.commit()
        
        # Auto export database to files for Git synchronization and AI referencing (Async Background Task)
        schedule_database_export(background_tasks, operation="associate_questions")
        
        return {"status": "success", "message": "关联成功"}
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"关联失败: {str(e)}")

@app.delete("/api/questions/{question_id}/associated")
def remove_association(
    question_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db)
):
    """Remove a question from its association group (bidirectional)."""
    q = db.query(Question).filter(Question.id == question_id).first()
    if not q:
        raise HTTPException(status_code=404, detail="未找到题目")

    grp = q.association_group_id
    if not grp or grp.strip() == "":
        return {"status": "success", "message": "该题目无关联关系"}

    try:
        # Clear this question's group ID
        q.association_group_id = ""

        # If only one other question remains in the group, clear its group too (no point in a group of one)
        remaining = db.query(Question).filter(
            Question.association_group_id == grp,
            Question.id != question_id
        ).all()

        if len(remaining) == 1:
            remaining[0].association_group_id = ""

        db.commit()
        
        # Auto export database to files for Git synchronization and AI referencing (Async Background Task)
        schedule_database_export(background_tasks, operation="remove_association")
        
        return {"status": "success", "message": "已成功解除所有关联"}
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"解除关联失败: {str(e)}")

@app.post("/api/questions/delete/preview")
def preview_question_deletion(payload: dict, db: Session = Depends(get_db)):
    # A real SQLite read transaction keeps the multi-query impact report consistent.
    db.connection().exec_driver_sql("BEGIN")
    try:
        return question_deletion.plan(db, payload).summary
    finally:
        db.rollback()


def _backup_before_delete(db):
    try:
        database = Path(db.get_bind().url.database).resolve()
        if database != Path(DATABASE_PATH).resolve():
            raise ValueError("题库路径已变化")
        return create_full_backup(
            database_path=database, uploads_dir=Path(UPLOAD_DIR),
            metadata_path=USER_METADATA_FILE,
            output_dir=DATA_BACKUP_DIR / "before-question-delete", retention=5,
            allow_missing_uploads=True, fast=True,
        )
    except Exception as exc:
        print(f"[Delete backup] {type(exc).__name__}: {exc}")
        raise HTTPException(503, "删除已暂停。请检查备份目录、磁盘空间和试题配图后重试。") from exc


@serialize_asset_lifecycle
def _delete_questions(payload, background_tasks, db, *, legacy=False):
    with _METADATA_SAVE_LOCK:
        try:
            db.connection().exec_driver_sql("BEGIN IMMEDIATE")
            if legacy and not db.query(Question.id).filter_by(id=payload["ids"][0]).first():
                raise HTTPException(404, "请刷新题库，核对题目编号。")
            change = question_deletion.plan(db, payload, confirm=not legacy)
            backup = _backup_before_delete(db)
            question_deletion.apply(db, change)
            db.commit()
        except HTTPException:
            db.rollback()
            raise
        except Exception as exc:
            db.rollback()
            print(f"[Delete questions] {type(exc).__name__}: {exc}")
            raise HTTPException(500, "本次操作已回滚，请刷新题库后重试。") from exc
    # Recheck all remaining owners and retire only orphaned assets. A late
    # cleanup error must not cause the client to replay a committed delete.
    try:
        delete_unreferenced_question_assets(db, change.references)
    except Exception as exc:
        print(f"[Delete questions] Deferred asset cleanup ({type(exc).__name__}).")
    schedule_database_export(background_tasks, operation="delete_question" if legacy else "delete_questions")
    summary = change.summary
    message = f"已删除 {summary['count']} 道题"
    if summary["delete_archive"]:
        label = f"{len(change.paper_ids)} 份原卷档案"
        message = message + "及 " + label if summary["count"] else "已删除 " + label
    return dict(status="success", message=message, count=summary["count"], ids=summary["ids"],
                delete_archive=summary["delete_archive"], backup_name=backup.name)


@app.post("/api/questions/delete/confirm")
def confirm_question_deletion(payload: dict, background_tasks: BackgroundTasks, db: Session = Depends(get_db)):
    return _delete_questions(payload, background_tasks, db)


@app.delete("/api/questions/{question_id}")
def delete_question(question_id: int, background_tasks: BackgroundTasks, db: Session = Depends(get_db)):
    # Existing integrations send a direct, single-ID DELETE. They share the
    # backup, reference handling and transactional semantics of the new UI.
    return _delete_questions({"ids": [question_id]}, background_tasks, db, legacy=True)

# ----------------- Category Hierarchy Autocomplete API -----------------

# Backward-compatible names; authoritative data lives in JSON resources.
RENJIAO_A_CURRICULUM = load_curriculum("A")
RENJIAO_B_CURRICULUM = load_curriculum("B")
SUJIAO_CURRICULUM = load_curriculum("S")
HUJIAO_CURRICULUM = load_curriculum("H")

METADATA_FILE = str(DATA_BACKUP_DIR / "custom_metadata_test.json" if IS_TESTING else USER_METADATA_FILE)
METADATA_CACHE = {}
BIO_QUESTION_TYPES = [
    {"value": "single_choice", "label": "单选题"},
    {"value": "multi_choice", "label": "多选题"},
    {"value": "mtf", "label": "MTF（逐项判断）"},
    {"value": "fill_in_blank", "label": "填空题"},
    {"value": "detailed_answer", "label": "解答题"},
    {"value": "experimental", "label": "实验题"},
]
BIO_DIFFICULTIES = [
    {"value": "easy", "label": "简单", "color": "text-green-600 bg-green-50 border-green-200"},
    {"value": "medium", "label": "中等", "color": "text-blue-600 bg-blue-50 border-blue-200"},
    {"value": "hard", "label": "困难", "color": "text-red-600 bg-red-50 border-red-200"},
    {"value": "expert", "label": "极难", "color": "text-purple-600 bg-purple-50 border-purple-200"},
]

def get_current_curriculum():
    return METADATA_CACHE.get("curriculum", RENJIAO_A_CURRICULUM)

def load_or_init_metadata():
    global METADATA_CACHE
    default_metadata = {**build_default_metadata("A"), "question_types": BIO_QUESTION_TYPES,
                        "difficulties": BIO_DIFFICULTIES}
    
    # Ensure backup directory exists
    os.makedirs(os.path.dirname(METADATA_FILE), exist_ok=True)
    
    if os.path.exists(METADATA_FILE):
        try:
            with open(METADATA_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                # Verify schema
                if isinstance(loaded, dict) and "question_types" in loaded and "difficulties" in loaded and "curriculum" in loaded:
                    # Preserve legacy curriculum display aliases.
                    modified = False
                        
                    curriculum = loaded.get("curriculum", {})
                    mappings = {
                        "选择性必修一": "选修一",
                        "选择性必修二": "选修二",
                        "选择性必修三": "选修三",
                        "必修第一册": "必修一",
                        "必修第二册": "必修二",
                        "必修第三册": "必修三",
                        "必修第四册": "必修四",
                    }
                    new_curriculum = {}
                    for comp, chapters in curriculum.items():
                        mapped_comp = mappings.get(comp, comp)
                        if mapped_comp != comp:
                            modified = True
                        new_curriculum[mapped_comp] = chapters
                    if modified:
                        loaded["curriculum"] = new_curriculum
                        try:
                            write_private_text_atomic(
                                METADATA_FILE,
                                json.dumps(loaded, ensure_ascii=False, indent=2),
                            )
                            print(f"[Metadata Self-Heal] Upgraded {METADATA_FILE} with simplified book names and normal difficulty.")
                        except Exception as e:
                            print(f"[Metadata Self-Heal Error] Failed to write updated metadata: {e}")
                    
                    METADATA_CACHE = loaded
                    print(f"[Metadata] Loaded custom metadata from {METADATA_FILE}")
                    return
        except Exception as e:
            print(f"[Metadata Warning] Error loading {METADATA_FILE}: {e}. Overwriting with default.")
            
    # Self-heal / initialize
    try:
        write_private_text_atomic(
            METADATA_FILE,
            json.dumps(default_metadata, ensure_ascii=False, indent=2),
        )
        print(f"[Metadata] Initialized default metadata at {METADATA_FILE}")
    except Exception as e:
        print(f"[Metadata Error] Could not write default metadata: {e}")
        
    METADATA_CACHE = default_metadata

# Load metadata on startup
load_or_init_metadata()

def get_active_version_code() -> str:
    return detect_curriculum_version(METADATA_CACHE)

@app.get("/api/config/metadata")
def get_metadata_config():
    result = dict(METADATA_CACHE)
    result["cart_limit"] = MAX_PAPER_QUESTIONS
    for key, defaults in (("question_types", BIO_QUESTION_TYPES), ("difficulties", BIO_DIFFICULTIES)):
        values = {row["value"] for row in defaults}
        result[key] = [*defaults, *(row for row in result[key] if row.get("value") not in values)]
    return result


@app.get("/api/config/sub-knowledge")
def get_sub_knowledge_config(compulsory: str = None, chapter: str = None,
                             knowledge: str = None, db: Session = Depends(get_db)):
    version = get_active_version_code()
    filters = {"compulsory": compulsory, "chapter": chapter, "knowledge": knowledge}
    paths = set()
    for comp, chapters in get_current_curriculum().items():
        if not isinstance(chapters, dict):
            continue
        for chap, leaves in chapters.items():
            if not isinstance(leaves, list):
                continue
            for leaf in leaves:
                if isinstance(leaf, str) and leaf.strip():
                    paths.add((comp, chap, leaf))
    existing = set(db.query(QuestionSubKnowledge.compulsory, QuestionSubKnowledge.chapter,
                            QuestionSubKnowledge.knowledge).join(QuestionCurriculum).filter(
                                QuestionCurriculum.version_code == version).all())
    paths.update(existing)
    def matching(path):
        return all(not value or path[index] == value for index, value in enumerate(filters.values()))
    def as_dict(path):
        return dict(zip(("compulsory", "chapter", "knowledge"), path))
    return {
        "version_code": version,
        "sub_knowledge": [as_dict(path) for path in sorted(paths) if matching(path)],
        "existing_sub_knowledge": [as_dict(path) for path in sorted(existing) if matching(path)],
    }

@app.get("/api/config/curriculum-presets/{version}")
def get_curriculum_preset_config(version: str):
    try:
        return get_curriculum_preset(version)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

def route_chapter(comp: str, chap: str, know: str, target: str, *, target_curriculum=None,
                  routing_index=None, point_codes=()) -> tuple[str, str, str]:
    """Route only through exact directories and verified shared point paths."""
    if routing_index is None:
        if target_curriculum is None:
            if target == get_active_version_code():
                target_curriculum = METADATA_CACHE.get("curriculum", {})
            else:
                try:
                    target_curriculum = load_curriculum(target)
                except ValueError:
                    return "", "", ""
        routing_index = build_curriculum_routing_index(
            [], get_active_version_code(), target, target_curriculum,
        )
    return route_curriculum_location(comp, chap, know, routing_index, point_codes=point_codes)

@app.post("/api/config/metadata")
def save_metadata_config(
    payload: dict,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    # A switch updates database mirrors, a file and the process cache together.
    # Serialize concurrent settings requests so compensation cannot replace a
    # different request's already-committed metadata.
    with _METADATA_SAVE_LOCK:
        return _save_metadata_config(payload, background_tasks, db)


def _save_metadata_config(payload: dict, background_tasks: BackgroundTasks, db: Session):
    global METADATA_CACHE
    # Validation
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="请求 Payload 格式错误")
        
    for field in ["question_types", "difficulties", "curriculum"]:
        if field not in payload:
            raise HTTPException(status_code=400, detail=f"元数据配置缺少核心字段: '{field}'")
            
    # Simple validate question_types and difficulties lists
    if not isinstance(payload["question_types"], list) or not isinstance(payload["difficulties"], list):
        raise HTTPException(status_code=400, detail="question_types 或 difficulties 必须是数组列表")
        
    if not isinstance(payload["curriculum"], dict):
        raise HTTPException(status_code=400, detail="curriculum 必须是字典对象")

    try:
        target_version = detect_curriculum_version(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Newly saved customizations retain their identity even after chapter
    # titles are edited.  Existing files without it remain readable as before.
    payload = {**payload, "curriculum_version": target_version}
        
    old_metadata = METADATA_CACHE
    metadata_path = Path(METADATA_FILE)
    old_file_contents = (
        metadata_path.read_text(encoding="utf-8") if metadata_path.exists() else None
    )
    file_replaced = False
    transaction_committed = False
    switch_summary = None

    # Update the curriculum mirror and metadata as one compensated operation.
    try:
        source_version = get_active_version_code()
        # Incremental migration if curriculum version shifts
        if source_version != target_version:
            # Read only classification columns and batch all related evidence.
            # Loading every full question or querying mirrors per row makes a
            # first switch unnecessarily expensive for a large local library.
            locations = db.query(Question.id, Question.category_compulsory,
                                 Question.category_chapter, Question.category_knowledge).all()
            mirrors = {(row.question_id, row.version_code): row
                       for row in db.query(QuestionCurriculum).filter(
                           QuestionCurriculum.version_code.in_((source_version, target_version))).all()}
            missing_ids = {row.id for row in locations if (row.id, target_version) not in mirrors}
            codes_by_question = {}
            if missing_ids:
                for question_id, point_code in db.query(
                        QuestionKnowledgePoint.question_id, QuestionKnowledgePoint.point_code).filter(
                            QuestionKnowledgePoint.role == "main").all():
                    if question_id in missing_ids:
                        codes_by_question.setdefault(question_id, []).append(point_code)
                catalog_paths = [{"point_code": row.point_code, **row.to_dict()}
                                 for row in db.query(KnowledgePointCurriculum).filter(
                                     KnowledgePointCurriculum.version_code.in_((source_version, target_version))).all()]
                from mathbank.knowledge_points import get_curriculum_ancestors
                routing_index = build_curriculum_routing_index(
                    catalog_paths, source_version, target_version, payload["curriculum"],
                    target_ancestors=get_curriculum_ancestors(target_version),
                )
            switch_summary = {"source_version": source_version, "target_version": target_version,
                              "restored_existing": len(locations) - len(missing_ids),
                              "created": 0, "section": 0, "chapter": 0, "unclassified": 0,
                              "preserved_source_mirrors": 0}
            source_snapshots = []
            for question in locations:
                source_map = mirrors.get((question.id, source_version))
                if source_map is None:
                    # A legacy main-table position is genuine source evidence;
                    # freeze it before leaving so a later return is lossless.
                    source_location = (question.category_compulsory, question.category_chapter, question.category_knowledge)
                    source_snapshots.append({"question_id": question.id, "version_code": source_version,
                                             **dict(zip(("compulsory", "chapter", "knowledge"), source_location))})
                    switch_summary["preserved_source_mirrors"] += 1
                else:
                    source_location = (source_map.compulsory, source_map.chapter, source_map.knowledge)
                if question.id not in missing_ids:
                    continue  # Existing empty or historical positions are user data.
                new_comp, new_chap, new_know = route_chapter(
                    *source_location, target_version,
                    routing_index=routing_index, point_codes=codes_by_question.get(question.id, ()),
                )
                db.add(QuestionCurriculum(question_id=question.id, version_code=target_version,
                                         compulsory=new_comp, chapter=new_chap, knowledge=new_know))
                switch_summary["created"] += 1
                switch_summary["section" if new_know else "chapter" if new_chap else "unclassified"] += 1
            if source_snapshots:
                # Core INSERT keeps explicit historical NULL values; ORM
                # defaults would otherwise turn those original values into "".
                db.execute(QuestionCurriculum.__table__.insert(), source_snapshots)
        # Batch update main questions table categories with target version values
        from sqlalchemy import text
        db.flush()
        db.execute(text("""
            UPDATE questions 
            SET category_compulsory = (SELECT compulsory FROM question_curriculums WHERE question_id = questions.id AND version_code = :v),
                category_chapter = (SELECT chapter FROM question_curriculums WHERE question_id = questions.id AND version_code = :v),
                category_knowledge = (SELECT knowledge FROM question_curriculums WHERE question_id = questions.id AND version_code = :v)
            WHERE EXISTS (SELECT 1 FROM question_curriculums WHERE question_id = questions.id AND version_code = :v)
        """), {"v": target_version})

        write_private_text_atomic(
            metadata_path,
            json.dumps(payload, ensure_ascii=False, indent=2),
        )
        file_replaced = True
        db.commit()
        transaction_committed = True
    except Exception as e:
        db.rollback()
        if not transaction_committed:
            METADATA_CACHE = old_metadata
        if file_replaced and not transaction_committed:
            try:
                if old_file_contents is None:
                    metadata_path.unlink(missing_ok=True)
                else:
                    write_private_text_atomic(metadata_path, old_file_contents)
            except OSError as restore_error:
                print(
                    "[Metadata] Failed to restore metadata after DB rollback "
                    f"(type={type(restore_error).__name__})."
                )
        raise HTTPException(status_code=500, detail=f"保存元数据失败: {str(e)}")

    # Everything below is post-commit and must not change the successful save
    # into an error response or compensate already-durable database changes.
    METADATA_CACHE = payload
    print(
        f"[Metadata] Saved new custom metadata to {METADATA_FILE} "
        f"(Detected version: {target_version})"
    )
    schedule_database_export(background_tasks, operation="save_metadata")
    return {"status": "success", "message": "元数据配置保存成功！",
            "curriculum_version": target_version, "classification_switch": switch_summary}

# ----------------- DB Statistics API -----------------

@app.get("/api/stats")
def get_db_stats(db: Session = Depends(get_db)):
    try:
        total = db.query(Question).count()
        normal = db.query(Question).filter(Question.difficulty == "normal").count()
        easy_error = db.query(Question).filter(Question.difficulty == "easy_error").count()
        challenge = db.query(Question).filter(Question.difficulty == "challenge").count()
        qiangji = db.query(Question).filter(Question.difficulty == "qiangji").count()
        level = difficulty_level_expression()
        difficulty_rows = dict(db.query(level, func.count(Question.id)).join(BioQuestionProfile)
                               .filter(level.in_(LEVEL_IDS)).group_by(level).all())
        bio_difficulty_counts = {key: difficulty_rows.get(key, 0) for key in LEVEL_IDS}
        bio_difficulty_counts[UNRATED] = total - sum(bio_difficulty_counts.values())
        
        # Cascaded Stage & Chapter Counts
        rows = db.query(
            Question.category_compulsory,
            Question.category_chapter
        ).all()
        
        comp_chap_stats = {}
        for comp, chap in rows:
            comp_val = comp or "未分类"
            chap_val = chap or "未分章节"
            if comp_val not in comp_chap_stats:
                comp_chap_stats[comp_val] = {}
            if chap_val not in comp_chap_stats[comp_val]:
                comp_chap_stats[comp_val][chap_val] = 0
            comp_chap_stats[comp_val][chap_val] += 1
            
        def compulsory_sort_key(comp_name: str):
            if not comp_name or comp_name == "未分类":
                return (99, 99, comp_name or "")
            num_map = {'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6}
            is_comp = 0 if ("必修" in comp_name and "选" not in comp_name) else 1
            num = 99
            for k, v in num_map.items():
                if k in comp_name:
                    num = min(num, v)
            return (is_comp, num, comp_name)

        sorted_comp_chap_stats = {
            k: comp_chap_stats[k]
            for k in sorted(comp_chap_stats.keys(), key=compulsory_sort_key)
        }
            
        # Daily additions in local time (UTC+8)
        date_rows = db.query(Question.created_at).all()
        daily_adds = {}
        for (created_at,) in date_rows:
            if created_at:
                # Convert UTC to UTC+8 local time
                local_time = created_at + datetime.timedelta(hours=8)
                date_str = local_time.strftime("%Y-%m-%d")
                daily_adds[date_str] = daily_adds.get(date_str, 0) + 1

        return {
            "status": "success",
            "total_count": total,
            "normal_count": normal,
            "easy_error_count": easy_error,
            "challenge_count": challenge,
            "qiangji_count": qiangji,
            "bio_difficulty_counts": bio_difficulty_counts,
            "visual_count": db.query(BioQuestionProfile).filter(BioQuestionProfile.has_visual.is_(True)).count(),
            "possible_duplicate_count": db.query(Question.id).filter(Question.possible_duplicate_count > 0).count(),
            "compulsory_chapter_counts": sorted_comp_chap_stats,
            "daily_adds": daily_adds
        }
    except Exception as e:
        return JSONResponse(
            content={"status": "error", "message": f"获取统计数据失败: {str(e)}"},
            status_code=500
        )

@app.get("/api/categories")
def list_categories(db: Session = Depends(get_db)):
    # Initialize with predefined curriculum
    hierarchy = {}
    for comp, chapters in get_current_curriculum().items():
        hierarchy[comp] = {}
        for chap, sections in chapters.items():
            hierarchy[comp][chap] = list(sections)
            
    # Also fetch any custom entries from DB
    results = db.query(
        Question.category_compulsory,
        Question.category_chapter,
        Question.category_knowledge
    ).distinct().all()
    
    for comp, chap, know in results:
        if not comp:
            continue
        if comp not in hierarchy:
            hierarchy[comp] = {}
        if not chap:
            continue
        if chap not in hierarchy[comp]:
            hierarchy[comp][chap] = []
        if know and know not in hierarchy[comp][chap]:
            hierarchy[comp][chap].append(know)
            
    return hierarchy

# ----------------- AI Auto-Classification API -----------------

@app.get("/api/sources")
def get_sources(db: Session = Depends(get_db)):
    from mathbank.question_search import source_choices
    return source_choices(source for source, in db.query(Question.source).distinct())

@app.post("/api/shutdown")
def shutdown_server(
    x_mathbank_launch_id: str | None = Header(
        None, alias="X-MathBank-Launch-ID"
    ),
):
    if not x_mathbank_launch_id or not secrets.compare_digest(
        x_mathbank_launch_id, SERVER_INSTANCE_ID
    ):
        raise HTTPException(status_code=409, detail="Server instance changed")

    def stop_server():
        time.sleep(0.5)
        # Raising SIGINT inside this process lets uvicorn's installed handler
        # run its normal lifespan shutdown.  On Windows, os.kill(SIGINT) would
        # call TerminateProcess instead of delivering a cooperative console
        # control event.
        try:
            signal.raise_signal(signal.SIGINT)
        except Exception as exc:
            _SHUTDOWN_SCHEDULED.clear()
            print(f"[shutdown] Failed to raise cooperative SIGINT: {exc}")

    with _SHUTDOWN_SCHEDULE_LOCK:
        if _SHUTDOWN_SCHEDULED.is_set():
            return {
                "status": "already_stopping",
                "message": "题库系统已在关闭中...",
            }
        _SHUTDOWN_SCHEDULED.set()
        worker = threading.Thread(target=stop_server, daemon=True)
        try:
            worker.start()
        except Exception:
            _SHUTDOWN_SCHEDULED.clear()
            raise
    
    return {"status": "success", "message": "题库系统正在关闭中..."}


# ----------------- Storage Promotion Engine -----------------

@serialize_asset_lifecycle
def rollback_question_asset_promotions(promotions: list[tuple[Path, Path]]) -> None:
    """Best-effort compensation when a DB transaction rejects promoted files."""

    for source, destination in reversed(promotions):
        try:
            # Only newly created copies are logged. Reused permanent files
            # can belong to another committed question and are never removed.
            if destination.is_file() and source.is_file():
                destination.unlink()
        except OSError as exc:
            print(f"[Storage Rollback] Failed to restore a promoted asset: {type(exc).__name__}")


def _referenced_question_assets(db: Session) -> set[Path]:
    """Resolve every stored question image reference with one database query."""

    resolved_references: set[Path] = set()
    if not IS_TESTING:
        for name in data_location.draft_images(DATA_ROOT):
            resolved_references.add(resolve_upload_asset(
                f"/{UPLOAD_DIR_REL}/{name}", uploads_dir=UPLOAD_DIR,
                url_prefix=UPLOAD_DIR_REL, require_file=False,
            ))
    rows = db.query(
        Question._image_paths,
        Question.content,
        Question.answer_markdown,
        Question.review,
        Question._content_tikz_assets,
        Question._answer_tikz_assets,
        Question.tikz_reference_image_path,
    ).yield_per(250)
    for raw_paths, content, answer_markdown, review, content_assets, answer_assets, legacy_reference in rows:
        references = []
        try:
            parsed = json.loads(raw_paths or "[]")
            if not isinstance(parsed, list):
                raise ValueError("题目图片清单不是数组，已停止清理")
            references.extend(parsed)
            references.extend(structured_question_assets(
                content_assets, answer_assets, legacy_reference=legacy_reference,
            ))
        except (TypeError, ValueError) as exc:
            raise ValueError("题目图片记录损坏，已停止清理") from exc
        references.extend(embedded_question_assets(content, answer_markdown, review))
        references.extend(
            re.findall(
                r'/static/(?:uploads|test_uploads)/[a-zA-Z0-9_./-]+',
                f"{content or ''}\n{answer_markdown or ''}",
            )
        )
        for reference in references:
            try:
                resolved = resolve_upload_asset(
                    reference,
                    uploads_dir=UPLOAD_DIR,
                    url_prefix=UPLOAD_DIR_REL,
                    require_file=False,
                )
            except AssetSecurityError:
                continue
            resolved_references.add(resolved)
    for (material,) in db.query(BioQuestionGroup.content).yield_per(250):
        for reference in embedded_question_assets(material):
            try:
                resolved_references.add(resolve_upload_asset(
                    reference, uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL, require_file=False,
                ))
            except AssetSecurityError:
                continue
    return resolved_references


@serialize_asset_lifecycle
def delete_unreferenced_question_assets(db: Session, references) -> int:
    """Retain committed-away images recoverably after checking every reference."""

    candidates: set[Path] = set()
    for reference in set(references or []):
        try:
            candidates.add(
                resolve_upload_asset(
                    reference,
                    uploads_dir=UPLOAD_DIR,
                    url_prefix=UPLOAD_DIR_REL,
                    require_file=False,
                )
            )
        except AssetSecurityError:
            print("[Storage Cleanup] Skipped an invalid legacy image path.")

    if not candidates:
        return 0
    referenced = _referenced_question_assets(db)
    removed = 0
    for candidate in candidates:
        try:
            if candidate not in referenced:
                relative = candidate.relative_to(Path(UPLOAD_DIR).resolve()).as_posix()
                removed += int(quarantine_asset(
                    f"/{UPLOAD_DIR_REL}/{relative}", uploads_dir=UPLOAD_DIR,
                    url_prefix=UPLOAD_DIR_REL, reason="question-reference-removed",
                ))
        except (OSError, AssetLifecycleError):
            print("[Storage Cleanup] Skipped an unavailable legacy image path.")
    return removed


@serialize_asset_lifecycle
def promote_question_temp_assets(
    content: str,
    answer_markdown: str,
    image_paths_list: list,
    *,
    promotion_log: list[tuple[Path, Path]] | None = None,
    path_map: dict[str, str] | None = None,
) -> tuple:
    """Copy temporary images durably, preserving drafts and shared import cards."""
    import shutil

    if not isinstance(image_paths_list, list):
        raise AssetSecurityError("image_paths 必须是插图路径数组。")

    embedded_paths = embedded_question_assets(content, answer_markdown)
    all_references = [value for value in image_paths_list if value] + embedded_paths

    # Validate the complete set before moving anything.  A bad second path must
    # not leave the first path half-promoted.
    canonical_by_input: dict[str, str] = {}
    resolved_by_canonical: dict[str, Path] = {}
    for reference in all_references:
        canonical = normalize_upload_asset_reference(
            reference,
            uploads_dir=UPLOAD_DIR,
            url_prefix=UPLOAD_DIR_REL,
        )
        canonical_by_input[reference] = canonical
        resolved_by_canonical.setdefault(
            canonical,
            resolve_upload_asset(
                canonical,
                uploads_dir=UPLOAD_DIR,
                url_prefix=UPLOAD_DIR_REL,
            ),
        )

    upload_root = Path(UPLOAD_DIR).resolve()
    temp_root = Path(TMP_UPLOAD_DIR).resolve()
    promoted_by_canonical: dict[str, str] = {}
    for canonical, source in resolved_by_canonical.items():
        if source.parent == temp_root:
            destination_url = f"/{UPLOAD_DIR_REL}/{source.name}"
            destination = resolve_upload_asset(
                destination_url,
                uploads_dir=upload_root,
                url_prefix=UPLOAD_DIR_REL,
                require_file=False,
            )
            # A previous card may already have copied this same shared image.
            # Reuse only byte-identical content and never overwrite a collision.
            from mathbank.asset_lifecycle import restore_asset
            restore_asset(destination, uploads_dir=upload_root)
            if destination.exists():
                with source.open("rb") as original, destination.open("rb") as existing:
                    while True:
                        left, right = original.read(1024 * 1024), existing.read(1024 * 1024)
                        if left != right:
                            raise AssetSecurityError("目标插图文件已存在且内容不同，已停止覆盖。")
                        if not left:
                            break
            else:
                # Exclusive creation plus the lifecycle lock makes rollback
                # ownership unambiguous even under concurrent batch imports.
                output = destination.open("xb")
                try:
                    with output, source.open("rb") as original:
                        shutil.copyfileobj(original, output)
                        output.flush()
                        os.fsync(output.fileno())
                except Exception:
                    destination.unlink(missing_ok=True)
                    raise
                if promotion_log is not None:
                    promotion_log.append((source, destination))
            promoted_by_canonical[canonical] = normalize_upload_asset_reference(
                destination_url,
                uploads_dir=upload_root,
                url_prefix=UPLOAD_DIR_REL,
            )
        elif source.is_relative_to(upload_root):
            promoted_by_canonical[canonical] = canonical
        else:  # Defensive; resolve_upload_asset should already make this impossible.
            raise AssetSecurityError("临时插图越出了上传目录。")

    replacements: dict[str, str] = {}
    for original, canonical in canonical_by_input.items():
        promoted = promoted_by_canonical[canonical]
        replacements[original] = promoted
        replacements[canonical] = promoted

    new_content = rewrite_question_asset_paths(content, replacements)
    new_answer = rewrite_question_asset_paths(answer_markdown, replacements)
    if path_map is not None:
        path_map.update({old: new for old, new in replacements.items() if old != new})

    updated_paths: list[str] = []
    for original in image_paths_list:
        if not original:
            continue
        promoted = promoted_by_canonical[canonical_by_input[original]]
        if promoted not in updated_paths:
            updated_paths.append(promoted)

    for embedded in embedded_paths:
        promoted = promoted_by_canonical[canonical_by_input[embedded]]
        if promoted not in updated_paths:
            updated_paths.append(promoted)

    return new_content, new_answer, updated_paths


# ----------------- Paper Generation API Endpoints -----------------

def _paper_questions_by_id(db, question_ids):
    """Use bounded SQL parameter lists for large papers, including legacy SQLite."""
    ids = list(question_ids)
    query = db.query(Question).options(
        selectinload(Question.curriculum_mappings).selectinload(QuestionCurriculum.sub_knowledge_rows),
        selectinload(Question.bio_profile).joinedload(BioQuestionProfile.group).undefer(BioQuestionGroup.content),
    )
    return [row for start in range(0, len(ids), 500)
            for row in query.filter(Question.id.in_(ids[start:start + 500])).all()]

@app.get("/api/paper/questions")
def get_paper_questions(ids: str = "", db: Session = Depends(get_db)):
    """获取指定 ID 列表的完整题目数据（组卷试题篮批量拉取）"""
    if not ids:
        return {"status": "success", "data": []}
    try:
        id_list = [int(i.strip()) for i in ids.split(",") if i.strip().isdigit()]
        if not id_list:
            return {"status": "success", "data": []}
        questions = _paper_questions_by_id(db, id_list)
        version = get_active_version_code()
        q_map = {q.id: q.to_dict(version) for q in questions}
        refs_by_id = reference_payloads(db, questions)
        seq_map = get_seq_mapping(db, id_list)
        result = [
            {**q_map[qid], "question_references": refs_by_id.get(qid, []), "seq_num": seq_map.get(qid)}
            for qid in id_list
            if qid in q_map
        ]
        return {"status": "success", "data": result}
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=500)

def _paper_image_options(item, question):
    """Limit local layout overrides to actual images in this question and its shared material."""
    options = {}
    if "image_layouts" in item:
        group = question.get("bio_group") or {}
        source = "\n".join((question.get("content") or "", group.get("material") or "",
                            question.get("answer_markdown") or ""))
        options["image_layouts"] = normalize_image_layouts(item["image_layouts"], source)
    if isinstance(item.get("figure_align"), str) and item["figure_align"] in FIGURE_ALIGN_VALUES:
        options["figure_align"] = item["figure_align"]
    if type(item.get("figure_align_custom")) is bool:
        options["figure_align_custom"] = item["figure_align_custom"]
    if isinstance(item.get("figure_size"), str) and item["figure_size"] in FIGURE_SIZE_VALUES:
        options["figure_size"] = item["figure_size"]
    return options


@app.post("/api/paper/save")
def save_paper(payload: dict, background_tasks: BackgroundTasks, db: Session = Depends(get_db)):
    """保存排版好的试卷，自增被选中题目的 usage_count"""
    try:
        if not isinstance(payload, dict):
            raise ValueError("试卷数据格式不正确。")
        title = str(payload.get("title", "未命名试卷")).strip()
        subtitle = str(payload.get("subtitle", "")).strip()
        paper_type = payload.get("paper_type", "exam")
        questions_payload = payload.get("questions", [])

        if not title or len(title) > 200 or len(subtitle) > 200:
            raise ValueError("试卷标题不能为空，且标题与副标题均不能超过 200 字。")
        if paper_type not in {"exam", "quiz", "exam_19"}:
            raise ValueError("不支持的试卷模板。")
        if not isinstance(questions_payload, list) or not questions_payload:
            raise ValueError("试卷中至少需要包含一道题目。")
        if len(questions_payload) > MAX_PAPER_QUESTIONS:
            raise ValueError(f"单份试卷最多可选 {MAX_PAPER_QUESTIONS} 道题。")

        normalized_items = []
        seen_question_ids = set()
        for item in questions_payload:
            if not isinstance(item, dict):
                raise ValueError("试卷题目数据格式不正确。")
            question_id = int(item.get("id"))
            score = normalize_paper_score(item.get("score", 5))
            if question_id <= 0:
                raise ValueError("题目 ID 应为正整数。")
            if question_id in seen_question_ids:
                raise ValueError("同一道题不能在一份试卷中重复出现。")
            seen_question_ids.add(question_id)
            normalized_items.append((question_id, score))

        # An export and a save of the same draft can finish concurrently.
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        questions = _paper_questions_by_id(db, seen_question_ids)
        question_map = {question.id: question for question in questions}
        missing_ids = sorted(seen_question_ids - set(question_map))
        if missing_ids:
            raise ValueError("试卷中包含已删除或不存在的题目。")

        total_score = sum(score for _question_id, score in normalized_items)
        
        meta = payload.get("metadata", {})
        if not isinstance(meta, dict):
            meta = {}
        meta["layout"] = normalize_paper_layout(payload.get("layout", meta.get("layout")), paper_type)
        records = {key: value.to_dict(get_active_version_code()) for key, value in question_map.items()}
        meta["question_layouts"] = {
            str(question_id): _paper_image_options(item, records[question_id])
            for item, (question_id, _) in zip(questions_payload, normalized_items)
        }
        meta["show_secret"] = payload.get("show_secret", False)
        meta["show_notice"] = payload.get("show_notice", True)
        meta["section_order"] = normalize_section_order(payload.get("section_order", meta.get("section_order")))
        if "solution_space_default" in meta:
            meta["solution_space_default"] = normalize_solution_space_cm(meta["solution_space_default"])
        meta["solution_spaces"] = {
            str(question_id): normalize_solution_space_cm(item["solution_space"])
            for item, (question_id, _) in zip(questions_payload, normalized_items)
            if item.get("solution_space") not in (None, "")
        }

        # Persist the same numbering that the paper builder and both exporters use.
        from mathbank.bio_group_layout import paper_question_sections
        from mathbank.question_types import paper_type_order
        sections = paper_question_sections([{"question": records[key]} for key, _ in normalized_items], paper_type)
        order = paper_type_order(sections, paper_type, get_metadata_config()["question_types"], meta["section_order"])
        printed = [normalized_items[row.index] for section in order for row in sections.get(section, [])]
        if len(printed) != len(normalized_items):
            raise ValueError("请核对试卷题序。")
        mode = payload.get("record_mode", "saved")
        layout_keys = ("layout", "question_layouts", "show_secret", "show_notice", "section_order", "solution_spaces")
        signature = hashlib.sha256(json.dumps(
            [title, subtitle, paper_type, printed, {key: meta[key] for key in layout_keys}],
            ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")).hexdigest()
        # A fresh save can claim the record created by a previous export.
        matches = db.query(Paper).filter(Paper.title == title, Paper.paper_type == paper_type).order_by(Paper.id.desc())
        for existing in matches:
            try:
                previous = json.loads(existing.metadata_json or "{}")
            except ValueError:
                continue
            if not isinstance(previous, dict) or previous.get("use_signature") != signature:
                continue
            if mode != "export" and previous.get("record_mode") != "export":
                break
            ids = db.query(PaperQuestion.question_id).filter_by(paper_id=existing.id).order_by(PaperQuestion.order_index)
            if [q[0] for q in ids] != [q[0] for q in printed]:
                continue
            existing_id = existing.id
            if mode != "export":
                previous.update(meta, record_mode="saved", use_signature=signature)
                existing.metadata_json = json.dumps(previous)
                db.commit()
                schedule_database_export(background_tasks, operation="save_paper")
            else:
                db.rollback()
            return {"status":"success", "paper_id":existing_id, "reused":True, "message":"已关联试卷记录。"}
        meta["use_signature"] = signature
        meta["record_mode"] = "export" if mode == "export" else "saved"
        # SQLite can reuse a deleted maximum rowid. A saved paper number survives deletion.
        from sqlalchemy import text as sql_cmd
        db.execute(sql_cmd("CREATE TABLE IF NOT EXISTS campus_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL)"))
        db.execute(sql_cmd("INSERT OR IGNORE INTO campus_counter VALUES ('paper',0)"))
        db.execute(sql_cmd("UPDATE campus_counter SET value=MAX(value,COALESCE((SELECT MAX(id) FROM papers),0))+1 WHERE name='paper'"))
        new_paper_id = db.execute(sql_cmd("SELECT value FROM campus_counter WHERE name='paper'")).scalar_one()
        paper = Paper(
            id=new_paper_id, title=title,
            subtitle=subtitle,
            paper_type=paper_type,
            total_score=total_score,
            metadata_json=json.dumps(meta)
        )
        db.add(paper)
        db.flush()
        
        for idx, (qid, score) in enumerate(printed):
            pq = PaperQuestion(
                paper_id=paper.id,
                question_id=qid,
                order_index=idx + 1,
                score=score
            )
            db.add(pq)
            question = question_map[qid]
            question.usage_count = (question.usage_count or 0) + 1
                
        db.commit()
        schedule_database_export(background_tasks, operation="save_paper")
        return {"status": "success", "message": "试卷保存成功！", "paper_id": paper.id}
    except (TypeError, ValueError) as e:
        db.rollback()
        return JSONResponse(
            content={"status": "error", "message": str(e)}, status_code=400
        )
    except Exception as e:
        db.rollback()
        return JSONResponse(content={"status": "error", "message": f"保存试卷失败: {str(e)}"}, status_code=500)

@app.get("/api/papers")
def list_papers(db: Session = Depends(get_db)):
    """获取所有历史试卷列表"""
    try:
        from sqlalchemy import func

        rows = (
            db.query(Paper, func.count(PaperQuestion.id))
            .outerjoin(PaperQuestion, PaperQuestion.paper_id == Paper.id)
            .group_by(Paper.id)
            .order_by(Paper.created_at.desc())
            .all()
        )
        result = []
        for p, q_count in rows:
            d = p.to_dict()
            d["question_count"] = int(q_count)
            result.append(d)
        return {"status": "success", "data": result}
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=500)

@app.get("/api/papers/{paper_id}")
def get_paper_detail(paper_id: int, db: Session = Depends(get_db)):
    """获取单张试卷的详细信息及关联题目列表（用于一键载入）"""
    try:
        paper = db.query(Paper).filter(Paper.id == paper_id).first()
        if not paper:
            return JSONResponse(content={"status": "error", "message": "试卷不存在"}, status_code=404)
        
        rows = (
            db.query(PaperQuestion, Question)
            .join(Question, Question.id == PaperQuestion.question_id)
            .filter(PaperQuestion.paper_id == paper_id)
            .order_by(PaperQuestion.order_index.asc())
            .all()
        )

        result = paper.to_dict()
        try:
            metadata = json.loads(paper.metadata_json or "{}")
        except (ValueError, TypeError):
            metadata = {}
        if not isinstance(metadata, dict):
            metadata = {}
        try:
            result["layout"] = normalize_paper_layout(metadata.get("layout"), paper.paper_type)
        except ValueError:
            result["layout"] = normalize_paper_layout(None, paper.paper_type)
        saved_layouts = metadata.get("question_layouts")
        if not isinstance(saved_layouts, dict):
            saved_layouts = {}
        solution_spaces = result.pop("solution_spaces")
        questions_list = []
        for paper_question, question in rows:
            data = question.to_dict(get_active_version_code())
            saved_item = saved_layouts.get(str(question.id))
            if isinstance(saved_item, dict):
                try:
                    data.update(_paper_image_options(saved_item, data))
                except ValueError:
                    pass  # Use this question's own layout for legacy options.
            questions_list.append({
                "id": question.id,
                "score": paper_question.score,
                "solution_space": solution_spaces.get(str(question.id)),
                "image_layouts": data["image_layouts"],
                "question": data,
            })
                
        result["questions"] = questions_list
        return {"status": "success", "data": result}
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=500)

@app.delete("/api/papers/{paper_id}")
def delete_paper(paper_id: int, background_tasks: BackgroundTasks, db: Session = Depends(get_db)):
    """删除指定的历史试卷，并同步扣减关联题目的 usage_count"""
    try:
        paper = db.query(Paper).filter(Paper.id == paper_id).first()
        if not paper:
            return JSONResponse(content={"status": "error", "message": "试卷不存在"}, status_code=404)
            
        pqs = db.query(PaperQuestion).filter(PaperQuestion.paper_id == paper_id).all()
        reference_counts = {}
        for paper_question in pqs:
            reference_counts[paper_question.question_id] = (
                reference_counts.get(paper_question.question_id, 0) + 1
            )
        questions = _paper_questions_by_id(db, reference_counts)
        for question in questions:
            if question.usage_count:
                question.usage_count = max(
                    0,
                    question.usage_count - reference_counts.get(question.id, 0),
                )
                
        db.query(PaperQuestion).filter(PaperQuestion.paper_id == paper_id).delete()
        db.delete(paper)
        db.commit()
        schedule_database_export(background_tasks, operation="delete_paper")
        return {"status": "success", "message": "试卷记录已成功删除"}
    except Exception as e:
        db.rollback()
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=500)


class PaperExportValidationError(ValueError):
    """Raised when a paper export request cannot describe a complete paper."""


def _prepare_paper_export_questions(questions_input, db: Session) -> list[dict]:
    """Validate an export cart and hydrate every referenced question in order."""
    if not isinstance(questions_input, list) or not questions_input:
        raise PaperExportValidationError("卷面为空，试卷中至少需要包含一道题目。")
    if len(questions_input) > MAX_PAPER_QUESTIONS:
        raise PaperExportValidationError(f"单份试卷最多可选 {MAX_PAPER_QUESTIONS} 道题。")

    normalized_items = []
    seen_question_ids = set()
    for item in questions_input:
        if not isinstance(item, dict):
            raise PaperExportValidationError("试卷题目数据格式不正确。")
        raw_question_id = item.get("id")
        if isinstance(raw_question_id, bool):
            raise PaperExportValidationError("试卷中包含无效的题目 ID。")
        if isinstance(raw_question_id, int):
            question_id = raw_question_id
        elif isinstance(raw_question_id, str) and raw_question_id.strip().isdigit():
            question_id = int(raw_question_id.strip())
        else:
            raise PaperExportValidationError("试卷中包含无效的题目 ID。")
        if question_id <= 0:
            raise PaperExportValidationError("试卷中包含无效的题目 ID。")
        if question_id in seen_question_ids:
            raise PaperExportValidationError("同一道题不能在一份试卷中重复出现。")
        seen_question_ids.add(question_id)
        normalized_items.append((item, question_id))

    questions_db = _paper_questions_by_id(db, seen_question_ids)
    version = get_active_version_code()
    question_map = {question.id: question.to_dict(version) for question in questions_db}
    refs_by_id = reference_payloads(db, questions_db)
    if seen_question_ids - set(question_map):
        raise PaperExportValidationError("试卷中包含已删除或不存在的题目。")

    questions_data = []
    for item, question_id in normalized_items:
        question_data = dict(question_map[question_id])
        question_data["question_references"] = refs_by_id.get(question_id, [])
        question_data = export_reference_text(question_data)
        try:
            question_data.update(_paper_image_options(item, question_data))
            score = normalize_paper_score(item.get("score", 5))
        except ValueError as exc:
            raise PaperExportValidationError(str(exc)) from exc
        export_item = {"question": question_data, "score": score}
        if item.get("solution_space") is not None:
            export_item["solution_space"] = item.get("solution_space")
        questions_data.append(export_item)
    return questions_data


def _paper_export_layout(payload, paper_type):
    try:
        return normalize_paper_layout(payload.get("layout"), paper_type)
    except ValueError as exc:
        raise PaperExportValidationError(str(exc)) from exc


@app.get("/api/paper/export/preflight/{report_id}")
def get_paper_export_preflight(report_id: str):
    """Read the bounded local audit snapshot associated with one export."""
    try:
        return {"status": "success", "preflight": read_export_preflight(report_id)}
    except (OSError, ValueError):
        return JSONResponse(content={"status": "error", "message": "导出预检记录不存在或已过期。"}, status_code=404)


@app.post("/api/paper/export/tex")
def export_paper_tex(payload: dict, db: Session = Depends(get_db)):
    """导出 LaTeX 源码 ZIP 压缩包"""
    try:
        title = payload.get("title", "生物竞赛练习卷")
        subtitle = payload.get("subtitle", "")
        paper_type = payload.get("paper_type", "exam")
        show_secret = payload.get("show_secret", False)
        layout = _paper_export_layout(payload, paper_type)
        show_notice = payload.get("show_notice", True)
        questions_input = payload.get("questions", [])
        questions_data = _prepare_paper_export_questions(questions_input, db)
                
        tex_main = build_latex_document(title, subtitle, paper_type, questions_data, include_answers=False, show_secret=show_secret, show_notice=show_notice, question_types=get_metadata_config()["question_types"], section_order=payload.get("section_order"), layout=layout)
        tex_ans = build_latex_document(title + " (参考答案与解析)", subtitle, paper_type, questions_data, include_answers=True, show_secret=show_secret, show_notice=show_notice, question_types=get_metadata_config()["question_types"], section_order=payload.get("section_order"), layout=layout)
        
        if paper_type == "exam_19":
            tex_answer_sheet = build_answer_sheet_latex(title, subtitle, questions_data, layout=layout)
        else:
            tex_answer_sheet = None

        preflight, image_paths = preflight_paper_export(questions_data,
            {"paper": tex_main, "answers": tex_ans, "answer_sheet": tex_answer_sheet},
            target="tex", uploads_dir=UPLOAD_DIR, upload_url_prefix=UPLOAD_DIR_REL)
        zip_bytes = create_tex_zip_package(title, tex_main, tex_ans, image_paths, answer_sheet_tex=tex_answer_sheet, preflight_report=preflight)
        
        from urllib.parse import quote
        safe_title = re.sub(r'[/\\?%*:|"<>]', '_', title.strip()) or "试卷"
        encoded_filename = quote(f"{safe_title}.zip")
        return Response(content=zip_bytes, media_type="application/zip", headers={
            "X-Export-Preflight-ID": preflight["id"],
            "Content-Disposition": f"attachment; filename=\"paper_export.zip\"; filename*=utf-8''{encoded_filename}"
        })
    except ExportPreflightError as e:
        return JSONResponse(content={"status": "error", "message": str(e), "preflight": e.report}, status_code=400)
    except PaperExportValidationError as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=400)
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": f"生成 LaTeX 源码失败: {str(e)}"}, status_code=500)

def _render_paper_pdf(source, paths, *, title, subtitle, paper_type, questions_data,
                      include_answers, show_secret, show_notice, section_order, layout,
                      answer_sheet=False):
    """Print the editable document for both display and download. Legacy sheets require TeX."""
    office = None if answer_sheet else find_office()
    if not office and shutil.which("xelatex"):
        pdf, log = compile_tex_to_pdf(source, paths)
        if pdf:
            return pdf, "xelatex", None
        return None, None, explain_latex_compile_error(log, source)
    elif not office:
        diagnostic = {
            "kind": "missing_pdf_engine", "location": "本机 PDF 排版组件",
            "summary": "历史答题卡需要 XeLaTeX" if answer_sheet else "PDF 导出需要 Microsoft Word、LibreOffice Writer 或 XeLaTeX",
            "cause": "请安装所需的本地排版组件，完成后重新启动题库。",
            "fixes": ["将 xelatex 加入系统 PATH。" if answer_sheet else
                      "安装 LibreOffice Writer，或安装包含 xelatex 的 TeX Live。"],
        }
        return None, None, diagnostic
    try:
        pdf, renderer = render_office_pdf(
            office, source, title=title, subtitle=subtitle, paper_type=paper_type,
            questions_data=questions_data, include_answers=include_answers, show_secret=show_secret,
            show_notice=show_notice, uploads_dir=UPLOAD_DIR, question_types=get_metadata_config()["question_types"],
            section_order=section_order, layout=layout,
        )
    except PdfRenderError as exc:
        return None, None, {
            "kind": "writer_pdf_error", "location": "本地 PDF 排版",
            "summary": str(exc), "cause": exc.fix, "fixes": [exc.fix],
        }
    return pdf, renderer, None


@app.post("/api/paper/export/bundle")
def export_paper_bundle(payload: dict, db: Session = Depends(get_db)):
    """一键导出合并全套 Zip 压缩包（包含 LaTeX 源码、相关插图以及已编译好的 PDF）"""
    try:
        title = payload.get("title", "生物竞赛练习卷")
        subtitle = payload.get("subtitle", "")
        paper_type = payload.get("paper_type", "exam")
        show_secret = payload.get("show_secret", False)
        layout = _paper_export_layout(payload, paper_type)
        show_notice = payload.get("show_notice", True)
        questions_input = payload.get("questions", [])
        questions_data = _prepare_paper_export_questions(questions_input, db)
                
        tex_main = build_latex_document(title, subtitle, paper_type, questions_data, include_answers=False, show_secret=show_secret, show_notice=show_notice, question_types=get_metadata_config()["question_types"], section_order=payload.get("section_order"), layout=layout)
        tex_ans = build_latex_document(title + " (参考答案与解析)", subtitle, paper_type, questions_data, include_answers=True, show_secret=show_secret, show_notice=show_notice, question_types=get_metadata_config()["question_types"], section_order=payload.get("section_order"), layout=layout)
        
        if paper_type == "exam_19":
            tex_answer_sheet = build_answer_sheet_latex(title, subtitle, questions_data, layout=layout)
        else:
            tex_answer_sheet = None

        preflight, image_paths = preflight_paper_export(questions_data,
            {"paper": tex_main, "answers": tex_ans, "answer_sheet": tex_answer_sheet},
            target="bundle", uploads_dir=UPLOAD_DIR, upload_url_prefix=UPLOAD_DIR_REL)

        compiled = {}
        for name, source in (("试卷正文", tex_main), ("参考答案与解析", tex_ans), ("答题卡", tex_answer_sheet)):
            if not source:
                continue
            pdf_bytes, _, diagnostic = _render_paper_pdf(
                source, image_paths, title=title, subtitle=subtitle, paper_type=paper_type,
                questions_data=questions_data, include_answers=(name == "参考答案与解析"),
                show_secret=show_secret, show_notice=show_notice, section_order=payload.get("section_order"),
                layout=layout, answer_sheet=(name == "答题卡"),
            )
            if not pdf_bytes:
                diagnostic["document"] = name
                return JSONResponse(content={
                    "status": "error", "message": f"{name}：{diagnostic['summary']}。未生成不完整归档。",
                    "diagnostic": diagnostic, "preflight": preflight,
                }, status_code=400)
            compiled[name] = pdf_bytes
        main_pdf_bytes = compiled["试卷正文"]
        ans_pdf_bytes = compiled["参考答案与解析"]
        answer_sheet_pdf_bytes = compiled.get("答题卡")

        zip_bytes = create_full_bundle_zip_package(
            title, tex_main, tex_ans, image_paths,
            answer_sheet_tex=tex_answer_sheet,
            main_pdf_bytes=main_pdf_bytes,
            ans_pdf_bytes=ans_pdf_bytes,
            answer_sheet_pdf_bytes=answer_sheet_pdf_bytes,
            preflight_report=preflight,
        )
        
        from urllib.parse import quote
        safe_title = re.sub(r'[/\\?%*:|"<>]', '_', title.strip()) or "试卷"
        filename = f"{safe_title}_全套归档.zip"
        encoded_filename = quote(filename)
        return Response(content=zip_bytes, media_type="application/zip", headers={
            "X-Export-Preflight-ID": preflight["id"],
            "Content-Disposition": f"attachment; filename=\"paper_bundle.zip\"; filename*=utf-8''{encoded_filename}"
        })
    except ExportPreflightError as e:
        return JSONResponse(content={"status": "error", "message": str(e), "preflight": e.report}, status_code=400)
    except PaperExportValidationError as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=400)
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": f"生成全套合并包失败: {str(e)}"}, status_code=500)

def explain_latex_compile_error(log_text: str, tex_content: str) -> dict:
    """Explain one compile failure from the local compiler evidence."""
    return build_local_latex_diagnostic(log_text, tex_content)


@app.post("/api/paper/export/pdf")
def export_paper_pdf(payload: dict, db: Session = Depends(get_db)):
    """在线静默编译生成高清 PDF"""
    return _paper_pdf_response(payload, db, preview=False)


@app.post("/api/paper/preview/warmup")
def prepare_paper_preview():
    word_native.warm_up()
    return Response(status_code=204)


@app.post("/api/paper/preview")
def preview_paper(payload: dict, db: Session = Depends(get_db)):
    """Render an unrecorded student copy with exactly the same print path as the PDF button."""
    return _paper_pdf_response(dict(payload, target="paper", include_answers=False), db, preview=True)


@app.post("/api/paper/preview/pdf")
def preview_paper_pdf(payload: dict, db: Session = Depends(get_db)):
    """Open the full preview in a new window, checking the draft against current library data."""
    return _paper_pdf_response(dict(payload, target="paper", include_answers=False), db,
                               preview=True, preview_file=True)


def _preview_file(pdf, engine):
    return Response(content=pdf, media_type="application/pdf", headers={
        "Cache-Control": "private, no-store", "Content-Disposition": "inline",
        "X-PDF-Engine": engine,
    })


@app.get("/api/paper/preview/{token}/{page}.png")
def preview_paper_page(token: str, page: int, compact: bool = False):
    png = page_png(token, page, compact)
    if png is None:
        raise HTTPException(status_code=404, detail="请刷新试卷预览。")
    return Response(content=png, media_type="image/png", headers={
        "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin",
    })


def _paper_pdf_response(payload, db, *, preview, preview_file=False):
    try:
        title = payload.get("title", "生物竞赛练习卷")
        subtitle = payload.get("subtitle", "")
        paper_type = payload.get("paper_type", "exam")
        target = payload.get("target", "paper")  # "paper" or "sheet"
        include_answers = payload.get("include_answers", False)
        show_secret = payload.get("show_secret", False)
        layout = _paper_export_layout(payload, paper_type)
        show_notice = payload.get("show_notice", True)
        questions_input = payload.get("questions", [])
        questions_data = _prepare_paper_export_questions(questions_input, db)
        if preview:
            saved = cached_proof(dict(
                title=title, subtitle=subtitle, paper_type=paper_type, questions_data=questions_data,
                include_answers=include_answers, show_secret=show_secret, show_notice=show_notice,
                uploads_dir=UPLOAD_DIR, question_types=get_metadata_config()["question_types"],
                section_order=payload.get("section_order"), layout=layout,
            ), as_file=preview_file)
            if saved is not None:
                if preview_file:
                    return _preview_file(*saved)
                return JSONResponse(saved, headers={"Cache-Control": "no-store"})
            word_native.warm_up()

        if target == "sheet":
            tex_content = build_answer_sheet_latex(title, subtitle, questions_data, layout=layout)
        else:
            tex_content = build_latex_document(title, subtitle, paper_type, questions_data, include_answers=include_answers, show_secret=show_secret, show_notice=show_notice, question_types=get_metadata_config()["question_types"], section_order=payload.get("section_order"), layout=layout)

        preflight, image_paths = preflight_paper_export(questions_data,
            {"answer_sheet" if target == "sheet" else "paper": tex_content},
            target="pdf", uploads_dir=UPLOAD_DIR, upload_url_prefix=UPLOAD_DIR_REL, persist=not preview)
        pdf_bytes, pdf_engine, diagnostic = _render_paper_pdf(
            tex_content, image_paths, title=title, subtitle=subtitle, paper_type=paper_type,
            questions_data=questions_data, include_answers=include_answers, show_secret=show_secret,
            show_notice=show_notice, section_order=payload.get("section_order"), layout=layout,
            answer_sheet=(target == "sheet"),
        )
        
        if pdf_bytes:
            if preview_file:
                return _preview_file(pdf_bytes, pdf_engine)
            if preview:
                return JSONResponse(proof_info(pdf_bytes, pdf_engine), headers={"Cache-Control": "no-store"})
            filename = f"sheet_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.pdf" if target == "sheet" else f"paper_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.pdf"
            return Response(content=pdf_bytes, media_type="application/pdf", headers={
                "X-PDF-Engine": pdf_engine,
                "X-Export-Preflight-ID": preflight["id"],
                "Content-Disposition": f'inline; filename="{filename}"'
            })
        else:
            diagnostic["document"] = "答题卡" if target == "sheet" else ("参考答案与解析" if include_answers else "试卷正文")
            return JSONResponse(
                content={
                    "status": "error",
                    "message": diagnostic.get("summary", "PDF 编译失败"),
                    "diagnostic": diagnostic,
                    "preflight": preflight,
                },
                status_code=400,
            )
    except ExportPreflightError as e:
        return JSONResponse(content={"status": "error", "message": str(e), "preflight": e.report}, status_code=400)
    except PaperExportValidationError as e:
        return JSONResponse(content={"status": "error", "message": str(e)}, status_code=400)
    except Exception as e:
        return JSONResponse(content={"status": "error", "message": f"编译 PDF 异常: {str(e)}"}, status_code=500)


@app.get("/api/runtime/pandoc/status")
def get_pandoc_runtime_status():
    """Report whether Word-native formula conversion is currently available."""
    install_state = PANDOC_INSTALL_MANAGER.snapshot()
    if install_state.get("status") in {"queued", "downloading", "verifying"}:
        return {"status": "success", "pandoc": install_state}
    return {"status": "success", "pandoc": pandoc_status()}


@app.post("/api/runtime/pandoc/install")
def install_pandoc_runtime():
    """Start or join the single verified app-local Pandoc installation task."""
    state = PANDOC_INSTALL_MANAGER.ensure()
    status_code = 200 if state.get("status") == "ready" else 202
    return JSONResponse(
        status_code=status_code,
        content={"status": "success", "pandoc": state},
    )


@app.get("/api/runtime/pandoc/install/{task_id}")
def get_pandoc_install_status(task_id: str):
    state = PANDOC_INSTALL_MANAGER.snapshot()
    if not state.get("task_id") or state.get("task_id") != task_id:
        return JSONResponse(
            status_code=404,
            content={"status": "error", "message": "Pandoc 安装任务不存在或已过期。"},
        )
    return {"status": "success", "pandoc": state}


@app.post("/api/paper/export/word")
def export_paper_word(payload: dict, db: Session = Depends(get_db)):
    """导出包含试卷正文与含答案解析两个 Word 文件的 ZIP 压缩包。"""
    try:
        title = payload.get("title", "生物竞赛练习卷")
        subtitle = payload.get("subtitle", "")
        paper_type = payload.get("paper_type", "exam")
        show_secret = payload.get("show_secret", False)
        layout = _paper_export_layout(payload, paper_type)
        show_notice = payload.get("show_notice", True)
        questions_input = payload.get("questions", [])
        as_single_docx = bool(payload.get("as_single_docx", False))
        include_answers = bool(payload.get("include_answers", False))
        questions_data = _prepare_paper_export_questions(questions_input, db)

        from urllib.parse import quote
        safe_title = re.sub(r'[/\\?%*:|"<>]', "_", title.strip()) or "试卷"

        if as_single_docx:
            docx_bytes, diagnostics = build_word_document(
                title,
                subtitle,
                paper_type,
                questions_data,
                include_answers=include_answers,
                show_secret=show_secret,
                show_notice=show_notice,
                uploads_dir=UPLOAD_DIR,
                question_types=get_metadata_config()["question_types"],
                section_order=payload.get("section_order"),
                layout=layout,
            )
            suffix = "_含答案与解析" if include_answers else ""
            filename = f"{safe_title}{suffix}.docx"
            encoded_filename = quote(filename)
            return Response(
                content=docx_bytes,
                media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                headers={
                    "Content-Disposition": f"attachment; filename=\"paper.docx\"; filename*=utf-8''{encoded_filename}",
                    "X-Word-Native-Formulas": str(diagnostics.get("native_formulas", 0)),
                    "X-Word-Fallback-Formulas": str(diagnostics.get("fallback_formulas", 0)),
                    "X-Word-Failed-Formulas": str(diagnostics.get("failed_formulas", 0)),
                    "X-Word-Missing-Images": str(diagnostics.get("missing_images", 0)),
                    "X-Word-Answer-Card-Omitted": "1" if diagnostics.get("answer_card_omitted") else "0",
                },
            )

        # Default: build clean student docx and full teacher docx with answers into a ZIP bundle
        main_docx, main_diag = build_word_document(
            title,
            subtitle,
            paper_type,
            questions_data,
            include_answers=False,
            show_secret=show_secret,
            show_notice=show_notice,
            uploads_dir=UPLOAD_DIR,
            question_types=get_metadata_config()["question_types"],
            section_order=payload.get("section_order"),
            layout=layout,
        )
        ans_docx, ans_diag = build_word_document(
            title,
            subtitle,
            paper_type,
            questions_data,
            include_answers=True,
            show_secret=show_secret,
            show_notice=show_notice,
            uploads_dir=UPLOAD_DIR,
            question_types=get_metadata_config()["question_types"],
            section_order=payload.get("section_order"),
            layout=layout,
        )

        zip_bytes = create_word_bundle_zip(title, main_docx, ans_docx)
        filename = f"{safe_title}_Word打包.zip"
        encoded_filename = quote(filename)
        return Response(
            content=zip_bytes,
            media_type="application/zip",
            headers={
                "Content-Disposition": f"attachment; filename=\"paper_word_bundle.zip\"; filename*=utf-8''{encoded_filename}",
                "X-Word-Native-Formulas": str(main_diag.get("native_formulas", 0) + ans_diag.get("native_formulas", 0)),
                "X-Word-Fallback-Formulas": str(main_diag.get("fallback_formulas", 0) + ans_diag.get("fallback_formulas", 0)),
                "X-Word-Failed-Formulas": str(main_diag.get("failed_formulas", 0) + ans_diag.get("failed_formulas", 0)),
                "X-Word-Missing-Images": str(main_diag.get("missing_images", 0) + ans_diag.get("missing_images", 0)),
                "X-Word-Answer-Card-Omitted": "1" if main_diag.get("answer_card_omitted") else "0",
            },
        )
    except PaperExportValidationError as e:
        return JSONResponse(
            content={"status": "error", "message": str(e)}, status_code=400
        )
    except Exception as e:
        return JSONResponse(
            content={"status": "error", "message": f"生成 Word 试卷包失败: {str(e)}"},
            status_code=500,
        )

# ----------------- Mount Static Folder last to allow API override -----------------
app.mount("/static", RetainedUploadStaticFiles(
    directory=str(STATIC_DIR), uploads_dir=UPLOAD_DIR, url_prefix=UPLOAD_DIR_REL,
), name="static")
if _DATA_SESSION is not None:
    _DATA_SESSION.ready()
