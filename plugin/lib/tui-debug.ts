import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function logFile(): string {
	if (process.env.OPENCODE_MEMORY_DEBUG)
		return process.env.OPENCODE_MEMORY_DEBUG;
	return path.join(os.tmpdir(), "opencode-memory-tui-debug.log");
}

let file: string | undefined;

/**
 * TEMPORARY diagnostics: append one line to the trace log. Never throws.
 * The TUI and the server plugin are separate processes appending to the same
 * file, so the log is append-only (truncating would erase the other half —
 * server traces were lost this way).
 */
export function tuiTrace(step: string, detail?: unknown): void {
	try {
		if (!file) {
			file = logFile();
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true });
			} catch {
				/* ignore */
			}
			fs.appendFileSync(
				file,
				`--- trace start pid=${process.pid} cwd=${process.cwd()} ${new Date().toISOString()} ---\n`,
			);
		}
		const extra =
			detail === undefined
				? ""
				: ` ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 300)}`;
		fs.appendFileSync(
			file,
			`${new Date().toISOString()} [${process.pid}] ${step}${extra}\n`,
		);
	} catch {
		/* tracing must never break the host */
	}
}

export function tuiTracePath(): string | undefined {
	return file;
}
