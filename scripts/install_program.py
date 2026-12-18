"""Offline Windows updater. The caller authenticates the archive before install.

Run before starting the service, under the launcher's serialization lock. Each
write has a verified preimage and a durable journal. A fresh launcher can call
recover(root) even if the downloaded archive has already been removed.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import tempfile
import time
import uuid
import zipfile

from mathbank import BRIDGE_MANIFEST, BRIDGE_RELEASE
from mathbank.data_location import backup_home
from scripts import release_overlay as overlay

PLATFORM = "windows-x64"
PREFIX = "BioBank/"
LEGACY_PREFIX = "BioBank-融合版/"
MANIFEST = overlay.MANIFEST_NAME
STATE_MANIFEST = f"{overlay.STATE_DIRECTORY}/{overlay.INSTALLED_MANIFEST_NAME}"
STATE_DIGEST = f"{overlay.STATE_DIRECTORY}/{overlay.INSTALLED_DIGEST_NAME}"
CONTROL = (MANIFEST, STATE_MANIFEST, STATE_DIGEST)
DIRECTORIES = {"mathbank", "scripts", "static", "templates", "docs", "python"}
TOP_FILES = {"main.py", ".env.example", "requirements.txt", "README.md", "README_EN.md",
             "LICENSE", "bio_taxonomy.json", "启动题库系统.bat", "覆盖升级说明.txt"}
PLACEHOLDER = "static/uploads/.gitkeep"
MAX_TOTAL = 1024 ** 3
MAX_ITEM = 256 * 1024 ** 2
MAX_JOURNAL = 64 * 1024 ** 2


class InstallError(RuntimeError):
    pass


def _require(ok, message):
    if not ok:
        raise InstallError(message)


def _safe_name(name):
    _require(isinstance(name, str) and name and len(name) <= 500, "请核对更新包文件名")
    for part in name.split("/"):
        _require(part and part[-1] not in ". " and not PureWindowsPath(part).is_reserved()
                 and not re.search(r'[\x00-\x1f<>:"\\|?*~]', part),
                 f"更新包路径包含特殊文件名 {name!r}")


def _program_path(name, protected=()):
    _safe_name(name)
    path = PurePosixPath(name)
    _require(name in TOP_FILES or (len(path.parts) > 1 and path.parts[0] in DIRECTORIES),
             f"请核对程序目录范围 {name}")
    _require(not overlay._is_protected(path, protected), f"更新清单涉及受保护文件 {name}")


def _normal(path, *, directory=False):
    """Reject links, junctions, short-name aliases and special files."""
    _require(path.resolve() == path.absolute(), f"请使用常规程序路径 {path}")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    regular = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    _require(regular and not (getattr(info, "st_file_attributes", 0) & 0x400),
             f"检测到链接或特殊路径 {path}")
    return True


def _target(root, name):
    path = root / name
    _normal(path.parent, directory=True)
    _normal(path)
    return path


def _sha(path):
    return overlay._sha256_file(path) if _normal(path) else None


def _write(source, target, expected):
    """Atomically publish a verified file on the target drive."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".biobank-install-", dir=target.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as out, source.open("rb") as inp:
            for block in iter(lambda: inp.read(1024 ** 2), b""):
                out.write(block)
            out.flush()
            os.fsync(out.fileno())
        _require(_sha(tmp) == expected, f"写入校验出现差异 {target.name}")
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


def _index(package):
    members, directories, seen = {}, set(), set()
    total = 0
    _require(len(package.filelist) <= 120000, "请核对更新包文件数量")
    prefix = LEGACY_PREFIX if package.filelist and package.filelist[0].filename.startswith(LEGACY_PREFIX) else PREFIX
    for info in package.infolist():
        name = info.filename
        _require(name.startswith(prefix) and info.orig_filename == name, "请选择 BioBank 程序压缩包")
        key = name.removesuffix("/")
        _safe_name(key)
        _require(key.casefold() not in seen, f"更新包出现重复路径 {name}")
        seen.add(key.casefold())
        kind = stat.S_IFMT(info.external_attr >> 16)
        _require(kind in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)
                 and not (info.external_attr & 0x400) and not (info.flag_bits & 1)
                 and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED),
                 f"更新包包含特殊条目 {name}")
        if info.is_dir():
            _require(info.file_size == 0, f"目录条目包含额外数据 {name}")
            directories.add(key)
        else:
            total += info.file_size
            _require(info.file_size <= MAX_ITEM and total <= MAX_TOTAL, "请核对程序包解压大小")
            members[name[len(prefix):]] = info
    _require(MANIFEST in members and members[MANIFEST].file_size <= overlay.MAX_MANIFEST_BYTES,
             "请核对更新包内的发行清单")
    allowed = {str(p) for info in members.values() for p in PurePosixPath(info.filename).parents}
    _require(directories <= allowed, "更新包中存在清单范围以外的目录")
    return members


