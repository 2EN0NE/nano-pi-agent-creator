/**
 * resources-tree composition — 静态区剖面（ADR-0124 D1/D2/D7）
 *
 * 断言口径来自 ADR，不来自实现：section 逐段计量、`project_context` 拆文件链、
 * 结构不可得时 `available:false`（显示 `—` 而不是 0）、token 一律 `~` 前缀估算。
 */
import { describe, it, expect } from 'vitest';
import {
	analyzePromptComposition,
	estimateTokens,
	formatTokens,
} from '../../../extensions/context/resources-tree/composition.js';

function systemMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		role: 'system',
		content: '',
		timestamp: 1,
		sections: {
			preamble: 'P'.repeat(40),
			tools: `<tools>${'t'.repeat(396)}</tools>`,
			project_context: 'x'.repeat(800),
			skills: 's'.repeat(120),
		},
		toolsAdded: [
			{ name: 'read', description: 'read a file', parameters: { type: 'object' } },
			{ name: 'bash', description: 'run a command', parameters: { type: 'object' } },
		],
		...overrides,
	};
}

describe('formatTokens', () => {
	it('小值不带 k，千位以上带 k 并去掉多余的 .0', () => {
		expect(formatTokens(340)).toBe('~340');
		expect(formatTokens(999)).toBe('~999');
		expect(formatTokens(1000)).toBe('~1k');
		expect(formatTokens(14000)).toBe('~14k');
		expect(formatTokens(20700)).toBe('~20.7k');
	});
});

describe('estimateTokens', () => {
	it('chars/4 向上取整（单一估算口径）', () => {
		expect(estimateTokens(0)).toBe(0);
		expect(estimateTokens(1)).toBe(1);
		expect(estimateTokens(4)).toBe(1);
		expect(estimateTokens(5)).toBe(2);
	});
});

describe('analyzePromptComposition', () => {
	it('逐段计量 section，顺序与声明一致', () => {
		const snapshot = analyzePromptComposition([systemMessage()], null);

		expect(snapshot.available).toBe(true);
		expect(snapshot.sections.map((s) => s.name)).toEqual([
			'preamble',
			'tools',
			'project_context',
			'skills',
		]);
		expect(snapshot.sections.find((s) => s.name === 'project_context')).toEqual({
			name: 'project_context',
			chars: 800,
			tokens: 200,
		});
		// 40 + (7+396+8=411) + 800 + 120 = 1371 chars → ceil(1371/4) = 343
		expect(snapshot.tokens).toBe(343);
	});

	it('未识别的 section 原样占位，不丢弃', () => {
		const snapshot = analyzePromptComposition(
			[systemMessage({ sections: { preamble: 'P', future_section: 'f'.repeat(400) } })],
			null,
		);

		expect(snapshot.sections.map((s) => s.name)).toEqual(['preamble', 'future_section']);
	});

	it('null 值视作已移除（pi 的删除语义）', () => {
		const snapshot = analyzePromptComposition(
			[systemMessage({ sections: { preamble: 'P', skills: null } })],
			null,
		);

		expect(snapshot.sections.map((s) => s.name)).toEqual(['preamble']);
	});

	it('工具声明来自 toolsAdded，缺失时不给估算', () => {
		const withTools = analyzePromptComposition([systemMessage()], null);
		expect(withTools.toolCount).toBe(2);
		expect(withTools.toolTokens).toBeGreaterThan(0);

		const withoutTools = analyzePromptComposition(
			[systemMessage({ toolsAdded: undefined })],
			null,
		);
		expect(withoutTools.toolCount).toBeNull();
		expect(withoutTools.toolTokens).toBeNull();
	});

	it('上下文文件按内容长度拆成文件行', () => {
		const snapshot = analyzePromptComposition([systemMessage()], [
			{ path: '/home/u/.pi/agent/AGENTS.md', content: 'a'.repeat(400) },
			{ path: '/repo/AGENTS.md', content: 'b'.repeat(80) },
		] as never);

		expect(snapshot.files).toEqual([
			{ path: '/home/u/.pi/agent/AGENTS.md', chars: 400, tokens: 100 },
			{ path: '/repo/AGENTS.md', chars: 80, tokens: 20 },
		]);
	});

	it('没有 system 消息时 available:false，且不伪造 0 段', () => {
		const snapshot = analyzePromptComposition([{ role: 'user', content: 'hi' }], null);

		expect(snapshot.available).toBe(false);
		expect(snapshot.sections).toEqual([]);
		expect(snapshot.tokens).toBe(0);
	});
});

