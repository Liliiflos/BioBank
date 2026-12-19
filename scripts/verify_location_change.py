"""Exercise the native-picker endpoint, durable intent and real session transitions."""
from pathlib import Path
import json
import os
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from mathbank import data_location as loc, paths
from scripts.verify_data_location import fixture


class ChangeTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.project, self.target = base/"BioBank", base/"另一个 目录"
        fixture(self.project)
        env = patch.dict(os.environ, LOCALAPPDATA=str(base/"local"), MATHBANK_LAUNCH_ID="unit")
        env.start()
        self.addCleanup(env.stop)
        self.session = loc.DataSession(self.project).start()
        self.session.ready()
        self.addCleanup(self.session.close)
        self.active = self.session.active
        loc._replace(self.project/".system_generated/server-state.json", {"launch_id":"unit"})
        app = FastAPI()
        with patch.multiple(paths, DATA_ROOT=self.active, PROJECT_ROOT=self.project):
            loc.register(app, self.session)
        self.change = next(r.endpoint for r in app.routes if r.path=="/api/storage/change")

    def test_auto_restart_and_persistence(self):
        self.target.mkdir()
        with patch.object(loc,"choose_directory",return_value=str(self.target)), patch("subprocess.Popen") as run:
            reply = self.change(dict(browse=True,instance="unit"))
            self.assertTrue(reply["restarting"])
            self.assertEqual(reply["pending"]["path"],str(self.target))
            self.assertEqual(run.call_args.args[0][-2:],["--resume-location","unit"])
        self.session.close()
        for _ in range(2):
            active = loc.DataSession(self.project).start()
            self.addCleanup(active.close)
            active.ready()
            self.assertEqual(active.active,self.target)
            self.assertEqual(loc._counts(active.active)["questions"],1)
            self.assertFalse(loc.local_state(self.project).get("pending"))
            active.close()

    def test_cancel_and_reject_stale_tab(self):
        before = loc.local_state(self.project)
        with patch.object(loc,"choose_directory",return_value="") as choose:
            with self.assertRaises(HTTPException):
                self.change(dict(browse=True,instance="previous"))
            self.assertTrue(self.change(dict(browse=True,instance="unit"))["cancelled"])
            choose.assert_called_once()
        self.assertEqual(loc.local_state(self.project),before)

    def test_validation_error_persists_until_valid_choice(self):
        self.target.mkdir()
        file = self.target/"notes.txt"
        file.write_bytes(b"keep")
        response = self.change(dict(path=str(self.target),instance="unit"))
        self.assertEqual(response.status_code,409)
        state = loc.local_state(self.project)
        self.assertEqual(state["attempted"],str(self.target))
        self.assertEqual(state["error"],json.loads(response.body)["detail"])
        self.assertEqual(file.read_bytes(),b"keep")
        self.assertFalse(state.get("pending"))
        same = self.change(dict(path=str(self.active),instance="unit"))
        self.assertEqual(same["plan"]["mode"],"current")
        self.assertFalse(same["error"])

    def test_confirm_running_copy(self):
        import shutil
        shutil.copytree(self.active,self.target)
        payload = dict(path=str(self.target),instance="unit")
        with patch("subprocess.Popen") as run:
            prompt = self.change(payload)
            self.assertEqual(prompt["confirmation"],"recover")
            self.assertFalse(loc.local_state(self.project).get("pending"))
            bad = self.change(dict(payload,recover=True))
            self.assertEqual(bad.status_code,409)
            run.assert_not_called()
            response = self.change(dict(payload,recover=True,revision=prompt["revision"]))
            self.assertTrue(response["restarting"])
            self.assertEqual(response["pending"]["mode"],"recover")
            run.assert_called_once()


if __name__=="__main__":
    unittest.main()
