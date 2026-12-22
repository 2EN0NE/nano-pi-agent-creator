/**
 * custom-compaction — `/custom-compaction-rule` 的底部主视图面板（ADR-0139 D2 / SPEC-0008）。
 *
 * 横排页签「反馈 / 建议 / 撤销」；反馈选择与建议/撤销的预览确认都在同一主视图内逐级往返，
 * 确认页默认焦点在返回。纯渲染 + 键盘导航，不直接写配置：动作交回调用方执行。
 */

import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder, type ThemeColors } from '@zenone/pi-tui-helpers';
import { methodLabel } from './labels.js';
import {
	buildRulePromotionPlan,
	buildRulePromotionPreview,
	type RulePromotionCandidate,
	type RulePromotionPlan,
	type RulePromotionUndoRecord,
} from './rule-promotion.js';
import type { PolicyConfig } from './policy.js';

export interface RulePromotionFeedbackView {
	ruleText: string;
	currentMethod: string;
	group?: string;
	methods: Array<{ id: string; label: string; description?: string }>;
}

export type RulePromotionPanelResult =
	| { action: 'cancel' }
	| { action: 'feedback'; methodId: string }
	| { action: 'feedback-unavailable' }
	| { action: 'ignore'; candidateKey: string }
	| { action: 'adopt'; plan: RulePromotionPlan }
	| { action: 'undo'; undoId: string };

export type RulePromotionTabId = 'feedback' | 'suggestions' | 'undos';

export interface RulePromotionView {
	tab: RulePromotionTabId;
	cursors: Record<RulePromotionTabId, number>;
}

export interface RulePromotionPanelOptions {
	cwd: string;
	policy: PolicyConfig;
	candidates: RulePromotionCandidate[];
	undos: RulePromotionUndoRecord[];
	feedback?: RulePromotionFeedbackView;
	/** 提交反馈后返回面板时的上下文结果提示 */
	notice?: string;
	initialView?: Partial<RulePromotionView>;
}

type Screen = 'tabs' | 'method' | 'confirm-adopt' | 'confirm-undo';

const TITLE = '── custom-compaction · 规则提升 ';
const TABS: Array<{ id: RulePromotionTabId; label: string }> = [
	{ id: 'feedback', label: '反馈' },
	{ id: 'suggestions', label: '建议' },
	{ id: 'undos', label: '撤销' },
];

function clamp(value: number, size: number): number {
	if (size <= 0) return 0;
	return Math.max(0, Math.min(value, size - 1));
}

function fitDetail(lines: string[], rows: number): string[] {
	if (rows <= 0) return [];
	if (lines.length <= rows) {
		return [...lines, ...Array.from({ length: rows - lines.length }, () => '')];
	}
	return [...lines.slice(0, rows - 1), `… 还有 ${lines.length - (rows - 1)} 行详情未显示`];
}

function undoDetails(undo: RulePromotionUndoRecord): string[] {
	return [
		`目标文件：${undo.targetPath}`,
		`恢复：规则 ${undo.ruleId} 的方法 ${methodLabel(undo.toMethod)}（${undo.toMethod}）→ ${methodLabel(undo.fromMethod)}（${undo.fromMethod}）`,
		...(undo.addedRuleId ? ['同时移除采纳时为该规则补写的稳定 id（回到采纳前形态）'] : []),
		'保留：同一配置中的其他规则与后续无关编辑',
		'目标规则已被后续改动、无法安全判断时会拒绝，并提示手动恢复路径',
	];
}

function emptyView(options: RulePromotionPanelOptions): RulePromotionView {
	if (options.initialView?.tab) {
		return {
			tab: options.initialView.tab,
			cursors: {
				feedback: options.initialView.cursors?.feedback ?? 0,
				suggestions: options.initialView.cursors?.suggestions ?? 0,
				undos: options.initialView.cursors?.undos ?? 0,
			},
		};
	}
	const tab: RulePromotionTabId = options.feedback
		? 'feedback'
		: options.candidates.length > 0
			? 'suggestions'
			: 'feedback';
	return {
		tab,
		cursors: { feedback: 0, suggestions: 0, undos: 0 },
	};
}

