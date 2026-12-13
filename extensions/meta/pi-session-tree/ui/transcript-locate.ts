/**
 * transcript 定位（块级近似）
 *
 * 背景：Pi 没有给扩展开放「控制全屏 transcript 滚动位置」的接口
 * （`ExtensionUIContext` 无相关方法，官方 issue earendil-works/pi#11914 被 `no-action` 关闭），
 * 但内部能力存在，社区实现（pi-timeline / pi-session-history-sidebar）统一走
 * 「探一次私有 ScrollView 句柄 → 之后全用公开 API」这条路。这里沿用同一取舍：
 *
 *   - 私有面收敛到一处：`probeTranscript()` 的三段探测（`getPrimaryScrollView()` /
 *     `currentLayout.primaryScrollView` / `layoutRoot` 遍历），每段都 try-catch，
 *     失败返回失败原因而不是抛错（面板据此给用户一行可读提示）。
 *   - 其余全公开：`ScrollView.render(width)`（返回**全量**内容行，不是视口）、
 *     `scrollTop` / `viewportHeight` / `updateLayout` / `scrollTo(row, {disableFollow})`。
 *
 * 定位粒度是「消息块」而非「树节点」：Pi 只给两类组件首行打 OSC 133 块标记
 * （`\x1b]133;A`）——用户消息、**不带工具调用**的 assistant 正文
 * （`user-message.js:4`、`assistant-message.js:4,70-80`，即原生 ctrl+shift+↑/↓ 跳的东西）。
 * 工具块 / compaction / 设置类节点没有标记，只能落到它们所属那块的开头，
 * 所以 `j` 是「大体位置」而不是「精确到行」。
 */

import { createLogger } from '@zenone/pi-logger';

const log = createLogger('pi-session-tree');

/** OSC 133 块起始标记（终端 shell 集成的「新提示符」序列，Pi 复用它标消息块首行） */
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;

/** 探针失败原因（面板翻译成用户可读提示） */
export type LocateFailure = 'not-fullscreen' | 'no-transcript';

/**
 * 结构化的 ScrollView 子集：故意不做 instanceof / 深路径 import，
 * 打包与虚拟模块下的类身份未必一致，只按形状认。
 */
interface ScrollViewLike {
	readonly primary?: boolean;
	readonly scrollTop: number;
	readonly viewportHeight?: number;
	render(width: number): readonly string[];
	scrollTo(row: number, options?: { disableFollow?: boolean }): void;
	updateLayout?(contentHeight: number, viewportHeight: number, requestRender: () => void): void;
}

export interface TranscriptHandle {
	view: ScrollViewLike;
	columns: number;
}

export interface LocatePlan {
	/** 目标行（内容坐标系，非屏幕行） */
	row: number;
	/** block = 序号对齐（精确到块首）；text = 正文兜底匹配（近似） */
	via: 'block' | 'text';
	/** 命中的块序号，-1 = 没落进任何块（兜底到文本行本身） */
	blockIndex: number;
}

// ═══ 探针 ══════════════════════════════════════════════════════════

function isScrollViewLike(value: unknown): value is ScrollViewLike {
	const candidate = value as Partial<ScrollViewLike> | undefined;
	return (
		!!candidate &&
		typeof candidate.render === 'function' &&
		typeof candidate.scrollTo === 'function' &&
		typeof candidate.scrollTop === 'number'
	);
}

/** 深度有限遍历子树，找 `primary === true` 的 ScrollView（Pi 的 transcript 就是它） */
function findPrimaryScrollView(root: unknown, depth = 0): ScrollViewLike | undefined {
	if (!root || depth > 16) return undefined;
	const node = root as { primary?: boolean; children?: unknown[] };
	if (isScrollViewLike(root) && node.primary === true) return root as ScrollViewLike;
	if (!Array.isArray(node.children)) return undefined;
	for (const child of node.children) {
		const found = findPrimaryScrollView(child, depth + 1);
		if (found) return found;
	}
	return undefined;
}

/**
 * 拿到 transcript 的 ScrollView。
 *
 * 三段探测按「最可能成功」排序：Pi 内部自己就是用 `getPrimaryScrollView()` 做
 * ctrl+shift+↑/↓ 跳转的，只是没进公开类型；布局帧与布局根是版本差异时的兜底。
 */
export function probeTranscript(tui: unknown): TranscriptHandle | LocateFailure {
	const renderer = tui as {
		mode?: string;
		terminal?: { columns?: number };
		getPrimaryScrollView?: () => unknown;
		currentLayout?: { primaryScrollView?: unknown };
		layoutRoot?: unknown;
	};
	// regular 模式 transcript 在终端 scrollback 里，程序无法控制（docs/usage.md:86）
	if (!renderer || renderer.mode !== 'fullscreen') return 'not-fullscreen';

	const probes: Array<() => unknown> = [
		() => renderer.getPrimaryScrollView?.(),
		() => renderer.currentLayout?.primaryScrollView,
		() => findPrimaryScrollView(renderer.layoutRoot),
		() => findPrimaryScrollView(tui),
	];
	for (const probe of probes) {
		try {
			const candidate = probe();
			if (isScrollViewLike(candidate)) {
				return { view: candidate, columns: renderer.terminal?.columns ?? 80 };
			}
		} catch {
			// 版本差异（字段改名/移除）：当没这个探测，继续下一个
		}
	}
	return 'no-transcript';
}

