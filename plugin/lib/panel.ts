export const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SAVED_MS = 4000;

export type Phase =
	| { kind: "idle" }
	| { kind: "writing"; tool: string; label: string; startedAt: number }
	| { kind: "saved"; label: string; at: number }
	| { kind: "failed"; label: string; at: number };

/** Short label for a memory tool call, e.g. "memory_write qa-deploy". */
export function shortLabel(
	tool: string,
	input?: Record<string, unknown>,
): string {
	const name = typeof input?.name === "string" ? (input.name as string) : "";
	const base = name.replace(/\.md$/i, "");
	return base ? `${tool} ${base}` : tool;
}

export function phaseFor(
	active: Map<string, Phase>,
	sessionID: string | undefined,
	now: number,
): Phase {
	if (!sessionID) return { kind: "idle" };
	const ph = active.get(sessionID) ?? { kind: "idle" as const };
	if ((ph.kind === "saved" || ph.kind === "failed") && now - ph.at > SAVED_MS) {
		active.delete(sessionID);
		return { kind: "idle" };
	}
	return ph;
}

export function lineFor(opts: {
	phase: Phase;
	auto: boolean;
	count: number;
	now: number;
	countdown?: string | null;
}): string {
	const head = "🧠 memory";
	const { phase, auto, count, now: t, countdown } = opts;
	if (phase.kind === "writing") {
		const frame = FRAMES[Math.floor(t / 120) % FRAMES.length];
		return `${head} ${frame} ${phase.label}…`;
	}
	if (phase.kind === "saved") return `${head} ✓ ${phase.label}`;
	if (phase.kind === "failed") return `${head} ✗ ${phase.label}`;
	if (auto && countdown) return `${head} · ${countdown} · ${count} files`;
	if (auto && autoReady(opts))
		return `${head} · checkpoint ready · ${count} files`;
	return `${head} · auto ${auto ? "ON" : "OFF"} · ${count} files`;
}

function autoReady(opts: {
	auto: boolean;
	countdown?: string | null;
}): boolean {
	return !!opts.auto && opts.countdown === null;
}

export const GATE_TURNS = 3;
export const DEBOUNCE_MS = 15_000;
export const COOLDOWN_MS = 5 * 60_000;

/** True when any entry needs animation/expiry ticks. */
export function needsTick(active: Map<string, Phase>, now: number): boolean {
	for (const ph of active.values()) {
		if (ph.kind === "writing") return true;
		if (
			(ph.kind === "saved" || ph.kind === "failed") &&
			now - ph.at <= SAVED_MS
		)
			return true;
	}
	return false;
}

export function userTurnsSince(
	messages: { id?: string; role?: string }[],
	sinceId: string | null,
): number {
	let start = 0;
	if (sinceId) {
		const i = messages.findIndex((m) => m.id === sinceId);
		if (i >= 0) start = i + 1;
	}
	let n = 0;
	for (let i = start; i < messages.length; i++) {
		if (messages[i].role === "user") n++;
	}
	return n;
}

function fmtCooldown(ms: number): string {
	const s = Math.ceil(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Countdown segment for the panel, or null when the gate already passes
 * (nudge fires on the next message) — mirrors the server gate exactly.
 */
export function countdownText(opts: {
	userTurns: number;
	now: number;
	lastGate: number;
	lastIdle: number;
	minTurns?: number;
	debounceMs?: number;
	cooldownMs?: number;
}): string | null {
	const minTurns = opts.minTurns ?? GATE_TURNS;
	const debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
	const cooldownMs = opts.cooldownMs ?? COOLDOWN_MS;
	const turnsLeft = Math.max(0, minTurns - opts.userTurns);
	if (turnsLeft > 0)
		return `checkpoint in ${turnsLeft} turn${turnsLeft === 1 ? "" : "s"}`;
	const cooldownLeft = cooldownMs - (opts.now - opts.lastGate);
	if (cooldownLeft > 0) return `cooldown ${fmtCooldown(cooldownLeft)}`;
	const idleLeft = debounceMs - (opts.now - opts.lastIdle);
	if (idleLeft > 0) return `idle ${Math.ceil(idleLeft / 1000)}s`;
	return null;
}

/** Full per-session line from raw inputs — what the tsx slot renders. */
export function buildPanelLine(opts: {
	active: Map<string, Phase>;
	sessionID: string | undefined;
	auto: boolean;
	checkpoint: string | null;
	messages: { id?: string; role?: string }[];
	now: number;
	lastGate: number;
	lastIdle: number;
	count: number;
	thresholds?: { minTurns?: number; debounceMs?: number; cooldownMs?: number };
}): string {
	const phase = phaseFor(opts.active, opts.sessionID, opts.now);
	let countdown: string | null | undefined;
	if (opts.auto && opts.sessionID && phase.kind === "idle") {
		countdown = countdownText({
			userTurns: userTurnsSince(opts.messages, opts.checkpoint),
			now: opts.now,
			lastGate: opts.lastGate,
			lastIdle: opts.lastIdle,
			...opts.thresholds,
		});
	}
	return lineFor({
		phase,
		auto: opts.auto,
		count: opts.count,
		now: opts.now,
		countdown,
	});
}
