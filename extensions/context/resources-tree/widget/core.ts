import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { visibleWidth, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { state } from '../state.js';
import { makeUsageColor } from '../utils.js';
import { buildToolLines } from './tools.js';
import { buildSkillsLines, skillsHeaderLabel, SKILLS_SUBSET_MARK } from './skills.js';
import { formatTokens } from '../composition.js';
import { detailHint } from './detail.js';
import { buildContextLines, contextHeaderLabel, contextSummary } from './context.js';

export const WIDGET_KEY = 'resources-tree-tools';

// ── Debounced scheduling (coalesces rapid event bursts) ─────

/** The pending timeout handle, saved so it can be cancelled on shutdown. */
let pendingUpdateTimeout: ReturnType<typeof setTimeout> | null = null;

export function scheduleUpdate(ctx: ExtensionContext): void {
	if (state.updateScheduled) return;
	state.updateScheduled = true;
	// setTimeout(0) coalesces all synchronous events in the current
	// macrotask batch before actually rendering. Tool call bursts
	// (tool_call + tool_execution_start per tool) collapse into one update.
	pendingUpdateTimeout = setTimeout(() => {
		pendingUpdateTimeout = null;
		state.updateScheduled = false;
		updateWidget(ctx);
	}, 0);
}

/**
 * Cancel a pending scheduled update. Safe to call even when none is pending.
 * Used on session_shutdown to prevent stale ctx access after teardown.
 */
export function cancelScheduledUpdate(): void {
	if (pendingUpdateTimeout !== null) {
		clearTimeout(pendingUpdateTimeout);
		pendingUpdateTimeout = null;
	}
	state.updateScheduled = false;
}

// ── Widget lifecycle ─────────────────────────────────────────

export function updateWidget(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	try {
		const col1 = buildToolLines(ctx);
		const col2 = buildSkillsLines(ctx);
		const col3 = buildContextLines(ctx);

		ctx.ui.setWidget(WIDGET_KEY, (_tui, _theme) => {
			// SAFETY: setWidget 回调的 theme 形参在 pi 运行时恒为 Theme 实例
			//（pi-tui 以 Theme 渲染 widget），此处仅窄化声明类型供 renderCollapsed/
			// renderExpanded 使用，无运行时转换。
			const theme = _theme as unknown as Theme;
			return {
				render(fullWidth: number) {
					if (state.widgetCollapsed) return renderCollapsed(fullWidth, theme);
					return renderExpanded(col1, col2, col3, fullWidth, theme);
				},
				invalidate() {},
				dispose() {},
			};
		});
	} catch {
		/* silent */
	}
}

export function showWidget(ctx: ExtensionContext): void {
	state.widgetVisible = true;
	updateWidget(ctx);
}

export function hideWidget(ctx: ExtensionContext): void {
	state.widgetVisible = false;
	cancelScheduledUpdate();
	ctx.ui.setWidget(WIDGET_KEY, undefined);
}

export function toggleCollapsed(ctx: ExtensionContext): void {
	state.widgetCollapsed = !state.widgetCollapsed;
	updateWidget(ctx);
}

// ── Render helpers ─────────────────────────────────────────────

function usageRatio(name: string): number {
	const count = Math.max(
		state.toolUsageCounts.get(name) ?? 0,
		state.skillUsageCounts.get(name) ?? 0,
	);
	const total = Math.max(state.totalToolCalls, state.totalSkillLoads);
	return total === 0 ? 0 : count / total;
}

export function renderCollapsed(fullWidth: number, theme: Theme): string[] {
	const skillCountStr = `${state.xmlSkillCount}/${state.fsSkillCount}`;
	const composition = state.composition;
	const toolActive = state.pi?.getActiveTools().length ?? 0;
	const toolTotal = state.pi?.getAllTools().length ?? 0;

	const sep = theme.fg('borderMuted', '\u2502');
	const cw = Math.floor((fullWidth - 2) / 3);
	const padTo = (s: string) => {
		const vis = visibleWidth(s);
		return vis > cw ? truncateToWidth(s, cw, '\u2026') : s + ' '.repeat(Math.max(0, cw - vis));
	};
	/**
	 * 第一行的折叠单元格：先按列宽裁切/填充足宽的**纯文本**，再上色。
	 * 纯文本才能判断尾缀有没有被吃掉：`truncateToWidth` 从右端截，会先吃掉 `⊂`
	 * 却留着 `~k` 数字——那正是「标记必须跟数字同现」契约（ADR-0124 D7）要防的误读，
	 * 故超宽时按「扣除尾缀后」的预算截头部。
	 *
	 * 尾缀的出场条件不是「宽度够」，而是**截断后数字还在场**：`Skills 12/45 ~123k⊂`
	 * 在 47 列（单元格 15 格）会被截成 `Skills 12/45 …`——此时拼回 `⊂` 就只剩一个
	 * 孤立的标记，既不属任何数字，又照样把读者引向「已计入 Context」的结论。所以头部
	 * 里没有 `~` 时，标记与数字一起不出场。终端 5–10 列（`cw ≤ 2`）同理，再窄还会计数
	 * 超宽——pi-tui 对超宽行直接 throw，整个 TUI 会停下。
	 */
	const fitCell = (label: string, keep = ''): string => {
		const vis = visibleWidth(label);
		if (vis <= cw) return label + ' '.repeat(Math.max(0, cw - vis));
		const budget = cw - visibleWidth(keep);
		if (keep !== '' && label.endsWith(keep) && budget >= 2) {
			const head = label.slice(0, label.length - keep.length);
			const clipped = truncateToWidth(head, budget, '\u2026');
			if (clipped.includes('~')) return clipped + keep;
		}
		return truncateToWidth(label, cw, '\u2026');
	};
	const cell = (label: string, keep = '') => theme.fg('accent', fitCell(label, keep));

	const toolTokens = composition?.toolTokens;
	const toolCost =
		toolTokens === null || toolTokens === undefined ? '' : ` ${formatTokens(toolTokens)}`;
	const row1 = `${cell(`Tools ${toolActive}/${toolTotal}${toolCost}`)}${sep}${cell(skillsHeaderLabel(state.xmlSkillCount, state.fsSkillCount, composition), SKILLS_SUBSET_MARK)}${sep}${cell(contextHeaderLabel(composition))}`;

	const toolsActive =
		state.recentToolNames.length > 0
			? state.recentToolNames
					.map((n, idx) => {
						const c = makeUsageColor(usageRatio(n));
						return `${idx === 0 ? theme.fg('accent', '\u25B6') : ''}${c(n)}`;
					})
					.join(theme.fg('borderMuted', ' | '))
			: theme.fg('dim', '(idle)');

	const skillsActive =
		state.recentSkillNames.length > 0
			? state.recentSkillNames
					.map((n, idx) => {
						const c = makeUsageColor(usageRatio(n));
						return `${idx === 0 ? theme.fg('accent', '\u25B6') : ''}${c(n)}`;
					})
					.join(theme.fg('borderMuted', ' | '))
			: theme.fg('dim', `${skillCountStr} loaded`);

	const row2 = `${padTo(toolsActive)}${sep}${padTo(skillsActive)}${sep}${padTo(theme.fg('dim', contextSummary(composition)))}`;

	const lines = [row1, row2];
	// footer 只在真有可指路的目标时出现：开关键位由 shortcut hub 决定（前缀键 + r），
	// 写死具体键位会误导，故不再提示操作键。
	const hint = detailHint(state.hasContextCommand);
	if (hint) lines.push(truncateToWidth(theme.fg('dim', `  ${hint}`), fullWidth));
	return lines;
}

function renderExpanded(
	col1: string[],
	col2: string[],
	col3: string[],
	fullWidth: number,
	theme: Theme,
): string[] {
	const sepCount = 2;
	const colWidth = Math.floor((fullWidth - sepCount) / 3);
	const sep = theme.fg('borderMuted', '\u2502');

	const wrap = (lines: string[]) => {
		const r: string[] = [];
		for (const line of lines) r.push(...wrapTextWithAnsi(line, colWidth));
		return r;
	};

	const w1 = wrap(col1);
	const w2 = wrap(col2);
	const w3 = wrap(col3);

	const max = Math.max(w1.length, w2.length, w3.length);
	const result: string[] = [];
	for (let i = 0; i < max; i++) {
		const parts: string[] = [];
		for (const col of [w1, w2, w3]) {
			const line = i < col.length ? col[i] : '';
			const vis = visibleWidth(line);
			const pad = vis >= colWidth ? '' : ' '.repeat(Math.max(0, colWidth - vis));
			const out = vis > colWidth ? truncateToWidth(line, colWidth, '\u2026') : line + pad;
			parts.push(out);
		}
		result.push(parts.join(sep));
	}
	return result;
}
