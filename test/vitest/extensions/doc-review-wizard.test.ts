import { describe, it, expect } from 'vitest';
import {
	STEP_ORDER,
	clearAfterStep,
	contextLine,
	previousVisitedStep,
	runWizard,
	shouldVisitStep,
	strategyWasChosen,
	type StepId,
	type WizardConstraints,
	type WizardHooks,
	type WizardState,
} from '../../../extensions/verification/doc-review/wizard.js';
import type { DocType } from '../../../extensions/verification/doc-review/types.js';

const article: DocType = {
	id: 'technical-article',
	label: '技术文章',
	description: '',
	reference: 'none',
	prompts: new Map(),
};
const digest: DocType = { ...article, id: 'digest', label: '全文提炼', reference: 'optional' };

const base: WizardConstraints = {
	typeGiven: false,
	pathGiven: false,
	sourceGiven: false,
	strategyGiven: false,
	partsGiven: false,
	loopGiven: false,
	messageCount: 0,
	splitThresholdChars: 8000,
	maxChunks: 30,
};

describe('shouldVisitStep', () => {
	it('交互式起步时：类型 → 目标 → 策略 → 模式（无消息时跳模式）', () => {
		const state: WizardState = {};
		expect(shouldVisitStep('type', state, base)).toBe(true);
		expect(shouldVisitStep('target', state, base)).toBe(true);
		expect(shouldVisitStep('source', state, base)).toBe(false); // 还没选类型
		expect(shouldVisitStep('strategy', state, base)).toBe(false); // 未达阈值
		expect(shouldVisitStep('mode', state, base)).toBe(false); // 无历史消息
	});

	it('命令行给了 --path 就不问目标屏；但路径被清掉后必须重新问', () => {
		const given: WizardConstraints = { ...base, pathGiven: true };
		expect(shouldVisitStep('target', { path: '/a.md' }, given)).toBe(false);
		// 回退越过目标屏 / 文件读不到：path 没了，不问就会带着 undefined 一路到底
		expect(shouldVisitStep('target', {}, given)).toBe(true);
	});

	it('参照源只对「可带原文」的类型提问', () => {
		expect(shouldVisitStep('source', { type: article }, base)).toBe(false);
		expect(shouldVisitStep('source', { type: digest }, base)).toBe(true);
		// --source 给了且值还在 → 不问；值被回退清掉 → 必须重问
		const given: WizardConstraints = { ...base, sourceGiven: true };
		expect(shouldVisitStep('source', { type: digest, sourcePath: '/raw.md' }, given)).toBe(
			false,
		);
		expect(shouldVisitStep('source', { type: digest }, given)).toBe(true);
	});

	it('超过阈值才问分块策略；命令行给了且值还在就不再问', () => {
		expect(shouldVisitStep('strategy', { chars: 7999 }, base)).toBe(false);
		expect(shouldVisitStep('strategy', { chars: 8000 }, base)).toBe(true);
		const given: WizardConstraints = { ...base, strategyGiven: true };
		expect(shouldVisitStep('strategy', { chars: 8000, strategy: 'agent' }, given)).toBe(false);
		// 回退把 --strategy 清掉后，大文档必须重新问（不能静默用 defaultStrategy）
		expect(shouldVisitStep('strategy', { chars: 8000 }, given)).toBe(true);
	});

	it('只有均分才问段数；命令行给了且值还在就不问', () => {
		expect(shouldVisitStep('parts', { strategy: 'headings' }, base)).toBe(false);
		expect(shouldVisitStep('parts', { strategy: 'equal' }, base)).toBe(true);
		const given: WizardConstraints = { ...base, partsGiven: true };
		expect(shouldVisitStep('parts', { strategy: 'equal', parts: 4 }, given)).toBe(false);
		// 回退把 --parts 清掉后要重新问（否则静默退回 planEqual(text, 1)）
		expect(shouldVisitStep('parts', { strategy: 'equal' }, given)).toBe(true);
	});

	it('模式只在会话已有消息时问；--loop 给了且值还在则跳过', () => {
		expect(shouldVisitStep('mode', {}, { ...base, messageCount: 3 })).toBe(true);
		const given: WizardConstraints = { ...base, messageCount: 3, loopGiven: true };
		expect(shouldVisitStep('mode', { loop: true }, given)).toBe(false);
		// 回退把 --loop 清掉后要重新问（否则静默变成「只审不改」）
		expect(shouldVisitStep('mode', {}, given)).toBe(true);
	});

	it('步骤顺序固定为 type→target→source→strategy→parts→mode', () => {
		expect([...STEP_ORDER]).toEqual(['type', 'target', 'source', 'strategy', 'parts', 'mode']);
	});
});

