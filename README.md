# opencode-memory

Workspace-scoped markdown memory for [OpenCode v2](https://opencode.ai): compact per-topic `.md` files, eight tools (`memory_list` / `read` / `write` / `edit` / `rename` / `delete` / `search` / `auto`), cross-workspace search, and opt-in auto-checkpointing that consolidates durable session knowledge in the background.

Requires OpenCode v2.7+ (`@opencode/plugin` 2.7.0). For OpenCode v1.x use the `v1.0.0` tag.

## How it works

**Scope.** Each session is scoped to its OpenCode v2 session location directory (`ctx.session.get({ sessionID }).location.directory`), falling back to the plugin location directory (`ctx.location.directory`). That canonical path maps to a directory key `<slug>--<hash12>` (slug of the path + 12 hex chars of its SHA-256). Filesystem roots and drive roots are refused — open a real project folder instead.

**Storage.** Root is `$OPENCODE_MEMORY_DIR`, else `%LOCALAPPDATA%/opencode-memory` on Windows (falling back to `~/AppData/Local`), else `$XDG_DATA_HOME/opencode-memory` (falling back to `~/.local/share`). Layout: `workspaces/<key>/` holds the `.md` files (each with a `.workspace.json` reverse-lookup record); the root also holds `search-index.json` and `session-state.json`.

**Files.** Each memory is frontmatter (`name`, `description`, `tags`, `aliases`, `sessions`, `updated`) + compact bullet body. Names are sanitized to kebab-case `.md` (max 50 chars). Writes are atomic (temp file + rename) under a per-workspace file lock, capped at 4096 bytes per file, and refused when the content matches a secret pattern (AWS keys, GitHub/Slack/Anthropic tokens, private-key blocks). Reads return a `version` token (SHA-256 prefix); mutating calls accept `if_version` for optimistic concurrency.

**Listing injection.** The server plugin registers a `context` session hook and keeps the current workspace listing in a session instruction entry (`opencode-memory`) via `ctx.session.instructions.entry`. The entry updates only when the workspace memory list or descriptions change; the first change in a session is also pushed for that request. Instructions flow through context, compaction, and generate automatically, so the listing survives compaction without invalidating the prompt-cache prefix on every turn.

**Search.** Token-overlap scoring over the workspace index (name > tags > description > body), with a phrase bonus, a ×1.2 current-workspace boost, and slight recency decay. The index reconciles against disk before each search.

**Auto-checkpoint.** When enabled per session, the server plugin listens to the event stream (on `session.idle` and `session.execution.succeeded`, since v2 CLI runs emit the latter without the former) and starts a debounce timer. When the gate passes (minimum new user turns, debounce elapsed, cooldown elapsed), it creates a standalone background child session titled `[memory] auto-consolidation (background)` using the hidden `memory-writer` subagent (parent model inherited, `bash`/`edit`/`write`/`webfetch`/`websearch`/`task` denied). The child applies skip / update / create / rename to the workspace, then advances the checkpoint cursor. The writer session is removed after the run; it is not created with `parentID` so its completion cannot wake the source session and re-trigger consolidation. If history was replaced by compaction since the last checkpoint, the cursor fast-forwards to the newest message and the run is skipped (nothing is re-consolidated). The TUI polls the shared state file every 500 ms and reports transitions as toasts. Panel mounting was removed — toasts only.

## Install

`package.json` keeps `"private": true` on purpose — install from a clone, not from npm.

1. Clone somewhere stable:
   `git clone https://github.com/SaumitraTopinkatti/opencode-memory.git`
2. Register the plugin directory (not a single file). In `opencode.json` (global `~/.config/opencode/opencode.json`, `%USERPROFILE%\.config\opencode\opencode.json` on Windows, or project-level `./opencode.json` / `./.opencode/opencode.json`), add the absolute repo path under the v2 `"plugins"` array:
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["C:/path/to/opencode-memory"]
   }
   ```
   One entry loads both parts: `exports["."]` (`./plugin/memory.ts`, server) and `exports["./tui"]` (`./plugin/memory-command.tsx`, TUI). The TUI loads the TUI parts of the plugins its server loads, so no separate `cli.json` / `tui.json` entry is needed. Verified on OpenCode CLI 2.7.0 — the eight `memory_*` tools register and the hidden `memory-writer` agent appears in `opencode debug agents`.
3. Optional slash prompt `/memory`: copy (or symlink) `commands/memory.md` into the commands directory — global `~/.config/opencode/commands/` (`%USERPROFILE%\.config\opencode\commands\` on Windows) or project `<project>/.opencode/commands/`. The interactive `/memory-auto` slash command and the palette entry `memory-auto.toggle` are registered by the TUI plugin itself. `commands/memory-auto.md` remains as an optional prompt-only command for non-TUI setups (it asks the model to call the `memory_auto` tool).

## Usage

`/memory` lists what the tools do; the injected `[opencode-memory]` instruction block shows the current workspace listing, so check it before spending a tool call.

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

`/memory-auto` toggles auto-checkpointing for the session (TUI dialog: enable / disable; the palette entry does the same). The `memory_auto` tool is the model-facing equivalent (`on` / `false` force the switch).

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
- Auto-consolidation depends on the source session's model being able to call tools; the writer child inherits that model.
- One 4096-byte cap per file; large topics must be split.
- The secret scrubber is pattern-based (a fixed list in `plugin/lib/scrub.ts`), not a guarantee — never store secrets in memories.
- The toast/palette surface only exists when the TUI part is registered; the server tools work without it.

## Development

`bun install` (`bun.lock` is committed), then:

- `npm run typecheck` — `tsc --noEmit`
- `npm run lint` — `biome check .`
- `npm run format` — `biome check --write .`

Built against `@opencode/plugin` 2.7.0 (and `@opentui/core` / `@opentui/solid` 0.9.x); exercised on OpenCode CLI 2.7.0. Server hooks used: `context`, tool/agent transforms, `session` / `event` domain APIs, `session.instructions.entry`. TUI APIs used: `ui.router`, `ui.toast`, `ui.dialog.select`, `keymap.layer`, `data.session.get`. No automated test suite yet — `npm run typecheck` and `npm run lint` are the checks.

## License

MIT — see [LICENSE](./LICENSE). Copyright (c) 2026 Saumitra Topinkatti.