def _runtime(entries):
    return {k: v for k, v in entries.items() if k.startswith("python/")}


def _stage(root, archive, stage, version):
    _require(_normal(root / MANIFEST) and _normal(archive), "请核对本机发行清单和下载文件")
    _, old, local_protected = overlay._load_manifest(root / MANIFEST, PLATFORM, "本机发行清单")
    with zipfile.ZipFile(archive) as package:
        index = _index(package)
        content = package.read(index.pop(MANIFEST))
        (stage / MANIFEST).write_bytes(content)
        _, new, protected = overlay._load_manifest(stage / MANIFEST, PLATFORM, "新发行清单")
        declared = json.loads(content)["app_version"]
        bridge = (version == BRIDGE_RELEASE and declared == BRIDGE_MANIFEST
                  and package.filelist[0].filename.startswith(LEGACY_PREFIX))
        _require(declared == version or bridge, "更新包内版本与下载版本有差异")
        _require(index.keys() == new.keys(), "更新包中的文件和发行清单有差异")
        _require(_runtime(old) == _runtime(new), "此版本需要新的 Python 运行环境，请手动更新完整程序")
        protected |= local_protected
        for name, (size, digest) in new.items():
            info = index[name]
            if name == PLACEHOLDER:
                _require(size == 0, "请核对上传目录占位文件")
            else:
                _program_path(name, protected)
            _require(info.file_size == size, f"更新包文件大小校验出现差异 {name}")
            data_hash = hashlib.sha256()
            skip = name.startswith("python/") or name == PLACEHOLDER
            dest = stage / name
            if not skip:
                dest.parent.mkdir(parents=True, exist_ok=True)
            with package.open(info) as stream, (open(os.devnull, "wb") if skip else dest.open("xb")) as out:
                for block in iter(lambda: stream.read(1024 ** 2), b""):
                    data_hash.update(block)
                    out.write(block)
            _require(data_hash.hexdigest() == digest, f"更新包文件哈希校验出现差异 {name}")
    # The running interpreter and its dependencies always stay in place.
    overlay._verify_files(root, _runtime(old))
    digest = hashlib.sha256(content).hexdigest()
    (stage / STATE_MANIFEST).parent.mkdir()
    (stage / STATE_MANIFEST).write_bytes(content)
    (stage / STATE_DIGEST).write_text(digest + "\n", encoding="ascii")
    return old, new, protected, digest


def _changes(root, stage, old, new, protected):
    changes = []
    folded = {name.casefold() for name in new}
    for name, (_, digest) in old.items():
        if name.casefold() in folded or name == PLACEHOLDER or name.startswith("python/"):
            continue
        if overlay._is_protected(PurePosixPath(name), protected):
            continue
        _program_path(name, protected)
        # Retire only unmodified files owned by the previous release.
        if _sha(_target(root, name)) == digest:
            changes.append([name, digest, None])
    for name in [*sorted(new), *CONTROL]:
        if name == PLACEHOLDER or name.startswith("python/"):
            continue
        previous = _sha(_target(root, name))
        current = new[name][1] if name in new else _sha(stage / name)
        if previous != current:
            _require(previous is None or name in old or name in CONTROL,
                     f"新增程序文件与本机已有文件重名，请先保存本机文件 {name}")
            changes.append([name, previous, current])
    return changes


def _record(home, root, version, changes):
    folder = home / (time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:12])
    folder.mkdir()
    for name, previous, _ in changes:
        if previous:
            _write(_target(root, name), folder / "previous" / name, previous)
    record = dict(schema=1, root=str(root), version=version, changes=changes)
    encoded = json.dumps(record, ensure_ascii=False, indent=2).encode()
    _require(len(encoded) <= MAX_JOURNAL, "请核对更新文件记录长度")
    overlay._atomic_write(folder / "changes.json", encoded)
    pointer = {"folder": folder.name, "sha256": hashlib.sha256(encoded).hexdigest()}
    overlay._atomic_write(home / "pending.json", json.dumps(pointer).encode())
    return folder


def _apply(root, stage, changes):
    for name, previous, current in changes:
        target = _target(root, name)
        _require(_sha(target) == previous, f"更新期间本机文件已变化 {name}")
        if current is None:
            target.unlink()
        else:
            _write(stage / name, target, current)


