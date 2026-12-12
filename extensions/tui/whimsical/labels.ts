/**
 * 分支标签状态栏的纯函数层（ADR-0155）。
 *
 * 一句话：**分支会话标签**（pi 原生 label，落 JSONL）→ 一行状态栏文本。
 *
 * 三条边界（都由单测锁住，改规则先改单测）：
 * 1. 只认**会话标签**：`pi-session-tree` 的规则标签落在同一 label 字段里、以 `#` 开头，
 *    必须按片段丢弃——否则面板派生视图会污染常驻展示位（ADR-0155 D1 判据 1）。
 * 2. 先剥后裁：ANSI / 控制字符 / 双宽 emoji（含变体选择符与 ZWJ）剥掉再按显示宽度裁；
 *    emoji 的宽度随终端变化，靠裁剪兜不住，只能剥（ADR-0155「裁决注记」走选项 ①）。
 * 3. 无标签返回 `undefined`：`setStatus(key, '')` 会留一条永久空状态行，
 *    只有 `undefined` 才是删除条目（permission-gate 踩过的坑）。
 */

import { visibleWidth } from '@earendil-works/pi-tui';

/** 状态栏 key（字面量，ADR-0155 D1；与 `pi-session-tree-tag` 在字面上区分）。 */
export const LABEL_STATUS_KEY = 'whimsical';

/** 状态栏文本里的词根：与「会话标签」对应，不用 `tag`（那是规则标签的名）。 */
export const LABEL_PREFIX = '|label:';

/** 最多直接显示几个标签，其余折叠成 `+N`（ADR-0155 D1 判据 3）。 */
export const MAX_SHOWN_LABELS = 2;

/**
 * 整行状态栏文本的显示宽度上限（源码常量，ADR-0155 D4：不进配置）。
 *
 * 24 的依据：`|label:` 占 7 列，两个 4 字中文标签 + ` +N` 约 21 列；
 * 状态栏还要和 goal / permission-gate 等 key 同排，再宽就会互相挤。
 */
export const LABEL_STATUS_MAX_WIDTH = 24;

/** ANSI 序列（CSI 与 OSC）：标签是用户输入，可能粘着颜色码。 */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
/**
 * 控制字符（含 C1 区 U+0080–U+009F 与方向覆写符）：状态栏是单行，出现即破坏版式。
 *
 * C1 不能漏：8-bit CSI（U+009B）/ OSC（U+009D）在部分终端会被当控制序列解释，
 * 且 `visibleWidth` 对它们算宽不准；方向覆写符（U+202A–U+202E / U+2066–U+2069）
 * 则能把标签的视觉顺序颠倒。标签是运行时数据（可来自他人会话 JSONL），故按控制字符处置。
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

/** 单条标签的清洗：剥 ANSI / 控制字符 / emoji 伴生码点 / emoji，再压空白。 */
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
 * 一个 label 值 → 若干**会话标签**。
 *
 * 为什么要拆逗号：`pi-session-tree` 在 `turn_end` 把规则标签以 `#<label>` 形式
 * **合并**写进同一个 label 值（与用户标签逗号共存），所以一个 entry 的 label 可能混着两种。
 */
export function splitLabelParts(raw: string): string[] {
	return cleanLabel(raw)
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part !== '' && !part.startsWith('#'));
}

/**
 * 当前分支（root→leaf 顺序的 entry id）→ 会话标签列表，**离叶子最近的在前**。
 *
 * 读 label 用 `getLabel`（pi 已把同一 target 的多次改标解析成最新值），
 * 不读 label entry 本身——否则会读到历史值。
 */
export function collectBranchLabels(
	branchIds: readonly string[],
	getLabel: (id: string) => string | undefined,
): string[] {
	const labels: string[] = [];
	for (let i = branchIds.length - 1; i >= 0; i--) {
		const raw = getLabel(branchIds[i]!);
		if (!raw) continue;
		labels.push(...splitLabelParts(raw));
	}
	return labels;
}

export interface LabelStatusPlan {
	/** 要写进状态栏的文本；无标签时为 undefined（= 删除该 key） */
	text: string | undefined;
	/** 清洗后参与排版的标签总数 */
	total: number;
	/** 实际显示出来的标签个数（0 表示什么都没显示） */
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

/**
 * 标签列表 → 状态栏文本。宽度不够时**先减少显示个数、再裁最后一个**，
 * 保证 `+N` 永远完整（它比被裁掉的标签本身就短，且是唯一的「还有更多」线索）。
 */
export function planLabelStatus(labels: readonly string[]): LabelStatusPlan {
	// 自己再清洗一遍（幂等）：调用方忘了剥 emoji 时，这里仍然守得住 ADR-0084 §1。
	const cleaned = labels.map(cleanLabel).filter((label) => label !== '');
	const total = cleaned.length;
	if (total === 0) return { text: undefined, total: 0, shown: 0 };

	// 多标签：宽度不够就**先减少显示个数**，保证 `+N` 永远完整
	let shownCount = Math.min(total, MAX_SHOWN_LABELS);
	while (shownCount > 1) {
		const shown = cleaned.slice(0, shownCount);
		const rest = total - shownCount;
		const suffix = rest > 0 ? ` +${rest}` : '';
		const body = `${LABEL_PREFIX}${shown.join(' ')}`;
		if (visibleWidth(body + suffix) <= LABEL_STATUS_MAX_WIDTH) {
			return { text: body + suffix, total, shown: shownCount };
		}
		shownCount--;
	}

	// 只剩一个标签还超宽：裁标签本体，保住 `+N`（它是唯一的「还有更多」线索）
	const suffix = total > 1 ? ` +${total - 1}` : '';
	const body = `${LABEL_PREFIX}${cleaned[0]!}`;
	if (visibleWidth(body + suffix) <= LABEL_STATUS_MAX_WIDTH) {
		return { text: body + suffix, total, shown: 1 };
	}
	const room = LABEL_STATUS_MAX_WIDTH - visibleWidth(suffix);
	return { text: clipToWidth(body, room) + suffix, total, shown: 1 };
}
