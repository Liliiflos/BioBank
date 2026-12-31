"""Select a portable data directory before binding any SQLite engine.

Only the machine-local pointer and OS locks belong to the application installation.
A portable directory has an identity and a clean-close manifest. Cloud transport
is external. A marker signals a writer, not a distributed lock.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
import hmac
import json
import os
import re
import stat
from pathlib import Path
import secrets
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
from mathbank import blocks


POINTER = ".system_generated/data-location.json"
MARKER = "biobank.json"
BANK, TEACHING = "math_question_bank.db", "teaching.db"
SETTINGS = "preferences.json"
UPLOADS = "static/uploads"
IMAGES = "images"
METADATA = "custom_metadata.json"
SOURCES = "content_sources.local.json"
PORTABLE_FILES = (SETTINGS, "processing.env", METADATA, SOURCES)
DOCUMENTS = ("document_projects", "received_documents", "document_tasks")
FILES = (SETTINGS, "processing.env", ".system_generated/content_sources.local.json")
FOLDERS = (UPLOADS, "data_backup", ".system_generated/retained_uploads",
           ".system_generated/document_projects", ".system_generated/received_documents",
           ".system_generated/export_preflights", ".system_generated/document_tasks",
           ".system_generated/library_transfer_tasks")
LEGACY_FORMAT = "BioBank.data/1"
FORMAT = "BioBank.data/2"
_SECRET = secrets.token_bytes(32)
_GATE = threading.RLock()


class LocationError(ValueError):
    pass


class RecoverableCopy(LocationError):
    """Verified files still carry the previous writer's session marker."""

    def __init__(self, path, revision, details, marker):
        super().__init__("资料核验完成，请确认原电脑已停止编辑并完成同步。")
        self.path = str(path)
        self.revision = revision
        self.details = details
        self.opened = marker.get("opened")


def _json(path: Path) -> dict:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        raise LocationError(f"请核对目录清单 {path.name}")
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise LocationError(f"请核对目录清单 {path.name}")
    return data


def _replace(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False, encoding="utf8") as f:
        tmp = Path(f.name)
        try:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        except Exception:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        # Windows sync clients may hold a short-lived read handle on the marker.
        for delay in (0.05, 0.1, 0.2, 0.4, None):
            try:
                os.replace(tmp, path)
                break
            except OSError as exc:
                if getattr(exc, "winerror", None) not in (32, 33) or delay is None:
                    raise
                time.sleep(delay)
    finally:
        tmp.unlink(missing_ok=True)


def local_state(project: Path):
    path = project / POINTER
    try:
        path.stat()
    except FileNotFoundError:
        return {}
    data = _json(path)
    if not isinstance(data.get("active"), str) or not Path(data["active"]).is_absolute():
        raise LocationError(f"请核对本机目录指针 {path}")
    if data.get("default") and not Path(data["active"]).exists():
        moved = default_path(project)
        if (moved / MARKER).is_file() and _marker(moved)["identity"] == data.get("identity"):
            data["active"] = str(moved)
    return data


def _sibling(project: Path, suffix: str):
    name = "BioBank" if project.name == "BioBank-融合版" else project.name
    return project.with_name(name + "-" + suffix)


def default_path(project: Path):
    return _sibling(project, "数据")


def backup_home(project: Path):
    return _sibling(project, "备份")


def _legacy_project(project):
    return any((project / f).exists() for f in (BANK, TEACHING, SETTINGS))


def compact(root: Path):
    return (root / MARKER).is_file() and _marker(root)["format"] in (FORMAT,blocks.FORMAT)


def backup_path(project: Path, root: Path):
    # Each library owns separate local backups and recoverable assets.
    if root == project:
        return project / "data_backup"
    identity = _marker(root)["identity"] if (root / MARKER).is_file() else "initial"
    key=hashlib.sha256(identity.encode()).hexdigest()[:16]
    if split(root):
        return blocks.cache(root,identity)/"recovery"/key
    return backup_home(project) / key


def active_path(project: Path) -> Path:
    state = local_state(project)
    if not state:
        if _legacy_project(project):
            return project
        return default_path(project)
    root = Path(state["active"])
    if state.get("identity") == "local":
        root = project
    if root != project:
        expected = state.get("identity")
        if not expected or _marker(root).get("identity") != expected:
            raise LocationError(f"请等待已选数据目录完成同步，核对资料身份后再启动 {root}")
        _required(root)
    return root


def split(root):
    return (root/MARKER).is_file() and _marker(root)["format"]==blocks.FORMAT


def database(root,key):
    if split(root):
        return blocks.dbfile(root,_marker(root)["identity"],"questions" if key==BANK else "teaching")
    return root/key


def is_live(root):
    return split(root) and _marker(root).get("status")=="live"


def catalog_version(root):
    mark=_marker(root)
    if mark.get("status")=="live":
        from .live_sync import installed_version
        return installed_version(root,mark)
    return mark.get("dataVersion","")


def preference_path(root):
    if is_live(root):
        from .live_sync import local_settings
        return local_settings(root,_marker(root))
    return root/SETTINGS


def hydrate(root):
    if is_live(root):
        from .live_sync import prepare
        prepare(root,_marker(root))
    elif split(root):
        blocks.materialize(root,_marker(root)["identity"])


def _required(root):
    images = IMAGES if compact(root) else UPLOADS
    indexes = [(key+"/"+blocks.INDEX) for key in blocks.STORES] if split(root) else [BANK,TEACHING]
    for rel in (*indexes, images):
        target = root / rel
        if _link(target) or not (target.is_dir() if rel == images else target.is_file()):
            raise LocationError(f"请等待 {target} 同步完成后重试")


def _marker(root: Path) -> dict:
    marker = _json(root / MARKER)
    if marker.get("format") not in (FORMAT, LEGACY_FORMAT,blocks.FORMAT) or not isinstance(marker.get("identity"), str) or not marker["identity"]:
        raise LocationError("请选择带有 BioBank 数据清单的资料目录")
    return marker


def _digest(path):
    result = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def _link(path: Path):
    if path.is_symlink():
        return True
    if os.name == "nt":
        try:
            return getattr(path.lstat(), "st_reparse_tag", 0) == stat.IO_REPARSE_TAG_MOUNT_POINT
        except FileNotFoundError:
            pass
    return False


def _check_path(root, path):
    for segment in [path, *path.parents]:
        if segment == root:
            break
        if _link(segment):
            raise LocationError(f"请在常规资料目录下操作，检测到链接 {segment.name}")


