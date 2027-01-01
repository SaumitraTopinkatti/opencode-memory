/**
 * opencode-memory: workspace-scoped compact memory (markdown files with frontmatter).
 *
 * Scope: git worktree root when in a repo, else cwd. Storage root defaults to
 * %LOCALAPPDATA%/opencode-memory (win) or $XDG_DATA_HOME/opencode-memory,
 * overridable via OPENCODE_MEMORY_DIR.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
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
import {
	deleteMemory,
	editMemory,
	listMemories,
	readMemories,
	renameMemory,
	writeMemory,
} from "./lib/store.ts";
import { tuiTrace } from "./lib/tui-debug.ts";

const ENTRY_KEY = "opencode-memory";
const WRITER_AGENT = "memory-writer";

type Scope = { directory?: string; worktree?: string };

const WRITER_SYSTEM = [
	"You are a memory clerk. You consolidate durable session knowledge into compact workspace memory files.",
	"Rules: keep each file ≤4KB, compact bullets, no chat logs, no secrets, no chit-chat.",
	"Decide: skip (nothing durable concluded) | update (edit the session's active file in place) | create (kebab-case name matching the topic, ≤50 chars + .md) | rename (only when the topic broadened and the new name subsumes the old — old name goes to aliases automatically).",
	"Use memory_read first when updating. Reply with one line stating what you did.",
].join(" ");

// v2 permission model: ordered rules, last match wins, base policy allows "*".
// Deny everything first, then re-allow only the memory tools — the writer must
// not reach shell (v2 name for bash), edit (covers write/patch), subagent (v2
// name for task), webfetch, websearch, or anything else.
const WRITER_PERMISSIONS = [
	{ action: "*", resource: "*", effect: "deny" as const },
	{ action: "memory_*", resource: "*", effect: "allow" as const },
];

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

function listingText(directory?: string, worktree?: string): string {
	return `[opencode-memory] ${listingBlock(directory, worktree)}\nUse memory_search to recall other workspaces; never store secrets. Durable facts captured in memories persist across compaction — do not re-derive them.`;
}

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
				const { data } = parseFile(fs.readFileSync(path.join(dir, f), "utf8"));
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

export default Plugin.define({
	id: "opencode-memory",
	async setup(ctx) {
		const fallback: Scope = {
			directory: ctx.location.directory,
			worktree: undefined,
		};
		tuiTrace("server-scope", {
			directory: fallback.directory,
			worktree: fallback.worktree,
			cwd: process.cwd(),
		});

		const sessionDirs = new Map<string, Scope>();
		const scopeWarned = new Set<string>();
		let eventSeen = 0;
		let transformSeen = 0;
		const inflight = new Set<string>();
		const spawnTokens = new Map<string, number>();

		async function sessionScope(sid: string): Promise<Scope> {
			try {
				const s = await ctx.session.get({ sessionID: sid });
				const directory =
					s?.location?.directory ?? sessionDirs.get(sid)?.directory;
				if (directory) {
					const merged = {
						directory,
						worktree: sessionDirs.get(sid)?.worktree,
					};
					sessionDirs.set(sid, merged);
					return merged;
				}
			} catch {
				/* fall through to remembered scope */
			}
			return sessionDirs.get(sid) ?? fallback;
		}

		async function scopeFor(sessionID?: string): Promise<Scope> {
			if (!sessionID) return fallback;
			const cached = sessionDirs.get(sessionID);
			if (cached?.directory) return cached;
			return await sessionScope(sessionID);
		}

		async function syncInstructions(
			sid: string,
			scope: Scope,
			pushTo?: { system: { type: "text"; text: string }[] },
		): Promise<void> {
			try {
				const text = listingText(scope.directory, scope.worktree);
				const entries = await ctx.session.instructions.entry.list({
					sessionID: sid,
				});
				const existing = entries.find((e) => e.key === ENTRY_KEY);
				if (existing && existing.value === text) return;
				await ctx.session.instructions.entry.put({
					sessionID: sid,
					key: ENTRY_KEY,
					value: text,
				});
				pushTo?.system.push({ type: "text", text });
				if (transformSeen < 5) {
					transformSeen++;
					tuiTrace("instruction-listing", { sid, n: transformSeen });
				}
			} catch (err) {
				tuiTrace("instruction-sync-fail", String(err));
			}
		}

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
			let childId: string | undefined;
			try {
				const st = getSession(sid);
				if (!st.auto) return;
				let messages: ChatMessage[];
				try {
					messages = (await ctx.session.context({
						sessionID: sid,
					})) as unknown as ChatMessage[];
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
				const scope = await sessionScope(sid);
				const { directory, worktree } = scope;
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
						console.warn(
							`memory: auto-consolidation skipped: session scope "${worktree ?? directory ?? "(unknown)"}" is not a usable project folder.`,
						);
					}
					return;
				}
				tuiTrace("consol-spawn", { sid, turns: delta.userTurns });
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
				const parent = await ctx.session
					.get({ sessionID: sid })
					.catch(() => undefined);
				const created = await ctx.session.create({
					title: "[memory] auto-consolidation (background)",
					agent: WRITER_AGENT,
					...(parent?.model ? { model: parent.model } : {}),
					...(directory ? { location: { directory } } : {}),
				});
				childId = created?.id;
				if (!childId) throw new Error("session.create returned no id");
				const envTimeout = Number(process.env.OPENCODE_MEMORY_TIMEOUT_MS);
				const timeoutMs =
					opts?.timeoutMs ??
					(Number.isFinite(envTimeout) && envTimeout > 0
						? envTimeout
						: 120_000);
				const promptText = [
					`Active memory for this session: ${active ?? "(none yet)"}`,
					`Existing workspace memories:\n${listing}`,
					`Delta since last checkpoint${delta.truncated ? " (truncated)" : ""}:\n${delta.text}`,
				].join("\n\n");
				await Promise.race([
					(async () => {
						await ctx.session.prompt({
							sessionID: childId,
							text: promptText,
						});
						await ctx.session.wait({ sessionID: childId });
					})(),
					new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error("writer timeout")), timeoutMs),
					),
				]);
				tuiTrace("consol-done", { childId });
				setSession(sid, {
					checkpoint: delta.lastId ?? st.checkpoint,
					consolStatus: "done",
				});
				void syncInstructions(sid, scope);
			} catch (err) {
				tuiTrace("consol-error", String(err));
				console.warn("memory: background consolidation failed:", String(err));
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
				if (childId)
					await ctx.session.remove({ sessionID: childId }).catch(() => {});
				inflight.delete(sid);
			}
		}

		await ctx.agent.transform((editor) => {
			editor.update(WRITER_AGENT, (agent) => {
				agent.description =
					"Background memory consolidation clerk (internal, hidden).";
				agent.mode = "subagent";
				agent.hidden = true;
				agent.system = WRITER_SYSTEM;
				agent.permissions = WRITER_PERMISSIONS;
			});
		});

		await ctx.tool.transform((editor) => {
			editor.add({
				name: "memory_list",
				description:
					"List memory files (names + one-line descriptions only) for the current workspace. Call first to see what exists.",
				input: {
					type: "object",
					properties: {
						scope: {
							type: "string",
							enum: ["workspace", "all"],
							description:
								'"workspace" (default) or "all" (current + other workspace counts)',
						},
						limit: {
							type: "number",
							description: "Max entries (default 50)",
						},
					},
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as { scope?: string; limit?: number };
					const scope = await scopeFor(context.sessionID);
					const items = listMemories(
						scope.directory,
						scope.worktree,
						args.limit ?? 50,
					);
					if (args.scope === "all") {
						const known = knownWorkspaces();
						const others = known
							.filter(
								(k) =>
									k.canonical !== scopePath(scope.directory, scope.worktree),
							)
							.slice(0, 20);
						return {
							content: JSON.stringify({
								workspace: items,
								otherWorkspaces: others.map((o) => o.canonical),
							}),
							metadata: { title: "Memories", count: items.length },
						};
					}
					return {
						content: JSON.stringify(items),
						metadata: { title: "Memories", count: items.length },
					};
				},
			});

			editor.add({
				name: "memory_read",
				description:
					"Read one or more memory files by name (batch). Returns full content + version for later edits.",
				input: {
					type: "object",
					properties: {
						names: {
							type: "array",
							items: { type: "string" },
							description: 'File names, e.g. ["qa-deploy-notes.md"]',
						},
					},
					required: ["names"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as { names: string[] };
					const scope = await scopeFor(context.sessionID);
					const docs = readMemories(
						args.names,
						scope.directory,
						scope.worktree,
					);
					return {
						content: JSON.stringify(docs),
						metadata: { title: "Memory", count: docs.length },
					};
				},
			});

			editor.add({
				name: "memory_write",
				description:
					"Create a new memory or fully rewrite one. Keep body compact bullets ≤4KB. Name is sanitized to kebab-case .md.",
				input: {
					type: "object",
					properties: {
						name: {
							type: "string",
							description: 'Topic name, e.g. "qa-deployment-edge-extension"',
						},
						content: {
							type: "string",
							description: "Markdown body: compact bullets only, no chat logs",
						},
						description: {
							type: "string",
							description: "One-line description for listings",
						},
						tags: {
							type: "array",
							items: { type: "string" },
							description: "Tags, e.g. [qa, deploy]",
						},
						if_version: {
							type: "string",
							description: "Optimistic concurrency token from memory_read",
						},
					},
					required: ["name", "content"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as {
						name: string;
						content: string;
						description?: string;
						tags?: string[];
						if_version?: string;
					};
					const scope = await scopeFor(context.sessionID);
					const doc = writeMemory(
						args.name,
						args.content,
						{
							description: args.description,
							tags: args.tags,
							if_version: args.if_version,
							sessionID: context.sessionID,
						},
						scope.directory,
						scope.worktree,
					);
					void syncInstructions(context.sessionID, scope);
					return {
						content: `${doc.name} (version ${doc.version})`,
						metadata: { title: "Memory saved", version: doc.version },
					};
				},
			});

			editor.add({
				name: "memory_edit",
				description:
					"Exact string replacement inside a memory file (preferred for in-place updates).",
				input: {
					type: "object",
					properties: {
						name: { type: "string" },
						old: {
							type: "string",
							description: "Exact existing text to replace",
						},
						new: { type: "string", description: "Replacement text" },
						if_version: { type: "string" },
					},
					required: ["name", "old", "new"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as {
						name: string;
						old: string;
						new: string;
						if_version?: string;
					};
					const scope = await scopeFor(context.sessionID);
					const doc = editMemory(
						args.name,
						args.old,
						args.new,
						{
							if_version: args.if_version,
							sessionID: context.sessionID,
						},
						scope.directory,
						scope.worktree,
					);
					void syncInstructions(context.sessionID, scope);
					return {
						content: `${doc.name} (version ${doc.version})`,
						metadata: { title: "Memory edited", version: doc.version },
					};
				},
			});

			editor.add({
				name: "memory_rename",
				description:
					"Rename a memory when the session topic broadened (new name must subsume old). Old name moves to aliases.",
				input: {
					type: "object",
					properties: {
						old: { type: "string" },
						new: { type: "string" },
					},
					required: ["old", "new"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as { old: string; new: string };
					const scope = await scopeFor(context.sessionID);
					const r = renameMemory(
						args.old,
						args.new,
						scope.directory,
						scope.worktree,
					);
					void syncInstructions(context.sessionID, scope);
					return {
						content: `${r.old} → ${r.new}`,
						metadata: { title: "Memory renamed", ...r },
					};
				},
			});

			editor.add({
				name: "memory_delete",
				description: "Delete a memory file.",
				input: {
					type: "object",
					properties: {
						name: { type: "string" },
						if_version: { type: "string" },
					},
					required: ["name"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as { name: string; if_version?: string };
					const scope = await scopeFor(context.sessionID);
					const r = deleteMemory(
						args.name,
						{ if_version: args.if_version },
						scope.directory,
						scope.worktree,
					);
					void syncInstructions(context.sessionID, scope);
					return {
						content: String(r.deleted),
						metadata: { title: "Memory deleted", ...r },
					};
				},
			});

			editor.add({
				name: "memory_search",
				description:
					"Cross-workspace search over all memories (current workspace boosted). Use to recall things written elsewhere.",
				input: {
					type: "object",
					properties: {
						query: { type: "string" },
						scope: {
							type: "string",
							enum: ["all", "workspace"],
							description: '"all" (default) or "workspace"',
						},
						k: {
							type: "number",
							description: "Max hits (default 5, max 20)",
						},
					},
					required: ["query"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as {
						query: string;
						scope?: string;
						k?: number;
					};
					const scope = await scopeFor(context.sessionID);
					const { key } = workspaceKey(scope.directory, scope.worktree);
					const hits = searchIndex(args.query, {
						currentKey: key,
						scope: args.scope === "workspace" ? "workspace" : "all",
						k: args.k ?? 5,
					});
					return {
						content: JSON.stringify(hits),
						metadata: { title: "Memory search", count: hits.length },
					};
				},
			});

			editor.add({
				name: "memory_auto",
				description:
					'Toggle per-session auto-memory checkpointing. Call memory_auto with on=true to enable (or "false" to stop).',
				input: {
					type: "object",
					properties: {
						on: {
							type: "boolean",
							description:
								"true to enable auto-checkpointing, false to disable",
						},
					},
					required: ["on"],
					additionalProperties: false,
				},
				async execute(input, context) {
					const args = input as { on: boolean };
					const st = setSession(context.sessionID, { auto: args.on });
					const cfg = getConfig();
					return {
						content: args.on
							? `Auto-memory ON: idle ${Math.round(cfg.debounceMs / 1000)}s → background consolidation (skip | update | create | rename), no action needed.`
							: "Auto-memory OFF.",
						metadata: { title: "Auto-memory", auto: st.auto },
					};
				},
			});
		});

		await ctx.session.hook("context", async (event) => {
			try {
				const scope = await sessionScope(event.sessionID);
				await syncInstructions(event.sessionID, scope, event);
			} catch (err) {
				tuiTrace("context-hook-fail", String(err));
			}
		});

		const controller = new AbortController();
		void (async () => {
			try {
				for await (const event of ctx.event.subscribe({
					signal: controller.signal,
				})) {
					try {
						if (eventSeen < 25) {
							eventSeen++;
							tuiTrace("event", { type: event.type, n: eventSeen });
						}
						if (
							event.type !== "session.idle" &&
							event.type !== "session.execution.succeeded"
						)
							continue;
						const sid = event.data?.sessionID;
						if (!sid) continue;
						if (!getSession(sid).auto) continue;
						tuiTrace("idle-trigger", { type: event.type, sid });
						setSession(sid, { lastIdle: Date.now() });
						scheduleConsolidate(sid);
					} catch (err) {
						tuiTrace("idle-hook-fail", String(err));
					}
				}
			} catch (err) {
				if (!controller.signal.aborted) tuiTrace("event-sub-fail", String(err));
			}
		})();

		return () => controller.abort();
	},
});