describe('analyzePromptComposition — 外部追加（D4/D6）', () => {
	const sources = [
		{ id: 'claude', label: 'claude-rules', names: ['/claude-rules'] },
		{ id: 'goal', label: 'goal', names: ['/goal'] },
	];

	function withRequest(sections: Record<string, string>, extra: string): unknown[] {
		const rendered = Object.values(sections).join('\n\n') + extra;
		return [systemMessage({ sections }), rendered] as never;
	}

	it('请求文本里 section 之外的块被识别为追加并归因', () => {
		const [msg, rendered] = withRequest(
			{
				preamble: 'base prompt',
				project_context: '<project_context>rules</project_context>',
			},
			'\n\n## 项目规则（见 /claude-rules 清单）',
		);
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: rendered as string,
			sources,
		});

		expect(snapshot.additions).toEqual([
			{ label: 'claude-rules', blocks: 1, tokens: expect.any(Number) },
		]);
		expect(snapshot.additionSources).toBe(1);
	});

	it('一个插件的两段追加按空白分块，无证据的那块进 ?（+N 是来源数不是插件数）', () => {
		const [msg, rendered] = withRequest(
			{ preamble: 'base prompt' },
			'\n\n## 项目规则\n\n见 /claude-rules 清单',
		);
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: rendered as string,
			sources,
		});

		expect(snapshot.additions.map((a) => a.label)).toEqual(['claude-rules', '?']);
		expect(snapshot.additionSources).toBe(2);
	});

	it('无追加时 additions 为空（折叠行不显示 +0）', () => {
		const [msg, rendered] = withRequest({ preamble: 'base prompt' }, '');
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: rendered as string,
			sources,
		});

		expect(snapshot.additions).toEqual([]);
		expect(snapshot.additionSources).toBe(0);
	});

	it('归因不唯一时并入 ? 未归因，且整体算一个来源', () => {
		const [msg, rendered] = withRequest(
			{ preamble: 'base prompt' },
			'\n\n提到 /claude-rules 也提到 /goal\n\n另一块与谁都不相干',
		);
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: rendered as string,
			sources,
		});

		expect(snapshot.additions.every((a) => a.label === '?')).toBe(true);
		expect(snapshot.additionSources).toBe(1);
	});

	it('fenced code block 里的伪标签与标题不被切开', () => {
		const projectContext =
			'<project_context>\n```\n## 这不是标题\n</skills>\n```\n</project_context>';
		const [msg, rendered] = withRequest(
			{ preamble: 'base prompt', project_context: projectContext },
			'\n\n## 真追加 /claude-rules',
		);
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: rendered as string,
			sources,
		});

		expect(snapshot.sections.map((s) => s.name)).toEqual(['preamble', 'project_context']);
		expect(snapshot.additions).toHaveLength(1);
	});

	it('section 文本在请求里定位不到时，不猜追加', () => {
		const msg = systemMessage({ sections: { preamble: 'base prompt' } });
		const snapshot = analyzePromptComposition([msg], null, {
			requestPrompt: '完全不同的整段重建文本',
			sources,
		});

		expect(snapshot.additionsAvailable).toBe(false);
		expect(snapshot.additions).toEqual([]);
	});
});