describe('contextLine（上一屏的状态要带到下一屏）', () => {
	it('空状态不产生任何噪声', () => {
		expect(contextLine({})).toBe('');
	});

	it('逐项累加已确定状态', () => {
		expect(contextLine({ type: article })).toBe('类型：技术文章');
		expect(contextLine({ type: article, path: 'a.md' })).toBe('类型：技术文章 · 文稿：a.md');
		expect(
			contextLine({
				type: digest,
				path: 'a.md',
				sourcePath: 'raw.md',
				strategy: 'equal',
				parts: 4,
			}),
		).toBe('类型：全文提炼 · 文稿：a.md · 参照源：raw.md · 分块：均分 4 段');
	});

	it('PDF 提取稿：展示用户选的源文件而不是临时提取路径', () => {
		expect(
			contextLine({
				type: article,
				path: '/cwd/tmp/.doc-review/s1/extracted/paper.txt',
				originPath: '/docs/paper.pdf',
			}),
		).toBe('类型：技术文章 · 文稿：/docs/paper.pdf');
	});

	it('策略与模式的展示文案', () => {
		expect(contextLine({ strategy: 'headings' })).toContain('按标题分');
		expect(contextLine({ strategy: 'agent' })).toContain('Agent 自主分');
		expect(contextLine({ loop: true })).toContain('循环修复');
		expect(contextLine({ loop: false })).toContain('只审不改');
	});

	it('均分策略还没定段数时不渲染半成品的 `均分 ? 段`', () => {
		expect(contextLine({ strategy: 'equal' })).toBe('分块：均分（段数待定）');
		expect(contextLine({ strategy: 'equal' })).not.toContain('?');
	});
});

describe('clearAfterStep（回退时清掉依赖它的后续状态）', () => {
	const full: WizardState = {
		type: digest,
		path: 'a.md',
		sourcePath: 'raw.md',
		strategy: 'equal',
		parts: 4,
		chars: 9000,
		loop: true,
		fresh: true,
	};

	it('从「策略」回退到「参照源」：只清策略与段数，参照源保留（用于预填）', () => {
		const next = clearAfterStep(full, 'source');
		expect(next.sourcePath).toBe('raw.md');
		expect(next.strategy).toBeUndefined();
		expect(next.parts).toBeUndefined();
		expect(next.loop).toBeUndefined();
	});

	it('回退到「目标」：清掉参照源/策略/段数/模式，路径与类型保留（用于预填）', () => {
		const next = clearAfterStep(full, 'target');
		expect(next.type).toBe(digest);
		expect(next.path).toBe('a.md');
		expect(next.sourcePath).toBeUndefined();
		expect(next.strategy).toBeUndefined();
		expect(next.parts).toBeUndefined();
		expect(next.loop).toBeUndefined();
		expect(next.fresh).toBeUndefined();
	});

	it('回退到「类型」：类型保留用于高亮，其余全部清空', () => {
		const next = clearAfterStep(full, 'type');
		expect(next.type).toBe(digest);
		expect(next.path).toBeUndefined();
		expect(next.sourcePath).toBeUndefined();
		expect(next.strategy).toBeUndefined();
	});

	it('回退到最后一屏不改变任何状态', () => {
		expect(clearAfterStep(full, 'mode')).toEqual(full);
	});
});

describe('previousVisitedStep（回退只退到访问过的屏）', () => {
	it('跳过被 CLI 参数跳过的屏', () => {
		expect(previousVisitedStep(2, new Set<StepId>(['type']))).toBe(0);
	});

	it('前面没有访问过的屏 → -1（按 Esc 即取消）', () => {
		expect(previousVisitedStep(2, new Set<StepId>())).toBe(-1);
	});
});

