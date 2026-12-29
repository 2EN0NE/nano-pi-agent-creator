import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import {
	askModeStep,
	askSourceStep,
	askTargetStep,
	askTypeStep,
	createDocReader,
} from '../../../extensions/verification/review/doc/pipeline.js';
import type { PathHistory } from '../../../extensions/meta/pi-tui-helpers/path-input.js';
import { READ_HARD_CAP_BYTES } from '../../../extensions/verification/review/doc/types.js';
import type { DocType } from '../../../extensions/verification/review/doc/types.js';
import type { ExtractDeps } from '../../../extensions/verification/review/doc/extract.js';
import type { WizardState } from '../../../extensions/verification/review/doc/wizard.js';

/**
 * 六屏向导里「每屏怎么落地」的实现（`ask*Step`）——`wizard.ts` 的纯逻辑已有单测，
 * 这里补的是**实现层**：选中后写回状态、非法输入留在本屏重选、Esc 返回上一屏。
 *
 * 驱动方式：stub 掉 `ctx.ui.custom`，把面板组件拿在手里按脚本打真实按键
 * （`\r` 回车、`\x1b` esc、`\x1b[B` ↓），面板是真实组件（SelectList / PathInputPanel），
 * 不 mock 渲染层，所以按键语义与生产一致。
 */

const WIDTH = 80;
const ENTER = '\r';
const ESC = '\x1b';
const DOWN = '\x1b[B';

/** 会话内路径记忆的内存实现（与 doc-review 的 entry 实现同接口） */
function memoryHistory(): PathHistory & { snapshot: () => Record<string, string> } {
	const store: Record<string, string> = {};
	return {
		last: (key) => store[key],
		remember: (key, value) => {
			store[key] = value;
		},
		snapshot: () => ({ ...store }),
	};
}

const digest: DocType = {
	id: 'digest',
	label: '全文提炼',
	description: '',
	reference: 'optional',
	prompts: new Map(),
};

function mockTheme(): any {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
		getFgAnsi: () => '',
		getBgAnsi: () => '',
		getColorMode: () => 'truecolor' as const,
	};
}

interface Panel {
	render(width: number): string[];
	handleInput(data: string): void;
	ready?: () => Promise<void>;
	setValue?: (value: string) => void;
	getValue?: () => string;
}

/** 一次面板挂载的按键脚本：字符串 = 按键，函数 = 直接操作面板（如 setValue 填路径） */
type Script = Array<string | ((panel: Panel) => void)>;

interface Harness {
	ctx: ExtensionCommandContext;
	/** 每次面板挂载的首帧文本（已剥离 ANSI） */
	renders: string[];
	notices: Array<{ message: string; level?: string }>;
}

function harness(cwd: string, scripts: Script[], options: { editorText?: string } = {}): Harness {
	const renders: string[] = [];
	const notices: Array<{ message: string; level?: string }> = [];

	const ctx = {
		mode: 'tui',
		cwd,
		ui: {
			custom: (cb: any) =>
				new Promise((resolve) => {
					const script = scripts.shift();
					// 脚本用尽 = 实现多开了一屏（或多了一次循环），直接让调用方 await 到异常
					if (!script) throw new Error('未预期的面板调用（按键脚本已用尽）');
					const tui = { requestRender: () => {} };
					const panel: Panel = cb(
						tui,
						mockTheme(),
						{ matches: () => false, getDefinition: () => undefined },
						(value: unknown) => resolve(value),
					);
					renders.push(stripAnsi(panel.render(WIDTH).join('\n')));
					void (async () => {
						for (const action of script) {
							await panel.ready?.();
							panel.render(WIDTH);
							if (typeof action === 'function') action(panel);
							else panel.handleInput(action);
						}
						await panel.ready?.();
					})();
				}),
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
			input: async () => undefined,
			editor: async () => options.editorText ?? '',
			getEditorText: () => '',
		},
		sessionManager: { getSessionId: () => 'sess-1' },
	} as unknown as ExtensionCommandContext;

	return { ctx, renders, notices };
}

let tmpCwd = '';
let docPath = '';

beforeEach(() => {
	tmpCwd = mkdtempSync(path.join(tmpdir(), 'doc-review-steps-'));
	docPath = path.join(tmpCwd, 'doc.md');
	writeFileSync(docPath, '# 文稿\n\n正文。\n', 'utf-8');
});

