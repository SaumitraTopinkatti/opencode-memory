/**
 * opencode-memory: workspace-scoped compact memory (markdown files with frontmatter).
 *
 * Scope: git worktree root when in a repo, else cwd. Storage root defaults to
 * %LOCALAPPDATA%/opencode-memory (win) or $XDG_DATA_HOME/opencode-memory,
 * overridable via OPENCODE_MEMORY_DIR.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type Plugin, tool } from "@opencode-ai/plugin";
import { getConfig } from "./lib/config.ts";
import {
	buildDelta,
	type ChatMessage,
	checkpointInHistory,
	gateCheck,
	lastMessageId,
} from "./lib/delta.ts";
import { parseFile } from "./lib/frontmatter.ts";
import {
	knownWorkspaces,
	scopePath,
	workspaceDir,
	workspaceKey,
} from "./lib/scope.ts";
import { searchIndex } from "./lib/search.ts";
import { getSession, setSession } from "./lib/state.ts";
import { applyMemoryAccess } from "./lib/tools.ts";

tuiTrace("server-load", { v: "1.0.1-trace" });

import {
	deleteMemory,
	editMemory,
	listMemories,
	readMemories,
	renameMemory,
	writeMemory,
} from "./lib/store.ts";
import { tuiTrace } from "./lib/tui-debug.ts";

function unwrap<T>(res: unknown, what: string): T {
	if (res && typeof res === "object" && ("data" in res || "error" in res)) {
		const r = res as { data?: T; error?: unknown };
		if (r.error)
			throw new Error(`memory: ${what} failed: ${JSON.stringify(r.error)}`);
		return r.data as T;
	}
	return res as T;
}

/**
 * Per-session scope, remembered from tool contexts and session lookups.
 * The plugin-load fallback (input.directory at startup) can point at a
 * stale cwd while sessions live elsewhere — never trust it blindly.
 */
const sessionDirs = new Map<
	string,
	{ directory?: string; worktree?: string }
>();

function ctxScope(
	ctx: { sessionID?: string; directory?: string; worktree?: string },
	fallback: { directory?: string; worktree?: string },
) {
	const directory = ctx.directory ?? fallback.directory;
	const worktree = ctx.worktree ?? fallback.worktree;
	// Remember the per-session scope: the plugin-load fallback can point at
	// a stale cwd (e.g. drive root) while sessions live elsewhere.
	if (ctx.sessionID && (directory || worktree))
		sessionDirs.set(ctx.sessionID, { directory, worktree });
	return { directory, worktree };
}

function listingBlock(
	directory?: string,
	worktree?: string,
	limit = 20,
): string {
	const items = listMemories(directory, worktree, limit);
	if (!items.length)
		return "memories: (none yet — use memory_write after a concluded unit of work)";
	const lines = items.map(
		(m) =>
			`- ${m.name}${m.description ? ` — ${m.description}` : ""}${m.tags.length ? ` [${m.tags.join(", ")}]` : ""}`,
	);
	return `memories:\n${lines.join("\n")}`;
}

