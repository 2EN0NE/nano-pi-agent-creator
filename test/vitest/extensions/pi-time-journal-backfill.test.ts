/**
 * 历史回填（票 05）
 *
 * 覆盖：journal → 回填记录的映射（prompt 来源 unknown、不落正文、缺 durationMs 只计数）、
 * 落盘分片名与 live 分离、精度标注（backfill / mixed）、会话标题挂到介入段。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	parseSessionText,
	runBackfill,
	sessionDay,
} from '../../../extensions/observability/pi-time-journal/raw/backfill.js';
import {
	localDayKey,
	minuteStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import { readRaw } from '../../../extensions/observability/pi-time-journal/raw/read.js';
import { buildTimelines } from '../../../extensions/observability/pi-time-journal/derive/episodes.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';

const T = (h: number, m = 0): string => new Date(2026, 10, 15, h, m, 0).toISOString();
const TS = (h: number, m = 0): number => new Date(2026, 10, 15, h, m, 0).getTime();

function journal(cwd = '/repo/wt/a'): string {
	const lines = [
		{ type: 'session', id: 'sid-1', timestamp: T(9), cwd },
		{
			type: 'message',
			timestamp: T(9, 1),
			message: { role: 'user', content: 'please fix the build' },
		},
		{
			type: 'message',
			timestamp: T(9, 2),
			message: {
				role: 'assistant',
				provider: 'p',
				model: 'm',
				timestamp: TS(9, 2),
				durationMs: 4000,
				stopReason: 'stop',
				usage: { inputTokens: 1 },
			},
		},
		{
			type: 'message',
			timestamp: T(9, 3),
			message: {
				role: 'toolResult',
				toolName: 'bash',
				toolCallId: 'c1',
				isError: false,
				durationMs: 60_000,
				content: 'output',
			},
		},
		// 老会话：没有 durationMs
		{
			type: 'message',
			timestamp: T(9, 4),
			message: { role: 'assistant', provider: 'p', model: 'm' },
		},
		{ type: 'turn_end', timestamp: T(9, 5) },
		{ type: 'session_info', timestamp: T(9, 6), name: '修复构建流水线' },
	];
	return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

describe('parseSessionText', () => {
	it('映射成 prompt / gen / tool / turn / label，全部标 backfill', () => {
		const parsed = parseSessionText(journal(), '2026-11-15');
		expect(parsed).not.toBeNull();
		const types = parsed!.records.map((r) => r.t);
		expect(types).toEqual(['prompt', 'gen', 'tool', 'turn', 'label']);
		expect(parsed!.records.every((r) => r.origin === 'backfill')).toBe(true);
	});

	it('prompt 来源记 unknown（journal 里人打字与插件注入同形），且不落正文', () => {
		const parsed = parseSessionText(journal(), '2026-11-15');
		const prompt = parsed!.records.find((r) => r.t === 'prompt');
		expect(prompt).toMatchObject({ src: 'unknown', len: 'please fix the build'.length });
		expect(JSON.stringify(parsed!.records)).not.toContain('please fix the build');
	});

	it('缺 durationMs 的老会话只计数，不编造 gen 跨度', () => {
		const parsed = parseSessionText(journal(), '2026-11-15');
		expect(parsed!.genMissing).toBe(1);
		expect(parsed!.records.filter((r) => r.t === 'gen')).toHaveLength(1);
	});

	it('tool 记录的 ts 是开始时刻（ts - ms），保证跨度可还原', () => {
		const parsed = parseSessionText(journal(), '2026-11-15');
		const tool = parsed!.records.find((r) => r.t === 'tool') as Extract<
			RawRecord,
			{ t: 'tool' }
		>;
		expect(tool.ms).toBe(60_000);
		expect(tool.ts).toBe(TS(9, 3) - 60_000);
	});
});

describe('sessionDay', () => {
	it('从文件名解析本地日；解析不了用 mtime', () => {
		expect(sessionDay('2026-11-14T08-45-20-079Z_abc.jsonl', 0)).toBe('2026-11-14');
		const mtime = new Date(2026, 10, 15, 10).getTime();
		expect(sessionDay('weird.jsonl', mtime)).toBe(localDayKey(mtime));
	});
});

describe('runBackfill', () => {
	it('写入 backfill-<writer> 分片，可被 readRaw 读回', async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-bf-'));
		const sessions = path.join(home, 'sessions', 'proj');
		fs.mkdirSync(sessions, { recursive: true });
		const name = `${localDayKey(Date.now()).replace(/(\d{4})-(\d{2})-(\d{2})/, '$1-$2-$3')}T09-00-00-000Z_abc.jsonl`;
		fs.writeFileSync(path.join(sessions, name), journal());

		const result = await runBackfill({
			sessionsRoot: path.join(home, 'sessions'),
			root: home,
			writer: 'backfill-test',
			days: 7,
		});
		expect(result.sessions).toBe(1);
		expect(result.records).toBe(5);
		expect(result.genMissing).toBe(1);

		const read = readRaw(home);
		expect(read.records).toHaveLength(5);
		expect(
			fs.readdirSync(path.join(home, 'raw')).some((f) => f.includes('backfill-test')),
		).toBe(true);

		fs.rmSync(home, { recursive: true, force: true });
	});
});

describe('回填检查点', () => {
	it('空文件返回 {}；写入后可读回（含 lastResult）', async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-cp-'));
		const { loadCheckpoint, saveCheckpoint, checkpointFile } =
			await import('../../../extensions/observability/pi-time-journal/state/checkpoint.js');
		expect(loadCheckpoint('pi-time-journal', home)).toEqual({});

		saveCheckpoint(
			'pi-time-journal',
			{
				lastBackfillDay: '2026-11-15',
				days: 30,
				lastResult: { files: 3, sessions: 3, records: 12, genMissing: 1 },
			},
			home,
		);
		expect(fs.existsSync(checkpointFile('pi-time-journal', home))).toBe(true);
		expect(loadCheckpoint('pi-time-journal', home)).toEqual({
			lastBackfillDay: '2026-11-15',
			days: 30,
			lastResult: { files: 3, sessions: 3, records: 12, genMissing: 1 },
		});

		fs.rmSync(home, { recursive: true, force: true });
	});
});

describe('精度标注与会话标题', () => {
	const group = {
		noisePatterns: [] as string[],
		repoRootOf: createRepoRootResolver(() => '/repo'),
	};

	it('纯回填数据 → precision=backfill；有 live 分钟 → mixed', () => {
		const t0 = minuteStart(TS(9, 0));
		const backfillOnly: RawRecord[] = [
			{
				t: 'tool',
				ts: t0,
				name: 'bash',
				ms: 1000,
				err: false,
				cwd: '/repo/a',
				origin: 'backfill',
			},
			{ t: 'prompt', ts: t0, src: 'unknown', len: 10, cwd: '/repo/a', origin: 'backfill' },
		];
		const [onlyBackfill] = buildTimelines(backfillOnly, { group, config: DEFAULT_CONFIG });
		expect(onlyBackfill.episodes[0].precision).toBe('backfill');

		const mixed: RawRecord[] = [
			...backfillOnly,
			{ t: 'b', m: t0, cwd: '/repo/a', w: 'w', keys: 3, scroll: 0, output: 0 },
		];
		const [mixedTl] = buildTimelines(mixed, { group, config: DEFAULT_CONFIG });
		expect(mixedTl.episodes[0].precision).toBe('mixed');
	});

	it('label 记录挂到覆盖它的介入段上', () => {
		const t0 = minuteStart(TS(9, 0));
		const recs: RawRecord[] = [
			{
				t: 'tool',
				ts: t0,
				name: 'bash',
				ms: 1000,
				err: false,
				cwd: '/repo/a',
				origin: 'backfill',
			},
			{
				t: 'label',
				ts: t0 + 1000,
				sid: 's',
				name: '修复构建流水线',
				cwd: '/repo/a',
				origin: 'backfill',
			},
		];
		const [tl] = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		expect(tl.episodes[0].label).toBe('修复构建流水线');
	});
});
