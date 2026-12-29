"""Offline contract test. Run python -B -m scripts.verify_github_download."""
import base64
from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
from unittest import TestCase
from unittest.mock import Mock, patch


# Public modulus and two signatures from an ephemeral RSA-3072 test key.
PUBLIC = (
    "jO0/FJp4UkvqteGmIceCgusRneJMpj71nTuIs2us2PdpzSvkiXFU+VRKDbGCcKdndSoM0Ble30J3gXJ83/8H+P6UlsSqVViU"
    "MDgD6hkY41ZPOMqpkF0xAeIeJBDuNzm5LbO0VfLlVIn5EMett+nngn7Tak96wu64TnrUgrBUZ5z09Wr0b3LdaZwytlXTGITR"
    "hEtXA3qaXWprytI41XUa3AzKUUcMLaeUpkMr0WcZHTXqQKxPQH24itbSEBQGKtZZ1iU8dHGmzpejXOzd7SDO7Yt2FJvNI2bd"
    "h3uw0bYhoFTBGhrQFHUb/aBZwlC2+DoOhBZVaneqbftgB00HkVoMLzOUPfER4pOiuf7MCxufayFjgM2Gz/P+mYVgJbH/XQvM"
    "e6FofhxGbw8ayW05BchTudugo7iuZn/3zYYDHs1QAy+r7DbQST8locbWdRBFNkNPoIEAt9Rx3va3g1qhIGnCvzVqgTFbr2I5"
    "7bm+BaPZ1M+poGCSG3GL+4KxdGpUhMkZ"
)
PROGRAM = (
    "V7NtYWDlqNHszoREyJXDKGjGAAfFHFaVZO0cisNkSUVTqUZST5mphj2gZd1T3Y0rETuh9UhTMMr5lwuEz4zvUlfCxzVXz/pi"
    "0bB+VtfUJWty3aCo0jf+wE8y6IsUMJ6rsychme2osDnwFjBidqVRzq8ch0bgSDoDnO2ZB/HVVj7Qc6EyKLURd22mRDrVyFPt"
    "gms9QNNm5Doe+c8yZ9OQztRvPGVjUgRjRiZubJbkOHcw6IfyaXwviVzRMsBb5v6vmYyhzO+2mJ6a/vIXyzSaVZl91LWnxWke"
    "jMBvltyumeiGe36DWjYIFcrWLZ1esHBsZueoTXzLR5IernSijY/A+YXRdtowHlowcgtn5moWq8Y1rpKAmNfqF2z0Wc/eUaZu"
    "LRKT4KJBibALdymOVznl5iW/UtkN2HmFxiojL2zUOCX1zcQP5Bln0fxzTL6xtM1wUX7VgXwQM+F/xJmYtK9h3qX2cgnUonhn"
    "acyCXf2RRFy7ElYNOSd6s2wOgkwycWHP"
)
DATA = (
    "Qy7bEmiQNyNXjywxclP36VdIh8SQJklJLJRr/iUKEJMWmrK63aqRnLbz1oEStSeB7qS32trJUTtTOJaB38/6LXoQO0I+ibiB"
    "G1bKYAcvOy3K24UGTJFw/OTUu23Ecda8JO4mvEBHTkPNiL/+M0Od0EqNGA801yI7rervn8YNDsZHuBtHlHYARKz52vF6lYTb"
    "r08rLVnpTEOfqSnr8hQB7tghuktPObLOb6/h8eEj9lfD/fXF89B/0jz79WmhTKjDaVbL9SkOuynnzPLrkmYfkOTgSJ9z+rzc"
    "MiAIaXZIaJUoqRq7awfA+p1yWOlpaVywzFxcYS7vx+Jit47IoYuWUHySAv4WsXkV6ZNXvoqEHgA4P7fQXjd05Tbdqg62f0x5"
    "m//00/0Hg7QrKzjQvAq/6EVL9jg18IQAe53qeGot9hF6HSjTw7Z0C8R+NdexOBILgRpHLz5925SVzHpQyd+aMkw8gRhSsiqy"
    "A+gp/zU8AU1GXNMA5FU47jSCtNq/okNb"
)
BLOCKS = (b"biobank", b"-test")
ZIP = b"".join(BLOCKS)


def fixture(kind, version, signature):
    parts = [dict(name=f"biobank-{kind}.zip.{i:03d}", bytes=len(b), sha256=hashlib.sha256(b).hexdigest())
             for i, b in enumerate(BLOCKS, 1)]
    payload = dict(repo="Liliiflos/BioBank", kind=kind, version=version, schema=1, notes="测试",
                   parts=parts, bytes=len(ZIP), sha256=hashlib.sha256(ZIP).hexdigest())
    return dict(payload=payload, signature=signature)