describe('strategyWasChosen（forceStrategy 的判据）', () => {
	it('只看本次状态里有没有策略，不看命令行标志', () => {
		expect(strategyWasChosen({ strategy: 'headings' })).toBe(true);
		expect(strategyWasChosen({ strategy: 'equal', parts: 2 })).toBe(true);
		// 回退清掉 --strategy 后，状态里没有策略 → 不得强制分块
		expect(strategyWasChosen({})).toBe(false);
	});
});

/** 默认 hooks：各屏什么都不做、直接前进 */
function makeHooks(overrides: Partial<WizardHooks> = {}): WizardHooks {
	return {
		readText: async () => ({ text: 'body' }),
		onRejected: () => {},
		onCancel: () => {},
		ask: async () => false,
		...overrides,
	};
}

describe('runWizard（推进 / 回退 / 读文件失败）', () => {
	it('按顺序跑完各屏，并把上一屏的状态带进下一屏', async () => {
		const asked: Array<{ step: StepId; context: string }> = [];
		const final = await runWizard(
			{},
			base,
			makeHooks({
				readText: async () => ({ text: 'x'.repeat(9000) }),
				ask: async (step, state, context) => {
					asked.push({ step, context });
					switch (step) {
						case 'type':
							state.type = digest;
							return false;
						case 'target':
							state.path = '/doc.md';
							return false;
						case 'source':
							return false;
						case 'strategy':
							state.strategy = 'equal';
							return false;
						case 'parts':
							state.parts = 2;
							return false;
						case 'mode':
							return false;
						default:
							throw new Error(`unexpected step ${step}`);
					}
				},
			}),
		);

		expect(asked.map((entry) => entry.step)).toEqual([
			'type',
			'target',
			'source',
			'strategy',
			'parts',
		]);
		expect(asked[1].context).toContain('类型：全文提炼');
		expect(final).toMatchObject({ type: digest, path: '/doc.md', strategy: 'equal', parts: 2 });
	});

	it('--path 读不到时直接失败，不再往下问参照源/策略/模式', async () => {
		const asked: StepId[] = [];
		let unreadable = 0;
		let cancelled = 0;
		const messages: string[] = [];
		const final = await runWizard(
			{ type: article, path: '/nope.md' },
			{ ...base, typeGiven: true, pathGiven: true },
			makeHooks({
				readText: async () => ({ error: '不是可读文件：/x.md' }),
				onRejected: (_state, message) => {
					unreadable += 1;
					messages.push(message);
				},
				onCancel: () => {
					cancelled += 1;
				},
				ask: async (step) => {
					asked.push(step);
					return false;
				},
			}),
		);

		expect(final).toBeNull();
		expect(unreadable).toBe(1);
		expect(cancelled).toBe(0);
		expect(asked).toEqual([]);
		// 拒绝文案由 readText 实现方给出（如「超尺寸」与「读不到」是两回事），向导不能自己编
		expect(messages).toEqual(['不是可读文件：/x.md']);
	});

	it('交互式选到的文件读不到时退回目标屏重选', async () => {
		const asked: StepId[] = [];
		let unreadable = 0;
		let targetCount = 0;
		const final = await runWizard(
			{ type: article },
			{ ...base, typeGiven: true, strategyGiven: true },
			makeHooks({
				readText: async (state) =>
					state.path === '/bad.md'
						? { error: '不是可读文件：' + state.path }
						: { text: 'abc' },
				onRejected: () => {
					unreadable += 1;
				},
				ask: async (step, state) => {
					asked.push(step);
					if (step === 'target') {
						targetCount += 1;
						state.path = targetCount === 1 ? '/bad.md' : '/good.md';
					}
					return false;
				},
			}),
		);

		expect(asked).toEqual(['target', 'target']);
		expect(unreadable).toBe(1);
		expect(final).toMatchObject({ path: '/good.md', chars: 3 });
	});

	it('回退清掉命令行参数后必须重新提问，不能静默换成默认值', async () => {
		const asked: StepId[] = [];
		let modeVisited = false;
		const final = await runWizard(
			{ type: article, strategy: 'equal', parts: 4 },
			{
				...base,
				typeGiven: true,
				strategyGiven: true,
				partsGiven: true,
				messageCount: 3,
			},
			makeHooks({
				readText: async () => ({ text: 'x'.repeat(9000) }),
				ask: async (step, state) => {
					asked.push(step);
					switch (step) {
						case 'target':
							state.path = '/doc.md';
							return false;
						case 'strategy':
							state.strategy = 'agent';
							return false;
						case 'mode':
							if (modeVisited) return false;
							modeVisited = true;
							return true; // Esc：退回上一屏（target），沿途清掉 CLI 给的 strategy/parts
						default:
							return false;
					}
				},
			}),
		);

		// 第一次进入时 strategy/parts 被 CLI 参数跳过（不在 asked 里）；
		// 回退到 target 后它们必须重新出现，而不是带着 undefined 继续走
		expect(asked).toEqual(['target', 'mode', 'target', 'strategy', 'mode']);
		expect(final?.strategy).toBe('agent');
		// 被清掉的 --parts 不再静默沿用，也不会被默认值顶替（策略已改成 agent）
		expect(final?.parts).toBeUndefined();
	});

	it('第一屏按 Esc = 取消整个命令', async () => {
		let cancelled = 0;
		const final = await runWizard(
			{},
			base,
			makeHooks({
				onCancel: () => {
					cancelled += 1;
				},
				ask: async () => true,
			}),
		);

		expect(final).toBeNull();
		expect(cancelled).toBe(1);
	});

	it('中途 Esc 退回上一屏：清掉后续状态，且被清掉的 --path 会重新提问', async () => {
		const asked: StepId[] = [];
		const sourcePaths: Array<string | undefined> = [];
		let firstSource = true;
		const final = await runWizard(
			{ path: '/doc.md' },
			{ ...base, typeGiven: false, pathGiven: true, strategyGiven: true },
			makeHooks({
				readText: async () => ({ text: 'x'.repeat(9000) }),
				ask: async (step, state) => {
					asked.push(step);
					switch (step) {
						case 'type':
							state.type = digest;
							return false;
						case 'target':
							state.path = '/doc.md';
							return false;
						case 'source':
							sourcePaths.push(state.sourcePath);
							if (firstSource) {
								firstSource = false;
								state.sourcePath = '/raw.md';
								return true; // Esc 退回上一屏（type）
							}
							return false;
						case 'strategy':
							return false;
						case 'parts':
							return false;
						case 'mode':
							return false;
						default:
							throw new Error(`unexpected step ${step}`);
					}
				},
			}),
		);

		// 回退越过 type 屏把 --strategy 一并清掉 → 拿到可读文稿后策略屏重新出现（不能再静默沿用 CLI 值）
		expect(asked).toEqual(['type', 'source', 'type', 'target', 'source', 'strategy']);
		// 退回 type 屏时 sourcePath 已被清掉，用户要重新选
		expect(sourcePaths[1]).toBeUndefined();
		expect(final).toMatchObject({ type: digest, path: '/doc.md' });
	});

	it('回退清掉 --strategy 且低于阈值：状态里不留策略，调用方不得强制分块', async () => {
		const asked: StepId[] = [];
		let modeEscaped = false;
		const final = await runWizard(
			{ path: '/small.md', strategy: 'equal', parts: 2 },
			{
				...base,
				pathGiven: true,
				strategyGiven: true,
				partsGiven: true,
				messageCount: 3,
			},
			makeHooks({
				readText: async () => ({ text: 'x'.repeat(900) }), // 低于阈值 8000
				ask: async (step, state) => {
					asked.push(step);
					switch (step) {
						case 'type':
							state.type = article;
							return false;
						case 'target':
							state.path = '/small.md';
							return false;
						case 'mode':
							if (modeEscaped) return false;
							modeEscaped = true;
							return true; // Esc 退回 type 屏，沿途清掉 --strategy / --parts
						default:
							return false;
					}
				},
			}),
		);

		expect(asked).toEqual(['type', 'mode', 'type', 'target', 'mode']);
		expect(final?.strategy).toBeUndefined();
		// 旧实现用 `constraints.strategyGiven` 判 force，会把这份小文稿按 defaultStrategy 强制分块
		expect(strategyWasChosen(final!)).toBe(false);
	});

	it('命令行 --parts 不可行：不跳过段数屏，交给 askParts 重新问（ADR-0077 决策 5）', async () => {
		// 5000 行 / 55KB：一次 read 读不完 → 至少 3 段，`--parts 1` 不可行
		const text = `${'x'.repeat(10)}\n`.repeat(5000);
		const asked: StepId[] = [];
		const seenParts: Array<number | undefined> = [];
		const final = await runWizard(
			{ type: article, path: '/big.md', strategy: 'equal', parts: 1 },
			{
				...base,
				typeGiven: true,
				pathGiven: true,
				strategyGiven: true,
				partsGiven: true,
			},
			makeHooks({
				readText: async () => ({ text }),
				ask: async (step, state) => {
					asked.push(step);
					if (step === 'parts') {
						// 非法值必须已被清掉，否则会带着它直接跳过段数屏
						seenParts.push(state.parts);
						state.parts = 3;
					}
					return false;
				},
			}),
		);

		expect(asked).toEqual(['parts']);
		expect(seenParts).toEqual([undefined]);
		expect(final?.parts).toBe(3);
	});

	it('命令行 --parts 可行时仍跳过段数屏（验算不额外多问一屏）', async () => {
		const text = `${'x'.repeat(10)}\n`.repeat(10);
		const asked: StepId[] = [];
		const final = await runWizard(
			{ type: article, path: '/small.md', strategy: 'equal', parts: 2 },
			{
				...base,
				typeGiven: true,
				pathGiven: true,
				strategyGiven: true,
				partsGiven: true,
			},
			makeHooks({
				readText: async () => ({ text }),
				ask: async (step) => {
					asked.push(step);
					return false;
				},
			}),
		);

		expect(asked).not.toContain('parts');
		expect(final?.parts).toBe(2);
	});

	it('--parts 在默认上限内、但超出配置的 maxChunks：必须回到段数屏（不能到 buildPlan 才中止）', async () => {
		const text = `${'x'.repeat(10)}\n`.repeat(10);
		const seenParts: Array<number | undefined> = [];
		const final = await runWizard(
			{ type: article, path: '/small.md', strategy: 'equal', parts: 5 },
			{
				...base,
				maxChunks: 2,
				typeGiven: true,
				pathGiven: true,
				strategyGiven: true,
				partsGiven: true,
			},
			makeHooks({
				readText: async () => ({ text }),
				ask: async (step, state) => {
					if (step === 'parts') {
						seenParts.push(state.parts);
						state.parts = 2;
					}
					return false;
				},
			}),
		);

		expect(seenParts).toEqual([undefined]);
		expect(final?.parts).toBe(2);
	});

	it('策略是向导里选的、--parts 不可行：同样回到段数屏', async () => {
		const text = `${'x'.repeat(10)}\n`.repeat(5000);
		const seenParts: Array<number | undefined> = [];
		const final = await runWizard(
			{ type: article, path: '/big.md', parts: 1 },
			{ ...base, typeGiven: true, pathGiven: true, partsGiven: true },
			makeHooks({
				readText: async () => ({ text }),
				ask: async (step, state) => {
					if (step === 'strategy') state.strategy = 'equal';
					if (step === 'parts') {
						seenParts.push(state.parts);
						state.parts = 3;
					}
					return false;
				},
			}),
		);

		expect(seenParts).toEqual([undefined]);
		expect(final?.parts).toBe(3);
	});

	it('命令行 --path 起步、回退重选后读不到：退回目标屏（不是直接失败）', async () => {
		const asked: StepId[] = [];
		let unreadable = 0;
		let targetCount = 0;
		let modeEscaped = false;
		const final = await runWizard(
			{ path: '/initial.md', strategy: 'equal', parts: 2 },
			{
				...base,
				pathGiven: true,
				strategyGiven: true,
				partsGiven: true,
				messageCount: 3,
			},
			makeHooks({
				readText: async (state) =>
					state.path === '/bad.md'
						? { error: '无法读取文件' }
						: { text: 'x'.repeat(9000) },
				onRejected: () => {
					unreadable += 1;
				},
				ask: async (step, state) => {
					asked.push(step);
					switch (step) {
						case 'type':
							state.type = article;
							return false;
						case 'target':
							targetCount += 1;
							state.path = targetCount === 1 ? '/bad.md' : '/good.md';
							return false;
						case 'strategy':
							state.strategy = 'agent';
							return false;
						case 'mode':
							if (modeEscaped) return false;
							modeEscaped = true;
							return true; // Esc 退回 type 屏，清掉 path 但 pathGiven 仍为 true
						default:
							return false;
					}
				},
			}),
		);

		// 旧实现按静态 pathGiven 判「没有目标屏可回退」→ 直接返回 null
		expect(final).not.toBeNull();
		expect(unreadable).toBe(1);
		expect(asked).toEqual(['type', 'mode', 'type', 'target', 'target', 'strategy', 'mode']);
		expect(final).toMatchObject({ path: '/good.md', strategy: 'agent', chars: 9000 });
	});
});

