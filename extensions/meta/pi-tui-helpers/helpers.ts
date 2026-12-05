/**
 * @zenone/pi-tui-helpers — 公共 TUI 辅助（本地包，见 ADR-0074）
 *
 * pi-tui 无原生 Grid/Table 组件。本模块提供：
 *   - colLayout    — 两列布局描述（左/右宽度计算 + 行渲染）
 *   - divider      — 全宽分隔线
 *   - checkAlignment — 离线对齐检测（用于测试）
 *
 * 用法示例见 docs/ui/template-ui/tui-helpers.md。
 */

import {
	Text,
	truncateToWidth,
	visibleWidth,
	type SettingsListTheme,
} from '@earendil-works/pi-tui';
import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';

// ── 主题辅助函数（按需传入 theme）──

export type StyleFn = (s: string) => string;

export interface ColLayoutOpts {
	/** 左列宽度占比 (0-1)，默认 0.36 */
	leftRatio?: number;
	/** 列分隔符，默认纯文本 ' │ '；着色由调用方传入（如 separator: theme.fg('muted', ' │ ')） */
	separator?: string;
	/** 总可用宽度（不含左边距） */
	width: number;
}

export interface ColLayout {
	/** 左列宽度 */
	lw: number;
	/** 右列宽度 */
	rw: number;
	/** 分隔符 */
	sep: string;
	/** 渲染一行：左，右 */
	row(left: string, right: string): string;
	/** 渲染表头：左标题，右标题 */
	header(leftTitle: string, rightTitle: string): string;
}

/**
 * 创建两列布局描述。
 * 用法：
 *   const c = colLayout({ width: currentWidth - 2 });
 *   // 表头
 *   container.addChild(new Text(c.header('命名空间', '实验'), 0, 0));
 *   // 数据行
 *   for (...) { container.addChild(new Text(c.row(left, right), 0, 0)); }
 */
export function colLayout(opts: ColLayoutOpts): ColLayout {
	const leftRatio = opts.leftRatio ?? 0.36;
	const w = opts.width;
	const sep = opts.separator ?? ' │ ';
	const sepWidth = visibleWidth(sep);
	const lw = Math.floor(w * leftRatio);
	const rw = w - lw - sepWidth;

	// 按可见宽度补空格：左列含 ANSI 转义或宽字符（中文）时，分隔符列仍对齐
	const padVisible = (s: string, target: number): string =>
		s + ' '.repeat(Math.max(0, target - visibleWidth(s)));

	return {
		lw,
		rw,
		sep,
		row(left: string, right: string): string {
			return `  ${padVisible(left, lw)}${sep}${right}`;
		},
		header(leftTitle: string, rightTitle: string): string {
			return `  ${padVisible(leftTitle, lw)}${sep}${rightTitle}`;
		},
	};
}

/**
 * 全宽分隔线（accent 色）。
 */
export function divider(width: number, fn: StyleFn): Text {
	return new Text(fn('\u2500'.repeat(width)), 0, 0);
}

/**
 * dim 色的全宽分隔线。
 */
export function dimDivider(width: number, fn: StyleFn): Text {
	return new Text(fn('\u2500'.repeat(width)), 0, 0);
}

// ── 对齐检测（离线 / 测试用）──

export interface AlignmentResult {
	/** 是否通过（所有含 seps 的行在 tolerance 列内对齐） */
	ok: boolean;
	/** 分隔符在各行中的列位置列表（含 ANSI 的去 visibleWidth 后位置） */
	positions: number[];
	/** 预期列位置（基于众数） */
	expectedColumn: number;
	/** 最大偏差（列） */
	maxDeviation: number;
}

/**
 * 离线检测多行中分隔符（如 "│"）是否在同一列位置。
 *
 * 适用场景：测试脚本中，提取渲染输出的各行，验证两列/多列面板的竖线对齐。
 *
 * @param lines   已去掉 ANSI 转义的纯文本行数组
 * @param sep     分隔符字符，默认 '│'
 * @param tolerance 允许的最大列偏差，默认 1
 */