export class RulePromotionPanel implements Component {
	private screen: Screen = 'tabs';
	private view: RulePromotionView;
	private methodCursor = -1;
	private confirmChoice = 0;
	private adoptPlan?: RulePromotionPlan;
	private undo?: RulePromotionUndoRecord;
	private notice?: string;
	private readonly bodyRows: number;

	constructor(
		private readonly options: RulePromotionPanelOptions,
		private readonly colors: ThemeColors,
		private readonly done: (result: RulePromotionPanelResult) => void,
		terminalHeight: () => number = () => 24,
	) {
		this.view = emptyView(options);
		this.notice = options.notice;
		this.bodyRows = Math.max(2, Math.min(8, terminalHeight() - 8));
	}

	/** pi-tui Component 接口要求；本组件不缓存渲染结果 */
	invalidate(): void {}

	getView(): RulePromotionView {
		return { tab: this.view.tab, cursors: { ...this.view.cursors } };
	}

	private currentItems(): Array<{ value: string; kind: 'candidate' | 'undo' | 'feedback' }> {
		if (this.view.tab === 'feedback') {
			return this.options.feedback ? [{ value: 'feedback', kind: 'feedback' }] : [];
		}
		if (this.view.tab === 'suggestions') {
			return this.options.candidates.map((c, i) => ({
				value: `candidate:${i}`,
				kind: 'candidate' as const,
			}));
		}
		return this.options.undos.map((_, i) => ({ value: `undo:${i}`, kind: 'undo' as const }));
	}

	private cursor(): number {
		const size =
			this.view.tab === 'feedback'
				? this.options.feedback
					? 1
					: 0
				: this.view.tab === 'suggestions'
					? this.options.candidates.length
					: this.options.undos.length;
		const clamped = clamp(this.view.cursors[this.view.tab], size);
		this.view.cursors[this.view.tab] = clamped;
		return clamped;
	}

	private cycleTab(delta: number): void {
		const index = TABS.findIndex((t) => t.id === this.view.tab);
		const next = TABS[(index + delta + TABS.length) % TABS.length]!;
		this.view.tab = next.id;
		this.screen = 'tabs';
		this.methodCursor = -1;
		this.confirmChoice = 0;
		this.cursor();
	}

	private tabBar(): string {
		return TABS.map((tab) => {
			const count =
				tab.id === 'suggestions'
					? this.options.candidates.length
					: tab.id === 'undos'
						? this.options.undos.length
						: undefined;
			const label = count === undefined ? `[${tab.label}]` : `[${tab.label}(${count})]`;
			return tab.id === this.view.tab
				? this.colors.cyan(this.colors.bold(label))
				: this.colors.dim(label);
		}).join('  ');
	}

	private row(width: number): (content: string) => string {
		const inner = Math.max(1, width - 2);
		return (content: string) => ' ' + truncateToWidth(content, inner);
	}

