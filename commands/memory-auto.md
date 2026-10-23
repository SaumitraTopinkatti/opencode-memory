---
description: Toggle per-session auto-memory checkpointing
---

Usage: `/memory-auto` toggles, `/memory-auto on` enables, `/memory-auto off` disables.
(The plugin hook applies the switch deterministically; just report the result
printed at the top of this prompt — no tool call needed.)

While enabled, when you go idle and the gate passes, a background writer
session consolidates automatically — no action needed. Watch the toasts:
`Consolidating memories…` then `Memory updated: +n/-m` (or `Memory check:
no changes` on skip). Rules for the writer are the same as manual use:
concluded units only, compact bullets, ≤4KB, kebab-case names, never
secrets.

Gate config lives in `~/.config/opencode/memory.json` (`OPENCODE_MEMORY_CONFIG`
overrides): `minUserTurns` (default 3, 0 = no turns check), `debounceMs`
(default 30000), `cooldownMs` (default 300000).

Rules: only concluded units of work (decision, root cause, settled config).
Compact bullets, ≤4KB per file, kebab-case names matching the session topic,
never secrets. Rename only when the topic broadened (new subsumes old);
unrelated drift means create a new file.
