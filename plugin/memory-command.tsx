import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui";
import { getConfig } from "./lib/config.ts";
import {
	buildPanelLine,
	needsTick,
	type Phase,
	shortLabel,
} from "./lib/panel.ts";
import { getSession, setSession } from "./lib/state.ts";
import { listMemories } from "./lib/store.ts";

function currentSessionID(api: TuiPluginApi): string | undefined {
	const route = api.route.current;
	if (route.name !== "session") return undefined;
	const sid = (route.params as { sessionID?: unknown } | undefined)?.sessionID;
	return typeof sid === "string" ? sid : undefined;
}

function applyAuto(api: TuiPluginApi, sessionID: string, on: boolean): void {
	setSession(sessionID, { auto: on });
	api.ui.toast({
		variant: "success",
		message: on
			? "Auto-memory ON: checkpoint nudge after idle + 3 new user turns."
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
	const active = new Map<string, Phase>();
	const countCache: CountCache = { at: 0, dir: "", count: 0 };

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
		});
	};

	const render = () => {
		try {
			api.renderer.requestRender();
		} catch {
			/* host gone */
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
					render();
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
					render();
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
					render();
				} catch {
					/* never break the host */
				}
			}),
		);
	} catch {
		/* event bus unavailable — panel still shows idle summary */
	}

	let lastLine = "";
	const timer = setInterval(() => {
		try {
			const now = Date.now();
			if (needsTick(active, now)) {
				lastLine = "";
				render();
				return;
			}
			const sid = currentSessionID(api);
			if (!sid || !getSession(sid).auto) return;
			const line = lineForSession(sid);
			if (line !== lastLine) {
				lastLine = line;
				render();
			}
		} catch {
			/* never break the host */
		}
	}, 150);
	if (
		typeof (timer as unknown as { unref?: () => void }).unref === "function"
	) {
		(timer as unknown as { unref: () => void }).unref();
	}

	try {
		api.slots.register({
			order: 900,
			slots: {
				sidebar_content: () => (
					<box paddingLeft={1} paddingRight={1}>
						<text>{lineForSession(currentSessionID(api))}</text>
					</box>
				),
			},
		});
	} catch {
		/* slots unavailable — command still works */
	}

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
		registerToggleCommand(api);
		registerMemoryPanel(api);
	},
};

export default plugin;
