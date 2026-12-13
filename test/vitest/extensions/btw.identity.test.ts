/**
 * btw 会话身份块 — 纯函数测试
 *
 * 验证：btw 会话知道「自己在服务哪条主会话」（id / 落盘文件 / cwd / 会话名），
 * 且重建判据覆盖身份块里的每个字段、不带旧方位词「侧」。
 */
import { describe, it, expect } from 'vitest';
import {
	BTW_SYSTEM_PROMPT,
	buildRebuildFact,
	buildTargetKey,
	buildTargetPrompt,
	changedTargetFields,
	type TargetInfo,
} from '../../../extensions/tui/btw/index.js';

const baseTarget: TargetInfo = {
	sessionId: 'sess-abc123',
	sessionFile: '/home/u/.pi/agent/sessions/x/sess-abc123.jsonl',
	cwd: '/repo/pkg',
	sessionName: 'refactor-run',
};

/** btw 会话实际拿到的 append prompt（pi 以 \n\n 拼接，见 agent-session 的 _rebuildSystemPrompt）。 */
function btwAppendPrompt(info: TargetInfo): string {
	return [BTW_SYSTEM_PROMPT, buildTargetPrompt(info)].join('\n\n');
}

describe('btw 会话身份块', () => {
	it('带上主会话 id / 会话文件 / cwd / 会话名', () => {
		const text = buildTargetPrompt(baseTarget);

		expect(text).toContain('sess-abc123');
		expect(text).toContain('/home/u/.pi/agent/sessions/x/sess-abc123.jsonl');
		expect(text).toContain('/repo/pkg');
		expect(text).toContain('refactor-run');
	});

	it('未落盘时显式说明，不伪造路径', () => {
		const text = buildTargetPrompt({
			...baseTarget,
			sessionFile: undefined,
			sessionName: undefined,
		});

		expect(text).toContain('未落盘');
		expect(text).not.toContain('.jsonl');
		expect(text).not.toContain('Session name');
	});

	it('实际下发到 btw 会话的 append prompt 不再出现方位词「侧」', () => {
		expect(btwAppendPrompt(baseTarget)).not.toContain('侧');
	});
});

describe('btw 会话重建判据', () => {
	it('身份与模型不变 → key 稳定（不会白重建）', () => {
		expect(buildTargetKey(baseTarget, 'local/deepseek')).toBe(
			buildTargetKey({ ...baseTarget }, 'local/deepseek'),
		);
	});

	it('身份字段含 `|` 也不会撞 key（拼接歧义）', () => {
		// cwd/会话名都可能含 `|`（会话名只做 trim）；用 `|` 拼接时下面两种身份会拼成同一个串，
		// 一旦撞 key 就是「该重建时静默不重建」，身份块永久对着旧值陈述。
		expect(buildTargetKey({ ...baseTarget, cwd: '/a|b', sessionName: 'c' }, 'm')).not.toBe(
			buildTargetKey({ ...baseTarget, cwd: '/a', sessionName: 'b|c' }, 'm'),
		);
	});

	it.each([
		['换模型', { ...baseTarget }, 'local/other'],
		['换会话 id', { ...baseTarget, sessionId: 'sess-other' }, 'local/deepseek'],
		['会话落盘', { ...baseTarget, sessionFile: undefined }, 'local/deepseek'],
		['换 cwd', { ...baseTarget, cwd: '/repo/other-pkg' }, 'local/deepseek'],
		['会话改名', { ...baseTarget, sessionName: 'renamed' }, 'local/deepseek'],
	])('%s → key 变化（触发重建）', (_label, info, modelKey) => {
		expect(buildTargetKey(info as TargetInfo, modelKey)).not.toBe(
			buildTargetKey(baseTarget, 'local/deepseek'),
		);
	});
});

describe('btw 重建事实（ADR-0159 D3）', () => {
	it('形状与 ADR/README 承诺一致：writer/kind/route + 前/后 targetKey + 变化字段', () => {
		// README 与 ADR 按这个形状让人去 /journal 查「为什么重建」，写歪了就没有第二处可查。
		const previous = buildTargetKey(baseTarget, 'local/deepseek');
		const next = buildTargetKey({ ...baseTarget, sessionName: 'renamed' }, 'local/deepseek');

		expect(buildRebuildFact({ mode: 'tui' }, previous, next)).toEqual({
			v: 1,
			kind: 'rebuild',
			writer: 'btw',
			channel: 'command',
			mode: 'tui',
			detail: {
				route: 'btw-rebuild',
				previousTargetKey: previous,
				targetKey: next,
				changed: ['sessionName'],
			},
		});
	});

	it('变化字段名说得出是换模型、落盘还是改名（journal 里据此排障）', () => {
		const base = buildTargetKey(baseTarget, 'local/deepseek');

		expect(changedTargetFields(base, buildTargetKey(baseTarget, 'local/other'))).toEqual([
			'model',
		]);
		expect(
			changedTargetFields(
				base,
				buildTargetKey({ ...baseTarget, sessionFile: undefined }, 'local/deepseek'),
			),
		).toEqual(['sessionFile']);
		expect(
			changedTargetFields(
				base,
				buildTargetKey({ ...baseTarget, sessionName: 'renamed' }, 'local/deepseek'),
			),
		).toEqual(['sessionName']);
		expect(changedTargetFields(base, base)).toEqual([]);
	});
});
