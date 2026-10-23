import * as fs from "node:fs";
import * as path from "node:path";
import { memoryRoot } from "./scope.ts";

export type ConsolStatus = "idle" | "running" | "done" | "error";

export type SessionState = {
	auto: boolean;
	/** Last message id the judge has seen (cursor). */
	checkpoint: string | null;
	lastGate: number;
	lastIdle: number;
	/** Bumped on every consolidation transition — the TUI's finish signal. */
	consolSeq: number;
	consolStatus: ConsolStatus;
	/** Short note for error/skip reporting in the TUI. */
	consolNote?: string;
};

const DEFAULT_STATE: SessionState = {
	auto: false,
	checkpoint: null,
	lastGate: 0,
	lastIdle: 0,
	consolSeq: 0,
	consolStatus: "idle",
};

type StateFile = { sessions: Record<string, SessionState> };

function statePath(): string {
	return path.join(memoryRoot(), "session-state.json");
}

function readAll(): StateFile {
	try {
		const raw = JSON.parse(fs.readFileSync(statePath(), "utf8")) as StateFile;
		if (raw && typeof raw.sessions === "object") return raw;
	} catch {
		/* fresh */
	}
	return { sessions: {} };
}

function writeAll(s: StateFile): void {
	fs.mkdirSync(memoryRoot(), { recursive: true });
	const tmp = `${statePath()}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(s), "utf8");
	fs.renameSync(tmp, statePath());
}

export function getSession(sessionID: string): SessionState {
	const all = readAll();
	const cur = all.sessions[sessionID];
	return cur ? { ...DEFAULT_STATE, ...cur } : { ...DEFAULT_STATE };
}

export function setSession(
	sessionID: string,
	patch: Partial<SessionState>,
): SessionState {
	const all = readAll();
	const cur = { ...DEFAULT_STATE, ...all.sessions[sessionID] };
	const next = { ...cur, ...patch };
	all.sessions[sessionID] = next;
	// Bound growth: keep newest 500 sessions by lastGate.
	const keys = Object.keys(all.sessions);
	if (keys.length > 500) {
		const evict = keys
			.sort(
				(a, b) =>
					(all.sessions[a].lastGate ?? 0) - (all.sessions[b].lastGate ?? 0),
			)
			.slice(0, keys.length - 500);
		for (const k of evict) delete all.sessions[k];
	}
	writeAll(all);
	return next;
}
