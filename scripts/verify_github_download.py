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
        for invalid in ("3.2","v3.2.0","3.2.0.0","3.2.01","3.02.0","3.2.0+other.1","3.2.0-beta","3.2.0 "):
            with check.assertRaises(gh.UpdateError):
                gh.numeric("program",invalid)
        with patch.object(gh,"__version__","3.2.0"):
            check.assertFalse(gh.available("program","3.2.0+biobank.0"))
            check.assertFalse(gh.available("program","3.1.1+biobank.20"))
            check.assertTrue(gh.available("program","3.2.1"))
            check.assertTrue(gh.available("program","3.10.0"))
            check.assertEqual(gh.numeric("data","2026.12.16.1"),(2026,12,16,1))
        repo = dict(private=True, visibility="private", full_name="Liliiflos/BioBank", owner={"id": 261884968})
        assets = []
        api = {gh.BASE: repo, gh.BASE + "/releases?per_page=30": [
            dict(draft=False, prerelease=False, assets=assets)]}
        for index, args in enumerate([("program", "99.1.0+biobank.1", PROGRAM), ("data", "2099.8.12.3", DATA)]):
            records = [(f"biobank-{args[0]}.json", json.dumps(fixture(*args)).encode())]
            records.extend((f"biobank-{args[0]}.zip.{i:03d}", b) for i, b in enumerate(BLOCKS, 1))
            for aid, (name, raw) in enumerate(records, 10 + index * 10):
                assets.append(dict(name=name, id=aid, state="uploaded", size=len(raw)))
                api[gh._asset_path(aid)] = raw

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
            for change in [dict(private=False), dict(owner={"id": 0}), dict(full_name="other/repo")]:
                with patch.dict(repo, change), check.assertRaises(gh.UpdateError):
                    gh.check()
            partial=io.BytesIO(BLOCKS[0][:2])
            one=fixture("program","99.1.0+biobank.1",PROGRAM)["payload"]["parts"][0]
            stream=Mock()
            stream.get.side_effect=[EOFError(), get(gh._asset_path(11),binary=True,byte_range=(2,len(BLOCKS[0])-1))]
            gh._receive(stream,11,one,partial,0,lambda n:None)
            check.assertEqual(partial.getvalue(),BLOCKS[0])
            check.assertEqual(stream.get.call_args.kwargs["byte_range"],(2,len(BLOCKS[0])-1))
            descriptor = gh._asset_path(10)
            invalid = dict(json.loads(api[descriptor]), signature=DATA)
            with patch.dict(api, {descriptor: json.dumps(invalid).encode()}), check.assertRaises(gh.UpdateError):
                gh.check()
            check.assertFalse(gh._read("catalog"))
            check.assertTrue(gh.check()["program"]["available"])
            check.assertEqual(gh.status()["program"]["latest"], "99.1.0")
            assets.append(dict(name=gh.PROGRAM_DESCRIPTOR,id=99,state="uploaded",size=len(api[descriptor])))
            with patch.dict(api, {gh._asset_path(99):api[descriptor],descriptor:json.dumps(invalid).encode()}):
                check.assertTrue(gh.check()["program"]["available"])
            assets.pop()
            with patch.dict(api, {gh._asset_path(12): b"wrong"}):
                prepare(expected="error")
                check.assertFalse(gh._read("pending"))
            prepare()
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
    print("离线验证通过，覆盖私有仓库身份、分卷、签名、取消、重启校验及两个模拟安装入口。")
