/**
 * quit renderCard — headless tests
 *
 * 验证（T06）：纯横线边框（无 ┌┐│）、含中文宽字符不超宽、theme 缺失时无硬编码 ANSI。
 */
import { describe, it, expect } from 'vitest';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import { renderCard, type SessionCardData } from '../../../extensions/tui/quit/index.js';

const mockTheme: any = {
	fg: (_c: any, text: string) => text,
	bg: (_c: any, text: string) => text,
	bold: (text: string) => text,
};

function makeData(): SessionCardData {
	return {
		sessionId: 'test-session-123',
		sessionFile: '/tmp/test.json',
		toolCalls: { total: 5, success: 4, failed: 1 },
		branchLabels: { branchCount: 2, labelCount: 1, lastLabel: 'GOOD' },
		totalDurationMs: 65000,
		agentActiveMs: 30000,
		apiCallMs: 20000,
		toolExecMs: 10000,
		modelUsage: [
			{
				provider: 'openai',
				model: 'gpt-4o',
				requests: 5,
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalCost: 0.5,
			},
		],
		totalCost: 0.5,
		branchCosts: [
			{
				leafId: 'leaf-1',
				summary: '实现新功能',
				cost: 0.5,
				tokens: 1500,
				entryCount: 8,
				isCurrent: true,
			},
		],
	} as SessionCardData;
}

describe('quit renderCard', () => {
	it('纯横线边框：无竖线、无方角字符', () => {
		const lines = renderCard(makeData(), mockTheme);
		const text = lines.map(stripAnsi).join('\n');
		expect(text).not.toContain('│');
		expect(text).not.toContain('┌');
		expect(text).not.toContain('┐');
		expect(text).not.toContain('├');
		expect(text).not.toContain('┤');
		expect(text).not.toContain('└');
		expect(text).not.toContain('┘');
		expect(text).toContain('── quit');
	});

	it('含中文宽字符时每行不超宽（2+ 宽度，含窄终端）', () => {
		for (const w of [80, 60, 40]) {
			const lines = renderCard(makeData(), mockTheme, w);
			assertWithinWidth(lines, w);
		}
	});

	it('会话重命名后显示会话名称行', () => {
		const data = makeData();
		data.sessionName = '重构 quit 卡片';
		const text = renderCard(data, mockTheme).map(stripAnsi).join('\n');
		expect(text).toContain('会话名称: 重构 quit 卡片');
	});

	it('未重命名时不显示会话名称行', () => {
		const data = makeData();
		delete data.sessionName;
		const text = renderCard(data, mockTheme).map(stripAnsi).join('\n');
		expect(text).not.toContain('会话名称');
	});

	it('超长会话名截断且不超宽（含中文宽字符）', () => {
		const data = makeData();
		data.sessionName =
			'这是一个非常冗长的会话名称用于验证退出卡片截断逻辑是否正确处理中文宽字符宽度问题 ABCDEFG';
		for (const w of [80, 60, 40, 20]) {
			const lines = renderCard(data, mockTheme, w);
			assertWithinWidth(lines, w);
			const nameLine = lines.map(stripAnsi).find((l) => l.includes('会话名称'));
			expect(nameLine).toBeDefined();
			expect(nameLine).toContain('…');
		}
	});

	it('theme 缺失时降级为纯文本（无硬编码 ANSI）', () => {
		const lines = renderCard(makeData(), undefined);
		for (const l of lines) {
			expect(l).not.toContain('\x1b');
		}
	});
});