afterEach(() => {
	rmSync(tmpCwd, { recursive: true, force: true });
});

/** 用例里的 cwd 都是当轮临时目录 */
function run(scripts: Script[], options?: { editorText?: string }): Harness {
	return harness(tmpCwd, scripts, options);
}

describe('askTypeStep（类型屏）', () => {
	it('回车选中第一项：类型写回状态，返回 false = 前进', async () => {
		const { ctx } = run([[ENTER]]);
		const state: WizardState = {};
		expect(await askTypeStep(ctx, state, '')).toBe(false);
		expect(state.type?.id).toBe('technical-article');
	});

	it('已确定状态渲染为摘要行（上一屏选的东西看得见）', async () => {
		const { ctx, renders } = run([[ESC]]);
		await askTypeStep(ctx, { type: digest }, '类型：全文提炼 · 文稿：/a.md');
		expect(renders[0]).toContain('类型：全文提炼 · 文稿：/a.md');
	});

	it('esc 返回上一屏，且不清掉已选类型（回退后再进来仍高亮）', async () => {
		const { ctx, renders } = run([[ESC]]);
		const state: WizardState = { type: digest };
		expect(await askTypeStep(ctx, state, '')).toBe(true);
		expect(state.type).toBe(digest);
		const selected = renders[0].split('\n').find((line) => line.includes('→'));
		expect(selected).toContain('全文提炼');
	});

	it('「分块设置…」是屏内子面板：进出设置页都回到类型屏，不把用户挤出向导', async () => {
		const { ctx, renders } = run([
			[DOWN, DOWN, ENTER], // 两个类型之后是「分块设置…」
			[ESC], // 设置页 esc = 关掉子面板
			[ENTER], // 回到类型屏，正常选类型
		]);
		const state: WizardState = {};
		expect(await askTypeStep(ctx, state, '')).toBe(false);
		expect(state.type?.id).toBe('technical-article');
		expect(renders).toHaveLength(3);
		expect(renders[1]).toContain('doc-review · 分块设置');
	});
});

