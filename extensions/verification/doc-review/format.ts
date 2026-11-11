/**
 * doc-review / format — 文稿「实际能力」探测（纯函数，无 IO）
 *
 * 为什么要它：分块策略是**能力受限**的选项，不是口味问题。
 *  - 「按 markdown 标题分」只对真有可用标题的文稿成立；对 PDF 转来的文本、纯文本、日志
 *    它只能退化成按行硬切（且用户会以为自己在按章节评审）。
 *  - 二进制（PDF/图片/压缩包）根本不该进评审：`readFile(path,'utf-8')` 会把它们变成一堆
 *    替换字符 + 二进制流，评审结果是噪声。实测：14.5MB 的 PDF 被当成 7.7M 字符的「文本」，
 *    切出 297 块、跑了 3 分钟、产出的报告全是幻觉。
 *
 * 所以先探测能力，再按能力渲染选项（见 `strategiesFor`）。超包络的文稿**不是拒绝**：
 * `runReview` 会问一次并把本次块数上限抬到 `minChunks`（见 `largeDocPrompt`）。
 */

import { estimateMinChunksIn, findHeadings, pickHeadingLevel, usableHeadings } from './chunking.js';
import {
	CHUNK_STRATEGIES,
	HARD_MAX_BYTES,
	READ_HARD_CAP_BYTES,
	type ChunkStrategy,
} from './types.js';

export type DocFormat = 'markdown' | 'plain' | 'binary';

export interface DocCapabilities {
	format: DocFormat;
	/** 有可用标题层（≥2 个同级标题），「按标题分」才有意义 */
	hasHeadings: boolean;
	totalLines: number;
	totalBytes: number;
	/** 受硬上限约束时，至少要切这么多块才不超限（按行装箱估算，与实际切分口径一致） */
	minChunks: number;
	/** 存在超单块字节上限的**单行**（1-based 行号）：按行切分无法解决，整篇不可评 */
	oversizedLine?: number;
}

/** 二进制判定：控制字符比例上限（排除 \t \n \r），PDF 流远超此值 */
const CONTROL_CHAR_RATIO = 0.005;
/** 只看开头这么多字符就够判定（大文件不必全扫） */
const SAMPLE_CHARS = 8192;

/**
 * ANSI CSI 序列（`ESC [ 参数 字母`）。彩色日志 / 进度条输出的常见形态，算控制字符占比前必须先剥掉。
 * 不剥的话一行 `ESC[32mINFO ESC[0m request ok in ESC[33m12ms ESC[0m` 就有 4 个 ESC（~11%），
 * 200 行同款日志会被判成二进制，还建议用户拿 markitdown 去「转换」一个本来就正常的文本。
 * （此处用文字 `ESC` 而不是转义字面量：`doc-review-key-contract` 禁止命令层出现转义字符写法。）
 */
const ANSI_CSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * 文件魔数：命中即二进制（不必看内容比例）。
 *
 * 只收**能通过 UTF-8 解码存活**的前缀：调用方传进来的是 `readFile(path,'utf-8')` 解出的字符串，
 * PNG（`0x89`）与 JPEG（`0xFF 0xD8 0xFF`）的首字节会被替换成 `U+FFFD`，永远不可能以原始字节出现在开头。
 * 这两类靠下面的 NUL / 控制字符比例判定（实测均能命中），不要在这里写「看起来有保护」的死常量。
 */
const BINARY_MAGIC = ['%PDF-', 'PK\u0003\u0004', 'GIF8'];

/**
 * 二进制判定（只看字节特征，不判「有没有标题」）。
 *
 * 单独导出是因为调用方有两种诉求：① `detectFormat` 还要顺带判 markdown / plain；
 * ② 参照源（`--source` / 原文路径）只需要回答「模型能不能 grep 它」，而且往往只读开头一段样本——
 * 对几 MB 的原文算标题层纯属浪费。两条路径必须用**同一套**字节判定，否则同一种文件
 * 在「评审对象」与「参照源」上会得到相反结论。
 */
export function looksBinary(text: string): boolean {
	if (text.length === 0) return false;
	if (BINARY_MAGIC.some((magic) => text.startsWith(magic))) return true;

	const sample = text.slice(0, SAMPLE_CHARS);
	if (sample.includes('\u0000')) return true;

	// 控制字符占比在**剥掉 ANSI CSI 之后**算（见 ANSI_CSI）：ESC 属于控制字符，但它不说明这是二进制
	const stripped = sample.replace(ANSI_CSI, '');
	let control = 0;
	for (const char of stripped) {
		const code = char.codePointAt(0) ?? 0;
		// `\f` 是文本：`pdftotext` 用换页符分页（实测提取稿以 `...source\n\f` 结尾）——
		// 把换页符算成「二进制证据」会让提取成功的 PDF 反过来被判成二进制，参照源直接进不来。
		if (code < 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12) control += 1;
	}
	return stripped.length > 0 && control / stripped.length > CONTROL_CHAR_RATIO;
}

/**
 * 判定文稿是不是可当文本评审的东西。
 * `lines` 可传已拆好的行（`inspectDoc` 对同一份全文只拆一次）。
 */
