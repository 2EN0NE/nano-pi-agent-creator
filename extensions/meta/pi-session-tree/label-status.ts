/**
 * 标签状态行的纯函数层（ADR-0178 D2 / D3）。
 *
 * 一句话：**当前分支的标签**（pi 原生 label 字段，逗号分隔片段）→ 一行状态栏文本。
 *
 * 三条边界（都由单测锁住，改规则先改单测）：
 * 1. **两种标签都显示**：会话语义标签与 `pi-session-tree` 规则标签（`#` 前缀）同在一个
 *    label 字段里，写者与读者都是本插件，不再按 `#` 过滤、不再区分来源（ADR-0178 D2/D7）。
 * 2. 先剥后裁：ANSI / 控制字符 / 双宽 emoji（含变体选择符与 ZWJ）剥掉再按显示宽度裁
 *    （口径同 ADR-0155 2026-12-12 裁决与 ADR-0084 §1）。
 * 3. 无标签返回 `undefined`：`setStatus(key, '')` 会留一条永久空状态行，
 *    只有 `undefined` 才是删除条目。
 */

import { visibleWidth } from '@earendil-works/pi-tui';

/** 状态栏 key（字面量，ADR-0178 D1）。本插件持有的唯一状态栏 key。 */
export const LABEL_STATUS_KEY = 'pi-session-tree-label';

/** 状态行前缀（占 12 列，宽度预算的一部分）。 */
export const LABEL_PREFIX = '| 会话标签: ';

/** 最多显示几个带标签节点，其余节点的标签折叠进 `+N`（ADR-0178 D2）。 */
export const MAX_SHOWN_NODES = 2;

/**
 * 整行（含前缀）的显示宽度上限（源码常量，ADR-0178 D3：不进配置）。
 *
 * 36 的依据：前缀 `| 会话标签: ` 12 列 + 两段标签约 20 列 + 留白。
 */
export const LABEL_STATUS_MAX_WIDTH = 36;

/** ANSI 序列（CSI 与 OSC）：标签是用户输入，可能粘着颜色码。 */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
/**
 * 控制字符（含 C1 区 U+0080–U+009F 与方向覆写符）：状态栏是单行，出现即破坏版式。
 *
 * C1 不能漏：8-bit CSI（U+009B）/ OSC（U+009D）在部分终端会被当控制序列解释，
 * 且 `visibleWidth` 对它们算宽不准；方向覆写符（U+202A–U+202E / U+2066–U+2069）
 * 则能把标签的视觉顺序颠倒。
 */
const CONTROL = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/** 变体选择符与零宽连接符：emoji 的伴生码点，剥 emoji 时必须一起剥。 */
const JOINERS = /[\u200d\ufe0e\ufe0f]/g;
/**
 * 双宽 emoji（ADR-0084 §1 的字符白名单，ADR-0155 裁决走「一律剥除」）。
 *
 * `\p{Extended_Pictographic}` 只覆盖 ✅ 🚀 ⭐ 这类主体码点，三种双宽形态会漏：
 * - 国旗（`\p{Regional_Indicator}`，🇨🇳 是两个区域指示符，不是 pictographic）；
 * - 肤色修饰符（`\p{Emoji_Modifier}`，👍🏽 的 🏽 单独漏过会留下一个孤立色块）；
 * - 键帽的 U+20E3 与子区旗的 tag 字符（U+E0020–U+E007F，不可见但留在字符串里）。
 * 门禁看不见这类漏网（标签是运行时数据、源码里没有 emoji），只能由单测守。
 */
const PICTOGRAPHIC =
	/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u20e3|[\u{E0020}-\u{E007F}]/gu;

/** 单条标签文本的清洗：剥 ANSI / 控制字符 / emoji 伴生码点 / emoji，再压空白。 */
export function cleanLabel(raw: string): string {
	return raw
		.replace(ANSI, '')
		.replace(CONTROL, '')
		.replace(JOINERS, '')
		.replace(PICTOGRAPHIC, '')
		.trim()
		.replace(/\s+/g, ' ');
}

/**
 * 一个 label 值 → 若干**标签片段**（清洗后、去掉统一的 `#` 前缀）。
 *
 * 落盘形状是逗号分隔片段串，规则标签带 `#` 前缀（ADR-0178 D7：形状不变）。
 * 展示时 `#` 是统一前缀，故这里把每片的前导 `#` 摘掉，渲染时再统一加回。
 */
