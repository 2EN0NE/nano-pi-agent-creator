/**
 * review — 循环修复模式（三态）的契约测试（ADR-0136）
 *
 * ## 为什么要有这层
 *
 * 三态（`off` / `main` / `branch`）与旧的两态开关（`loopFixingEnabled: boolean`）**语义不同**：
 * 旧字段只表达"循环开不开"，新模式还表达"修复落在哪条分支"。历史会话里存的是旧字段，
 * 迁移错了不会报错，只会让用户下次 `/review` 时修复悄悄落在另一条分支上——所以迁移必须被钉住。
 *
 * ## 断言口径
 *
 *   - 迁移矩阵：`true → main`（保持既有行为）、`false/缺失 → off`、三态原样、未知值 → off（fail-safe）；
 *   - 选择器条目：三种模式都渲染同一行（切换入口不随模式增减），文案能区分当前模式；
 *   - 不支持循环的方案：不渲染该行。
 *
 * @see docs/adr/0136-review-loop-fixing-mode-three-way.md
 */

import { describe, it, expect } from 'vitest';
import {
	LOOP_FIXING_MODE_HINTS,
	LOOP_FIXING_MODE_LABELS,
	LOOP_FIXING_MODES,
	buildSelectorItems,
	migrateLoopFixingMode,
	type ReviewProfile,
} from '../../../extensions/verification/review/index.js';

const LOOP_PROFILE: ReviewProfile = {
	id: 'code-review',
	label: '代码审查',
	verb: '审查',
	object: '代码变更',
	snapshotObject: '代码',
	description: '',
	isDefault: true,
	supportsLoopFixing: true,
	prompts: new Map(),
};

const NO_LOOP_PROFILE: ReviewProfile = {
	...LOOP_PROFILE,
	id: 'adr-review',
	supportsLoopFixing: false,
};

describe('循环修复模式：旧字段迁移（不改变既有用户行为）', () => {
	it('loopFixingEnabled: true → main（既有用户仍修在主线）', () => {
		expect(migrateLoopFixingMode({ loopFixingEnabled: true })).toBe('main');
	});

	it('loopFixingEnabled: false → off', () => {
		expect(migrateLoopFixingMode({ loopFixingEnabled: false })).toBe('off');
	});

	it('两个字段都没有 → off（新用户默认不开循环）', () => {
		expect(migrateLoopFixingMode({})).toBe('off');
	});

	it('已经是三态时原样读回（branch 不被旧字段覆盖）', () => {
		expect(migrateLoopFixingMode({ loopFixingMode: 'branch' })).toBe('branch');
		expect(migrateLoopFixingMode({ loopFixingMode: 'main', loopFixingEnabled: false })).toBe(
			'main',
		);
	});

	it('未知值 fail-safe 到 off（不猜成 main）', () => {
		expect(migrateLoopFixingMode({ loopFixingMode: 'BRANCH' })).toBe('off');
		expect(migrateLoopFixingMode({ loopFixingMode: 1 })).toBe('off');
	});
});

describe('循环修复模式：选择器条目', () => {
	const loopItem = (mode: 'off' | 'main' | 'branch') =>
		buildSelectorItems(LOOP_PROFILE, { loopFixingMode: mode }).find((item) =>
			item.value.startsWith('selectLoopFixing'),
		);

	it('三种模式都渲染同一行（切换入口不随模式增减）', () => {
		for (const mode of LOOP_FIXING_MODES) {
			expect(loopItem(mode), `mode=${mode}`).toBeTruthy();
		}
	});

	it('行文案直接写出当前模式，且三档互不相同', () => {
		const labels = LOOP_FIXING_MODES.map((mode) => loopItem(mode)?.label ?? '');
		expect(new Set(labels).size).toBe(LOOP_FIXING_MODES.length);
		expect(labels[0]).toContain('不开');
		expect(labels[1]).toContain('主线修复');
		expect(labels[2]).toContain('分支修复');
	});

	it('每档都有一行说明（差异只讲修复落在哪，不讲审在哪）', () => {
		for (const mode of LOOP_FIXING_MODES) {
			expect(LOOP_FIXING_MODE_HINTS[mode].length).toBeGreaterThan(0);
			// 提示不应把「审查」当作可变项——三种模式的审查行为相同（ADR-0136 D1）
			expect(LOOP_FIXING_MODE_HINTS[mode]).not.toContain('审查在');
		}
		expect(LOOP_FIXING_MODE_LABELS.branch).toBe('分支修复');
	});

	it('不支持循环的方案不渲染该行（也不留残影）', () => {
		const values = buildSelectorItems(NO_LOOP_PROFILE, { loopFixingMode: 'branch' }).map(
			(item) => item.value,
		);
		expect(values.some((value) => value.startsWith('selectLoopFixing'))).toBe(false);
	});
});
