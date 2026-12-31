"""Small, independently synchronized SQLite blocks and a rebuildable local cache."""
from __future__ import annotations

from contextlib import closing, contextmanager
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import mmap
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import zlib

FORMAT = "BioBank.data/3"
STORES = {"questions":("BioBank.db",512*1024), "teaching":("teaching.db",128*1024)}
INDEX = "index.json"
SQLITE_LOCK_PAGE = 1 << 30
lock = threading.RLock()
# Coordinate a pinned DELETE-mode snapshot with import transactions. Acquire
# this gate before BEGIN, so a pending COMMIT never blocks all readers while
# a multi-GB snapshot is being copied.
import_gate = threading.RLock()
_import_started = _last_import = 0.0


def paper_committed():
    global _import_started, _last_import
    now = time.monotonic()
    if not _import_started:
        _import_started = now
    _last_import = now


def defer_snapshot():
    # Coalesce bursts, with a bounded publication interval. Explicit flushes
    # and shutdown always bypass this check. Live sync uses its own journal.
    global _import_started
    now = time.monotonic()
    if _import_started and now - _last_import < 8 and now - _import_started < 300:
        return True
    _import_started = 0.0
    return False


_WORKERS = min(6, os.cpu_count() or 1)


def check(ok, why="请等待数据文件同步完整后再启动 BioBank"):
    if not ok:
        raise ValueError(why)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def _ordered(operation, items, parallel):
    """Bound the queue of in-flight blocks even for multi-GB question banks."""
    if not parallel or _WORKERS == 1:
        yield from map(operation, items)
        return
    items = iter(items)
    pending = deque()
    with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        for item in items:
            try:
                pending.append(pool.submit(operation, item))
            except RuntimeError:
                # atexit may flush the last edits after executor shutdown.
                while pending:
                    yield pending.popleft().result()
                yield operation(item)
                yield from map(operation, items)
                return
            if len(pending) >= 2 * _WORKERS:
                yield pending.popleft().result()
        while pending:
            yield pending.popleft().result()


def cache(root, identity):
    local=Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir())/"BioBank"/"working"
    key=sha((os.path.normcase(str(root.resolve()))+"\0"+identity).encode())[:32]
    return local/key


def dbfile(root, identity, store):
    return cache(root,identity)/STORES[store][0]


def name(i, item):
    return f"{i:06}-{item[0][:16]}.bb"


