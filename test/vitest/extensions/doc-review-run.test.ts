import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import {
	buildPlan,
	isOnOriginPath,
	runReview,
} from '../../../extensions/verification/review/doc/pipeline.js';
import { READ_HARD_CAP_BYTES } from '../../../extensions/verification/review/doc/types.js';
import { REPORT_ENTRY_TYPE } from '../../../extensions/verification/review/doc/report.js';
import type { DocType } from '../../../extensions/verification/review/doc/types.js';

/**
 * 评审主循环的「停止语义」与「可行性闸门」——用户 UAT 实测踩到的两个坑：
 *
 *  1. 按 Esc（模型轮 `stopReason=aborted`）之后**仍在继续发下一块**：实测一次运行里 aborted 32 次、
 *     却继续发了 22 个块，跑 3 分钟，最后拿一堆空回复合成出幻觉报告。
 *  2. 14.5MB 的 PDF 被当文本读进来，切出 **297 块**（上限 30）——agent 策略的降级分支不做验算。
 *
 * 驱动方式：stub 出最小 pi/ctx（sendUserMessage 同步落一条助手消息、navigateTree 恒成功），
 * 断言落在「发了几次 prompt」与「用户看到什么提示」上——这正是用户能感知的症状。
 */

interface Turn {
	text: string;
	stopReason?: string;
	/** 模拟「模型在本轮内已经用 edit/write 改了文件」（Esc 不回滚已完成的工具调用） */
	onSend?: () => void;
}

interface Harness {
	pi: ExtensionAPI;
	ctx: ExtensionCommandContext;
	sent: string[];
	notices: Array<{ message: string; level?: string }>;
	/** `ctx.ui.select` 的调用留痕（确认对话框） */
	selects: Array<{ title: string; items: string[] }>;
	/** 输入框当前内容（复刻 pi 的 `navigateTree` 副作用，见 `navigateTo` 注释） */
	editor: () => string;
	/** `ctx.ui.setWidget` 调用序列（key + 是否挂了内容） */
	widgets: Array<{ key: string; shown: boolean }>;
	statuses: string[];
	/** `pi.appendEntry` 的留痕（用于断言「有没有把 active 写进会话」） */
	appended: Array<{ customType: string; data: unknown }>;
}

