/**
 * opencode-memory: workspace-scoped compact memory (Claude-style MD files).
 *
 * Scope: git worktree root when in a repo, else cwd. Storage root defaults to
 * %LOCALAPPDATA%/opencode-memory (win) or $XDG_DATA_HOME/opencode-memory,
 * overridable via OPENCODE_MEMORY_DIR.
 */
import { type Plugin, tool } from "@opencode-ai/plugin";
import { getConfig } from "./lib/config.ts";
import { buildDelta, type ChatMessage, gateCheck } from "./lib/delta.ts";
import { parseFile } from "./lib/frontmatter.ts";
import {
	knownWorkspaces,
	scopePath,
	workspaceDir,
	workspaceKey,
} from "./lib/scope.ts";
import { searchIndex } from "./lib/search.ts";
import { getSession, setSession } from "./lib/state.ts";
import {
	deleteMemory,
	editMemory,
	listMemories,
	readMemories,
	renameMemory,
	writeMemory,
} from "./lib/store.ts";

function unwrap<T>(res: unknown, what: string): T {
	if (res && typeof res === "object" && ("data" in res || "error" in res)) {
		const r = res as { data?: T; error?: unknown };
		if (r.error)
			throw new Error(`memory: ${what} failed: ${JSON.stringify(r.error)}`);
		return r.data as T;
	}
	return res as T;
}

function ctxScope(
	ctx: { directory?: string; worktree?: string },
	fallback: { directory?: string; worktree?: string },
) {
	const directory = ctx.directory ?? fallback.directory;
	const worktree = ctx.worktree ?? fallback.worktree;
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

function judgePrompt(opts: {
	delta: string;
	active: string | null;
	listing: string;
	truncated: boolean;
}): string {
	return [
		"[opencode-memory checkpoint — auto-memory is ON]",
		"Decide now: skip | update | create | rename. Use memory tools; keep files ≤4KB, compact bullets, no chat logs, no secrets.",
		"Write ONLY when a unit of work concluded (decision made, root cause found, config settled). Skip chit-chat, mid-task exploration, transient or uncertain items.",
		opts.active
			? `Active memory for this session: ${opts.active} → update it in place (memory_edit/memory_write).`
			: "No active memory for this session yet → create one with a kebab-case name matching the session topic (≤50 chars + .md).",
		"Rename (memory_rename) ONLY if the topic broadened and the new name subsumes the old; unrelated drift → create a new file instead.",
		`Existing workspace memories:\n${opts.listing}`,
		`Delta since last checkpoint${opts.truncated ? " (truncated)" : ""}:\n${opts.delta || "(no new messages)"}`,
	].join("\n");
}

const MemoryPlugin: Plugin = async (input) => {
	const { client } = input;
	const fallback = {
		directory: input.directory as string | undefined,
		worktree: input.worktree as string | undefined,
	};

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
				return {
					title: "Auto-memory",
					output: args.on
						? "Auto-memory ON: after idle + 3 new user turns you will get a checkpoint nudge in system context. Create/update/rename via memory tools, or skip."
						: "Auto-memory OFF.",
					metadata: { auto: st.auto },
				};
			},
		}),
	};

	return {
		tool: tools,

		event: async ({ event }) => {
			// Free debounce signal: record last idle per session (best-effort).
			try {
				const e = event as {
					type?: string;
					sessionID?: string;
					properties?: Record<string, string>;
				};
				if (e?.type !== "session.idle") return;
				const sid = e.sessionID ?? e.properties?.sessionID ?? e.properties?.id;
				if (sid) setSession(sid, { lastIdle: Date.now() });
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
				const msg = on
					? "Auto-memory ON for this session: after idle + 3 new user turns a checkpoint nudge appears in system context (skip | update | create | rename)."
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
			try {
				const hi = hookInput as { sessionID?: string };
				const { directory, worktree } = fallback;
				// Always inject the cheap listing so the agent knows what exists (no extra tool call).
				const listing = listingBlock(directory, worktree);
				output.system.push(
					`[opencode-memory] ${listing}\nUse memory_search to recall other workspaces; never store secrets.`,
				);

				const sid = hi.sessionID;
				if (!sid || !getSession(sid).auto) return;
				const st = getSession(sid);
				let messages: ChatMessage[] = [];
				try {
					messages = unwrap<ChatMessage[]>(
						await client.session.messages({ path: { id: sid } }),
						"session.messages",
					);
				} catch (err) {
					await log("debug", "delta fetch failed", { err: String(err) });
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
				if (!gate.pass || !delta.text) return;
				// Find active memory for this session (latest file listing this session).
				let active: string | null = null;
				try {
					const { dir } = workspaceDir(directory, worktree);
					const { readdirSync, readFileSync } = await import("node:fs");
					const { join } = await import("node:path");
					for (const f of readdirSync(dir).filter((x: string) =>
						x.endsWith(".md"),
					)) {
						try {
							const { data } = parseFile(readFileSync(join(dir, f), "utf8"));
							if (data.sessions?.includes(sid)) active = f;
						} catch {
							/* skip */
						}
					}
				} catch {
					/* best-effort */
				}
				output.system.push(
					judgePrompt({
						delta: delta.text,
						active,
						listing,
						truncated: delta.truncated,
					}),
				);
				// Advance cursor even on skip so we never re-nag the same span.
				setSession(sid, {
					lastGate: Date.now(),
					checkpoint: delta.lastId ?? st.checkpoint,
				});
			} catch (err) {
				await log("debug", "system.transform failed", { err: String(err) });
			}
		},

		"experimental.session.compacting": async (_hookInput, output) => {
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
