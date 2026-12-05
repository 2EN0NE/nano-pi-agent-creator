/**
 * 装配面板（ADR-0127 D4 / `docs/ui/template-ui/AGENTS.md` §7.3.1 三铁律）。
 *
 * 三铁律：① 所有视图 `render()` 行数恒定（不足补空行）② 键位一律 `matchesKey`
 * ③ 主视图（`ctx.ui.custom` 不传 `overlay` —— 交给调用方）。
 * 信息架构：master-detail —— 一级 = 判定历史（20 条，滚动切片）+ 配置/开关三个固定条目，
 * 二级 = 单次判定详情 / 配置详情。页脚固定三行（本页说明 / 选中项上下文 / 键位）。
 */

import { Key, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { statusWord } from '@zenone/pi-tui-helpers';
import type { AssemblyRecord } from './runtime.js';

/** 固定总高：标题 + 当前 + 分隔 + 列表 5 + 固定条目 4 + 页脚 3（不足补空行） */
export const PANEL_ROWS = 18;
const LIST_ROWS = 5;
const HISTORY_LIMIT = 20;

export interface PanelState {
	mode: 'list' | 'record' | 'config';
	cursor: number;
	scrollOffset: number;
	/** 从面板打开时的视图恢复（§3.7 重入保持视图） */
	previous?: { mode: 'list' | 'record' | 'config'; cursor: number; scrollOffset: number };
}

export interface PanelInput {
	records: AssemblyRecord[];
	config: {
		path: string;
		lines: number;
		enabled: boolean;
		warmupEnabled: boolean;
		compressionEnabled: boolean;
		pin: string | null;
		deciders: string[];
		minConfidence: number;
		/** 链尾非法已被回退成内置单环 rule（ADR-0128 D2，必须可见） */
		chainFallback?: boolean;
	};
	theme?: { fg?: (color: string, text: string) => string; dim?: (text: string) => string };
	actions: {
		toggleAssembly: () => void;
		toggleWarmup: () => void;
		toggleCompression: () => void;
		pin: (packId: string) => void;
		unpin: () => void;
		reresolve: () => void;
		/** 出口：报出该判定装的文件绝对路径（ADR-0112「可执行出口」） */
		openPackFile: (record: AssemblyRecord) => void;
	};
	done: () => void;
}

type Switch = 'assembly' | 'warmup' | 'compression';

type Row =
	{ kind: 'record'; index: number } | { kind: 'config' } | { kind: 'switches'; which: Switch };

export class AssemblyPanel {
	private mode: PanelState['mode'] = 'list';
	private cursor = 0;
	private scrollOffset = 0;
	private previous: PanelState['previous'];

	private input: PanelInput;

	constructor(input: PanelInput) {
		this.input = input;
	}

	/** 动作后原地刷新数据（视图状态保持不变，§3.7） */
	refresh(patch: { records?: PanelInput['records']; config?: PanelInput['config'] }): void {
		this.input = {
			...this.input,
			...(patch.records ? { records: patch.records } : {}),
			...(patch.config ? { config: patch.config } : {}),
		};
		this.clamp();
	}

	/** 从上次视图恢复（§3.7）：条目变少时夹紧选中项 */
	restoreView(state?: PanelState): void {
		if (!state) return;
		this.mode = state.mode;
		this.cursor = state.cursor;
		this.scrollOffset = state.scrollOffset;
		this.clamp();
	}

	getView(): PanelState {
		return {
			mode: this.mode,
			cursor: this.cursor,
			scrollOffset: this.scrollOffset,
			previous: this.previous,
		};
	}

	invalidate(): void {
		// 无缓存渲染，无需处理
	}

	private rows(): Row[] {
		const records = this.input.records.slice(-HISTORY_LIMIT);
		const rows: Row[] = records.map((_r, i) => ({ kind: 'record', index: i }));
		rows.push({ kind: 'config' });
		rows.push({ kind: 'switches', which: 'assembly' });
		rows.push({ kind: 'switches', which: 'warmup' });
		rows.push({ kind: 'switches', which: 'compression' });
		return rows;
	}

	private clamp(): void {
		const total = this.rows().length;
		this.cursor = Math.max(0, Math.min(this.cursor, total - 1));
		const recordCount = Math.min(this.input.records.length, HISTORY_LIMIT);
		// 记录区之外（固定条目）不滚动；记录区内保证选中项在视口里
		if (this.cursor < this.scrollOffset) this.scrollOffset = this.cursor;
		if (this.cursor < recordCount && this.cursor >= this.scrollOffset + LIST_ROWS)
			this.scrollOffset = this.cursor - LIST_ROWS + 1;
		const maxOffset = Math.max(0, recordCount - LIST_ROWS);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));
	}

	handleInput(data: string): void {
		const rows = this.rows();

		if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
			if (this.mode !== 'list') {
				this.mode = 'list';
				return;
			}
			this.input.done();
			return;
		}

		if (matchesKey(data, Key.up)) {
			this.cursor = Math.max(0, this.cursor - 1);
			this.clamp();
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.cursor = Math.min(rows.length - 1, this.cursor + 1);
			this.clamp();
			return;
		}

		const row = rows[this.cursor];

		if (matchesKey(data, Key.space)) {
			// Enter 只进入/编辑，Space 才切换状态（§3.6）
			if (row?.kind === 'switches') this.toggle(row.which);
			return;
		}

		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			if (!row) return;
			if (row.kind === 'record') {
				this.previous = {
					mode: 'list',
					cursor: this.cursor,
					scrollOffset: this.scrollOffset,
				};
				this.mode = 'record';
				return;
			}
			if (row.kind === 'config') {
				this.previous = {
					mode: 'list',
					cursor: this.cursor,
					scrollOffset: this.scrollOffset,
				};
				this.mode = 'config';
				return;
			}
			this.toggle(row.which);
			return;
		}

		if (matchesKey(data, 'p')) {
			// pin 是状态开关：已 pin 同一个包时再按 `p` 就是解除固定（ADR-0127 D4）
			const rec = this.selectedRecord();
			if (!rec?.packId) return;
			if (this.input.config.pin === rec.packId) this.input.actions.unpin();
			else this.input.actions.pin(rec.packId);
			return;
		}
		if (matchesKey(data, 'o')) {
			// 出口：报出该判定装的文件路径（面板不是终点，见 ADR-0112）
			const rec = this.selectedRecord();
			if (rec) this.input.actions.openPackFile(rec);
			return;
		}
		if (matchesKey(data, 'r')) {
			this.input.actions.reresolve();
		}
	}

	/** 当前选中的判定（列表模式看游标所在行；详情模式直接看游标） */
	private selectedRecord(): AssemblyRecord | null {
		const records = this.input.records.slice(-HISTORY_LIMIT);
		if (this.mode === 'record') return records[this.cursor] ?? null;
		const row = this.rows()[this.cursor];
		return row?.kind === 'record' ? (records[row.index] ?? null) : null;
	}

	private toggle(which: Switch): void {
		if (which === 'assembly') this.input.actions.toggleAssembly();
		else if (which === 'warmup') this.input.actions.toggleWarmup();
		else this.input.actions.toggleCompression();
	}

	private fg(color: string, text: string): string {
		return this.input.theme?.fg?.(color, text) ?? text;
	}

	private dim(text: string): string {
		return this.input.theme?.dim?.(text) ?? text;
	}

	render(width: number): string[] {
		const w = Math.max(20, width);
		const lines: string[] = [];
		const add = (s: string): void => {
			lines.push(truncateToWidth(s, w));
		};

		const title =
			this.mode === 'list'
				? '装配'
				: this.mode === 'record'
					? '装配 · 判定详情'
					: '装配 · 配置';
		add(this.fg('accent', `── smart-context ${title}`));
		add(this.currentLine());
		add(this.dim(`  ${'─'.repeat(Math.max(0, w - 4))}`));

		if (this.mode === 'list') this.renderList(add);
		else if (this.mode === 'record') this.renderRecord(add);
		else this.renderConfig(add);

		// 页脚贴底：先把正文补到 PANEL_ROWS-3，再追加页脚三行（§3.8 页脚位置固定）
		while (lines.length < PANEL_ROWS - 3) add('');
		this.renderFooter(add);

		while (lines.length < PANEL_ROWS) add('');
		return lines.slice(0, PANEL_ROWS);
	}

	private currentLine(): string {
		// 状态词统一为「已启用 / 已停用」（ADR-0139 D1），不再用 on/off
		const enabled = this.input.config.enabled ? '已启用' : '已停用';
		const pin = this.input.config.pin ? `pin=${this.input.config.pin}` : '自动';
		return `  ${enabled}  决策器 ${this.input.config.deciders.join(' → ')}  ${pin}`;
	}

	private renderList(add: (s: string) => void): void {
		const records = this.input.records.slice(-HISTORY_LIMIT);
		// 记录区：行数恒定（不足补空行），选中项永远落在视口内
		if (records.length === 0) {
			add(this.dim('  还没有判定记录：切换一次模型（或 /model）就会产生一条。'));
			for (let i = 1; i < LIST_ROWS; i += 1) add('');
		} else {
			const page = records.slice(this.scrollOffset, this.scrollOffset + LIST_ROWS);
			for (let i = 0; i < LIST_ROWS; i += 1) {
				const rec = page[i];
				if (!rec) {
					add('');
					continue;
				}
				const idx = this.scrollOffset + i;
				add(`${idx === this.cursor ? '>' : ' '} ${this.recordText(rec)}`);
			}
		}

		// 固定条目（配置 / 两个开关）：不滚动，游标可进入
		add(this.dim(`  ── 配置与开关 ${this.pageInfo(records.length)}`));
		const fixed = this.fixedRows();
		fixed.forEach((row, i) => {
			const idx = records.length + i;
			add(`${idx === this.cursor ? '>' : ' '} ${this.rowText(row)}`);
		});
	}

	private fixedRows(): Row[] {
		return [
			{ kind: 'config' },
			{ kind: 'switches', which: 'assembly' },
			{ kind: 'switches', which: 'warmup' },
			{ kind: 'switches', which: 'compression' },
		];
	}

	private pageInfo(recordCount: number): string {
		if (recordCount <= LIST_ROWS) return `(共 ${recordCount} 条判定)`;
		const from = this.scrollOffset + 1;
		const to = Math.min(this.scrollOffset + LIST_ROWS, recordCount);
		return `(${from}-${to}/${recordCount} 条判定)`;
	}

	private recordText(rec: AssemblyRecord): string {
		const t = rec.ts.slice(11, 19);
		const pack = rec.packId ?? `失败:${rec.failure?.kind ?? '?'}`;
		const conf = rec.confidence !== undefined ? ` p=${rec.confidence.toFixed(2)}` : '';
		const eff =
			rec.effectiveDeciderId && rec.effectiveDeciderId !== rec.deciderId
				? ` (${rec.effectiveDeciderId} 接手)`
				: '';
		return `${t}  ${rec.model.id}${conf}  → ${pack}${eff}  ${rec.latencyMs}ms`;
	}

	private rowText(row: Row): string {
		if (row.kind === 'record') {
			const rec = this.input.records.slice(-HISTORY_LIMIT)[row.index];
			return rec ? this.recordText(rec) : '';
		}
		if (row.kind === 'config') {
			return `配置：${this.input.config.path}  (${this.input.config.lines} 行)`;
		}
		if (row.which === 'assembly') {
			return `开关：装配 ${onOff(this.input.config.enabled)}`;
		}
		if (row.which === 'warmup') {
			return `开关：预热 ${onOff(this.input.config.warmupEnabled)}`;
		}
		return `开关：压缩 ${onOff(this.input.config.compressionEnabled)}`;
	}

	private renderRecord(add: (s: string) => void): void {
		const records = this.input.records.slice(-HISTORY_LIMIT);
		const rec = records[this.cursor];
		if (!rec) {
			add(this.dim('  该判定已不在历史中（历史窗口滚动）。按 Esc 返回。'));
			for (let i = 1; i < 10; i += 1) add('');
			return;
		}
		add(`  时间：${rec.ts}`);
		add(`  模型：${rec.model.provider}/${rec.model.id}（${rec.family}）`);
		add(`  包：${rec.packId ?? '<未装配>'}${rec.chars ? `  ${rec.chars} 字节` : ''}`);
		add(
			`  决策器：${rec.deciderId}${rec.effectiveDeciderId ? `；实际产出：${rec.effectiveDeciderId}` : ''}`,
		);
		add(
			`  耗时：${rec.latencyMs}ms${rec.confidence !== undefined ? `  置信度 ${rec.confidence.toFixed(2)}` : ''}`,
		);
		add(`  来源：${rec.source === 'pin' ? '手动 pin' : '自动'}`);
		if (rec.failure) add(`  失败：${rec.failure.kind} — ${rec.failure.detail}`);
		for (const f of rec.files ?? []) add(this.dim(`  文件：${f}`));
	}

	private renderConfig(add: (s: string) => void): void {
		const c = this.input.config;
		add(`  文件：${c.path}`);
		add(`  行数：${c.lines}`);
		add(`  决策器链：${c.deciders.join(' → ')}`);
		if (c.chainFallback) add(this.dim('  降级链非法：已回退内置 rule（链尾必须是 rule）'));
		add(`  置信度门槛：${c.minConfidence}`);
		add(
			`  pin：${c.pin ?? '<无>'}   预热：${onOff(c.warmupEnabled)}   装配：${onOff(c.enabled)}   压缩：${onOff(c.compressionEnabled)}`,
		);
		add(this.dim('  可用出口：直接编辑该文件，或打开 /prompt 面板看「模型指导」条目。'));
		for (let i = 0; i < 3; i += 1) add('');
	}

	private renderFooter(add: (s: string) => void): void {
		const rows = this.rows();
		const row = rows[this.cursor];
		const meaning =
			this.mode === 'list'
				? '判定历史：切模型或手动 pin 各产生一条；选中可看详情'
				: this.mode === 'record'
					? '单次判定详情：谁做的决定、装了什么、耗时多少'
					: '配置概览：装配读的映射与开关状态';
		const context =
			row?.kind === 'record'
				? '选中一条判定：Enter 看详情，p 钉住/解除，o 报出包文件路径'
				: row?.kind === 'config'
					? 'Enter 查看配置路径与行数'
					: 'Space 切换开关状态';
		add(this.dim(`  ${meaning}`));
		add(this.dim(`  ${context}`));
		// 命令等价的关键操作必须在 footer 里 accent + 明确文字（ADR-0139 D2/D6）。
		// `o 包文件` 不在本行重复：上一行 context 已写清「o 报出包文件路径」；键位行留出宽度，
		// `?` 帮助提示才能注入本行（放不下时提示让位、而不是截掉 `Esc 返回`，见 withPluginHelp）。
		const marks = [
			this.fg('accent', 'Space 装配开关'),
			this.fg('accent', 'p 钉住/解除'),
			this.dim('r 重新判定'),
		].join(this.dim('   '));
		add(`  ${this.dim('↑↓ 移动   Enter 进入   ')}${marks}${this.dim('   Esc 返回')}`);
	}
}

/**
 * 开关状态词：与全仓口径一致（`已启用 / 已停用`，见迁移档「固定动作 3」）。
 * 不要再写 `开 / 关`——同一屏的 `currentLine` 用的是 `已启用 / 已停用`。
 */
function onOff(v: boolean): string {
	return statusWord(v);
}
