"""Recoverable upload retirement shared by writers, cleanup and image reads.

Retained files have no automatic expiry.  The registry is configured on every
startup; relative paths and integrity metadata persist below the private store.
"""

from __future__ import annotations

import errno
import functools
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import threading
import time

import anyio
from starlette.datastructures import Headers
from starlette.responses import FileResponse, Response
from starlette.staticfiles import NotModifiedResponse, StaticFiles


ASSET_LIFECYCLE_LOCK = threading.RLock()
_STORES: dict[Path, tuple[Path, Path | None]] = {}
_SAFE_COMPONENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


class AssetLifecycleError(ValueError):
    """A retention operation could not be completed without risking data."""


def serialize_asset_lifecycle(function):
    """Keep synchronous question writes and file lifecycle operations atomic."""

    @functools.wraps(function)
    def serialized(*args, **kwargs):
        with ASSET_LIFECYCLE_LOCK:
            return function(*args, **kwargs)

    return serialized


def _check_entry(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    # Reject Windows junctions as well as symbolic links. Cloud placeholder
    # files use a different reparse tag and are regular data files here.
    if stat.S_ISLNK(info.st_mode) or (
        os.name == "nt" and info.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
    ):
        raise AssetLifecycleError("请使用常规图片目录和文件，路径中存在符号链接或目录联接。")


def _reject_links_below(anchor: Path | None, path: Path) -> None:
    base = anchor or Path(path.anchor)
    candidate = base
    _check_entry(candidate)
    for part in path.relative_to(base).parts:
        candidate = candidate / part
        _check_entry(candidate)


def register_asset_store(uploads_dir, recovery_dir) -> None:
    """Register trusted, disjoint roots without touching any upload file."""

    uploads = Path(uploads_dir).absolute()
    recovery = Path(recovery_dir).absolute()
    try:
        anchor = Path(os.path.commonpath([uploads, recovery]))
    except ValueError:
        # Separate volumes (including UNC shares) each have their own anchor.
        anchor = None
    _reject_links_below(anchor, uploads)
    _reject_links_below(anchor, recovery)
    uploads = uploads.resolve()
    recovery = recovery.resolve()
    if uploads == recovery or uploads in recovery.parents or recovery in uploads.parents:
        raise AssetLifecycleError("图片保留目录必须独立于公开上传目录。")
    with ASSET_LIFECYCLE_LOCK:
        _STORES[uploads] = (recovery, anchor.resolve() if anchor else None)


def _contained(root: Path, relative: Path) -> Path:
    if relative.is_absolute() or not relative.parts or any(
        not _SAFE_COMPONENT.fullmatch(part) or part in {".", ".."}
        for part in relative.parts
    ):
        raise AssetLifecycleError("图片保留路径无效。")
    candidate = root / relative
    _reject_links_below(root, candidate)
    return candidate


def _store_paths(root: Path, relative: Path):
    registration = _STORES.get(root)
    if registration is None:
        return None
    store, anchor = registration
    _reject_links_below(anchor, root)
    _reject_links_below(anchor, store)
    retained = _contained(store, Path("files") / relative)
    metadata = _contained(store, Path("metadata") / Path(str(relative) + ".json"))
    return retained, metadata


def _digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def _sync_directory(path: Path) -> None:
    if os.name != "posix" or not hasattr(os, "O_DIRECTORY"):
        return
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _write_metadata(path: Path, values: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".retaining-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(values, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        _sync_directory(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _try_link(source: Path, destination: Path) -> bool:
    try:
        os.link(source, destination, follow_symlinks=False)
        return True
    except NotImplementedError:
        return False
    except OSError as exc:
        if exc.errno in {
            errno.EXDEV, errno.EPERM, errno.EACCES, errno.EMLINK,
            errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP,
        } or getattr(exc, "winerror", None) in {1, 17, 50, 1314}:
            return False
        raise


def _publish_copy(source: Path, destination: Path, checksum: str) -> None:
    """Stage and verify bytes on the destination volume before publishing."""

    descriptor, name = tempfile.mkstemp(prefix=".biobank-image-", dir=destination.parent)
    staged = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as target, source.open("rb") as original:
            before = os.fstat(original.fileno())
            shutil.copyfileobj(original, target, 1024 * 1024)
            target.flush()
            os.fsync(target.fileno())
        if staged.stat().st_size != before.st_size or _digest(staged) != checksum:
            raise AssetLifecycleError("图片副本校验出现差异，已保留原图。")
        current = source.lstat()
        if not os.path.samestat(before, current) or before.st_mtime_ns != current.st_mtime_ns:
            raise AssetLifecycleError("复制期间原图已更新，请重试。")
        if os.name == "nt":
            # Windows rename is atomic on one volume and rejects existing names.
            staged.rename(destination)
        elif not _try_link(staged, destination):
            # Reserve the name exclusively on POSIX filesystems lacking links.
            with destination.open("xb") as reservation:
                try:
                    staged.replace(destination)
                except OSError:
                    if os.path.samestat(os.fstat(reservation.fileno()), destination.lstat()):
                        destination.unlink()
                    raise
    finally:
        staged.unlink(missing_ok=True)


def _exclusive_move(source: Path, destination: Path, *, checksum: str | None = None) -> None:
    """Keep the original until a complete copy owns the destination name."""

    destination.parent.mkdir(parents=True, exist_ok=True)
    if not _try_link(source, destination):
        _publish_copy(source, destination, checksum or _digest(source))
    _sync_directory(destination.parent)
    source.unlink()


def quarantine_asset(reference, *, uploads_dir, url_prefix, reason) -> bool:
    """Retire an image while keeping its original URL recoverable indefinitely."""

    from mathbank.asset_security import resolve_upload_asset

    with ASSET_LIFECYCLE_LOCK:
        root = Path(uploads_dir).resolve()
        candidate = resolve_upload_asset(
            reference, uploads_dir=root, url_prefix=url_prefix, require_file=False
        )
        from mathbank.tiered_storage import hydrate, forget, get_storage
        storage = get_storage()
        if storage and storage.retain_external(candidate):
            return True
        hydrate(candidate)
        relative = candidate.relative_to(root)
        paths = _store_paths(root, relative)
        if paths is None:
            raise AssetLifecycleError("图片保留目录尚未配置，已保留原图。")
        retained, metadata = paths
        if not candidate.is_file():
            return False
        checksum = _digest(candidate)
        size = candidate.stat().st_size
        existing = retained.exists()
        if existing:
            if not retained.is_file() or retained.stat().st_size != size or _digest(retained) != checksum:
                raise AssetLifecycleError("图片保留路径已存在不同内容，已保留原图。")
        values = {
            "schema_version": 1,
            "relative_path": relative.as_posix(),
            "original_url": "/" + str(url_prefix).strip("/") + "/" + relative.as_posix(),
            "reason": str(reason)[:256],
            "retained_at": time.time(),
            "size": size,
            "sha256": checksum,
        }
        try:
            # Metadata is durable before the original name can disappear.
            _write_metadata(metadata, values)
            if existing:
                if _digest(retained) != checksum or _digest(candidate) != checksum:
                    raise AssetLifecycleError("保留期间图片已更新，请重试。")
                candidate.unlink()
            else:
                _exclusive_move(candidate, retained, checksum=checksum)
        except OSError as exc:
            raise AssetLifecycleError("图片保留未完成，已有图片副本未删除。") from exc
        forget(candidate)
        return True


def restore_asset(candidate_path, *, uploads_dir) -> bool:
    """Restore only a registered, intact image to its original contained path."""

    from mathbank.asset_security import SAFE_IMAGE_EXTENSIONS

    with ASSET_LIFECYCLE_LOCK:
        root = Path(uploads_dir).resolve()
        candidate = Path(candidate_path)
        try:
            relative = candidate.relative_to(root)
        except ValueError as exc:
            raise AssetLifecycleError("待恢复图片越出了上传目录。") from exc
        candidate = _contained(root, relative)
        if candidate.suffix.lower() not in SAFE_IMAGE_EXTENSIONS:
            raise AssetLifecycleError("待恢复文件不是安全图片类型。")
        if candidate.exists():
            if not candidate.is_file():
                raise AssetLifecycleError("待恢复图片路径不是普通文件。")
            return False
        paths = _store_paths(root, relative)
        if paths is None:
            return False
        retained, metadata = paths
        if not retained.exists():
            return False
        if not retained.is_file() or not metadata.is_file() or metadata.stat().st_size > 16384:
            raise AssetLifecycleError("保留图片或校验记录无效。")
        try:
            values = json.loads(metadata.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise AssetLifecycleError("保留图片校验记录无法读取。") from exc
        if not isinstance(values, dict) or (
            values.get("schema_version") != 1
            or values.get("relative_path") != relative.as_posix()
            or values.get("size") != retained.stat().st_size
            or values.get("sha256") != _digest(retained)
        ):
            raise AssetLifecycleError("保留图片完整性校验失败，未覆盖任何文件。")
        try:
            _exclusive_move(retained, candidate, checksum=values["sha256"])
        except OSError as exc:
            raise AssetLifecycleError("图片恢复未完成，已有图片副本未删除。") from exc
        try:
            os.utime(candidate, None)
        except OSError:
            pass  # Restored bytes are already safe; mtime is only a grace period.
        return True


_PROGRAM_ASSET = re.compile(r"(?:js|css|lib)/[\w./-]+\.(?:js|css|ttf)")


@functools.lru_cache(maxsize=128)
def _program_digest(filename, mtime_ns, ctime_ns, size):
    return hashlib.sha256(Path(filename).read_bytes()).hexdigest()[:24]


def _asset_key(filename, info):
    return _program_digest(os.path.normcase(str(filename)), info.st_mtime_ns,
                           info.st_ctime_ns, info.st_size)


def version_assets(html, static_dir):
    """Version only program resources. Keep preferences, API and uploads separate."""
    def rewrite(match):
        path = static_dir / match[1]
        try:
            token = _asset_key(path, path.stat())
        except OSError:
            return match[0]
        return f'"/static/{match[1]}?v={token}"'

    return re.sub(r'"/static/(' + _PROGRAM_ASSET.pattern + r')(?:\?v=[\w.]+)?"', rewrite, html)


class RetainedUploadStaticFiles(StaticFiles):
    """Serve upload bytes under the lifecycle lock, restoring retired URLs."""

    def __init__(self, *args, uploads_dir, url_prefix, **kwargs):
        super().__init__(*args, **kwargs)
        self.uploads_dir = Path(uploads_dir).resolve()
        self.url_prefix = str(url_prefix).strip("/")
        self.upload_static_prefix = self.url_prefix.partition("/")[2] + "/"

    def _upload_response(self, path, scope):
        from mathbank.asset_security import AssetSecurityError, resolve_upload_asset
        from starlette.exceptions import HTTPException

        if scope["method"] not in {"GET", "HEAD"}:
            raise HTTPException(status_code=405)
        reference = "/" + self.url_prefix + "/" + path[len(self.upload_static_prefix):]
        # External cache I/O must not hold the shared lifecycle lock used by
        # ordinary question edits and unrelated image requests.
        try:
            logical = resolve_upload_asset(reference, uploads_dir=self.uploads_dir,
                                           url_prefix=self.url_prefix, require_file=False)
            from mathbank.tiered_storage import hydrate
            hydrate(logical)
        except (AssetSecurityError, AssetLifecycleError, OSError, ValueError):
            raise HTTPException(status_code=404)
        with ASSET_LIFECYCLE_LOCK:
            try:
                candidate = resolve_upload_asset(
                    reference, uploads_dir=self.uploads_dir, url_prefix=self.url_prefix
                )
                with candidate.open("rb") as stream:
                    stat_result = os.fstat(stream.fileno())
                    content = stream.read() if scope["method"] == "GET" else b""
            except (AssetSecurityError, AssetLifecycleError, OSError):
                raise HTTPException(status_code=404)
            file_response = FileResponse(candidate, stat_result=stat_result)
            if self.is_not_modified(file_response.headers, Headers(scope=scope)):
                return NotModifiedResponse(file_response.headers)
            return Response(content, media_type=file_response.media_type, headers=dict(file_response.headers))

    async def get_response(self, path, scope):
        # StaticFiles.get_path returns OS-native separators, not URL separators.
        # Normalize only the native separator; a literal backslash on POSIX must
        # not become an alternative upload URL. Asset validation stays in place.
        upload_path = path.replace(os.sep, "/")
        if upload_path.startswith(self.upload_static_prefix):
            return await anyio.to_thread.run_sync(self._upload_response, upload_path, scope)
        response = await super().get_response(path, scope)
        version = scope.get("query_string", b"")
        if (response.status_code == 200 and _PROGRAM_ASSET.fullmatch(upload_path)
                and re.fullmatch(rb"v=[0-9a-f]{24}", version)
                and isinstance(response, FileResponse) and response.stat_result):
            digest = await anyio.to_thread.run_sync(_asset_key, response.path, response.stat_result)
            if version == b"v=" + digest.encode("ascii"):
                response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return response