function harness(options: {
	turns: Turn[];
	confirmAnswer?: string;
	/** 当前 leaf：与 `RunOptions.baseId` 不同才会真的触发 navigateTree */
	leafId?: string;
}): Harness {
	const turns = [...options.turns];
	const sent: string[] = [];
	const notices: Array<{ message: string; level?: string }> = [];
	const selects: Array<{ title: string; items: string[] }> = [];
	const widgets: Array<{ key: string; shown: boolean }> = [];
	const statuses: string[] = [];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const entries: Array<Record<string, unknown>> = [
		{ id: 'u1', type: 'message', message: { role: 'user', content: 'hi' } },
	];
	/** 输入框内容：pi 的 navigateTree 目标是用户消息时会把该消息全文写进来（仅当为空） */
	let editorText = '';
	let counter = 0;

	const send = (): void => {
		const turn = turns.shift();
		if (!turn) throw new Error('未预期的 prompt：脚本里的模型回复已用尽');
		turn.onSend?.();
		counter += 1;
		entries.push({
			id: `a${counter}`,
			type: 'message',
			message: {
				role: 'assistant',
				content: [{ type: 'text', text: turn.text }],
				stopReason: turn.stopReason ?? 'stop',
			},
		});
	};

	const pi = {
		sendUserMessage: (prompt: string) => {
			sent.push(prompt);
			// 复刻真实 pi：发送提示词会追加一条 user 消息节点（waitForPromptLanded 靠它确认落盘）
			entries.push({
				id: `u-sent-${sent.length}`,
				type: 'message',
				message: { role: 'user', content: prompt },
			});
			send();
		},
		appendEntry: (customType: string, data: unknown) => {
			appended.push({ customType, data });
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		mode: 'tui',
		cwd: process.cwd(),
		ui: {
			notify: (message: string, level?: string) => notices.push({ message, level }),
			setStatus: (_key: string, text: string | undefined) => {
				if (text !== undefined) statuses.push(text);
			},
			setWidget: (key: string, content: unknown) => {
				widgets.push({ key, shown: content !== undefined });
			},
			custom: async () => null,
			select: async (title: string, items: string[]) => {
				selects.push({ title, items });
				return options.confirmAnswer;
			},
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
		},
		hasUI: true,
		sessionManager: {
			getSessionId: () => 'sess-test',
			getEntries: () => entries,
			getLeafId: () => options.leafId ?? 'a0',
		},
		waitForIdle: async () => {},
		isIdle: () => true,
		hasPendingMessages: () => false,
		navigateTree: async (entryId: string) => {
			// 复刻 pi：目标是**用户消息** → 该消息全文进输入框（且只在输入框为空时写）
			const entry = entries.find((item) => item.id === entryId) as
				{ type?: string; message?: { role?: string; content?: unknown } } | undefined;
			if (
				entry?.type === 'message' &&
				entry.message?.role === 'user' &&
				editorText.trim() === ''
			) {
				editorText = String(entry.message.content);
			}
			return { cancelled: false };
		},
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		sent,
		notices,
		statuses,
		appended,
		selects,
		widgets,
		editor: () => editorText,
	};
}

const article: DocType = {
	id: 'technical-article',
	label: '技术文章',
	description: '',
	reference: 'none',
	prompts: new Map([
		['rubric', '判据-标记-XYZ：P0 会误导读者；P1 缺证据'],
		['chunk', '评审 {path} L{start}-{end} 第 {index}/{total} 块'],
		['synthesize', '合成：{findings}'],
		['fix', '修订 {path}'],
		['plan', '给 {path} 出计划（≤{maxChunks} 块，共 {totalLines} 行）'],
	]),
};

let cwd = '';

beforeEach(() => {
	cwd = mkdtempSync(path.join(tmpdir(), 'doc-review-run-'));
});

afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

function writeDoc(name: string, text: string): string {
	const file = path.join(cwd, name);
	writeFileSync(file, text, 'utf-8');
	return file;
}

function runOptions(docPath: string, overrides: Record<string, unknown> = {}) {
	return {
		type: article,
		path: docPath,
		strategy: 'equal' as const,
		parts: 3,
		forceStrategy: true,
		loop: false,
		baseId: 'a0',
		splitThresholdChars: 8000,
		maxChunks: 30,
		...overrides,
	};
}

describe('Esc（stopReason=aborted）必须停止整个评审', () => {
	it('第 1 块被中止后不再发第 2、3 块', async () => {
		const doc = writeDoc(
			'doc.md',
			Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'),
		);
		const h = harness({ turns: [{ text: '', stopReason: 'aborted' }] });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.sent).toHaveLength(1);
		expect(h.notices.some((n) => n.message.includes('已中断'))).toBe(true);
	});

	it('用户看得见状态栏里有「Esc 中断」的提示', async () => {
		const doc = writeDoc(
			'doc.md',
			Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'),
		);
		const h = harness({ turns: [{ text: '', stopReason: 'aborted' }] });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.statuses.some((text) => text.includes('Esc 中断'))).toBe(true);
	});
});

describe('stopReason=error 必须中止（不能拿空回复继续下一块）', () => {
	it('第 1 块报错后立即停止并说明原因', async () => {
		const doc = writeDoc(
			'doc.md',
			Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'),
		);
		const h = harness({ turns: [{ text: '', stopReason: 'error' }] });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.sent).toHaveLength(1);
		expect(h.notices.some((n) => n.message.includes('失败'))).toBe(true);
	});
});

