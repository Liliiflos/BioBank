"""Produce a self-contained personal library for the existing folder picker."""
from __future__ import annotations
import json
from contextlib import nullcontext
from pathlib import Path
import secrets
import tempfile
import threading
import time
import uuid
from zipfile import ZipFile,ZIP_STORED
from . import data_location as loc, blocks


def build(root,output,session):
    """Export the selected library, excluding credentials, program files and local caches."""
    if not loc.split(root):
        raise ValueError("请先在设置中将旧版资料复制到独立数据文件夹")
    live=loc.is_live(root)
    # A live export pins both local DBs and preferences. ZIP streaming may
    # then overlap a sync pass or an independent single-paper download.
    with tempfile.TemporaryDirectory(prefix="BioBank-blocks-") as tmp, (nullcontext() if live else blocks.lock):
        with blocks.lock:
            session.flush(force=True)
            prior=loc._marker(root)
            source=root
            stamps=loc._stamp(root)
            index=dict(stamps)
            if live:
                from .live_sync import snapshot
                source=Path(tmp)
                settings=loc.preference_path(root).read_bytes()
                index[loc.SETTINGS]=blocks.sha(settings)
                snapshot(root,source)
                for store in blocks.STORES:
                    rel=store+"/"+blocks.INDEX
                    index[rel]=loc._digest(source/rel)
        mark=dict(format=blocks.FORMAT,identity=uuid.uuid4().hex,status="ready",
                  files=index,closed=int(time.time()),dataVersion=prior.get("dataVersion",""))
        with ZipFile(output,"x",compression=ZIP_STORED,allowZip64=True,strict_timestamps=False) as z:
            for store in blocks.STORES:
                info=blocks.read_index(source,store)
                z.write(source/store/blocks.INDEX,store+"/"+blocks.INDEX)
                for i,item in enumerate(info["blocks"]):
                    f=source/store/blocks.name(i,item)
                    loc._check_path(source,f)
                    raw=f.read_bytes()
                    blocks.check(blocks.sha(raw)==item[1])
                    z.writestr(store+"/"+f.name,raw)
            images=False
            for file,name in loc._portable_items(root):
                images |= name.parts[0]==loc.IMAGES and len(name.parts)==2
                if live and name.as_posix()==loc.SETTINGS:
                    z.writestr(loc.SETTINGS,settings)
                else:
                    z.write(file,name.as_posix())
            if (root/loc.IMAGES/".keep").is_file():
                z.writestr(loc.IMAGES+"/.keep",b"")
            elif not images:
                z.writestr(loc.IMAGES+"/",b"")
            if (stamps!=loc._stamp(root)
                    or (not live and (not session.writable() or any(
                    session._seen.get(k)!=blocks.fingerprint(root,prior["identity"],k)
                    for k in blocks.STORES)))):
                raise ValueError("导出期间资料有变化，请保存后重新导出")
            z.writestr(loc.MARKER,json.dumps(mark,ensure_ascii=False,indent=2).encode("utf8"))
    return mark


def register(app,session):
    from fastapi import HTTPException
    from fastapi.responses import FileResponse
    from starlette.background import BackgroundTask
    from .asset_lifecycle import ASSET_LIFECYCLE_LOCK
    from .paths import DATA_ROOT
    guard=threading.Lock()
    jobs={}
    def expire(key):
        job=jobs.pop(key,None)
        if job:
            job[0].cleanup()

    @app.post("/api/storage/export")
    def export_all():
        if not session or not session.writable() or not guard.acquire(blocking=False):
            raise HTTPException(409,"请等待当前操作完成后再导出")
        tmp=None
        try:
            tmp=tempfile.TemporaryDirectory(prefix="BioBank-export-",ignore_cleanup_errors=True)
            output=Path(tmp.name)/time.strftime("BioBank-全部数据-%Y%m%d-%H%M%S.zip")
            with (nullcontext() if loc.is_live(DATA_ROOT) else ASSET_LIFECYCLE_LOCK):
                build(DATA_ROOT,output,session)
            token=secrets.token_urlsafe(32)
            jobs[token]=(tmp,output)
            timer=threading.Timer(900,expire,args=(token,))
            timer.daemon=True
            timer.start()
            return dict(url="/api/storage/package/"+token,bytes=output.stat().st_size)
        except Exception as exc:
            if tmp:
                tmp.cleanup()
            raise HTTPException(409,str(exc) if isinstance(exc,ValueError) else
                                "打包遇到问题，请核对临时磁盘空间和文件状态。") from exc
        finally:
            guard.release()

    @app.get("/api/storage/package/{token}")
    def take(token:str):
        job=jobs.pop(token,None)
        if not job:
            raise HTTPException(404,"请重新生成数据包")
        tmp,output=job
        return FileResponse(output,filename=output.name,media_type="application/zip",
                            headers={"Cache-Control":"no-store"},background=BackgroundTask(tmp.cleanup))
