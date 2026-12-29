/**
 * doc-review / extract — 把非文本文稿（目前是 PDF）提取成文本，再进入评审。
 *
 * 为什么必须有这一层：**保护性判断必须作用在「实际要评审的内容」上，而不是磁盘文件大小上。**
 * 实测同一批 PDF：1.28MB 的 PDF 提取出 5,349 字节 / 133 行；8.60MB 的提取出 13,079 字节 / 391 行
 * （体积几乎全是字体与图片）。按磁盘字节判「超出块数包络」会把一篇 13KB 的文章挡在门外。
 *
 * 两条失败模式都不静默：
 *  - 提取工具缺失 → 明确给出安装命令；
 *  - 提取失败 / 输出为空（扫描件、纯图片 PDF）→ 明确报出原因，不退回二进制乱码。
 *
 * 提取结果落到会话目录（`tmp/.doc-review/<session>/extracted/`），文件名由「源文件名 + 源路径短哈希」
 * 决定 → 同一份 PDF 重复提取是幂等的，行号也稳定（报告里的 `L<n>` 指向这个文本文件），
 * 而 `a/report.pdf` 与 `b/report.pdf` 不会落到同一个文件上互相覆盖。
 */

import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '@zenone/pi-logger';
import { ensureSessionDir } from './snapshots.js';

const log = createLogger('doc-review');

const execFile = promisify(execFileCallback);

/** 提取超时：pdftotext 对本机 8.6MB 的 PDF 只要 68ms，60s 是防止异常文件的兜底 */
const EXTRACT_TIMEOUT_MS = 60_000;
const PDF_MAGIC = '%PDF-';

export interface ExtractDeps {
	/** 判断命令是否可用（默认 `command -v` 的等价实现） */
	hasCommand?: (command: string) => Promise<boolean>;
	/** 执行外部命令（默认 `execFile`，注入以便测试） */
	run?: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
}

/**
 * 提取类失败的标识。调用方按 `code` 分支呈现（缺工具 / 提取失败 / 无可提取文本），
 * 不去猜错误文案——文件名里带 `PDF` 的 EACCES 不该被当成提取错误原样吐出。
 */
export type ExtractErrorCode = 'extract-missing-tool' | 'extract-failed' | 'extract-empty';

export class ExtractError extends Error {
	readonly code: ExtractErrorCode;

	constructor(code: ExtractErrorCode, message: string) {
		super(message);
		this.name = 'ExtractError';
		this.code = code;
	}
}

/** 按魔数判断（不看扩展名：`.pdf` 也可能是别的东西，反过来也有无扩展名的 PDF） */
export async function isPdf(file: string): Promise<boolean> {
	const handle = await fs.open(file, 'r');
	try {
		const head = Buffer.alloc(PDF_MAGIC.length);
		const { bytesRead } = await handle.read(head, 0, PDF_MAGIC.length, 0);
		return bytesRead === PDF_MAGIC.length && head.toString('latin1') === PDF_MAGIC;
	} finally {
		await handle.close();
	}
}

/**
 * 提取结果的落点：`<源文件名>-<源路径短哈希>.txt`。
 *
 * 为什么带哈希：只按 basename 命名时 `a/report.pdf` 与 `b/report.pdf` 都落到 `report.txt`，
 * 同一会话里先后评审这两份文稿，后一次提取会覆盖前一次 —— 报告里的行号、快照与后续轮次
 * 就会对着**另一份**正文。路径相同则哈希相同，重复提取仍是同一个文件（幂等、行号稳定）。
 */
export function extractedPathFor(originalPath: string, dir: string): string {
	const base = path
		.basename(originalPath)
		.replace(/\.pdf$/i, '')
		.replace(/[\\/\u0000]/g, '_')
		.replace(/^\.+/, '');
	const digest = createHash('sha1').update(path.resolve(originalPath)).digest('hex').slice(0, 8);
	return path.join(dir, 'extracted', `${base || 'document'}-${digest}.txt`);
}

