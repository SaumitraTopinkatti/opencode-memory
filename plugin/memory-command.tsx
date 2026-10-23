import * as fs from "node:fs";
import * as path from "node:path";
import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui";
import { getConfig } from "./lib/config.ts";
import {
	buildPanelLine,
	type Consolidation,
	consolNext,
	type Phase,
	shortLabel,
} from "./lib/panel.ts";
import { workspaceDir } from "./lib/scope.ts";
import { getSession, setSession } from "./lib/state.ts";
import { listMemories } from "./lib/store.ts";
import { tuiTrace } from "./lib/tui-debug.ts";

function currentSessionID(api: TuiPluginApi): string | undefined {
	const route = api.route.current;
	if (route.name !== "session") return undefined;
	const sid = (route.params as { sessionID?: unknown } | undefined)?.sessionID;
	return typeof sid === "string" ? sid : undefined;
}

function applyAuto(api: TuiPluginApi, sessionID: string, on: boolean): void {
	setSession(sessionID, { auto: on });
	const cfg = getConfig();
	api.ui.toast({
		variant: "success",
		message: on
			? `Auto-memory ON: idle ${Math.round(cfg.debounceMs / 1000)}s → auto-consolidation.`
			: "Auto-memory OFF.",
	});
}

function registerToggleCommand(api: TuiPluginApi): void {
	const run = () => {
		const sessionID = currentSessionID(api);
		if (!sessionID) {
			api.ui.toast({ variant: "warning", message: "Open a session first." });
			return;
		}
		const current = getSession(sessionID).auto;
		api.ui.dialog.replace(() =>
			api.ui.DialogSelect({
				title: `Auto-memory is ${current ? "ON" : "OFF"} — set it to:`,
				options: [
					{ title: "Enable auto-memory", value: true },
					{ title: "Disable auto-memory", value: false },
				],
				current,
				onSelect: (option) => {
					api.ui.dialog.clear();
					applyAuto(api, sessionID, option.value);
				},
			}),
		);
	};

	const command = {
		namespace: "palette",
		name: "memory-auto.toggle",
		title: "Toggle auto-memory",
		desc: "Enable or disable per-session memory checkpointing (no LLM call).",
		category: "Memory",
		slashName: "memory-auto",
		run,
	};

	const keymap = (
		api as unknown as { keymap?: { registerLayer?: (l: unknown) => void } }
	).keymap;
	if (keymap?.registerLayer) {
		keymap.registerLayer({ commands: [command] });
		return;
	}

	const unregister = api.command?.register(() => [
		{
			title: command.title,
			value: command.name,
			description: command.desc,
			category: command.category,
			slash: { name: command.slashName },
			onSelect: run,
		},
	]);
	if (unregister) api.lifecycle.onDispose(unregister);
}

type CountCache = { at: number; dir: string; count: number };

/**
 * Right-side panel: idle summary + live loader while a memory_* tool runs.
 * State arrives over the TUI event bus (no polling of files):
 * session.next.tool.called → writing, .success/.failed → saved/failed.
 */
