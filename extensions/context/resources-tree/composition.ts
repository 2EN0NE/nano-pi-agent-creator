/**
 * Prompt 组成分析（ADR-0124）。
 *
 * 结构与文本一律来自请求侧 transcript 的 system 消息（D2）：
 * pi 把 prompt 拆成具名 section 存进 `role:"system"` 消息，`getCurrentSystemMessage`
 * 负责按序重放（后者按名替换、`null` 删除）。
 *
 * 外部追加（D4）：把每个 section 的**原文**在请求文本里按顺序定位（精确 `indexOf`，
 * 不是标签搜索——本仓 AGENTS.md 自带 `<project_instructions>` 之类的示例文本，按标签找会切碎），
 * 未被覆盖的空隙即追加区域，再按空白块切分、按"唯一命中"归因（D6）。
 *
 * 本模块是纯函数，不碰 pi runtime，便于 headless 断言。
 */
import { getCurrentSystemMessage, getSystemMessageText } from '@earendil-works/pi-ai';

/** 一段具名 section（或一个上下文文件）的计量结果。 */
export interface TokenSlice {
	name: string;
	chars: number;
	tokens: number;
}

/** 上下文文件行（`project_context` 的拆解）。 */
export interface FileSlice {
	path: string;
	chars: number;
	tokens: number;
}

/** 一个可归因来源（注册了工具或命令的扩展）。 */
export interface AttributionSource {
	id: string;
	label: string;
	names: readonly string[];
	/** 绝对路径形式的来源证据（可选）。 */
	path?: string;
}

/** 一块（或一组）外部追加。 */
export interface AdditionSlice {
	label: string;
	blocks: number;
	tokens: number;
}

/** 一次请求的静态区剖面。 */
export interface CompositionSnapshot {
	/** 是否拿到了结构（拿不到时 UI 显示 `—`，不显示 0）。 */
	available: boolean;
	sections: TokenSlice[];
	files: FileSlice[];
	/** 全部 section 的 token 估算（不含工具声明）。 */
	tokens: number;
	/** 工具声明数；`toolsAdded` 缺失/改名时为 null（D2 的降级位）。 */
	toolCount: number | null;
	/** 工具声明的 token 估算；与 toolCount 同生共死。 */
	toolTokens: number | null;
	/** 外部追加（已按来源聚合）；`additionsAvailable:false` 时恒为空。 */
	additions: AdditionSlice[];
	/** 去重后的来源数：未归因的块整体算 1（D6）。 */
	additionSources: number;
	/** section 是否都能在请求文本里定位（定位不到就不猜追加，D5 的整段接管前置）。 */
	additionsAvailable: boolean;
	/** forced 分级（D5）：none / markers（可定位）/ opaque（整段不可定位，不归因）。 */
	forced: ForcedMode;
	/** 结构里有、但请求文本里定位不到的 section（被整段接管替换掉）。 */
	droppedSections: string[];
	/** 能在请求文本里定位到的 section 数（含空 section；用来区分"整段替换"与"部分替换"）。 */
	locatedCount: number;
	/** 请求侧文本自身的 token 估算（opaque 时折叠行用它，因为结构已不代表请求）。 */
	requestTokens: number | null;
	/** 对话历史条数（不含 system 消息）。 */
	historyCount: number;
	/** 对话历史的 token 估算（不含 system 消息）。 */
	historyTokens: number;
}

/** forced 三级（ADR-0124 D5）。 */
export type ForcedMode = 'none' | 'markers' | 'opaque';

/** 归因失败时的聚合标签。 */
export const UNATTRIBUTED = '?';

const MIN_NAME_LENGTH = 3;