describe('可行性闸门：内存上限硬拒、超包络只问一次', () => {
	it('超过内存硬上限（64MB）：读之前就拒（不把 GB 级文件整读进内存）', async () => {
		// 稀疏文件：真实占盘 0，但 stat.size 是 65MB → 这道闸门必须在 fs.readFile 之前命中
		const doc = path.join(cwd, 'huge.md');
		writeFileSync(doc, '');
		truncateSync(doc, READ_HARD_CAP_BYTES + 1024);
		const h = harness({ turns: [], confirmAnswer: '继续' });

		await runReview(h.pi, h.ctx, runOptions(doc, { maxChunks: 30 }));

		expect(h.sent).toHaveLength(0);
		expect(h.notices.some((n) => n.message.includes('单次读入上限'))).toBe(true);
		// 内存上限是硬拒，不该弹确认
		expect(h.selects).toHaveLength(0);
	});

	it('1.5MB 无标题文稿：弹一次确认；取消则一次 prompt 都不发', async () => {
		const line = 'x'.repeat(100);
		const doc = writeDoc('big.md', Array.from({ length: 15_000 }, () => line).join('\n'));
		const h = harness({ turns: [], confirmAnswer: '取消' });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.sent).toHaveLength(0);
		expect(h.selects).toHaveLength(1);
		expect(h.selects[0].title).toContain('需约');
		expect(h.selects[0].title).toContain('默认上限 30 块');
		expect(h.notices.some((n) => n.message.includes('已取消'))).toBe(true);
	});

	it('只认「继续」选项的整串：前缀相同的其它文案不算确认（改文案不能静默变成放行/取消）', async () => {
		const line = 'x'.repeat(100);
		const doc = writeDoc('big.md', Array.from({ length: 15_000 }, () => line).join('\n'));
		// 真实 UI 只会回传选项原文；这里用一串不是选项的近似文案，验证判据是整串比较
		const h = harness({ turns: [], confirmAnswer: '继续' });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.sent).toHaveLength(0);
		expect(h.notices.some((n) => n.message.includes('已取消'))).toBe(true);
	});

	it('确认继续 → 上限临时提到「够用」，按提高后的块数真的跑完', async () => {
		// 3 行 × 40KB = 120KB → 按行装箱 3 块（> maxChunks 1 触发确认），每块都在 48KB 内
		const doc = writeDoc(
			'three.md',
			Array.from({ length: 3 }, () => 'x'.repeat(40 * 1024)).join('\n'),
		);
		const h = harness({
			turns: [
				{ text: '发现 0' },
				{ text: '发现 0' },
				{ text: '发现 0' },
				{ text: '合成完成' },
			],
			confirmAnswer: '继续（上限提到 3 块）',
		});

		await runReview(h.pi, h.ctx, runOptions(doc, { maxChunks: 1, parts: 3 }));

		expect(h.selects).toHaveLength(1);
		expect(h.notices.some((n) => n.message.includes('上限提到 3 块'))).toBe(true);
		// 按提高后的上限切出 3 块：块 prompt 的 total 就是 3
		expect(h.sent[0]).toContain('1/3');
	});

	it('二进制文稿：一次 prompt 都不发，提示先转换', async () => {
		// 刻意不用真 PDF 做 fixture：PDF 会走 extract.ts（依赖宿主是否装了 pdftotext），
		// 那部分由 doc-review-extract.test.ts 用注入的提取器覆盖；这里只测「二进制」这条闸门。
		const doc = writeDoc('blob.md', `text${'\u0000\u0001'.repeat(500)}`);
		const h = harness({ turns: [] });

		await runReview(h.pi, h.ctx, runOptions(doc));

		expect(h.sent).toHaveLength(0);
		expect(h.notices.some((n) => n.message.includes('markitdown'))).toBe(true);
	});
});

describe('参照源闸门：模型读不了的原文不得当成「已核对」', () => {
	it('--source 指向二进制文件：一次 prompt 都不发（不能带「有源」放行 P0）', async () => {
		// 回归（审查 P2）：prompt 让模型「到原文 grep / read 核对」，二进制既 grep 不了也拿不到行号，
		// 而 allowP0 / sourceChecked 只按「有没有 sourcePath」放行——会把「没核对到」写成「已核对」。
		const doc = writeDoc('doc.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const source = writeDoc('raw.png', `\u0000\u0001${'bin'.repeat(500)}`);
		const h = harness({ turns: [] });

		await runReview(h.pi, h.ctx, runOptions(doc, { sourcePath: source }));

		expect(h.sent).toHaveLength(0);
		expect(h.notices.some((n) => n.message.includes('参照源不是文本文件'))).toBe(true);
	});

	it('--source 指向不存在的路径：明确拒绝，不静默降级成「无参照源」继续评审', async () => {
		const doc = writeDoc('doc.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [] });

		await runReview(
			h.pi,
			h.ctx,
			runOptions(doc, { sourcePath: path.join(cwd, 'missing-raw.md') }),
		);

		expect(h.sent).toHaveLength(0);
		expect(h.notices.some((n) => n.message.includes('参照源不可用'))).toBe(true);
	});
});

describe('块数上限在本趟运行内锁定（不重读配置）', () => {
	it('runReview 用 RunOptions.maxChunks，而不是重新 loadConfig 的值', async () => {
		// 2500 短行按行装箱需要 2 块 > maxChunks 1 → 必须弹确认，且确认文案里的「默认上限」是 1。
		// 若重新 loadConfig（默认 30）就不会弹框——这一条同时证明值来源与「不重读配置」。
		const doc = writeDoc(
			'many-lines.md',
			Array.from({ length: 2500 }, (_, i) => `${i}`).join('\n'),
		);
		const h = harness({ turns: [], confirmAnswer: '取消' });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 2, maxChunks: 1 }));

		expect(h.sent).toHaveLength(0);
		expect(h.selects).toHaveLength(1);
		expect(h.selects[0].title).toContain('默认上限 1 块');
	});
});

