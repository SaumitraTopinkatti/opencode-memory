---
description: Manage workspace memories (list, recall, save)
---

Workspace memories are compact per-topic Markdown files scoped to the git
worktree (or cwd outside a repo). Tools:

- `memory_list` — what exists here (names + one-liners, never bodies)
- `memory_read` — batch-read files (returns versions for edits)
- `memory_write` / `memory_edit` / `memory_rename` / `memory_delete`
- `memory_search` — cross-workspace recall, e.g. something saved under a
  different folder (Home vs Development). Current workspace is boosted.
- `memory_auto` — per-session idle checkpointing (see /memory-auto)

Check the injected `[opencode-memory]` system block for the current listing
before spending a tool call. Never store secrets in memories.
