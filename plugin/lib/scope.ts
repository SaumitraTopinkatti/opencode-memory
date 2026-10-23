import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function memoryRoot(): string {
	const override = process.env.OPENCODE_MEMORY_DIR?.trim();
	if (override) return path.resolve(override);
	if (process.platform === "win32") {
		const base =
			process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
		return path.join(base, "opencode-memory");
	}
	const xdg =
		process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
	return path.join(xdg, "opencode-memory");
}

export function globalDir(): string {
	return path.join(memoryRoot(), "global");
}

/** Filesystem roots and empties never get a workspace — they strand memories. */
export function assertUsableScope(canonical: string): void {
	if (!canonical || canonical === "/" || /^[a-zA-Z]:$/.test(canonical)) {
		throw new Error(
			`memory: refusing scope "${canonical}" (filesystem root or empty — open a real project folder instead)`,
		);
	}
}

/**
 * Hosts report `worktree: "/"` for sessions that are not inside a git repo
 * (verified in opencode: directory "C:\Users\x" + worktree "/"). Roots are
 * unusable scopes anyway, so treat them as absent and fall back to directory.
 */
function usablePath(p: string | undefined): string | undefined {
	const v = p?.trim();
	if (!v) return undefined;
	const norm = v.replace(/\\/g, "/");
	if (norm === "/" || /^[a-zA-Z]:\/?$/.test(norm)) return undefined;
	return v;
}

/** Scope key: git worktree root when inside a repo, else working directory. */
export function scopePath(
	directory: string | undefined,
	worktree: string | undefined,
): string {
	const raw = (
		usablePath(worktree) ??
		usablePath(directory) ??
		process.cwd()
	).replace(/\\/g, "/");
	let resolved: string;
	try {
		resolved = fs.realpathSync(path.resolve(raw)).replace(/\\/g, "/");
	} catch {
		resolved = path.resolve(raw).replace(/\\/g, "/");
	}
	resolved = resolved.replace(/\/+$/, "") || "/";
	// Case-insensitive filesystems: canonicalize case so hash is stable.
	if (process.platform === "win32" || process.platform === "darwin")
		resolved = resolved.toLowerCase();
	assertUsableScope(resolved);
	return resolved;
}

export function slugHash(canonical: string): { slug: string; hash12: string } {
	const slug =
		canonical
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40)
			.replace(/-+$/, "") || "root";
	const hash12 = createHash("sha256")
		.update(canonical)
		.digest("hex")
		.slice(0, 12);
	return { slug, hash12 };
}

/**
 * Resolve (and create) the workspace folder for a scope.
 * `.workspace.json` is the source of truth for reverse lookup; on the
 * astronomically unlikely hash collision the hash is extended.
 */
export function workspaceDir(
	directory: string | undefined,
	worktree: string | undefined,
): {
	dir: string;
	canonical: string;
	key: string;
} {
	const canonical = scopePath(directory, worktree);
	const root = path.join(memoryRoot(), "workspaces");
	let { slug, hash12 } = slugHash(canonical);
	for (let extra = 0; extra < 8; extra++) {
		const key = `${slug}--${hash12}`;
		const dir = path.join(root, key);
		const ref = path.join(dir, ".workspace.json");
		fs.mkdirSync(dir, { recursive: true });
		try {
			const existing = JSON.parse(fs.readFileSync(ref, "utf8")) as {
				canonicalPath?: string;
			};
			if (!existing?.canonicalPath || existing.canonicalPath === canonical) {
				if (!existing?.canonicalPath) {
					fs.writeFileSync(
						ref,
						JSON.stringify({ canonicalPath: canonical, hash: hash12 }, null, 2),
					);
				}
				return { dir, canonical, key };
			}
			// Collision with a different path: extend the hash and retry.
			hash12 = createHash("sha256")
				.update(canonical)
				.digest("hex")
				.slice(0, 12 + (extra + 1) * 4);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				fs.writeFileSync(
					ref,
					JSON.stringify({ canonicalPath: canonical, hash: hash12 }, null, 2),
				);
				return { dir, canonical, key };
			}
			throw err;
		}
	}
	throw new Error("memory: workspace hash collision could not be resolved");
}

/** Workspace key without touching the filesystem (safe for read-only paths like search). */
export function workspaceKey(
	directory: string | undefined,
	worktree: string | undefined,
): {
	key: string;
	canonical: string;
} {
	const canonical = scopePath(directory, worktree);
	const { slug, hash12 } = slugHash(canonical);
	return { key: `${slug}--${hash12}`, canonical };
}
/** All known workspace keys + canonical paths (best-effort, skips bad entries). */
export function knownWorkspaces(): {
	key: string;
	canonical: string;
	dir: string;
}[] {
	const root = path.join(memoryRoot(), "workspaces");
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return [];
	}
	const out: { key: string; canonical: string; dir: string }[] = [];
	for (const key of entries) {
		const dir = path.join(root, key);
		try {
			const ref = JSON.parse(
				fs.readFileSync(path.join(dir, ".workspace.json"), "utf8"),
			) as {
				canonicalPath?: string;
			};
			if (ref?.canonicalPath)
				out.push({ key, canonical: ref.canonicalPath, dir });
		} catch {
			/* skip */
		}
	}
	return out;
}
