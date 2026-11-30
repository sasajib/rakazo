#!/usr/bin/env python3
"""Settle learned-skill cards that were posted before an agent's Learning mode changed
(fork, FORK.md 1.46, D4b).

A card posted in Ask mode waits for Keep / Discard for good, even after the agent (or the Space)
was switched to Auto or Off. This goes through the owner's inbox ("Waiting on you"), takes every
open learned-skill item, and decides it by the mode that applies to its agent NOW:

  auto  a NEW skill is kept (what Auto would have done); a change to an existing skill is left
        to the worker's pending pass (fork 1.61), which applies it the way Auto does, with Undo
        on the notice, and retires the item with "Applied automatically"
  off   the proposal is discarded (the agent no longer learns skills on its own)
  ask   left open: it is the owner's to decide

Dry run by default: prints what it would do and changes nothing. With --apply it answers each
item through the same RPC a tap in "Waiting on you" uses (inbox/answer), so the card in the chat
shows the outcome and the decision is in the decision log, where it can be reversed.

Runs through the signed-in browser tab (ops/rakazo_rpc.py), as the owner:
  python3 ops/decide-pending-skill-cards.py            # dry run
  python3 ops/decide-pending-skill-cards.py --apply
"""
import argparse
import sys

from rakazo_rpc import Rpc


def body(out):
    """Rpc.call returns {status, text, json}; the payload is `json`. A non-200 answer is an error."""
    if isinstance(out, dict) and "status" in out and "text" in out:
        if out.get("status") != 200 or out.get("json") is None:
            raise RuntimeError("HTTP %s: %s" % (out.get("status"), str(out.get("text"))[:200]))
        return out["json"]
    return out


def plan(items, mode_of):
    """[(item, asker, action)] with action keep / discard / leave, by the agent's current mode."""
    out = []
    for item in items:
        if item.get("kind") != "skill" or item.get("state") != "open":
            continue
        asker = next((a for a in item.get("askers", []) if a.get("state") == "waiting"), None)
        if not asker:
            continue
        mode = mode_of(asker["botId"])
        if mode == "off":
            action = "discard"
        elif mode == "auto" and item.get("blockKind") == "learned_skill":
            action = "keep"
        else:
            action = "leave"
        out.append((item, asker, mode, action))
    return out


def run(rpc, apply):
    modes = {}

    def mode_of(bot_id):
        if bot_id not in modes:
            modes[bot_id] = body(rpc.call("skillLearning/settings", {"botId": bot_id}))["effective"]
        return modes[bot_id]

    listed = body(rpc.call("inbox/list", {"state": "open", "limit": 200}))
    items = listed.get("items", []) if isinstance(listed, dict) else listed
    rows = plan(items, mode_of)
    if not rows:
        print("No learned-skill cards are waiting.")
        return 0
    done = 0
    for item, asker, mode, action in rows:
        who = asker.get("botName") or asker["botId"]
        print("%-8s mode=%-4s %s  [%s, asked %s]" % (action, mode, item["question"], who, item["createdAt"][:10]))
        if apply and action != "leave":
            body(rpc.call("inbox/answer", {"id": item["id"], "optionId": action}))
            done += 1
    left = sum(1 for row in rows if row[3] == "leave")
    if apply:
        print("\nDecided %d, left open %d." % (done, left))
    else:
        print("\nDry run: would decide %d, leave open %d. Re-run with --apply." % (len(rows) - left, left))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--apply", action="store_true", help="decide the cards (default: dry run)")
    args = parser.parse_args()
    return run(Rpc(), args.apply)


if __name__ == "__main__":
    sys.exit(main())
