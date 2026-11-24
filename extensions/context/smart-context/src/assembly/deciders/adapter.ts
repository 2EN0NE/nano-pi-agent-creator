/**
 * `adapter` 决策器：外部扩展注册自己的判定实现（ADR-0128 D1）。
 *
 * 契约照抄仓里既有的 `CompactionAdapter` 范式：必须有身份（`id`）与画像（`profile`）。
 * 缺画像的注册被拒绝 —— 否则面板无法回答「这个判定器让我付了什么」。
 */

import type { Decider } from '../types.js';

export type AdapterValidation = { ok: true } | { ok: false; reason: string };

export function validateAdapter(candidate: unknown): AdapterValidation {
	const d = candidate as Partial<Decider> | null;
	if (!d || typeof d !== 'object') return { ok: false, reason: '不是对象' };
	if (!d.id || typeof d.id !== 'string') return { ok: false, reason: '缺少 id' };
	if (typeof d.choose !== 'function') return { ok: false, reason: '缺少 choose()' };
	if (!d.profile || !d.profile.cost || !d.profile.latency) {
		return { ok: false, reason: '缺少 profile（cost/latency 画像）' };
	}
	const dup = d.id === 'rule' || d.id.startsWith('classifier:') || d.id === 'pin';
	if (dup) return { ok: false, reason: `id 与内置决策器冲突：${d.id}` };
	return { ok: true };
}
