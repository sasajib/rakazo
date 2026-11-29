#!/usr/bin/env python3
"""Read every open "Waiting on you" item once more against what happened after it
(fork, FORK.md 1.54).

What the worker's re-check sweep does every pass, a few items at a time, done once over all the
open questions, prose asks and work cards of the signed-in owner, one item per request:

  retire   its chat or its work shows it settled (the agent reported it done later, he answered
           it in the chat, the agent's own note says it is done or waits on someone else)
  decided  it was filed only because the decision judge timed out, and the judge, asked again,
           decides it for him: a decision row he can reverse, the agent is told, the item closes
  keep     anything else: still his, not settled, or no verdict (the safe default)

Dry run by default: the judges ARE asked (one to two calls per item, p2), nothing is written.
--apply retires / decides through the same code the sweep uses (inbox/recheck). Items of other
kinds (approvals, secrets, plans, learned skills, briefs, the memory check) are never touched.

Runs through the signed-in browser tab (ops/rakazo_rpc.py), as the owner:
  python3 ops/inbox-recheck.py            # dry run
  python3 ops/inbox-recheck.py --apply
"""
import argparse
import sys

from rakazo_rpc import Rpc

KINDS = ("ask", "prose", "work")


def candidates(items):
    """The open items a re-check reads, oldest first."""
    rows = [item for item in items if item.get("state") == "open" and item.get("kind") in KINDS]
    return sorted(rows, key=lambda item: item.get("createdAt") or "")


def line(item, outcome):
    return "%-8s %-22s %s  [%s, %s]  %s" % (
        outcome.get("action", "?"),
        outcome.get("basis", ""),
        (item.get("question") or "").replace("\n", " ")[:90],
        item.get("kind"),
        (item.get("createdAt") or "")[:16],
        outcome.get("reason", ""),
    )


def body(out):
    """Rpc.call returns {status, text, json}; the payload is `json`. A non-200 answer is an error."""
    if isinstance(out, dict) and "status" in out and "text" in out:
        if out.get("status") != 200 or out.get("json") is None:
            raise RuntimeError("HTTP %s: %s" % (out.get("status"), str(out.get("text"))[:200]))
        return out["json"]
    return out


def run(rpc, apply, limit):
    rows = candidates(body(rpc.call("inbox/list", {"state": "open", "limit": 200})))[:limit]
    if not rows:
        print("Nothing of these kinds is waiting on you.")
        return {"keep": 0, "retire": 0, "decided": 0}
    counts = {"keep": 0, "retire": 0, "decided": 0}
    for item in rows:
        try:
            out = body(rpc.call("inbox/recheck", {"apply": apply, "id": item["id"]})).get("items") or []
        except Exception as error:  # one item failing never stops the rest
            out = [{"action": "keep", "basis": "error", "reason": str(error)[:120]}]
        outcome = out[0] if out else {"action": "keep", "basis": "closed", "reason": "no longer open"}
        counts[outcome.get("action", "keep")] = counts.get(outcome.get("action", "keep"), 0) + 1
        print(line(item, outcome))
    verb = "" if apply else "would "
    print("\n%s%sretire %d, %sdecide %d, keep %d.%s" % (
        "" if apply else "Dry run: ", verb, counts["retire"], verb, counts["decided"], counts["keep"],
        "" if apply else " Re-run with --apply."))
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--apply", action="store_true", help="retire / decide (default: dry run)")
    parser.add_argument("--limit", type=int, default=50, help="items to read at most (default 50)")
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit must be at least 1")
    run(Rpc(), args.apply, args.limit)
    return 0


if __name__ == "__main__":
    sys.exit(main())