def _validate_tree(root: Path):
    items = (*PORTABLE_FILES, IMAGES, *DOCUMENTS) if compact(root) else (*FILES, *FOLDERS)
    for rel in (*items, BANK, TEACHING, *(blocks.STORES if split(root) else ())):
        _check_path(root, root / rel)


def _validate_attachment(root: Path):
    """Adopt only a dedicated library, leaving other user files in place."""
    if not compact(root):
        return
    stores = blocks.STORES if split(root) else (BANK,TEACHING)
    allowed = {MARKER, *stores, *PORTABLE_FILES, IMAGES, *DOCUMENTS}
    if is_live(root):
        allowed.add("changes")
    for file in _entries(root):
        if file.name.lower() not in allowed:
            raise LocationError(f"所选目录内还有 {file.name}，请选择专用的题库数据文件夹")


def _entries(directory):
    """Explorer and sync clients may initialize a newly selected empty folder."""
    for path in directory.iterdir():
        if not _link(path):
            if path.name.lower() in {".ds_store","thumbs.db","desktop.ini",".stignore"} and path.is_file():
                continue
            if path.name==".stfolder" and path.is_dir():
                continue
        yield path


def _walk(directory, *, uploads=False, with_size=False):
    if not directory.exists():
        return
    with os.scandir(directory) as stream:
        for item in stream:
            f = Path(item.path)
            if item.name.lower() in {".ds_store", "thumbs.db", "desktop.ini"}:
                continue
            # Windows directory enumeration already supplied size and type.
            # Inspect reparse points individually for junctions and symlinks.
            tag = item.stat(follow_symlinks=False).st_file_attributes if os.name == "nt" else 0
            if item.is_symlink() or (tag and tag & stat.FILE_ATTRIBUTE_REPARSE_POINT and _link(f)):
                raise LocationError(f"请核对资料目录中的链接 {f.name}")
            if item.is_dir():
                if (uploads and item.name in {"tmp", ".tikz_temp"}) or item.name.startswith(".mathbank-backup-"):
                    continue
                yield from _walk(f, with_size=with_size)
            elif item.is_file() and not item.name.endswith(("-shm", "-wal", "-journal")):
                yield (f, item.stat().st_size) if with_size else f
            elif item.name.endswith(("-wal", "-journal")) and item.stat().st_size:
                raise LocationError(f"请先完成备份库的日志归档 {item.name}")


def draft_images(root):
    path = preference_path(root)
    if not path.is_file():
        return set()
    try:
        saved = json.loads(path.read_text("utf-8-sig"))
    except (ValueError, OSError, RecursionError) as exc:
        raise LocationError("请核对 preferences.json 设置文件的内容和同步状态") from exc
    if not isinstance(saved, dict):
        raise LocationError("请核对 preferences.json 的设置格式")
    drafts = saved.get("mathbank_local_drafts", "")
    if not isinstance(drafts, str):
        drafts = json.dumps(drafts)
    return set(re.findall(r"(?:^|/)static/uploads/((?:tmp/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp|gif))\b", drafts, re.I))


def _portable_items(root):
    """Map old and current profiles to the user data that travels with a library."""
    _validate_tree(root)
    current = compact(root)
    for dest in PORTABLE_FILES:
        if dest==SETTINGS and is_live(root) and preference_path(root).is_file():
            yield preference_path(root), Path(dest)
            continue
        rel = dest if current else {METADATA: "data_backup/" + METADATA,
                                    SOURCES: ".system_generated/" + SOURCES}.get(dest, dest)
        _check_path(root, root / rel)
        if (root / rel).is_file():
            yield root / rel, Path(dest)
    images = root / (IMAGES if current else UPLOADS)
    required = draft_images(root)
    for file in _walk(images, uploads=True):
        if file.suffix.lower() in {".png", ".jpeg", ".jpg", ".gif", ".webp"}:
            required.discard(file.relative_to(images).as_posix())
            yield file, Path(IMAGES) / file.relative_to(images)
    for name in sorted(required):
        original = images / name
        if not current and not original.exists():
            original = root / ".system_generated/retained_uploads/uploads/files" / name
        _check_path(root, original)
        if not original.is_file():
            raise LocationError(f"请恢复草稿引用的图片 {name} 后重试")
        yield original, Path(IMAGES) / name
    for dest in DOCUMENTS:
        folder = root / (dest if current else ".system_generated/" + dest)
        for file in _walk(folder):
            yield file, Path(dest) / file.relative_to(folder)


def _stamp(root: Path, *, current=None, segmented=None):
    """Verify databases and preferences by hash, pictures by filename/size inventory."""
    if current is None:
        current = compact(root)
    if current:
        if segmented is None:
            segmented=split(root)
        keys=[s+"/"+blocks.INDEX for s in blocks.STORES] if segmented else [BANK,TEACHING]
        result = {k: _digest(root / k) for k in (*keys, *PORTABLE_FILES) if (root / k).is_file()}
        packed = sorted((f.relative_to(root).as_posix(), size)
                        for rel in (IMAGES, *DOCUMENTS)
                        for f, size in _walk(root / rel, uploads=rel == IMAGES, with_size=True))
        for name in sorted(draft_images(root)):
            if name.startswith("tmp/"):
                image = root / IMAGES / name
                _check_path(root, image)
                if not image.is_file():
                    raise LocationError(f"请恢复草稿引用的图片 {name} 后重试")
                packed.append((name, image.stat().st_size))
        result["inventory"] = hashlib.sha256(json.dumps(packed, ensure_ascii=False).encode()).hexdigest()
        return result
    result = {k: _digest(root / k) for k in (BANK, TEACHING, *FILES) if (root / k).is_file()}
    packed = sorted((str(f.relative_to(root).as_posix()), f.stat().st_size)
                    for f in _walk(root / UPLOADS, uploads=True))
    result["images"] = hashlib.sha256(json.dumps(packed, ensure_ascii=False).encode()).hexdigest()
    extra = sorted((f.relative_to(root).as_posix(), f.stat().st_size)
                   for rel in FOLDERS[1:] for f in _walk(root / rel))
    result["other"] = hashlib.sha256(json.dumps(extra, ensure_ascii=False).encode()).hexdigest()
    metadata = root / "data_backup/custom_metadata.json"
    if metadata.is_file():
        result["metadata"] = _digest(metadata)
    return result


