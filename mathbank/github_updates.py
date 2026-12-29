"""Read signed releases from the verified public BioBank repository."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import tempfile
import hashlib
import hmac
from html.parser import HTMLParser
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
RELEASES = f"https://github.com/{GITHUB_REPO}/releases"
DOWNLOAD = RELEASES + "/download/"
_TAG = r"[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}"
_RELEASE_FILE = re.compile(re.escape(DOWNLOAD) +
    _TAG + r"/biobank-(?:(?:program(?:-v2)?|data)\.json|(?:program|data)\.zip\.\d{3})")
KINDS = ("program", "data")
PROGRAM_DESCRIPTOR = "biobank-program-v2.json"
_COMPONENT = r"(?:0|[1-9][0-9]*)"
VERSION = {"program": rf"{_COMPONENT}\.{_COMPONENT}\.{_COMPONENT}(?:\+biobank\.{_COMPONENT})?",
           "data": r"\d{4}\.\d{1,2}\.\d{1,2}\.\d+"}
BLOCK = 1024 * 1024
LOCK = threading.RLock()


class UpdateError(ValueError):
    pass


class _RateLimited(UpdateError):
    pass


class _ReleasePage(HTMLParser):
    """Read GitHub's public repository identity and tag references from Releases."""
    def __init__(self):
        super().__init__()
        self.head = False
        self.meta = {}
        self.tags = []
        self.release = None
        self.preview = False
        self.has_next = False

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "head":
            self.head = True
        if tag == "meta" and self.head:
            self.meta[fields.get("name")] = fields.get("content")
        if tag == "a" and fields.get("rel") == "next":
            self.has_next = True
        if tag == "section":
            marker = fields.get("data-release-anchor", "")
            self.release = marker[8:] if marker.startswith("release-") else None
            self.preview = False
        if tag == "include-fragment" and self.release and not self.preview:
            if (fields.get("src") == RELEASES + "/expanded_assets/" + self.release
                    and re.fullmatch(_TAG, self.release) and self.release not in self.tags):
                self.tags.append(self.release)

    def handle_data(self, data):
        if self.release and data.strip().lower() in {"pre-release", "prerelease", "draft"}:
            self.preview = True

    def handle_endtag(self, tag):
        if tag == "head":
            self.head = False
        if tag == "section":
            self.release = None

    def verify(self):
        key = "octolytics-dimension-"
        _require(self.meta.get(key+"user_id") == str(REPO_ID) and
                 self.meta.get(key+"repository_nwo") == GITHUB_REPO and
                 self.meta.get(key+"repository_public") == "true",
                 "请核对 BioBank 公开发布页及所有者")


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
    """For the owner's publishing script only. The updater reads public releases."""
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
    raise UpdateError("请使用仓库所有者的 GitHub 账号登录后发布更新。")


class _Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlparse(newurl)
        host = url.hostname or ""
        _require(url.scheme == "https" and url.port in (None,443) and url.username is None and
                 (host in {"github.com","api.github.com"} or host.endswith(".githubusercontent.com")),
                 "请核对 GitHub 发布文件的下载地址")
        nxt = super().redirect_request(req,fp,code,msg,headers,newurl)
        if nxt:
            nxt.remove_header("Authorization")
        return nxt