describe('报告溯源：评审对象是 PDF 提取稿时必须记住原始文件', () => {
	it('path 已是提取后的 txt、originPath 指向原 PDF → notes 里出现来源', async () => {
		// 交互流里 `path` 已被换成 `tmp/.doc-review/<session>/extracted/*.txt`，
		// `resolveDocFile` 认不出它来自 PDF；来源只能从 `originPath` 传进来。
		const doc = writeDoc('doc.txt', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [{ text: '没有发现' }, { text: '没有发现' }] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1, originPath: '/docs/paper.pdf' }));

		const report = h.appended.find((e) => e.customType === REPORT_ENTRY_TYPE);
		const notes = (report?.data as { notes?: string[] } | undefined)?.notes ?? [];
		expect(notes[0]).toContain('PDF 提取文本');
		expect(notes[0]).toContain('/docs/paper.pdf');
	});
});

describe('PDF 提取稿不接受循环修复（修订只会落在临时稿上）', () => {
	it('path 已是提取稿、originPath 指向原 PDF → 关掉 loop，不发修订轮', async () => {
		// 向导路径上 `path` 被换成 extracted/*.txt，`resolveDocFile` 认不出它来自 PDF（isPdf 为假、
		// extractedFrom 为 undefined）。兜底判据若只看 extractedFrom 就会漏掉这一路：
		// 修订轮照旧改写临时稿，而报告/通知说「已修订」，原 PDF 一个字没变。
		const doc = writeDoc('paper.txt', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({
			turns: [{ text: '[P1] L3 · 缺证据 · 补基线' }, { text: '结论：阻塞' }],
		});

		await runReview(
			h.pi,
			h.ctx,
			runOptions(doc, {
				parts: 1,
				loop: true,
				originId: 'a0',
				originPath: '/docs/paper.pdf',
			}),
		);

		expect(
			h.notices.some(
				(n) =>
					n.level === 'warning' &&
					n.message.includes('PDF 提取稿不支持') &&
					n.message.includes('/docs/paper.pdf'),
			),
		).toBe(true);
		// 只审不改：块 + 合成两轮，没有第三轮（修订）
		expect(h.sent).toHaveLength(2);
		expect(h.notices.some((n) => n.message.includes('开始修订'))).toBe(false);
	});
});

describe('判据（rubric）必须随块下发', () => {
	it('块提示里带 rubric 全文，并明确禁止去工作区找判据', async () => {
		const doc = writeDoc('r.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [{ text: '没有发现' }, { text: '结论：无阻塞' }] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1 }));

		// 判据是插件资产（ADR-0081）：doc-review 不注入 system prompt，
		// rubric 只能随块下发；否则模型手里没有判级标准（实测会去仓库里 ls/grep 找 rubric 文件）
		expect(h.sent[0]).toContain('判据-标记-XYZ');
		expect(h.sent[0]).toContain('不要去工作区查找 rubric / prompts 文件');
	});
});

describe('合成轮不可用时不出报告', () => {
	it('合成被截断（stopReason=length）：报错且不写报告', async () => {
		const doc = writeDoc('t.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({
			turns: [{ text: '没有发现' }, { text: '', stopReason: 'length' }],
		});

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1 }));

		expect(h.appended.some((e) => e.customType === 'doc-review-report')).toBe(false);
		expect(h.notices.some((n) => n.message.includes('不产出报告'))).toBe(true);
	});

	it('合成返回空内容：同样不出报告', async () => {
		const doc = writeDoc('t2.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [{ text: '没有发现' }, { text: '   ' }] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1 }));

		expect(h.appended.some((e) => e.customType === 'doc-review-report')).toBe(false);
		expect(h.notices.some((n) => n.message.includes('空内容'))).toBe(true);
	});
});

