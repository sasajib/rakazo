"""Offline test of ops/work-ledger-backfill.py with a fake Rpc and a fake ledger (no browser, no live stack)."""
import importlib.util
import io
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))

MESSAGES = [
    ("m1", "2026-11-28T23:12:00.000Z", "need articles in the webpage", "Write five articles", "done_told"),
    ("m2", "2026-11-28T23:13:00.000Z", "ok", None, None),
    ("m3", "2026-11-29T00:37:00.000Z", "did you add the AEO skills", "Add AEO skills", "stalled"),
    ("m4", "2026-11-29T00:38:00.000Z", "is it done?", None, None),
    ("m5", "2026-11-29T00:40:00.000Z", "yes add me as a content writer", "Add him as content writer", "stalled"),
]


class FakeRpc:
    """Answers work/backfill like the server: pages by cursor, writes only with apply, idempotent."""
    calls = []
    ledger = {}
    fail = False
    closed = 0

    def __init__(self, page=None):
        pass

    def call(self, path, payload):
        FakeRpc.calls.append((path, dict(payload)))
        if path != "work/backfill":
            raise AssertionError(path)
        if FakeRpc.fail:
            return {"status": 500, "text": "boom", "json": None}
        ids = [row[0] for row in MESSAGES]
        start = ids.index(payload["cursor"]) + 1 if payload.get("cursor") else 0
        rows = MESSAGES[start:start + payload["limit"]]
        page = {"scanned": len(rows), "tasks": 0, "created": 0, "existing": 0, "notWork": 0, "unjudged": 0, "items": []}
        for message_id, at, _text, title, state in rows:
            if title is None:
                page["notWork"] += 1
                continue
            page["tasks"] += 1
            if message_id in FakeRpc.ledger:
                page["existing"] += 1
                page["items"].append({"messageId": message_id, "at": at, "title": title, "state": FakeRpc.ledger[message_id], "created": False})
            elif payload["apply"]:
                FakeRpc.ledger[message_id] = state
                page["created"] += 1
                page["items"].append({"messageId": message_id, "at": at, "title": title, "state": state, "created": True})
            else:
                page["items"].append({"messageId": message_id, "at": at, "title": title, "state": "would_create", "created": False})
        page["nextCursor"] = rows[-1][0] if len(rows) == payload["limit"] and start + len(rows) < len(MESSAGES) else None
        return {"status": 200, "text": "", "json": page}

    def close(self):
        FakeRpc.closed += 1


def load():
    sys.modules["rakazo_rpc"] = types.SimpleNamespace(Rpc=FakeRpc)
    spec = importlib.util.spec_from_file_location("backfill", os.path.join(HERE, "work-ledger-backfill.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class BackfillTest(unittest.TestCase):
    def setUp(self):
        FakeRpc.calls, FakeRpc.ledger, FakeRpc.fail, FakeRpc.closed = [], {}, False, 0
        self.module = load()

    def test_dry_run_is_the_default_and_writes_nothing(self):
        out = io.StringIO()
        result = self.module.run(FakeRpc(), days=6, apply=False, limit=2, out=out)
        self.assertEqual(FakeRpc.ledger, {})
        self.assertTrue(all(call[1]["apply"] is False for call in FakeRpc.calls))
        self.assertEqual((result["scanned"], result["tasks"], result["notWork"], result["created"]), (5, 3, 2, 0))
        self.assertEqual([item["state"] for item in result["items"]], ["would_create"] * 3)
        self.assertEqual(result["pages"], 3)
        self.assertTrue(result["complete"])
        # It pages with the cursor the server gave.
        self.assertEqual([call[1].get("cursor") for call in FakeRpc.calls], [None, "m2", "m4"])
        self.assertIn("Write five articles", out.getvalue())
        self.assertIn("DRY RUN (nothing written)", self.module.summary(result, False)[0])

    def test_apply_creates_each_item_once_and_reports_what_never_reached_a_told_end(self):
        first = self.module.run(FakeRpc(), days=6, apply=True, limit=50, out=io.StringIO())
        self.assertEqual((first["created"], first["existing"]), (3, 0))
        self.assertEqual(FakeRpc.ledger, {"m1": "done_told", "m3": "stalled", "m5": "stalled"})
        lines = self.module.summary(first, True)
        self.assertIn("Items created: 3; already there: 0.", lines)
        self.assertIn("Reached a told end: 1. No told end (shown as stalled, waiting or done-not-reported): 2.", lines)
        again = self.module.run(FakeRpc(), days=6, apply=True, limit=50, out=io.StringIO())
        self.assertEqual((again["created"], again["existing"]), (0, 3))

    def test_main_parses_flags_closes_the_tab_and_refuses_bad_values(self):
        self.assertEqual(self.module.main(["--days", "6"]), 0)
        self.assertEqual(FakeRpc.ledger, {})
        self.assertEqual(FakeRpc.calls[0][1], {"days": 6, "apply": False, "limit": 5})
        self.assertEqual(self.module.main(["--days", "6", "--apply", "--limit", "3"]), 0)
        self.assertEqual(len(FakeRpc.ledger), 3)
        self.assertGreaterEqual(FakeRpc.closed, 2)
        with self.assertRaises(SystemExit):
            self.module.main(["--days", "0"])
        with self.assertRaises(SystemExit):
            self.module.main(["--limit", "500"])

    def test_a_server_error_stops_the_run_and_a_page_limit_is_reported(self):
        FakeRpc.fail = True
        with self.assertRaises(RuntimeError):
            self.module.run(FakeRpc(), days=6, apply=True, out=io.StringIO())
        FakeRpc.fail = False
        cut = self.module.run(FakeRpc(), days=6, apply=False, limit=2, max_pages=1, out=io.StringIO())
        self.assertFalse(cut["complete"])
        self.assertTrue(any("page limit" in line for line in self.module.summary(cut, False)))


if __name__ == "__main__":
    unittest.main()
