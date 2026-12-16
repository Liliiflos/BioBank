"""Run under the launcher lock, before the application opens either database."""
from mathbank import github_updates as gh, data_location as loc, paths


def apply_pending():
    kind="program"
    version=""
    archive=gh.directory()/"download.zip"
    try:
        if not (gh.directory()/"pending.json").exists():
            return
        pending=gh._read("pending")
        kind=pending.get("kind")
        data=gh.validate(pending["envelope"],kind)
        version=data["version"]
        gh._require(gh.available(kind,version), "当前版本已包含本次更新。")
        gh._require(not loc.local_state(paths.PROJECT_ROOT).get("pending") and
                    gh.identity()==pending["identity"],"数据文件夹已切换，请重新检查更新。")
        gh._require(not loc._link(archive) and archive.stat().st_size==data["bytes"] and
                    loc._digest(archive)==data["sha256"], "更新包文件已变化，请重新下载。")
        if kind=="program":
            from scripts.install_program import install
            result=install(paths.PROJECT_ROOT,archive,version)
        else:
            from mathbank.release_data import apply
            result=apply(archive,version=version)
        message=("软件" if kind=="program" else "题库")+"已更新至 "+version
        if result.get("backup"):
            message+="。更新前备份位于 "+str(result["backup"])
        gh.notify(kind,version,"applied",message)
    except Exception as exc:
        message=str(exc) if isinstance(exc,(gh.UpdateError,RuntimeError)) else "请核对文件完整性、磁盘空间和版本信息后重试。"
        gh.notify(kind if kind in gh.KINDS else "program",version,"error","更新已暂停。"+message)
    (gh.directory()/"pending.json").unlink(missing_ok=True)
    archive.unlink(missing_ok=True)
    (gh.directory()/"partial.json").unlink(missing_ok=True)
    print(message,flush=True)


if __name__=="__main__":
    apply_pending()