def _check_clean(root: Path, identity="", owner=""):
    _required(root)
    _validate_tree(root)
    mark = _marker(root)
    if identity and mark.get("identity") != identity:
        raise LocationError("预览后的资料身份已变化，请重新选择目录")
    if mark.get("status")=="live" and mark["format"]==blocks.FORMAT:
        hydrate(root)
        return mark
    if mark.get("status") == "open" and owner and owner == mark.get("owner"):
        return mark  # local crash recovery under the OS lock
    if mark.get("status") != "ready":
        raise LocationError("请先在原电脑关闭题库并等待同步完成")
    for db in (BANK, TEACHING):
        for suffix in ("-wal", "-journal"):
            path = root / (db + suffix)
            if path.exists() and path.stat().st_size:
                raise LocationError(f"请等待数据库日志完成归档 {path.name}")
    stamp = _stamp(root)
    if mark["format"] == LEGACY_FORMAT and "other" not in mark.get("files", {}):
        # Accept an older clean-close inventory until the next normal close.
        stamp.pop("other", None)
        stamp.pop("metadata", None)
    if mark.get("files") != stamp:
        raise LocationError("数据库、图片或偏好设置与上次关库记录有差异，请等待同步完成并核对冲突文件")
    hydrate(root)
    return mark


def _read(path: Path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", timeout=4, uri=True)


def _connection_counts(bank, teaching, *, verify=False):
    result = {}
    for db, conn, sources in [
        (BANK, bank, (("questions","questions"), ("papers","bio_source_papers"), ("saved","papers"))),
        (TEACHING, teaching, (("students","students"), ("exams","exam_results WHERE deleted=0"),
                              ("marks","exam_marks WHERE examId IN (SELECT id FROM exam_results WHERE deleted=0)")))
    ]:
        if verify and conn.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise LocationError(f"数据库完整性检查出现异常 {db}")
        for key, source in sources:
            result[key] = conn.execute("SELECT count(*) FROM " + source).fetchone()[0]
    return result


def _counts(root: Path, *, verify=False):
    with closing(_read(database(root,BANK))) as bank, closing(_read(database(root,TEACHING))) as teaching:
        return _connection_counts(bank, teaching, verify=verify)


def _plan(project: Path, active: Path, raw: str, *, verify=True):
    if not isinstance(raw, str) or not raw.strip():
        raise LocationError("请填写数据目录的绝对路径")
    path = Path(raw.strip().strip('"')).expanduser()
    if not path.is_absolute() or _link(path) or not path.name:
        raise LocationError("请选择普通文件夹的完整路径")
    path = path.resolve()
    if path == project or project in path.parents or path in project.parents:
        raise LocationError("请选择程序文件夹以外的独立数据文件夹")
    backups = backup_home(project)
    if path == backups or backups in path.parents or path in backups.parents:
        raise LocationError("请选择备份文件夹以外的独立数据文件夹")
    for parent in {project, active}:
        if path not in (project, active) and (parent in path.parents or path in parent.parents):
            raise LocationError("请选择独立于应用目录和当前资料目录的文件夹")
    if path.exists() and not path.is_dir():
        raise LocationError("请选择文件夹")
    if path == active:
        return path, "current", ""
    if not path.exists() or not any(_entries(path)):
        return path, "copy", ""
    if not (path / MARKER).is_file():
        raise LocationError("请选择空文件夹，或含有 biobank.json 的已同步资料目录")
    _validate_attachment(path)
    marker = _check_clean(path) if verify else _marker(path)
    return path, "attach", marker["identity"]


def _snapshot_revision(path, *, expected=None):
    """Bind handoff to the on-disk snapshot, independent of this PC's cache.

    Before 3.3 an open manifest still described the *previous* clean close.
    Validate both published indexes against their own blocks and SQLite in
    _verify_snapshot; keep the old inventory as a guard against partial sync.
    """
    marker = _marker(path)
    if (marker.get("status") != "open" or marker.get("format") != blocks.FORMAT
            or not all(isinstance(marker.get(k), str) and marker[k] for k in ("writer", "owner"))):
        raise LocationError("目录状态已变化，请在原电脑点击「关闭题库」，完成同步后重新选择。")
    _required(path)
    _validate_tree(path)
    _validate_attachment(path)
    files = _stamp(path)
    previous = marker.get("files")
    indexes = {store + "/" + blocks.INDEX for store in blocks.STORES}
    if (not isinstance(previous, dict) or not indexes.issubset(previous)
            or not previous.keys() <= files.keys()
            or (marker.get("published") and previous != files)
            or any(files.get(k) != v for k, v in previous.items() if k not in indexes | {SETTINGS})
            or previous.get("inventory") != files.get("inventory")):
        raise LocationError("图片、资料或配置清单仍在同步。请在原电脑点击「关闭题库」，两端同步完成后重试。")
    for store in blocks.STORES:
        if blocks.read_index(path, store)["size"] == 0:
            raise LocationError(f"请等待 {store} 目录中的数据块同步完成。")
    # The normal manifest tracks picture names and sizes. Bind confirmation
    # to their contents too, so a same-size edit invalidates the pending plan.
    from concurrent.futures import ThreadPoolExecutor

    def fingerprint(item):
        file, rel = item
        return rel.as_posix(), _digest(file)

    with ThreadPoolExecutor(max_workers=4) as pool:
        assets = sorted(pool.map(fingerprint, _portable_items(path)))
    revision = hashlib.sha256(json.dumps([marker, files, assets], sort_keys=True).encode()).hexdigest()
    if (_marker(path) != marker or _stamp(path) != files
            or (expected is not None and expected != revision)):
        raise LocationError("所选副本已变化，请重新核对目标文件夹")
    return marker, revision


def _copy_revision(project, active, path, *, expected=None):
    state = local_state(project)
    if (active.samefile(path) or state.get("active") != str(active)
            or (active != project and _marker(active)["identity"] != state.get("identity"))):
        raise LocationError("当前题库路径或资料身份已变化，请刷新设置。")
    return _snapshot_revision(path, expected=expected)


def _verify_snapshot(path, marker):
    # Never flush a stale working database over a snapshot from another PC.
    files = _stamp(path)
    blocks.materialize(path, marker["identity"], recover=False)
    result = _counts(path, verify=True)
    if _marker(path) != marker or _stamp(path) != files:
        raise LocationError("接入期间同步目录已更新，请重新选择。")
    return result, files


def _confirm_startup_handoff(path, counts):
    """An already selected library can receive another PC's marker between launches."""
    if (os.name != "nt" or not os.environ.get("MATHBANK_LAUNCH_ID")
            or os.environ.get("MATHBANK_NO_BROWSER") == "1"):
        return False
    import ctypes
    msg = (f"已核验同步题库\n{path}\n\n{counts['questions']:,} 道题 · {counts['papers']} 份原卷"
           f" · {counts['marks']:,} 条成绩\n\n目录保留着上次运行标记。请确认原电脑已关闭题库，"
           "文件同步已完成。\n\n选择「是」在本机接入，选择「否」退出。")
    return ctypes.windll.user32.MessageBoxW(None, msg, "BioBank · 接入同步题库", 0x10000 | 0x100 | 0x24) == 6


def _load_selected(path, identity="", owner=""):
    mark = _marker(path)
    if (mark.get("status") != "open" or mark["format"] != blocks.FORMAT
            or (identity and identity != mark["identity"]) or (owner and mark.get("owner") == owner)):
        return _check_clean(path, identity, owner)
    marker, revision = _snapshot_revision(path)
    if marker != mark:
        raise LocationError("同步目录已更新，请重新启动。")
    counts, files = _verify_snapshot(path, marker)
    if not _confirm_startup_handoff(path, counts):
        raise LocationError("请在原电脑关闭题库并完成同步后重新启动，或在启动提示中确认接入。")
    _snapshot_revision(path, expected=revision)
    for store in blocks.STORES:
        blocks.unpack(path, store, blocks.read_index(path, store))
    if _marker(path) != mark or _stamp(path) != files:
        raise LocationError("确认期间资料已更新，请重新启动。")
    return dict(mark, status="ready", files=files)


def _token(project, active, path, mode, identity, revision=""):
    key = json.dumps([str(x) for x in (project, active, path, mode, identity, revision)]).encode()
    return hmac.new(_SECRET, key, "sha256").hexdigest()


def preview(project, active, raw, *, recover=False, revision=None):
    path, mode, identity = _plan(project, active, raw, verify=False)
    if mode == "attach" and _marker(path).get("status") == "open":
        with _machine_lock(path):
            if recover and not revision:
                raise LocationError("请重新确认同步目录中的资料。")
            marker, revision = _copy_revision(project, active, path, expected=revision if recover else None)
            counts, _ = _verify_snapshot(path, marker)
            details = _preview_details(project, active, path, "recover", marker["identity"], revision, counts)
            if not recover:
                raise RecoverableCopy(path, revision, details, marker)
            return details
    if recover:
        raise LocationError("目标文件夹状态已变化，请重新选择")
    if mode == "attach":
        with _machine_lock(path):
            _check_clean(path, identity)
            return _preview_details(project, active, path, mode, identity)
    return _preview_details(project, active, path, mode, identity)


def _preview_details(project, active, path, mode, identity, revision="", counts=None):
    source = path if mode in ("attach", "recover") else active
    result = counts if counts is not None else _counts(source, verify=mode in ("attach", "recover"))
    if split(source):
        size=sum((source/store/blocks.INDEX).stat().st_size+sum(row[2] for row in blocks.read_index(source,store)["blocks"])
                 for store in blocks.STORES)
    else:
        size = sum(database(source,rel).stat().st_size for rel in (BANK, TEACHING))
    result["images"] = 0
    for item, dest in _portable_items(source):
        size += item.stat().st_size
        if dest.parts[0] == IMAGES:
            result["images"] += 1
    if mode == "copy":
        base = next(p for p in (path, *path.parents) if p.is_dir())
        if shutil.disk_usage(base).free < size:
            raise LocationError("请为复制腾出至少 %.2f GB 空间" % (size / 1024**3))
    plan = dict(path=str(path), mode=mode, counts=result, bytes=size,
                token=_token(project, active, path, mode, identity, revision))
    if revision:
        plan["revision"] = revision
    return plan

def status(project, active):
    state = local_state(project)
    pending = state.get("pending")
    return dict(path=str(active), defaultPath=str(default_path(project)),
                external=active != default_path(project), segmented=split(active),
                imagePath=IMAGES if compact(active) else UPLOADS,
                pending={k: pending[k] for k in ("path", "mode")} if pending else None,
                attempted=state.get("attempted", ""),
                error=state.get("error", ""))


def schedule(project, active, payload):
    with _GATE:
        state = local_state(project)
        if not payload:
            if not state:
                return status(project, active)
            state.pop("pending", None)
        else:
            path, mode, identity = _plan(project, active, payload.get("path"), verify=False)
            revision = ""
            if payload.get("mode") == "recover":
                if mode != "attach":
                    raise LocationError("目标文件夹状态已变化，请重新选择")
                with _machine_lock(path):
                    _, revision = _copy_revision(project, active, path, expected=payload.get("revision", ""))
                mode = "recover"
            token = _token(project, active, path, mode, identity, revision)
            if mode == "current" or not hmac.compare_digest(token, str(payload.get("token", ""))):
                raise LocationError("目录预览已变化，请重新核对")
            state["pending"] = dict(path=str(path), mode=mode, identity=identity)
            if revision:
                state["pending"]["revision"] = revision
        state["active"] = str(active)
        if active == project:
            state["identity"] = "local"
        state.pop("error", None)
        state.pop("attempted", None)
        _replace(project / POINTER, state)
        return status(project, active)


def _snapshot(source, dest):
    with closing(_read(source)) as db, closing(sqlite3.connect(dest)) as target:
        db.backup(target, pages=512)
        if target.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
            raise LocationError("请核对目标磁盘的 SQLite 日志支持")
        target.commit()


def _copy(source: Path, dest: Path):
    """Publish the manifest last. A partial copy is never a selectable profile."""
    dest.mkdir(parents=True, exist_ok=True)
    if any(_entries(dest)):
        raise LocationError("目标目录已写入其他文件，请重新预览")
    _required(source)
    counts = _counts(source,verify=split(source))
    segmented=split(source)
    with tempfile.TemporaryDirectory(prefix=".biobank-prepare-", dir=dest) as private:
        draft = Path(private)
        (draft / IMAGES).mkdir()
        if is_live(source):
            from .live_sync import snapshot
            snapshot(source,draft)
        elif segmented:
            for store in blocks.STORES:
                folder=draft/store
                folder.mkdir()
                info=blocks.read_index(source,store)
                for i,row in enumerate(info["blocks"]):
                    file=source/store/blocks.name(i,row)
                    _check_path(source,file)
                    shutil.copy2(file,folder/file.name)
                shutil.copy2(source/store/blocks.INDEX,folder/blocks.INDEX)
                blocks.check(blocks.read_index(draft,store)==info)
                blocks.unpack(draft,store,info)
        else:
            for key in (BANK, TEACHING):
                _snapshot(database(source,key), draft / key)
            if counts != _counts(draft, verify=True):
                raise LocationError("复制前后记录数发生变化，请重新核对")
        for item, relative in _portable_items(source):
            result = draft / relative
            result.parent.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with item.open("rb") as reader, result.open("xb") as writer:
                for buffer in iter(lambda: reader.read(1024 * 1024), b""):
                    digest.update(buffer)
                    writer.write(buffer)
            if _digest(result) != digest.hexdigest():
                raise LocationError(f"复制文件校验失败 {item.name}")
            shutil.copystat(item, result)
        if not any((draft / IMAGES).iterdir()):
            (draft / IMAGES / ".keep").touch()
        if not (draft / "processing.env").exists() and (source / ".env").is_file():
            # Copy portable numeric limits only. Executable paths and credentials are machine-local.
            from dotenv import dotenv_values
            from mathbank.limit_specs import LIMIT_SPECS
            options = dotenv_values(source / ".env", interpolate=False)
            lines = [name + "=" + options[name] for name, *_ in LIMIT_SPECS.values()
                     if options.get(name) and options[name].isascii() and options[name].isdecimal()]
            if lines:
                (draft / "processing.env").write_text("\n".join(lines) + "\n", encoding="utf8")
        # Publish on the same volume, then write the identity last.
        if any(f != draft for f in _entries(dest)):
            raise LocationError("目标目录在复制期间已更新，请核对")
        for item in draft.iterdir():
            target = dest / item.name
            if target.exists():
                raise LocationError(f"目标已包含 {item.name}")
            item.rename(target)
    mark = dict(format=blocks.FORMAT if segmented else FORMAT, identity=uuid.uuid4().hex, status="ready",
                files=_stamp(dest, current=True,segmented=segmented))
    if compact(source):
        mark["dataVersion"] = catalog_version(source)
    _replace(dest / MARKER, mark)
    return mark


@contextmanager
def _machine_lock(root):
    """Protect the same physical data folder across multiple local installations."""
    key = hashlib.sha256(os.path.normcase(str(root.resolve())).encode()).hexdigest()
    local = Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()) / "BioBank" / "locks"
    local.mkdir(exist_ok=True, parents=True)
    with (local / (key + ".lock")).open("a+b") as f:
        try:
            if os.name == "nt":
                import msvcrt
                if not f.tell():
                    f.write(b"0")
                    f.flush()
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise LocationError(f"本机已有题库服务正在使用 {root}") from exc
        yield