class GitHub:
    def __init__(self, token=None):
        self.token = token
        self.opener = urllib.request.build_opener(_Redirect())
        self.release_page = None

    def get(self, path, *, binary=False,byte_range=None):
        api = path.startswith("/") and not path.startswith("//")
        _require(api or (binary and _RELEASE_FILE.fullmatch(path)), "请核对 GitHub 发布文件的下载地址")
        req = urllib.request.Request(API + path if api else path, headers={"User-Agent": "BioBank-Updater",
            "Accept": "application/octet-stream" if binary else "application/vnd.github+json"})
        if byte_range is not None:
            req.add_header("Range",f"bytes={byte_range[0]}-{byte_range[1]}")
        if api and self.token:
            req.add_unredirected_header("Authorization", "Bearer " + self.token)
        for attempt in range(3):
            try:
                return self.opener.open(req, timeout=50 if binary else 16)
            except urllib.error.HTTPError as err:
                code = err.code
                err.close()
                if code == 429 or (code == 403 and err.headers.get("X-RateLimit-Remaining") == "0"):
                    reset = err.headers.get("X-RateLimit-Reset", "")
                    when = time.strftime("%H:%M", time.localtime(int(reset))) if re.fullmatch(r"[0-9]{10}", reset) else "稍后"
                    raise _RateLimited(f"GitHub 请求达到限额，请于 {when} 再检查更新。") from None
                if code in (401,403,404):
                    raise UpdateError(f"GitHub 返回 {code}，请核对 {GITHUB_REPO} 的仓库和发布文件状态。") from None
                if code < 500:
                    break
            except OSError:
                pass
            time.sleep(attempt + 0.25)
        raise UpdateError("连接 GitHub 时遇到网络错误，请检查连接后重试。")

    def read(self, path, *, binary=False):
        with self.get(path, binary=binary) as res:
            limit = 45000 if binary and _RELEASE_FILE.fullmatch(path) else 4*BLOCK
            raw = res.read(limit+1)
        _require(len(raw) <= limit)
        return json.loads(raw)

    def _html(self, suffix):
        url = RELEASES + suffix
        request = urllib.request.Request(url, headers={"User-Agent":"BioBank-Updater", "Accept":"text/html"})
        try:
            with self.opener.open(request, timeout=16) as response:
                _require(response.geturl() == url, "请核对发布页地址")
                raw = response.read(4*BLOCK+1)
        except OSError:
            raise UpdateError("请检查 GitHub 公开发布页的连接后重试。") from None
        _require(len(raw) <= 4*BLOCK)
        return raw.decode("utf8")

    def _public_page(self, number=1):
        page = _ReleasePage()
        page.feed(self._html("" if number == 1 else f"?page={number}"))
        page.close()
        page.verify()
        return page

    def verify_repo(self):
        try:
            repo = self.read(BASE)
        except _RateLimited:
            if self.token:
                raise
            self.release_page = self._public_page()
            return dict(private=False, visibility="public", full_name=GITHUB_REPO, owner={"id":REPO_ID})
        _require(repo.get("private") is False and repo.get("visibility") == "public"
                 and repo.get("full_name","").lower()==GITHUB_REPO.lower()
                 and repo.get("owner",{}).get("id")==REPO_ID, "请核对 BioBank 官方公开仓库及所有者")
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


def _release_path(tag, name):
    path = DOWNLOAD + tag + "/" + name
    _require(_RELEASE_FILE.fullmatch(path), "请核对发布标签与文件名")
    return path


def _releases(client):
    # Data snapshots may predate a long sequence of program-only releases.
    index = getattr(client,"release_page",None)
    if index is None:
        try:
            for page in range(1, 7):
                suffix = "" if page == 1 else f"&page={page}"
                batch = client.read(BASE + "/releases?per_page=30" + suffix)
                yield from batch
                if len(batch) < 30:
                    break
            return
        except _RateLimited:
            if client.token:
                raise
            index = client._public_page()
    # Shared networks can exhaust the anonymous API allowance. The public
    # Releases index and asset lists are served independently by github.com.
    for page in range(1, 19):
        if page > 1:
            index = client._public_page(page)
        _require(index.tags or index.has_next, "请核对公开发布页的正式版本")
        for tag in index.tags:
            html = client._html("/expanded_assets/" + tag)
            prefix = f"/{GITHUB_REPO}/releases/download/{tag}/"
            assets = [dict(name=name, state="uploaded", size=None, id=None)
                      for name in re.findall(r'href="' + re.escape(prefix) + r'([^"]+)"', html)
                      if _RELEASE_FILE.fullmatch(DOWNLOAD + tag + "/" + name)]
            yield dict(tag_name=tag, assets=assets, draft=False, prerelease=False)
        if not index.has_next:
            break


def discover(client):
    client.verify_repo()
    found = {}
    for item in _releases(client):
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
            _require(desc["size"] is None or desc["size"] <= 45000)
            tag = item["tag_name"]
            envelope = client.read(_release_path(tag, desc["name"]), binary=True)
            payload = validate(envelope,kind)
            ids = []
            for part in payload["parts"]:
                asset = assets.get(part["name"])
                _require(asset and asset["size"] in (None,part["bytes"]), "请等待此版本的全部分卷完成发布。")
                ids.append(asset["id"])
            found[kind] = dict(envelope=envelope,ids=ids,tag=tag)
        if len(found)==len(KINDS):
            break
    return found


def identity():
    return loc.local_state(paths.PROJECT_ROOT).get("identity","local")


def current(kind):
    if kind=="program":
        return __version__
    if (paths.DATA_ROOT / loc.MARKER).is_file():
        return loc.catalog_version(paths.DATA_ROOT)
    return ""


def available(kind,version):
    before = current(kind)
    return bool(version and (not before or numeric(kind,version)>numeric(kind,before)))


