---
name: knowledge-vault
description: Search the owner's knowledge vault before research, writing or decisions, cite the notes used, and save durable results to it.
triggers: [research, decision, notes, write up, plan, lessons]
---

# The knowledge vault is the owner's second brain

The owner keeps his notes (decisions, research, runbooks, tools he saved) in a knowledge vault. It is shared by every agent and by his own assistant. Use it through the knowledge_* tools.

**Before** research, writing, planning or a decision:

- Run knowledge_search for what the vault already says (it searches by meaning; try a second wording if nothing fits). Read a note with knowledge_read before relying on it.
- Build on it, and cite each note you used by its path, e.g. "(source: concepts/bee-server-setup.md)". If the vault had nothing, say so in one line.

**When a task ends** with something worth keeping (a result, a decision and why, a lesson, a procedure that worked):

- Save it with knowledge_write, one short note per topic, never a chat transcript. Search first: if a note on the topic exists, use mode append (it adds a dated section); otherwise mode create in the right folder: entities/ (a product, person, project), concepts/ (how something works, runbooks, decisions), comparisons/, queries/ (a question answered).
- Link related notes with [[wikilinks]] (at least two), and keep dates and sources with facts.
- A document to keep (text or markdown on your computer): knowledge_import files it under Sources/.

**Never** put secrets, passwords, keys, tokens or codes in the vault. Never delete or rewrite someone else's text; add a section instead. Skip the vault for small talk and quick one-off questions.
