"""Owner-only publishing tool. Run with system Python and cryptography installed."""
from __future__ import annotations
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

from mathbank import __version__, BRIDGE_MANIFEST, BRIDGE_RELEASE, GITHUB_REPO
from mathbank import github_updates as gh
from mathbank.paths import PROJECT_ROOT
from scripts.sign_release import sign

OWNER=GITHUB_REPO.split("/")[0]
CHUNK=8 * gh.BLOCK
TAG="v"+__version__
BRANCH="main"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def signed_parts(source, dest, kind, version, notes):
    parts=[]
    sha=hashlib.sha256()
    dest.mkdir(exist_ok=True,parents=True)
    with source.open("rb") as stream:
        for block in iter(lambda:stream.read(CHUNK if kind=='program' else 32*gh.BLOCK),b""):
            name=f"biobank-{kind}.zip.{len(parts)+1:03d}"
            sha.update(block)
            digest=hashlib.sha256(block).hexdigest()
            if not (dest/name).exists() or gh.loc._digest(dest/name)!=digest:
                (dest/name).write_bytes(block)
            parts.append(dict(name=name,bytes=len(block),sha256=digest))
    envelope=sign(dict(repo=GITHUB_REPO,schema=1,kind=kind,version=version,notes=notes,
                       parts=parts,sha256=sha.hexdigest(),bytes=source.stat().st_size))
    gh.validate(envelope,kind)
    name=gh.PROGRAM_DESCRIPTOR if kind=="program" and "+" not in version else f"biobank-{kind}.json"
    (dest/name).write_text(json.dumps(envelope,ensure_ascii=False),"utf8")
    return [dest/p["name"] for p in parts]+[dest/name]


def signed_program(source: Path, dest: Path, notes: str, *, bridge_target: Path | None = None):
    """Sign one archive. For 3.2.0 only, publish a second descriptor for legacy updaters."""
    from scripts.install_program import MANIFEST, PREFIX, LEGACY_PREFIX
    gh.numeric("program",__version__)
    require("+" not in __version__, "请按主版本.次版本.修订号填写程序版本")
    with zipfile.ZipFile(source) as package:
        manifest=json.loads(package.read(PREFIX+MANIFEST))
        require(manifest["app_version"]==__version__, "请核对程序清单版本")
        if __version__==BRIDGE_RELEASE:
            bridge_target=bridge_target or dest.parent/"installer.zip"
            require(source.resolve()!=bridge_target.resolve(), "请单独指定兼容安装包路径")
            bridge_target.parent.mkdir(exist_ok=True,parents=True)
            manifest["app_version"]=BRIDGE_MANIFEST
            with zipfile.ZipFile(bridge_target,"w",zipfile.ZIP_DEFLATED,compresslevel=5) as out:
                for member in package.infolist():
                    require(member.filename.startswith(PREFIX), "请核对安装包目录")
                    name=member.filename[len(PREFIX):]
                    raw=(json.dumps(manifest,ensure_ascii=False,indent=2).encode("utf8")
                         if name==MANIFEST else package.read(member))
                    info=zipfile.ZipInfo(LEGACY_PREFIX+name, member.date_time)
                    out.writestr(info,raw,zipfile.ZIP_DEFLATED,compresslevel=5)
            source=bridge_target

    assets=signed_parts(source,dest,"program",__version__,notes)
    if __version__==BRIDGE_RELEASE:
        payload=json.loads(assets[-1].read_text("utf8"))["payload"]
        legacy=sign(dict(payload,version=BRIDGE_MANIFEST))
        gh.validate(legacy,"program")
        old_descriptor=dest/"biobank-program.json"
        old_descriptor.write_text(json.dumps(legacy,ensure_ascii=False),"utf8")
        assets.append(old_descriptor)
    return assets


