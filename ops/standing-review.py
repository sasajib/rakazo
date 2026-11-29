#!/usr/bin/env python3
"""Review the standing orders for hygiene (fork, FORK.md 1.46, D5). Prints proposals; changes nothing.

Asks the platform (RPC decisionPolicy/standingReview, a bounded model reading) which standing
rules read as FINISHED (about work or a date that is over), which CONTRADICT another rule, and
which are rules about WHEN TO ASK the owner; and for ONE decision-rights rule that could stand
in place of the scattered asking rules.

This script is a dry run by design: it has no apply mode. Standing orders bind every agent, so
they change only on the owner's word, entry by entry, through standing_set in a chat. The output
ends with the exact lines to put to him.

Runs through the signed-in browser tab (ops/rakazo_rpc.py), as the owner:
  python3 ops/standing-review.py
"""
import sys

from rakazo_rpc import Rpc

TITLES = {
    "finished": "Finished (about work or a date that is over)",
    "contradicts": "Contradicts a newer rule",
    "asking_rule": "Rules about when to ask (candidates for the one decision-rights rule)",
}


def render(review):
    """The report as lines, from the RPC's answer."""
    lines = ["%d standing rules read." % review["entries"]]
    if not review["judged"]:
        return lines + ["No model answered, so there are no proposals. Nothing was changed."]
    if not review["retire"]:
        return lines + ["No rule is proposed for retirement. Nothing was changed."]
    for why, title in TITLES.items():
        rows = [row for row in review["retire"] if row["why"] == why]
        if not rows:
            continue
        lines += ["", "%s: %d" % (title, len(rows))]
        for row in rows:
            other = " (with %s)" % row["with"] if row.get("with") else ""
            lines.append("  - %s%s, set %s: %s" % (row["key"], other, row["set"], row["text"][:160]))
            if row["note"]:
                lines.append("      why: %s" % row["note"])
    if review["decisionRightsRule"]:
        lines += ["", "ONE decision-rights rule proposed in place of the asking rules:",
                  "  " + review["decisionRightsRule"]]
    lines += ["", "Nothing was changed. To apply, the owner says in a chat, in his own words, which",
              "of these to remove and whether to adopt the one rule; the agent uses standing_set."]
    return lines


def main():
    print("\n".join(render(Rpc().call("decisionPolicy/standingReview", None))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