export function checkAlignment(lines: string[], sep = '│', tolerance = 1): AlignmentResult {
	const positions: number[] = [];
	for (const line of lines) {
		const idx = line.indexOf(sep);
		if (idx !== -1) positions.push(idx);
	}

	if (positions.length < 2) {
		return { ok: true, positions, expectedColumn: positions[0] ?? 0, maxDeviation: 0 };
	}

	// 以众数为预期列
	const freq = new Map<number, number>();
	for (const p of positions) {
		freq.set(p, (freq.get(p) ?? 0) + 1);
	}
	let expectedColumn = positions[0];
	let maxFreq = 0;
	for (const [p, f] of freq) {
		if (f > maxFreq) {
			maxFreq = f;
			expectedColumn = p;
		}
	}

	let maxDeviation = 0;
	for (const p of positions) {
		maxDeviation = Math.max(maxDeviation, Math.abs(p - expectedColumn));
	}

	return {
		ok: maxDeviation <= tolerance,
		positions,
		expectedColumn,
		maxDeviation,
	};
}

/**
 * theme 语义色接线——7 个颜色包装器。
 *
 * answer.ts 的 QnAComponent 与 custom-compaction 的 SettingsComponent 曾各自在
 * 构造函数里逐字重复 `this.dim = (s) => theme.fg('dim', s)` 等 6-7 行，统一由
 * 此函数生成（ADR-0084 语义色映射：dim→dim、cyan→accent、green→success、
 * yellow→warning、red→error、gray→muted）。
 *
 * theme 参数用 `fg: (color: any, ...)` 的宽松签名，以同时兼容 pi 的 `Theme`
 * （fg 的 color 参数为 ThemeColor 窄类型）与 headless 测试的纯对象 mock
 * （makeMockTheme 返回 `{ fg, bg, bold }`，color 为 any）。
 */
export interface ThemeColors {
	dim: StyleFn;
	bold: StyleFn;
	cyan: StyleFn;
	green: StyleFn;
	yellow: StyleFn;
	red: StyleFn;
	gray: StyleFn;
}

export function makeThemeColors(theme: {
	fg: (color: any, text: string) => string;
	bold: (text: string) => string;
}): ThemeColors {
	return {
		dim: (s) => theme.fg('dim', s),
		bold: (s) => theme.bold(s),
		cyan: (s) => theme.fg('accent', s),
		green: (s) => theme.fg('success', s),
		yellow: (s) => theme.fg('warning', s),
		red: (s) => theme.fg('error', s),
		gray: (s) => theme.fg('muted', s),
	};
}

/**
 * 纯横线（无标题，ADR-0084 无角无竖线范式）：`────...`。
 *
 * answer/btw/quit/settings-ui/todos 曾各自 `'─'.repeat(Math.max(0, width))`，
 * 统一由此函数提供（含下界保护）。用作底边框、分隔线或无名字顶边框。
 */
export function bottomBorder(width: number): string {
	return '─'.repeat(Math.max(0, width));
}

/**
 * 面板只需要语义色子集（accent/dim/muted + bold）；真实 `Theme` 与 headless mock 都能窄化到它。
 * 手绘面板统一用它，不要每个插件各写一份 `fg`/`bold` 转发（widget-wrangler 与
 * resources-tree 曾逐字复制同一个适配器）。
 */
export interface PanelTheme {
	fg: (color: 'accent' | 'dim' | 'muted', text: string) => string;
	bold: (text: string) => string;
}

export function makePanelTheme(theme: {
	fg: (color: any, text: string) => string;
	bold: (text: string) => string;
}): PanelTheme {
	return {
		fg: (color, text) => theme.fg(color, text),
		bold: (text) => theme.bold(text),
	};
}

/**
 * `SettingsList` 的键位提示是 pi-tui 内置英文行（`Type to search · Enter/Space to change …`），
 * 与「页脚统一 / 其余用户可见文案中文」（ADR-0139 D1/D2）冲突：把它让空，改由插件自己的中文
 * footer 承担。空态与「过滤无命中」（`No settings available` / `No matching settings`）一并
 * 改写成中文——它们同样是内置英文，且「过滤无命中」是最常见的操作态。
 *
 * pi-tui 的 theme 接口只给「改写 hint 文本」这一个把手，所以这里只能匹配文案：匹配面写成特征词
 * 而不是整句，上游换措辞时仍能命中；万一它彻底改名，`preset-panel-migration` 里「底框之上必须是
 * 空行」的**按位置断言**会红，不至于静默多出一行英文。`base` 可注入，便于 headless 断言与上游替身。
 */
const SETTINGS_HINT_REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
	[/No settings available/, '没有可配置项'],
	[/No matching settings/, '没有匹配项'],
];

