---
description: Toggle per-session auto-memory checkpointing
---

Call the `memory_auto` tool with `on: true` to enable or `on: false` to
disable per-session memory checkpointing, then report the result. (In the
OpenCode v2 TUI, `/memory-auto` and the palette entry `memory-auto.toggle`
toggle it directly without a model turn.)

While enabled, when the session completes work and the gate passes, a
background writer session consolidates automatically — no action needed.
Watch the toasts: `Consolidating memories…` then `Memory updated: +n/-m` (or
`Memory check: no changes` on skip). Rules for the writer are the same as
manual use: concluded units only, compact bullets, ≤4KB, kebab-case names,
never secrets.

Gate config lives in `~/.config/opencode/memory.json` (`OPENCODE_MEMORY_CONFIG`
overrides): `minUserTurns` (default 3, 0 = no turns check), `debounceMs`
(default 30000), `cooldownMs` (default 300000).

Rules: only concluded units of work (decision, root cause, settled config).
Compact bullets, ≤4KB per file, kebab-case names matching the session topic,
never secrets. Rename only when the topic broadened (new subsumes old);
unrelated drift means create a new file.