def verify_ranges(home):
    from mathbank import github_updates as gh
    samples=[bytes([i+61])*(2200+31*i) for i in range(8)]
    archive=home/"parallel.zip"
    # Leave a short final range, then corrupt a complete earlier range.
    archive.write_bytes(samples[0]+b"x"*len(samples[1])+samples[2][:117])
    parts=[dict(name=str(i),sha256=hashlib.sha256(s).hexdigest(),bytes=len(s)) for i,s in enumerate(samples)]
    requests=[]
    def serve(client,aid,part,target,offset,tell,**kw):
        target.seek(0,2)
        requests.append((aid,target.tell()))
        target.write(samples[aid][target.tell():])
        tell(len(samples[aid]))
    with patch.object(gh,"_receive",side_effect=serve):
        pair=dict(ids=list(range(8)),tag="v2099.01.01.1")
        gh._catalog_parts(None,pair,parts,archive,lambda n:None)
        assert sorted(requests)==[(1,0),(2,117)]+[(n,0) for n in range(3,8)]
        assert archive.read_bytes()==b"".join(samples)
        requests.clear()
        gh._catalog_parts(None,pair,parts,archive,lambda n:None)
        assert not requests


def verify(home):
    from mathbank import data_location as loc

    check = TestCase()
    root = home / "library"
    project = home / "app"
    (root / loc.IMAGES).mkdir(parents=True)
    for name in (loc.BANK, loc.TEACHING):
        (root / name).touch()
    loc._replace(project / loc.POINTER, dict(active=str(root), identity="test"))
    loc._replace(root / loc.MARKER, dict(format=loc.FORMAT, identity="test", status="ready",
                                         files=loc._stamp(root, current=True)))
    paths = NS(PROJECT_ROOT=project, DATA_ROOT=root, SYSTEM_GENERATED_DIR=project / ".system_generated")
    preview = Mock(return_value=dict(can_apply=True, blockers=[], warnings=[],
                                     changes=dict(added=2, changed=1, removed=0)))
    install, apply = Mock(return_value={}), Mock(return_value={"backup": "backup.zip"})
    fake = {"mathbank.paths": paths, "scripts.install_program": NS(install=install),
            "mathbank.release_data": NS(preview=preview, apply=apply),
            "mathbank.release_key": NS(MODULUS=int.from_bytes(base64.b64decode(PUBLIC), "big"))}
    with patch.dict(sys.modules, fake), patch.dict("os.environ", LOCALAPPDATA=str(home)), \
            patch("urllib.request.build_opener", side_effect=AssertionError), \
            patch("subprocess.run", side_effect=AssertionError):
        from mathbank import github_updates as gh
        from scripts.apply_update import apply_pending
        check.assertIs(gh.paths, paths)
        verify_ranges(home)
        for invalid in ("3.2","v3.2.0","3.2.0.0","3.2.01","3.02.0","3.2.0+other.1","3.2.0-beta","3.2.0 "):
            with check.assertRaises(gh.UpdateError):
                gh.numeric("program",invalid)
        with patch.object(gh,"__version__","3.2.0"):
            check.assertFalse(gh.available("program","3.2.0+biobank.0"))
            check.assertFalse(gh.available("program","3.1.1+biobank.20"))
            check.assertTrue(gh.available("program","3.2.1"))
            check.assertTrue(gh.available("program","3.10.0"))
            check.assertEqual(gh.numeric("data","2026.12.16.1"),(2026,12,16,1))
        repo = dict(private=False, visibility="public", full_name="Liliiflos/BioBank", owner={"id": 261884968})
        with patch.object(gh, "credential", side_effect=AssertionError), \
                patch.object(gh.urllib.request, "build_opener") as opened:
            anonymous = gh.GitHub()
            anonymous.get(gh.BASE)
            request = opened.return_value.open.call_args.args[0]
            check.assertEqual(request.full_url, "https://api.github.com/repos/Liliiflos/BioBank")
            check.assertFalse(request.has_header("Authorization"))
            issuer = gh.GitHub(token="test-publisher")
            issuer.get(gh.BASE)
            check.assertTrue(opened.return_value.open.call_args.args[0].has_header("Authorization"))
            issuer.get(gh._release_path("v3.4.0","biobank-data.zip.001"), binary=True, byte_range=(123,456))
            request = opened.return_value.open.call_args.args[0]
            check.assertEqual(request.full_url, "https://github.com/Liliiflos/BioBank/releases/download/v3.4.0/biobank-data.zip.001")
            check.assertFalse(request.has_header("Authorization"))
            check.assertEqual(request.get_header("Range"), "bytes=123-456")
            for url in ("https://example.org/file", gh.DOWNLOAD + "../biobank-program.json",
                        gh.DOWNLOAD+"v1/name.exe", "//github.com/other/repo"):
                with check.assertRaises(gh.UpdateError):
                    anonymous.get(url, binary=True)
        assets = []
        tag = "v99.1.0"
        paths_by_id = {}
        api = {gh.BASE: repo, gh.BASE + "/releases?per_page=30": [
            dict(draft=False, prerelease=False, tag_name=tag, assets=assets)]}
        for index, args in enumerate([("program", "99.1.0+biobank.1", PROGRAM), ("data", "2099.8.12.3", DATA)]):
            records = [(f"biobank-{args[0]}.json", json.dumps(fixture(*args)).encode())]
            records.extend((f"biobank-{args[0]}.zip.{i:03d}", b) for i, b in enumerate(BLOCKS, 1))
            for aid, (name, raw) in enumerate(records, 10 + index * 10):
                assets.append(dict(name=name, id=aid, state="uploaded", size=len(raw)))
                paths_by_id[aid] = gh._release_path(tag, name)
                api[paths_by_id[aid]] = raw

        def get(path, *, binary=False,byte_range=None):
            value = api[path]
            check.assertEqual(binary, isinstance(value, bytes))
            if byte_range is not None:
                start,end=byte_range
                body=io.BytesIO(value[start:end+1])
                body.status=206
                body.headers={"Content-Range":f"bytes {start}-{end}/{len(value)}"}
                return body
            return io.BytesIO(value if binary else json.dumps(value).encode())

        jobs = []

        def prepare(kind="program", expected="ready"):
            version = gh.status()[kind]["latest"]
            task = gh.prepare(dict(kind=kind, version=version))["task"]
            check.assertEqual(task["status"], "downloading")
            with check.assertRaises(gh.UpdateError):
                gh.cancel()
            jobs.pop()()
            task = gh.status()["task"]
            check.assertEqual(task["status"], expected, task)
            if expected == "ready":
                check.assertEqual(task["done"], len(ZIP))
                check.assertEqual(archive.read_bytes(), ZIP)

        archive = gh.directory() / "download.zip"
        with patch.object(gh, "credential", side_effect=AssertionError), \
                patch.object(gh.GitHub, "__init__", return_value=None), \
                patch.object(gh.GitHub, "get", side_effect=get), patch.object(gh.time, "sleep"), \
                patch.object(gh.threading, "Thread", lambda target, args, **kw:
                             NS(start=lambda: jobs.append(lambda: target(*args)))):
            for change in [dict(private=True), dict(visibility="private"), dict(owner={"id": 0}), dict(full_name="other/repo")]:
                with patch.dict(repo, change), check.assertRaises(gh.UpdateError):
                    gh.check()
            partial=io.BytesIO(BLOCKS[0][:2])
            one=fixture("program","99.1.0+biobank.1",PROGRAM)["payload"]["parts"][0]
            stream=Mock()
            stream.get.side_effect=[EOFError(), get(paths_by_id[11],binary=True,byte_range=(2,len(BLOCKS[0])-1))]
            gh._receive(stream,11,one,partial,0,lambda n:None,tag=tag)
            check.assertEqual(partial.getvalue(),BLOCKS[0])
            check.assertEqual(stream.get.call_args.args[0],paths_by_id[11])
            check.assertEqual(stream.get.call_args.kwargs["byte_range"],(2,len(BLOCKS[0])-1))
            descriptor = paths_by_id[10]
            invalid = dict(json.loads(api[descriptor]), signature=DATA)
            with patch.dict(api, {descriptor: json.dumps(invalid).encode()}), check.assertRaises(gh.UpdateError):
                gh.check()
            check.assertFalse(gh._read("catalog"))
            check.assertTrue(gh.check()["program"]["available"])
            check.assertEqual(gh.status()["program"]["latest"], "99.1.0")
            check.assertEqual(gh.status()["auth"], "已验证公开仓库")
            releases = gh.BASE + "/releases?per_page=30"
            with patch.dict(api, {releases: [dict(draft=True)] * 30, releases+"&page=2": api[releases]}):
                check.assertEqual(gh.discover(gh.GitHub())["data"]["tag"],tag)
            # Anonymous API quota exhausted on a shared internet connection.
            page = ('<head><meta name="octolytics-dimension-user_id" content="261884968">'
                    '<meta name="octolytics-dimension-repository_nwo" content="Liliiflos/BioBank">'
                    '<meta name="octolytics-dimension-repository_public" content="true"></head>'
                    '<section data-release-anchor="release-v100">Pre-release'
                    f'<include-fragment src="{gh.RELEASES}/expanded_assets/v100"></include-fragment></section>'
                    f'<section data-release-anchor="release-{tag}">'
                    f'<include-fragment src="{gh.RELEASES}/expanded_assets/{tag}"></include-fragment></section>')
            listing = "".join(f'<a href="{url.partition("github.com")[2]}"></a>' for url in paths_by_id.values())
            fallback = gh.GitHub()
            fallback.token = None
            normal_read = fallback.read
            def limited(path, **kwargs):
                if path == gh.BASE:
                    raise gh._RateLimited("limit")
                return normal_read(path, **kwargs)
            with patch.object(fallback, "read", side_effect=limited):
                for changed in [page.replace("261884968","0"), page.replace("Liliiflos/", "Other/"),
                                page.replace('content="true"', 'content="false"')]:
                    with patch.object(fallback, "_html",return_value=changed), check.assertRaises(gh.UpdateError):
                        gh.discover(fallback)
                with patch.object(fallback, "_html",side_effect=[page, listing]):
                    found = gh.discover(fallback)
                    check.assertEqual(set(found), {"program", "data"})
                    check.assertEqual(found["program"]["envelope"]["signature"], PROGRAM)
                    check.assertEqual(found["data"]["envelope"]["signature"], DATA)
            assets.append(dict(name=gh.PROGRAM_DESCRIPTOR,id=99,state="uploaded",size=len(api[descriptor])))
            with patch.dict(api, {gh._release_path(tag,gh.PROGRAM_DESCRIPTOR):api[descriptor],descriptor:json.dumps(invalid).encode()}):
                check.assertTrue(gh.check()["program"]["available"])
            assets.pop()
            catalog = gh._read("catalog")
            catalog["program"].pop("tag")
            gh._save("catalog",catalog)
            with patch.dict(api, {paths_by_id[12]: b"wrong"}):
                prepare(expected="error")
                check.assertFalse(gh._read("pending"))
            prepare()
            gh.check()
            check.assertIsNone(gh.cancel()["task"])
            check.assertFalse(archive.exists() or gh._read("pending"))
            apply_pending()
            for change in ("signature", "archive", "library"):
                prepare()
                pending = gh._read("pending")
                if change == "signature":
                    pending["envelope"]["payload"]["notes"] = "changed"
                    gh._save("pending", pending)
                elif change == "archive":
                    archive.write_bytes(b"!" * len(ZIP))
                else:
                    gh._save("pending", dict(pending, identity="other"))
                apply_pending()
                check.assertEqual(gh.status()["task"]["status"], "error")
                check.assertFalse(archive.exists() or gh._read("pending"))
            install.assert_not_called()
            prepare()
            apply_pending()
            install.assert_called_once_with(project, archive, "99.1.0+biobank.1")
            check.assertEqual(gh.status()["task"]["status"], "applied")
            check.assertEqual(gh.status()["task"]["version"],"99.1.0")
            check.assertNotIn("+biobank.",gh.status()["task"]["message"])
            with patch.object(gh, "__version__", "100.0.0"):
                state = gh.status()
                check.assertIsNone(state["task"])
                check.assertTrue(state["program"]["stale"])
                check.assertEqual(state["program"]["current"], "100.0.0")
                check.assertEqual(state["program"]["latest"], "")
                check.assertEqual(state["program"]["notes"], "")
                check.assertFalse(state["program"]["available"])
                check.assertTrue(state["data"]["available"])
                check.assertEqual(state["data"]["latest"], "2099.8.12.3")
            prepare("data")
            preview.assert_called_once_with(archive)
            apply_pending()
            apply.assert_called_once_with(archive,version="2099.8.12.3")
            check.assertEqual(gh.status()["task"]["status"],"applied")
            (gh.directory()/"pending.json").write_bytes(b"{")
            apply_pending()
            check.assertEqual(gh.status()["task"]["status"],"error")
            check.assertFalse(archive.exists() or gh._read("pending"))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()):
        verify(Path(tmp).resolve())
    print("离线验证通过，覆盖免登录、仓库身份、公开分卷直链、续传、签名、取消、重启校验及两个模拟安装入口。")