def _recover_locked(root, home):
    pending = home / "pending.json"
    if not _normal(pending):
        return {"status": "clean"}
    pointer = json.loads(overlay._read_regular(pending, "更新恢复记录"))
    _require(isinstance(pointer, dict) and isinstance(pointer.get("folder"), str)
             and re.fullmatch(r"[0-9]{8}-[0-9]{6}-[0-9a-f]{12}", pointer["folder"]), "请核对更新备份路径")
    folder = home / pointer["folder"]
    log = _target(folder, "changes.json")
    _require(log.stat().st_size <= MAX_JOURNAL and _sha(log) == pointer.get("sha256"), "请核对更新备份清单")
    journal = json.loads(log.read_bytes())
    _require(isinstance(journal, dict) and journal.get("schema") == 1 and journal.get("root") == str(root)
             and isinstance(journal.get("changes"), list), "请核对原程序的恢复目录")
    restore = []
    for row in reversed(journal["changes"]):
        _require(isinstance(row, list) and len(row) == 3, "请核对更新记录")
        name, previous, current = row
        if name not in CONTROL:
            _program_path(name)
            _require(not name.startswith("python/"), "请手动核对 Python 运行环境")
        for digest in (previous, current):
            _require(digest is None or isinstance(digest, str) and overlay.SHA256_PATTERN.fullmatch(digest),
                     "请核对恢复记录中的哈希值")
        target = _target(root, name)
        actual = _sha(target)
        if actual == previous:
            continue
        _require(actual == current, f"恢复期间检测到本机文件变化，请核对 {name}")
        saved = _target(folder / "previous", name)
        if previous:
            _require(_sha(saved) == previous, f"请核对更新前的备份文件 {saved}")
        restore.append((target, saved, previous))
    for target, saved, previous in restore:
        if previous is None:
            target.unlink()
        else:
            _write(saved, target, previous)
    os.replace(pending, folder / "rolled-back.json")
    return {"status": "rolled_back", "backup": str(folder)}


def _location(root):
    root = Path(root).absolute()
    _require(_normal(root, directory=True), "请选择已安装的程序目录")
    legacy = backup_home(root) / "program"
    home = legacy if (legacy/"pending.json").exists() else root / overlay.STATE_DIRECTORY / "update"
    _normal(home.parent, directory=True)
    _normal(home, directory=True)
    _normal(root / overlay.STATE_DIRECTORY, directory=True)
    _normal(root / overlay.STATE_DIRECTORY / "runtime.lock")
    return root, home


def recover(root: Path) -> dict:
    """Restore an interrupted transaction before the next service launch."""
    try:
        root, home = _location(root)
        if not _normal(home / "pending.json"):
            return {"status": "clean"}
        with overlay._runtime_lock(root):
            return _recover_locked(root, home)
    except InstallError:
        raise
    except Exception as exc:
        raise InstallError(f"请核对程序恢复记录 {exc}") from exc


def install(root: Path, archive: Path, version: str) -> dict:
    """Install a locally authenticated, complete BioBank Windows release."""
    try:
        root, home = _location(root)
        with overlay._runtime_lock(root):
            home.mkdir(parents=True, exist_ok=True)
            _recover_locked(root, home)
            with tempfile.TemporaryDirectory(dir=home, prefix=".stage-") as tmp:
                stage = Path(tmp)
                old, new, protected, digest = _stage(root, Path(archive).absolute(), stage, version)
                changes = _changes(root, stage, old, new, protected)
                result = dict(status="unchanged", version=version, backup="", digest=digest,
                              updated=0, deleted=0)
                if not changes:
                    return result
                folder = _record(home, root, version, changes)
                try:
                    _apply(root, stage, changes)
                    os.replace(home / "pending.json", folder / "installed.json")
                except Exception as exc:
                    try:
                        _recover_locked(root, home)
                    except Exception as restore:
                        raise InstallError(f"程序恢复需要核对备份 {folder}。{restore}") from exc
                    raise InstallError(f"已恢复更新前的程序，备份位于 {folder}。{exc}") from exc
                if folder.resolve().parent==home.resolve() and not folder.is_symlink():
                    shutil.rmtree(folder,ignore_errors=True)
                result.update(status="updated",
                              updated=sum(bool(after) for _, _, after in changes),
                              deleted=sum(after is None for _, _, after in changes))
                return result
    except InstallError:
        raise
    except Exception as exc:
        raise InstallError(f"请核对程序更新包及本机程序目录。{exc}") from exc