// ═══ 行与块 ════════════════════════════════════════════════════════

/** 全量内容行。`ScrollView.render(width)` 返回整份文档（scroll-view.js:186-190），不是视口。 */
export function transcriptLines(handle: TranscriptHandle): string[] {
	try {
		return [...handle.view.render(handle.columns)];
	} catch {
		return [];
	}
}

/** 块首行行号 */
export function markerRows(lines: readonly string[]): number[] {
	const rows: number[] = [];
	for (let row = 0; row < lines.length; row++) {
		if (OSC133_PROMPT_START.test(lines[row] ?? '')) rows.push(row);
	}
	return rows;
}

function textOf(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
		.map((part: any) => part.text as string)
		.join('');
}

function hasToolCall(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((part: any) => part?.type === 'toolCall');
}

/**
 * 该条目在 transcript 里是否占一个「块」（与 Pi 打 OSC 133 的条件一一对应）。
 *
 * 空文本用户消息不渲染（Pi: `if (textContent)`），带工具调用的 assistant 不块标记，
 * toolResult 挂在工具块里 —— 三者都不算块，这是序号对齐能成立的前提。
 */
export function isLandmarkEntry(entry: any): boolean {
	if (entry?.type !== 'message') return false;
	const message = entry.message;
	if (message?.role === 'user') return textOf(message.content).trim().length > 0;
	if (message?.role === 'assistant') return !hasToolCall(message.content);
	return false;
}

/** 归一化：抹掉 OSC/CSI 转义与空白，用于正文兜底匹配 */
function normalize(line: string): string {
	return line
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
		.replace(/\s+/g, '');
}

/** 正文兜底：找首行含正文前缀的行号（渲染会重排 markdown，只求「大体位置」） */
function findRowByText(lines: readonly string[], text: string | undefined): number | undefined {
	const needle = normalize(text ?? '').slice(0, 16);
	if (!needle) return undefined;
	for (let row = 0; row < lines.length; row++) {
		if (normalize(lines[row] ?? '').includes(needle)) return row;
	}
	return undefined;
}

// ═══ 规划 ══════════════════════════════════════════════════════════

/**
 * 节点 → 目标行。
 *
 * ① 序号对齐（精确）：会话侧块数 == 渲染侧块数时，节点所属块 = 它前面（含自身）的块计数 - 1，
 *    「向上取整」到该块开头 —— 工具块因此落到它所属那轮的消息块。
 * ② 正文兜底（近似）：块数对不上（流式中、技能块、别的扩展改了渲染）时按正文找行再向上取整。
 *
 * `entryIndex` = 节点在当前上下文条目里的下标；<0 表示没被渲染（压缩前 / 设置类）。
 */
export function planLocate(params: {
	lines: readonly string[];
	markers: readonly number[];
	contextEntries: readonly any[];
	entryIndex: number;
	fallbackText?: string;
}): LocatePlan | undefined {
	const { lines, markers, contextEntries, entryIndex, fallbackText } = params;

	if (markers.length > 0 && entryIndex >= 0) {
		const landmarkIndices: number[] = [];
		for (let i = 0; i < contextEntries.length; i++) {
			if (isLandmarkEntry(contextEntries[i])) landmarkIndices.push(i);
		}
		if (landmarkIndices.length === markers.length) {
			let ordinal = 0;
			for (const index of landmarkIndices) if (index <= entryIndex) ordinal++;
			const blockIndex = Math.max(0, ordinal - 1);
			const row = markers[blockIndex];
			if (row !== undefined) return { row, via: 'block', blockIndex };
		} else {
			log.info(
				'locate: block count mismatch (entries=%d rendered=%d) → text fallback',
				landmarkIndices.length,
				markers.length,
			);
		}
	}

	const found = findRowByText(lines, fallbackText);
	if (found === undefined) return undefined;
	let blockIndex = -1;
	for (let i = 0; i < markers.length; i++) {
		const marker = markers[i];
		if (marker !== undefined && marker <= found) blockIndex = i;
	}
	return { row: blockIndex >= 0 ? markers[blockIndex]! : found, via: 'text', blockIndex };
}

/**
 * 滚过去。先补一次布局状态（`scrollTo` 会按旧的 contentHeight 夹边界，
 * 内容刚变长时目标会被夹到旧最大值上，表现为「有时定位不准」），
 * 再顶对齐到目标行（与 Pi 原生 previousPrompt 的顶对齐语义一致）。
 */
export function applyLocate(
	handle: TranscriptHandle,
	plan: LocatePlan,
	options: { contentHeight: number; requestRender: () => void },
): void {
	const { view } = handle;
	try {
		const viewportHeight = view.viewportHeight ?? 0;
		if (viewportHeight > 0 && typeof view.updateLayout === 'function') {
			view.updateLayout(options.contentHeight, viewportHeight, options.requestRender);
		}
	} catch {
		// 版本差异：当作没有布局状态，照常滚（最坏情况是夹到旧边界）
	}
	view.scrollTo(plan.row, { disableFollow: true });
}
