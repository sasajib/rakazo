#!/usr/bin/env python3
"""Fork (1.44): put the knowledge-vault skill in place and pin it for every agent of the signed-in owner.

One-time step for the deployer, after the image with the knowledge vault is live. Goes through the
owner's own signed-in BrowserOS Neo tab (ops/rakazo_rpc.py opens and closes its own tab), so the
skill belongs to the owner and is pinned in HIS Space (agentSkills/pin, FORK.md 1.32).

  python3 ops/knowledge-vault-seed.py            # dry run: says what it would do
  python3 ops/knowledge-vault-seed.py --apply    # create or update the skill, then pin it

Idempotent: a skill named knowledge-vault is updated in place (same id, same pin), never duplicated.
Undo: agentSkills/pin {skillId, pinned: false} (or untick "Every agent always follows this skill").
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
SKILL_FILE = os.path.join(HERE, "knowledge-vault", "knowledge-vault.SKILL.md")
NAME = "knowledge-vault"


def main(apply):
    from rakazo_rpc import Rpc

    content = open(SKILL_FILE, encoding="utf-8").read()
    rpc = Rpc()
    try:
        listed = rpc.call("agentSkills/list", {})
        if listed["status"] != 200:
            raise SystemExit("agentSkills/list failed: %s %s" % (listed["status"], listed["text"][:300]))
        mine = [s for s in (listed["json"] or []) if s.get("name") == NAME and not str(s.get("id", "")).startswith("builtin:")]
        pinned = rpc.call("agentSkills/pinned", {})["json"] or {}
        if not apply:
            print("would %s skill %s (%d bytes) and pin it; currently pinned: %s"
                  % ("update" if mine else "create", NAME, len(content.encode()), pinned.get("skillIds")))
            return
        if mine:
            skill_id = mine[0]["id"]
            out = rpc.call("agentSkills/update", {"skillId": skill_id, "content": content})
        else:
            out = rpc.call("agentSkills/create", {"content": content})
            skill_id = (out["json"] or {}).get("id")
        if out["status"] != 200 or not skill_id:
            raise SystemExit("saving the skill failed: %s %s" % (out["status"], out["text"][:300]))
        pin = rpc.call("agentSkills/pin", {"skillId": skill_id, "pinned": True})
        if pin["status"] != 200:
            raise SystemExit("pinning failed: %s %s" % (pin["status"], pin["text"][:300]))
        print("skill %s %s, pinned for every agent: %s" % (NAME, skill_id, (pin["json"] or {}).get("skillIds")))
    finally:
        rpc.close()


if __name__ == "__main__":
    main("--apply" in sys.argv[1:])
