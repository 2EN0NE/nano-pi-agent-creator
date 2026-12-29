import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	extractPdfText,
	extractedPathFor,
	isPdf,
	resolveDocFile,
	type ExtractDeps,
} from '../../../extensions/verification/review/doc/extract.js';
import { createDocReader } from '../../../extensions/verification/review/doc/pipeline.js';

/**
 * PDF 提取层：**保护性判断必须作用在提取后的内容上**。
 *
 * 实测：8.6MB 的 PDF 正文只有 13KB（体积全是字体/图片）。按磁盘字节判「超出块数包络」
 * 会把一篇 13KB 的文章挡在门外，所以尺寸闸门、能力探测、分块都必须在提取之后。
 */

let dir = '';
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'doc-review-extract-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function fakePdf(name: string, paddingBytes: number): string {
	const file = path.join(dir, name);
	writeFileSync(file, `%PDF-1.4\n${'x'.repeat(paddingBytes)}`);
	return file;
}

/** 注入的 pdftotext：把固定内容写到 args[2]（输出路径） */
function stubRun(content: string): ExtractDeps {
	return {
		hasCommand: async () => true,
		run: async (_command, args) => {
			const out = args[args.length - 1];
			writeFileSync(out, content, 'utf-8');
			return { stdout: '', stderr: '' };
		},
	};
}

describe('isPdf（按魔数，不看扩展名）', () => {
	it('PDF 魔数 → true', async () => {
		expect(await isPdf(fakePdf('a.pdf', 10))).toBe(true);
	});

	it('普通文本 → false（即使扩展名写成 .pdf）', async () => {
		const file = path.join(dir, 'b.pdf');
		writeFileSync(file, '# 其实是文本\n');
		expect(await isPdf(file)).toBe(false);
	});
});

describe('extractPdfText', () => {
	it('缺 pdftotext：给出可直接执行的安装命令，并带 extract-missing-tool 标识', async () => {
		const pdf = fakePdf('a.pdf', 10);
		const attempt = extractPdfText(pdf, dir, { hasCommand: async () => false });
		await expect(attempt).rejects.toThrow(/pdftotext[\s\S]*brew install poppler/);
		await expect(attempt).rejects.toMatchObject({ code: 'extract-missing-tool' });
	});

	it('提取结果为空（扫描件）：明确报「没有可提取的文本」，不返回空串', async () => {
		const pdf = fakePdf('scan.pdf', 10);
		const attempt = extractPdfText(pdf, dir, stubRun('   \n\n'));
		await expect(attempt).rejects.toThrow(/没有可提取的文本[\s\S]*OCR/);
		await expect(attempt).rejects.toMatchObject({ code: 'extract-empty' });
	});

	it('成功：产物落在 <dir>/extracted/，且重复提取是同一个文件（行号稳定）', async () => {
		const pdf = fakePdf('doc.pdf', 10);
		const first = await extractPdfText(pdf, dir, stubRun('第一行\n第二行\n'));
		expect(first.path).toBe(extractedPathFor(pdf, dir));
		expect(first.chars).toBe('第一行\n第二行\n'.length);
		expect(first.lines).toBe(3);
		expect(readFileSync(first.path, 'utf-8')).toContain('第二行');

		const second = await extractPdfText(pdf, dir, stubRun('第一行\n第二行\n'));
		expect(second.path).toBe(first.path);
	});

	it('提取早于 runReview 落盘时，会话目录照样自带 .gitignore（ADR-0080）', async () => {
		// 向导在**目标屏**就会提取 PDF。用户随后取消 → 没有 writeSnapshot，
		// 只有提取产物。目录不自忽略就会以未跟踪文稿的形式留在仓库里。
		const pdf = fakePdf('early.pdf', 10);
		const session = path.join(dir, 'session-1');

		await extractPdfText(pdf, session, stubRun('正文\n'));

		expect(readFileSync(path.join(session, '.gitignore'), 'utf-8')).toBe('*\n');
	});
});

