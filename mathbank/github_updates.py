"""Read signed releases from the owner's private GitHub project."""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

from . import GITHUB_REPO, __version__, data_location as loc, paths

REPO_ID = 261884968  # GitHub user ID, stable across display name changes
API = "https://api.github.com"
BASE = "/repos/" + GITHUB_REPO
KINDS = ("program", "data")
PROGRAM_DESCRIPTOR = "biobank-program-v2.json"
_COMPONENT = r"(?:0|[1-9][0-9]*)"
VERSION = {"program": rf"{_COMPONENT}\.{_COMPONENT}\.{_COMPONENT}(?:\+biobank\.{_COMPONENT})?",
           "data": r"\d{4}\.\d{1,2}\.\d{1,2}\.\d+"}
BLOCK = 1024 * 1024
LOCK = threading.RLock()


class UpdateError(ValueError):
    pass


def directory():
    return paths.SYSTEM_GENERATED_DIR / "updates"


def _read(name):
    file = directory() / (name + ".json")
    return loc._json(file) if file.is_file() else {}


def _save(name, value):
    loc._replace(directory() / (name + ".json"), value)


def _require(check, reason="更新包信息校验失败，请重新检查发布版本"):
    if not check:
        raise UpdateError(reason)


def credential():
    """Read credentials in memory from a local provider. No web token endpoint."""
    for name in ("BIOBANK_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"):
        if os.environ.get(name):
            return os.environ[name].strip()
    for args, stdin in ((["gh", "auth", "token", "--hostname", "github.com"], ""),
                        (["git", "credential-manager", "get"],
                         "protocol=https\nhost=github.com\nusername=Liliiflos\n\n")):
        if not shutil.which(args[0]):
            continue
        try:
            task = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=12,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                env=dict(os.environ, GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never"))
            if task.returncode == 0:
                if args[0] == "gh" and task.stdout.strip():
                    return task.stdout.strip()
                for line in task.stdout.splitlines():
                    if line.startswith("password="):
                        return line.split("=", 1)[1]
        except (OSError, subprocess.SubprocessError, UnicodeError):
            continue
    raise UpdateError("请先登录 GitHub 并授权读取私有仓库，操作步骤见下方连接说明。")


class _Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlparse(newurl)
        host = url.hostname or ""
        _require(url.scheme == "https" and url.port in (None,443) and
                 (host in {"github.com","api.github.com"} or host.endswith(".githubusercontent.com")),
                 "请核对 GitHub 发布文件的下载地址")
        nxt = super().redirect_request(req,fp,code,msg,headers,newurl)
        if nxt:
            nxt.remove_header("Authorization")
        return nxt


class GitHub:
    def __init__(self):
        self.token = credential()
        self.opener = urllib.request.build_opener(_Redirect())

    def get(self, path, *, binary=False,byte_range=None):
        _require(path.startswith("/") and not path.startswith("//"))
        req = urllib.request.Request(API + path, headers={"User-Agent": "BioBank-Updater",
            "Accept": "application/octet-stream" if binary else "application/vnd.github+json"})
        if byte_range is not None:
            req.add_header("Range",f"bytes={byte_range[0]}-{byte_range[1]}")
        req.add_unredirected_header("Authorization", "Bearer " + self.token)
        for attempt in range(3):
            try:
                return self.opener.open(req, timeout=50 if binary else 16)
            except urllib.error.HTTPError as err:
                code = err.code
                err.close()
                if code in (401,403,404):
                    raise UpdateError(f"GitHub 返回 {code}，请核对账号对 {GITHUB_REPO} 私有仓库的读取权限。") from None
                if code < 500:
                    break
            except OSError:
                pass
            time.sleep(attempt + 0.25)
        raise UpdateError("连接 GitHub 时遇到网络错误，请检查连接后重试。")

    def read(self, path, *, binary=False):
        with self.get(path, binary=binary) as res:
            raw = res.read(4*BLOCK+1)
        _require(len(raw) <= 4*BLOCK)
        return json.loads(raw)

    def verify_repo(self):
        repo = self.read(BASE)
        _require(repo.get("private") is True and repo.get("visibility") == "private"
                 and repo.get("full_name","").lower()==GITHUB_REPO.lower()
                 and repo["owner"]["id"]==REPO_ID, "仅接受指定账号下的私有 BioBank 仓库")
        return repo


def display_version(kind, value):
    """Legacy program build metadata has no bearing on release precedence."""
    return value.partition("+")[0] if kind=="program" else value


def numeric(kind, value):
    _require(kind in KINDS and isinstance(value,str) and len(value)<64 and re.fullmatch(VERSION[kind],value))
    return tuple(map(int,display_version(kind,value).split(".")))


def validate(envelope, kind):
    """Verify RSA-3072 PKCS#1 v1.5 with SHA-256 against a pinned public key."""
    from .release_key import MODULUS
    payload = envelope["payload"]
    raw = json.dumps(payload, sort_keys=True, separators=(",",":"),ensure_ascii=False).encode("utf8")
    signature = base64.b64decode(envelope["signature"],validate=True)
    number = int.from_bytes(signature, "big")
    _require(len(signature) == 384 and 0 < number < MODULUS)
    encoded = pow(number,65537,MODULUS).to_bytes(384,"big")
    tail = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(raw).digest()
    exact = b"\x00\x01" + b"\xff" * (381 - len(tail)) + b"\x00" + tail
    _require(hmac.compare_digest(encoded,exact), "版本签名校验失败，请使用本项目的正式发布包")
    _require(payload["repo"]==GITHUB_REPO and payload["kind"]==kind and payload["schema"]==1)
    numeric(kind,payload["version"])
    _require(isinstance(payload["notes"],str) and len(payload["notes"])<=800)
    _require(0 < len(payload["parts"])<=160 and re.fullmatch("[a-f0-9]{64}",payload["sha256"]))
    for index,part in enumerate(payload["parts"]):
        _require(part["name"]==f"biobank-{kind}.zip.{index+1:03d}" and
                 re.fullmatch("[a-f0-9]{64}",part["sha256"]) and 0 < part["bytes"] <= 1024*BLOCK)
    _require(sum(part["bytes"] for part in payload["parts"])==payload["bytes"]<=32*1024*BLOCK)
    return payload


def _asset_path(asset_id):
    return BASE + "/releases/assets/" + str(int(asset_id))


def discover(client):
    client.verify_repo()
    releases = client.read(BASE + "/releases?per_page=30")
    found = {}
    for item in releases:
        if item["draft"] or item["prerelease"]:
            continue
        assets = {a["name"]:a for a in item["assets"] if a["state"]=="uploaded"}
        for kind in KINDS:
            # Old clients can still find their last compatible installer while
            # newer releases use the separate semantic-version descriptor.
            desc = assets.get(PROGRAM_DESCRIPTOR) if kind=="program" else None
            desc = desc or assets.get("biobank-" + kind + ".json")
            if kind in found or not desc:
                continue
            _require(desc["size"] <= 45000)
            envelope = client.read(_asset_path(desc["id"]),binary=True)
            payload = validate(envelope,kind)
            ids = []
            for part in payload["parts"]:
                asset = assets.get(part["name"])
                _require(asset and asset["size"] == part["bytes"], "请等待此版本的全部分卷完成发布。")
                ids.append(asset["id"])
            found[kind] = dict(envelope=envelope,ids=ids)
        if len(found)==len(KINDS):
            break
    return found


def identity():
    return loc.local_state(paths.PROJECT_ROOT).get("identity","local")


def current(kind):
    if kind=="program":
        return __version__
    if (paths.DATA_ROOT / loc.MARKER).is_file():
        return loc._marker(paths.DATA_ROOT).get("dataVersion","")
    return ""


def available(kind,version):
    before = current(kind)
    return bool(version and (not before or numeric(kind,version)>numeric(kind,before)))


def status():
    with LOCK:
        catalog = _read("catalog")
        state = dict(repo=GITHUB_REPO,checkedAt=catalog.get("checkedAt",0),
                     auth="已验证私有仓库" if catalog else "私有仓库",task=_read("task") or None)
        task = state["task"]
        if task and task.get("kind")=="program" and task.get("version"):
            # The previous updater writes the final receipt before its process exits.
            version = task["version"]
            task["version"] = display_version("program",version)
            task["message"] = task.get("message","").replace(version,task["version"])
        for kind in KINDS:
            asset = catalog.get(kind)
            data = validate(asset["envelope"],kind) if asset else {}
            latest = display_version(kind,data.get("version",""))
            state[kind] = dict(current=current(kind),latest=latest,available=available(kind,latest),
                               bytes=data.get("bytes",0),notes=data.get("notes",""))
        return state


def check():
    client=GitHub()
    found=discover(client)
    with LOCK:
        _save("catalog",dict(found,checkedAt=int(time.time())))
        if _read("task").get("status") in {"applied","error"}:
            _save("task",{})
        return status()


def notify(kind, version, state, message, done=0, total=0):
    with LOCK:
        _save("task", dict(kind=kind,version=version,status=state,message=message,done=done,total=total))


def _receive(client, aid, part, target, offset, progress):
    """Reuse local bytes only after verifying the complete signed part digest."""
    length=part["bytes"]
    target.seek(0,os.SEEK_END)
    count=min(length,max(0,target.tell()-offset))
    target.seek(offset)
    digest=hashlib.sha256()
    remaining=count
    while remaining:
        block=target.read(min(BLOCK,remaining))
        if not block:
            raise UpdateError("请检查本机更新缓存的读取权限")
        digest.update(block)
        remaining-=len(block)
    failures=0
    corrupt=0
    while True:
        if count==length:
            if digest.hexdigest()==part["sha256"]:
                progress(count)
                return
            corrupt+=1
            target.truncate(offset)
            if corrupt>=3:
                raise UpdateError("分卷校验出现差异，请重新检查更新")
            digest=hashlib.sha256()
            count=0
        stop=min(count+4*BLOCK,length)-1
        try:
            with client.get(_asset_path(aid),binary=True,byte_range=(count,stop)) as src:
                if src.status==206:
                    _require(src.headers.get("Content-Range")==f"bytes {count}-{stop}/{length}",
                             "分段位置校验失败，请检查下载连接。")
                    end=stop+1
                else:
                    # A server may send the full object when Range is ignored.
                    _require(src.status==200)
                    end=length
                    count=0
                    digest=hashlib.sha256()
                target.seek(offset+count)
                while count<end:
                    raw=src.read(min(128*1024,end-count))
                    if not raw:
                        raise EOFError()
                    target.write(raw)
                    digest.update(raw)
                    count+=len(raw)
                    progress(count)
                _require(not src.read(1),"分段长度校验失败，请重新检查更新。")
            failures=0
        except (OSError,EOFError,http.client.HTTPException,UpdateError) as err:
            failures+=1
            if failures>=5:
                raise UpdateError("下载进度已保存，重新点击更新可继续下载。") from err
            time.sleep(0.6*failures)


def _download(kind,entry):
    data = validate(entry["envelope"],kind)
    version,total = data["version"],data["bytes"]
    client = GitHub()
    client.verify_repo()
    home=directory()
    _require(shutil.disk_usage(home).free > total * 2, "请先为下载和校验腾出磁盘空间")
    archive=home/"download.zip"
    _require(not loc._link(archive) and not loc._link(home))
    done=0
    last=0
    def report(count):
        nonlocal last
        if time.monotonic()-last>0.7:
            notify(kind,version,"downloading","正在下载并校验分卷",done+count,total)
            last=time.monotonic()
    same=_read("partial").get("sha256")==data["sha256"]
    if not same or not archive.is_file():
        with archive.open("wb"):
            pass
        _save("partial",dict(sha256=data["sha256"]))
    with archive.open("r+b") as target:
        for part,aid in zip(data["parts"],entry["ids"]):
            _receive(client,aid,part,target,done,report)
            done+=part["bytes"]
        target.truncate(done)
    notify(kind,version,"downloading","正在核对文件和本机数据",done,total)
    _require(done==total and loc._digest(archive)==data["sha256"])
    message="文件及版本签名已校验。"
    if kind=="data":
        from .release_data import preview
        report=preview(archive)
        _require(report["can_apply"],"。".join(report["blockers"]))
        changes=report["changes"]
        message+="".join(report.get("warnings",[]))
        message+=f"题目新增 {changes['added']}，更新 {changes['changed']}，移除 {changes['removed']}。"
    with LOCK:
        _require(not loc.local_state(paths.PROJECT_ROOT).get("pending"),"请先完成数据目录切换")
        _save("pending",dict(kind=kind,identity=identity(),envelope=entry["envelope"]))
        notify(kind,version,"ready",message,done,total)


def _run(kind,entry,version):
    try:
        _download(kind,entry)
    except Exception as exc:
        notify(kind,version,"error",str(exc) if isinstance(exc,(UpdateError,RuntimeError)) else
               "下载或校验遇到问题，请核对磁盘空间和网络后重新检查。")


def prepare(body):
    with LOCK:
        kind=body.get("kind")
        version=body.get("version")
        _require(kind in KINDS and _read("task").get("status") not in {"downloading","ready"}
                 and not _read("pending"), "请先完成当前更新任务。")
        _require(not loc.local_state(paths.PROJECT_ROOT).get("pending"),"请先完成数据目录切换")
        entry=_read("catalog").get(kind)
        _require(entry and display_version(kind,validate(entry["envelope"],kind)["version"])==version and available(kind,version),
                 "请重新检查可用更新")
        total=entry["envelope"]["payload"]["bytes"]
        notify(kind,version,"downloading","正在连接私有仓库",0,total)
        threading.Thread(target=_run,args=(kind,entry,version),daemon=True,name="BioBank-release").start()
        return status()


def cancel():
    with LOCK:
        _require(_read("task").get("status")!="downloading","下载完成后可取消本次安装")
        for name in ("pending.json","download.zip","task.json","partial.json"):
            (directory()/name).unlink(missing_ok=True)
        return status()


def register(app):
    from fastapi import HTTPException
    from fastapi.responses import JSONResponse
    if _read("task").get("status")=="downloading" and not _read("pending"):
        notify("program" if _read("task").get("kind")=="program" else "data",
               _read("task").get("version",""),"error","下载进度已保存，重新点击更新可继续下载。")
    def run(func,*args):
        try:
            return JSONResponse(func(*args),headers={"Cache-Control":"no-store"})
        except UpdateError as exc:
            raise HTTPException(409,str(exc)) from exc
        except Exception as exc:
            raise HTTPException(409,"读取版本信息时遇到问题，请核对本机连接和发布包格式。") from exc

    @app.get("/api/updates")
    def get_updates():
        return run(status)

    @app.post("/api/updates/check")
    def check_updates():
        return run(check)

    @app.post("/api/updates/prepare")
    def start_updates(payload:dict):
        return run(prepare,payload)

    @app.post("/api/updates/cancel")
    def cancel_updates():
        return run(cancel)