describe('analyzePromptComposition — forced 分级（D5）', () => {
	const sources = [{ id: 'claude', label: 'claude-rules', names: ['/claude-rules'] }];

	it('无追加且请求文本等于结构渲染 → none', () => {
		const sections = { preamble: 'base', skills: '<skills>s</skills>' };
		const rendered = Object.values(sections).join('\n\n');
		const snapshot = analyzePromptComposition([systemMessage({ sections })], null, {
			requestPrompt: rendered,
			sources,
		});

		expect(snapshot.forced).toBe('none');
	});

	it('追加式接管 → markers（可定位、可归因）', () => {
		const sections = { preamble: 'base' };
		const snapshot = analyzePromptComposition([systemMessage({ sections })], null, {
			requestPrompt: 'base\n\n## 项目规则 /claude-rules',
			sources,
		});

		expect(snapshot.forced).toBe('markers');
		expect(snapshot.additions).toHaveLength(1);
	});

	it('整段替换（section 定位不到）→ opaque，不归因', () => {
		const snapshot = analyzePromptComposition(
			[systemMessage({ sections: { preamble: 'base', skills: '<skills>s</skills>' } })],
			null,
			{ requestPrompt: '完全重写的一段文本', sources },
		);

		expect(snapshot.forced).toBe('opaque');
		expect(snapshot.additions).toEqual([]);
		expect(snapshot.droppedSections).toEqual(['preamble', 'skills']);
		expect(snapshot.requestTokens).toBe(Math.ceil('完全重写的一段文本'.length / 4));
	});
});

describe('定位回退：行首闭合标签 + fence-aware（D4）', () => {
	it('section 被就地改写但保留包裹 → 标签回退定位，仍可归因', () => {
		const sections = {
			preamble: 'base',
			skills: '<skills>旧内容</skills>',
		};
		const snapshot = analyzePromptComposition([systemMessage({ sections })], null, {
			requestPrompt: 'base\n\n<skills>新内容</skills>\n\n## 追加 /claude-rules',
			sources: [{ id: 'claude', label: 'claude-rules', names: ['/claude-rules'] }],
		});

		expect(snapshot.droppedSections).toEqual([]);
		expect(snapshot.forced).toBe('markers');
		expect(snapshot.additions).toHaveLength(1);
		expect(snapshot.locatedCount).toBe(2);
	});

	it('fenced code block 里的伪标签不参与定位', () => {
		const sections = { preamble: 'base', skills: '<skills>旧内容</skills>' };
		const snapshot = analyzePromptComposition([systemMessage({ sections })], null, {
			requestPrompt: 'base\n\n```\n<skills>\n伪标签\n</skills>\n```',
			sources: [],
		});

		expect(snapshot.droppedSections).toEqual(['skills']);
		expect(snapshot.forced).toBe('opaque');
		expect(snapshot.locatedCount).toBe(1);
	});

	it('没有 forced 文本时按 system 消息自身渲染定位（不依赖 ctx.getSystemPrompt）', () => {
		const snapshot = analyzePromptComposition([systemMessage()], null);
		expect(snapshot.locatedCount).toBe(4);
		expect(snapshot.forced).toBe('none');
	});
});

describe('数据源：later system message 的 content 就是外部追加（D1/D2）', () => {
	it('非 forced 时从 system.content 读到追加并归因', () => {
		const messages = [
			systemMessage({ sections: { preamble: 'BASE' } }),
			{ role: 'system', content: '## 追加块 见 /claude-rules 清单', timestamp: 2 },
		];
		const snapshot = analyzePromptComposition(messages, null, {
			// 真实运行里 ctx.getSystemPrompt() 与 system 渲染一致（未 forced）
			requestPrompt: 'BASE\n\n## 追加块 见 /claude-rules 清单',
			sources: [{ id: 'claude', label: 'claude-rules', names: ['/claude-rules'] }],
		});

		expect(snapshot.forced).toBe('none');
		expect(snapshot.additions).toEqual([
			{ label: 'claude-rules', blocks: 1, tokens: expect.any(Number) },
		]);
		expect(snapshot.additionSources).toBe(1);
	});

	it('sections 为空对象时按 D4 显示无结构（不谎报 Context 0 ~0）', () => {
		const snapshot = analyzePromptComposition(
			[{ role: 'system', content: '只有正文', timestamp: 1 }],
			null,
			{ requestPrompt: '只有正文' },
		);

		expect(snapshot.available).toBe(false);
		expect(snapshot.sections).toEqual([]);
		expect(snapshot.tokens).toBe(0);
		expect(snapshot.forced).toBe('none');
	});
});