/** 单一估算口径：chars/4，向上取整。仅用于跨轮对比，不作预算结算（D7）。 */
export function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/** `~340` / `~1k` / `~20.7k`：一律带 `~`，表示估算。 */
export function formatTokens(tokens: number): string {
	if (tokens < 1000) return `~${tokens}`;
	// 一位小数、去掉多余的 .0：~1k / ~3.5k / ~20.7k / ~26k
	return `~${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
}

/** 只有形状需要的上下文文件字段，避免与 scanner 的类型耦合。 */
interface ContextFileLike {
	path: string;
	content: string;
}

/** `analyzePromptComposition` 的可选输入。 */
export interface AnalyzeOptions {
	/**
	 * 请求侧真实 system 文本（`ctx.getSystemPrompt()`）。
	 * 只作为 **forced 判定与语料**：与 system 消息渲染出的文本不同即视为被接管，
	 * 此时它才是真正发给 provider 的 prompt（pi 会丢弃全部 system 消息）。
	 */
	requestPrompt?: string;
	/** 归因候选来源（工具/命令的来源名册）。 */
	sources?: readonly AttributionSource[];
}

const EMPTY: CompositionSnapshot = {
	available: false,
	sections: [],
	files: [],
	tokens: 0,
	toolCount: null,
	toolTokens: null,
	additions: [],
	additionSources: 0,
	additionsAvailable: false,
	forced: 'none',
	droppedSections: [],
	locatedCount: 0,
	requestTokens: null,
	historyCount: 0,
	historyTokens: 0,
};

/**
 * 从请求侧 transcript 算出静态区剖面。
 *
 * @param messages `context_with_system` 的 messages（含 system 消息）
 * @param contextFiles 上下文文件（仅供 `project_context` 拆文件行；缺失时该段只显示总量）
 * @param options 请求侧文本与归因名册；不给时只算静态区
 */
export function analyzePromptComposition(
	messages: readonly unknown[],
	contextFiles: readonly ContextFileLike[] | null,
	options: AnalyzeOptions = {},
): CompositionSnapshot {
	const system = getCurrentSystemMessage(messages as never);
	const rawSections = (system?.sections ?? {}) as Record<string, string | null>;
	// 没有 system 消息、或 sections 为空对象：结构不可用 → 不扫描、不归因、不给 ~k（D4）
	if (!system || Object.keys(rawSections).length === 0) return { ...EMPTY };

	const sections: TokenSlice[] = [];
	const bodies: string[] = [];
	let chars = 0;
	for (const [name, body] of Object.entries(rawSections)) {
		// `null` = 该 section 已被移除（pi 的删除语义），不是空串
		if (typeof body !== 'string') continue;
		const len = body.length;
		chars += len;
		sections.push({ name, chars: len, tokens: estimateTokens(len) });
		bodies.push(body);
	}

	const tools = Array.isArray(system.toolsAdded) ? system.toolsAdded : null;
	const toolCount = tools ? tools.length : null;
	const toolTokens = tools
		? estimateTokens(tools.reduce((sum, tool) => sum + JSON.stringify(tool).length, 0))
		: null;

	const files: FileSlice[] = sections.some((s) => s.name === 'project_context')
		? (contextFiles ?? []).map((file) => ({
				path: file.path,
				chars: file.content.length,
				tokens: estimateTokens(file.content.length),
			}))
		: [];

	// 请求侧真实文本：非 forced 时 = system 消息自身的 content + sections 渲染
	// （later system message 的 content 是 D1 定义的「外部追加」，只能从这里看到）；
	// forced 时 pi 会丢弃所有 system 消息、只发 `ctx.getSystemPrompt()` 的文本。
	const expected = renderSystemText(messages);
	const forcedText = options.requestPrompt;
	const isForced = forcedText !== undefined && forcedText !== expected;
	const corpus = isForced ? forcedText : expected;

	const analysis = analyzeAdditions(
		corpus,
		bodies,
		sections.map((s) => s.name),
		options.sources ?? [],
	);
	const { additions, additionSources, additionsAvailable } = analysis;
	const forced = classifyForced(corpus, expected, analysis.dropped);

	return {
		available: true,
		sections,
		files,
		tokens: estimateTokens(chars),
		toolCount,
		toolTokens,
		additions,
		additionSources,
		additionsAvailable,
		forced,
		droppedSections: analysis.dropped,
		locatedCount: analysis.located,
		requestTokens: estimateTokens(corpus.length),
		...analyzeHistory(messages),
	};
}

/** forced 分级（D5）：无请求文本 / 定位不全 / 与结构渲染逐字相同 / 其余。 */
function classifyForced(
	requestPrompt: string | undefined,
	rendered: string,
	dropped: readonly string[],
): ForcedMode {
	if (requestPrompt === undefined) return 'none';
	if (dropped.length > 0) return 'opaque';
	return requestPrompt === rendered ? 'none' : 'markers';
}

/**
 * 请求侧 system 文本：按 **transcript 顺序**逐条渲染再拼接。
 *
 * 不能用 `getSystemMessageText(getCurrentSystemMessage(...))`——它把所有 content 排在
 * 所有 sections 之前（那是 forced 头部投影的渲染口径），而 provider 实际按消息顺序拼：
 * 首条 system（sections）在前，later system message 的 content 追加在后（D1）。
 */
function renderSystemText(messages: readonly unknown[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if ((message as { role?: string })?.role !== 'system') continue;
		const text = getSystemMessageText(message as never);
		if (text.length > 0) parts.push(text);
	}
	return parts.join('\n\n');
}

/** 对话历史：条数与字符量（不含 system 消息，那部分已由结构承担）。 */
function analyzeHistory(messages: readonly unknown[]): {
	historyCount: number;
	historyTokens: number;
} {
	let count = 0;
	let chars = 0;
	for (const message of messages) {
		const role = (message as { role?: string })?.role;
		if (!role || role === 'system') continue;
		count += 1;
		chars += messageChars(message);
	}
	return { historyCount: count, historyTokens: estimateTokens(chars) };
}

/** 一条消息的可见字符数；数组内容只数 `text` 块（图片等无语义字符）。 */
function messageChars(message: unknown): number {
	const content = (message as { content?: unknown })?.content;
	if (typeof content === 'string') return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const part of content) {
		const text = (part as { text?: unknown })?.text;
		if (typeof text === 'string') chars += text.length;
	}
	return chars;
}

/** 未被任何 section 覆盖的区域 = 追加区域；块按空行切分（D4）。 */
function analyzeAdditions(
	requestPrompt: string | undefined,
	bodies: readonly string[],
	sectionNames: readonly string[],
	sources: readonly AttributionSource[],
): {
	additions: AdditionSlice[];
	additionSources: number;
	additionsAvailable: boolean;
	dropped: string[];
	located: number;
} {
	if (requestPrompt === undefined) {
		return {
			additions: [],
			additionSources: 0,
			additionsAvailable: false,
			dropped: [],
			located: 0,
		};
	}

	const spans: Span[] = [];
	const missing: number[] = [];
	let cursor = 0;
	bodies.forEach((body, index) => {
		if (body.length === 0) return;
		const at = requestPrompt.indexOf(body, cursor);
		if (at < 0) {
			missing.push(index);
			return;
		}
		spans.push({ start: at, end: at + body.length });
		cursor = at + body.length;
	});

	// D4 的回退分支：原文匹配不到时按「行首闭合标签 + fence-aware」扫描。
	// 覆盖两种原文匹配不到的情形：section 被就地改写但保留包裹、section 被重排。
	let located = bodies.length - missing.length;
	if (missing.length > 0) {
		const byTag = locateByTag(requestPrompt, sectionNames);
		for (const index of missing) {
			const span = byTag.get(sectionNames[index]);
			if (!span) continue;
			spans.push(span);
			located += 1;
		}
	}

	const dropped = missing
		.map((index) => sectionNames[index])
		.filter((name) => !spans.some((span) => span.name === name));

	if (dropped.length > 0) {
		// 有 section 定位不到：空隙里混着"被替换的正文"与"真追加"，不猜（D5）
		return { additions: [], additionSources: 0, additionsAvailable: false, dropped, located };
	}

	const byLabel = new Map<string, { blocks: number; chars: number }>();
	for (const region of leftoverRegions(requestPrompt, spans)) {
		for (const block of region.split(/\n{2,}/)) {
			const text = block.trim();
			if (text.length === 0) continue;
			const label = guessOwner(text, sources);
			const acc = byLabel.get(label) ?? { blocks: 0, chars: 0 };
			acc.blocks += 1;
			acc.chars += block.length;
			byLabel.set(label, acc);
		}
	}

	const additions = [...byLabel.entries()]
		.map(([label, acc]) => ({ label, blocks: acc.blocks, tokens: estimateTokens(acc.chars) }))
		.sort((a, b) => b.tokens - a.tokens);

	return {
		additions,
		additionSources: additions.length,
		additionsAvailable: true,
		dropped: [],
		located,
	};
}

/** 带名字的文本区间。 */
interface Span {
	start: number;
	end: number;
	/** 只有标签回退路径会填；原文匹配生成的区间不带名字。 */
	name?: string;
}

/**
 * 行首闭合标签扫描（D4 回退分支）：只认独占一行的 `<name>` … `</name>`，
 * 且整段跳过 fenced code block —— 本仓 AGENTS.md 自带 `<project_instructions>` 示例，
 * 不跳 fence 就会把 `project_context` 切成两截。
 */
function locateByTag(prompt: string, names: readonly string[]): Map<string, Span> {
	const spans = new Map<string, Span>();
	const lines = prompt.split('\n');
	const inFence = fenceState(lines);
	const offsets: number[] = [];
	let offset = 0;
	for (const line of lines) {
		offsets.push(offset);
		offset += line.length + 1;
	}

	for (let i = 0; i < lines.length; i += 1) {
		if (inFence[i]) continue;
		// 单行形态 `<name>…</name>`：pi 通常多行渲染，但重建/改写可能压成一行
		const inline = /^<([A-Za-z_][\w-]*)>(.+)<\/\1>$/.exec(lines[i]);
		if (inline && names.includes(inline[1]) && !spans.has(inline[1])) {
			spans.set(inline[1], {
				start: offsets[i],
				end: offsets[i] + lines[i].length,
				name: inline[1],
			});
			continue;
		}
		const open = /^<([A-Za-z_][\w-]*)>$/.exec(lines[i]);
		if (!open) continue;
		const name = open[1];
		if (!names.includes(name) || spans.has(name)) continue;
		for (let j = i + 1; j < lines.length; j += 1) {
			if (inFence[j]) continue;
			if (lines[j] !== `</${name}>`) continue;
			spans.set(name, {
				start: offsets[i],
				end: offsets[j] + lines[j].length,
				name,
			});
			break;
		}
	}
	return spans;
}

/** 逐行的 fence 内外状态（标记行本身算"内"，正文一律跳过）。 */
function fenceState(lines: readonly string[]): boolean[] {
	const state: boolean[] = [];
	let fence: string | null = null;
	for (const line of lines) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line);
		if (marker) {
			if (fence === null) fence = marker[1][0];
			else if (marker[1][0] === fence) fence = null;
			state.push(true);
			continue;
		}
		state.push(fence !== null);
	}
	return state;
}

/** 请求文本中未被 section 覆盖的连续区间。 */
function leftoverRegions(
	prompt: string,
	spans: readonly { start: number; end: number }[],
): string[] {
	const regions: string[] = [];
	let cursor = 0;
	for (const span of [...spans].sort((a, b) => a.start - b.start)) {
		if (span.start > cursor) regions.push(prompt.slice(cursor, span.start));
		cursor = Math.max(cursor, span.end);
	}
	if (cursor < prompt.length) regions.push(prompt.slice(cursor));
	return regions;
}

/**
 * 唯一命中才归因：恰好一个来源的路径或注册名出现在块里（D6）。
 * 多个命中或零命中一律 `?` —— 猜错比不猜更糟。
 */
function guessOwner(text: string, sources: readonly AttributionSource[]): string {
	const normalized = text.replaceAll('\\', '/');
	const labels = new Set<string>();
	for (const source of sources) {
		const pathHit = source.path !== undefined && hasPathEvidence(normalized, source.path);
		const nameHit = source.names.some(
			(name) => name.length >= MIN_NAME_LENGTH && hasNameEvidence(normalized, name),
		);
		if (pathHit || nameHit) labels.add(source.label);
	}
	return labels.size === 1 ? [...labels][0] : UNATTRIBUTED;
}

/** 名字必须是完整 token：`/claude-rules` 命中，`tools/claude-rules.md` 不算。 */
function hasNameEvidence(text: string, name: string): boolean {
	return new RegExp(`(?<![\\w/-])${escapePattern(name)}(?![\\w-])`).test(text);
}

/** 绝对路径必须落在边界上，且相对/合成来源（`<builtin:read>`）不作证据。 */
function hasPathEvidence(text: string, path: string): boolean {
	const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '');
	if (!/^(\/|[A-Za-z]:\/).+/.test(normalized)) return false;
	return new RegExp(`(?:^|[^\\w/.-])${escapePattern(normalized)}(?=$|[^\\w-])`).test(text);
}

function escapePattern(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
