/**
 * permission-gate — 提升确认卡片（Ticket 07 / ADR-0060 补充）
 *
 * 覆盖层组件：说明「为什么它没能自动放行」+ 证据 + 台阶选择 + 出处条件勾选。
 * 遵循 ADR-0084 纯横线范式（无角无竖线）、无 emoji、每行 `truncateToWidth` 兜底。
 *
 * 键盘：`↑↓`/`k j` 选台阶 · `Space` 切换「仅限本会话创建的路径」 · `e` 展开证据 ·
 *       `Enter` 采纳 · `d` 忽略 · `Esc` 取消
 *
 * 台阶顶层是「目标根」不是「路径类别」——因此**不需要任何分类学**，
 * 认不出目标根时就不提供第 ③ 级（由调用方按 `promotionLevels` 传入）。
 */

import { Key, matchesKey, type Component } from '@earendil-works/pi-tui';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder, type ThemeColors } from '@zenone/pi-tui-helpers';
import type { PromotionCandidate } from './promotion.js';
import type { PromotionLevel, PromotionPlan } from './promotion-adopt.js';

const LEVEL_LABEL: Record<PromotionLevel, string> = {
	leaf: '具体路径',
	parent: '父目录',
	root: '目标根',
};

export type PromotionCardResult =
	| {
			action: 'adopt';
			level: PromotionLevel;
			requireProvenance: boolean;
			plan?: PromotionPlan;
	  }
	| { action: 'ignore' }
	| { action: 'cancel' };

export class PromotionCard implements Component {
	private cursor = 0;
	/** 默认勾选（ADR-0060 补充：这是范围扩大后唯一的护栏） */
	private requireProvenance = true;
	private showEvidence = false;
	/** 当次渲染展示的预览快照；确认时必须绑定它而非重新读取目标配置 */
	private previewSnapshot?: { key: string; plan: PromotionPlan };
	private phase: 'edit' | 'confirm' = 'edit';
	private confirmChoice = 0;
	private pendingAdopt?: {
		level: PromotionLevel;
		requireProvenance: boolean;
		plan?: PromotionPlan;
	};

	/** 预览区固定行数：建卡时按可达（台阶 × 条件）组合的最大 details 条数算定。 */
	private readonly previewRows: number;

	/** 卡片所有视图共用的固定总行数（TUI 三铁律①）。 */
	private get totalRows(): number {
		return 12 + this.levels.length + this.previewRows;
	}

	constructor(
		private readonly candidate: PromotionCandidate,
		private readonly levels: Array<{ level: PromotionLevel; path: string }>,
		private readonly colors: ThemeColors,
		private readonly done: (result: PromotionCardResult) => void,
		private readonly previewFor?: (
			level: PromotionLevel,
			requireProvenance: boolean,
		) => PromotionPlan,
	) {
		// 行数取所有可达组合里 details 的最大条数，而不是写死的常量：固定上限会在详情变长时
		// 静默截掉「生效时机 / 撤销」（SPEC-0008 C2 要求确认页必须展示）；建卡时一次算定则
		// 保证渲染、切换台阶与勾选时行数恒定（TUI 三铁律①）。
		let rows = 0;
		if (this.previewFor) {
			for (const level of this.levels) {
				for (const requireProvenance of [true, false]) {
					rows = Math.max(
						rows,
						this.previewFor(level.level, requireProvenance).details.length,
					);
				}
			}
		}
		this.previewRows = rows;
	}

	get hasProvenanceCondition(): boolean {
		return this.requireProvenance;
	}

	private currentPreview(): PromotionPlan | undefined {
		const level = this.levels[this.cursor];
		if (!level || !this.previewFor) return undefined;
		const key = `${level.level}:${this.requireProvenance}`;
		if (this.previewSnapshot?.key !== key) {
			this.previewSnapshot = {
				key,
				plan: this.previewFor(level.level, this.requireProvenance),
			};
		}
		return this.previewSnapshot.plan;
	}

	/** pi-tui Component 接口要求；本卡片的渲染不缓存内部状态，无操作 */
	invalidate(): void {}

