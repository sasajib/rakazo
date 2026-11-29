#!/usr/bin/env python3
"""Backfill the work ledger (FORK.md 1.45) from the owner's past messages.

Reads his messages of the last N days through the signed-in tab (rakazo_rpc.Rpc) and asks the
platform's own judges, page by page (`work/backfill`):
  - the intake judge: is this message a piece of work, and what is it called;
  - (apply only) the ending judge: did the runs that followed report it done.
Work that was done and reported is closed at the time it was; work with no reported end shows as
stalled on the Work page from day one. No chat line is posted and no reminder run is started for
old work.

  python3 ops/work-ledger-backfill.py                 # dry run, last 7 days: what would be kept
  python3 ops/work-ledger-backfill.py --days 6 --apply
  python3 ops/work-ledger-backfill.py --days 6 --json out.json

Dry run is the default and writes nothing (it does call the intake judge, once per message).
Safe to run twice: a message that already has an item is counted as existing.
"""
import argparse
import json
import sys
import time


def run(rpc, days, apply, limit=5, max_pages=500, pause=0.0, out=sys.stdout):
    """Page through `work/backfill`. Returns the totals and every item line."""
    totals = {"scanned": 0, "tasks": 0, "created": 0, "existing": 0, "notWork": 0, "unjudged": 0}
    items, cursor, pages = [], None, 0
    while pages < max_pages:
        payload = {"days": days, "apply": bool(apply), "limit": limit}
        if cursor:
            payload["cursor"] = cursor
        answer = rpc.call("work/backfill", payload)
        if answer.get("status") != 200:
            raise RuntimeError("work/backfill failed: %s %s" % (answer.get("status"), (answer.get("text") or "")[:300]))
        page = answer.get("json") or {}
        pages += 1
        for key in totals:
            totals[key] += int(page.get(key) or 0)
        for item in page.get("items") or []:
            items.append(item)
            out.write("  %s  %-13s %s\n" % (item.get("at", "")[:16], item.get("state", ""), item.get("title", "")))
        cursor = page.get("nextCursor")
        if not cursor:
            break
        if pause:
            time.sleep(pause)
    return {"pages": pages, "complete": not cursor, **totals, "items": items}


def summary(result, apply):
    by_state = {}
    for item in result["items"]:
        by_state[item.get("state", "")] = by_state.get(item.get("state", ""), 0) + 1
    lines = [
        "%s: %d messages read in %d pages; %d are work, %d are not (questions, answers, chat)."
        % ("APPLIED" if apply else "DRY RUN (nothing written)", result["scanned"], result["pages"], result["tasks"], result["notWork"]),
    ]
    if apply:
        lines.append("Items created: %d; already there: %d." % (result["created"], result["existing"]))
        told = by_state.get("done_told", 0)
        open_now = sum(count for state, count in by_state.items() if state in ("stalled", "open", "working", "waiting_on_owner", "waiting_on_agent", "done_untold"))
        lines.append("Reached a told end: %d. No told end (shown as stalled, waiting or done-not-reported): %d." % (told, open_now))
    if result["unjudged"]:
        lines.append("%d messages got no answer from the judge; %s." % (
            result["unjudged"], "they are kept and asked again by the worker" if apply else "run again to read them"))
    if not result["complete"]:
        lines.append("Stopped at the page limit before the end; run again to continue (existing items are skipped).")
    return lines


def main(argv=None):
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--days", type=int, default=7, help="his messages of the last N days (1-90, default 7)")
    parser.add_argument("--apply", action="store_true", help="write the items (default: dry run)")
    parser.add_argument("--limit", type=int, default=5, help="messages per call (1-50); each message is one or two judge calls")
    parser.add_argument("--json", help="also write the full result to this file")
    args = parser.parse_args(argv)
    if not 1 <= args.days <= 90:
        parser.error("--days must be between 1 and 90")
    if not 1 <= args.limit <= 50:
        parser.error("--limit must be between 1 and 50")
    from rakazo_rpc import Rpc
    rpc = Rpc()
    try:
        result = run(rpc, args.days, args.apply, limit=args.limit)
    finally:
        rpc.close()
    for line in summary(result, args.apply):
        print(line)
    if args.json:
        with open(args.json, "w") as handle:
            json.dump(result, handle, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