describe('askTargetStep（目标屏）', () => {
	it('第一级也要渲染已确定状态（进本屏前可能已选过类型）', async () => {
		const { ctx, renders } = run([[ESC]]);
		await askTargetStep(ctx, {}, '类型：全文提炼 · 文稿：/a.md', memoryHistory());
		expect(renders[0]).toContain('类型：全文提炼 · 文稿：/a.md');
	});

	it('路径屏确认后写回路径，并清掉上一份文稿的字符数', async () => {
		const { ctx, renders } = run([
			[ENTER], // 输入文件路径…
			[(panel) => panel.setValue?.(docPath), ENTER],
		]);
		const state: WizardState = { chars: 12345 };
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(state.path).toBe(docPath);
		expect(state.chars).toBeUndefined();
		expect(renders[1]).toContain('文稿路径');
	});

	it('同一会话第二次进目标屏：预填上次确认的路径（同目录换文件只需删掉文件名）', async () => {
		const history = memoryHistory();

		// 第一次：正常确认一个路径 → 写进会话记忆
		const first = run([[ENTER], [(panel) => panel.setValue?.(docPath), ENTER]]);
		await askTargetStep(first.ctx, {}, '', history);
		expect(history.snapshot()).toEqual({ doc: docPath });

		// 第二次（全新一屏、状态里没有 path）：直接预填上次的完整路径
		let prefilled: string | undefined;
		const second = run([
			[ENTER],
			[
				(panel) => {
					prefilled = panel.getValue?.();
				},
				ESC,
			],
		]);
		await askTargetStep(second.ctx, {}, '', history);
		expect(prefilled).toBe(docPath);
	});

	it('文稿与参照源各记一条，互不覆盖', async () => {
		const history = memoryHistory();
		const sourcePath = path.join(tmpCwd, 'raw.md');
		writeFileSync(sourcePath, '原文', 'utf-8');

		const doc = run([[ENTER], [(panel) => panel.setValue?.(docPath), ENTER]]);
		await askTargetStep(doc.ctx, {}, '', history);

		const source = run([
			[DOWN, ENTER], // 选「提供原文路径…」
			[(panel) => panel.setValue?.(sourcePath), ENTER],
		]);
		await askSourceStep(source.ctx, { type: digest }, '', history);

		expect(history.snapshot()).toEqual({ doc: docPath, source: sourcePath });
	});

	it('PDF 提取后回退到目标屏：预填用户选的原文件，而不是临时提取稿', async () => {
		let prefilled: string | undefined;
		const step = run([
			[ENTER],
			[
				(panel) => {
					prefilled = panel.getValue?.();
				},
				ESC,
			],
		]);
		// PDF 场景：path 已被换成提取稿，originPath 记着源文件
		await askTargetStep(
			step.ctx,
			{
				path: path.join(tmpCwd, 'tmp', '.doc-review', 'sess-1', 'extracted', 'x.txt'),
				originPath: docPath,
			},
			'',
			memoryHistory(),
		);
		expect(prefilled).toBe(docPath);
	});

	it('路径屏 esc = 返回上一屏（不写回路径）', async () => {
		const { ctx } = run([[ENTER], [ESC]]);
		const state: WizardState = {};
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(true);
		expect(state.path).toBeUndefined();
	});

	it('粘贴文稿：落盘会话目录，且目录自带 .gitignore（取消也不污染 git status）', async () => {
		// 粘贴稿早于 `runReview` 的 `writeSnapshot` 落盘，目录自忽略不能等快照才建
		const { ctx } = run([[DOWN, ENTER]], { editorText: '粘贴的正文\n' });
		const state: WizardState = {};
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(false);
		const dir = path.join(tmpCwd, 'tmp', '.doc-review', 'sess-1');
		expect(state.path).toBe(path.join(dir, 'input.md'));
		expect(readFileSync(path.join(dir, '.gitignore'), 'utf-8')).toBe('*\n');
	});

	it('目标屏本身 esc = 返回上一屏', async () => {
		const { ctx } = run([[ESC]]);
		expect(await askTargetStep(ctx, {}, '', memoryHistory())).toBe(true);
	});

	it('选到目录时告警并留在目标屏重选（不静默只审第一个文件）', async () => {
		const { ctx, renders, notices } = run([
			[ENTER],
			[(panel) => panel.setValue?.(tmpCwd), ENTER], // 目录：不是文件
			[ENTER], // 重新出现的目标屏
			[(panel) => panel.setValue?.(docPath), ENTER],
		]);
		const state: WizardState = {};
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(renders).toHaveLength(4);
		expect(notices).toHaveLength(1);
		expect(notices[0].level).toBe('error');
		expect(notices[0].message).toContain('不是可读文件');
		expect(state.path).toBe(docPath);
	});

	it('粘贴分支：内容落盘到 tmp/.doc-review/<session>/input.md 后按路径返回', async () => {
		const { ctx } = run([[DOWN, ENTER]], { editorText: '# 粘贴的文稿\n\n正文。' });
		const state: WizardState = {};
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(false);
		const expected = path.join(tmpCwd, 'tmp', '.doc-review', 'sess-1', 'input.md');
		expect(state.path).toBe(expected);
		expect(readFileSync(expected, 'utf-8')).toContain('粘贴的文稿');
	});

	it('粘贴内容为空 = 返回上一屏（不落一个空文稿）', async () => {
		const { ctx } = run([[DOWN, ENTER]], { editorText: '   ' });
		const state: WizardState = {};
		expect(await askTargetStep(ctx, state, '', memoryHistory())).toBe(true);
		expect(state.path).toBeUndefined();
	});

	it('回退后重新粘贴落新文件（同名复用会让 readText 按路径缓存拿到上一份正文）', async () => {
		const first = run([[DOWN, ENTER]], { editorText: '第一份' });
		const firstState: WizardState = {};
		expect(await askTargetStep(first.ctx, firstState, '', memoryHistory())).toBe(false);

		const second = run([[DOWN, ENTER]], { editorText: '第二份' });
		const secondState: WizardState = {};
		expect(await askTargetStep(second.ctx, secondState, '', memoryHistory())).toBe(false);

		expect(secondState.path).not.toBe(firstState.path);
		expect(secondState.path).toBe(
			path.join(tmpCwd, 'tmp', '.doc-review', 'sess-1', 'input-2.md'),
		);
		expect(readFileSync(secondState.path!, 'utf-8')).toContain('第二份');
	});
});

