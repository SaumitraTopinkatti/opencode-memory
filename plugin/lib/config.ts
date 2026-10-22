import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type MemoryConfig = {
	/** Minimum new user turns since checkpoint. 0 disables the turns check. */
	minUserTurns: number;
	/** Idle time before a nudge may fire. */
	debounceMs: number;
	/** Minimum time between nudges. */
	cooldownMs: number;
};

export const DEFAULTS: MemoryConfig = {
	minUserTurns: 3,
	debounceMs: 30_000,
	cooldownMs: 5 * 60_000,
};

export function configPath(): string {
	const override = process.env.OPENCODE_MEMORY_CONFIG?.trim();
	if (override) return path.resolve(override);
	const base =
		process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(base, "opencode", "memory.json");
}

function sanitize(raw: unknown): Partial<MemoryConfig> {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const out: Partial<MemoryConfig> = {};
	if (typeof r.minUserTurns === "number" && r.minUserTurns >= 0)
		out.minUserTurns = Math.floor(r.minUserTurns);
	if (typeof r.debounceMs === "number" && r.debounceMs >= 0)
		out.debounceMs = Math.floor(r.debounceMs);
	if (typeof r.cooldownMs === "number" && r.cooldownMs >= 0)
		out.cooldownMs = Math.floor(r.cooldownMs);
	return out;
}

let cache: { at: number; mtime: number; value: MemoryConfig } | undefined;

/** Best-effort load: missing/invalid file → defaults. Cached 5s. */
export function getConfig(): MemoryConfig {
	const now = Date.now();
	if (cache && now - cache.at < 5000) return cache.value;
	const file = configPath();
	let mtime = 0;
	try {
		mtime = fs.statSync(file).mtimeMs;
	} catch {
		cache = { at: now, mtime: 0, value: { ...DEFAULTS } };
		return cache.value;
	}
	if (cache && cache.mtime === mtime) {
		cache.at = now;
		return cache.value;
	}
	let value: MemoryConfig = { ...DEFAULTS };
	try {
		value = {
			...DEFAULTS,
			...sanitize(JSON.parse(fs.readFileSync(file, "utf8"))),
		};
	} catch {
		value = { ...DEFAULTS };
	}
	cache = { at: now, mtime, value };
	return value;
}

/** Test seam: drop the cache. */
export function resetConfigCache(): void {
	cache = undefined;
}