function registerMemoryPanel(api: TuiPluginApi): void {
	tuiTrace("panel-enter");
	const active = new Map<string, Phase>();
	const consol = new Map<string, Consolidation>();
	const consolSeen = new Map<string, string>();
	const countCache: CountCache = { at: 0, dir: "", count: 0 };

	const wsDir = (): string | undefined => {
		try {
			const s = api.state as unknown as {
				path?: { directory?: unknown; worktree?: unknown };
			};
			const directory =
				typeof s.path?.directory === "string" ? s.path.directory : undefined;
			const worktree =
				typeof s.path?.worktree === "string" ? s.path.worktree : undefined;
			return workspaceDir(directory, worktree).dir;
		} catch {
			return undefined;
		}
	};

	const snapWorkspace = (): Record<string, string> => {
		const out: Record<string, string> = {};
		try {
			const dir = wsDir();
			if (!dir) return out;
			for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md"))) {
				try {
					out[f] = fs.readFileSync(path.join(dir, f), "utf8");
				} catch {
					/* skip */
				}
			}
		} catch {
			/* best-effort */
		}
		return out;
	};

	const stateDir = (): string | undefined => {
		try {
			const s = api.state as unknown as {
				path?: { directory?: unknown };
			};
			return typeof s.path?.directory === "string"
				? s.path.directory
				: undefined;
		} catch {
			return undefined;
		}
	};

	const fileCount = (now: number): number => {
		const dir = stateDir();
		if (!dir) return 0;
		if (countCache.dir === dir && now - countCache.at < 2000)
			return countCache.count;
		let count = 0;
		try {
			count = listMemories(dir, undefined, 1000).length;
		} catch {
			count = 0;
		}
		countCache.at = now;
		countCache.dir = dir;
		countCache.count = count;
		return count;
	};

	const lineForSession = (sessionID: string | undefined): string => {
		const now = Date.now();
		const st = sessionID ? getSession(sessionID) : null;
		let messages: { id?: string; role?: string }[] = [];
		if (sessionID) {
			try {
				messages = api.state.session.messages(sessionID) as unknown as {
					id?: string;
					role?: string;
				}[];
			} catch {
				messages = [];
			}
		}
		const cfg = getConfig();
		// Consolidation state is published by the server in the shared state
		// file (consolSeq/consolStatus): the parent session emits no idle event
		// when the background writer finishes, so polling is the finish signal.
		const consolidation: Consolidation = consolNext(
			consol.get(sessionID ?? "") ?? { kind: "idle" },
			now,
			{ type: "tick" },
		);
		consol.set(sessionID ?? "", consolidation);
		return buildPanelLine({
			active,
			sessionID,
			auto: st?.auto ?? false,
			checkpoint: st?.checkpoint ?? null,
			messages,
			now,
			lastGate: st?.lastGate ?? 0,
			lastIdle: st?.lastIdle ?? 0,
			count: fileCount(now),
			thresholds: {
				minTurns: cfg.minUserTurns,
				debounceMs: cfg.debounceMs,
				cooldownMs: cfg.cooldownMs,
			},
			consolidation,
		});
	};

	// Notifications replace the panel (the host never re-renders slot
	// content on timers — verified by trace). The 500ms interval is the only
	// reliable clock: it polls the shared state file for consolidation
	// transitions published by the server plugin.
	let lastTraced = "";

	/** Returns a toast for a server-published consolidation transition. */
	const syncConsolidation = (
		sid: string,
	): {
		variant: "info" | "success" | "error";
		message: string;
		duration?: number;
	} | null => {
		const st = getSession(sid);
		// Status changes without a seq bump (running → done/error), so the
		// identity is the pair — comparing the seq alone hid every finish.
		const key = `${st.consolSeq}:${st.consolStatus}`;
		const seen = consolSeen.get(sid);
		if (seen === key) return null;
		consolSeen.set(sid, key);
		// First observation of a session: record it, never replay past toasts
		// (a TUI restart would otherwise announce an old consolidation).
		if (seen === undefined) return null;
		const now = Date.now();
		if (st.consolStatus === "running") {
			consol.set(
				sid,
				consolNext({ kind: "idle" }, now, {
					type: "nudge",
					snapshot: snapWorkspace(),
				}),
			);
			tuiTrace("consol-start", st.consolSeq);
			return {
				variant: "info",
				message: "Consolidating memories…",
				// Typical run is ~20s; toasts cannot be dismissed, so keep the
				// stale spinner short-lived rather than 120s.
				duration: 45_000,
			};
		}
		if (st.consolStatus === "done") {
			const prev = consol.get(sid) ?? { kind: "idle" as const };
			let message = "Memory updated";
			if (prev.kind === "consolidating") {
				const next = consolNext(prev, now, {
					type: "idle",
					snapshot: snapWorkspace(),
				});
				consol.set(sid, next);
				if (next.kind === "done") {
					message =
						next.added + next.removed > 0
							? `Memory updated: +${next.added}/-${next.removed}`
							: "Memory check: no changes";
				}
			} else {
				consol.set(sid, { kind: "idle" });
			}
			tuiTrace("consol-done-toast", message);
			return { variant: "success", message, duration: 15_000 };
		}
		if (st.consolStatus === "error") {
			consol.set(sid, { kind: "idle" });
			const note = st.consolNote ? `: ${st.consolNote}` : "";
			tuiTrace("consol-error-toast", note);
			return {
				variant: "error",
				message: `Memory update failed${note}`,
				duration: 20_000,
			};
		}
		return null;
	};

	const pushLine = () => {
		try {
			const sid = currentSessionID(api);
			if (sid) {
				const toast = syncConsolidation(sid);
				if (toast) {
					try {
						api.ui.toast(toast);
					} catch {
						/* toast unavailable */
					}
				}
			}
			const line = lineForSession(sid);
			if (line !== lastTraced) {
				lastTraced = line;
				tuiTrace("panel-push", line);
			}
		} catch {
			/* never break the host */
		}
	};

	const disposers: (() => void)[] = [];
	try {
		disposers.push(
			api.event.on("session.next.tool.called", (e) => {
				try {
					const p = e.properties as {
						sessionID?: unknown;
						tool?: unknown;
						input?: unknown;
					};
					if (typeof p.tool !== "string" || !p.tool.startsWith("memory_"))
						return;
					if (typeof p.sessionID !== "string") return;
					active.set(p.sessionID, {
						kind: "writing",
						tool: p.tool,
						label: shortLabel(
							p.tool,
							p.input as Record<string, unknown> | undefined,
						),
						startedAt: Date.now(),
					});
					tuiTrace("tool-called", p.tool);
					const cc = consol.get(p.sessionID);
					if (cc?.kind === "consolidating")
						consol.set(
							p.sessionID,
							consolNext(cc, Date.now(), { type: "activity" }),
						);
					pushLine();
				} catch {
					/* never break the host */
				}
			}),
		);
		disposers.push(
			api.event.on("session.next.tool.success", (e) => {
				try {
					const p = e.properties as { sessionID?: unknown; callID?: unknown };
					if (typeof p.sessionID !== "string") return;
					const cur = active.get(p.sessionID);
					if (!cur || cur.kind !== "writing") return;
					active.set(p.sessionID, {
						kind: "saved",
						label: cur.label,
						at: Date.now(),
					});
					try {
						api.ui.toast({
							variant: "success",
							message: `Memory saved: ${cur.label}`,
						});
					} catch {
						/* toast unavailable */
					}
					pushLine();
				} catch {
					/* never break the host */
				}
			}),
		);
		disposers.push(
			api.event.on("session.next.tool.failed", (e) => {
				try {
					const p = e.properties as { sessionID?: unknown };
					if (typeof p.sessionID !== "string") return;
					const cur = active.get(p.sessionID);
					if (!cur || cur.kind !== "writing") return;
					active.set(p.sessionID, {
						kind: "failed",
						label: cur.label,
						at: Date.now(),
					});
					try {
						api.ui.toast({
							variant: "error",
							message: `Memory failed: ${cur.label}`,
						});
					} catch {
						/* toast unavailable */
					}
					pushLine();
				} catch {
					/* never break the host */
				}
			}),
		);
		// session.idle is intentionally not used: the parent session does not
		// emit idle again once the background writer child finishes.
	} catch {
		/* event bus unavailable — panel still shows idle summary */
	}

	// Notifications replace the panel (the host never re-renders slot
	// content on timers — verified by trace). The 500ms interval keeps
	// nudge/consolidation detection moving; toasts fire on transitions.
	const timer = setInterval(pushLine, 500);
	if (
		typeof (timer as unknown as { unref?: () => void }).unref === "function"
	) {
		(timer as unknown as { unref: () => void }).unref();
	}

	// No sidebar slot: the host mounts slot content once and never refreshes
	// it, so a live panel is impossible. Toasts (proven channel) carry the
	// same states instead. See memory file 2026-10-22 for the full story.
	tuiTrace("panel-removed-toast-mode");
	pushLine();

	api.lifecycle.onDispose(() => {
		clearInterval(timer);
		for (const d of disposers) {
			try {
				d();
			} catch {
				/* ignore */
			}
		}
	});
}

const plugin: TuiPluginModule & { id: string } = {
	id: "memory-auto.command",
	async tui(api) {
		tuiTrace("tui-enter");
		registerToggleCommand(api);
		registerMemoryPanel(api);
	},
};

export default plugin;
