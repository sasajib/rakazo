"""inbox-recheck: the per-item loop, with a fake RPC and no browser.
    python3 ops/test_inbox_recheck.py"""
import importlib.util, io, os, sys, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
spec = importlib.util.spec_from_file_location("recheck", os.path.join(HERE, "inbox-recheck.py"))
recheck = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recheck)


def item(id, kind="prose", state="open", created="2026-11-29T12:45:00Z"):
    return {"id": id, "kind": kind, "state": state, "question": "Q " + id, "createdAt": created}


class FakeRpc:
    def __init__(self, items, outcomes, fail=()):
        self.items, self.outcomes, self.fail, self.calls = items, outcomes, set(fail), []

    def call(self, path, payload):
        self.calls.append((path, payload))
        if path == "inbox/list":
            return {"status": 200, "text": "{}", "json": self.items}
        if payload["id"] in self.fail:
            raise RuntimeError("server said no")
        out = {"items": [self.outcomes[payload["id"]]]} if payload["id"] in self.outcomes else {"items": []}
        return {"status": 200, "text": "{}", "json": out}


class Loop(unittest.TestCase):
    def test_reads_only_open_questions_prose_and_work_oldest_first_one_per_request(self):
        rpc = FakeRpc(
            [item("b", created="2026-11-29T14:00:00Z"), item("a", kind="work"), item("s", kind="skill"),
             item("x", state="answered"), item("c", kind="ask", created="2026-11-29T19:00:00Z")],
            {"a": {"action": "retire", "basis": "note_done_untold", "reason": "done"},
             "b": {"action": "decided", "basis": "reask_decided", "reason": "Decided for you"},
             "c": {"action": "keep", "basis": "not_settled", "reason": "Still waiting on you."}})
        out = io.StringIO()
        with redirect_stdout(out):
            counts = recheck.run(rpc, apply=False, limit=50)
        self.assertEqual(counts, {"keep": 1, "retire": 1, "decided": 1})
        self.assertEqual([c[1]["id"] for c in rpc.calls[1:]], ["a", "b", "c"])
        self.assertTrue(all(c[1]["apply"] is False for c in rpc.calls[1:]))
        self.assertIn("Dry run: would retire 1, would decide 1, keep 1.", out.getvalue())

    def test_apply_limit_and_a_failing_item_is_kept(self):
        rpc = FakeRpc([item("a"), item("b"), item("c")], {"a": {"action": "retire"}}, fail={"b"})
        with redirect_stdout(io.StringIO()):
            counts = recheck.run(rpc, apply=True, limit=2)
        self.assertEqual(counts, {"keep": 1, "retire": 1, "decided": 0})
        self.assertEqual(len(rpc.calls), 3)
        self.assertTrue(rpc.calls[1][1]["apply"])

    def test_nothing_waiting(self):
        out = io.StringIO()
        with redirect_stdout(out):
            recheck.run(FakeRpc([item("s", kind="skill")], {}), apply=False, limit=5)
        self.assertIn("Nothing of these kinds", out.getvalue())


if __name__ == "__main__":
    unittest.main()