def convert(root, mark):
    """Build and round-trip both stores before switching the data format."""
    if mark["format"]!=FORMAT:
        return mark
    for key,store in ((BANK,"questions"),(TEACHING,"teaching")):
        original=root/key
        if original.stat().st_size:
            with blocks.stable(original) as source:
                blocks.write(root,store,source,force=True)
        else:
            blocks.write(root,store,original,force=True)
    blocks.materialize(root,mark["identity"])
    updated=dict(mark,format=blocks.FORMAT,files=_stamp(root,current=True,segmented=True))
    _replace(root/MARKER,updated)
    for key in (BANK,TEACHING):
        original=root/key
        if original.is_file() and _digest(original)==_digest(database(root,key)):
            original.unlink()
            for suffix in ("-wal","-journal","-shm"):
                f=Path(str(original)+suffix)
                if f.exists() and not f.stat().st_size:
                    f.unlink()
    return updated


class DataSession:
    def __init__(self, project, *, incremental=True):
        self.live=self.live_mark=None
        self.incremental=incremental
        self._stop=threading.Event()
        self._worker=None
        self._seen={}
        self.error=""
        self.project = project.resolve()
        self.state = local_state(self.project)
        self.active = active_path(self.project)
        self.writer = uuid.uuid4().hex
        self._locks = {}
        self._opened = False
        self._ready = False
        self._previous = None

    def _claim(self, directory):
        if directory not in self._locks:
            lock = _machine_lock(directory)
            lock.__enter__()
            self._locks[directory] = lock

    def _apply(self, pending):
        if self.active != self.project:
            prior = _marker(self.active)
            if prior["status"]=="open" and prior["format"]==blocks.FORMAT:
                # Finish the last writer's commits before copying or leaving the old folder.
                identity = self.state["identity"]
                _check_clean(self.active,identity,self.state.get("owner"))
                blocks.materialize(self.active,identity,recover=True)
                blocks.flush(self.active,identity,force=True)
                files = _stamp(self.active)
                if prior != _marker(self.active):
                    raise LocationError("同步期间目录状态已变化，请核对原目录")
                _replace(self.active / MARKER, dict(format=blocks.FORMAT,identity=identity,
                    dataVersion=prior.get("dataVersion",""),status="ready",files=files,closed=int(time.time())))
        dest, mode, identity = _plan(self.project, self.active, pending["path"], verify=False)
        recovered = None
        if mode == "attach" and pending["mode"] == "recover":
            mode = "recover"
        if mode != pending["mode"] or identity != pending["identity"]:
            raise LocationError("待切换的资料目录已变化，请重新预览")
        self._claim(dest)
        if mode == "copy":
            if self.active != self.project:
                _check_clean(self.active, self.state["identity"], self.state.get("owner"))
            mark = _copy(self.active, dest)
            identity = mark["identity"]
        elif mode == "recover":
            expected = pending["revision"]
            if not isinstance(expected, str) or not expected:
                raise LocationError("请重新确认要接入的副本")
            mark, _ = _copy_revision(self.project, self.active, dest, expected=expected)
            _, files = _verify_snapshot(dest, mark)
            _copy_revision(self.project, self.active, dest, expected=expected)
            # A verified snapshot is a clean input, not a local interrupted
            # writer. Keep its marker on disk until this session takes over.
            recovered = dict(mark, status="ready", files=files)
        else:
            mark = _check_clean(dest, identity)
            _counts(dest, verify=True)
            if mark["format"] == blocks.FORMAT and mark["status"]!="live":
                recovered = mark
        if recovered is not None:
            # Recheck synchronized blocks after the SQL scan, without a
            # second hydration or another full read of the local databases.
            for store in blocks.STORES:
                blocks.unpack(dest, store, blocks.read_index(dest, store))
            if mark != _marker(dest) or _stamp(dest) != recovered.get("files"):
                raise LocationError("切换过程中目标资料已变化，请等待同步完成后重试")
        self._previous = self.state.copy()
        self._previous.pop("pending", None)
        self.active = dest
        self.state = dict(active=str(dest), identity=identity, default=dest == default_path(self.project))
        return recovered

    def _first_start(self):
        dest = default_path(self.project)
        legacy = self.active == self.project
        validated = None
        if legacy and dest.exists() and any(dest.iterdir()):
            # Keep an earlier independent library intact when upgrading another copy.
            dest = dest.with_name(dest.name + "-" + uuid.uuid4().hex[:8])
        if _link(dest):
            raise LocationError(f"请为题库选择独立的常规数据文件夹 {dest}")
        self._claim(dest)
        if legacy:
            mark = _copy(self.project, dest)
            self._previous = dict(active=str(self.project), identity="local")
        elif (dest / MARKER).is_file():
            _validate_attachment(dest)
            mark = _load_selected(dest)
            validated = mark
        else:
            dest.mkdir(parents=True, exist_ok=True)
            if any(_entries(dest)):
                raise LocationError(f"请为新题库准备空文件夹，当前路径已有其他文件 {dest}")
            (dest / IMAGES).mkdir()
            (dest / IMAGES / ".keep").touch()
            for db in (BANK, TEACHING):
                (dest / db).touch(exist_ok=False)
            mark = dict(format=FORMAT, identity=uuid.uuid4().hex, status="ready", files=_stamp(dest, current=True))
            _replace(dest / MARKER, mark)
        self.active = dest
        self.state = dict(active=str(dest), identity=mark["identity"], default=dest == default_path(self.project))
        return validated

    def start(self):
        """Acquire local locks first; apply the plan only after the previous server exited."""
        try:
            self._claim(self.project)
            self._claim(self.active)
            pending = self.state.get("pending")
            recovered = None
            if pending:
                try:
                    recovered = self._apply(pending)
                except (OSError, sqlite3.Error, ValueError, KeyError, RuntimeError) as exc:
                    self.state.pop("pending", None)
                    self.state["attempted"] = pending.get("path","")
                    self.state["error"] = f"已保留原目录。切换时遇到 {exc}"
                    _replace(self.project / POINTER, self.state)
            if not self.state or (self.active == self.project and not pending):
                recovered = self._first_start()
            if self.active != self.project:
                owner = self.state.setdefault("owner", uuid.uuid4().hex)
                mark = recovered or _load_selected(self.active, self.state["identity"], owner)
                if self.incremental and mark["format"]==FORMAT:
                    mark=convert(self.active,mark)
                if mark.get("status")=="live":
                    self.live_mark=mark
                    _replace(self.project / POINTER,self.state)
                    self._opened=True
                    return self
                if mark["format"]==blocks.FORMAT:
                    recovering=mark["status"]=="open"
                    if recovering:
                        blocks.materialize(self.active,mark["identity"],recover=True)
                        blocks.flush(self.active,mark["identity"],force=True)
                        mark["files"] = _stamp(self.active)
                    mark["published"] = True
                    self._settings_seen = self._settings_signature()
                    self._seen={k:blocks.fingerprint(self.active,mark["identity"],k) for k in blocks.STORES}
                mark.update(status="open", owner=owner, writer=self.writer, opened=int(time.time()))
                _replace(self.project / POINTER, self.state)
                _replace(self.active / MARKER, mark)
                self._opened = True
            elif pending:
                _replace(self.project / POINTER, self.state)
            return self
        except Exception:
            self.close()
            raise

    def enable_live(self):
        from . import live_sync, preferences
        with blocks.lock, preferences.LOCK:
            if self.live:
                return
            if not self._opened or not self.writable() or not split(self.active):
                raise LocationError("请先选择独立的分块数据目录")
            self.flush(force=True)
            prior = _marker(self.active)
            mark = dict(format=blocks.FORMAT,identity=prior["identity"],
                        status="live",replica=uuid.uuid4().hex,
                        dataVersion=prior.get("dataVersion",""),files=_stamp(self.active))
            sync = live_sync.LiveSync(self.active,mark)
            if not self.writable() or _marker(self.active)!=prior:
                raise LocationError("数据目录已更新，请重新核对")
            _replace(self.active/MARKER,mark)
            self.live_mark=mark
            self.live=sync
            live_sync.activate(sync)
            self.flush()

    def _settings_signature(self):
        def stat_of(file):
            try:
                info = file.stat()
                return info.st_mtime_ns, info.st_size, info.st_ino
            except FileNotFoundError:
                return None
        return tuple(stat_of(self.active / name) for name in (*PORTABLE_FILES, IMAGES, *DOCUMENTS))

    def flush(self, *, force=False):
        if self._opened and split(self.active):
            with blocks.lock:
                if not self.writable():
                    raise LocationError("题库正在另一台电脑使用，请先核对同步状态")
                if self.live_mark:
                    if self.live:
                        self.live.tick()
                        self.error=""
                    return {}
                changes=blocks.flush(self.active,self.state["identity"],self._seen,force=force)
                # Publish the matching inventory after the blocks. A new PC
                # can check completeness even when the tab closed first.
                settings = self._settings_signature()
                if not self._stop.is_set() and (changes or settings != self._settings_seen or self.error):
                    prior = _marker(self.active)
                    files = _stamp(self.active)
                    if not self.writable() or _marker(self.active) != prior:
                        raise LocationError("同步目录已更新，请核对当前写入设备。")
                    if files != prior.get("files"):
                        _replace(self.active / MARKER, dict(prior, files=files, published=True))
                    self._settings_seen = settings
                self.error=""
                return changes
        return {}

    def _sync(self):
        while not self._stop.wait(1 if self.live else 4):
            try:
                if not self.live and blocks.defer_snapshot():
                    continue
                self.flush()
            except Exception as exc:
                self.error="写入题库数据时遇到问题，系统将自动重试。"+str(exc)
                print(self.error,flush=True)

    def ready(self):
        if self.live_mark:
            from . import live_sync
            self.live=live_sync.LiveSync(self.active,self.live_mark)
            live_sync.activate(self.live)
            try:
                self.flush()
            except Exception as exc:
                self.error="正在重试同步。"+str(exc)
        self._ready = True
        if self._opened and split(self.active):
            self._worker=threading.Thread(target=self._sync,name="BioBank-data",daemon=True)
            self._worker.start()
        for directory in list(self._locks):
            if directory not in {self.project, self.active}:
                self._locks.pop(directory).__exit__(None, None, None)

    def writable(self):
        if not self._opened:
            return True
        try:
            mark = _marker(self.active)
            if self.live_mark:
                return (mark.get("status")=="live" and mark.get("identity")==self.state.get("identity")
                        and mark.get("replica")==self.live_mark["replica"])
            return (mark.get("writer") == self.writer and mark.get("status") == "open" and
                    mark.get("identity") == self.state.get("identity"))
        except (OSError, ValueError):
            return False

    def close(self):
        self._stop.set()
        if self._worker:
            self._worker.join()
        try:
            if self._opened and self.writable():
                self.flush(force=True)
                if self.live_mark:
                    return
                prior = _marker(self.active)
                if not self.writable():
                    raise LocationError("同步期间目录状态已变化，请核对写入状态")
                _replace(self.active / MARKER, dict(format=prior["format"], identity=self.state["identity"],
                    dataVersion=prior.get("dataVersion",""), status="ready", files=_stamp(self.active), closed=int(time.time())))
        finally:
            self._opened = False
            try:
                if not self._ready and self._previous is not None:
                    self._previous["error"] = "新目录启动检查中断，已恢复原目录"
                    _replace(self.project / POINTER, self._previous)
            finally:
                self._previous = None
                for lock in reversed(list(self._locks.values())):
                    lock.__exit__(None, None, None)
                self._locks.clear()


