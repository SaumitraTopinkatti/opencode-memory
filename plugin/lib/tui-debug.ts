import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Opt-in diagnostics. Disabled unless OPENCODE_MEMORY_DEBUG is set:
 *   OPENCODE_MEMORY_DEBUG=1        → %TEMP%/opencode-memory-tui-debug.log
 *   OPENCODE_MEMORY_DEBUG=C:\x.log → that path
 * Both the TUI and the server plugin append to the same file, so the log is
 * append-only (truncating would erase the other process's half).
 */
function debugTarget(): string | undefined {
	const raw = process.env.OPENCODE_MEMORY_DEBUG?.trim();
	if (!raw) return undefined;
	const flag = raw.toLowerCase();
	if (flag === "1" || flag === "true" || flag === "on" || flag === "yes")
		return path.join(os.tmpdir(), "opencode-memory-tui-debug.log");
	return raw;
}

let resolved: { file: string | null } | undefined;

function file(): string | null {
	if (!resolved) {
		const target = debugTarget();
		resolved = { file: target ?? null };
		if (target) {
			try {
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.appendFileSync(
					target,
					`--- trace start pid=${process.pid} cwd=${process.cwd()} ${new Date().toISOString()} ---\n`,
				);
			} catch {
				resolved = { file: null };
			}
		}
	}
	return resolved.file;
}

/** Append one line to the trace log when debugging is enabled. Never throws. */
export function tuiTrace(step: string, detail?: unknown): void {
	try {
		const target = file();
		if (!target) return;
		const extra =
			detail === undefined
				? ""
				: ` ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 300)}`;
		fs.appendFileSync(
			target,
			`${new Date().toISOString()} [${process.pid}] ${step}${extra}\n`,
		);
	} catch {
		/* tracing must never break the host */
	}
}

/** Resolved trace path (undefined when debugging is disabled). */
export function tuiTracePath(): string | undefined {
	return file() ?? undefined;
}
