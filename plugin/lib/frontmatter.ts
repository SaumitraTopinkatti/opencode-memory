import { createHash } from "node:crypto";

export const MAX_BYTES = 4096;
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,49}\.md$/;

export type Frontmatter = {
	name: string;
	description: string;
	tags: string[];
	aliases: string[];
	sessions: string[];
	updated: string;
};

export function normalizeName(input: string): string {
	let base = input.trim().toLowerCase();
	base = base.replace(/\.md$/i, "");
	base = base
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 50)
		.replace(/-+$/, "");
	if (!base)
		throw new Error(
			'memory: name is empty after sanitizing (use e.g. "qa-deploy-notes")',
		);
	return `${base}.md`;
}

export function assertValidName(file: string): void {
	if (!NAME_RE.test(file)) {
		throw new Error(
			`memory: invalid name "${file}" (kebab-case, a-z 0-9 -, max 50 chars + .md, e.g. "qa-deploy-notes.md")`,
		);
	}
}

export function versionOf(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function parseList(value: string | undefined): string[] {
	if (!value) return [];
	const v = value.trim();
	if (v.startsWith("[") && v.endsWith("]")) {
		return v
			.slice(1, -1)
			.split(",")
			.map((s) => s.trim().replace(/^["']|["']$/g, ""))
			.filter(Boolean);
	}
	return v
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

export function parseFile(text: string): {
	data: Partial<Frontmatter>;
	body: string;
} {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return { data: {}, body: `${text.trim()}\n` };
	const data: Partial<Frontmatter> = {};
	for (const line of m[1].split(/\r?\n/)) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		const k = line.slice(0, i).trim();
		const v = line.slice(i + 1).trim();
		if (k === "name" || k === "description" || k === "updated") {
			(data as Record<string, string>)[k] = v;
		} else if (k === "tags" || k === "aliases" || k === "sessions") {
			(data as Record<string, string[]>)[k] = parseList(v);
		}
	}
	return { data, body: `${m[2].trim()}\n` };
}

export function stringifyFile(data: Frontmatter, body: string): string {
	const list = (xs: string[]) => (xs.length ? `[${xs.join(", ")}]` : "[]");
	const head = [
		"---",
		`name: ${data.name}`,
		`description: ${data.description}`,
		`tags: ${list(data.tags)}`,
		`aliases: ${list(data.aliases)}`,
		`sessions: ${list(data.sessions)}`,
		`updated: ${data.updated}`,
		"---",
		"",
	].join("\n");
	return `${head}${body.trim()}\n`;
}

export function today(): string {
	return new Date().toISOString().slice(0, 10);
}
