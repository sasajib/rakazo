"""decide-pending-skill-cards: the plan by mode, with no browser.
    python3 ops/test_decide_pending_skill_cards.py"""
import importlib.util, os, sys, unittest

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


if __name__ == "__main__":
    unittest.main()