async function defaultHasCommand(command: string): Promise<boolean> {
	// 不用 shell（避免注入）；直接尝试执行 `-h`，能跑起来就说明可用
	try {
		await execFile(command, ['-v'], { timeout: 5_000 });
		return true;
	} catch (error) {
		// pdftotext -v 以非 0 退出但仍打印版本；只有 ENOENT 才代表没装
		const code = (error as NodeJS.ErrnoException).code;
		return code !== 'ENOENT';
	}
}

async function defaultRun(
	command: string,
	args: string[],
): Promise<{ stdout: string; stderr: string }> {
	const { stdout, stderr } = await execFile(command, args, {
		timeout: EXTRACT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { stdout, stderr };
}

/**
 * 提取 PDF 正文。失败一律抛错（由调用方转成用户可见的拒绝文案），不返回空串。
 */
export async function extractPdfText(
	originalPath: string,
	dir: string,
	deps: ExtractDeps = {},
): Promise<{ path: string; chars: number; lines: number }> {
	const hasCommand = deps.hasCommand ?? defaultHasCommand;
	const run = deps.run ?? defaultRun;
	if (!(await hasCommand('pdftotext'))) {
		throw new ExtractError(
			'extract-missing-tool',
			'未安装 pdftotext，无法提取 PDF 文本（macOS: brew install poppler；Debian/Ubuntu: apt install poppler-utils）',
		);
	}

	const outPath = extractedPathFor(originalPath, dir);
	// 会话目录先自忽略（ADR-0080）：向导在**目标屏**就会提取 PDF，早于 `runReview` 的
	// `writeSnapshot`。只建 `extracted/` 会让提取稿在用户取消后以未跟踪文件留在仓库里。
	await ensureSessionDir(dir);
	await fs.mkdir(path.dirname(outPath), { recursive: true });
	// `-layout` 保留原版面的换行与缩进，行号才与读者看到的段落对得上
	try {
		await run('pdftotext', ['-layout', originalPath, outPath]);
	} catch (error) {
		// 边界：外部命令的原始报错对用户没有意义（含整段 command line），带上文件与首行原因重抛
		const detail = error instanceof Error ? error.message : String(error);
		throw new ExtractError(
			'extract-failed',
			`PDF 提取失败：${originalPath}（${detail.split('\n')[0]}）`,
		);
	}

	const text = await fs.readFile(outPath, 'utf-8');
	const chars = text.length;
	const lines = text.split('\n').length;
	if (text.trim() === '') {
		await fs.rm(outPath, { force: true });
		throw new ExtractError(
			'extract-empty',
			`PDF 里没有可提取的文本：${originalPath}（可能是扫描件/纯图片，需要 OCR 后再评审）`,
		);
	}
	log.info(
		'extracted pdf text: %s → %s (%d chars, %d lines)',
		originalPath,
		outPath,
		chars,
		lines,
	);
	return { path: outPath, chars, lines };
}

export interface ResolvedDoc {
	/** 真正要被评审的文件（PDF 会被换成提取出来的 .txt） */
	path: string;
	/** 原始文件（发生提取时才有），用于提示与报告溯源 */
	extractedFrom?: string;
}

/**
 * 把「用户选的路径」解析成「评审对象」：PDF → 提取成文本，其它原样返回。
 *
 * 调用点有三处（目标屏、向导读文稿、`runReview`），必须都走这里，否则会出现
 * 「向导按提取后的内容判断、评审时又去读原始 PDF」这种口径不一致。
 */
export async function resolveDocFile(
	file: string,
	dir: string,
	deps: ExtractDeps = {},
): Promise<ResolvedDoc> {
	if (!(await isPdf(file))) return { path: file };
	await extractPdfText(file, dir, deps);
	return { path: extractedPathFor(file, dir), extractedFrom: file };
}