def inspect_files(program, data=None):
    from scripts.release_overlay import _verify_files, _load_manifest
    raw,entries,_=_load_manifest(PROJECT_ROOT/"RELEASE-MANIFEST.json","windows-x64","BioBank")
    _verify_files(PROJECT_ROOT,entries)
    prefix="BioBank/"
    with zipfile.ZipFile(program) as z:
        require(set(z.namelist())=={prefix+n for n in [*entries,"RELEASE-MANIFEST.json"]} and
                z.read(prefix+"RELEASE-MANIFEST.json")==raw,"请使用当前版本的发行压缩包")
        for name,(size,h) in entries.items():
            require(hashlib.sha256(z.read(prefix+name)).hexdigest()==h,"请核对发行程序 "+name)
    files=[name for name in entries if not name.startswith("python/")]
    if data is None:
        return files
    with zipfile.ZipFile(data) as z:
        from mathbank.backup import database_member
        member=database_member(z.namelist())
        require([n for n in z.namelist() if n.startswith("database/")]==[member],"请使用经过清理的题库快照")
        for name in z.namelist():
            require(name.startswith(("uploads/","metadata/","database/","sources/")) or
                    name in ("manifest.json","recovery.json","content_sources.json","CONTENT_SOURCES.txt"), "请核对题库文件 " + name)
            require("teaching.db" not in name and "preferences.json" not in name, "请排除个人资料")
        import sqlite3
        from contextlib import closing
        with tempfile.TemporaryDirectory() as temp:
            db=Path(z.extract(member,temp))
            with closing(sqlite3.connect(db.as_uri()+"?mode=ro",uri=True)) as c:
                for t in ("papers","paper_questions","document_import_receipts","library_import_receipts"):
                    require(c.execute("SELECT count(*) FROM "+t).fetchone()==(0,), "请先清理个人组卷和导入日志")
                require(not c.execute("select name from sqlite_master where name in ('students','exam_results','campus_counter')").fetchall(),"请先清理本机数据")
    return files


class Owner(gh.GitHub):
    def write(self, path, payload, method="POST", upload=False):
        target=("https://uploads.github.com" if upload else gh.API)+path
        require(path.startswith(gh.BASE+"/") or path=="/user/repos","请核对目标仓库")
        body=payload if upload else json.dumps(payload,ensure_ascii=False).encode("utf8")
        req=urllib.request.Request(target,data=body,method=method,headers={"User-Agent":"BioBank-Private-Publisher",
            "Accept":"application/vnd.github+json","Content-Type":"application/octet-stream" if upload else "application/json"})
        req.add_unredirected_header("Authorization","Bearer "+self.token)
        try:
            with self.opener.open(req,timeout=480 if upload else 60) as res:
                return json.loads(res.read()) if res.status!=204 else {}
        except urllib.error.HTTPError as exc:
            raise RuntimeError("GitHub 写入返回 "+str(exc.code)) from None

    def private(self):
        me=self.read("/user")
        require(me["id"]==gh.REPO_ID and me["login"]==OWNER,"请用项目所有者账户登录")
        try:
            repo=self.verify_repo()
        except gh.UpdateError as err:
            if "404" not in str(err):
                raise
            self.write("/user/repos",dict(name=GITHUB_REPO.split("/")[1],private=True,auto_init=False,
                       description="BioBank 生物竞赛题库与本机教学管理工具"))
            repo=self.verify_repo()
        require(repo["owner"]["type"]=="User" and not repo["fork"] and repo["permissions"]["admin"],
                "请核对个人私有仓库的管理权限")
        require(all(p["id"]==gh.REPO_ID for p in self.read(gh.BASE+"/collaborators")),
                "此项目要求仅仓库所有者可见，请核对协作者")
        require(not self.read(gh.BASE+"/invitations"),"请核对私有仓库的成员邀请")
        return repo


