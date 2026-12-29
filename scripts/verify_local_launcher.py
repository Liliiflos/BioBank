"""Regression checks for startup, repeated launches and directory handoff."""
from contextlib import ExitStack
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from mathbank import data_location as location
from scripts import local_launcher as launcher


class LauncherTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.state = self.root / ".system_generated"
        stack.enter_context(patch.dict(os.environ, MATHBANK_PORT="19222",
                                       MATHBANK_PORTABLE_RUNTIME="1", MATHBANK_NO_BROWSER="1"))
        for key in ("PORT", "BASE_URL", "ACTIVE_ROOT", "UNVERIFIED_PORTS"):
            original = getattr(launcher, key)
            stack.enter_context(patch.object(launcher, key, set() if isinstance(original, set) else original))
        for key in ("open_browser", "runtime_is_busy", "port_in_use", "read_json",
                    "_check_startup_storage", "ensure_dependencies", "run_checked", "start_server",
                    "_finish_pending_session", "_wait_for_close", "prepare_python"):
            setattr(self, key, stack.enter_context(patch.object(launcher, key)))
        self.prepare_python.return_value = (self.root / "python.exe", None)
        self.runtime_is_busy.return_value = False
        self.port_in_use.return_value = False
        self.read_json.side_effect = OSError("unused")
        self.recover = stack.enter_context(patch("scripts.install_program.recover"))

    def test_portable_server_checks_dependencies_before_loading_app(self):
        launcher.run_launcher(self.root)
        self._check_startup_storage.assert_called_once_with(self.root)
        self.ensure_dependencies.assert_not_called()
        self.start_server.assert_called_once()
        self.assertIn(launcher.IMPORT_CHECK, launcher.PORTABLE_SERVER)
        self.assertLess(launcher.PORTABLE_SERVER.index(launcher.IMPORT_CHECK),
                        launcher.PORTABLE_SERVER.index("uvicorn.main()"))

    def test_update_and_source_install_keep_their_preflight(self):
        for source in (False, True):
            with self.subTest(source=source):
                state = self.state / "updates" / "pending.json"
                if source:
                    state.unlink()
                    os.environ.pop("MATHBANK_PORTABLE_RUNTIME")
                else:
                    state.parent.mkdir(parents=True)
                    state.write_text("{}")
                self.ensure_dependencies.reset_mock()
                self.run_checked.reset_mock()
                launcher.run_launcher(self.root)
                self.ensure_dependencies.assert_called_once()
                self.assertEqual(self.run_checked.call_count, int(not source))

    def test_write_failure_stops_before_start(self):
        self._check_startup_storage.side_effect = launcher.LauncherError("write")
        with self.assertRaises(launcher.LauncherError):
            launcher.run_launcher(self.root)
        self.start_server.assert_not_called()
        self.recover.assert_not_called()

    def test_occupied_fixed_port_preserves_other_service(self):
        self.port_in_use.return_value = True
        with self.assertRaises(launcher.LauncherError):
            launcher.run_launcher(self.root)
        self.start_server.assert_not_called()
        self._finish_pending_session.assert_not_called()

    def matching_service(self):
        self.port_in_use.return_value = True
        identity = dict(project_instance_id=launcher.project_instance_id(self.root),
                        server_instance_id="123")
        self.read_json.side_effect = [dict(identity, repo=launcher.REPOSITORY), dict(identity, ready=True)]

    def test_second_launch_reuses_matching_service(self):
        self.matching_service()
        launcher.run_launcher(self.root)
        self.open_browser.assert_called_once()
        self.start_server.assert_not_called()
        self.ensure_dependencies.assert_not_called()

    def old_service(self, version="3.6.2"):
        self.port_in_use.return_value = True
        service = dict(repo=launcher.REPOSITORY, current_version=version,
                       project_instance_id=launcher.project_instance_id(self.root),
                       server_instance_id="aaa", ready=True)
        self.read_json.side_effect = lambda route: service
        return service

    def test_upgrade_waits_for_owner_confirmation(self):
        self.old_service()
        with patch.object(launcher, "_stop_owned_session") as stop:
            launcher.run_launcher(self.root)
        stop.assert_not_called()
        self.open_browser.assert_called_once()
        self.start_server.assert_not_called()

    def test_upgrade_gracefully_hands_off_only_confirmed_session(self):
        self.old_service()
        self._wait_for_close.side_effect = lambda root: setattr(self.port_in_use, "return_value", False)
        with patch.object(launcher, "_confirm_upgrade_handoff", return_value=True) as confirm, \
                patch.object(launcher, "_stop_owned_session") as stop:
            launcher.run_launcher(self.root)
        confirm.assert_called_once_with("3.6.2")
        stop.assert_called_once_with(self.root, "aaa", upgrading=True)
        self._wait_for_close.assert_called_once_with(self.root)
        self.start_server.assert_called_once()

    def test_upgrade_rechecks_session_and_token(self):
        service = self.old_service()
        launcher.ACTIVE_ROOT = self.root
        with patch.object(launcher, "_legacy_service_matches", return_value=False) as authenticate, \
                self.assertRaises(launcher.LauncherError):
            launcher._stop_owned_session(self.root, "aaa", upgrading=True)
        authenticate.assert_called_once_with(service)
        with patch.object(launcher, "_legacy_service_matches", return_value=True) as authenticate, \
                self.assertRaises(launcher.LauncherError):
            launcher._stop_owned_session(self.root, "different", upgrading=True)
        authenticate.assert_not_called()

    def test_authentication_handles_large_drafts(self):
        launcher.ACTIVE_ROOT = self.root
        self.runtime_is_busy.return_value = True
        self.state.mkdir()
        session = "a" * 32
        token = "b" * 48
        (self.state / "server-state.json").write_text(json.dumps({"launch_id": session}))
        (self.state / "local_token").write_text(token)
        body = f'<head><script>window.__localToken = "{token}";</script>'.encode() + b"x" * 2**21
        with patch.object(launcher.urllib.request, "build_opener") as opener:
            opener.return_value.open.return_value = BytesIO(body)
            self.assertTrue(launcher._legacy_service_matches(dict(server_instance_id=session)))
            (self.state / "local_token").write_text("c" * 48)
            opener.return_value.open.return_value = BytesIO(body)
            self.assertFalse(launcher._legacy_service_matches(dict(server_instance_id=session)))

    def test_upgrades_skip_current_newer_or_unrelated_servers(self):
        launcher.ACTIVE_ROOT = self.root
        for version in (launcher.__version__, "99.0.0", "test"):
            self.assertFalse(launcher._older_service(self.old_service(version)))
        service = self.old_service("3.6.2+biobank.1")
        self.assertTrue(launcher._older_service(service))
        self.assertFalse(launcher._older_service(dict(service, project_instance_id="other")))
        self.assertFalse(launcher._older_service(dict(service, repo="other")))

    def test_legacy_ownership_requires_an_authenticated_service(self):
        self.port_in_use.return_value = True
        self.read_json.side_effect = lambda route: dict(repo="JudgePeach/math-question-bank")
        with self.assertRaises(launcher.LauncherError):
            launcher.run_launcher(self.root)
        self.open_browser.assert_not_called()
        self.start_server.assert_not_called()

    def test_restart_finishes_existing_session_first(self):
        self.matching_service()
        location._replace(self.root / location.POINTER, {
            "active": str(self.root), "identity": "local", "pending": {"path": str(self.root / "other")}
        })
        def closed():
            self.port_in_use.return_value = False
        self._wait_for_close.side_effect = lambda root: closed()
        launcher.run_launcher(self.root, resume="123")
        self._finish_pending_session.assert_called_once_with(self.root, "123")
        self._wait_for_close.assert_called_once()
        self.start_server.assert_called_once()

    def test_fast_probe_requires_current_launch_id(self):
        self.read_json.side_effect = [TimeoutError(), dict(ready=True, server_instance_id="previous"),
                                     dict(ready=True, server_instance_id="current")]
        child = Mock()
        child.poll.return_value = None
        with patch.object(launcher.time, "sleep"):
            self.assertEqual(launcher.wait_until_ready(child, "current"), (True, "ready"))
        self.assertEqual(self.read_json.call_count, 3)
        self.assertLess(self.read_json.call_args_list[0].kwargs["timeout"], 0.3)


if __name__ == "__main__":
    unittest.main()