	private frame(
		width: number,
		body: string[],
		description: string,
		context: string,
		keys: string,
	): string[] {
		const row = this.row(width);
		const bodyLines = Array.from({ length: this.bodyRows }, (_, i) =>
			i < body.length ? row(body[i] ?? '') : row(''),
		);
		const divider = truncateToWidth(this.colors.dim('─'.repeat(Math.max(0, width))), width);
		const lines: string[] = [
			truncateToWidth(this.colors.cyan(topBorder(TITLE, width)), width),
			row(` ${this.tabBar()}`),
			divider,
			...bodyLines,
			divider,
			row(this.colors.dim(` ${description}`)),
			row(this.colors.cyan(` ${context}`)),
			row(this.colors.dim(` ${keys}`)),
			truncateToWidth(bottomBorder(width), width),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	private renderTabs(width: number): string[] {
		if (this.view.tab === 'feedback') return this.renderFeedbackTab(width);
		if (this.view.tab === 'suggestions') return this.renderSuggestionsTab(width);
		return this.renderUndosTab(width);
	}

	private renderFeedbackTab(width: number): string[] {
		const feedback = this.options.feedback;
		const body: string[] = [];
		if (!feedback) {
			body.push(this.colors.dim('当前没有可反馈的自动规则命中。'));
			body.push(this.colors.dim('先让一条自动规则实际命中并完成压缩，再运行此命令。'));
			body.push(this.colors.dim('手动压缩、重压、回退不算规则反馈。'));
			if (this.notice) body.push(this.colors.cyan(this.notice));
			return this.frame(
				width,
				body,
				'反馈只记录这次选择，不运行压缩、不改配置。',
				'当前没有可反馈命中；Tab/←→ 查看建议与撤销',
				'Tab/←→ 切页 · Esc 关闭',
			);
		}
		body.push(this.colors.dim(`最近自动压缩：${feedback.ruleText}`));
		body.push(this.colors.dim(`当前方法：${feedback.currentMethod}`));
		if (feedback.group !== undefined) body.push(this.colors.dim(`分组：${feedback.group}`));
		if (this.notice) body.push(this.colors.cyan(this.notice));
		const cursor = this.cursor();
		const line = `> 为这条规则建议其他方法`;
		body.push(this.colors.cyan(this.colors.bold(line)));
		return this.frame(
			width,
			body,
			'反馈只记录这次选择，不运行压缩、不改配置。',
			`已选第 ${cursor + 1}/1 条：Enter 选择替代方法；手动压缩、重压、回退不算反馈`,
			'↑↓ 选择 · Enter 选方法 · Tab/←→ 切页 · Esc 关闭',
		);
	}

	private renderMethodScreen(width: number): string[] {
		const feedback = this.options.feedback;
		if (!feedback) return this.renderFeedbackTab(width);
		const methods = feedback.methods;
		const body: string[] = [];
		if (methods.length === 0) {
			body.push(this.colors.dim('当前没有其它可用的压缩方法可替换。'));
			return this.frame(
				width,
				body,
				'只记录这次明确选择；选择后不会立即改配置。',
				'当前没有可用替代方法；Esc 返回反馈页',
				'Esc 返回反馈页',
			);
		}
		for (let i = 0; i < Math.min(4, this.bodyRows - 1); i++) {
			const method = methods[i];
			if (!method) {
				body.push('');
				continue;
			}
			const selected = i === this.methodCursor;
			const line = `${selected ? '>' : ' '} ${method.label} (${method.id})`;
			body.push(selected ? this.colors.cyan(this.colors.bold(line)) : line);
		}
		const detailRows = Math.max(0, this.bodyRows - Math.min(4, this.bodyRows - 1));
		const detail = [
			`参照：当时方法是 ${feedback.currentMethod}`,
			`规则：${feedback.ruleText}`,
			'选中的替代方法只作为这次人工反馈；确认采纳前不改配置。',
		];
		for (const line of fitDetail(detail, detailRows)) {
			body.push(line ? this.colors.dim(line) : '');
		}
		const context =
			this.methodCursor >= 0 && methods[this.methodCursor]
				? `已选方法：${methods[this.methodCursor]!.label}；Enter 记录这次反馈`
				: '未选择替代方法；↑↓ 选中后再 Enter 记录';
		return this.frame(
			width,
			body,
			'只记录这次明确选择；选择后不会立即改配置。',
			context,
			'↑↓ 选择替代方法 · Enter 记录 · Esc 返回反馈页',
		);
	}

	private renderSuggestionsTab(width: number): string[] {
		const items = this.options.candidates;
		const cursor = this.cursor();
		const body: string[] = [];
		if (items.length === 0) {
			body.push(this.colors.dim('当前没有规则提升建议。'));
			body.push(this.colors.dim('同一规则在 3 个独立会话明确选择替代方法后才形成建议。'));
			return this.frame(
				width,
				body,
				'建议来自多个独立会话的明确选择；采纳前必须确认。',
				'当前没有建议；Tab/←→ 返回反馈或查看撤销',
				'Tab/←→ 切页 · Esc 关闭',
			);
		}
		const visibleRows = Math.max(1, Math.min(4, this.bodyRows - 1));
		const start = Math.max(
			0,
			Math.min(cursor - visibleRows + 1, Math.max(0, items.length - visibleRows)),
		);
		for (let i = 0; i < visibleRows; i++) {
			const candidate = items[start + i];
			if (!candidate) {
				body.push('');
				continue;
			}
			const selected = start + i === cursor;
			const line = `${selected ? '>' : ' '} ${candidate.ruleText} → ${methodLabel(candidate.toMethod)}`;
			body.push(selected ? this.colors.cyan(this.colors.bold(line)) : line);
		}
		const selected = items[cursor];
		const detailRows = Math.max(0, this.bodyRows - visibleRows);
		const detail: string[] = [];
		if (selected) {
			const preview = buildRulePromotionPreview(
				this.options.cwd,
				this.options.policy,
				selected,
			);
			detail.push(
				`证据：${selected.sessions.length} 个独立会话明确选择（最近 ${selected.lastAt}）`,
				preview.summary,
				...preview.details,
			);
		}
		if (this.notice) detail.unshift(`注意：${this.notice}`);
		for (const line of fitDetail(detail, detailRows)) {
			body.push(line ? this.colors.dim(line) : '');
		}
		return this.frame(
			width,
			body,
			'建议来自多个独立会话的明确选择；采纳前必须确认。',
			selected
				? `已选第 ${cursor + 1}/${items.length} 条：Enter 预览确认，d 忽略（保留证据）`
				: '当前没有建议',
			'↑↓ 选择 · Enter 预览确认 · d 忽略 · Tab/←→ 切页 · Esc 关闭',
		);
	}

	private renderUndosTab(width: number): string[] {
		const items = this.options.undos;
		const cursor = this.cursor();
		const body: string[] = [];
		if (items.length === 0) {
			body.push(this.colors.dim('当前没有可撤销的规则提升记录。'));
			return this.frame(
				width,
				body,
				'撤销会先展示恢复内容与影响；无法安全判断时拒绝。',
				'当前没有可撤销记录；Tab/←→ 切页',
				'Tab/←→ 切页 · Esc 关闭',
			);
		}
		const visibleRows = Math.max(1, Math.min(4, this.bodyRows - 1));
		const start = Math.max(
			0,
			Math.min(cursor - visibleRows + 1, Math.max(0, items.length - visibleRows)),
		);
		for (let i = 0; i < visibleRows; i++) {
			const undo = items[start + i];
			if (!undo) {
				body.push('');
				continue;
			}
			const selected = start + i === cursor;
			const line = `${selected ? '>' : ' '} 规则 ${undo.ruleId} 恢复 ${methodLabel(undo.fromMethod)}`;
			body.push(selected ? this.colors.cyan(this.colors.bold(line)) : line);
		}
		const selected = items[cursor];
		const detailRows = Math.max(0, this.bodyRows - visibleRows);
		for (const line of fitDetail(selected ? undoDetails(selected) : [], detailRows)) {
			body.push(line ? this.colors.dim(line) : '');
		}
		return this.frame(
			width,
			body,
			'撤销会先展示恢复内容与影响；无法安全判断时拒绝。',
			selected
				? `已选第 ${cursor + 1}/${items.length} 条：Enter 查看撤销确认`
				: '当前没有可撤销记录',
			'↑↓ 选择 · Enter 查看撤销确认 · Tab/←→ 切页 · Esc 关闭',
		);
	}

	private renderConfirm(width: number, kind: 'adopt' | 'undo'): string[] {
		const plan = this.adoptPlan;
		const undo = this.undo;
		const isAdopt = kind === 'adopt';
		const detail = isAdopt
			? plan
				? [
						plan.summary,
						...plan.details,
						`确认后只修改目标规则 ${plan.ruleId} 的方法；策略立即重新加载，下一次评估生效`,
					]
				: []
			: undo
				? undoDetails(undo)
				: [];
		const options = isAdopt ? ['返回建议', '确认替换方法'] : ['返回撤销列表', '确认撤销'];
		const body: string[] = [];
		const optionRows = options.map((label, i) => {
			const line = `${i === this.confirmChoice ? '>' : ' '} ${label}`;
			return i === this.confirmChoice ? this.colors.cyan(this.colors.bold(line)) : line;
		});
		const detailRows = Math.max(0, this.bodyRows - optionRows.length - 1);
		const fitted = fitDetail(detail, detailRows);
		for (const line of fitted) body.push(line ? this.colors.dim(line) : '');
		body.push(this.colors.dim('────────────────────────────────────────'));
		body.push(...optionRows);
		const context = isAdopt
			? `确认对象：规则 ${plan?.ruleId ?? '未知'} → ${plan ? methodLabel(plan.toMethod) : '未知'}`
			: `确认对象：规则 ${undo?.ruleId ?? '未知'} 恢复 ${undo ? methodLabel(undo.fromMethod) : '未知'}`;
		return this.frame(
			width,
			body,
			isAdopt
				? '确认后只改目标规则的方法；写入前若目标配置变化会拒绝覆盖'
				: '确认后只恢复该规则原方法并保留其它编辑',
			context,
			'↑↓ 选择 · Enter 执行所选项 · Esc 返回',
		);
	}

	render(width: number): string[] {
		if (this.screen === 'method') return this.renderMethodScreen(width);
		if (this.screen === 'confirm-adopt') return this.renderConfirm(width, 'adopt');
		if (this.screen === 'confirm-undo') return this.renderConfirm(width, 'undo');
		return this.renderTabs(width);
	}

	private enterCurrent(): void {
		const cursor = this.cursor();
		if (this.view.tab === 'feedback') {
			if (!this.options.feedback) return;
			if (this.options.feedback.methods.length === 0) {
				this.done({ action: 'feedback-unavailable' });
				return;
			}
			this.methodCursor = -1;
			this.screen = 'method';
			return;
		}
		if (this.view.tab === 'suggestions') {
			const candidate = this.options.candidates[cursor];
			if (!candidate) return;
			const plan = buildRulePromotionPlan(this.options.cwd, this.options.policy, candidate);
			if (!plan.canApply) {
				this.notice = plan.reason ?? '当前改动不可应用';
				return;
			}
			this.adoptPlan = plan;
			this.confirmChoice = 0;
			this.screen = 'confirm-adopt';
			return;
		}
		const undo = this.options.undos[cursor];
		if (!undo) return;
		this.undo = undo;
		this.confirmChoice = 0;
		this.screen = 'confirm-undo';
	}

	private handleConfirmInput(data: string, kind: 'adopt' | 'undo'): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done({ action: 'cancel' });
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			this.confirmChoice = this.confirmChoice === 0 ? 1 : 0;
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			if (this.confirmChoice === 0) {
				this.screen = 'tabs';
				return;
			}
			if (kind === 'adopt' && this.adoptPlan) {
				this.done({ action: 'adopt', plan: this.adoptPlan });
			} else if (kind === 'undo' && this.undo) {
				this.done({ action: 'undo', undoId: this.undo.id });
			}
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.screen = 'tabs';
		}
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done({ action: 'cancel' });
			return;
		}
		if (this.screen === 'confirm-adopt') {
			this.handleConfirmInput(data, 'adopt');
			return;
		}
		if (this.screen === 'confirm-undo') {
			this.handleConfirmInput(data, 'undo');
			return;
		}
		if (this.screen === 'method') {
			const methods = this.options.feedback?.methods ?? [];
			if (matchesKey(data, Key.up)) {
				if (methods.length > 0) {
					this.methodCursor =
						this.methodCursor <= 0 ? methods.length - 1 : this.methodCursor - 1;
				}
				return;
			}
			if (matchesKey(data, Key.down)) {
				if (methods.length > 0) {
					this.methodCursor = (this.methodCursor + 1) % methods.length;
				}
				return;
			}
			if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
				const method = this.methodCursor >= 0 ? methods[this.methodCursor] : undefined;
				if (method) this.done({ action: 'feedback', methodId: method.id });
				return;
			}
			if (matchesKey(data, Key.escape)) {
				this.screen = 'tabs';
			}
			return;
		}
		if (matchesKey(data, 'shift+tab') || matchesKey(data, Key.left)) {
			this.cycleTab(-1);
			return;
		}
		if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
			this.cycleTab(1);
			return;
		}
		const items = this.currentItems();
		const cursor = this.cursor();
		if (matchesKey(data, Key.up)) {
			if (items.length > 0) {
				this.view.cursors[this.view.tab] = (cursor - 1 + items.length) % items.length;
			}
			this.notice = undefined;
			return;
		}
		if (matchesKey(data, Key.down)) {
			if (items.length > 0) {
				this.view.cursors[this.view.tab] = (cursor + 1) % items.length;
			}
			this.notice = undefined;
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			this.enterCurrent();
			return;
		}
		if (matchesKey(data, 'd')) {
			const candidate = this.options.candidates[cursor];
			if (this.view.tab === 'suggestions' && candidate) {
				this.done({ action: 'ignore', candidateKey: candidate.key });
			}
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.done({ action: 'cancel' });
		}
	}
}
