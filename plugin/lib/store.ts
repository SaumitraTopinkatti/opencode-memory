import * as fs from "node:fs";
import * as path from "node:path";
import {
	assertValidName,
	type Frontmatter,
	MAX_BYTES,
	normalizeName,
	parseFile,
	stringifyFile,
	today,
	versionOf,
} from "./frontmatter.ts";
import { workspaceDir } from "./scope.ts";
import { scrub } from "./scrub.ts";
import { reindexWorkspace } from "./search.ts";

export type MemorySummary = {
	name: string;
	description: string;
	tags: string[];
	updated: string;
};

export type MemoryDoc = {
	name: string;
	content: string;
	version: string;
};

function ctxDir(
	directory: string | undefined,
	worktree: string | undefined,
): { dir: string; canonical: string } {
	return workspaceDir(directory, worktree);
}

function withLock<T>(dir: string, fn: () => T): T {
	const lock = path.join(dir, ".lock");
	let fd: number | undefined;
	for (let i = 0; i < 40; i++) {
		try {
			fd = fs.openSync(lock, "wx", 0o600);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
			const start = Date.now();
			while (Date.now() - start < 50) {
				/* busy-wait 50ms */
			}
		}
	}
	if (fd === undefined) throw new Error("memory: workspace is locked, retry");
	try {
		return fn();
	} finally {
		fs.closeSync(fd);
		try {
			fs.unlinkSync(lock);
		} catch {
			/* ignore */
		}
	}
}

function atomicWrite(file: string, text: string): void {
	if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
		throw new Error(`memory: file exceeds ${MAX_BYTES} bytes, keep it compact`);
	}
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text, "utf8");
	fs.renameSync(tmp, file);
}

export function listMemories(
	directory?: string,
	worktree?: string,
	limit = 50,
): MemorySummary[] {
	const { dir } = ctxDir(directory, worktree);
	let files: string[] = [];
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
	} catch {
		return [];
	}
	const out: MemorySummary[] = [];
	for (const f of files.sort()) {
		try {
			const { data } = parseFile(fs.readFileSync(path.join(dir, f), "utf8"));
			out.push({
				name: f,
				description: data.description ?? "",
				tags: data.tags ?? [],
				updated: data.updated ?? "",
			});
		} catch {
			/* skip unreadable */
		}
	}
	return out.slice(0, Math.max(1, limit));
}

export function readMemories(
	names: string[],
	directory?: string,
	worktree?: string,
): MemoryDoc[] {
	const { dir } = ctxDir(directory, worktree);
	return names.map((n) => {
		const file = normalizeName(n);
		assertValidName(file);
		const content = fs.readFileSync(path.join(dir, file), "utf8");
		return { name: file, content, version: versionOf(content) };
	});
}

function baseData(
	file: string,
	opts: { description?: string; tags?: string[] },
	prev?: Partial<Frontmatter>,
	sessionID?: string,
): Frontmatter {
	const sessions = [...(prev?.sessions ?? [])];
	if (sessionID && !sessions.includes(sessionID)) {
		sessions.push(sessionID);
		while (sessions.length > 20) sessions.shift();
	}
	return {
		name: file,
		description: opts.description ?? prev?.description ?? "",
		tags: opts.tags ?? prev?.tags ?? [],
		aliases: prev?.aliases ?? [],
		sessions,
		updated: today(),
	};
}

export function writeMemory(
	name: string,
	body: string,
	opts: {
		description?: string;
		tags?: string[];
		if_version?: string;
		sessionID?: string;
	} = {},
	directory?: string,
	worktree?: string,
): MemoryDoc {
	const file = normalizeName(name);
	assertValidName(file);
	scrub(body);
	scrub(opts.description ?? "");
	const { dir, canonical } = ctxDir(directory, worktree);
	return withLock(dir, () => {
		const target = path.join(dir, file);
		let prev: Partial<Frontmatter> | undefined;
		try {
			const existing = fs.readFileSync(target, "utf8");
			if (opts.if_version && versionOf(existing) !== opts.if_version) {
				throw new Error(
					`memory: version conflict on ${file} (re-read then retry)`,
				);
			}
			prev = parseFile(existing).data;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
			if (opts.if_version)
				throw new Error(`memory: version conflict on ${file} (file is new)`);
		}
		const content = stringifyFile(
			baseData(file, opts, prev, opts.sessionID),
			body,
		);
		scrub(content);
		atomicWrite(target, content);
		reindexWorkspace(canonical, dir);
		return { name: file, content, version: versionOf(content) };
	});
}

export function editMemory(
	name: string,
	oldText: string,
	newText: string,
	opts: { if_version?: string; sessionID?: string } = {},
	directory?: string,
	worktree?: string,
): MemoryDoc {
	const file = normalizeName(name);
	assertValidName(file);
	scrub(newText);
	const { dir, canonical } = ctxDir(directory, worktree);
	return withLock(dir, () => {
		const target = path.join(dir, file);
		const existing = fs.readFileSync(target, "utf8");
		if (opts.if_version && versionOf(existing) !== opts.if_version) {
			throw new Error(
				`memory: version conflict on ${file} (re-read then retry)`,
			);
		}
		if (!existing.includes(oldText))
			throw new Error(`memory: old text not found in ${file}`);
		const { data, body } = parseFile(existing);
		const nextBody = body.replace(oldText, newText);
		const content = stringifyFile(
			baseData(file, {}, data, opts.sessionID),
			nextBody,
		);
		scrub(content);
		atomicWrite(target, content);
		reindexWorkspace(canonical, dir);
		return { name: file, content, version: versionOf(content) };
	});
}

export function renameMemory(
	oldName: string,
	newName: string,
	directory?: string,
	worktree?: string,
): { old: string; new: string } {
	const oldFile = normalizeName(oldName);
	const newFile = normalizeName(newName);
	assertValidName(oldFile);
	assertValidName(newFile);
	if (oldFile === newFile) throw new Error("memory: rename is a no-op");
	const { dir, canonical } = ctxDir(directory, worktree);
	return withLock(dir, () => {
		const src = path.join(dir, oldFile);
		const dst = path.join(dir, newFile);
		if (!fs.existsSync(src)) throw new Error(`memory: not found: ${oldFile}`);
		if (fs.existsSync(dst))
			throw new Error(`memory: target exists: ${newFile} (merge manually)`);
		const { data, body } = parseFile(fs.readFileSync(src, "utf8"));
		const aliases = [...(data.aliases ?? [])];
		const base = oldFile.replace(/\.md$/, "");
		if (!aliases.includes(base) && !aliases.includes(oldFile))
			aliases.push(base);
		const content = stringifyFile(
			{ ...baseData(newFile, {}, data), aliases, updated: today() },
			body,
		);
		scrub(content);
		atomicWrite(dst, content);
		fs.unlinkSync(src);
		reindexWorkspace(canonical, dir);
		return { old: oldFile, new: newFile };
	});
}

export function deleteMemory(
	name: string,
	opts: { if_version?: string } = {},
	directory?: string,
	worktree?: string,
): { deleted: string } {
	const file = normalizeName(name);
	assertValidName(file);
	const { dir, canonical } = ctxDir(directory, worktree);
	return withLock(dir, () => {
		const target = path.join(dir, file);
		const existing = fs.readFileSync(target, "utf8");
		if (opts.if_version && versionOf(existing) !== opts.if_version) {
			throw new Error(
				`memory: version conflict on ${file} (re-read then retry)`,
			);
		}
		fs.unlinkSync(target);
		reindexWorkspace(canonical, dir);
		return { deleted: file };
	});
}