def upload_source(client, files, work):
    git=work/"source"
    git.mkdir(exist_ok=True,parents=True)
    def cmd(*args):
        return subprocess.run(["git",*args],cwd=git,check=True,capture_output=True,text=True,encoding="utf8",
                 env=dict(os.environ,GIT_TERMINAL_PROMPT="0",GCM_INTERACTIVE="never")).stdout.strip()
    if not (git/".git").exists():
        cmd("init","-b",BRANCH)
        cmd("config","user.name",OWNER)
        cmd("config","user.email",str(gh.REPO_ID)+"+"+OWNER+"@users.noreply.github.com")
        cmd("config","core.autocrlf","false")
        cmd("remote","add","origin","https://github.com/"+GITHUB_REPO+".git")
    require(cmd("remote","get-url","origin")=="https://github.com/"+GITHUB_REPO+".git","请核对 Git 远端")
    copy_source(files,git)
    cmd("add","-A")
    names=set(cmd("-c","core.quotePath=false","ls-files","-z").strip("\0").split("\0"))
    require(names==set(files)|{".gitignore"},"请核对暂存区和程序白名单")
    if cmd("status","--porcelain"):
        cmd("commit","-m","BioBank "+__version__)
    sha=cmd("rev-parse","HEAD")
    repo=client.private()
    heads=client.read(gh.BASE+"/branches") if repo.get('size',0)>0 else []
    remote=next((b["commit"]["sha"] for b in heads if b["name"]==BRANCH),None)
    if remote!=sha:
        if heads:
            require(remote and cmd("rev-list",BRANCH).splitlines().count(remote)==1,
                    "仓库已有其他提交，请先合并远端变更")
        import base64
        header=base64.b64encode(("x-access-token:"+client.token).encode()).decode()
        env=dict(os.environ,GIT_TERMINAL_PROMPT="0",GIT_CONFIG_COUNT="1",
                 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader",GIT_CONFIG_VALUE_0="AUTHORIZATION: basic "+header)
        subprocess.run(["git","-c","credential.helper=","push","origin",BRANCH],cwd=git,
                       env=env,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    require(client.read(gh.BASE+"/git/ref/heads/"+BRANCH)["object"]["sha"]==sha,"请核对上传提交")
    return sha


def copy_source(names, folder):
    import shutil
    for name in names:
        dest=folder/name
        require(dest.resolve().is_relative_to(folder.resolve()),"请核对源码目录")
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(PROJECT_ROOT/name,dest)
    (folder/".gitignore").write_text(
      "/.system_generated/\n/data_backup/\n/static/uploads/\n/static/test_uploads/\n/python/\n/venv/\n.env\n"
      "*.db*\n*.dpapi\n*.pem\n*.key\n__pycache__/\n*.pyc\n/preferences.json\n/RELEASE-MANIFEST.json\n","utf8")


def publish(client,sha,assets,tag):
    repo=client.private()
    existing=next((r for r in client.read(gh.BASE+"/releases?per_page=100") if r["tag_name"]==tag),None)
    if existing:
        release=existing
        if not existing["draft"]:
            require(client.read(gh.BASE+"/commits/"+tag)["sha"]==sha,"请使用新版本号发布更新")
            return existing
        require(release["target_commitish"]==sha,"草稿对应其他提交，请先核对版本号")
    else:
        release=client.write(gh.BASE+"/releases",dict(tag_name=tag,target_commitish=sha,name="BioBank "+__version__,
              draft=True,prerelease=False,body="请使用系统设置中的 GitHub 更新功能。程序和题库分开下载，下载完成后重启应用。"))
    path=gh.BASE+"/releases/"+str(release["id"])
    def upload(f):
        digest="sha256:"+gh.loc._digest(f)
        upload_path=path+"/assets?name="+f.name
        for attempt in range(5):
            try:
                seen=next((item for item in client.read(path+"/assets?per_page=100") if item["name"]==f.name),None)
                if not seen:
                    seen=client.write(upload_path,f.read_bytes(),upload=True)
                if seen.get("digest")==digest and seen["size"]==f.stat().st_size:
                    print(f.name,seen["size"],"OK",flush=True)
                    return
                if seen["state"]=="starter" and not seen.get("digest") and attempt>=2:
                    client.write(gh.BASE+"/releases/assets/"+str(seen["id"]),{},method="DELETE")
                else:
                    raise ValueError("发布草稿内已有同名的其他文件，请核对 "+f.name)
            except (RuntimeError,OSError,gh.UpdateError):
                time.sleep(1+attempt*2)
        raise RuntimeError("请重试发布分卷 "+f.name)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(upload,assets))
    client.private()
    remote=client.read(path+"/assets?per_page=100")
    require({i["name"] for i in remote}=={f.name for f in assets},"请核对发布草稿的分卷列表")
    return client.write(path,{"draft":False},method="PATCH")


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--program",type=Path,required=True)
    parser.add_argument("--data",type=Path)
    parser.add_argument("--data-version")
    parser.add_argument("--notes",default="更新 BioBank 软件。")
    parser.add_argument("--work",type=Path,required=True)
    parser.add_argument("--publish",action="store_true")
    args=parser.parse_args()
    if bool(args.data)!=bool(args.data_version):
        parser.error("发布题库时请同时指定 --data 和 --data-version")
    files=inspect_files(args.program,args.data)
    dest=args.work/"assets"
    assets=signed_program(args.program,dest,args.notes)
    versions={"program":__version__}
    if args.data:
        assets+=signed_parts(args.data,dest,"data",args.data_version,"覆盖当前题库与原卷。保留本机个人组卷、成绩、草稿和设置。")
        versions["data"]=args.data_version
    print("已校验",len(files),"个程序文件，已签名",len(assets),"个版本文件",flush=True)
    if args.publish:
        client=Owner()
        sha=upload_source(client,files,args.work)
        release=publish(client,sha,assets,TAG)
        client.private()
        found=gh.discover(client)
        for kind,ver in versions.items():
            require(found[kind]["envelope"]["payload"]["version"]==ver,"请核对远端更新版本")
        print("私有仓库已验证",sha,release["html_url"])


if __name__=="__main__":
    main()
