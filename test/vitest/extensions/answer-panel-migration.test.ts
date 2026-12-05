/**
 * answer 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① footer 动作标记：`Enter 下一个` 用强调色、排在其余键位之前
 * ② 编辑器常驻 → 帮助走 `F1`，`?` 不被抢占
 * ③ 命令声明表与文本帮助同源
 */
import { describe, it, expect, vi } from 'vitest';
import { QnAComponent, withAnswerHelp } from '../../../extensions/tui/answer/index.js';
import { answerCommands, renderAnswerHelpText } from '../../../extensions/tui/answer/commands.js';
import { MockTerminal, TuiMainScreen, stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

function themed() {
	return {
		fg: (color: string, text: string) =>
			color === 'accent' || color === 'cyan' ? `${ACCENT}${text}${RESET}` : text,
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
	};
}

const questions = [{ question: '用哪个数据库？' }];

function mount() {
	const tui = new TuiMainScreen(new MockTerminal(80, 24));
	const theme: any = themed();
	const qna = new QnAComponent(questions, tui as any, theme, () => {});
	let editor = '';
	const ui: any = {
		getEditorText: () => editor,
		setEditorText: (t: string) => {
			editor = t;
		},
		confirm: async () => true,
	};
	const wrapped: any = withAnswerHelp(qna, {
		tui: tui as any,
		theme,
		ui,
		done: () => {},
	});
	return { wrapped, editorText: () => editor };
}

describe('answer 面板', () => {
	it('footer 的 `Enter 下一个` 是强调色且排在导航键之前', () => {
		const { wrapped } = mount();
		const lines: string[] = wrapped.render(80);
		const footer = lines.find((l) => stripAnsi(l).includes('Enter 下一个'))!;
		expect(footer).toContain(`${ACCENT}Enter 下一个`);
		expect(footer.indexOf('Enter 下一个')).toBeLessThan(footer.indexOf('Tab 切换'));
	});

	it('`F1` 打开帮助并列出 `/answer`；`?` 留在编辑器里', () => {
		const { wrapped } = mount();
		wrapped.handleInput('?');
		expect(stripAnsi(wrapped.render(80).join('\n'))).not.toContain('answer · 帮助');

		wrapped.handleInput('\x1b[11~'); // F1
		const help = stripAnsi(wrapped.render(80).join('\n'));
		for (const command of answerCommands) expect(help).toContain(command.usage);
	});
});

// 回填会关面板 → 已填答案会丢：必须先用 confirm 拦一次（beforeFill）
function mountForFill(confirm: (message: string, detail?: string) => Promise<boolean>) {
	const tui = new TuiMainScreen(new MockTerminal(80, 24));
	const theme: any = themed();
	const doneCalls: Array<string | null> = [];
	const qna = new QnAComponent(questions, tui as any, theme, () => {});
	const ui: any = {
		getEditorText: () => '',
		setEditorText: () => {},
		confirm,
	};
	const wrapped: any = withAnswerHelp(qna, {
		tui: tui as any,
		theme,
		ui,
		done: (value: string | null) => doneCalls.push(value),
	});
	return { wrapped, doneCalls, qna };
}

function typeText(wrapped: any, text: string) {
	for (const ch of text) wrapped.handleInput(ch);
}

describe('帮助回填前的确认（已填答案不得静默丢弃）', () => {
	it('取消确认 → 面板不关、答案不丢、帮助仍开着', async () => {
		const confirm = vi.fn().mockResolvedValue(false);
		const { wrapped, doneCalls, qna } = mountForFill(confirm);
		typeText(wrapped, 'postgres');
		expect(qna.hasUnsavedProgress()).toBe(true);

		wrapped.handleInput('\x1b[11~'); // F1 → 帮助
		wrapped.handleInput('\r');
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
		expect(confirm.mock.calls[0]?.[0]).toBe('放弃已填的答案？');
		expect(doneCalls).toHaveLength(0);
		expect(qna.hasUnsavedProgress()).toBe(true);
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('/answer');
	});

	it('确认后才回填并关面板（done(null)）', async () => {
		const confirm = vi.fn().mockResolvedValue(true);
		const { wrapped, doneCalls } = mountForFill(confirm);
		typeText(wrapped, 'postgres');

		wrapped.handleInput('\x1b[11~');
		wrapped.handleInput('\r');
		await vi.waitFor(() => expect(doneCalls).toEqual([null]));
		expect(confirm).toHaveBeenCalledOnce();
	});

	it('没填任何内容时直接回填，不弹确认', async () => {
		const confirm = vi.fn().mockResolvedValue(true);
		const { wrapped, doneCalls, qna } = mountForFill(confirm);
		expect(qna.hasUnsavedProgress()).toBe(false);

		wrapped.handleInput('\x1b[11~');
		wrapped.handleInput('\r');
		await vi.waitFor(() => expect(doneCalls).toEqual([null]));
		expect(confirm).not.toHaveBeenCalled();
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderAnswerHelpText();
		for (const command of answerCommands) expect(text).toContain(command.usage);
	});
});