describe('extractedPathFor（落点名：可读前缀 + 源路径短哈希）', () => {
	it('同一份文件 → 同一个落点（重复提取幂等、行号稳定）', () => {
		const pdf = fakePdf('paper.pdf', 10);
		expect(extractedPathFor(pdf, dir)).toBe(extractedPathFor(pdf, dir));
	});

	it('不同目录下的同名 PDF → 不同落点（否则后一次提取会覆盖前一份）', () => {
		const a = extractedPathFor('/a/report.pdf', dir);
		const b = extractedPathFor('/b/report.pdf', dir);
		expect(a).not.toBe(b);
		// 前缀保留可读文件名，方便在日志与报告里认出是哪份文稿
		expect(path.basename(a)).toMatch(/^report-[0-9a-f]{8}\.txt$/);
	});
});

describe('resolveDocFile', () => {
	it('非 PDF 原样返回（不产生提取产物）', async () => {
		const md = path.join(dir, 'a.md');
		writeFileSync(md, '# 标题\n');
		expect(await resolveDocFile(md, dir)).toEqual({ path: md });
	});

	it('PDF → 返回提取出的文本，并记住来源', async () => {
		const pdf = fakePdf('paper.pdf', 10);
		const resolved = await resolveDocFile(pdf, dir, stubRun('正文\n'));
		expect(resolved.extractedFrom).toBe(pdf);
		expect(resolved.path).toBe(extractedPathFor(pdf, dir));
		expect(readFileSync(resolved.path, 'utf-8')).toBe('正文\n');
	});
});

describe('尺寸闸门按「提取后的内容」判断（本次改动的核心）', () => {
	it('5MB 的 PDF、正文只有 20 字节：不再被包络闸门误拦', async () => {
		const pdf = fakePdf('huge.pdf', 5 * 1024 * 1024);
		const content = '短正文，只有二十来个字节。\n';
		const read = createDocReader(dir, stubRun(content));

		const result = await read({ path: pdf });

		// 改动前：stat.size 是 5MB > 30 × 48KB（1.44MB）→ 直接报「至少需要 N 块」
		expect(result).toEqual({ text: content });
	});

	it('按类型判错误：文件名带 PDF 的普通读失败仍报「不是可读文件」', async () => {
		// 回归：过去靠 `message.includes('PDF')` 分类，`REPORT.PDF` 的 ENOENT 会被原样吐出
		const missing = path.join(dir, 'REPORT.PDF');
		const read = createDocReader(dir);
		expect(await read({ path: missing })).toEqual({ error: `不是可读文件：${missing}` });
	});

	it('提取后 2MB：不再被「块数 × 单块」包络拦（超了只是问一次确认，见 runReview）', async () => {
		const pdf = fakePdf('huge.pdf', 1024);
		const big = 'x'.repeat(2 * 1024 * 1024);
		const read = createDocReader(dir, stubRun(big));

		const result = await read({ path: pdf });

		expect('text' in result && result.text.length).toBe(big.length);
	});

	it('提取失败（扫描件）：错误原样透出，不退化成「不是可读文件」', async () => {
		const pdf = fakePdf('scan.pdf', 1024);
		const read = createDocReader(dir, stubRun(''));

		const result = await read({ path: pdf });

		expect('error' in result ? result.error : '').toContain('OCR');
	});

	it('同一份 PDF 读两次只提取一次（缓存命中在提取之前判）', async () => {
		// 回归：`resolveDocFile` 过去在缓存键比对**之前**跑，PDF 每次都重起 pdftotext
		// （向导一趟读 2~3 次 + runReview 再提取一次），缓存只对纯文本有效。
		const pdf = fakePdf('cached.pdf', 1024);
		let runs = 0;
		const deps: ExtractDeps = {
			hasCommand: async () => true,
			run: async (_command, args) => {
				runs += 1;
				writeFileSync(args[args.length - 1], '正文\n', 'utf-8');
				return { stdout: '', stderr: '' };
			},
		};
		const read = createDocReader(dir, deps);

		expect(await read({ path: pdf })).toEqual({ text: '正文\n' });
		expect(await read({ path: pdf })).toEqual({ text: '正文\n' });
		expect(runs).toBe(1);
	});
});