describe('运行期「评审分支」提示', () => {
	it('跑的时候挂单行 widget，结束后摘掉（不留着占 transcript 行数）', async () => {
		const doc = writeDoc('w.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [{ text: '没有发现' }, { text: '结论：无阻塞' }] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1 }));

		const branch = h.widgets.filter((w) => w.key === 'doc-review-branch');
		expect(branch.some((w) => w.shown)).toBe(true);
		// 最后一定是 undefined：否则 widget 会一直占行，把报告卡片顶出视口
		expect(branch.at(-1)).toEqual({ key: 'doc-review-branch', shown: false });
	});
});

describe('导航回分支基点不往输入框里塞内容', () => {
	it('navigateTree 指向首条用户消息时，输入框保持为空（不让 <skill> 展开文本回流）', async () => {
		// 真实症状：首条用户消息是 `/skill:grill-with-docs 需求…`，pi 存储的是**展开后**文本。
		// doc-review 的分支基点就是这条消息，每块/每轮 navigate 回去都会把它粘回输入框。
		const doc = writeDoc('nav.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		// leaf 与 baseId 不同 → ensureBase 会真的 navigateTree 到首条用户消息（u1）
		const h = harness({
			turns: [{ text: '没有发现' }, { text: '没有发现' }],
			leafId: 'a9',
		});

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1, baseId: 'u1' }));

		expect(h.editor()).toBe('');
	});
});

describe('评审完成后的分支状态只在有返回点时才留下', () => {
	const turns = [{ text: '没有发现' }, { text: '没有发现' }];

	it('fresh 模式（有 originId）：留下「评审分支」状态并持久化', async () => {
		const doc = writeDoc('doc.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [...turns] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1, originId: 'a0' }));

		expect(h.statuses.some((text) => text.includes('评审分支'))).toBe(true);
		expect(h.appended.some((e) => (e.data as { active?: boolean }).active === true)).toBe(true);
		expect(h.notices.some((n) => n.message.includes('/review-end'))).toBe(true);
	});

	it('当前会话模式（无 originId）：不留「评审分支」状态，也不提示 /review-end', async () => {
		// 该模式没有返回点：设 active 会让状态栏/完成提示指向不存在的 /review-end
		const doc = writeDoc('doc.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({ turns: [...turns] });

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1 }));

		expect(h.statuses.some((text) => text.includes('评审分支'))).toBe(false);
		expect(h.appended.some((e) => (e.data as { active?: boolean }).active === true)).toBe(
			false,
		);
		expect(h.notices.some((n) => n.message.includes('/review-end'))).toBe(false);
	});
});

describe('循环修订轮被 Esc 中断：不能无条件声称「未改动文稿」', () => {
	const blockingChunk = '[P1] L2 · 论证不成立';

	function loopHarness(mutateOnFix: string | null) {
		const doc = writeDoc('loop.md', Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n'));
		const h = harness({
			turns: [
				{ text: blockingChunk },
				{ text: '存在阻塞项' },
				{
					text: '',
					stopReason: 'aborted',
					onSend:
						mutateOnFix === null
							? undefined
							: () => writeFileSync(doc, `${mutateOnFix}\n`, 'utf-8'),
				},
			],
		});
		return { h, doc };
	}

	it('文件已被改动（模型在被中断前已落盘）：提示可能不完整，而不是「未改动」', async () => {
		const { h, doc } = loopHarness('半成品改写');

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1, loop: true, originId: 'a0' }));

		expect(h.sent).toHaveLength(3);
		expect(h.notices.some((n) => n.message.includes('文稿已被改动'))).toBe(true);
		expect(h.notices.some((n) => n.message.includes('本轮未改动文稿'))).toBe(false);
	});

	it('文件确实未变：仍然可以报「本轮未改动文稿」', async () => {
		const { h, doc } = loopHarness(null);

		await runReview(h.pi, h.ctx, runOptions(doc, { parts: 1, loop: true, originId: 'a0' }));

		expect(h.sent).toHaveLength(3);
		expect(h.notices.some((n) => n.message.includes('本轮未改动文稿'))).toBe(true);
	});
});