	handleInput(data: string): void {
		if (this.phase === 'confirm') {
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
					this.phase = 'edit';
					return;
				}
				if (this.pendingAdopt) {
					this.done({ action: 'adopt', ...this.pendingAdopt });
				}
				return;
			}
			if (matchesKey(data, Key.escape)) {
				this.phase = 'edit';
			}
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
			this.cursor = Math.max(0, this.cursor - 1);
			return;
		}
		if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
			this.cursor = Math.min(this.levels.length - 1, this.cursor + 1);
			return;
		}
		if (matchesKey(data, Key.space)) {
			this.requireProvenance = !this.requireProvenance;
			return;
		}
		if (matchesKey(data, 'e')) {
			this.showEvidence = !this.showEvidence;
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			const level = this.levels[this.cursor];
			if (level) {
				const plan = this.currentPreview();
				if (plan && !plan.canApply) return;
				this.pendingAdopt = {
					level: level.level,
					requireProvenance: this.requireProvenance,
					...(plan ? { plan } : {}),
				};
				this.phase = 'confirm';
				this.confirmChoice = 0;
			}
			return;
		}
		if (matchesKey(data, 'd')) {
			this.done({ action: 'ignore' });
			return;
		}
		if (matchesKey(data, Key.escape) || matchesKey(data, 'q')) {
			this.done({ action: 'cancel' });
		}
	}

	render(width: number): string[] {
		const lines = this.phase === 'confirm' ? this.renderConfirm(width) : this.renderEdit(width);
		return lines.map((l) => truncateToWidth(l, width));
	}

	private renderConfirm(width: number): string[] {
		const c = this.colors;
		const boxWidth = Math.min(Math.max(20, width - 4), 100);
		const contentW = Math.max(0, boxWidth - 4);
		const boxLine = (content: string): string => '  ' + truncateToWidth(content, contentW);
		const pad = (line: string): string =>
			line + ' '.repeat(Math.max(0, width - visibleWidth(line)));
		const plan = this.pendingAdopt?.plan;
		const lines: string[] = [
			pad(c.cyan(topBorder('── 提升建议 ', boxWidth))),
			pad(boxLine(c.cyan(c.bold(`预览确认：提升 ${this.candidate.tool}`)))),
			pad(boxLine(c.dim(`目标：${this.candidate.dir}`))),
			pad('  ' + c.dim(bottomBorder(contentW))),
		];
		let previewStatus = '不可用';
		if (plan) {
			previewStatus = plan.canApply ? '可写入' : `不可写入（${plan.reason ?? '未知原因'}）`;
		}
		lines.push(pad(boxLine(c.dim(`预览：${previewStatus}`))));
		const details = plan ? plan.details : [];
		const rows = this.previewRows;
		const truncated = details.length > rows;
		const shown = truncated ? details.slice(0, Math.max(0, rows - 1)) : details;
		for (let i = 0; i < rows; i++) {
			const detail = shown[i];
			let text = '';
			if (detail) text = c.dim(detail);
			else if (truncated && i === rows - 1) {
				text = c.dim(`… 还有 ${details.length - shown.length} 行详情未显示`);
			}
			lines.push(pad(boxLine(text)));
		}
		const tail = 5;
		const fill = Math.max(0, this.totalRows - lines.length - tail);
		for (let i = 0; i < fill; i++) lines.push(pad(boxLine('')));
		lines.push(pad('  ' + c.dim(bottomBorder(contentW))));
		const options = ['返回修改', '确认采纳'];
		options.forEach((label, i) => {
			const line = `${i === this.confirmChoice ? '>' : ' '} ${label}`;
			lines.push(pad(boxLine(i === this.confirmChoice ? c.cyan(c.bold(line)) : line)));
		});
		lines.push(pad(boxLine(c.dim('↑↓ 选择  Enter 执行所选项  Esc 返回修改'))));
		lines.push(pad(c.cyan(bottomBorder(boxWidth))));
		return lines;
	}

	private renderEdit(width: number): string[] {
		const c = this.colors;
		const boxWidth = Math.min(Math.max(20, width - 4), 100);
		const contentW = Math.max(0, boxWidth - 4);
		const boxLine = (content: string): string => '  ' + truncateToWidth(content, contentW);
		const pad = (line: string): string =>
			line + ' '.repeat(Math.max(0, width - visibleWidth(line)));

		const e = this.candidate.evidence;
		const lines: string[] = [];

		lines.push(pad(c.cyan(topBorder('── 提升建议 ', boxWidth))));
		lines.push(
			pad(
				boxLine(
					`${c.bold(this.candidate.tool)} 已被你人工放行 ${e.sessionManual} 次，但从未自动放行`,
				),
			),
		);
		lines.push(pad(boxLine(c.dim(`目标：${this.candidate.dir}`))));
		lines.push(pad('  ' + c.dim(bottomBorder(contentW))));

		lines.push(pad(boxLine(c.bold('把信任范围提到哪一级？'))));
		this.levels.forEach((l, i) => {
			const marker = i === this.cursor ? c.cyan('>') : ' ';
			const isDefault = i === 0 ? c.dim('（默认）') : '';
			const label = `${LEVEL_LABEL[l.level]}：${l.path}`;
			lines.push(
				pad(
					boxLine(
						`${marker} ${isDefault}${i === this.cursor ? c.cyan(c.bold(label)) : label}`,
					),
				),
			);
		});

		const box = this.requireProvenance ? c.green('[x]') : '[ ]';
		const warn = this.requireProvenance ? '' : c.yellow(' ← 放宽：将允许删任何目标');
		lines.push(pad(boxLine(`${box} 仅限本会话创建的路径${warn}`)));

		if (this.showEvidence) {
			lines.push(
				pad(boxLine(c.dim(`本会话：人工 ${e.sessionManual} / 自动 ${e.sessionAuto}`))),
			);
			lines.push(
				pad(
					boxLine(
						c.dim(
							`历史：${e.historyDirectories} 目录 / ${e.historySessions} 会话 / ${e.userDenials} 次用户拒绝`,
						),
					),
				),
			);
			lines.push(
				pad(
					boxLine(
						c.dim(`计数键：${this.candidate.key}（维度 ${this.candidate.dimension}）`),
					),
				),
			);
		} else {
			lines.push(pad(boxLine(c.dim('e 展开证据（本会话次数 / 历史范围 / 拒绝记录）'))));
			lines.push(pad(boxLine('')));
			lines.push(pad(boxLine('')));
		}

		const preview = this.currentPreview();
		// TUI 三铁律①（行数恒定）：预览区的行数不能随台阶/勾选变化，否则 ↑↓ / Space
		// 会让主视图高度抖动（fullscreen 下溢出）。行数在建卡时按可达组合的最大详情条数算定。
		let previewStatus = '不可用';
		if (preview) {
			previewStatus = preview.canApply
				? '可写入'
				: `不可写入（${preview.reason ?? '未知原因'}）`;
		}
		lines.push(pad(boxLine(c.dim(`预览：${previewStatus}`))));
		const previewDetails = preview ? preview.details : [];
		const rows = this.previewRows;
		// 详情若在卡片打开后被写到超过建卡行数，用末行显式提示截断，绝不静默丢行。
		const truncated = previewDetails.length > rows;
		const shown = truncated ? previewDetails.slice(0, Math.max(0, rows - 1)) : previewDetails;
		for (let i = 0; i < rows; i++) {
			const detail = shown[i];
			let text = '';
			if (detail) text = c.dim(detail);
			else if (truncated && i === rows - 1) {
				text = c.dim(`… 还有 ${previewDetails.length - shown.length} 行详情未显示`);
			}
			lines.push(pad(boxLine(text)));
		}

		lines.push(pad(c.dim(bottomBorder(boxWidth))));
		lines.push(
			pad(
				boxLine(
					c.dim('Enter 预览确认  Space 切换条件  ↑↓ 选台阶  e 证据  d 忽略  Esc 取消'),
				),
			),
		);
		return lines;
	}
}