describe('askSourceStep（参照源屏）', () => {
	it('已确定状态渲染为摘要行', async () => {
		const { ctx, renders } = run([[ESC]]);
		await askSourceStep(ctx, { type: digest }, '类型：全文提炼', memoryHistory());
		expect(renders[0]).toContain('类型：全文提炼');
	});

	it('选「不提供原文」要显式清掉旧参照源（回退重进不能沿用已核对）', async () => {
		const { ctx } = run([[ENTER]]);
		const state: WizardState = { type: digest, sourcePath: '/old-raw.md' };
		expect(await askSourceStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(state.sourcePath).toBeUndefined();
	});

	it('选「提供原文路径…」→ 路径屏确认后写回解析出的绝对路径', async () => {
		const raw = path.join(tmpCwd, 'raw.md');
		writeFileSync(raw, '# 原文\n', 'utf-8');
		const { ctx } = run([
			[DOWN, ENTER],
			[(panel) => panel.setValue?.(raw), ENTER],
		]);
		const state: WizardState = { type: digest };
		expect(await askSourceStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(state.sourcePath).toBe(raw);
	});

	it('回退到本屏时以旧值预填路径屏', async () => {
		const { ctx, renders } = run([[DOWN, ENTER], [ESC]]);
		const state: WizardState = { type: digest, sourcePath: '/old-raw.md' };
		expect(await askSourceStep(ctx, state, '', memoryHistory())).toBe(true);
		expect(renders[1]).toContain('/old-raw.md');
		// esc 只是回退，已填的参照源保留（用于预填）
		expect(state.sourcePath).toBe('/old-raw.md');
	});

	it('参照源不是文件时告警并留在本屏重选', async () => {
		const raw = path.join(tmpCwd, 'raw.md');
		writeFileSync(raw, '# 原文\n', 'utf-8');
		const { ctx, renders, notices } = run([
			[DOWN, ENTER],
			[ENTER], // 路径屏直接回车 = 初始值（cwd 目录）
			[DOWN, ENTER], // 告警后重新出现的参照源屏，再选一次「提供原文路径…」
			[(panel) => panel.setValue?.(raw), ENTER],
		]);
		const state: WizardState = { type: digest };
		expect(await askSourceStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(renders).toHaveLength(4);
		expect(notices).toHaveLength(1);
		expect(notices[0].message).toContain('参照源不是可读文件');
		expect(state.sourcePath).toBe(raw);
	});

	it('参照源是二进制（模型 grep 不了）：告警并留在本屏，不写回 sourcePath', async () => {
		// 回归（审查 P2）：参照源原先只做 fs.stat，PDF / 图片也能「通过」；
		// 随后 allowP0 / sourceChecked 仍按「有源」放行 P0，报告变成「已核对忠实度」。
		const blob = path.join(tmpCwd, 'raw.png');
		writeFileSync(blob, `\u0000\u0001${'bin'.repeat(500)}`, 'utf-8');
		const raw = path.join(tmpCwd, 'raw.md');
		writeFileSync(raw, '# 原文\n', 'utf-8');
		const { ctx, notices } = run([
			[DOWN, ENTER],
			[(panel) => panel.setValue?.(blob), ENTER],
			[DOWN, ENTER], // 告警后重新出现的参照源屏，改选一个文本文件
			[(panel) => panel.setValue?.(raw), ENTER],
		]);
		const state: WizardState = { type: digest };

		expect(await askSourceStep(ctx, state, '', memoryHistory())).toBe(false);
		expect(notices[0].message).toContain('参照源不是文本文件');
		expect(state.sourcePath).toBe(raw);
	});

	it('参照源是 PDF：先提取成文本再写回（模型才能 grep 到行号）', async () => {
		// 回归（审查 P2）：参照源原先只做 fs.stat，PDF 路径原样写回——prompt 却要求模型
		// 「到原文 grep / read 核对」，而 allowP0 / sourceChecked 按「有源」放行 P0。
		const pdf = path.join(tmpCwd, 'paper.pdf');
		writeFileSync(pdf, '%PDF-1.4\nxxxx', 'utf-8');
		const { ctx, notices } = run([
			[DOWN, ENTER],
			[(panel) => panel.setValue?.(pdf), ENTER],
		]);
		const deps: ExtractDeps = {
			hasCommand: async () => true,
			// 注入的 pdftotext：把正文写进 args[2]（输出路径），并带上 pdftotext 的分页符 `\f`
			run: async (_command, args) => {
				writeFileSync(args[args.length - 1], '第 1 页正文\n\f', 'utf-8');
				return { stdout: '', stderr: '' };
			},
		};
		const state: WizardState = { type: digest };

		expect(await askSourceStep(ctx, state, '', memoryHistory(), deps)).toBe(false);
		expect(state.sourcePath).not.toBe(pdf);
		expect(state.sourcePath).toMatch(/extracted\/paper-[0-9a-f]{8}\.txt$/);
		expect(notices.some((n) => n.message.includes('参照源已从 PDF 提取文本'))).toBe(true);
	});

	it('参照源屏本身 esc = 返回上一屏', async () => {
		const { ctx } = run([[ESC]]);
		expect(await askSourceStep(ctx, { type: digest }, '', memoryHistory())).toBe(true);
	});
});

describe('askModeStep（模式屏）', () => {
	it('文本文稿：三个选项都在，选中「循环修复」写回 loop', async () => {
		const { ctx, renders } = run([[DOWN, DOWN, ENTER]]);
		const state: WizardState = { path: docPath };
		expect(await askModeStep(ctx, state, '')).toBe(false);
		expect(state.loop).toBe(true);
		expect(renders[0]).toContain('循环修复');
	});

	it('PDF 提取稿：不提供「循环修复」，且标题说明原因', async () => {
		// 回归：修订轮只会改会话内的临时提取稿（自忽略、随会话销毁、下次提取会覆盖），
		// 原 PDF 一个字都不会变——报告里的「修订」会让人误以为原稿已改好。
		const { ctx, renders } = run([[DOWN, ENTER]]);
		const state: WizardState = {
			path: '/x/extracted/paper-1a2b3c4d.txt',
			originPath: '/x/paper.pdf',
		};

		expect(await askModeStep(ctx, state, '')).toBe(false);
		expect(renders[0]).not.toContain('循环修复（真改稿）');
		expect(renders[0]).toContain('PDF 提取稿不能循环修复');
		// 第二项现在是「当前会话」
		expect(state.fresh).toBe(false);
		expect(state.loop).toBe(false);
	});

	it('esc 返回上一屏', async () => {
		const { ctx } = run([[ESC]]);
		expect(await askModeStep(ctx, { path: docPath }, '')).toBe(true);
	});
});

describe('createDocReader（文稿读取 + 尺寸闸门）', () => {
	const state = (p: string): WizardState => ({ path: p });

	it('同一路径被外部改写后必须重读（旧正文会让策略屏/段数判定与 runReview 不一致）', async () => {
		const read = createDocReader(tmpCwd);
		expect(await read(state(docPath))).toEqual({ text: '# 文稿\n\n正文。\n' });
		writeFileSync(docPath, '# 文稿\n\n改写后的正文，长度不同。\n', 'utf-8');
		expect(await read(state(docPath))).toEqual({
			text: '# 文稿\n\n改写后的正文，长度不同。\n',
		});
	});

	it('超过默认包络但没超内存上限：照常读出来（确认交给 runReview，不在读取层拦）', async () => {
		const big = path.join(tmpCwd, 'big.md');
		writeFileSync(big, 'x'.repeat(60 * 1024), 'utf-8');
		const read = createDocReader(tmpCwd);
		const result = await read(state(big));
		expect('text' in result && result.text.length).toBe(60 * 1024);
	});

	it('超过内存硬上限（64MB）：读之前就拒绝（不整读进内存）', async () => {
		const huge = path.join(tmpCwd, 'huge.md');
		writeFileSync(huge, '');
		truncateSync(huge, READ_HARD_CAP_BYTES + 1024);
		const read = createDocReader(tmpCwd);
		const result = await read(state(huge));
		expect('error' in result && result.error).toContain('单次读入上限');
	});

	it('目录不是可读文稿', async () => {
		const read = createDocReader(tmpCwd);
		const result = await read(state(tmpCwd));
		expect('error' in result && result.error).toContain('不是可读文件');
	});
});
