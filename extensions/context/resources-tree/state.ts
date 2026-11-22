import type { CompositionSnapshot } from './composition.js';
import type { ContextFileEntry, SkillEntry } from './types.js';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** Shared mutable state for the extension. */
export const state = {
	/** Reference to pi API, set by index.ts on startup. */
	pi: null as ExtensionAPI | null,
	// ── Skills (populated by scanner + before_agent_start) ──────────
	loadedSkills: null as SkillEntry[] | null,
	loadedContextFiles: null as ContextFileEntry[] | null,
	/** 请求侧算出的 prompt 组成剖面（ADR-0124）；每次 context_with_system 刷新。 */
	composition: null as CompositionSnapshot | null,
	/** 上一轮剖面，供展开视图做 per-part diff（ADR-0124 D3）。 */
	compositionPrev: null as CompositionSnapshot | null,
	/** `/context` 命令是否存在（探测一次即缓存；null = 尚未探测）。 */
	hasContextCommand: null as boolean | null,

	// ── Usage tracking ──────────────────────────────────────────────
	toolUsageCounts: new Map<string, number>(),
	skillUsageCounts: new Map<string, number>(),
	totalToolCalls: 0,
	totalSkillLoads: 0,
	recentToolNames: [] as string[],
	recentSkillNames: [] as string[],

	// ── Widget state ────────────────────────────────────────────────
	widgetVisible: true,
	widgetCollapsed: true,
	/** Flag to coalesce rapid event-triggered updates into one render */
	updateScheduled: false,

	// ── Cached header ───────────────────────────────────────────────
	cachedHeader: [] as string[],

	// ── Skill counts for widget display ──────────────────────────────
	/** Count of <name> tags in available_skills XML of system prompt */
	xmlSkillCount: 0,
	/** Count of unique skill names from filesystem scan (matches startup header) */
	fsSkillCount: 0,
};

/** Get usage ratio for a named resource (tool or skill). */
export function getUsageRatio(name: string): number {
	const toolCount = state.toolUsageCounts.get(name) ?? 0;
	const skillCount = state.skillUsageCounts.get(name) ?? 0;
	const count = Math.max(toolCount, skillCount);
	const total = Math.max(state.totalToolCalls, state.totalSkillLoads);
	if (total === 0) return 0;
	return count / total;
}
