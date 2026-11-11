/**
 * doc-review / types — 纯类型与常量（无 IO、无 pi API）
 *
 * 阻塞级别、硬上限这类「决定正确性」的常量都在这里，不进配置（ADR-0078）。
 */

/** 参照源能力：digest 可带原文，technical-article 不接受 */
export type ReferenceMode = 'optional' | 'none';

/** config.json 里的类型注册表条目 */
export interface DocTypeConfig {
	id: string;
	label: string;
	/** 选择器里的一句话说明（适用/不适用） */
	description: string;
	reference: ReferenceMode;
}

/** 加载后的类型：注册表条目 + 已解析的 prompt 分节 */
export interface DocType extends DocTypeConfig {
	prompts: Map<string, string>;
}

/** prompt.md 的分节白名单 */
export const PROMPT_SECTIONS = ['rubric', 'plan', 'chunk', 'synthesize', 'fix', 'summary'] as const;

/**
 * 阻塞级别：P0/P1 阻塞，P2/P3 只报告。
 * 注意：`/review` 现有实现把 P0/P1/**P2** 都算阻塞（review/index.ts:671），
 * doc-review 刻意不照搬——文稿的 P2（结构、表达）无法穷尽，照搬会跑满轮次失败退出（ADR-0079）。
 */
export const BLOCKING_LEVELS = ['P0', 'P1'] as const;
export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

/**
 * 单块硬上限：跟随内置 `read` 工具的 2000 行 / 50KB（pi 内核常量，插件查不到，故在此写死）。
 * 48KB 留 2KB 余量；超限的块会被 `read` **静默截断**，那正是「内容被丢掉却看起来成功」。
 */
export const HARD_MAX_LINES = 2000;
export const HARD_MAX_BYTES = 48 * 1024;
/**
 * 单次读入内存的硬上限（超出直接拒绝，不是「确认」能放行的）。
 *
 * 为什么与 `HARD_MAX_BYTES × maxChunks` 分开：后者是**默认包络**，超了只是「块数变多、时间变长」，
 * 用户确认即可继续（10MB 纯文本 ≈ 214 块，属正常诉求）；而这里是内存保护——1GB 的日志读进字符串
 * 会直接把进程拖垮，确认按钮救不了。
 */
export const READ_HARD_CAP_BYTES = 64 * 1024 * 1024;

/** 分块策略 */
export type ChunkStrategy = 'equal' | 'headings' | 'agent';
export const CHUNK_STRATEGIES: readonly ChunkStrategy[] = ['headings', 'equal', 'agent'];

export interface Chunk {
	/** 1-based 块序 */
	index: number;
	/** 1-based 起止行（含） */
	start: number;
	end: number;
	/** 展示用标签（标题路径或「均分 i/n」） */
	label: string;
}

export interface ChunkPlan {
	strategy: ChunkStrategy;
	chunks: Chunk[];
	totalLines: number;
	/** agent 策略失败后降级时的说明（必须对用户可见） */
	degradedFrom?: ChunkStrategy;
	/** 计划生成期的说明（如「小节过多，已合并相邻小节」），必须透传到报告 */
	notes?: string[];
}

export interface PlanLimits {
	maxLines: number;
	maxBytes: number;
	maxChunks: number;
}

export interface Finding {
	priority: Priority;
	/** 1-based 行号；缺位置时为 undefined */
	line?: number;
	/** markdown 章节锚点，如 §2.3 */
	anchor?: string;
	problem: string;
	suggestion?: string;
	raw: string;
}

export interface PlusPoint {
	line?: number;
	anchor?: string;
	text: string;
	raw: string;
}

export interface DimensionRating {
	dimension: string;
	level: '强' | '中' | '弱';
	note: string;
}

export interface ParsedReview {
	findings: Finding[];
	plus: PlusPoint[];
	ratings: DimensionRating[];
	/** 跨块备注（仅记录，不计入阻塞） */
	crossNotes: string[];
	/** 无位置、故不计入阻塞计数的发现 */
	unlocated: Finding[];
}

/** 配置面：只有影响「成本与体验」的键（ADR-0078） */
export interface DocReviewConfig {
	splitThresholdChars: number;
	defaultStrategy: ChunkStrategy;
	maxChunks: number;
}

export const CONFIG_DEFAULTS: DocReviewConfig = {
	splitThresholdChars: 8000,
	defaultStrategy: 'headings',
	maxChunks: 30,
};

/** clamp 的安全区间（配置非法时回落，绝不 throw） */
export const CONFIG_BOUNDS = {
	splitThresholdChars: { min: 500, max: 200_000 },
	maxChunks: { min: 1, max: 100 },
} as const;

export const LOOP_MAX_PASSES = 10;
