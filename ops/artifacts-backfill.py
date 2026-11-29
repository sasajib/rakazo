#!/usr/bin/env python3
"""Fork (1.47): give past replies the files they name, so Files is not empty on day one.

Looks at the agents' replies of the last N days in the signed-in owner's Space. A reply that names
files which still exist on the agent's computer, and carries no attachment, gets those files as
artifacts linked to that message (the chips appear on the old reply, the files in Files). The
server does the work (`files/backfill`) with the same rules as the live path: paths are found by
their shape, credential-looking files are refused, a file over the copy cap is linked not copied.

Goes through the owner's own signed-in BrowserOS Neo tab (ops/rakazo_rpc.py opens and closes its
own tab). No push is sent; open chats see the chips appear.

  python3 ops/artifacts-backfill.py                    # dry run, last 7 days: says what it would do
  python3 ops/artifacts-backfill.py --days 14          # dry run, last 14 days
  python3 ops/artifacts-backfill.py --days 14 --apply  # do it

Idempotent: a reply that already carries a file, or whose file is already an artifact, is skipped.
Undo: delete the artifacts whose origin is "backfill" (Files, or artifacts/remove by id).
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
PAGE = 100
MAX_PAGES = 200


def run(rpc, days, apply, page=PAGE, out=print):
    """Walk every page. Returns the totals. `apply` is sent only when it is True."""
    totals = {"scanned": 0, "replies": 0, "attached": 0, "linked": 0, "files": 0, "reasons": {}}
    cursor = None
    for _ in range(MAX_PAGES):
        payload = {"days": days, "limit": page}
        if cursor:
            payload["cursor"] = cursor
        if apply:
            payload["apply"] = True
        got = rpc.call("files/backfill", payload)
        if got.get("status") != 200:
            raise SystemExit("files/backfill failed: %s %s" % (got.get("status"), str(got.get("text"))[:300]))
        body = got.get("json") or {}
        if bool(body.get("applied")) != bool(apply):
            raise SystemExit("the server answered applied=%r to a request with apply=%r; stopping" % (body.get("applied"), apply))
        for key in ("scanned", "replies", "attached", "linked"):
            totals[key] += int(body.get(key) or 0)
        for reason, n in (body.get("reasons") or {}).items():
            totals["reasons"][reason] = totals["reasons"].get(reason, 0) + int(n)
        for item in body.get("items") or []:
            names = ", ".join(
                "%s%s" % (f.get("name"), " (linked, %d MB)" % (int(f.get("size") or 0) // (1024 * 1024)) if f.get("linked") else "")
                for f in item.get("files") or [])
            totals["files"] += len(item.get("files") or [])
            out("%s  %s  %s" % (str(item.get("createdAt"))[:16], "attached" if apply else "would attach", names))
        cursor = body.get("nextCursor")
        if not cursor:
            break
    else:
        raise SystemExit("stopped after %d pages; run again with a smaller --days" % MAX_PAGES)
    return totals


def summary(totals, days, apply):
    skipped = ", ".join("%s %d" % item for item in sorted(totals["reasons"].items())) or "none"
    if apply:
        head = "Done: %d files attached to %d replies (%d copied, %d linked)" % (
            totals["attached"] + totals["linked"], totals["replies"], totals["attached"], totals["linked"])
    else:
        head = "Dry run: %d files would be attached to %d replies" % (totals["files"], totals["replies"])
    return "%s. Looked at %d replies of the last %d days. Left out: %s.%s" % (
        head, totals["scanned"], days, skipped, "" if apply else " Nothing was written; add --apply to do it.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--days", type=int, default=7, help="how far back to look (default 7)")
    parser.add_argument("--apply", action="store_true", help="write the artifacts (default: dry run)")
    args = parser.parse_args(argv)
    if not 1 <= args.days <= 365:
        raise SystemExit("--days must be between 1 and 365")
    from rakazo_rpc import Rpc

    rpc = Rpc()
    try:
        totals = run(rpc, args.days, args.apply)
    finally:
        rpc.close()
    print(summary(totals, args.days, args.apply))
    return totals


if __name__ == "__main__":
    main()
