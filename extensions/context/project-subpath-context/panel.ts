/**
 * `/subpath` 面板（ADR-0152 D6）：master-detail 四分区，一级只列分区、`enter` 进二级页。
 *
 * 视觉口径（ADR-0084 / docs/ui/template-ui/）：顶框嵌英文名、底框纯横线、无角无竖线，
 * 每行 `truncateToWidth` 兜底，对齐只用 `visibleWidth`（`padCell`）。
 * `render()` 里不写任何外部状态——滚动与光标都由输入处理推进（lint:tui 的 render-mutation 规则）。
 */

import { Key, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { Component } from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';
import type { MissedRules, FileRow, SkillRow } from './view.js';

export type ConfigLayer = 'user' | 'project';

/**
 * 某一段规则的两个视角（ADR-0152 D6/D8）：
 * - `own`：**本层文件里自己声明**的列表；undefined = 本层没声明这个键；
 * - `effective`：合并后的生效值；
 * - `source`：生效值来自哪一层（`default` = 内置默认，本层与另一层都没声明）。
 *
 * 三者必须同时可见：只显示生效值会让「在 user 层改了却没变化」无法自证。
 */
export interface SegmentRules {
	own: string[] | undefined;
	effective: string[];
	source: ConfigLayer | 'default';
}

export interface PanelSnapshot {
	enabled: boolean;
	layer: ConfigLayer;
	tools: string[];
	rules: { ancestor: SegmentRules; descendant: SegmentRules };
	/** 另一层自己的声明（未声明为 undefined），供 D6「同时显示下层值」 */
	other: { layer: ConfigLayer; ancestor: string[] | undefined; descendant: string[] | undefined };
	instructions: FileRow[];
	skills: SkillRow[];
	misses: MissedRules;
}

export interface PanelDeps {
	theme: Theme;
	snapshot: () => PanelSnapshot;
	/** 触发重绘（`ui.custom` 给的 tui.requestRender） */
	refresh: () => void;
	/** 关闭面板 */
	close: () => void;
	/** 保存某段的规则列表到当前层 */
	saveRules: (segment: 'ancestor' | 'descendant', rules: string[]) => void;
	/** `l`：切换配置层（`Tab` 按 AGENTS.md §6.1 留给一级 tab，本面板一级是列表，不占用） */
	switchLayer: () => void;
	/** `r`：清空祖先段扫描缓存并重扫 */
	rescan: () => void;
	/** `p`：按 cwd 相对路径读回正文（读不到返回 undefined） */
	readPreview: (displayPath: string) => string | undefined;
	/** 规则编辑入口（`ctx.ui.input`），返回 undefined = 取消。当前值由面板拼进 title（pi 的 input 只有 placeholder） */
	input: (title: string) => Promise<string | undefined>;
	/** 用户可见提示（`ctx.ui.notify`）：写操作的边界情形必须说出来，不能静默改动另一层 */
	notify: (message: string, level: 'info' | 'warning') => void;
}

const SECTIONS = ['状态', '规则', '已加载', '跳过 · 落空'] as const;
const LEFT_WIDTH = 28;
/** 二级页可视行数（与 custom-compaction/policy-ui.ts 的 VIEWPORT 同口径）。 */
const VISIBLE_ROWS = 6;
/**
 * 行数恒定（docs/ui/template-ui/AGENTS.md 7.3.1 铁律①）：`ui.custom` 主视图下行数一变就会
 * 挤动输入区、fullscreen 下还会渲染溢出。所有视图共用同一个 body 高度，不足补空行。
 * body 里最长的是规则页：二级 tab + 来源行 + 6 行列表 + 范围行 = 9。
 * 总高 18 = 24 行终端 − 6（header/状态栏/输入框，与 policy-ui 同预算）。
 */
const BODY_ROWS = 9;
export const PANEL_ROWS = 18;

export type SubpathPanel = Component & {
	handleInput(data: string): void;
	canOpenHelp(): boolean;
};

export function createSubpathPanel(deps: PanelDeps): SubpathPanel {
	const { theme, snapshot } = deps;
	const accent = (text: string) => theme.fg('accent', text);
	const dim = (text: string) => theme.fg('dim', text);
	const muted = (text: string) => theme.fg('muted', text);

	let section = 0;
	let detail = false;
	let sub = 0;
	/** 每个分区的光标位置（切分区回来不丢） */
	let index = 0;
	let preview = false;
	let filter = '';
	let filtering = false;

	const pad = (text: string, target: number) =>
		text + ' '.repeat(Math.max(0, target - visibleWidth(text)));

	const clip = (text: string, target: number) => truncateToWidth(text, Math.max(1, target), '…');

	const segmentRules = (data: PanelSnapshot, segment: 'ancestor' | 'descendant') =>
		data.rules[segment];

	/** 编辑/展示用的列表：本层声明过就用本层的，否则用生效值（并在标题行标明来源）。 */
	const displayRules = (data: PanelSnapshot, segment: 'ancestor' | 'descendant') => {
		const rules = segmentRules(data, segment);
		return rules.own ?? rules.effective;
	};

	/**
	 * 写操作（改/删）只作用于**本层已声明**的列表；未声明时返回 undefined。
	 *
	 * 本层未声明该键时 `displayRules()` 给的是另一层（或内置默认）的生效值——把它整段写回本层
	 * 会把别人的声明固化成自己的显式键：数组是整段替换，之后被复制的那一层再改什么都不再生效，
	 * 而 `user` 层是全局的，等于「在一个项目里加一条规则，把它变成了所有项目的基线」。
	 * 新增（`a`）在未声明时只写本层声明 + 这一次（见 handleInput），改/删则拒绝并说明原因。
	 */
	const ownRules = (data: PanelSnapshot, segment: 'ancestor' | 'descendant') =>
		segmentRules(data, segment).own;

	const refuseUndeclared = (
		data: PanelSnapshot,
		segment: 'ancestor' | 'descendant',
		action: '修改' | '删除',
	): false => {
		deps.notify(
			`本层未声明该键（当前显示的是 ${segmentRules(data, segment).source} 的生效值），无法在本层${action}；按 a 可在本层新建列表`,
			'warning',
		);
		return false;
	};

	/** D6：本层/另层/生效来源三件事必须在编辑界面同时可见。 */
	function provenance(data: PanelSnapshot, segment: 'ancestor' | 'descendant'): string {
		const rules = segmentRules(data, segment);
		const otherRules = segment === 'ancestor' ? data.other.ancestor : data.other.descendant;
		const ownLabel = rules.own ? `${rules.own.length} 条` : '未声明';
		const otherLabel = otherRules ? `${otherRules.length} 条` : '未声明';
		return `本层 ${ownLabel} · ${data.other.layer} ${otherLabel} · 生效自 ${rules.source}`;
	}

	function statusSummary(data: PanelSnapshot): string {
		const total = data.instructions.length;
		const sent = data.instructions.filter((row) => row.sent).length;
		const stale = data.instructions.filter((row) => row.stale).length;
		// 空态用设计稿的措辞（docs/ui/project-subpath-context.md「空态与异常态」）：
		// 「0 已注入 · 0 未发」只把两个 0 摆出来，读的人仍分不清「没访问过文件」和「加载失败」。
		if (total === 0) return 'subctx:0 · 尚无子路径上下文';
		// 这里的 `subctx:N` 是**后代段**已加载份数，对应状态栏 `| subctx:P/D` 里斜杠后的 `D`
		// （ADR-0152「修订」）。把 N 换成 sent 会让同一标签在两处给出不同读数；
		// 已注入/未发另列，避免「3 已注入 · 2 未发」的自相矛盾。
		return `subctx:${total} 已加载 · ${sent} 已注入 · ${total - sent} 未发${stale > 0 ? ` · ${stale} stale` : ''}`;
	}

	function ruleSummary(data: PanelSnapshot): string {
		const stale = data.instructions.filter((row) => row.stale).length;
		return `后代 ${data.rules.descendant.effective.length} / 祖先 ${data.rules.ancestor.effective.length}${stale > 0 ? ` · ${stale} stale` : ''}`;
	}

	function loadedSummary(data: PanelSnapshot): string {
		return `${data.instructions.length} 文件 / ${data.skills.length} 技能`;
	}

	function skippedSummary(data: PanelSnapshot): string {
		const stale = data.instructions.filter((row) => row.stale).length;
		const missed = data.misses.ancestor.length + data.misses.descendant.length;
		return `${stale} / ${missed}`;
	}

	const SUMMARIES = [statusSummary, ruleSummary, loadedSummary, skippedSummary];

	/** 二级页的行（文本 + 可选动作数据），过滤在这里统一生效。 */
	interface Row {
		label: string;
		meta: string;
		/**
		 * 规则页专用：该行对应 `displayRules()` 里的下标。过滤只改变**可见**集合，
		 * 编辑/删除必须按这个下标定位，否则会改到「过滤前的第 N 条」。
		 */
		sourceIndex?: number;
	}

	function detailRows(data: PanelSnapshot): Row[] {
		const matches = (text: string) =>
			filter === '' || text.toLowerCase().includes(filter.toLowerCase());
		if (section === 1) {
			const segment: 'ancestor' | 'descendant' = sub === 0 ? 'ancestor' : 'descendant';
			const rules = displayRules(data, segment);
			if (rules.length === 0) return [];
			return rules
				.map((pattern, position) => ({
					label: `${position + 1}  ${pattern}`,
					meta: '',
					sourceIndex: position,
				}))
				.filter((row) => matches(row.label));
		}
		if (section === 2) {
			if (sub === 0) {
				return data.instructions
					.map((row) => ({
						label: row.displayPath,
						meta: `${row.sent ? '已发' : '未发'}${row.stale ? `  stale [${row.stale}]` : ''}`,
					}))
					.filter((row) => matches(row.label));
			}
			return data.skills
				.map((row: SkillRow) => ({
					label: row.name,
					meta: `${row.displayPath}  ${row.sent ? '已发' : '未发'}`,
				}))
				.filter((row) => matches(row.label));
		}
		const missed: Row[] = [];
		// D8：每条落空规则都要能看出「在哪一层配的」——规则整段来自同一层，故段级来源即该条来源。
		for (const [label, segment, list] of [
			['祖先段', 'ancestor', data.misses.ancestor],
			['后代段', 'descendant', data.misses.descendant],
		] as const) {
			const source = segmentRules(data, segment).source;
			for (const miss of list) {
				missed.push({
					label: miss.pattern,
					meta: `${label} · 来自 ${source} · 扫描 ${miss.scanned} 个目录 · 0 命中`,
				});
			}
		}
		return missed.filter((row) => matches(row.label));
	}

	function staleRows(data: PanelSnapshot): Row[] {
		const rows: Row[] = [];
		for (const row of data.instructions) {
			if (row.stale) rows.push({ label: row.displayPath, meta: `stale [${row.stale}]` });
		}
		return rows;
	}

	function summaryRows(data: PanelSnapshot): Row[] {
		return sub === 0 ? staleRows(data) : detailRows(data);
	}

	function activeRows(data: PanelSnapshot): Row[] {
		if (section === 0) return [];
		if (section === 3) return summaryRows(data);
		return detailRows(data);
	}

	function keyHint(): string {
		if (detail) {
			if (section === 1) return '↑↓ 选择 · enter 编辑 · a 新增 · d 删除 · ←→ 切段 · esc 返回';
			if (section === 2) return '↑↓ 选择 · p 预览 · ←→ 切文件/技能 · esc 返回';
			return '↑↓ 选择 · ←→ 切跳过/落空 · r 重扫 · esc 返回';
		}
		return '↑↓ 选择 · enter 进入 · l 切层 · / 过滤 · r 重扫 · q 关闭';
	}

	function renderNav(data: PanelSnapshot, width: number): string[] {
		const lines: string[] = [];
		const rightWidth = Math.max(10, width - 2 - LEFT_WIDTH - 2);
		for (const [position, name] of SECTIONS.entries()) {
			const cursor = position === section ? accent('› ') : '  ';
			const label = clip(name, LEFT_WIDTH - 2);
			const summarize = SUMMARIES[position];
			const summary = summarize ? summarize(data) : '';
			const row = `${cursor}${pad(label, LEFT_WIDTH - 2)}  ${clip(summary, rightWidth)}`;
			lines.push(position === section ? theme.bold(row) : row);
		}
		return lines;
	}

	function renderDetail(data: PanelSnapshot): string[] {
		const lines: string[] = [];
		const rows = activeRows(data);
		const mark = (position: number) => (sub === position ? '·' : '');
		const SUBTAB_LABELS: Record<number, readonly [string, string]> = {
			1: ['祖先', '后代'],
			2: ['文件', '技能'],
			3: ['跳过', '落空'],
		};
		const labels = SUBTAB_LABELS[section] ?? ['', ''];
		lines.push(dim(`  [${labels[0]}${mark(0)}] ${labels[1]}${mark(1)}`));
		if (section === 1) {
			const segment: 'ancestor' | 'descendant' = sub === 0 ? 'ancestor' : 'descendant';
			lines.push(dim(`  ${provenance(data, segment)}`));
		}
		if (rows.length === 0) {
			lines.push(muted(section === 1 ? '  (空)' : '  (无条目)'));
			return lines;
		}
		const offset = Math.max(0, Math.min(index - VISIBLE_ROWS + 1, rows.length - VISIBLE_ROWS));
		const start = offset;
		for (const [position, row] of rows.slice(start, start + VISIBLE_ROWS).entries()) {
			const absolute = start + position;
			const cursor = absolute === index ? accent('› ') : '  ';
			lines.push(
				`${cursor}${clip(row.label, 40)}${row.meta ? `  ${muted(clip(row.meta, 26))}` : ''}`,
			);
		}
		if (rows.length > VISIBLE_ROWS) {
			lines.push(
				dim(
					`  rows ${start + 1}-${Math.min(start + VISIBLE_ROWS, rows.length)} of ${rows.length}`,
				),
			);
		}
		return lines;
	}

	function renderPreview(data: PanelSnapshot): string[] {
		const row = previewRow(data);
		if (!row) return [muted('  (无可预览条目)')];
		const body = deps.readPreview(row);
		if (body === undefined) return [muted('  (正文已不可读)')];
		const lines = [dim(`  预览 ${clip(row, 60)}`)];
		for (const line of body.split('\n').slice(0, VISIBLE_ROWS - 2)) lines.push(`  ${line}`);
		return lines;
	}

	function previewRow(data: PanelSnapshot): string | undefined {
		if (section !== 2 || sub !== 0) return undefined;
		const rows = activeRows(data);
		return rows[index]?.label;
	}

	return {
		canOpenHelp: () => !filtering,
		render(width: number): string[] {
			const data = snapshot();
			const lines: string[] = [];
			lines.push(
				accent(
					truncateToWidth(
						`── project-subpath-context ${'─'.repeat(Math.max(0, width - 27))}`,
						width,
					),
				),
			);
			lines.push(
				truncateToWidth(
					`  ${dim('层')} ${data.layer} · ${data.enabled ? 'enabled on' : 'enabled off'} · ${dim('tools')} ${data.tools.join(',') || '(空)'}`,
					width,
				),
			);
			lines.push(dim(`  ${'─'.repeat(Math.max(0, width - 2))}`));

			let body: string[];
			if (preview && section === 2) body = renderPreview(data);
			else if (detail) body = renderDetail(data);
			else body = renderNav(data, width);
			// 固定行高：短视图补空行（不能靠「内容多少」决定高度，见 BODY_ROWS 注释）。
			for (let row = 0; row < BODY_ROWS; row += 1) lines.push(body[row] ?? '');

			lines.push(dim(`  ${'─'.repeat(Math.max(0, width - 2))}`));
			// 已做边界（ADR-0152 D4）：首屏常驻，不藏进帮助页。
			// 不再专门加分隔线：底框前只留 18 行预算（见 PANEL_ROWS）。
			lines.push(
				dim(
					truncateToWidth(
						'  AGENTS.md 的祖先加载归 pi 原生（到 /），本插件不重复。',
						width,
					),
				),
			);
			lines.push(
				dim(
					truncateToWidth(
						'  prompts/themes 属注册类资源，不归本插件；skills 祖先链止于 git 仓库根。',
						width,
					),
				),
			);
			// 过滤行常驻（未过滤时为空白行）：这是保持行数恒定的代价，也让过滤态不抖一行。
			lines.push(filtering ? truncateToWidth(`  /${filter}`, width) : '');
			lines.push(truncateToWidth(`  ${dim(keyHint())}`, width));
			lines.push(accent('─'.repeat(Math.max(0, width))));
			return lines.map((line) => truncateToWidth(line, width));
		},

		invalidate(): void {
			// 无缓存
		},

		handleInput(data: string): void {
			const snap = snapshot();

			if (filtering) {
				if (matchesKey(data, Key.escape)) {
					filtering = false;
					filter = '';
				} else if (matchesKey(data, Key.enter)) {
					filtering = false;
				} else if (matchesKey(data, Key.backspace)) {
					filter = filter.slice(0, -1);
				} else if (data.length === 1 && data >= ' ') {
					filter += data;
				}
				index = 0;
				deps.refresh();
				return;
			}

			if (matchesKey(data, Key.escape)) {
				if (preview) preview = false;
				else if (detail) detail = false;
				else return deps.close();
				deps.refresh();
				return;
			}
			if (data === 'q' && !detail) return deps.close();
			if (data === 'l') {
				deps.switchLayer();
				deps.refresh();
				return;
			}
			if (data === 'r') {
				deps.rescan();
				deps.refresh();
				return;
			}
			if (data === '/') {
				filtering = true;
				filter = '';
				deps.refresh();
				return;
			}

			const rows = detail ? activeRows(snap) : [];

			if (matchesKey(data, Key.up)) {
				if (detail) index = Math.max(0, index - 1);
				else section = Math.max(0, section - 1);
				deps.refresh();
				return;
			}
			if (matchesKey(data, Key.down)) {
				if (detail) index = Math.min(Math.max(0, rows.length - 1), index + 1);
				else section = Math.min(SECTIONS.length - 1, section + 1);
				deps.refresh();
				return;
			}
			// 换子页必须把光标复位：`index` 是可见集合里的下标，上一段的位置在新段里可能越界
			// （祖先 7 条走到末行，切到只有 1 条的后代段），届时渲染不出光标、`enter`/`d` 静默失效。
			if (matchesKey(data, Key.left)) {
				if (detail && sub !== 0) {
					sub = 0;
					index = 0;
				}
				deps.refresh();
				return;
			}
			if (matchesKey(data, Key.right)) {
				if (detail && sub !== 1) {
					sub = 1;
					index = 0;
				}
				deps.refresh();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				if (!detail) {
					if (section === 0) return deps.refresh();
					detail = true;
					index = 0;
					sub = 0;
					deps.refresh();
					return;
				}
				if (section === 1) {
					const segment: 'ancestor' | 'descendant' =
						sub === 0 ? 'ancestor' : 'descendant';
					// 用**渲染出来的这一行**回指全集下标：过滤态下 index 只是可见游标。
					const target = activeRows(snap)[index]?.sourceIndex;
					if (target === undefined) return;
					const own = ownRules(snap, segment);
					if (own === undefined) return void refuseUndeclared(snap, segment, '修改');
					const rules = [...own];
					const current = rules[target];
					if (current === undefined) return;
					void (async () => {
						const next = await deps.input(`规则（当前：${current}，直接回车保留）`);
						if (next === undefined || next === current) return;
						const updated = rules.map((rule, position) =>
							position === target ? next : rule,
						);
						deps.saveRules(segment, updated);
						deps.refresh();
					})();
					return;
				}
				return deps.refresh();
			}
			if (data === 'p' && section === 2) {
				if (!detail) {
					detail = true;
					index = 0;
					sub = 0;
				}
				preview = !preview;
				deps.refresh();
				return;
			}
			if (data === 'a' && detail && section === 1) {
				const segment: 'ancestor' | 'descendant' = sub === 0 ? 'ancestor' : 'descendant';
				void (async () => {
					const next = await deps.input('新增规则（如 README.md 或 docs/**/*.md）');
					if (next === undefined || next.trim() === '') return;
					// 本层已声明 → 追加到本层；未声明 → 只写这一条（不把另一层的生效值一起搬进本层）。
					// 「本层此前未声明」这条提示归 `saveRules` 发：只有它知道写入是否成功、是否被另一层
					// 压住。面板在这里无条件发，失败时也会说「已在本层新建列表」，与「保存失败」自相矛盾。
					const base = ownRules(snapshot(), segment) ?? [];
					deps.saveRules(segment, [...base, next.trim()]);
					deps.refresh();
				})();
				return;
			}
			if (data === 'd' && detail && section === 1) {
				const segment: 'ancestor' | 'descendant' = sub === 0 ? 'ancestor' : 'descendant';
				const own = ownRules(snap, segment);
				if (own === undefined) return void refuseUndeclared(snap, segment, '删除');
				const target = activeRows(snap)[index]?.sourceIndex;
				if (target === undefined) return;
				deps.saveRules(
					segment,
					own.filter((_, position) => position !== target),
				);
				index = Math.max(0, index - 1);
				deps.refresh();
			}
		},
	};
}
