/**
 * pi-time-journal 采集层（票 01）
 *
 * 覆盖：分钟桶分列计数（不合成"在场"）、按天/按 writer 分片落盘、
 * raw 读回（未知行跳过）、三种分钟的并集口径、开关。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MinuteAccumulator } from '../../../extensions/observability/pi-time-journal/collect/accumulator.js';
import {
	localDayKey,
	minuteStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import { RawWriter } from '../../../extensions/observability/pi-time-journal/collect/writer.js';
import { readRaw } from '../../../extensions/observability/pi-time-journal/raw/read.js';
import {
	aggregateMinutes,
	totalsOf,
} from '../../../extensions/observability/pi-time-journal/derive/aggregate.js';
import { isEnabled } from '../../../extensions/observability/pi-time-journal/index.js';

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-'));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('MinuteAccumulator', () => {
	it('三类信号独立累加，不产生合成字段', () => {
		const acc = new MinuteAccumulator('pi-test');
		const ts = 1_700_000_030_000; // 对齐到分钟内的任意位置
		acc.onKey('/repo', ts);
		acc.onKey('/repo', ts);
		acc.onScroll('/repo', ts);
		acc.onOutput('/repo', ts);

		const [bucket] = acc.drain();
		expect(bucket).toMatchObject({
			t: 'b',
			cwd: '/repo',
			w: 'pi-test',
			keys: 2,
			scroll: 1,
			output: 1,
		});
		// 封闭字段集：除已知字段外不得出现"在场/attended"之类的合成值
		expect(Object.keys(bucket).sort()).toEqual(
			['cwd', 'keys', 'm', 'output', 'scroll', 't', 'w'].sort(),
		);
	});

	it('同一分钟同一 cwd 合并为一个桶；drain 后清空', () => {
		const acc = new MinuteAccumulator('pi-test');
		const base = minuteStart(1_700_000_000_000);
		acc.onKey('/repo', base + 1_000);
		acc.onKey('/repo', base + 59_000);
		acc.onKey('/other', base + 1_000);

		const drained = acc.drain();
		expect(drained).toHaveLength(2);
		expect(acc.pending).toBe(0);
		expect(acc.drain()).toEqual([]);
	});
});

describe('RawWriter + readRaw', () => {
	it('按本地日 + writer 分片，append-only，可读回', () => {
		const writer = new RawWriter({ root, writer: 'pi-test' });
		const ts = new Date(2026, 10, 15, 10, 0, 0).getTime();
		const acc = new MinuteAccumulator('pi-test');
		acc.onKey('/repo', ts);

		writer.append([...acc.drain()]);
		writer.append([{ t: 'prompt', ts: ts + 1000, src: 'interactive', len: 12, cwd: '/repo' }]);

		const files = writer.listFiles();
		expect(files).toHaveLength(1);
		expect(files[0]).toContain(`${localDayKey(ts)}.events-pi-test.jsonl`);

		const read = readRaw(root);
		expect(read.files).toBe(1);
		expect(read.lines).toBe(2);
		expect(read.records.map((r) => r.t).sort()).toEqual(['b', 'prompt']);
	});

	it('dayKeys 过滤只读当天分片', () => {
		const writer = new RawWriter({ root, writer: 'pi-test' });
		const d1 = new Date(2026, 10, 14, 9, 0, 0).getTime();
		const d2 = new Date(2026, 10, 15, 9, 0, 0).getTime();
		writer.append([
			{ t: 'prompt', ts: d1, src: 'interactive', len: 1, cwd: '/a' },
			{ t: 'prompt', ts: d2, src: 'interactive', len: 1, cwd: '/b' },
		]);

		const read = readRaw(root, { dayKeys: [localDayKey(d2)] });
		expect(read.records).toHaveLength(1);
		expect((read.records[0] as { cwd: string }).cwd).toBe('/b');
	});

	it('未知记录类型与坏行只跳过并计数', () => {
		const writer = new RawWriter({ root, writer: 'pi-test' });
		const ts = new Date(2026, 10, 15, 9, 0, 0).getTime();
		writer.append([{ t: 'prompt', ts, src: 'interactive', len: 1, cwd: '/a' }]);
		fs.appendFileSync(writer.fileFor(ts), '{"t":"other","ts":1}\nnot-json\n');

		const read = readRaw(root);
		expect(read.records).toHaveLength(1);
		expect(read.unknown).toBe(2);
	});
});

describe('aggregateMinutes', () => {
	it('人与 Agent 取并集而非相加（并行不虚增活跃）', () => {
		const ts = new Date(2026, 10, 15, 10, 0, 0).getTime();
		const records = [
			// 同一分钟：人按了键 + 工具跑了一分钟
			{
				t: 'b' as const,
				m: minuteStart(ts),
				cwd: '/repo',
				w: 'pi-test',
				keys: 3,
				scroll: 0,
				output: 0,
			},
			{ t: 'tool' as const, ts, name: 'bash', ms: 60_000, err: false, cwd: '/repo' },
		];
		const [row] = aggregateMinutes(records);
		expect(row.humanMinutes).toBe(1);
		expect(row.agentMinutes).toBe(2); // [ts, ts+60s] 跨两个分钟格
		expect(row.activeMinutes).toBe(2); // 并集，不是 3
	});

	it('滚动算人，output 不算人；prompt 算人；未闭合确认窗按一分钟计', () => {
		const ts = new Date(2026, 10, 15, 11, 0, 0).getTime();
		const rows = aggregateMinutes([
			{
				t: 'b' as const,
				m: minuteStart(ts),
				cwd: '/a',
				w: 'w',
				keys: 0,
				scroll: 1,
				output: 0,
			},
			{
				t: 'b' as const,
				m: minuteStart(ts) + 60_000,
				cwd: '/b',
				w: 'w',
				keys: 0,
				scroll: 0,
				output: 5,
			},
			{ t: 'prompt' as const, ts, src: 'extension', len: 3, cwd: '/c' },
			{ t: 'appr' as const, ts, ph: 'start' as const, kind: 'confirm', cwd: '/d' },
		]);
		const byCwd = Object.fromEntries(rows.map((r) => [r.cwd, r]));
		expect(byCwd['/a'].humanMinutes).toBe(1);
		// 只有 output 的目录既不构成"人在场"也不构成"Agent 活动"，因此不出现在结果里
		expect(byCwd['/b']).toBeUndefined();
		// extension 注入的 prompt 不是人在场（signals.ts 的口径，与导出一致）：
		// 该目录只有这一条注入信号 → 不产生任何在场分钟，因此不出现
		expect(byCwd['/c']).toBeUndefined();
		expect(byCwd['/d'].humanMinutes).toBe(1);
	});

	it('totals 是各目录账目之和', () => {
		const rows = [
			{ cwd: '/a', activeMinutes: 3, humanMinutes: 2, agentMinutes: 2 },
			{ cwd: '/b', activeMinutes: 5, humanMinutes: 1, agentMinutes: 4 },
		];
		expect(totalsOf(rows)).toEqual({ activeMinutes: 8, humanMinutes: 3, agentMinutes: 6 });
	});
});

describe('开关', () => {
	it('PI_TIMEJOURNAL=off 时停用', () => {
		const prev = process.env.PI_TIMEJOURNAL;
		process.env.PI_TIMEJOURNAL = 'off';
		expect(isEnabled()).toBe(false);
		process.env.PI_TIMEJOURNAL = '0';
		expect(isEnabled()).toBe(false);
		if (prev === undefined) delete process.env.PI_TIMEJOURNAL;
		else process.env.PI_TIMEJOURNAL = prev;
		expect(isEnabled()).toBe(true);
	});
});
