import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { buildPlan } from '../../../extensions/verification/review/doc/pipeline.js';
import type { ChunkPlan, DocType } from '../../../extensions/verification/review/doc/types.js';

/**
 * 「要不要真的分块」必须用**本次运行锁定的阈值**（向导决定要不要问策略屏时用的那一份），
 * 不能在这里重新 loadConfig()——否则用户在向导中途改了阈值 / 默认策略时，会出现
 * 「没被问过策略却按策略切块」（审查发现 P3）。
 *
 * 这里刻意用与配置默认值（8000）相反的锁定值，证明 buildPlan 不看配置、只看入参。
 */
async function planOrThrow(options: {
	text: string;
	strategy: 'headings' | 'equal';
	parts?: number;
	forceStrategy?: boolean;
	splitThresholdChars: number;
}): Promise<ChunkPlan> {
	const type = {
		id: 'technical-article',
		label: '技术文章',
		description: '',
		reference: 'none',
		prompts: new Map(),
	} as unknown as DocType;
	const plan = await buildPlan(
		{} as unknown as ExtensionAPI,
		{ ui: { notify: () => {} }, cwd: tmpdir() } as unknown as ExtensionCommandContext,
		{
			type,
			path: '/doc.md',
			text: options.text,
			strategy: options.strategy,
			parts: options.parts,
			forceStrategy: options.forceStrategy ?? false,
			splitThresholdChars: options.splitThresholdChars,
		},
		20,
	);
	// 名字就是契约：这些用例的输入都是合法文稿，buildPlan 返回 null 说明回归，得报清楚
	if (!plan) throw new Error('buildPlan returned null for a valid fixture');
	return plan;
}

const TWO_SECTIONS = '# 甲\n\n内容甲。\n\n# 乙\n\n内容乙。\n';

describe('buildPlan 的阈值取自调用方快照', () => {
	it('低于锁定阈值：单遍（整篇一块）', async () => {
		const plan = await planOrThrow({
			text: TWO_SECTIONS,
			strategy: 'headings',
			splitThresholdChars: 9000,
		});
		expect(plan.chunks).toHaveLength(1);
		expect(plan.chunks[0].label).toBe('整篇');
	});

	it('不低于锁定阈值：按策略切块（即便配置里的默认阈值更高）', async () => {
		const plan = await planOrThrow({
			text: TWO_SECTIONS,
			strategy: 'headings',
			splitThresholdChars: 10,
		});
		expect(plan.chunks).toHaveLength(2);
		expect(plan.chunks.map((chunk) => chunk.label)).toEqual(['§甲', '§乙']);
	});

	it('forceStrategy 时无视阈值（命令行显式给了策略）', async () => {
		const plan = await planOrThrow({
			text: TWO_SECTIONS,
			strategy: 'headings',
			forceStrategy: true,
			splitThresholdChars: 9000,
		});
		expect(plan.chunks).toHaveLength(2);
	});

	it('低于阈值但整篇一块超过行上限：按行切开，不中止评审', async () => {
		// 2500 行短行文稿：字符数远低于阈值，却超过单块 2000 行硬上限（read 会静默截断）
		const text = Array.from({ length: 2500 }, (_, i) => `行 ${i + 1}`).join('\n');
		const plan = await planOrThrow({
			text,
			strategy: 'headings',
			splitThresholdChars: 100_000,
		});
		expect(plan.chunks.length).toBeGreaterThan(1);
		expect(plan.chunks.every((chunk) => chunk.end - chunk.start + 1 <= 2000)).toBe(true);
		expect(plan.chunks[0].start).toBe(1);
		expect(plan.chunks.at(-1)!.end).toBe(2500);
	});
});
