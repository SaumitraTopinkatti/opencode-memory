export type ChatMessage = {
	id?: string;
	type?: string;
	text?: string;
	content?: {
		type?: string;
		text?: string;
		name?: string;
		state?: { input?: unknown };
	}[];
};

export type Delta = {
	text: string;
	userTurns: number;
	lastId: string | null;
	truncated: boolean;
};

const MAX_ENTRIES = 50;
const MAX_CHARS = 8000;
const PER_MSG = 2000;

function roleOf(m: ChatMessage): string {
	return (m.type ?? "").toLowerCase();
}

function idOf(m: ChatMessage): string | null {
	return m.id ?? null;
}

function textOf(m: ChatMessage): string {
	if (typeof m.text === "string") return m.text.trim();
	return (m.content ?? [])
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => (p.text as string).trim())
		.filter(Boolean)
		.join("\n");
}

function toolSummary(m: ChatMessage): string | undefined {
	const t = (m.content ?? []).find((p) => p?.type === "tool" && p.name);
	if (!t?.name) return undefined;
	const raw = t.state?.input;
	const input =
		typeof raw === "object" && raw !== null
			? JSON.stringify(raw).slice(0, 200)
			: String(raw ?? "");
	return `TOOL ${t.name}: ${input}`;
}

/**
 * Delta since checkpoint cursor. Drops tool outputs, keeps tool call
 * summaries, caps entries + chars so the judge prompt stays cheap.
 */
export function buildDelta(
	messages: ChatMessage[],
	sinceId: string | null,
): Delta {
	let start = 0;
	if (sinceId) {
		const i = messages.findIndex((m) => idOf(m) === sinceId);
		if (i >= 0) start = i + 1;
	}
	const lines: string[] = [];
	let userTurns = 0;
	let lastId: string | null = sinceId;
	let truncated = false;
	let count = 0;

	for (let i = start; i < messages.length; i++) {
		const m = messages[i];
		const id = idOf(m);
		if (id) lastId = id;
		const role = roleOf(m);
		if (role === "user") userTurns++;
		if (role !== "user" && role !== "assistant") continue;
		const text = textOf(m).slice(0, PER_MSG);
		const tool = role === "assistant" ? toolSummary(m) : undefined;
		const line = text
			? `${role === "user" ? "USER" : "ASSISTANT"}: ${text}`
			: tool;
		if (!line) continue;
		if (++count > MAX_ENTRIES) {
			truncated = true;
			break;
		}
		lines.push(line);
	}
	let out = lines.join("\n\n");
	if (out.length > MAX_CHARS) {
		out = `${out.slice(0, MAX_CHARS - 20)}\n[…truncated…]`;
		truncated = true;
	}
	return { text: out, userTurns, lastId, truncated };
}

/**
 * True when the checkpoint cursor still exists in history. A null cursor
 * (never consolidated) counts as present — buildDelta replays from start.
 * False means history was replaced since the last consolidation
 * (compaction drops pre-compaction message ids), so a re-delta would
 * re-consolidate already-persisted content.
 */
export function checkpointInHistory(
	messages: ChatMessage[],
	sinceId: string | null,
): boolean {
	if (!sinceId) return true;
	return messages.some((m) => idOf(m) === sinceId);
}

/** Newest message id in history (mirrors buildDelta's lastId tracking). */
export function lastMessageId(messages: ChatMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const id = idOf(messages[i]);
		if (id) return id;
	}
	return null;
}

/** Free gate: no LLM. Returns reason when blocked so callers can log it. */
export function gateCheck(opts: {
	userTurns: number;
	now: number;
	lastGate: number;
	lastIdle: number;
	cooldownMs?: number;
	debounceMs?: number;
	minTurns?: number;
}): { pass: true } | { pass: false; reason: string } {
	const cooldownMs = opts.cooldownMs ?? 5 * 60 * 1000;
	const debounceMs = opts.debounceMs ?? 30_000;
	const minTurns = opts.minTurns ?? 3;
	if (opts.userTurns < minTurns)
		return {
			pass: false,
			reason: `only ${opts.userTurns} new user turns (<${minTurns})`,
		};
	if (opts.now - opts.lastGate < cooldownMs)
		return { pass: false, reason: "cooldown" };
	if (opts.now - opts.lastIdle < debounceMs)
		return { pass: false, reason: "debounced" };
	return { pass: true };
}
