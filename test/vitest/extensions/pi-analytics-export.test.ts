/**
 * @zenone/pi-analytics-export（票 09 抽取出的共享 I/O 层）
 *
 * 覆盖：遍历与窗口裁剪（文件名时间戳优先、mtime 兜底）、快照目录命名与原子写、
 * 保留策略的边界（只认命名目录 / ENOENT 安全）、CSV 引号与数值格式、指纹确定性。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	EXPORT_DIR_PATTERN,
	csvField,
	csvLine,
	exportDirName,
	fingerprintOf,
	formatCsvNumber,
	parseSessionStartFromFilename,
	pruneExports,
	walkSessionFiles,
	writeExportSnapshot,
} from '../../../extensions/meta/pi-analytics-export/index.js';

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'piae-'));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('walkSessionFiles', () => {
	it('递归收集 jsonl，按文件名时间戳裁窗口，mtime 兜底', async () => {
		const a = path.join(root, 'proj-a');
		const b = path.join(root, 'proj-b');
		fs.mkdirSync(a, { recursive: true });
		fs.mkdirSync(b, { recursive: true });
		fs.writeFileSync(path.join(a, '2026-11-14T10-00-00-000Z_x.jsonl'), '{}\n');
		fs.writeFileSync(path.join(a, '2026-09-01T10-00-00-000Z_old.jsonl'), '{}\n');
		fs.writeFileSync(path.join(b, 'no-timestamp.jsonl'), '{}\n');
		fs.writeFileSync(path.join(b, 'notes.md'), 'x');

		const cutoff = new Date(2026, 10, 10);
		const files = await walkSessionFiles(root, { sinceLocalMidnight: cutoff });
		const names = files.map((f) => path.basename(f)).sort();
		// 无时间戳的文件走 mtime（刚创建 → 在窗口内）；9 月的被裁掉；.md 不算
		expect(names).toEqual(['2026-11-14T10-00-00-000Z_x.jsonl', 'no-timestamp.jsonl']);
	});

	it('onFound 回调与空目录安全', async () => {
		let calls = 0;
		expect(
			await walkSessionFiles(path.join(root, 'missing'), { onFound: () => calls++ }),
		).toEqual([]);
		expect(calls).toBe(1); // 结束时会报一次总数
	});
});

describe('命名与写入', () => {
	it('目录名是 UTC 秒级时间戳，且被保留策略的 pattern 识别', () => {
		const name = exportDirName(Date.UTC(2026, 10, 15, 5, 14, 15));
		expect(name).toBe('2026-11-15T05-14-15Z');
		expect(EXPORT_DIR_PATTERN.test(name)).toBe(true);
		expect(EXPORT_DIR_PATTERN.test('2026-11-15T05-14-15.123Z')).toBe(false);
	});

	it('原子写入：目录里没有 .partial 残留', async () => {
		const dir = await writeExportSnapshot(root, [{ name: 'a.txt', content: 'x' }], {
			at: Date.UTC(2026, 10, 15, 1, 0, 0),
		});
		expect(fs.readdirSync(dir)).toEqual(['a.txt']);
		expect(fs.readdirSync(root).some((n) => n.includes('.partial'))).toBe(false);
	});

	it('保留策略只认命名目录；ENOENT 安全', async () => {
		for (let i = 0; i < 4; i++) {
			fs.mkdirSync(path.join(root, `2026-11-1${i}T00-00-00Z`));
		}
		fs.mkdirSync(path.join(root, 'keep-me'));
		const removed = await pruneExports(root, 2);
		expect(removed).toEqual(['2026-11-10T00-00-00Z', '2026-11-11T00-00-00Z']);
		expect(fs.existsSync(path.join(root, 'keep-me'))).toBe(true);
		expect(await pruneExports(path.join(root, 'nope'), 2)).toEqual([]);
	});
});

describe('CSV 与指纹', () => {
	it('RFC4180 引用与数值格式', () => {
		expect(csvField('plain')).toBe('plain');
		expect(csvField('a,b')).toBe('"a,b"');
		expect(csvField('a"b')).toBe('"a""b"');
		expect(formatCsvNumber('cost', 0.5)).toBe('0.500000');
		expect(formatCsvNumber('calls', 3.7)).toBe('4');
		expect(csvLine(['a,b', 2])).toBe('"a,b",2');
	});

	it('指纹只取决于内容（同内容同指纹，改一个值就变）', () => {
		const a = fingerprintOf({ x: [1, 2], y: 'z' });
		const b = fingerprintOf({ x: [1, 2], y: 'z' });
		const c = fingerprintOf({ x: [1, 3], y: 'z' });
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
	});

	it('会话文件名时间戳解析', () => {
		const d = parseSessionStartFromFilename('2026-02-02T21-52-28-774Z_uuid.jsonl');
		expect(d?.toISOString()).toBe('2026-02-02T21:52:28.774Z');
		expect(parseSessionStartFromFilename('nope.jsonl')).toBeNull();
	});
});
