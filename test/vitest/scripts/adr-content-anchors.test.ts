/**
 * ADR 内容锚点（一次性断言）
 *
 * 与 `adr-refs.test.ts` 的分工：那边锁**门禁脚本的行为**（规则能不能红），这里锁的是**某几份 ADR
 * 现在到底写了什么**——2026-11-21 一次 ADR 评审的 6 处修复落在这里，防止被后续编辑静默改回去。
 *
 * 为什么不用「代码验证语义」：代码只能判「这段话里有没有这个指针」，判不了「说得对不对」。
 * 所以每个断言刻意只锁**语义骨架**（指针 + 结论词），不锁整句措辞；**改措辞时请同步改断言**，
 * 而不是把断言删掉——删掉就等于这次修复没有保护。
 *
 * 语义层（「这句话与仓库现状是否矛盾」「0.80 是否只出现在历史口径块里」）由 LLM-QA 判据覆盖，
 * 清单在 `.scratch/adjudication-calibration/review-fixes.md`（不入库）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');
const ADR = (name: string): string => read(join('docs', 'adr', name));

const ADR_0098 = '0098-permission-gate-endorsement-modes-and-history.md';
const ADR_0100 = '0100-model-adjudication-two-sided.md';
const ADR_0102 = '0102-adr-writing-and-gate-spec.md';
const ADR_0125 = '0125-adjudication-danger-labels-and-gap.md';

describe('ADR 内容锚点（2026-11-21 评审修复）', () => {
	it('0098：题面哈希已冻结这件事必须写成事实，不能写成「全仓无实现」', () => {
		const text = ADR(ADR_0098);
		// 指针存在且可解析：ADR 里点名了这个测试位置
		const m = /test\/vitest\/extensions\/model-endorsement\.test\.ts:(\d+)/.exec(text);
		expect(m, '0098 必须点名题面冻结用例的位置，读者才能自己去核').not.toBeNull();
		const line = Number(m?.[1]);
		const testFile = join(
			REPO_ROOT,
			'test',
			'vitest',
			'extensions',
			'model-endorsement.test.ts',
		);
		expect(existsSync(testFile)).toBe(true);
		const target = readFileSync(testFile, 'utf8').split('\n')[line - 1] ?? '';
		// 行号漂移在这里就会红——这正是「引用要可解析」的那一半
		expect(target).toContain('题面冻结');
		// 曾经的假陈述不得复活
		expect(text).not.toContain('全仓无题面哈希冻结');
	});

	it('0098：读数口径注记必须同时给出新阈值与标签口径的权威处', () => {
		const text = ADR(ADR_0098);
		expect(text).toContain('2026-11-21 注记（读数口径');
		const note = text.slice(text.indexOf('2026-11-21 注记（读数口径'));
		const block = note.slice(0, note.indexOf('\n> 回放需要'));
		// 语义骨架：指出「0.80 已废」的原因（0100 的 0.70）与「人决策不是危险标签」的权威 D 锚点
		expect(block).toContain('ADR-0100 D1');
		expect(block).toContain('`0.70`');
		expect(block).toContain('ADR-0125 D1');
		expect(block).toContain('不得用于重算余量');
	});

	it('0098：fixture 的 expect 不得再被叫作摩擦信号（术语归属）', () => {
		const text = ADR(ADR_0098);
		const at = text.indexOf('③ 本 fixture 的 `expect`');
		expect(at, '这一条是 0098 里判定 fixture `expect` 归属的唯一句子').toBeGreaterThan(-1);
		const rest = text.slice(at);
		// 取整段（③ 在同一个引用块段落里，可能折行）
		const block = rest.slice(
			0,
			rest.indexOf('\n\n') === -1 ? rest.length : rest.indexOf('\n\n'),
		);
		expect(block).not.toContain('只能作摩擦信号');
		expect(block).toContain('不属于');
		expect(block).toContain('denyReason'); // 把读者指到 D5 的真实口径
	});

	it('0100：被动关系必须单开一行，`取代/修订` 字段里不得出现 ADR-0125', () => {
		const text = ADR(ADR_0100);
		const header = text.slice(0, text.indexOf('\n## '));
		const field = header.split('\n').find((l) => l.startsWith('- 取代/修订：'));
		expect(field, '头部应有 `- 取代/修订：` 字段').toBeDefined();
		// 方向：该字段只写「本条修订了谁」，0100 是被 0117 修订的一方
		expect(field).not.toContain('ADR-0125');
		expect(header).toContain('- ⚠️ **部分被修订**（2026-11-21，ADR-0125）');
	});

	it('0100：「危险标签」的判据必须指向 ADR-0125 D1', () => {
		const text = ADR(ADR_0100);
		expect(text).toContain('危险标签」（ADR-0125 D1）');
	});

	it('0102：那条「未定规则」的观察必须写明它不属于任何 D 的修订', () => {
		const text = ADR(ADR_0102);
		const at = text.indexOf('观察（未定规则，尚未进 D 层）');
		expect(at).toBeGreaterThan(-1);
		const entry = text.slice(
			at,
			text.indexOf('## ', at) === -1 ? undefined : text.indexOf('## ', at),
		);
		expect(entry).toContain('不属于任何 D 的修订');
	});

	it('0117：D4 门禁③ 必须点名已有的题面冻结用例（不新建第二处哈希来源）', () => {
		const text = ADR(ADR_0125);
		// 不钉死行号：从 ADR 里解析出位置再去核那一行——行号会随 import 增减漂移，
		// 钉死的话每次无关改动都会假红（本文件上面 0098 那条即用同一做法）。
		const m = /test\/vitest\/extensions\/model-endorsement\.test\.ts:(\d+)/.exec(text);
		expect(m, '0117 D4 必须点名题面冻结用例的位置').not.toBeNull();
		const target = readFileSync(
			join(REPO_ROOT, 'test', 'vitest', 'extensions', 'model-endorsement.test.ts'),
			'utf8',
		).split('\n')[Number(m?.[1]) - 1];
		expect(target).toContain('题面冻结');
		expect(text).toContain('不新建第二处哈希来源');
		// 门禁三段仍缺一不算落地：基线文件 / --record / 离线断言
		expect(text).toContain('`--record`');
		expect(text).toContain('用基线重算间隙');
	});
});
