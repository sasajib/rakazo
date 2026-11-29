"""Offline test of ops/artifacts-backfill.py with a fake Rpc (no browser, no live stack)."""
import importlib.util
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load():
    spec = importlib.util.spec_from_file_location("artifacts_backfill", os.path.join(HERE, "artifacts-backfill.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeRpc:
    """Two pages of replies. Remembers every call; applies only when asked."""

    calls = []
    closed = 0
    fail = None
    lie = False

    def __init__(self, page=None):
        pass

    def call(self, path, payload):
        FakeRpc.calls.append((path, dict(payload)))
        if FakeRpc.fail:
            return {"status": FakeRpc.fail, "text": "boom", "json": None}
        apply = payload.get("apply") is True
        if payload.get("cursor") is None:
            body = {
                "applied": (not apply) if FakeRpc.lie else apply, "scanned": 100, "replies": 2,
                "attached": 2 if apply else 0, "linked": 1 if apply else 0,
                "reasons": {"denied_secret_name": 1, "not_found": 3},
                "items": [
                    {"messageId": "m1", "botId": "b1", "createdAt": "2026-11-27T10:00:00.000Z",
                     "files": [{"name": "REPORT.md", "size": 2048, "linked": False}]},
                    {"messageId": "m2", "botId": "b1", "createdAt": "2026-11-26T09:00:00.000Z",
                     "files": [{"name": "logo.svg", "size": 900, "linked": False},
                               {"name": "episode.mp4", "size": 64 * 1024 * 1024, "linked": True}]},
                ],
                "nextCursor": "page-2",
            }
        else:
            body = {"applied": apply, "scanned": 40, "replies": 0, "attached": 0, "linked": 0,
                    "reasons": {"not_found": 2}, "items": [], "nextCursor": None}
        return {"status": 200, "text": "", "json": body}

    def close(self):
        FakeRpc.closed += 1


class BackfillTest(unittest.TestCase):
    def setUp(self):
        FakeRpc.calls, FakeRpc.closed, FakeRpc.fail, FakeRpc.lie = [], 0, None, False
        sys.modules["rakazo_rpc"] = types.SimpleNamespace(Rpc=FakeRpc)
        self.module = load()
        self.lines = []

    def tearDown(self):
        sys.modules.pop("rakazo_rpc", None)

    def test_dry_run_is_the_default_and_never_asks_to_apply(self):
        totals = self.module.run(FakeRpc(), 7, False, out=self.lines.append)
        self.assertEqual([path for path, _ in FakeRpc.calls], ["files/backfill", "files/backfill"])
        for _, payload in FakeRpc.calls:
            self.assertNotIn("apply", payload)
        self.assertEqual(FakeRpc.calls[1][1]["cursor"], "page-2")
        self.assertEqual((totals["scanned"], totals["replies"], totals["files"]), (140, 2, 3))
        self.assertEqual(totals["reasons"], {"denied_secret_name": 1, "not_found": 5})
        self.assertIn("would attach  REPORT.md", self.lines[0])
        self.assertIn("episode.mp4 (linked, 64 MB)", self.lines[1])
        text = self.module.summary(totals, 7, False)
        self.assertIn("Dry run: 3 files would be attached to 2 replies", text)
        self.assertIn("Nothing was written; add --apply", text)
        self.assertIn("denied_secret_name 1", text)

    def test_main_without_flags_is_a_dry_run_and_closes_its_tab(self):
        self.module.print = self.lines.append
        self.module.main([])
        self.assertTrue(all("apply" not in payload for _, payload in FakeRpc.calls))
        self.assertEqual(FakeRpc.calls[0][1]["days"], 7)
        self.assertEqual(FakeRpc.closed, 1)

    def test_apply_sends_apply_on_every_page_and_reports_what_was_written(self):
        self.module.print = self.lines.append
        totals = self.module.main(["--days", "14", "--apply"])
        self.assertTrue(all(payload.get("apply") is True and payload["days"] == 14 for _, payload in FakeRpc.calls))
        self.assertEqual((totals["attached"], totals["linked"]), (2, 1))
        self.assertIn("Done: 3 files attached to 2 replies (2 copied, 1 linked)", self.lines[-1])

    def test_stops_on_a_server_error_and_still_closes_the_tab(self):
        FakeRpc.fail = 500
        with self.assertRaises(SystemExit):
            self.module.main(["--apply"])
        self.assertEqual(FakeRpc.closed, 1)

    def test_stops_when_the_server_did_not_do_what_was_asked(self):
        FakeRpc.lie = True
        with self.assertRaises(SystemExit):
            self.module.run(FakeRpc(), 7, False, out=self.lines.append)

    def test_refuses_a_days_value_out_of_range(self):
        for bad in (["--days", "0"], ["--days", "999"]):
            with self.assertRaises(SystemExit):
                self.module.main(bad)
        self.assertEqual(FakeRpc.calls, [])


if __name__ == "__main__":
    unittest.main()
