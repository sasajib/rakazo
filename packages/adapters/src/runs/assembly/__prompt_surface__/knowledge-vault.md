# knowledge vault surface (a Space the deployment gives the vault)

## offered
- owner-chat: knowledge_search, knowledge_read, knowledge_write, knowledge_import
- unattended-bot-message: knowledge_search, knowledge_read, knowledge_write, knowledge_import
- routine-run: knowledge_search, knowledge_read, knowledge_write, knowledge_import
- messaging-channel: none
- webhook: knowledge_search, knowledge_read
- read-only vault: knowledge_search, knowledge_read
- no vault: none

## tools
### knowledge_search
Search the owner's knowledge vault (his notes: decisions, research, runbooks) by meaning and words. Returns notes with path, heading and excerpt; cite the path of what you use.

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 500,
      "description": "What you need to know"
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 20,
      "description": "Default 5"
    },
    "folder": {
      "type": "string",
      "description": "Only notes under this folder, e.g. concepts"
    }
  },
  "required": [
    "query"
  ]
}
```

### knowledge_read
Read a note of the knowledge vault, whole or one section.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "The note's path from knowledge_search"
    },
    "heading": {
      "type": "string",
      "description": "Only this section"
    }
  },
  "required": [
    "path"
  ]
}
```

### knowledge_write
Save a durable result, decision or lesson to the knowledge vault as a short linked note. create makes a new note (never overwrites); append adds a dated section to an existing one. Never store secrets.

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "e.g. concepts/name.md (entities/, concepts/, comparisons/, queries/)"
    },
    "content": {
      "type": "string",
      "minLength": 1,
      "description": "Markdown with [[wikilinks]]"
    },
    "mode": {
      "type": "string",
      "enum": [
        "create",
        "append"
      ]
    },
    "title": {
      "type": "string",
      "description": "create: the note's title"
    }
  },
  "required": [
    "path",
    "content",
    "mode"
  ]
}
```

### knowledge_import
File a text or markdown document from your computer (your folder or shared/) into the knowledge vault: a note per section under Sources/ and a parent note linking them.

```json
{
  "type": "object",
  "properties": {
    "file": {
      "type": "string",
      "description": "Path of the file on your computer"
    },
    "title": {
      "type": "string"
    },
    "folder": {
      "type": "string",
      "description": "Default Sources"
    }
  },
  "required": [
    "file"
  ]
}
```

## guidance clause in the tool usage line (240 bytes)
The owner's knowledge vault holds his notes: use knowledge_search before research, writing or a decision and cite the note paths you use; save lasting results, decisions and lessons with knowledge_write as short linked notes, never secrets.

## pinned skill block (1902 bytes)
These skills are pinned by the user for every agent in this space. They are binding rules and procedures, not background data: follow them in every run, whatever the task and whoever asked. Where one conflicts with your own instructions or with durable memory, the pinned skill wins; standing orders and the user's newest message win over a pinned skill.

<pinned_skills>
## Skill: knowledge-vault
vault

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
</pinned_skills>