_BROWSING = threading.Lock()


def _windows_folder_dialog():
    """Native Windows Common Item Dialog. Runs on its own STA with per-monitor DPI."""
    import ctypes as c
    from ctypes import wintypes as w

    ptr = c.c_void_p
    ole = c.WinDLL("ole32")
    user = c.WinDLL("user32")
    ole.CoInitializeEx.argtypes = [ptr, w.DWORD]
    ole.CoUninitialize.restype = None
    ole.CoCreateInstance.argtypes = [ptr, ptr, w.DWORD, ptr, c.POINTER(ptr)]
    ole.CoTaskMemFree.argtypes = [ptr]
    ole.CoTaskMemFree.restype = None

    def guid(value):
        return (c.c_byte * 16).from_buffer_copy(uuid.UUID(value).bytes_le)

    def checked(result):
        if result < 0:
            raise c.WinError(result)
        return result

    def invoke(obj, slot, *types):
        # IUnknown slots 0..2, IModalWindow::Show at 3, then IFileDialog.
        entry = c.cast(obj, c.POINTER(c.POINTER(ptr))).contents[slot]
        return c.WINFUNCTYPE(c.c_long, ptr, *types)(entry)

    set_dpi = getattr(user, "SetThreadDpiAwarenessContext", None)
    previous = None
    if set_dpi:
        set_dpi.argtypes = [ptr]
        set_dpi.restype = ptr
        previous = set_dpi(-4) or set_dpi(-3)  # PER_MONITOR_AWARE_V2 / V1
    dialog, item, path = ptr(), ptr(), ptr()
    try:
        checked(ole.CoInitializeEx(None, 0x2 | 0x4))  # STA, disable OLE1 DDE
        try:
            clsid = guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7")  # FileOpenDialog
            iid = guid("d57c7288-d4ad-4768-be02-9d969532d960")    # IFileOpenDialog
            checked(ole.CoCreateInstance(clsid, None, 1, iid, c.byref(dialog)))
            flags = w.DWORD()
            checked(invoke(dialog, 10, c.POINTER(w.DWORD))(dialog, c.byref(flags)))
            # FOS_PICKFOLDERS, FORCEFILESYSTEM, PATHMUSTEXIST, NOCHANGEDIR, DONTADDTORECENT.
            options = flags.value | 0x20 | 0x40 | 0x800 | 0x8 | 0x02000000
            checked(invoke(dialog, 9, w.DWORD)(dialog, options))
            checked(invoke(dialog, 17, w.LPCWSTR)(dialog, "选择 BioBank 数据文件夹"))
            checked(invoke(dialog, 18, w.LPCWSTR)(dialog, "选择文件夹"))
            result = invoke(dialog, 3, w.HWND)(dialog, None)
            if (result & 0xffffffff) == 0x800704c7:  # HRESULT_FROM_WIN32(ERROR_CANCELLED)
                return ""
            checked(result)
            checked(invoke(dialog, 20, c.POINTER(ptr))(dialog, c.byref(item)))
            # IShellItem::GetDisplayName(SIGDN_FILESYSPATH), allocated by the shell.
            checked(invoke(item, 5, w.DWORD, c.POINTER(ptr))(item, 0x80058000, c.byref(path)))
            if not path.value:
                raise LocationError("请选择本机或已挂载的同步文件夹。")
            return c.wstring_at(path)
        finally:
            if path.value:
                ole.CoTaskMemFree(path)
            for interface in (item, dialog):
                if interface.value:
                    invoke(interface, 2)(interface)
            ole.CoUninitialize()
    finally:
        if previous:
            set_dpi(previous)


