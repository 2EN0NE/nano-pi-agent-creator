/**
 * `/time` 面板。
 *
 * 票 01：今日各目录的 活跃/人/Agent 分钟。
 * 票 02：一级项目（仓库根）+ 可展开到二级 worktree，噪声/未归组桶可见。
 *
 * TUI 约定（ADR-0084）：纯横线边框、无竖线、禁双宽 emoji、
 * 每行都过 `truncateToWidth`、键位一律用 `matchesKey`。
 */

import { matchesKey, truncateToWidth, type Component, type TUI } from '@earendil-works/pi-tui';
import { topBorder } from '@zenone/pi-tui-helpers';
import { MODES, MODE_GLYPHS, MODE_LABELS, type Mode } from '../derive/mode.ts';
import { createLogger } from '@zenone/pi-logger';
import type { Episode, Precision, ProjectCounts } from '../derive/episodes.ts';
import type { ProjectKind } from '../derive/project.ts';
import { formatDayLabel, formatMinutes, formatRange, tildePath } from './format.ts';

export interface PanelChild {
	cwd: string;
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
}

export interface PanelProject {
	key: string;
	label: string;
	kind: ProjectKind;
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
	children: PanelChild[];
}

export interface PanelTimeline {
	key: string;
	label: string;
	kind: ProjectKind;
	episodes: Episode[];
	counts: ProjectCounts;
}

export interface TimePanelData {
	dayKey: string;
	/** 视图覆盖的天数（缺省 1 = 单日；7/30/90 = 窗口聚合；W/M 档为桶内已过天数）。 */
	windowDays?: number;
	/** 档位文案（`本周` / `2026-11` 等）。缺省按 `windowDays` 推。 */
	windowLabel?: string;
	/** 列表视口上限（行）。缺省按终端高度估；测试可注入固定值。 */
	maxRows?: number;
	/** 是否是"今天"（决定标题后缀）。 */
	isToday?: boolean;
	projects: PanelProject[];
	totals: { activeMinutes: number; humanMinutes: number; agentMinutes: number };
	ratios?: { noiseRatio: number; ungroupedRatio: number };
	home: string;
	/** 时间线视图数据（票 03）；缺省时不提供切换。 */
	timelines?: PanelTimeline[];
	/**
	 * 导出回调（票 06）：返回一条**回显文本**（成功是绝对路径，失败是原因）。
	 * 面板不认识文件系统，也不认识 scope——它只负责把结果展示出来。
	 */
	onExport?: () => Promise<string>;
	/**
	 * 切日（票：`←→`）：返回新数据。负数 = 往前（更早）。
	 * 缺省时不响应方向键（数据源不支持历史时不要假装能切）。
	 */
	onShiftDay?: (deltaDays: number) => Promise<TimePanelData>;
	/** 切窗口（票：`t`）：单日 → 7 → 30 → 90 → 单日。 */
	onCycleWindow?: () => Promise<TimePanelData>;
}

/**
 * 面板只接受**已解析成函数的样式**，不直接持主题对象。
 *
 * 宿主 `Theme.fg` 收的是 `ThemeColor` 联合类型，而组件内部要写 'accent'/'dim' 字面量；
 * 传主题进来会逼出泛型或 as 断言。调用方在入口一次性适配成 Styler，组件只剩纯函数调用。
 */
export interface Styler {
	accent: (text: string) => string;
	dim: (text: string) => string;
	muted: (text: string) => string;
	bold: (text: string) => string;
}

const COL = 8;
/**
 * 面板实得行数 = 终端整屏行数 − editor dock（transcript 1 + footer 3）。
 * 与 `extensions/security/permission-gate/panel-layout.ts` 的 `PANEL_DOCK_ROWS` 同口径——
 * 扩展之间不得跨目录引用（ADR-0074），故此处各留一份常量。
 */
const PANEL_DOCK_ROWS = 4;
const log = createLogger('pi-time-journal');

