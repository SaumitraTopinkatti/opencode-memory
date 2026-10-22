import * as fs from "node:fs";
import * as path from "node:path";
import { parseFile } from "./frontmatter.ts";
import { knownWorkspaces, memoryRoot } from "./scope.ts";

export type IndexDoc = {
	id: string; // "<wskey>/<name>"
	wskey: string;
	workspacePath: string;
	name: string;
	title: string;
	description: string;
	tags: string[];
	mtime: number;
	body: string;
};

export type SearchHit = {
	name: string;
	workspacePath: string;
	description: string;
	snippet: string;
	score: number;
};

const INDEX_VERSION = 1;

function indexPath(): string {
	return path.join(memoryRoot(), "search-index.json");
}

function readIndex(): { docs: IndexDoc[] } {
	try {
		const raw = JSON.parse(fs.readFileSync(indexPath(), "utf8")) as {
			version?: number;
			docs?: IndexDoc[];
		};
		if (raw?.version === INDEX_VERSION && Array.isArray(raw.docs))
			return { docs: raw.docs };
	} catch {
		/* rebuild */
	}
	return { docs: [] };
}

function writeIndex(docs: IndexDoc[]): void {
	fs.mkdirSync(memoryRoot(), { recursive: true });
	const tmp = `${indexPath()}.${process.pid}.tmp`;
	fs.writeFileSync(
		tmp,
		JSON.stringify({ version: INDEX_VERSION, docs }),
		"utf8",
	);
	fs.renameSync(tmp, indexPath());
}

function docFromFile(
	wskey: string,
	workspacePath: string,
	dir: string,
	file: string,
): IndexDoc | undefined {
	const full = path.join(dir, file);
	try {
		const st = fs.statSync(full);
		const text = fs.readFileSync(full, "utf8");
		const { data, body } = parseFile(text);
		return {
			id: `${wskey}/${file}`,
			wskey,
			workspacePath,
			name: file,
			title: file.replace(/\.md$/, ""),
			description: data.description ?? "",
			tags: data.tags ?? [],
			mtime: st.mtimeMs,
			body: body.slice(0, 4000),
		};
	} catch {
		return undefined;
	}
}

/** Rebuild entries for one workspace (called synchronously inside write/edit/rename/delete). */
export function reindexWorkspace(canonical: string, dir: string): void {
	const wskey = path.basename(dir);
	const { docs } = readIndex();
	const rest = docs.filter((d) => d.wskey !== wskey);
	let files: string[] = [];
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
	} catch {
		files = [];
	}
	const fresh: IndexDoc[] = [];
	for (const f of files) {
		const doc = docFromFile(wskey, canonical, dir, f);
		if (doc) fresh.push(doc);
	}
	writeIndex([...rest, ...fresh]);
}

/** Cheap reconcile: rescan all workspaces, refresh changed/missing entries. Runs before each search. */
export function reconcile(): void {
	const known = knownWorkspaces();
	if (!known.length) return;
	const { docs } = readIndex();
	const byId = new Map(docs.map((d) => [d.id, d]));
	let dirty = false;
	const seen = new Set<string>();
	for (const ws of known) {
		let files: string[] = [];
		try {
			files = fs.readdirSync(ws.dir).filter((f) => f.endsWith(".md"));
		} catch {
			continue;
		}
		for (const f of files) {
			const id = `${ws.key}/${f}`;
			seen.add(id);
			try {
				const st = fs.statSync(path.join(ws.dir, f));
				const cur = byId.get(id);
				if (!cur || cur.mtime !== st.mtimeMs) {
					const doc = docFromFile(ws.key, ws.canonical, ws.dir, f);
					if (doc) {
						byId.set(id, doc);
						dirty = true;
					}
				}
			} catch {
				/* unreadable */
			}
		}
	}
	for (const id of [...byId.keys()]) {
		if (!seen.has(id)) {
			byId.delete(id);
			dirty = true;
		}
	}
	if (dirty) writeIndex([...byId.values()]);
}

function tokens(q: string): string[] {
	return q
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((t) => t.length > 1);
}

function snippetFor(body: string, toks: string[]): string {
	const lines = body
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	for (const line of lines) {
		const low = line.toLowerCase();
		if (toks.some((t) => low.includes(t))) return line.slice(0, 160);
	}
	return (lines[0] ?? "").slice(0, 160);
}

/**
 * Token-overlap FTS. Phase 2 adds ONNX embeddings merged via RRF
 * (same signature — see mergeRrf below).
 */
export function searchIndex(
	query: string,
	opts: { currentKey?: string; scope?: "all" | "workspace"; k?: number } = {},
): SearchHit[] {
	reconcile();
	const toks = tokens(query);
	if (!toks.length) return [];
	const k = Math.min(Math.max(opts.k ?? 5, 1), 20);
	const { docs } = readIndex();
	const pool =
		opts.scope === "workspace" && opts.currentKey
			? docs.filter((d) => d.wskey === opts.currentKey)
			: docs;
	const now = Date.now();
	const scored: SearchHit[] = [];
	for (const d of pool) {
		const name = d.title.toLowerCase();
		const desc = d.description.toLowerCase();
		const tags = d.tags.join(" ").toLowerCase();
		const body = d.body.toLowerCase();
		let score = 0;
		for (const t of toks) {
			if (name === t) score += 5;
			else if (name.includes(t)) score += 3;
			if (tags.includes(t)) score += 2;
			if (desc.includes(t)) score += 1.5;
			if (body.includes(t)) score += 1;
		}
		if (!score) continue;
		// Phrase bonus + current-workspace boost + slight recency.
		if (desc.includes(toks.join(" ")) || body.includes(toks.join(" ")))
			score += 1;
		if (opts.currentKey && d.wskey === opts.currentKey) score *= 1.2;
		const ageDays = Math.max(0, (now - d.mtime) / 86_400_000);
		score *= 1 / (1 + ageDays / 90);
		scored.push({
			name: d.name,
			workspacePath: d.workspacePath,
			description: d.description,
			snippet: snippetFor(d.body, toks),
			score: Math.round(score * 100) / 100,
		});
	}
	return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

/** Reciprocal Rank Fusion for Phase 2 (embeddings). Kept here so the merge exists before vectors land. */
export function mergeRrf(
	ranked: string[][],
	k = 60,
): { id: string; score: number }[] {
	const scores = new Map<string, number>();
	for (const list of ranked) {
		list.forEach((id, rank) => {
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
		});
	}
	return [...scores.entries()]
		.map(([id, score]) => ({ id, score }))
		.sort((a, b) => b.score - a.score);
}