def choose_directory():
    """Use a fresh STA so the web server's worker apartment remains independent."""
    from concurrent.futures import ThreadPoolExecutor
    if os.name != "nt":
        raise LocationError("请在输入框中填写文件夹的完整路径")
    if not _BROWSING.acquire(blocking=False):
        raise LocationError("请在已打开的窗口选择数据目录")
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="BioBankPicker") as pool:
            return pool.submit(_windows_folder_dialog).result()
    finally:
        _BROWSING.release()


def register(app, session):
    from fastapi import HTTPException
    from fastapi.responses import JSONResponse
    from mathbank.paths import DATA_ROOT, PROJECT_ROOT

    # One native selection owns the whole transition, even if its tab closes.
    changing = threading.Lock()
    selecting = ""

    def call(operation, *args):
        try:
            return JSONResponse(operation(PROJECT_ROOT, DATA_ROOT, *args), headers={"Cache-Control": "no-store"})
        except (ValueError, OSError, sqlite3.Error, RuntimeError) as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.get("/api/storage")
    def get_location():
        def current(project, active):
            result=status(project,active)
            result["instance"]=os.environ.get("MATHBANK_LAUNCH_ID","")
            if session and session.error:
                result["error"]=session.error
            if selecting:
                result["selecting"]=selecting
            return result
        return call(current)

    @app.get("/api/storage/live")
    def live_status():
        sync=getattr(session,"live",None)
        return JSONResponse(dict(enabled=bool(sync),instance=os.environ.get("MATHBANK_LAUNCH_ID",""),
                    error=getattr(session,"error",""),last=sync.last if sync else 0,
                    revision=sync.remote if sync else 0,pending=sync.pending if sync else 0,
                    count=sync.count if sync else 0,conflicts=sync.conflicts if sync else []),
                    headers={"Cache-Control":"no-store"})

    @app.get("/api/storage/live/preferences")
    def live_preferences():
        from . import preferences
        sync=getattr(session,"live",None)
        values=preferences.read(sync.settings) if sync else {}
        return JSONResponse(values,headers={"Cache-Control":"no-store"})

    @app.post("/api/storage/live/{action}")
    def live_action(action:str,payload:dict):
        launch=os.environ.get("MATHBANK_LAUNCH_ID","")
        if not launch or launch!=payload.get("instance") or not session or not session.writable():
            raise HTTPException(409,"请刷新页面后操作")
        with changing:
            try:
                if action=="enable":
                    session.enable_live()
                elif session.live and action=="sync":
                    session.flush()
                elif session.live and action=="resolve":
                    session.live.resolve(payload.get("id"),payload.get("choice"))
                else:
                    raise LocationError("请先开启实时同步")
                return live_status()
            except (ValueError,OSError,sqlite3.Error,RuntimeError) as exc:
                raise HTTPException(409,str(exc)) from exc

    @app.post("/api/storage/browse")
    def browse_location():
        try:
            return {"path": choose_directory()}
        except (ValueError, OSError, AttributeError) as exc:
            raise HTTPException(409, "请直接填写本机完整路径。 " + str(exc)) from exc

    @app.post("/api/storage/open")
    def open_active_directory():
        # The client can open only this session's actual library, never an input path.
        if not session or not session.writable() or os.name != "nt":
            raise HTTPException(409, "请复制上方路径，在文件资源管理器中打开")
        try:
            os.startfile(str(DATA_ROOT), "open")
        except OSError as exc:
            raise HTTPException(409, "请将当前数据路径粘贴到文件资源管理器的地址栏") from exc
        return {"opened": True}

    @app.post("/api/storage/preview")
    def preview_location(payload: dict):
        return call(preview, payload.get("path"))

    @app.post("/api/storage/switch")
    def switch_location(payload: dict):
        if not payload.get("token"):
            raise HTTPException(422, "请先预览待切换目录")
        return call(schedule, payload)

    @app.post("/api/storage/select")
    def select_location(payload: dict):
        """The folder picker is a save action. Validate and persist in the same request."""
        def select(project,active):
            with _GATE:
                plan=preview(project,active,payload.get("path"))
                if plan["mode"]=="current":
                    return dict(status(project,active), plan=plan)
                updated=schedule(project,active,plan)
                return dict(updated,plan=plan)
        return call(select)

    @app.post("/api/storage/change")
    def change_location(payload: dict):
        """Keep native selection, validation, persistence and restart on the server."""
        nonlocal selecting
        launch = os.environ.get("MATHBANK_LAUNCH_ID", "")
        if not launch or launch != payload.get("instance") or not session or not session.writable():
            raise HTTPException(409, "请刷新页面后在当前运行的 BioBank 中更改目录。")
        if not changing.acquire(blocking=False):
            raise HTTPException(409, "已有目录切换正在进行，请等待完成。")
        try:
            path = payload.get("path")
            if payload.get("browse") is True:
                try:
                    path = choose_directory()
                except (ValueError, OSError, AttributeError) as exc:
                    raise HTTPException(409, "请直接填写本机完整路径。 " + str(exc)) from exc
                if not path:
                    return {"cancelled": True}
            if not isinstance(path, str) or not path.strip() or len(path)>8192:
                raise HTTPException(422, "请填写完整的文件夹路径。")
            selecting = path.strip()
            with _GATE:
                state = local_state(PROJECT_ROOT)
                if state.get("pending"):
                    raise HTTPException(409, "已保存其他目标，请刷新页面查看切换进度。")
                try:
                    plan = preview(PROJECT_ROOT, DATA_ROOT, selecting,
                                   recover=payload.get("recover") is True, revision=payload.get("revision",""))
                    if plan["mode"] == "current":
                        state.pop("attempted",None)
                        state.pop("error",None)
                        _replace(PROJECT_ROOT/POINTER,state)
                        return dict(status(PROJECT_ROOT, DATA_ROOT), plan=plan)
                    if not session.writable():
                        raise LocationError("当前资料的写入状态已变化，请核对同步状态。")
                    result = schedule(PROJECT_ROOT, DATA_ROOT, plan)
                except RecoverableCopy as copy:
                    return {"confirmation":"recover", "path":copy.path, "revision":copy.revision,
                            "opened":copy.opened,"counts":copy.details["counts"],"bytes":copy.details["bytes"]}
                except (ValueError, OSError, sqlite3.Error, RuntimeError) as exc:
                    # Keep the selected path and a concrete reason across a restart.
                    state.update(attempted=selecting, error=str(exc))
                    _replace(PROJECT_ROOT/POINTER,state)
                    return JSONResponse({"detail":str(exc), "path":selecting},status_code=409)
            try:
                restart_location({"path":plan["path"]})
            except (HTTPException,OSError,ValueError) as exc:
                result["error"]="目录已保存，请双击启动脚本完成切换。" + str(exc)
                return result
            return dict(result,restarting=True)
        finally:
            selecting=""
            changing.release()

    @app.post("/api/storage/restart")
    def restart_location(payload: dict):
        import subprocess
        import sys
        pending=local_state(PROJECT_ROOT).get("pending")
        if not session or not session.writable() or not pending or payload.get("path")!=pending["path"]:
            raise HTTPException(409,"请重新打开设置，核对已保存的目标目录。")
        state=PROJECT_ROOT/".system_generated"
        launch=os.environ.get("MATHBANK_LAUNCH_ID","")
        if not launch or _json(state/"server-state.json").get("launch_id")!=launch:
            raise HTTPException(409,"请通过启动脚本重新打开 BioBank。")
        env=dict(os.environ,MATHBANK_NO_BROWSER="1")
        flags={"creationflags":subprocess.CREATE_NO_WINDOW|subprocess.CREATE_NEW_PROCESS_GROUP} if os.name=="nt" else {"start_new_session":True}
        with (state/"location-switch.log").open("ab") as log:
            subprocess.Popen([sys.executable,"-B","-u","-m","scripts.local_launcher","--resume-location",launch],
                             cwd=PROJECT_ROOT,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,**flags)
        return {"restarting": True}

    @app.post("/api/storage/cancel")
    def cancel():
        return call(schedule, None)

    @app.middleware("http")
    async def guard(request, call_next):
        if request.url.path.startswith("/api/storage"):
            origin = request.headers.get("origin")
            if (request.url.hostname not in ("127.0.0.1", "localhost", "::1", "testserver")
                    or (origin and origin != str(request.base_url).rstrip("/"))
                    or request.headers.get("sec-fetch-site") == "cross-site"):
                return JSONResponse({"detail": "请在当前题库页面管理存储路径"}, 403)
        if (session and request.method in {"POST", "PUT", "PATCH", "DELETE"}
                and request.url.path not in {"/api/heartbeat", "/api/shutdown"}
                and not session.writable()):
            return JSONResponse({"detail": "资料目录已被其他会话更新，请关闭服务并核对同步状态"}, 409)
        return await call_next(request)