export function listThemeWithoutEnglishHint(base = getSettingsListTheme()): SettingsListTheme {
	const isKeyHint = (text: string) => /\bto (change|search|select|cancel)\b/i.test(text);
	return {
		...base,
		hint: (text: string) => {
			if (isKeyHint(text)) return '';
			for (const [pattern, replacement] of SETTINGS_HINT_REWRITES) {
				if (pattern.test(text)) return base.hint(text.replace(pattern, replacement));
			}
			return base.hint(text);
		},
	};
}

/**
 * 手绘面板的一行三列（名字 / 类别 / 状态词）+ `>` 光标：迁移档「固定动作 2」里唯一的行形态。
 *
 * resources-tree 与 widget-wrangler 曾各写一份 `pad` / 列宽常量 / `' > '` 前缀拼装，
 * 两处口径必然漂移（名字列宽 14 vs 22 是插件自己的选择，但对齐与截断算法不该有两份）。
 */
export interface LabeledRow {
	name: string;
	category: string;
	value: string;
}

/** 按**显示宽度**右侧补空格到 target（中文双宽，不能用 `.length`）。 */
export function padCell(text: string, target: number): string {
	return text + ' '.repeat(Math.max(0, target - visibleWidth(text)));
}

/**
 * 行形态里名字/类别两列必须**先裁到列宽**：`padCell` 只补不裁，超长内容会把行尾的
 * 状态词挤出列宽，而调用方只在整行末尾做一次 `truncateToWidth` 兜底 → 被截掉的正好是
 * 「已启用 / 已停用 / 不可用」这条面板存在的理由。
 */
export function renderLabeledRow(
	row: LabeledRow,
	opts: { nameWidth: number; categoryWidth: number; selected: boolean },
): string {
	const name = padCell(truncateToWidth(row.name, opts.nameWidth, '…'), opts.nameWidth);
	const category = padCell(
		truncateToWidth(row.category, opts.categoryWidth, '…'),
		opts.categoryWidth,
	);
	return `${opts.selected ? ' > ' : '   '}${name}  ${category}  ${row.value}`;
}

/**
 * 状态词统一口径：`已启用 / 已停用 / 不可用`（迁移档「固定动作 3」：加载 / 空 / 失败 / 不可用
 * 四态在同一插件所有视图里措辞一致）。`available=false` = 内容缺失/被遮罩，永远优先于开关态。
 */
export function statusWord(enabled: boolean, available = true): string {
	if (!available) return '不可用';
	return enabled ? '已启用' : '已停用';
}

/**
 * 左对齐标题横线（ADR-0084 无角无竖线范式）：`<title>────...`。
 *
 * answer/btw/quit/settings-ui 的顶边框曾各自实现
 * `title + '─'.repeat(width - title宽)`，且部分用 `.length` 误算宽度（title 含
 * 中文时超宽）。统一：visibleWidth 计算 + 超宽截断 title + 下界保护。
 *
 * @param title 含前缀的完整标题，如 '── answer '
 * @param width 横线填充到的目标总宽
 */
export function topBorder(title: string, width: number): string {
	const safe =
		visibleWidth(title) > width ? truncateToWidth(title, Math.max(2, width), '') : title;
	return safe + '─'.repeat(Math.max(0, width - visibleWidth(safe)));
}

/**
 * 标题边框组件（Container 子组件）——替代旧范式「DynamicBorder(纯横线) + Text(独立标题)」。
 *
 * ADR-0084 要求顶边框 `── 标题 ──...`（标题嵌入边框），而 Pi 内置 DynamicBorder 只渲染纯横线、
 * 标题需另起一行，导致「纯横线 + 独立标题」的顶边框。本组件把标题嵌入顶边框，
 * `render(width)` 返回单行 `── 标题 ──...`（标题自动去首尾空格，超宽截断 + 下界保护）。
 * 替代 DynamicBorder+Text 旧范式后，所有 Container 型面板的顶边框统一嵌名。
 *
 * @example
 * ```typescript
 * container.addChild(
 *   new TitleBar('Permission Gate Control Panel', (s) => theme.fg('accent', theme.bold(s))),
 * );
 * ```
 */
export class TitleBar {
	private title: string;
	private color: (s: string) => string;

	constructor(title: string, color: (s: string) => string) {
		this.title = title;
		this.color = color;
	}

	render(width: number): string[] {
		return [this.color(topBorder(`── ${this.title.trim()} `, width))];
	}

	invalidate() {}
}