describe('能力闸门：不可评审的文稿在向导里就拦住', () => {
	const constraints: WizardConstraints = {
		...base,
		typeGiven: true,
		pathGiven: true,
		strategyGiven: true,
		maxChunks: 30,
	};
	const pdfBytes = `%PDF-1.4\n${'stream \u0000\u0001'.repeat(200)}`;
	const oversized = Array.from({ length: 3000 }, () => 'x'.repeat(100)).join('\n');

	it('--path 指向非文本文件（非 PDF）：报「不是文本文件」并给出转换命令，一个后续屏都不问', async () => {
		const asked: StepId[] = [];
		const rejected: string[] = [];
		const final = await runWizard({ type: article, path: '/a.pptx' }, constraints, {
			readText: async () => ({ text: pdfBytes }),
			onRejected: (_state, message) => rejected.push(message),
			onCancel: () => {},
			ask: async (step) => {
				asked.push(step);
				return false;
			},
		});

		expect(final).toBeNull();
		expect(rejected[0]).toContain('markitdown');
		expect(asked).toEqual([]);
	});

	it('--path 超出默认块数包络：向导不再拦，继续问策略（确认发生在评审开始时）', async () => {
		const rejected: string[] = [];
		const asked: StepId[] = [];
		await runWizard(
			{ type: article, path: '/big.md' },
			{ ...constraints, maxChunks: 3 },
			{
				readText: async () => ({ text: oversized }),
				onRejected: (_state, message) => rejected.push(message),
				onCancel: () => {},
				ask: async (step) => {
					asked.push(step);
					return false;
				},
			},
		);

		expect(rejected).toEqual([]);
		expect(asked).toContain('strategy');
	});

	it('交互式选到 PDF：退回目标屏重选，不带着二进制继续问策略', async () => {
		const asked: StepId[] = [];
		let targetCount = 0;
		const rejected: string[] = [];
		const final = await runWizard(
			{ type: article },
			{ ...base, typeGiven: true, maxChunks: 30 },
			{
				readText: async (state) => ({
					text: state.path === '/a.pdf' ? pdfBytes : '# 标题\n\n## 一\n正文\n## 二\n正文',
				}),
				onRejected: (_state, message) => rejected.push(message),
				onCancel: () => {},
				ask: async (step, state) => {
					asked.push(step);
					if (step === 'target') {
						targetCount += 1;
						state.path = targetCount === 1 ? '/a.pdf' : '/good.md';
					}
					return false;
				},
			},
		);

		expect(rejected).toHaveLength(1);
		expect(asked.filter((step) => step === 'target')).toHaveLength(2);
		expect(final).toMatchObject({ path: '/good.md' });
		// 能力探测结果会跟着状态走下去：策略屏据此渲染可选策略
		expect(final?.caps?.hasHeadings).toBe(true);
	});
});
