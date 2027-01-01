import * as fs from "node:fs";
import * as path from "node:path";
import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import { getConfig } from "./lib/config.ts";
import { type Consolidation, consolNext } from "./lib/panel.ts";
import { workspaceDir } from "./lib/scope.ts";
import { getSession, setSession } from "./lib/state.ts";
import { tuiTrace } from "./lib/tui-debug.ts";

function currentSessionID(context: Context): string | undefined {
	const route = context.ui.router.current();
	return route.type === "session" ? route.sessionID : undefined;
}

function applyAuto(context: Context, sessionID: string, on: boolean): void {
	setSession(sessionID, { auto: on });
	const cfg = getConfig();
	context.ui.toast.show({
		variant: "success",
		message: on
			? `Auto-memory ON: idle ${Math.round(cfg.debounceMs / 1000)}s → auto-consolidation.`
			: "Auto-memory OFF.",
	});
}

function registerToggleCommand(context: Context): void {
	const run = async () => {
		const sessionID = currentSessionID(context);
		if (!sessionID) {
			context.ui.toast.show({
				variant: "warning",
				message: "Open a session first.",
			});
			return;
		}
		const current = getSession(sessionID).auto;
		const choice = await context.ui.dialog.select<boolean>({
			title: `Auto-memory is ${current ? "ON" : "OFF"} — set it to:`,
			current,
			options: [
				{ title: "Enable auto-memory", value: true },
				{ title: "Disable auto-memory", value: false },
			],
		});
		if (choice === undefined) return;
		applyAuto(context, sessionID, choice);
	};

	context.keymap.layer(() => ({
		mode: "global",
		commands: [
			{
				id: "memory-auto.toggle",
				title: "Toggle auto-memory",
				description:
					"Enable or disable per-session memory checkpointing (no LLM call).",
				group: "Memory",
				palette: true,
				slash: { name: "memory-auto" },
				run,
			},
		],
	}));
}

type ToastMessage = {
	variant: "info" | "success" | "warning" | "error";
	message: string;
	duration?: number;
};

/**
 * Toasts only. Consolidation state is published by the server plugin in the
 * shared state file (consolSeq/consolStatus); the 500ms poll surfaces
 * transitions for the currently viewed session.
 */
function registerToasts(context: Context): () => void {
	const consol = new Map<string, Consolidation>();
	const consolSeen = new Map<string, string>();

	const snapWorkspace = (sessionID: string): Record<string, string> => {
		const out: Record<string, string> = {};
		try {
			const directory =
				context.data.session.get(sessionID)?.location?.directory ??
				context.location?.directory;
			if (!directory) return out;
			const { dir } = workspaceDir(directory, undefined);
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

	const syncConsolidation = (sid: string): ToastMessage | null => {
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
					snapshot: snapWorkspace(sid),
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
					snapshot: snapWorkspace(sid),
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
			const sid = currentSessionID(context);
			if (!sid) return;
			const toast = syncConsolidation(sid);
			if (toast) {
				try {
					context.ui.toast.show(toast);
				} catch {
					/* toast unavailable */
				}
			}
		} catch {
			/* never break the host */
		}
	};

	const timer = setInterval(pushLine, 500);
	if (
		typeof (timer as unknown as { unref?: () => void }).unref === "function"
	) {
		(timer as unknown as { unref: () => void }).unref();
	}
	tuiTrace("toast-mode");
	pushLine();

	return () => {
		clearInterval(timer);
	};
}

export default Plugin.define({
	id: "opencode-memory.tui",
	setup(context) {
		tuiTrace("tui-enter");
		registerToggleCommand(context);
		return registerToasts(context);
	},
});