describe('agent 策略降级的分块计划也要验算', () => {
	const line = 'x'.repeat(100);
	// 6000 行 ≈ 600KB 无标题：minChunks ≈ 13
	const text = Array.from({ length: 6000 }, () => line).join('\n');
	// 两次都不给 CHUNK 行 → 走「降级为按标题分」分支（这正是当初漏掉验算的地方）
	const badProposal = [{ text: '我先看一下结构。' }, { text: '结构如下：没有标题。' }];

	it('降级计划越过 maxChunks 时拒绝执行，而不是硬塞 297 块', async () => {
		const doc = writeDoc('big.md', text);
		const h = harness({ turns: badProposal });

		const plan = await buildPlan(
			h.pi,
			h.ctx,
			{
				type: article,
				path: doc,
				text,
				strategy: 'agent',
				forceStrategy: true,
				splitThresholdChars: 8000,
			},
			12,
		);

		expect(plan).toBeNull();
		expect(h.notices.some((n) => n.message.includes('中止'))).toBe(true);
	});

	it('降级计划可行时仍然给出计划（不是一律拒绝）', async () => {
		const doc = writeDoc('big.md', text);
		const h = harness({ turns: badProposal });

		const plan = await buildPlan(
			h.pi,
			h.ctx,
			{
				type: article,
				path: doc,
				text,
				strategy: 'agent',
				forceStrategy: true,
				splitThresholdChars: 8000,
			},
			20,
		);

		expect(plan).not.toBeNull();
		expect(plan?.degradedFrom).toBe('agent');
		expect(plan?.chunks.length).toBeLessThanOrEqual(20);
	});
});

describe('低于阈值但仍整篇读不完：按行硬切且必须写进计划 notes', () => {
	it('3000 行空行（<8000 字符但超 2000 行硬上限）→ 切块并留下可追溯的说明', async () => {
		// 低于阈值 → 单块；但 3000 行 > HARD_MAX_LINES(2000)，`read` 会静默截断
		const text = '\n'.repeat(2999);
		const doc = writeDoc('thin.md', text);
		const h = harness({ turns: [] });

		const plan = await buildPlan(
			h.pi,
			h.ctx,
			{
				type: article,
				path: doc,
				text,
				strategy: 'equal',
				forceStrategy: false,
				splitThresholdChars: 8000,
			},
			30,
		);

		expect(plan).not.toBeNull();
		expect(plan?.chunks.length).toBeGreaterThan(1);
		// 报告是持久产物：notify 会滚掉，降级原因必须在 notes 里
		expect(plan?.notes?.[0]).toContain('低于分块阈值');
		expect(plan?.notes?.[0]).toContain('已按行切为');
	});
});

describe('isOnOriginPath：判「是否仍停在评审分支上」', () => {
	/** 最小 sessionManager：`getBranch(originId)` = originId 的根路径 */
	function branchCtx(ancestors: string[]) {
		return {
			sessionManager: {
				getBranch: (fromId?: string) => [...ancestors, fromId ?? ''].map((id) => ({ id })),
			},
		} as unknown as Pick<ExtensionCommandContext, 'sessionManager'>;
	}

	it('leaf === originId → 在原处', () => {
		expect(isOnOriginPath(branchCtx(['u1']), 'a1', 'a1')).toBe(true);
	});

	it('leaf 是 originId 的父节点（navigateTree 目标是用户消息时的落点）→ 仍在原处', () => {
		// 循环模式正常收尾就是这一态：旧判据（leaf !== originId）会把它误报成「评审已中止」
		expect(isOnOriginPath(branchCtx(['p']), 'u1', 'p')).toBe(true);
	});

	it('leaf 落在评审新分支上（与 originId 分叉）→ 不在原处', () => {
		expect(isOnOriginPath(branchCtx(['u1']), 'a1', 'review-a1')).toBe(false);
	});
});
