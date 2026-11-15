/**
 * raw 日志落盘：按天 + 按 writer 分片，append-only。
 *
 * 只在 flush 时碰文件系统（60s 定时器或 shutdown），所以同步写是安全的：
 * 实测单次 append 18µs，且不在输入路径上。
 */

import fs from 'node:fs';
import path from 'node:path';
import { localDayKey } from './clock.ts';
import type { RawRecord } from './types.ts';

export interface WriterOptions {
	/** 数据根目录（`…/extensions-data/pi-time-journal`）；测试注入临时目录。 */
	root: string;
	/** 分片名（`pi-<host>`）。 */
	writer: string;
	/** 写入函数注入点（测试用，默认同步 append）。 */
	write?: (file: string, lines: string) => void;
	/** 整日重写注入点（测试用，默认 tmp + rename）。 */
	replace?: (file: string, lines: string) => void;
}

function defaultWrite(file: string, lines: string): void {
	fs.appendFileSync(file, lines, { mode: 0o600 });
}

/** 先写临时文件再 rename：中途失败不会留下半截分片，重复运行内容一致。 */
function defaultReplace(file: string, lines: string): void {
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, lines, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

export class RawWriter {
	private readonly rawDir: string;
	private readonly writeFn: (file: string, lines: string) => void;
	private readonly replaceFn: (file: string, lines: string) => void;

	constructor(private readonly opts: WriterOptions) {
		this.rawDir = path.join(opts.root, 'raw');
		this.writeFn = opts.write ?? defaultWrite;
		this.replaceFn = opts.replace ?? defaultReplace;
	}

	get directory(): string {
		return this.rawDir;
	}

	fileFor(ts: number): string {
		return path.join(this.rawDir, `${localDayKey(ts)}.events-${this.opts.writer}.jsonl`);
	}

	/** 按各自时间戳所属的本地日分组写盘。 */
	append(records: readonly RawRecord[]): number {
		if (records.length === 0) return 0;
		fs.mkdirSync(this.rawDir, { recursive: true, mode: 0o700 });
		const byFile = new Map<string, string[]>();
		for (const r of records) {
			const ts = r.t === 'b' ? r.m : r.ts;
			const file = this.fileFor(ts);
			const list = byFile.get(file);
			const line = JSON.stringify(r);
			if (list) list.push(line);
			else byFile.set(file, [line]);
		}
		let written = 0;
		for (const [file, lines] of byFile) {
			this.writeFn(file, `${lines.join('\n')}\n`);
			written += lines.length;
		}
		return written;
	}

	/**
	 * **幂等**写入：整日覆盖（不是追加）。
	 *
	 * 回填是"重算历史"，同一批 journal 复跑必须得到同样的分片内容。用 append 会让
	 * 每日回填把同一天的 `gen`/`tool`/`turn` 再写一遍，token/cost/calls 随运行天数
	 * 线性膨胀（实测复跑一次即翻倍），而分钟集因 Set 去重不变 —— 报表自相矛盾。
	 */
	replace(records: readonly RawRecord[]): number {
		if (records.length === 0) return 0;
		fs.mkdirSync(this.rawDir, { recursive: true, mode: 0o700 });
		const byFile = new Map<string, string[]>();
		for (const r of records) {
			const ts = r.t === 'b' ? r.m : r.ts;
			const file = this.fileFor(ts);
			const line = JSON.stringify(r);
			const list = byFile.get(file);
			if (list) list.push(line);
			else byFile.set(file, [line]);
		}
		let written = 0;
		for (const [file, lines] of byFile) {
			this.replaceFn(file, `${lines.join('\n')}\n`);
			written += lines.length;
		}
		return written;
	}

	/** 列出已有的按天分片（升序）。 */
	listFiles(): string[] {
		try {
			return fs
				.readdirSync(this.rawDir)
				.filter(
					(n) => n.startsWith('20') && n.includes(`.events-${this.opts.writer}.jsonl`),
				)
				.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		} catch {
			return [];
		}
	}
}
