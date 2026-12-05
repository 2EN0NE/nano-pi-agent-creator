/**
 * pi-lab 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① 帮助栏：`Enter 进入实验` 用强调色、其余键位收在同色 dim 段
 * ② `?` 打开帮助并列出 `/lab`；`Esc` 逐级返回
 * ③ 帮助提示注入到帮助栏（底框之前），不会落到补白或边框上
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { showPanel } from '../../../extensions/meta/pi-lab/ui/panel.js';
import { ExperimentManager } from '../../../extensions/meta/pi-lab/core/experiment-manager.js';
import { labCommands, renderLabHelpText } from '../../../extensions/meta/pi-lab/commands.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const ORIGINAL_HOME = process.env.HOME;
let tmpHome: string;

function mockTheme(): any {
	return {
		fg: (color: string, text: string) =>
			color === 'accent' ? `${ACCENT}${text}${RESET}` : text,
		bg: (_c: string, text: string) => text,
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

function mount(manager: ExperimentManager) {
	let component: any = null;
	let editor = '';
	const ctx: any = {
		mode: 'tui',
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					mockTheme(),
					{ matches: () => false, getDefinition: () => undefined },
					() => {},
				);
				return Promise.resolve(undefined);
			},
			notify: () => {},
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	void showPanel(ctx, manager);
	return { component, editorText: () => editor };
}

describe('pi-lab 面板', () => {
	let manager: ExperimentManager;

	beforeEach(() => {
		tmpHome = resolve(tmpdir(), `pi-lab-migration-${randomUUID()}`);
		mkdirSync(resolve(tmpHome, '.pi', 'agent', 'extensions-data', 'pi-lab'), {
			recursive: true,
		});
		process.env.HOME = tmpHome;
		manager = new ExperimentManager();
		manager.registerExperiment({
			owner: 'test',
			name: 'mig',
			description: '',
			arms: [],
		} as any);
	});

	afterEach(() => {
		process.env.HOME = ORIGINAL_HOME;
		rmSync(tmpHome, { recursive: true, force: true });
	});

	it('帮助栏 `Enter 进入实验` 是强调色，且在导航键之前', () => {
		const { component } = mount(manager);
		const lines: string[] = component.render(80);
		const footer = lines.find((l: string) => stripAnsi(l).includes('进入实验'))!;
		expect(footer).toContain(`${ACCENT}  Enter 进入实验`);
		expect(footer.indexOf('Enter 进入实验')).toBeLessThan(footer.indexOf('Tab 切标签'));
	});

	it('`?` 打开帮助并列出 `/lab`', () => {
		const { component } = mount(manager);
		component.render(80);
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of labCommands) expect(help).toContain(command.usage);
	});

	it('帮助提示注入帮助栏，不落在补白/底框上', () => {
		const { component } = mount(manager);
		const lines: string[] = component.render(80);
		const hintLine = lines.find((l: string) => stripAnsi(l).includes('? 帮助'));
		expect(hintLine).toBeDefined();
		expect(stripAnsi(hintLine!)).toContain('进入实验');
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderLabHelpText();
		for (const command of labCommands) expect(text).toContain(command.usage);
	});
});