function cell(text: string, width: number): string {
	return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

/** 数据精度标记：回填段没有按键/焦点，必须显式标出（ADR-0113 D2 的诚实边界）。 */
function precisionMark(precision: Precision, dim: (text: string) => string): string {
	if (precision === 'backfill') return dim('[b]');
	if (precision === 'mixed') return dim('[m]');
	return '';
}

/**
 * 极短视口下让位可选行：`flags` 按「先丢谁」的顺序排列，`dropped` 为要丢弃的行数。
 */
function dropOptional(flags: readonly boolean[], dropped: number): boolean[] {
	const out = [...flags];
	let remaining = dropped;
	for (let i = 0; i < out.length && remaining > 0; i += 1) {
		if (out[i] === true) {
			out[i] = false;
			remaining -= 1;
		}
	}
	return out;
}

function percent(ratio: number): string {
	const p = ratio * 100;
	if (p > 0 && p < 1) return '<1%';
	return `${Math.round(p)}%`;
}

interface FlatRow {
	projectIndex: number;
	childIndex: number | null;
}

type View = 'projects' | 'timeline';

export class TimePanel implements Component {
	private expanded = new Set<string>();
	private cursor = 0;
	private view: View = 'projects';
	private status: string | undefined;
	private exporting = false;
	private reloading: Promise<void> = Promise.resolve();

	constructor(
		private data: TimePanelData,
		private readonly st: Styler,
		private readonly tui: TUI,
		private readonly done: () => void,
	) {}

	private flat(): FlatRow[] {
		const rows: FlatRow[] = [];
		this.data.projects.forEach((p, i) => {
			rows.push({ projectIndex: i, childIndex: null });
			if (this.expanded.has(p.key)) {
				p.children.forEach((_c, ci) => rows.push({ projectIndex: i, childIndex: ci }));
			}
		});
		return rows;
	}

	/** 面板实得行数（终端整屏 − dock）。所有行预算以它为准，否则底部会被布局裁掉。 */
	private viewportRows(): number {
		const rows = this.tui.terminal?.rows ?? process.stdout.rows ?? 24;
		return Math.max(1, rows - PANEL_DOCK_ROWS);
	}

	/**
	 * 列表可用行数：`base` 是含全部可选行的固定行数，`optionalCount` 是可让位的行数。
	 * 面板实得行数放不下「固定行 + 至少 1 行列表」时，逐行丢弃可选行（调用方按 `dropped`
	 * 从最不重要的开始丢），保证列表仍有内容且退出提示 / 底框不被布局从底部裁掉。
	 */
	private fitRows(base: number, optionalCount: number): { autoCap: number; dropped: number } {
		const viewport = this.viewportRows();
		let dropped = 0;
		while (base - dropped + 1 > viewport && dropped < optionalCount) dropped += 1;
		return { autoCap: Math.max(1, viewport - (base - dropped)), dropped };
	}

	/**
	 * 列表视口：光标跟随的窗口切片。
	 *
	 * 一级列表**必须**带滚动上限（ADR-0122 `D7`；`docs/ui/template-ui/tui-interaction-patterns.md`）：
	 * 90 天档实测 349 段，全量 push 出去会顶穿 fullscreen 的「总高 ≤ 视口」。
	 * `autoCap` 由调用方按「面板实得行数 − 本视图固定 chrome 行」算好传入。
	 */
	private visible<T>(
		items: readonly T[],
		autoCap: number,
	): { items: T[]; offset: number; total: number } {
		const cap = Math.max(1, this.data.maxRows ?? autoCap);
		if (items.length <= cap) return { items: [...items], offset: 0, total: items.length };
		const cursor = Math.min(this.cursor, items.length - 1);
		const start = Math.max(0, Math.min(cursor - Math.floor(cap / 2), items.length - cap));
		return { items: items.slice(start, start + cap), offset: start, total: items.length };
	}

	/**
	 * 视口位置提示：列表被截断时必须显式告诉用户「看到的是哪一段」（ADR-0122 `D7`）——
	 * 静默丢行会让人以为剩下的行不存在。一览与时线两个视图共用这一个措辞。
	 */
	private positionLine(
		offset: number,
		shown: number,
		total: number,
		unit: string,
		w: number,
	): string | null {
		if (total <= shown) return null;
		return truncateToWidth(
			this.st.muted(` 第 ${offset + 1}–${offset + shown} / 共 ${total} ${unit}`),
			w,
		);
	}

	private clampCursor(): void {
		const rows = this.flat();
		if (rows.length === 0) {
			this.cursor = 0;
			return;
		}
		if (this.cursor >= rows.length) this.cursor = rows.length - 1;
		if (this.cursor < 0) this.cursor = 0;
	}

	private labelFor(project: PanelProject): string {
		if (project.kind === 'noise') return '__noise__（临时/测试路径）';
		if (project.kind === 'ungrouped') return '__ungrouped__（非 git 且未登记）';
		if (project.label === project.key) return tildePath(project.key, this.data.home);
		return project.label;
	}

	render(width: number): string[] {
		const w = Math.max(24, width);
		return this.view === 'timeline' ? this.timelineLines(w) : this.projectLines(w);
	}

	/** 标题后缀：日历档用档位文案，滚动档用「前 N 天」，单日区分今天/历史。 */
	private daySuffix(): string {
		if (this.data.windowLabel !== undefined) return ` · ${this.data.windowLabel}`;
		const days = this.data.windowDays ?? 1;
		if (days > 1) return ` 前 ${days} 天`;
		return this.data.isToday === false ? '' : ' · 今天';
	}

	private header(w: number): string[] {
		const suffix = this.daySuffix();
		const lines = [
			topBorder(
				` ${this.st.bold('pi-time-journal')}  ${formatDayLabel(this.data.dayKey)}${suffix} `,
				w,
			),
		];
		if (this.status) lines.push(truncateToWidth(this.st.muted(` ${this.status}`), w));
		return lines;
	}

	private timelineLines(w: number): string[] {
		const t = this.st;
		const timelines = this.data.timelines ?? [];
		const lines = this.header(w);

		const all = timelines
			.flatMap((tl) => tl.episodes.map((e) => ({ episode: e, timeline: tl })))
			.sort((a, b) => a.episode.startMs - b.episode.startMs);

		const totals = all.reduce(
			(acc, { episode }) => {
				acc.human += episode.humanMs;
				acc.agent += episode.agentMs;
				acc.suspect += episode.idleSuspectMs;
				return acc;
			},
			{ human: 0, agent: 0, suspect: 0 },
		);

		const summary =
			` ${all.length} 段 · 我 ${formatMinutes(totals.human / 60_000)}` +
			` · 它 ${formatMinutes(totals.agent / 60_000)}` +
			` · 存疑 ${formatMinutes(totals.suspect / 60_000)}`;
		lines.push(truncateToWidth(t.muted(summary), w));
		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));

		// 行预算：极短视口下先丢图例，保证列表仍有行、退出提示与底框不被布局从底部裁掉。
		const { autoCap, dropped } = this.fitRows(lines.length + 5, 1);
		const showLegend = dropped === 0;

		if (all.length === 0) {
			lines.push(
				truncateToWidth(t.dim(' 今天还没有介入段 —— 敲几个键或跑一轮对话后回来看看'), w),
			);
		} else {
			const { items: visibleRows, offset: rowOffset, total } = this.visible(all, autoCap);
			const position = this.positionLine(rowOffset, visibleRows.length, total, '段', w);
			if (position) lines.push(position);
			visibleRows.forEach(({ episode, timeline }, localIdx) => {
				const idx = rowOffset + localIdx;
				const selected = idx === this.cursor;
				const marker = selected ? t.accent('>') : ' ';
				const glyph = t.accent(MODE_GLYPHS[episode.mode]);
				const range = formatRange(episode.startMs, episode.endMs);
				const label = this.timelineLabel(timeline);
				const human = cell(formatMinutes(episode.humanMs / 60_000), 6);
				const agent = cell(formatMinutes(episode.agentMs / 60_000), 6);
				const mark = precisionMark(episode.precision, t.dim);
				const tail = episode.label ? `${label} · ${episode.label}` : label;
				const tailWidth = 6 + (mark ? 3 : 0);
				const room = Math.max(6, w - 1 - 13 - 12 - tailWidth);
				lines.push(
					truncateToWidth(
						`${marker} ${t.dim(range)} ${glyph} ` +
							`${t.dim(human)}${t.muted(agent)}` +
							truncateToWidth(tail, room) +
							mark,
						w,
					),
				);
			});
		}

		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));
		if (showLegend) {
			const legend = MODES.map((m) => `${MODE_GLYPHS[m]} ${MODE_LABELS[m]}`).join('  ');
			lines.push(truncateToWidth(t.dim(` ${legend}`), w));
		}
		lines.push(
			truncateToWidth(
				// 退出提示放最前：窄屏截断时也必须保留可用退出键
				t.muted(' Esc 返回/关闭 · ') +
					t.accent('e 导出') +
					t.muted(' · 我/它 单位分钟 · j/k · v 切视图 · [b]/[m] 精度'),
				w,
			),
		);
		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));
		return lines;
	}

	private timelineLabel(tl: PanelTimeline): string {
		if (tl.kind === 'noise') return '__noise__';
		if (tl.kind === 'ungrouped') return '__ungrouped__';
		if (tl.label === tl.key) return tildePath(tl.key, this.data.home);
		return tl.label;
	}

	private projectLines(w: number): string[] {
		const t = this.st;
		const { projects, totals } = this.data;
		const lines: string[] = this.header(w);

		const summary =
			` 活跃 ${formatMinutes(totals.activeMinutes)}` +
			`   人 ${formatMinutes(totals.humanMinutes)}` +
			`   它 ${formatMinutes(totals.agentMinutes)}` +
			`   ${projects.filter((p) => p.kind === 'named').length} 个项目`;
		lines.push(truncateToWidth(t.muted(summary), w));

		// 行预算：极短视口下先丢比例行、再丢表头，保证列表仍有行、退出提示与底框不被裁掉。
		const wantRatio = Boolean(this.data.ratios);
		const wantHead = projects.length > 0;
		const { autoCap, dropped } = this.fitRows(
			lines.length + 5 + (wantRatio ? 1 : 0) + (wantHead ? 1 : 0),
			(wantRatio ? 1 : 0) + (wantHead ? 1 : 0),
		);
		const optional = dropOptional([wantRatio, wantHead], dropped);
		const showRatio = optional[0] ?? false;
		const showHead = optional[1] ?? false;

		if (showRatio && this.data.ratios) {
			const r = this.data.ratios;
			const ratioLine =
				` 噪声 ${percent(r.noiseRatio)} · 未归组 ${percent(r.ungroupedRatio)}` +
				`（这两部分不计入项目排行，但计入活跃时长）`;
			lines.push(truncateToWidth(t.dim(ratioLine), w));
		}

		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));

		if (projects.length === 0) {
			lines.push(
				truncateToWidth(t.dim(' 今天还没有记录 —— 敲几个键或跑一轮对话后回来看看'), w),
			);
		} else {
			const head = `     ${cell('活跃', COL)}${cell('我', COL)}${cell('它', COL)}项目`;
			if (showHead) lines.push(truncateToWidth(t.dim(head), w));
			const all = this.flat();
			const { items: rows, offset, total } = this.visible(all, autoCap);
			const position = this.positionLine(offset, rows.length, total, '项', w);
			if (position) lines.push(position);
			rows.forEach((row, localIdx) => {
				const idx = offset + localIdx;
				const p = projects[row.projectIndex];
				const selected = idx === this.cursor;
				const marker = selected ? t.accent('>') : ' ';
				if (row.childIndex === null) {
					const hint = p.children.length > 1 ? `  (${p.children.length})` : '';
					const opened = this.expanded.has(p.key) ? '-' : '+';
					const toggle = p.children.length > 1 ? t.dim(`${opened} `) : '  ';
					const label = this.labelFor(p) + hint;
					const room = Math.max(6, w - 1 - 4 - COL * 3);
					lines.push(
						truncateToWidth(
							`${marker} ${toggle}${t.accent(cell(formatMinutes(p.activeMinutes), COL))}` +
								`${t.dim(cell(formatMinutes(p.humanMinutes), COL))}` +
								`${t.muted(cell(formatMinutes(p.agentMinutes), COL))}` +
								truncateToWidth(label, room),
							w,
						),
					);
				} else {
					const child = p.children[row.childIndex];
					const label = tildePath(child.cwd, this.data.home);
					const room = Math.max(6, w - 1 - 6 - COL * 3);
					lines.push(
						truncateToWidth(
							`${marker}   ${t.accent(cell(formatMinutes(child.activeMinutes), COL))}` +
								`${t.dim(cell(formatMinutes(child.humanMinutes), COL))}` +
								`${t.muted(cell(formatMinutes(child.agentMinutes), COL))}` +
								truncateToWidth(t.dim(label), room),
							w,
						),
					);
				}
			});
		}

		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));
		// 命令等价动作 `e 导出`（= /time export）用 accent + 显式文字，其余保持 muted
		lines.push(
			truncateToWidth(
				t.muted(' Esc 返回/关闭 · ') +
					t.accent('e 导出') +
					t.muted(' · j/k · ←→ 切日 · t 窗口 · v 时间线'),
				w,
			),
		);
		lines.push(truncateToWidth(t.dim('─'.repeat(w)), w));
		return lines;
	}

	private async exportNow(): Promise<void> {
		if (this.exporting) return;
		const run = this.data.onExport;
		if (!run) return;
		this.exporting = true;
		this.status = 'exporting…';
		this.tui.requestRender();
		try {
			this.status = await run();
		} catch (err) {
			this.status = `export failed: ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			this.exporting = false;
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	/** 用新数据替换视图状态：清空展开/游标，避免指向已不存在的行。 */
	private adopt(next: TimePanelData): void {
		this.data = next;
		this.expanded.clear();
		this.cursor = 0;
		this.tui.requestRender();
	}

	/** 重载是**串行链**：连按方向键不会丢，也不会并发读盘。 */
	private reload(load?: () => Promise<TimePanelData>): Promise<void> {
		if (!load) return Promise.resolve();
		this.reloading = this.reloading.then(async () => {
			try {
				this.adopt(await load());
			} catch (err) {
				this.status = `reload failed: ${err instanceof Error ? err.message : String(err)}`;
				log.warn('panel reload failed: %s', String(err));
				this.tui.requestRender();
			}
		});
		return this.reloading;
	}

	handleInput(data: string): void {
		const cycleWindow = this.data.onCycleWindow;
		if (matchesKey(data, 't') && cycleWindow) {
			void this.reload(cycleWindow);
			return;
		}
		const shiftDay = this.data.onShiftDay;
		if (shiftDay) {
			if (matchesKey(data, 'left')) {
				void this.reload(() => shiftDay(-1));
				return;
			}
			if (matchesKey(data, 'right')) {
				void this.reload(() => shiftDay(1));
				return;
			}
		}
		if (matchesKey(data, 'e') && this.data.onExport) {
			void this.exportNow();
			return;
		}
		if (matchesKey(data, 'v') && this.data.timelines) {
			this.view = this.view === 'projects' ? 'timeline' : 'projects';
			log.debug('panel view -> %s', this.view);
			this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		if (this.view === 'timeline') {
			if (matchesKey(data, 'escape') || matchesKey(data, 'q')) {
				this.done();
				return;
			}
			if (matchesKey(data, 'up') || matchesKey(data, 'k')) this.cursor--;
			else if (matchesKey(data, 'down') || matchesKey(data, 'j')) this.cursor++;
			const total = (this.data.timelines ?? []).reduce((n, tl) => n + tl.episodes.length, 0);
			if (total > 0) this.cursor = Math.min(Math.max(this.cursor, 0), total - 1);
			else this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		const rows = this.flat();
		const current = rows[this.cursor];
		if (matchesKey(data, 'escape') || matchesKey(data, 'q')) {
			this.done();
			return;
		}
		if (matchesKey(data, 'up') || matchesKey(data, 'k')) {
			this.cursor--;
			this.clampCursor();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, 'down') || matchesKey(data, 'j')) {
			this.cursor++;
			this.clampCursor();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, 'enter') || matchesKey(data, 'return')) {
			if (current?.childIndex === null) {
				const p = this.data.projects[current.projectIndex];
				if (p.children.length > 1) {
					if (this.expanded.has(p.key)) this.expanded.delete(p.key);
					else this.expanded.add(p.key);
					this.clampCursor();
					this.tui.requestRender();
				}
			}
			return;
		}
		if (matchesKey(data, 'left')) {
			if (current?.childIndex !== null) {
				this.cursor--;
			} else if (current) {
				const p = this.data.projects[current.projectIndex];
				this.expanded.delete(p.key);
			}
			this.clampCursor();
			this.tui.requestRender();
			return;
		}
		this.tui.requestRender();
	}
}