def atomic(path, raw):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as stream:
        tmp=Path(stream.name)
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def read_index(root,store):
    from .data_location import _check_path
    path=root/store/INDEX
    _check_path(root,path)
    check(path.is_file() and path.stat().st_size<=64*1024*1024)
    info=json.loads(path.read_bytes())
    block_size=STORES[store][1]
    check(isinstance(info,dict) and info.get("blockSize")==block_size
          and isinstance(info.get("blocks"),list) and isinstance(info.get("size"),int)
          and info["size"]>=0 and isinstance(info.get("sha256"),str)
          and (info["size"]+block_size-1)//block_size==len(info["blocks"]))
    for row in info["blocks"]:
        check(isinstance(row,list) and len(row)==3 and isinstance(row[2],int) and 0<row[2]<=block_size+1024)
        for key in row[:2]:
            check(isinstance(key,str) and len(key)==64 and all(c in "0123456789abcdef" for c in key))
    return info


@contextmanager
def _snapshot_reader(source):
    """Read a pinned database image, including SQLite's reserved lock page.

    During a DELETE-mode read transaction SQLite guarantees a consistent
    image. On Windows another connection can reserve the byte at 1 GiB
    while waiting to commit. A regular read across that page then fails.
    Use a read-only view for large files and release it before the transaction.
    """
    with source.open("rb") as stream:
        if os.name=="nt" and os.fstat(stream.fileno()).st_size>SQLITE_LOCK_PAGE:
            with mmap.mmap(stream.fileno(),0,access=mmap.ACCESS_READ) as view:
                yield view
        else:
            yield stream


def write(root,store,source,force=False):
    """Write changed blocks first. Publish the new index atomically, then prune replaced ones."""
    from .data_location import _check_path, _link
    folder=root/store
    _check_path(root,folder)
    folder.mkdir(exist_ok=True)
    path=folder/INDEX
    previous=read_index(root,store) if path.exists() else None
    rows=previous["blocks"] if previous else []
    block_size=STORES[store][1]
    digest=hashlib.sha256()
    updated=[]
    count=0
    def read_chunks(f):
        for i,chunk in enumerate(iter(lambda:f.read(block_size),b"")):
            digest.update(chunk)
            yield i, chunk

    def prepare(pair):
        i, chunk = pair
        key = sha(chunk)
        if i < len(rows) and key == rows[i][0]:
            if not force:
                return rows[i], None
            existing = folder / name(i, rows[i])
            check(not _link(existing), "请核对数据块路径 " + existing.name)
            if existing.is_file() and sha(existing.read_bytes()) == rows[i][1]:
                return rows[i], None
        compressed = zlib.compress(chunk, 1)
        return [key, sha(compressed), len(compressed)], compressed

    with _snapshot_reader(source) as f, closing(_ordered(
            prepare, read_chunks(f), source.stat().st_size >= 16*block_size)) as batches:
        for i,(item,compressed) in enumerate(batches):
            updated.append(item)
            if compressed is None:
                continue
            target=folder/name(i,item)
            if target.exists():
                _check_path(root,target)
                check(force or sha(target.read_bytes())==item[1],"题库同步遇到冲突，请核对文件 "+target.name)
            atomic(target,compressed)
            count+=1
        size=f.tell()
    current=dict(size=size,sha256=digest.hexdigest(),blockSize=block_size,blocks=updated)
    if current!=previous:
        atomic(path,json.dumps(current,separators=(",",":")).encode())
        for i,item in enumerate(rows):
            if i>=len(updated) or name(i,item)!=name(i,updated[i]):
                try:
                    (folder/name(i,item)).unlink(missing_ok=True)
                except OSError:
                    pass
    return count


def unpack(root,store,info,target=None):
    """Validate each block even when the existing local SQL image is reusable."""
    from .data_location import _link
    folder = root / store

    def decode(pair):
        i, item = pair
        path=folder/name(i,item)
        check(not _link(path) and path.is_file(), f"请等待 {store}/{path.name} 同步完成")
        with path.open("rb") as f:
            raw = f.read(item[2]+1)
        check(len(raw)==item[2], f"请重新同步 {store}/{path.name}，核对文件大小")
        check(sha(raw)==item[1],f"请等待 {path.name} 同步完成")
        if target is None:
            return
        decoder=zlib.decompressobj()
        try:
            data=decoder.decompress(raw,info["blockSize"]+1)
        except zlib.error as exc:
            raise ValueError(f"请核对数据块 {path.name}") from exc
        check(decoder.eof and len(data)==min(info["blockSize"],info["size"]-i*info["blockSize"]) and sha(data)==item[0])
        return data

    digest=hashlib.sha256()
    rows=info["blocks"]
    with closing(_ordered(decode, enumerate(rows), len(rows)>=16)) as batches:
        for data in batches:
            if target is not None:
                digest.update(data)
                target.write(data)
    if target is not None:
        check(digest.hexdigest()==info["sha256"] and target.tell()==info["size"])


def materialize(root,identity,*,recover=False):
    from .data_location import _digest
    with lock:
        home=cache(root,identity)
        home.mkdir(parents=True,exist_ok=True)
        for store in STORES:
            dest=dbfile(root,identity,store)
            info=read_index(root,store)
            if recover and dest.is_file():
                # An interrupted local writer owns the newest transactions.
                with closing(sqlite3.connect(dest)) as db:
                    check(db.execute("PRAGMA quick_check").fetchone()==("ok",),"本机数据校验异常，请检查工作目录")
                    if info["size"]:
                        table="questions" if store=="questions" else "students"
                        check(dest.stat().st_size>0 and db.execute(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
                        ).fetchone(), "本机工作文件异常，已保留同步目录的原始数据")
                continue
            if dest.is_file() and dest.stat().st_size==info["size"]:
                if len(info["blocks"]) >= 16:
                    # Both the local image and every synchronized block are
                    # required. Read them concurrently before reusing the cache.
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        checksum = pool.submit(_digest, dest)
                        unpack(root,store,info)
                        if checksum.result() == info["sha256"]:
                            continue
                elif _digest(dest)==info["sha256"]:
                    unpack(root,store,info)
                    continue
            temp=dest.with_suffix(".hydrate")
            try:
                with temp.open("wb") as out:
                    unpack(root,store,info,out)
                for suffix in ("-wal","-journal","-shm"):
                    check(not Path(str(dest)+suffix).exists(),"请关闭占用本机缓存的程序后再试")
                temp.replace(dest)
            finally:
                temp.unlink(missing_ok=True)


@contextmanager
def stable(source):
    """A shared SQLite read transaction pins the DELETE-mode file during a scan."""
    with closing(sqlite3.connect(source.as_uri()+"?mode=ro",uri=True,timeout=15)) as db:
        db.execute("BEGIN")
        db.execute("SELECT count(*) FROM sqlite_master").fetchone()
        mode=db.execute("PRAGMA journal_mode").fetchone()[0]
        if mode=="delete":
            yield source
        else:
            with tempfile.TemporaryDirectory(dir=source.parent) as folder:
                copy=Path(folder)/"read.db"
                with closing(sqlite3.connect(copy)) as dst:
                    db.backup(dst)
                    dst.execute("PRAGMA journal_mode=DELETE")
                yield copy


def fingerprint(root,identity,store):
    file=dbfile(root,identity,store)
    stat=file.stat()
    with file.open("rb") as reader:
        header=reader.read(100)
    return stat.st_mtime_ns,stat.st_size,stat.st_ino,header


def flush(root,identity,seen=None,*,force=False):
    with lock:
        changes={}
        for store in STORES:
            source=dbfile(root,identity,store)
            check(source.is_file(),"请核对本机 BioBank 工作目录")
            before=fingerprint(root,identity,store)
            if seen is not None and before==seen.get(store) and not force:
                continue
            if not before[1]:
                check(not read_index(root,store)["size"],"本机工作文件为空，已保留同步目录的原始数据")
            with import_gate, stable(source) as pinned:
                changes[store]=write(root,store,pinned,force=force)
            if seen is not None:
                seen[store]=before
        return changes