const MemoryPlugin: Plugin = async (input) => {
	const { client } = input;
	const fallback = {
		directory: input.directory as string | undefined,
		worktree: input.worktree as string | undefined,
	};
	tuiTrace("server-scope", {
		directory: fallback.directory,
		worktree: fallback.worktree,
		cwd: process.cwd(),
	});

	async function log(
		level: "debug" | "info" | "warn" | "error",
		message: string,
		extra?: Record<string, unknown>,
	) {
		try {
			await client.app.log({
				body: { service: "memory", level, message, extra },
			});
		} catch {
			/* best-effort */
		}
	}

	const WRITER_TOOLS: Record<string, boolean> = {
		"*": false,
		memory_list: true,
		memory_read: true,
		memory_search: true,
		memory_write: true,
		memory_edit: true,
		memory_rename: true,
		memory_delete: true,
	};

	const WRITER_SYSTEM = [
		"You are a memory clerk. You consolidate durable session knowledge into compact workspace memory files.",
		"Rules: keep each file ≤4KB, compact bullets, no chat logs, no secrets, no chit-chat.",
		"Decide: skip (nothing durable concluded) | update (edit the session's active file in place) | create (kebab-case name matching the topic, ≤50 chars + .md) | rename (only when the topic broadened and the new name subsumes the old — old name goes to aliases automatically).",
		"Use memory_read first when updating. Reply with one line stating what you did.",
	].join(" ");

	function findActiveMemory(
		sid: string,
		directory?: string,
		worktree?: string,
	): string | null {
		try {
			const { dir } = workspaceDir(directory, worktree);
			for (const f of fs
				.readdirSync(dir)
				.filter((x: string) => x.endsWith(".md"))) {
				try {
					const { data } = parseFile(
						fs.readFileSync(path.join(dir, f), "utf8"),
					);
					if (data.sessions?.includes(sid)) return f;
				} catch {
					/* skip */
				}
			}
		} catch {
			/* best-effort */
		}
		return null;
	}

	async function serverToast(
		title: string,
		message: string,
		variant: "info" | "success" | "error" = "info",
	): Promise<void> {
		try {
			const tui = (
				client as unknown as {
					tui?: {
						showToast?: (a: unknown) => Promise<unknown>;
					};
				}
			).tui;
			await tui?.showToast?.({ title, message, variant });
		} catch {
			/* host without server→TUI toast — panel toasts cover it */
		}
	}

	async function sessionScope(
		sid: string,
	): Promise<{ directory?: string; worktree?: string }> {
		// Prefer the live session record — it knows where the session lives.
		try {
			const s = unwrap<Record<string, unknown>>(
				await client.session.get({ path: { id: sid } }),
				"session.get",
			);
			const d = (s?.directory ??
				(s?.session as Record<string, unknown> | undefined)?.directory ??
				(s?.data as Record<string, unknown> | undefined)?.directory) as
				| string
				| undefined;
			const w = (s?.worktree ??
				(s?.session as Record<string, unknown> | undefined)?.worktree ??
				(s?.data as Record<string, unknown> | undefined)?.worktree) as
				| string
				| undefined;
			if (d || w) {
				const merged = {
					directory: d ?? sessionDirs.get(sid)?.directory ?? fallback.directory,
					worktree: w ?? sessionDirs.get(sid)?.worktree ?? fallback.worktree,
				};
				sessionDirs.set(sid, merged);
				return merged;
			}
		} catch {
			/* host without session.get — fall through to remembered scope */
		}
		return sessionDirs.get(sid) ?? fallback;
	}

	const scopeWarned = new Set<string>();
	let eventSeen = 0;
	let transformSeen = 0;

	const inflight = new Set<string>();
	const spawnTokens = new Map<string, number>();

	function scheduleConsolidate(sid: string): void {
		// The idle event marks the START of idleness; the gate may only fire
		// once the debounce has actually elapsed, so schedule — don't spawn.
		const cfg = getConfig();
		const token = (spawnTokens.get(sid) ?? 0) + 1;
		spawnTokens.set(sid, token);
		const timer = setTimeout(
			() => {
				if (spawnTokens.get(sid) !== token) return;
				spawnTokens.delete(sid);
				maybeConsolidate(sid).catch((err) =>
					tuiTrace("consol-hook-fail", String(err)),
				);
			},
			Math.max(0, cfg.debounceMs),
		);
		const unref = (timer as unknown as { unref?: () => void }).unref;
		if (typeof unref === "function") unref.call(timer);
	}

	async function maybeConsolidate(
		sid: string,
		opts?: { timeoutMs?: number },
	): Promise<void> {
		if (inflight.has(sid)) {
			tuiTrace("consol-spawn-skipped-busy", { sid });
			return;
		}
		inflight.add(sid);
		try {
			const st = getSession(sid);
			if (!st.auto) return;
			let messages: ChatMessage[];
			try {
				messages = unwrap<ChatMessage[]>(
					await client.session.messages({ path: { id: sid } }),
					"session.messages",
				);
			} catch (err) {
				tuiTrace("consol-fetch-fail", String(err));
				return;
			}
			// History was replaced (compaction) since the last consolidation:
			// the checkpoint cursor is gone, so a re-delta would re-consolidate
			// already-persisted content at full writer cost. Fast-forward the
			// cursor to the newest message and skip — nothing new to persist.
			if (st.checkpoint && !checkpointInHistory(messages, st.checkpoint)) {
				const latest = lastMessageId(messages);
				tuiTrace("consol-skip-compacted", {
					sid,
					checkpoint: st.checkpoint,
					latest,
				});
				if (latest) setSession(sid, { checkpoint: latest });
				return;
			}
			const delta = buildDelta(messages, st.checkpoint);
			const cfg = getConfig();
			const gate = gateCheck({
				userTurns: delta.userTurns,
				now: Date.now(),
				lastGate: st.lastGate,
				lastIdle: st.lastIdle,
				minTurns: cfg.minUserTurns,
				debounceMs: cfg.debounceMs,
				cooldownMs: cfg.cooldownMs,
			});
			if (!gate.pass || !delta.text) {
				tuiTrace("consol-gate-blocked", {
					turns: delta.userTurns,
					pass: gate.pass,
					reason: gate.pass ? "empty-delta" : gate.reason,
				});
				return;
			}
			const { directory, worktree } = await sessionScope(sid);
			let listing: string;
			let active: string | null;
			try {
				listing = listingBlock(directory, worktree);
				active = findActiveMemory(sid, directory, worktree);
				tuiTrace("consol-scope", {
					sid,
					directory,
					worktree,
					ws: workspaceKey(directory, worktree).key,
				});
			} catch (err) {
				const key = `${sid}:${directory ?? ""}:${worktree ?? ""}`;
				tuiTrace("consol-scope-bad", {
					sid,
					directory,
					worktree,
					err: String(err),
				});
				if (!scopeWarned.has(key)) {
					scopeWarned.add(key);
					await serverToast(
						"Memory",
						`Auto-consolidation skipped: session scope "${worktree ?? directory ?? "(unknown)"}" is not a usable project folder.`,
						"error",
					);
				}
				return;
			}
			tuiTrace("consol-spawn", { sid, turns: delta.userTurns });
			await serverToast("Memory", "Consolidating memories…", "info");
			// Consume the gate up front so overlapping idles can't double-spawn
			// (the in-flight guard covers the same process; this covers restarts
			// and lets the TUI detect the spawn via lastGate). consolSeq/Status
			// is the TUI's only finish signal: the parent session emits no
			// further idle event, so the child's completion must be published.
			setSession(sid, {
				lastGate: Date.now(),
				consolSeq: (st.consolSeq ?? 0) + 1,
				consolStatus: "running",
				consolNote: undefined,
			});
			const created = unwrap<{ id?: string }>(
				await client.session.create({
					body: {
						parentID: sid,
						// Third-party notification plugins surface the child session's
						// title in OS notifications, so keep it self-explanatory.
						title: "[memory] auto-consolidation (background)",
					},
				}),
				"session.create",
			);
			const childId = created?.id;
			if (!childId) throw new Error("session.create returned no id");
			const envTimeout = Number(process.env.OPENCODE_MEMORY_TIMEOUT_MS);
			const timeoutMs =
				opts?.timeoutMs ??
				(Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 120_000);
			await Promise.race([
				client.session.prompt({
					path: { id: childId },
					body: {
						system: WRITER_SYSTEM,
						tools: WRITER_TOOLS,
						parts: [
							{
								type: "text",
								text: [
									`Active memory for this session: ${active ?? "(none yet)"}`,
									`Existing workspace memories:\n${listing}`,
									`Delta since last checkpoint${delta.truncated ? " (truncated)" : ""}:\n${delta.text}`,
								].join("\n\n"),
							},
						],
					},
				}),
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("writer timeout")), timeoutMs),
				),
			]);
			tuiTrace("consol-done", { childId });
			await serverToast("Memory", "Consolidation finished.", "success");
			setSession(sid, {
				checkpoint: delta.lastId ?? st.checkpoint,
				consolStatus: "done",
			});
		} catch (err) {
			tuiTrace("consol-error", String(err));
			await log("warn", "background consolidation failed", {
				err: String(err),
			});
			// Advance the cursor anyway so a failing span can't respawn-loop
			// (lastGate was already consumed at spawn), and tell the TUI.
			try {
				const st = getSession(sid);
				setSession(sid, {
					checkpoint: st.checkpoint,
					consolStatus: "error",
					consolNote: String(err)
						.replace(/^Error:\s*/, "")
						.slice(0, 160),
				});
			} catch {
				/* ignore */
			}
		} finally {
			inflight.delete(sid);
		}
	}

	const tools = {
		memory_list: tool({
			description:
				"List memory files (names + one-line descriptions only) for the current workspace. Call first to see what exists.",
			args: {
				scope: tool.schema
					.string()
					.optional()
					.describe(
						'"workspace" (default) or "all" (current + other workspace counts)',
					),
				limit: tool.schema
					.number()
					.optional()
					.describe("Max entries (default 50)"),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const items = listMemories(directory, worktree, args.limit ?? 50);
				if (args.scope === "all") {
					const known = knownWorkspaces();
					const others = known
						.filter((k) => k.canonical !== scopePath(directory, worktree))
						.slice(0, 20);
					return {
						title: "Memories",
						output: JSON.stringify({
							workspace: items,
							otherWorkspaces: others.map((o) => o.canonical),
						}),
						metadata: { count: items.length },
					};
				}
				return {
					title: "Memories",
					output: JSON.stringify(items),
					metadata: { count: items.length },
				};
			},
		}),

		memory_read: tool({
			description:
				"Read one or more memory files by name (batch). Returns full content + version for later edits.",
			args: {
				names: tool.schema
					.array(tool.schema.string())
					.describe('File names, e.g. ["qa-deploy-notes.md"]'),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const docs = readMemories(args.names, directory, worktree);
				return {
					title: "Memory",
					output: JSON.stringify(docs),
					metadata: { count: docs.length },
				};
			},
		}),

		memory_write: tool({
			description:
				"Create a new memory or fully rewrite one. Keep body compact bullets ≤4KB. Name is sanitized to kebab-case .md.",
			args: {
				name: tool.schema
					.string()
					.describe('Topic name, e.g. "qa-deployment-edge-extension"'),
				content: tool.schema
					.string()
					.describe("Markdown body: compact bullets only, no chat logs"),
				description: tool.schema
					.string()
					.optional()
					.describe("One-line description for listings"),
				tags: tool.schema
					.array(tool.schema.string())
					.optional()
					.describe("Tags, e.g. [qa, deploy]"),
				if_version: tool.schema
					.string()
					.optional()
					.describe("Optimistic concurrency token from memory_read"),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const doc = writeMemory(
					args.name,
					args.content,
					{
						description: args.description,
						tags: args.tags,
						if_version: args.if_version,
						sessionID: ctx.sessionID,
					},
					directory,
					worktree,
				);
				return {
					title: "Memory saved",
					output: `${doc.name} (version ${doc.version})`,
					metadata: { version: doc.version },
				};
			},
		}),

		memory_edit: tool({
			description:
				"Exact string replacement inside a memory file (preferred for in-place updates).",
			args: {
				name: tool.schema.string(),
				old: tool.schema.string().describe("Exact existing text to replace"),
				new: tool.schema.string().describe("Replacement text"),
				if_version: tool.schema.string().optional(),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const doc = editMemory(
					args.name,
					args.old,
					args.new,
					{ if_version: args.if_version, sessionID: ctx.sessionID },
					directory,
					worktree,
				);
				return {
					title: "Memory edited",
					output: `${doc.name} (version ${doc.version})`,
					metadata: { version: doc.version },
				};
			},
		}),

		memory_rename: tool({
			description:
				"Rename a memory when the session topic broadened (new name must subsume old). Old name moves to aliases.",
			args: {
				old: tool.schema.string(),
				new: tool.schema.string(),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const r = renameMemory(args.old, args.new, directory, worktree);
				return {
					title: "Memory renamed",
					output: `${r.old} → ${r.new}`,
					metadata: r,
				};
			},
		}),

		memory_delete: tool({
			description: "Delete a memory file.",
			args: {
				name: tool.schema.string(),
				if_version: tool.schema.string().optional(),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const r = deleteMemory(
					args.name,
					{ if_version: args.if_version },
					directory,
					worktree,
				);
				return { title: "Memory deleted", output: r.deleted, metadata: r };
			},
		}),

		memory_search: tool({
			description:
				"Cross-workspace search over all memories (current workspace boosted). Use to recall things written elsewhere.",
			args: {
				query: tool.schema.string(),
				scope: tool.schema
					.string()
					.optional()
					.describe('"all" (default) or "workspace"'),
				k: tool.schema
					.number()
					.optional()
					.describe("Max hits (default 5, max 20)"),
			},
			async execute(args, ctx) {
				const { directory, worktree } = ctxScope(ctx, fallback);
				const { key } = workspaceKey(directory, worktree);
				const hits = searchIndex(args.query, {
					currentKey: key,
					scope: args.scope === "workspace" ? "workspace" : "all",
					k: args.k ?? 5,
				});
				return {
					title: "Memory search",
					output: JSON.stringify(hits),
					metadata: { count: hits.length },
				};
			},
		}),

		memory_auto: tool({
			description:
				'Toggle per-session auto-memory checkpointing. Call memory_auto with on=true to enable (or "false" to stop).',
			args: {
				on: tool.schema
					.boolean()
					.describe("true to enable auto-checkpointing, false to disable"),
			},
			async execute(args, ctx) {
				const st = setSession(ctx.sessionID, { auto: args.on });
				const cfg = getConfig();
				return {
					title: "Auto-memory",
					output: args.on
						? `Auto-memory ON: idle ${Math.round(cfg.debounceMs / 1000)}s → background consolidation (skip | update | create | rename), no action needed.`
						: "Auto-memory OFF.",
					metadata: { auto: st.auto },
				};
			},
		}),
	};

	return {
		tool: tools,

		// Grant memory_* to deny-by-default agents so a fresh install works
		// without hand-editing agent frontmatter (a denied tool is hidden
		// from the model entirely; a plugin cannot approve it).
		config: async (cfg) => {
			applyMemoryAccess(cfg);
		},

		event: async ({ event }) => {
			// Proven hook: record idle + spawn the background writer when due.
			try {
				const e = event as {
					type?: string;
					sessionID?: string;
					properties?: Record<string, unknown>;
				};
				// Trace the first events so a silent hook is distinguishable
				// from a hook that never fires (bounded — no log spam).
				if (eventSeen < 40) {
					eventSeen++;
					tuiTrace("event", { type: e?.type, n: eventSeen });
				}
				if (e?.type !== "session.idle") return;
				const sid =
					e.sessionID ??
					(e.properties?.sessionID as string) ??
					(e.properties?.id as string);
				if (!sid) return;
				const dir = e.properties?.directory;
				const wt = e.properties?.worktree;
				if (typeof dir === "string" || typeof wt === "string")
					sessionDirs.set(sid, {
						directory:
							typeof dir === "string" ? dir : sessionDirs.get(sid)?.directory,
						worktree:
							typeof wt === "string" ? wt : sessionDirs.get(sid)?.worktree,
					});
				setSession(sid, { lastIdle: Date.now() });
				scheduleConsolidate(sid);
			} catch (err) {
				await log("debug", "idle hook failed", { err: String(err) });
			}
		},

		"command.execute.before": async (hookInput, output) => {
			// Deterministic toggle: command .md files always pass through the model,
			// so the state change happens here and never depends on the agent calling the tool.
			// NOTE: v1 has no skip-LLM path — the turn still runs; the agent just reports the result.
			try {
				const hi = hookInput as unknown as {
					command?: string;
					sessionID?: string;
					arguments?: string;
				};
				if (hi?.command !== "memory-auto" || !hi?.sessionID) return;
				const arg = (hi.arguments ?? "").trim().toLowerCase();
				const cur = getSession(hi.sessionID);
				const on =
					arg.startsWith("off") || arg === "false" || arg === "0"
						? false
						: arg.startsWith("on") ||
								arg === "true" ||
								arg === "1" ||
								arg === ""
							? arg === ""
								? !cur.auto
								: true
							: !cur.auto;
				setSession(hi.sessionID, { auto: on });
				const cfg = getConfig();
				const msg = on
					? `Auto-memory ON for this session: idle ${Math.round(cfg.debounceMs / 1000)}s → background consolidation (skip | update | create | rename), no action needed.`
					: "Auto-memory OFF for this session.";
				const parts = (
					output as unknown as { parts?: { type?: string; text?: string }[] }
				).parts;
				const first = Array.isArray(parts)
					? parts.find((p) => p?.type === "text" && typeof p.text === "string")
					: undefined;
				if (first) first.text = `${msg}\n\n${first.text}`;
			} catch {
				// Never throw from hooks: a throw here is an HTTP 500 and the command still runs.
			}
		},

		"experimental.chat.system.transform": async (hookInput, output) => {
			// Listing only. This hook fires on every single request, so it must
			// never touch the checkpoint or lastGate: it used to advance both,
			// which made every idle-time delta empty ("gate-blocked empty-delta")
			// and silently starved the background writer. The idle path is the
			// sole owner of consolidation state.
			try {
				const hi = hookInput as { sessionID?: string };
				const sid = hi.sessionID;
				const remembered = sid ? sessionDirs.get(sid) : undefined;
				const directory = remembered?.directory ?? fallback.directory;
				const worktree = remembered?.worktree ?? fallback.worktree;
				const listing = listingBlock(directory, worktree);
				output.system.push(
					`[opencode-memory] ${listing}\nUse memory_search to recall other workspaces; never store secrets.`,
				);
				if (transformSeen < 5) {
					transformSeen++;
					tuiTrace("transform-listing", { sid, n: transformSeen });
				}
			} catch (err) {
				await log("debug", "system.transform failed", { err: String(err) });
			}
		},

		"experimental.session.compacting": async (hookInput, output) => {
			// A pending debounce timer would fire mid/post-compaction against
			// stale pre-compaction spans — cancel it. The next idle re-arms the
			// gate on post-compaction history, and the fast-forward above skips
			// re-consolidating already-persisted content.
			try {
				const hi = hookInput as { sessionID?: string };
				const sid = hi?.sessionID;
				if (sid && spawnTokens.has(sid)) {
					spawnTokens.set(sid, (spawnTokens.get(sid) ?? 0) + 1);
					tuiTrace("consol-compact-cancel", { sid });
				}
			} catch {
				/* best-effort */
			}
			// Force-checkpoint note: durable facts already live in memories; don't duplicate chat.
			try {
				const { directory, worktree } = fallback;
				output.context.push(
					`[opencode-memory] ${listingBlock(directory, worktree, 30)}\nDurable facts already captured above persist across compaction — do not re-derive them.`,
				);
			} catch {
				/* best-effort */
			}
		},

		dispose: async () => {},
	};
};

export default MemoryPlugin;
export { MemoryPlugin };
