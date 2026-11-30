"""decide-pending-skill-cards: the plan by mode, with no browser.
    python3 ops/test_decide_pending_skill_cards.py"""
import importlib.util, io, os, sys, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
spec = importlib.util.spec_from_file_location("cards", os.path.join(HERE, "decide-pending-skill-cards.py"))
cards = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cards)


def item(bot, kind="skill", block="learned_skill", state="open", asker="waiting"):
    return {"id": bot, "kind": kind, "blockKind": block, "state": state, "question": "Keep?",
            "createdAt": "2026-11-01T00:00:00Z", "askers": [{"botId": bot, "state": asker}]}


class Plan(unittest.TestCase):
    def test_by_mode(self):
        modes = {"a": "auto", "o": "off", "k": "ask", "p": "auto"}
        rows = cards.plan(
            [item("a"), item("o"), item("k"), item("p", block="learned_skill_patch"),
             item("x", kind="ask"), item("a", state="answered"), item("a", asker="answered")],
            modes.get)
        self.assertEqual([(r[0]["id"], r[3]) for r in rows],
                         [("a", "keep"), ("o", "discard"), ("k", "leave"), ("p", "leave")])


class FakeRpc:
    """Rpc.call's real shape: {status, text, json}, the payload under `json`."""

    def __init__(self, items, modes, status=200):
        self.items, self.modes, self.status, self.calls = items, modes, status, []

    def call(self, path, payload):
        self.calls.append((path, payload))
        if path == "inbox/list":
            json = self.items
        elif path == "skillLearning/settings":
            json = {"spaceMode": "auto", "botMode": None, "effective": self.modes[payload["botId"]],
                    "available": True}
        else:
            json = {"ok": True}
        return {"status": self.status, "text": "{}" if self.status == 200 else "nope",
                "json": json if self.status == 200 else None}


class Run(unittest.TestCase):
    def test_unwraps_the_real_rpc_shape_and_answers(self):
        rpc = FakeRpc([item("a"), item("o"), item("p", block="learned_skill_patch")],
                      {"a": "auto", "o": "off", "p": "auto"})
        with redirect_stdout(io.StringIO()) as out:
            self.assertEqual(cards.run(rpc, apply=True), 0)
        answers = [c[1] for c in rpc.calls if c[0] == "inbox/answer"]
        self.assertEqual(answers, [{"id": "a", "optionId": "keep"}, {"id": "o", "optionId": "discard"}])
        self.assertIn("Decided 2, left open 1.", out.getvalue())

    def test_dry_run_answers_nothing(self):
        rpc = FakeRpc([item("a")], {"a": "auto"})
        with redirect_stdout(io.StringIO()):
            cards.run(rpc, apply=False)
        self.assertFalse([c for c in rpc.calls if c[0] == "inbox/answer"])

    def test_http_error_is_an_error(self):
        with redirect_stdout(io.StringIO()), self.assertRaises(RuntimeError):
            cards.run(FakeRpc([], {}, status=401), apply=False)


if __name__ == "__main__":
    unittest.main()