export function parseLabelFragments(raw: string): string[] {
	return cleanLabel(raw)
		.split(',')
		.map((part) => part.trim().replace(/^#+/, '').trim())
		.filter((part) => part !== '');
}

/** 单条标签文本的规范化：清洗 + 去掉统一的 `#` 前缀（幂等，planLabelStatus 自己也调）。 */
function normalizeLabel(raw: string): string {
	return cleanLabel(raw).replace(/^#+/, '').trim();
}

/** 当前分支上的一个带标签节点。 */
export interface LabelNode {
	id: string;
	/** 距 leaf 的 entry 跳数（leaf 自身 = 0；同一 turn 内多插消息也会增大它） */
	hops: number;
	/** 清洗后的标签片段（无 `#` 前缀） */
	labels: string[];
}

/**
 * 当前分支（root→leaf 顺序的 entry id）→ 带标签节点列表，**离叶子最近的在前**。
 *
 * 读 label 用 `getLabel`（pi 已把同一 target 的多次改标解析成最新值），
 * 不读 label entry 本身——否则会读到历史值。
 */
export function collectBranchLabelNodes(
	branchIds: readonly string[],
	getLabel: (id: string) => string | undefined,
): LabelNode[] {
	const nodes: LabelNode[] = [];
	for (let i = branchIds.length - 1; i >= 0; i--) {
		const id = branchIds[i]!;
		const raw = getLabel(id);
		if (!raw) continue;
		const labels = parseLabelFragments(raw);
		if (labels.length === 0) continue;
		nodes.push({ id, hops: branchIds.length - 1 - i, labels });
	}
	return nodes;
}

export interface LabelStatusPlan {
	/** 要写进状态栏的文本；无标签时为 undefined（= 删除该 key） */
	text: string | undefined;
	/** 输出几段（ADR-0178 D4 的 `nodes` 字段） */
	nodes: number;
	/** 当前分支上读到的标签总数（`items`） */
	items: number;
	/** 实际显示出来的标签数（`shown`） */
	shown: number;
}

/** 按显示宽度裁剪（不用 `truncateToWidth`：它会带入 `\x1b[0m`）。 */
function clipToWidth(text: string, maxWidth: number): string {
	let out = '';
	for (const char of text) {
		if (visibleWidth(out + char) > maxWidth) break;
		out += char;
	}
	return out;
}

interface Segment {
	/** 位置词：`当前` 或 `N轮前` */
	pos: string;
	/** 是否画 `←`（第二段起） */
	arrow: boolean;
	labels: string[];
}

function render(segments: readonly Segment[], hidden: number): string {
	const parts = segments.map(
		(s) => `${s.arrow ? '←' : ''}${s.pos}${s.labels.map((l) => `#${l}`).join('')}`,
	);
	const suffix = hidden > 0 ? ` +${hidden}` : '';
	return `${LABEL_PREFIX}${parts.join(' ')}${suffix}`;
}

/**
 * 带标签节点 → 状态栏文本（ADR-0178 D2 / D3）。
 *
 * 选样：只看**最近 2 个带标签节点**（leaf 优先）；更远节点的标签不进显示，只计入 `+N`。
 * 宽度不够时按「**先砍远端段、再砍段内靠后标签**」保留，`+N` 恒完整；
 * 单个标签仍超宽时才裁它本体（保住 `+N`）。
 * 位置词：leaf 自身有标签写「当前」，否则第一段写 `N轮前`；第二段起带 `←`。
 */
export function planLabelStatus(nodes: readonly LabelNode[]): LabelStatusPlan {
	// 自己再规范化一遍（幂等）：调用方忘了剥 emoji / `#` 时，这里仍然守得住
	const cleaned = nodes
		.map((node) => ({
			hops: node.hops,
			labels: node.labels.map(normalizeLabel).filter(Boolean),
		}))
		.filter((node) => node.labels.length > 0);
	const items = cleaned.reduce((sum, node) => sum + node.labels.length, 0);
	if (items === 0) return { text: undefined, nodes: 0, items: 0, shown: 0 };

	const segments: Segment[] = cleaned.slice(0, MAX_SHOWN_NODES).map((node, index) => ({
		pos: index === 0 && node.hops === 0 ? '当前' : `${node.hops}轮前`,
		arrow: index > 0,
		labels: [...node.labels],
	}));
	let shown = segments.reduce((sum, s) => sum + s.labels.length, 0);
	let text = render(segments, items - shown);

	while (visibleWidth(text) > LABEL_STATUS_MAX_WIDTH) {
		const last = segments[segments.length - 1]!;
		if (segments.length > 1) {
			// 先砍远端段（整段省略，其标签计入 +N）
			shown -= last.labels.length;
			segments.pop();
			text = render(segments, items - shown);
			continue;
		}
		if (last.labels.length > 1) {
			// 再砍段内靠后标签
			last.labels.pop();
			shown -= 1;
			text = render(segments, items - shown);
			continue;
		}
		// 单个标签仍超宽：裁它本体，保住 +N
		const hidden = items - shown;
		const suffix = hidden > 0 ? ` +${hidden}` : '';
		const head = `${LABEL_PREFIX}${last.arrow ? '←' : ''}${last.pos}#`;
		const room = LABEL_STATUS_MAX_WIDTH - visibleWidth(head) - visibleWidth(suffix);
		text = head + clipToWidth(last.labels[0]!, Math.max(0, room)) + suffix;
		break;
	}

	return { text, nodes: segments.length, items, shown };
}
