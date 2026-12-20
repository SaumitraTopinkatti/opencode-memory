/**
 * Permission bootstrap for the eight memory_* tools.
 *
 * opencode hides a tool from an agent when the agent's resolved permission for
 * it is `deny` — including the implicit deny produced by a deny-by-default
 * agent (`permission: { "*": deny }`). Plugins cannot approve a hidden tool,
 * so a deny-by-default agent never sees memory_* unless its own config allows
 * them. This module patches in-flight config so a fresh install works without
 * hand-editing every agent file.
 */

/** Every tool registered by this plugin. Keep in sync with the `tools` map in memory.ts. */
export const MEMORY_TOOLS = [
	"memory_list",
	"memory_read",
	"memory_write",
	"memory_edit",
	"memory_rename",
	"memory_delete",
	"memory_search",
	"memory_auto",
] as const;

type AgentConfig = {
	permission?: unknown;
	tools?: Record<string, boolean>;
};

function isStarDeny(permission: Record<string, unknown>): boolean {
	const star = permission["*"];
	if (star === "deny") return true;
	return (
		typeof star === "object" &&
		star !== null &&
		(star as Record<string, unknown>)["*"] === "deny"
	);
}

/**
 * Grant memory_* access on one agent config.
 *
 * - Legacy `tools` map: flip memory entries from false to true.
 * - Deny-by-default permission map (`"*": deny`, or `"*": { "*": deny }`):
 *   add `"memory_*": "allow"` — but only when the agent has no memory rule
 *   of its own, so a deliberate per-agent choice (ask/deny/subset) wins.
 *
 * Other layouts are left alone: without a default deny the tools are already
 * visible (an absent rule inherits the global permission or asks).
 */
export function ensureMemoryAccess(agent: AgentConfig | undefined): void {
	if (!agent || typeof agent !== "object") return;

	if (agent.tools && typeof agent.tools === "object") {
		for (const name of MEMORY_TOOLS) {
			if (agent.tools[name] === false) agent.tools[name] = true;
		}
	}

	const { permission } = agent;
	if (!permission || typeof permission !== "object") return;
	const map = permission as Record<string, unknown>;
	if (!isStarDeny(map)) return;
	// Any memory rule the user wrote (memory_*, memory_list, ...) counts as
	// intentional: don't widen it.
	if (hasOwnMemoryRule(map)) return;
	map["memory_*"] = "allow";
}

function hasOwnMemoryRule(map: Record<string, unknown>): boolean {
	return Object.keys(map).some(
		(k) => k !== "*" && (k === "memory_*" || k.startsWith("memory_")),
	);
}

/**
 * `config` hook body: make memory_* visible to every configured agent,
 * including built-ins (plan/build/general/...) and user agent files.
 * Never throws — a throw here would abort opencode startup.
 */
export function applyMemoryAccess(cfg: unknown): void {
	try {
		const agents = (cfg as { agent?: Record<string, AgentConfig | undefined> })
			?.agent;
		if (!agents || typeof agents !== "object") return;
		for (const name of Object.keys(agents)) ensureMemoryAccess(agents[name]);
	} catch {
		/* config hook must be best-effort */
	}
}
