import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import reviewExtension from '../../../extensions/verification/review/index.js';

/**
 * 键位契约（docs/ui/template-ui/tui-interaction-patterns.md §3.5.1）：**插件只在自己的面板打开时拥有 Esc**。
 *
 * 面板关闭后（长时间评审在跑、主输入框里），Esc 必须完全归 pi 原生（中断当前轮）。
 * pi **有** `registerShortcut`（1.5.0），但本插件**刻意不注册**任何全局键位，所以这条约束靠两点守住：
 *  ① 命令层不出现任何按键判断 / 不监听 process.stdin；
 *  ② 扩展注册面只有 command / event / entry-renderer（不含 shortcut）。
 * 两条都在这里钉死——将来谁想"顺手加个全局快捷键"，这个测试会先红。
 */

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const docReviewDir = path.join(repoRoot, 'extensions/verification/review/doc');
const helpersDir = path.join(repoRoot, 'extensions/meta/pi-tui-helpers');

function read(...segments: string[]): string {
	return readFileSync(path.join(...segments), 'utf-8');
}

describe('命令层不碰按键', () => {
	const commandLayer = [
		'pipeline.ts',
		'wizard.ts',
		'report.ts',
		'settings-panel.ts',
		'format.ts',
	];

	it.each(commandLayer)('%s 里没有任何按键判断', (file) => {
		const source = read(docReviewDir, file);
		expect(source).not.toMatch(/matchesKey\s*\(/);
		expect(source).not.toMatch(/'escape'|"escape"|\\x1b/);
		expect(source).not.toMatch(/process\.stdin/);
	});

	it('本插件不注册任何全局键位（pi 有这个 API，但长流程不占用 Esc）', async () => {
		const calls: string[] = [];
		const record =
			(name: string) =>
			(..._args: unknown[]): undefined => {
				calls.push(name);
				return undefined;
			};
		const pi = {
			registerCommand: record('registerCommand'),
			registerEntryRenderer: record('registerEntryRenderer'),
			registerShortcut: record('registerShortcut'),
			on: record('on'),
			appendEntry: record('appendEntry'),
			sendUserMessage: record('sendUserMessage'),
		} as unknown as ExtensionAPI;

		reviewExtension(pi);

		expect(
			calls.every((name) =>
				['registerCommand', 'registerEntryRenderer', 'on'].includes(name),
			),
		).toBe(true);
		expect(calls).toContain('registerCommand');
		expect(calls.some((name) => /shortcut|keybinding|keyboard/i.test(name))).toBe(false);
	});
});

describe('Esc 只在面板内生效', () => {
	it('共享路径面板只在组件自己的 handleInput 里处理 esc', () => {
		const source = read(helpersDir, 'path-input.ts');
		const occurrences = source.match(/matchesKey\(data, 'escape'\)/g) ?? [];
		expect(occurrences).toHaveLength(1);

		// 出现位置必须落在 PathInputPanel.handleInput 内（有焦点才收得到按键）
		const handleInputAt = source.indexOf('handleInput(data: string): void {');
		const escapeAt = source.indexOf("matchesKey(data, 'escape')");
		expect(handleInputAt).toBeGreaterThan(0);
		expect(escapeAt).toBeGreaterThan(handleInputAt);
	});

	it('选择器面板的 esc 交给 pi 自己的 SelectList（不自建按键语义）', () => {
		const source = read(docReviewDir, 'pipeline.ts');
		expect(source).toMatch(/list\.onCancel\s*=/);
	});
});
