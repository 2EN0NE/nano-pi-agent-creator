/**
 * 形式判定表与介入段（票 03）
 *
 * 覆盖 ADR-0113 D3：双轨不合并、判定表 6 行、idle-suspect 区间层判定、
 * 三个计数互不冒充、10 分钟 gap 切段、worktree 合并。
 */
import { describe, it, expect } from 'vitest';
import { minuteStart } from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';
import {
	applyIdleSuspect,
	classifyMinute,
	isFocusOnly,
	type Mode,
} from '../../../extensions/observability/pi-time-journal/derive/mode.js';
import {
	emptySignal,
	type MinuteSignal,
} from '../../../extensions/observability/pi-time-journal/derive/signals.js';
import {
	buildTimelines,
	sumCounts,
} from '../../../extensions/observability/pi-time-journal/derive/episodes.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';

const MIN = 60_000;
const T0 = minuteStart(new Date(2026, 10, 15, 9, 0, 0).getTime());
const repoRootOf = createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null));
const group = { noisePatterns: [] as string[], repoRootOf };

function sig(partial: Partial<MinuteSignal>): MinuteSignal {
	return { ...emptySignal(), ...partial };
}

describe('classifyMinute（first match wins）', () => {
	it('1 有按键 → driving（即使 agent 也在跑）', () => {
		expect(classifyMinute(sig({ keys: 3, agent: true }))).toBe('driving');
	});

	it('1 人类主动提交 → driving；extension 注入不算人在场', () => {
		expect(classifyMinute(sig({ humanAct: true }))).toBe('driving');
		expect(classifyMinute(sig({}))).toBeNull();
	});

	it('2 agent + 人只看不敲 → supervising', () => {
		expect(classifyMinute(sig({ agent: true, scroll: true }))).toBe('supervising');
		expect(classifyMinute(sig({ agent: true, approval: true }))).toBe('supervising');
		expect(classifyMinute(sig({ agent: true, focus: true }))).toBe('supervising');
	});

	it('3 agent + 人零信号 → autonomous', () => {
		expect(classifyMinute(sig({ agent: true }))).toBe('autonomous');
	});

	it('4 agent 不活跃 + 滚动 → reviewing', () => {
		expect(classifyMinute(sig({ scroll: true }))).toBe('reviewing');
	});

	it('5 只有焦点 → 逐分钟不判，留给区间层', () => {
		expect(classifyMinute(sig({ focus: true }))).toBeNull();
		expect(isFocusOnly(sig({ focus: true }))).toBe(true);
		expect(isFocusOnly(sig({ focus: true, scroll: true }))).toBe(false);
	});
});

describe('applyIdleSuspect（区间层）', () => {
	const run = (n: number, extra: Partial<MinuteSignal> = {}) => {
		const signals = new Map<number, MinuteSignal>();
		const modes = new Map<number, Mode | null>();
		for (let i = 0; i < n; i++) {
			const m = T0 + i * MIN;
			signals.set(m, sig({ focus: true, ...extra }));
			modes.set(m, null);
		}
		applyIdleSuspect(signals, modes, 5, MIN);
		return [...modes.entries()];
	};

	it('连续只有焦点超过阈值 → 整段标 idle-suspect', () => {
		const entries = run(5);
		expect(entries.every(([, m]) => m === 'idle-suspect')).toBe(true);
	});

	it('短于阈值 → 不标', () => {
		expect(run(4).every(([, m]) => m === null)).toBe(true);
	});

	it('中间有别的信号打断 → 不标', () => {
		const signals = new Map<number, MinuteSignal>();
		const modes = new Map<number, Mode | null>();
		for (let i = 0; i < 6; i++) {
			const m = T0 + i * MIN;
			signals.set(m, sig({ focus: true, keys: i === 2 ? 1 : 0 }));
			modes.set(m, i === 2 ? 'driving' : null);
		}
		applyIdleSuspect(signals, modes, 5, MIN);
		expect([...modes.values()].filter((m) => m === 'idle-suspect')).toHaveLength(0);
	});
});

