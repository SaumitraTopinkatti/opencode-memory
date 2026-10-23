/** Minimal OpenTUI-solid runtime surface we need (provided by the TUI host). */
export type SolidRuntime = {
	createElement: (tag: string) => unknown;
	insert: (parent: unknown, child: unknown) => unknown;
	setProp: (node: unknown, name: string, value: unknown) => unknown;
};

export type PanelNode = {
	tag: string;
	props: Record<string, unknown>;
	children: unknown[];
};

/** Build a fresh box>text node tree for one line — re-invoked per host render. */
export function materializeLine(solid: SolidRuntime, line: string): unknown {
	const root = solid.createElement("box");
	solid.setProp(root, "flexDirection", "column");
	solid.setProp(root, "paddingLeft", 1);
	solid.setProp(root, "paddingRight", 1);
	const text = solid.createElement("text");
	solid.insert(text, line);
	solid.insert(root, text);
	return root;
}

/** Outer runs at mount, inner re-runs per host render (OMO pattern). */
export function createSlotRender(
	solid: SolidRuntime,
	getLine: () => string,
): () => unknown {
	return () => materializeLine(solid, getLine());
}

/** Fake runtime for tests: records structure without a renderer. */
export function fakeSolid(): SolidRuntime & { nodes: PanelNode[] } {
	const nodes: PanelNode[] = [];
	const wrap = (tag: string): PanelNode => {
		const n: PanelNode = { tag, props: {}, children: [] };
		nodes.push(n);
		return n;
	};
	return {
		nodes,
		createElement: (tag: string) => wrap(tag),
		insert: (parent: unknown, child: unknown) => {
			(parent as PanelNode).children.push(child);
			return child;
		},
		setProp: (node: unknown, name: string, value: unknown) => {
			(node as PanelNode).props[name] = value;
			return value;
		},
	};
}
