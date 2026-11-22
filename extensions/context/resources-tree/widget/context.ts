import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { formatTokens, UNATTRIBUTED, type CompositionSnapshot } from '../composition.js';
import { state } from '../state.js';
import { shortenHomePath } from '../utils.js';

/** 折叠行的 Context 单元格：`Context 8+1 ~26k`；拿不到结构时 `Context —`（ADR-0124 D7，列名见修订记录）。 */
export function contextHeaderLabel(comp: CompositionSnapshot | null): string {
	if (!comp || !comp.available) return 'Context \u2014';
	// 整段不可定位：结构已不代表请求，报请求文本自己的量
	if (comp.forced === 'opaque') {
		return `Context F* ${formatTokens(comp.requestTokens ?? comp.tokens)}`;
	}
	const extra = comp.additionSources > 0 ? `+${comp.additionSources}` : '';
	const star = comp.forced === 'markers' ? '*' : '';
	return `Context ${comp.sections.length}${extra}${star} ${formatTokens(comp.tokens)}`;
}

/**
 * section 显示名：pi 的内部 id 原样保留（它是权威结构，不是我们的自造名），
 * 只给与 `Tools` 列撞词的 `tools` 加后缀消歧（`tools` = 工具清单文本，
 * `Tools ~k` = JSON 声明成本）。折叠行与展开行共用，避免同一段在两处叫两个名。
 */
export function sectionLabel(name: string): string {
	return name === 'tools' ? 'tools（清单）' : name;
}

/** 折叠行第二行：最大 section 的成本（回答"钱花在哪"）；无结构时给等待态。 */
export function contextSummary(comp: CompositionSnapshot | null): string {
	if (!comp || !comp.available || comp.sections.length === 0) return '(等待首个请求)';
	const biggest = comp.sections.reduce((a, b) => (b.tokens > a.tokens ? b : a));
	return `${sectionLabel(biggest.name)} ${formatTokens(biggest.tokens)}`;
}

/** 展开视图的 Context 列（纯渲染，宽度由 core 的列包装负责）。 */
/** 相邻两轮的 per-part 差异（D3）：只在展开视图表达，折叠行始终是最新值。 */
function diffAgainst(
	comp: CompositionSnapshot,
	previous: CompositionSnapshot | null | undefined,
): {
	markOf: (name: string, chars: number) => string;
	removed: { name: string; tokens: number }[];
} {
	if (
		!previous ||
		!previous.available ||
		previous.forced === 'opaque' ||
		comp.forced === 'opaque'
	) {
		return { markOf: () => '', removed: [] };
	}
	const before = new Map(previous.sections.map((s) => [s.name, s.chars]));
	const now = new Set(comp.sections.map((s) => s.name));
	const removed = previous.sections
		.filter((s) => !now.has(s.name))
		.map((s) => ({ name: s.name, tokens: s.tokens }));
	return {
		markOf: (name, chars) => {
			const prevChars = before.get(name);
			if (prevChars === undefined) return '+';
			// D3：超出 token 估算误差（±15%）才算"内容被替换"，否则长会话每轮都挂 `!`
			return Math.abs(chars - prevChars) > prevChars * 0.15 ? '!' : '';
		},
		removed,
	};
}

export function renderContextColumn(
	comp: CompositionSnapshot | null,
	theme: Theme,
	previous?: CompositionSnapshot | null,
): string[] {
	const lines: string[] = [theme.fg('accent', theme.bold('Context'))];

	if (!comp) {
		lines.push(theme.fg('dim', '  (等待首个请求)'));
		return lines;
	}
	if (!comp.available) {
		lines.push(theme.fg('dim', '  (无结构：未检测)'));
		return lines;
	}

	if (comp.forced === 'opaque') {
		const located = comp.sections.filter((s) => !comp.droppedSections.includes(s.name));
		// 一段都没定位到 = 真的整段替换：逐段列会全是噪声（D5）
		if (comp.locatedCount === 0 || located.length === 0) {
			lines.push(theme.fg('warning', '  (整段被替换，无法归因)'));
			return lines;
		}
		// 部分定位：已定位的照常计量，未定位的按 D5 标 0 token（它现在确实不占）
		lines.push(
			theme.fg(
				'warning',
				`  (结构未完整定位：${comp.locatedCount}/${comp.sections.length} 段在请求中)`,
			),
		);
		for (const section of located) {
			lines.push(
				`  ${theme.fg('dim', sectionLabel(section.name))}  ${formatTokens(section.tokens)}`,
			);
		}
		for (const name of comp.droppedSections) {
			lines.push(
				`  ${theme.fg('dim', sectionLabel(name))}  ${formatTokens(0)}  ${theme.fg('dim', '(已被替换)')}`,
			);
		}
		return lines;
	}
	if (comp.forced === 'markers') {
		lines.push(theme.fg('warning', '  * 整段被接管（可定位）'));
	}

	const diff = diffAgainst(comp, previous);
	const withMark = (line: string, mark: string): string =>
		mark === '' ? line : `${line}  ${theme.fg('warning', mark)}`;

	for (const section of comp.sections) {
		lines.push(
			withMark(
				`  ${theme.fg('dim', sectionLabel(section.name))}  ${formatTokens(section.tokens)}`,
				diff.markOf(section.name, section.chars),
			),
		);
		if (section.name === 'project_context') {
			for (const file of comp.files) {
				lines.push(
					`    ${theme.fg('dim', shortenHomePath(file.path))}  ${formatTokens(file.tokens)}`,
				);
			}
		}
	}

	for (const gone of diff.removed) {
		lines.push(
			`  ${theme.fg('dim', sectionLabel(gone.name))}  ${theme.fg('warning', '-')}  ${theme.fg('dim', '(本轮移除)')}`,
		);
	}

	// 外部追加只计数不计量（D7）：它不计入 Context ~k，故不加进合计
	if (comp.additionsAvailable && comp.additions.length > 0) {
		lines.push(theme.fg('dim', `  -- 外部追加 ${comp.additionSources} --`));
		for (const addition of comp.additions) {
			// 未归因只补「几块」这个可核对线索，不列候选来源名（D6 不猜）
			const label =
				addition.label === UNATTRIBUTED ? `? 未归因 ${addition.blocks} 块` : addition.label;
			lines.push(`  ${theme.fg('warning', label)}  ${formatTokens(addition.tokens)}`);
		}
	}

	// 动态区只到这里：对话历史一条（消息级归因是另一个主题，D10）
	const historyTokens = comp.historyTokens > 0 ? ` ${formatTokens(comp.historyTokens)}` : '';
	lines.push(`  ${theme.fg('dim', '对话历史')} ${comp.historyCount} 条${historyTokens}`);
	return lines;
}

/** Build the Context column lines for the widget. */
export function buildContextLines(ctx: ExtensionContext): string[] {
	return renderContextColumn(state.composition, ctx.ui.theme, state.compositionPrev);
}