def status():
    with LOCK:
        catalog = _read("catalog")
        state = dict(repo=GITHUB_REPO,checkedAt=catalog.get("checkedAt",0),
                     auth="已验证公开仓库" if any(catalog.get(k,{}).get("tag") for k in KINDS)
                          else "公开仓库 · 免登录",task=_read("task") or None)
        task = state["task"]
        if task and task.get("kind")=="program" and task.get("version"):
            # The previous updater writes the final receipt before its process exits.
            version = task["version"]
            task["version"] = display_version("program",version)
            task["message"] = task.get("message","").replace(version,task["version"])
            if (task.get("status") == "applied" and re.fullmatch(VERSION["program"], task["version"])
                    and numeric("program", task["version"]) < numeric("program", __version__)):
                state["task"] = None
        for kind in KINDS:
            asset = catalog.get(kind)
            data = validate(asset["envelope"],kind) if asset else {}
            latest = display_version(kind,data.get("version",""))
            # A manual upgrade can leave a signed catalog from an earlier session.
            # Keep the independently versioned question catalog available.
            stale = bool(kind == "program" and latest and numeric(kind, latest) < numeric(kind, __version__))
            if stale:
                data, latest = {}, ""
            tag=asset.get("tag","") if asset else ""
            page=RELEASES+"/tag/"+tag if re.fullmatch(_TAG,tag) else RELEASES
            state[kind] = dict(current=current(kind),latest=latest,stale=stale,available=available(kind,latest),page=page,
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


def _receive(client, aid, part, target, offset, progress, *, tag=None):
    """Reuse local bytes only after verifying the complete signed part digest."""
    path = _release_path(tag,part["name"]) if tag else _asset_path(aid)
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
        # Stream each part in a single public download. A failed transfer
        # restarts at the last byte written, including across process restarts.
        stop=length-1
        try:
            with client.get(path,binary=True,byte_range=(count,stop)) as src:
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


def _catalog_parts(client,entry,parts,archive,report):
    """Parallel verified ranges in disjoint slots of a resumable local archive."""
    starts=[]
    offset=0
    for part in parts:
        starts.append(offset)
        offset+=part["bytes"]
    counts=[0]*len(parts)
    lock=threading.Lock()
    initial=archive.stat().st_size

    def transfer(index):
        part,start=parts[index],starts[index]
        def progress(n):
            with lock:
                counts[index]=n
                report(sum(counts))
        with archive.open("r+b") as destination:
            # Each worker may discard a bad range. Never truncate another
            # worker's valid part when replacing stale bytes or a sparse hole.
            with tempfile.SpooledTemporaryFile(max_size=8*BLOCK,dir=archive.parent) as buffer:
                existing=min(part["bytes"],max(0,initial-start))
                if existing:
                    destination.seek(start)
                    digest=hashlib.sha256()
                    remaining=existing
                    while remaining:
                        raw=destination.read(min(remaining,BLOCK))
                        _require(raw, "请核对本机更新缓存")
                        remaining-=len(raw)
                        digest.update(raw)
                        if existing<part["bytes"]:
                            buffer.write(raw)
                    if existing==part["bytes"] and digest.hexdigest()==part["sha256"]:
                        progress(existing)
                        return
                try:
                    _receive(client,entry["ids"][index],part,buffer,0,progress,tag=entry["tag"])
                finally:
                    buffer.seek(0)
                    destination.seek(start)
                    shutil.copyfileobj(buffer,destination,length=BLOCK)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(transfer,range(len(parts))))
    with archive.open("r+b") as output:
        output.truncate(offset)
    return offset


def _download(kind,entry):
    data = validate(entry["envelope"],kind)
    version,total = data["version"],data["bytes"]
    client = GitHub()
    if entry.get("tag"):
        client.verify_repo()
    else:
        # A catalogue created by 3.3.1 stores only API asset ids. Preserve
        # partial archives if the now-public release has the same signature.
        public = discover(client).get(kind)
        _require(public and public["envelope"]==entry["envelope"], "发布版本已变化，请重新检查更新")
        entry = public
    _require(len(entry["ids"]) == len(data["parts"]))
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
    if kind=="data" and len(data["parts"])>4:
        done=_catalog_parts(client,entry,data["parts"],archive,report)
    else:
        with archive.open("r+b") as target:
            for part,aid in zip(data["parts"],entry["ids"]):
                _receive(client,aid,part,target,done,report,tag=entry["tag"])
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
        notify(kind,version,"downloading","正在连接公开仓库",0,total)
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
