/**
 * Compaction Mechanism Adapter Registry
 *
 * External compaction mechanisms register themselves here.
 * Each adapter is a file in mechanisms/ that wraps an external compaction approach.
 *
 * Usage:
 *   registerAdapter({
 *     id: "my_compact",
 *     name: "My Compact Method",
 *     description: "Does XYZ during compaction",
 *     beforeCompact: async (ctx, profile) => { ...; return true; },
 *   });
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { CompactionProfile } from '../types.js';
import { registerMethodProfile, type CompactionMethod, type MethodProfileDecl } from '../policy.js';

// ── Adapter interface ───────────────────────────────────────────

export interface CompactionAdapter {
	/** Unique ID referenced in CompactionMechanism.adapterId */
	id: string;
	/** Human-readable name for the settings panel */
	name: string;
	/** Short description */
	description: string;
	/**
	 * Called at extension setup time.
	 * Adapter can register event handlers or tools here.
	 */
	register?: (pi: ExtensionAPI) => void;
	/**
	 * Called in session_before_compact.
	 * Return true  → adapter handled the compaction (skip default summarize behavior).
	 * Return false → fall through (may be picked up by another extension or default).
	 */
	beforeCompact?: (ctx: ExtensionContext, profile: CompactionProfile) => Promise<boolean>;
	/**
	 * 声明 beforeCompact 会真实拦截压缩（返回 true，执行自己的压缩逻辑）。
	 * 机制实验（mechanism-strategy）注册前提：要求 smart_compact 臂与 summarize 臂
	 * 有真实机制差异。collaboration 模式的 adapter（beforeCompact 恒返回 false，
	 * 把压缩交给第三方扩展/Pi 默认）不满足，不应声明此字段。
	 */
	handlesCompaction?: boolean;
	/**
	 * 方法画像自述（ADR-0109 D6）：adapter 作者最清楚它丢什么、花多少。
	 * 省略 = `unknown`（不参与默认排序，只能被条件行显式指名）。
	 */
	profile?: MethodProfileDecl;
}

// ── Registry ────────────────────────────────────────────────────

const _adapters = new Map<string, CompactionAdapter>();

/**
 * Register a compaction mechanism adapter.
 * Silently ignores duplicate registrations with the same ID (first wins).
 */
export function registerAdapter(adapter: CompactionAdapter): void {
	if (adapter.profile) registerMethodProfile(adapter.id, adapter.profile);
	if (_adapters.has(adapter.id)) {
		// Already registered (e.g. if this module is hot-reloaded)
		return;
	}
	_adapters.set(adapter.id, adapter);
}

/**
 * Get a registered adapter by ID.
 */
export function getAdapter(id: string): CompactionAdapter | undefined {
	return _adapters.get(id);
}

/**
 * 仅供 vitest：清空 adapter 注册表（模块级单例，测试间需重置）。
 * 生产代码不要调用。
 */
export function __clearAdaptersForTest(): void {
	_adapters.clear();
}

/**
 * Get all registered adapters.
 */
export function getAllAdapters(): CompactionAdapter[] {
	return Array.from(_adapters.values());
}

/**
 * 方法在运行期是否可用（ADR-0109 D1：不可用方法不得进计划）。
 *
 * 内置方法恒可用；外部方法要求其 adapter 已注册——注册发生在扩展加载期，
 * 所以这里查的是注册表而不是配置里的声明。**唯一实现**：发起点与宿主发起路径都调它，
 * 否则两条路径的“可用”判据会漂移（宿主路径曾因未过滤而把未注册 adapter 选进计划）。
 */
export function isMethodAvailable(method: CompactionMethod | undefined): boolean {
	if (!method) return false;
	if (method.executor.kind !== 'external') return true;
	const id = method.executor.adapterId;
	return id !== undefined && getAdapter(id) !== undefined;
}

/**
 * Check if a given adapter ID is registered.
 */
export function hasAdapter(id: string): boolean {
	return _adapters.has(id);
}