describe('buildTimelines', () => {
	function records(): RawRecord[] {
		const out: RawRecord[] = [];
		// 09:00-11:59 连续三小时自主推进（工具每分钟都有）
		for (let i = 0; i < 180; i++) {
			out.push({
				t: 'tool',
				ts: T0 + i * MIN,
				name: 'bash',
				ms: 1000,
				err: false,
				cwd: '/repo/wt/a',
			});
		}
		// 每 30 分钟一轮 turn
		for (let i = 0; i < 6; i++) {
			out.push({ t: 'turn', ts: T0 + i * 30 * MIN, idx: i, cwd: '/repo/wt/a' });
		}
		return out;
	}

	it('三小时自主 → 单段 autonomous，human=0，介入次数不增加', () => {
		const [tl] = buildTimelines(records(), { group, config: DEFAULT_CONFIG });
		expect(tl.key).toBe('/repo');
		expect(tl.episodes).toHaveLength(1);
		const ep = tl.episodes[0];
		expect(ep.mode).toBe('autonomous');
		expect(ep.humanMs).toBe(0);
		expect(tl.counts.humanEpisodes).toBe(0);
		expect(tl.counts.agentRuns).toBe(1);
		expect(tl.counts.agentTurns).toBe(6);
		expect(tl.counts.activeMinutes).toBe(180);
	});

	it('gap 超过 10 分钟 → 切成两段', () => {
		const base: RawRecord[] = [
			{ t: 'tool', ts: T0, name: 'bash', ms: MIN, err: false, cwd: '/repo/a' },
			{ t: 'tool', ts: T0 + 20 * MIN, name: 'bash', ms: MIN, err: false, cwd: '/repo/a' },
		];
		const [tl] = buildTimelines(base, { group, config: DEFAULT_CONFIG });
		expect(tl.episodes).toHaveLength(2);
		expect(tl.counts.agentRuns).toBe(2);
	});

	it('打字分钟算 driving 且计入 humanMs / humanEpisodes', () => {
		const recs: RawRecord[] = [
			{ t: 'b', m: T0, cwd: '/repo/a', w: 'w', keys: 5, scroll: 0, output: 0 },
			{ t: 'b', m: T0 + MIN, cwd: '/repo/a', w: 'w', keys: 2, scroll: 0, output: 0 },
		];
		const [tl] = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		expect(tl.episodes).toHaveLength(1);
		expect(tl.episodes[0].mode).toBe('driving');
		expect(tl.episodes[0].humanMs).toBe(2 * MIN);
		expect(tl.counts.humanEpisodes).toBe(1);
	});

	it('只有焦点的长跑 → idle-suspect，且不计入 humanMs', () => {
		const recs: RawRecord[] = [];
		for (let i = 0; i < 6; i++) {
			recs.push({ t: 'focus', ts: T0 + i * MIN, pane: 'p', on: i === 0, cwd: '/repo/a' });
		}
		recs.push({ t: 'focus', ts: T0 + 6 * MIN, pane: 'p', on: false, cwd: '/repo/a' });
		const [tl] = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		expect(tl.episodes).toHaveLength(1);
		expect(tl.episodes[0].mode).toBe('idle-suspect');
		expect(tl.episodes[0].idleSuspectMs).toBeGreaterThanOrEqual(5 * MIN);
		expect(tl.episodes[0].humanMs).toBe(0);
		expect(tl.counts.humanEpisodes).toBe(0);
	});

	it('两个 worktree 合并成一条时间线，agent 分钟取并集（不重复计）', () => {
		const recs: RawRecord[] = [
			{ t: 'tool', ts: T0, name: 'bash', ms: MIN, err: false, cwd: '/repo/wt/a' },
			{ t: 'tool', ts: T0, name: 'bash', ms: MIN, err: false, cwd: '/repo/wt/b' },
			{ t: 'turn', ts: T0, idx: 0, cwd: '/repo/wt/a' },
			{ t: 'turn', ts: T0, idx: 1, cwd: '/repo/wt/b' },
		];
		const [tl] = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		expect(tl.cwds.sort()).toEqual(['/repo/wt/a', '/repo/wt/b']);
		expect(tl.counts.agentMinutes).toBe(2); // 两个分钟格（ts 与 ts+60s），不是 4
		expect(tl.counts.agentRuns).toBe(1);
		expect(tl.counts.agentTurns).toBe(2);
	});

	it('sumCounts 汇总各时间线', () => {
		const [tl] = buildTimelines(records(), { group, config: DEFAULT_CONFIG });
		const total = sumCounts([tl, tl]);
		expect(total.activeMinutes).toBe(tl.counts.activeMinutes * 2);
		expect(total.agentTurns).toBe(tl.counts.agentTurns * 2);
	});
});
