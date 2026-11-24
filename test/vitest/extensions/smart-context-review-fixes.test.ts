/**
 * 两轴评审（Standards / Spec）驱动的补充契约（issues 02 / 04 / 07 的细化）。
 *
 * 每条都对应一个「评审指出的、之前没落地」的行为：
 *   ① `orphan` 只是 lint 约束，**不得**阻断装配（ADR-0129 D3）；
 *   ② pin 指向已不存在的包 → `stale-ref`（六类失败必须都有生产路径）；
 *   ③ 成功但回落 default 也要计数（ADR-0128 D4：不通知，但护栏要看得见）；
 *   ④ `/reload` 后从会话历史重建记录（ADR-0127 坑 #8）；
 *   ⑤ 面板视口：选中项不得滚出可视区（§7 滚动视口）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAssembler } from '../../../extensions/context/smart-context/src/assembly/runtime.js';
import type { AssemblyConfig } from '../../../extensions/context/smart-context/src/assembly/config.js';
import { AssemblyPanel } from '../../../extensions/context/smart-context/src/assembly/panel.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

let repo: string;

function write(rel: string, content: string): void {
	const abs = join(repo, 'docs/model-guidance', rel);
	mkdirSync(join(abs, '..'), { recursive: true });
	writeFileSync(abs, content, 'utf8');
}

function mapping(extraModels: Record<string, string> = {}): void {
	write(
		'mapping.json',
		JSON.stringify({
			default: 'default.md',
			models: { claude: 'models/claude.md', ...extraModels },
			tasks: {},
			warmup: {},
		}),
	);
	write('default.md', '# 默认\n\n兜底。');
	write('models/claude.md', '# Claude\n\n只做被要求的事。');
}

function fakePi() {
	const appended: unknown[] = [];
	return Object.assign(
		{ appendEntry: (type: string, data?: unknown) => appended.push({ type, data }) },
		{ appended },
	);
}

function config(over: Partial<AssemblyConfig> = {}): AssemblyConfig {
	return {
		enabled: true,
		deciders: ['rule'],
		minConfidence: 0.6,
		warmup: { enabled: false, mode: 'static' },
		notify: { perClassOnce: true },
		compression: { enabled: false },
		experiment: { taskLayer: false },
		pin: null,
		...over,
	};
}

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), 'assembly-fixes-'));
});

afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
});

describe('orphan 不阻断装配', () => {
	it('仓库里多一份没被引用的 md，装配照旧成功（且不记失败）', async () => {
		mapping();
		write('models/draft.md', '# 草稿\n\n还没被映射引用。');

		const assembler = createAssembler(fakePi(), { root: repo });
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-opus-4-8-v4-pro' } },
			{ config: config() },
		);

		expect(out.ok).toBe(true);
		expect(out.ok && out.pack.packId).toBe('model/claude');
		expect(assembler.failureCounts()).toEqual({});
	});
});

describe('stale-ref 有生产路径', () => {
	it('pin 指向已删除的包 → stale-ref，且不装配', async () => {
		mapping();
		const assembler = createAssembler(fakePi(), { root: repo });
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config({ pin: 'model/gone' }) },
		);

		expect(out.ok).toBe(false);
		expect(!out.ok && out.failure.kind).toBe('stale-ref');
		expect(assembler.takeGuidance()).toBeNull();
	});
});

describe('整体预算（validation-timeout 的生产路径）', () => {
	it('判定耗时超过整体预算 → 不装配并记 validation-timeout', async () => {
		mapping();
		let t = 0;
		const slow = {
			id: 'adapter:slow',
			label: '慢判定',
			profile: { cost: 'expensive' as const, latency: 'slow' as const },
			choose: async () => {
				t += 900; // 模拟外部判定器把预算吃光
				return { packId: 'model/claude', reason: 'slow' };
			},
		};
		const assembler = createAssembler(fakePi(), {
			root: repo,
			adapters: new Map([['slow', slow]]),
			now: () => t,
		});
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config({ deciders: ['adapter:slow', 'rule'] }) },
		);

		expect(out.ok).toBe(false);
		expect(!out.ok && out.failure.kind).toBe('validation-timeout');
		expect(assembler.takeGuidance()).toBeNull();
	});
});

describe('回退计数（不通知，但看得见）', () => {
	it('家族未命中 → 装 default，且 fallbackCount +1', async () => {
		mapping();
		const assembler = createAssembler(fakePi(), { root: repo });
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'gpt-6-luna' } },
			{ config: config() },
		);

		expect(out.ok && out.pack.packId).toBe('default');
		expect(assembler.fallbackCount()).toBe(1);
		expect(assembler.failureCounts()).toEqual({});
	});
});

describe('/reload 后重建记录', () => {
	it('hydrate 把历史记录灌回内存（面板不会一刷新就空）', async () => {
		mapping();
		const first = createAssembler(fakePi(), { root: repo });
		await first.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config() },
		);
		const saved = first.records();
		expect(saved).toHaveLength(1);

		const second = createAssembler(fakePi(), { root: repo });
		expect(second.records()).toHaveLength(0);
		second.hydrate(saved);
		expect(second.records()).toHaveLength(1);
		expect(second.records()[0]?.packId).toBe('model/claude');
	});
});

describe('面板视口', () => {
	it('记录多于可视行数时，选中项始终在视口内', () => {
		const records = Array.from({ length: 12 }, (_, i) => ({
			ts: `2026-11-23T00:00:${String(i).padStart(2, '0')}.000Z`,
			model: { provider: 'p', id: `m-${i}` },
			family: 'm',
			source: 'auto' as const,
			packId: 'model/claude',
			label: 'claude',
			chars: 10,
			files: [],
			deciderId: 'rule',
			latencyMs: 1,
		}));

		const panel = new AssemblyPanel({
			records,
			config: {
				enabled: true,
				warmupEnabled: false,
				compressionEnabled: false,
				pin: null,
				deciders: ['rule'],
				minConfidence: 0.6,
				path: '/tmp/x.json',
				lines: 3,
			},
			actions: {
				toggleAssembly: () => {},
				toggleWarmup: () => {},
				toggleCompression: () => {},
				pin: () => {},
				unpin: () => {},
				reresolve: () => {},
				openPackFile: () => {},
			},
			done: () => {},
		});

		// 走到第 10 条记录（下标 9）：超出首屏可视 5 行，必须自动滚动把它带进视口
		for (let i = 0; i < 10; i += 1) panel.handleInput('\x1b[B');
		const lines = panel.render(60).map((l) => stripAnsi(l));
		const selected = lines.filter((l) => l.trimStart().startsWith('>'));
		expect(selected).toHaveLength(1);
		expect(selected[0]).toContain('m-10');
	});
});
