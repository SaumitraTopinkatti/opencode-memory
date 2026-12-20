# opencode-memory

Workspace-scoped markdown memory for [opencode](https://opencode.ai): compact per-topic `.md` files, eight tools (`memory_list` / `read` / `write` / `edit` / `rename` / `delete` / `search` / `auto`), cross-workspace search, and opt-in auto-checkpointing that consolidates durable session knowledge in the background.

## How it works

**Scope.** Each session is scoped to the host-reported worktree when usable, else the session directory, else `cwd` (`plugin/lib/scope.ts`). That canonical path maps to a directory key `<slug>--<hash12>` (slug of the path + 12 hex chars of its SHA-256). Filesystem roots and drive roots are refused — open a real project folder instead.

**Storage.** Root is `$OPENCODE_MEMORY_DIR`, else `%LOCALAPPDATA%/opencode-memory` on Windows (falling back to `~/AppData/Local`), else `$XDG_DATA_HOME/opencode-memory` (falling back to `~/.local/share`). Layout: `workspaces/<key>/` holds the `.md` files (each with a `.workspace.json` reverse-lookup record); the root also holds `search-index.json` and `session-state.json`.

**Files.** Each memory is frontmatter (`name`, `description`, `tags`, `aliases`, `sessions`, `updated`) + compact bullet body. Names are sanitized to kebab-case `.md` (max 50 chars). Writes are atomic (temp file + rename) under a per-workspace file lock, capped at 4096 bytes per file, and refused when the content matches a secret pattern (AWS keys, GitHub/Slack/Anthropic tokens, private-key blocks). Reads return a `version` token (SHA-256 prefix); mutating calls accept `if_version` for optimistic concurrency.

**Search.** Token-overlap scoring over the workspace index (name > tags > description > body), with a phrase bonus, a ×1.2 current-workspace boost, and slight recency decay. The index reconciles against disk before each search.

**Auto-checkpoint.** When enabled per session, `session.idle` starts a debounce timer; when the gate passes (minimum new user turns, debounce elapsed, cooldown elapsed), the server spawns a background child session titled `[memory] auto-consolidation (background)` that applies skip / update / create / rename to the workspace, then advances the checkpoint cursor. If history was replaced by compaction since the last checkpoint, the cursor fast-forwards to the newest message and the run is skipped (nothing is re-consolidated). The TUI polls the shared state file every 500 ms and reports transitions as toasts. Panel mounting was removed — toasts only.

## Install

`package.json` keeps `"private": true` on purpose — install from a clone, not from npm.

1. Clone somewhere stable:
   `git clone https://github.com/SaumitraTopinkatti/opencode-memory.git`
2. Register the server plugin and tools. In `opencode.jsonc` (global `~/.config/opencode/opencode.jsonc`, `%USERPROFILE%\.config\opencode\opencode.jsonc` on Windows, or project-level `./opencode.jsonc` / `./.opencode/opencode.jsonc`), add the absolute path to `plugin/memory.ts` under the `"plugin"` array:
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugin": ["C:/path/to/opencode-memory/plugin/memory.ts"]
   }
   ```
   Verified on opencode 1.19.5 — the eight `memory_*` tools register.
   The plugin's `config` hook also grants `memory_*` to agents that use the deny-by-default permission layout (`permission: { "*": deny }` with no memory rules of their own), because opencode hides denied tools from the model entirely. Agents that list any `memory_*` rule are left untouched, so explicit per-agent allow/ask/deny/subset choices win. Legacy `tools: { memory_*: false }` entries are flipped on too. No manual agent frontmatter edits are needed.
3. Optional TUI integration: for auto-checkpoint toasts and the palette toggle, add the repo directory (not the file) to `~/.config/opencode/tui.json` under its `"plugin"` array:
   ```jsonc
   {
     "plugin": ["C:/path/to/opencode-memory"]
   }
   ```
   This enables toast transitions for auto-checkpoint runs; there is no panel.
4. Install the slash commands by copying (or symlinking) `commands/memory.md` and `commands/memory-auto.md` into the commands directory — global `~/.config/opencode/commands/` (`%USERPROFILE%\.config\opencode\commands\` on Windows) or project `<project>/.opencode/commands/`. Result: `/memory` and `/memory-auto`.

Note: opencode's current config docs describe a newer `"plugins"` key for packages/directories and skip single-file local paths; this plugin currently loads through the `"plugin"` key above.

## Usage

`/memory` lists what the tools do; the injected `[opencode-memory]` system block shows the current workspace listing on every turn, so check it before spending a tool call.

Exact tool shapes (field names as defined in `plugin/memory.ts`):

```
memory_write  { name, content, description?, tags?, if_version? }
memory_read   { names: ["qa-deploy-notes.md"] }
memory_edit   { name, old, new, if_version? }
memory_rename { old, new }
memory_delete { name, if_version? }
memory_list   { scope?: "workspace" | "all", limit? }        // default 50
memory_search { query, scope?: "all" | "workspace", k? }     // default all, 5 hits, max 20
memory_auto   { on: true }                                   // per-session checkpointing
```

`/memory-auto` toggles auto-checkpointing for the session (`on` / `off` force it; the plugin hook applies the switch deterministically and prints the result — no tool call needed). The TUI command palette also registers a `memory-auto.toggle` entry.

## Configuration

`~/.config/opencode/memory.json` (`$OPENCODE_MEMORY_CONFIG` overrides the path; `$XDG_CONFIG_HOME` respected; missing/invalid file → defaults):

```json
{
  "minUserTurns": 3,
  "debounceMs": 30000,
  "cooldownMs": 300000
}
```

`minUserTurns: 0` disables the turns check.

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `OPENCODE_MEMORY_DIR` | OS-specific (see Storage) | Storage root override |
| `OPENCODE_MEMORY_CONFIG` | `~/.config/opencode/memory.json` | Config file path override |
| `OPENCODE_MEMORY_TIMEOUT_MS` | `120000` | Background writer child timeout |
| `OPENCODE_MEMORY_DEBUG` | unset (off) | `1` (also `true`/`on`/`yes`) appends a TUI trace log under `%TEMP%`; any other value is treated as the log path |

## Limitations

- Search is token-overlap only. There are no embeddings and no FTS5 — `mergeRrf` exists in `plugin/lib/search.ts` for a future embedding phase but nothing feeds it.
- Auto-checkpoint surfaces as toasts only; there is no sidebar panel (removed — the host never re-renders slot content on timers).
- One 4096-byte cap per file; large topics must be split.
- The secret scrubber is pattern-based (a fixed list in `plugin/lib/scrub.ts`), not a guarantee — never store secrets in memories.
- The toast/palette surface only exists when the TUI part is registered; the server tools work without it.

## Development

`bun install` (`bun.lock` is committed), then:

- `npm run typecheck` — `tsc --noEmit`
- `npm run lint` — `biome check .`
- `npm run format` — `biome check --write .`

Built against `@opencode-ai/plugin` 1.18.31; exercised on opencode CLI 1.19.5. No automated test suite yet — `npm run typecheck` and `npm run lint` are the checks.

## License

MIT — see [LICENSE](./LICENSE). Copyright (c) 2026 Saumitra Topinkatti.