export function detectFormat(text: string, lines?: readonly string[]): DocFormat {
	if (text.length === 0) return 'plain';
	if (looksBinary(text)) return 'binary';

	return pickHeadingLevel(findHeadings(text, lines)) === null ? 'plain' : 'markdown';
}

export function inspectDoc(text: string): DocCapabilities {
	const totalBytes = Buffer.byteLength(text, 'utf8');
	// 全文**只拆一次**：最大可以是 READ_HARD_CAP_BYTES（64MB / 33M 行），
	// 每个辅助函数各拆一次实测 4.2s 同步阻塞 + 1.9GB RSS，而这一步跑在向导第一屏前的 TUI 主线程上。
	const lines = text.split('\n');
	const totalLines = lines.length;
	const estimate = estimateMinChunksIn(lines);
	const minChunks = Math.max(1, estimate.chunks);
	const format = detectFormat(text, lines);
	// 标题不只来自 `#`：PDF 提取文本没有 markdown 标题，但章节编号行可用（`01 概述` …）
	const usable = usableHeadings(text, lines);
	return {
		format,
		hasHeadings: usable !== null,
		totalLines,
		totalBytes,
		minChunks,
		oversizedLine: estimate.oversizedLine,
	};
}

/**
 * 本次文稿可用的分块策略：**按能力渲染**，不是把三选项全摆出来再让用户试错。
 * 没有可用标题就不提供「按标题分」——那选项在纯文本上只会退化成按行硬切。
 */
export function strategiesFor(caps: DocCapabilities): ChunkStrategy[] {
	return CHUNK_STRATEGIES.filter((strategy) => strategy !== 'headings' || caps.hasHeadings);
}

/** 不提供「按标题分」的原因（渲染在策略屏下方，让用户知道少了什么、为什么） */
export function strategyNotice(caps: DocCapabilities): string {
	if (caps.hasHeadings) return '';
	return '本文没有可用的标题（既无 markdown `#`，也没有连续的章节编号）：「按标题分」不可选，只能均分或交给 Agent 语义切分';
}

/**
 * 策略屏预高亮哪一项：**本屏已确定的值** > 上次记住的默认值 > 第一个可用项。
 *
 * 回退到本屏时若只高亮默认值，用户看着上方 `分块：Agent 自主分` 直接回车，
 * 就会把自己的选择静默换成配置默认（tui-interaction-patterns 3.5：本屏自己的值保留用于预填）。
 */
export function preferredStrategy(
	available: readonly ChunkStrategy[],
	initial: ChunkStrategy | undefined,
	fallback: ChunkStrategy,
): ChunkStrategy {
	return (
		[initial, fallback].find(
			(strategy): strategy is ChunkStrategy =>
				strategy !== undefined && available.includes(strategy),
		) ?? available[0]
	);
}

/**
 * 不是文本 → 明确拒绝，并给出可执行的一步（不做静默降级）。
 * PDF 不在「请先转换」之列：它由 `extract.ts` 自动提取（`pdftotext`），让用户白跑一次转换是误导。
 *
 * `role` 区分被拒的是「评审对象」还是「参照源」：后者是模型要 grep 的原文，拒绝理由相同但文案要指向它。
 */
export function binaryRejection(path: string, role = ''): string {
	return `${role}不是文本文件：${path}（检测到二进制内容）。doc-review 只读文本：PDF 会自动提取文本、无需手动转换；图片 / 压缩包 / Office 文档请先转换：uvx markitdown "${path}" > doc.md`;
}

/**
 * 超出内存硬上限（`READ_HARD_CAP_BYTES`）→ 直接拒绝。这条不能靠确认放行，见该常量注释。
 */
export function readCapRejection(sizeBytes: number): string {
	const mb = (sizeBytes / 1024 / 1024).toFixed(1);
	const capMb = (READ_HARD_CAP_BYTES / 1024 / 1024).toFixed(0);
	return `文稿 ${mb}MB 超过单次读入上限 ${capMb}MB：请先拆分或抽样后再评审`;
}

/**
 * 超出「块数 × 单块上限」默认包络 → **不是拒绝**，是要一次确认（超过默认上限跑得更久）。
 *
 * 为什么从「拒绝」改成「确认」：10MB 纯文本约 214 块，是正常诉求而非错误；真正评不动的是
 * 单行超 48KB（`oversizedLine`，按行切分救不了）与超内存硬上限，那两条仍然硬拒。
 */
export function largeDocPrompt(caps: DocCapabilities, maxChunks: number): string {
	const perChunkKb = (HARD_MAX_BYTES / 1024).toFixed(0);
	const mb = (caps.totalBytes / 1024 / 1024).toFixed(1);
	return `文稿 ${mb}MB / ${caps.totalLines} 行，需约 ${caps.minChunks} 块（默认上限 ${maxChunks} 块 × ${perChunkKb}KB）。本次把上限提到 ${caps.minChunks} 块再评审？耗时与花费随块数增加`;
}

/** 单行超单块上限 → 明确拒绝：按行切分无法解决，只能先拆行 */
export function oversizedLineRejection(caps: DocCapabilities): string {
	const perChunkKb = (HARD_MAX_BYTES / 1024).toFixed(0);
	return `文稿第 ${caps.oversizedLine} 行本身超过 ${perChunkKb}KB 单块上限，按行切分无法解决。请先拆分该行后重试`;
}
