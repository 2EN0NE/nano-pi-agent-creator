/**
 * 锁定项三选一（ADR-0181 D1）：供 /tools 与 /skills 在 guard 拒绝时调用。
 * 实际状态变更仍由 preset 的 __presetGovernanceApi 承担，子工具不直接改活动集。
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isAttended } from '@zenone/pi-selector';
import { createLogger } from '@zenone/pi-logger';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import { PresetListPanel } from './panel.js';

const log = createLogger('locked-toggle');

export type LockedDimension = 'tools' | 'skills';

export interface LockedToggleRequest {
	dimension: LockedDimension;
	item: string;
	enable: boolean;
}

export interface SwitchCandidate {
	name: string;
	label?: string;
	summary: string;
}

export interface LockedToggleApi {
	describeActive(): { preset: string; reason: string } | null;
	findSwitchCandidates(
		dimension: LockedDimension,
		item: string,
		enable: boolean,
	): SwitchCandidate[];
	switchPreset(name: string, ctx: ExtensionContext): Promise<boolean>;
	temporaryOverride(
		dimension: LockedDimension,
		item: string,
		enable: boolean,
		ctx: ExtensionContext,
	): boolean | Promise<boolean>;
}

export type LockedToggleOutcome =
	'switched' | 'overridden' | 'cancelled' | 'unavailable' | 'failed';

export interface LockedToggleCallbacks {
	/** 生效后刷新面板里的启用标记并请求重绘 */
	onApplied: () => void;
	/** 问不到人（非 TUI / 免确认期收口）时展示给用户的锁定原因 */
	lockedReason: string;
}

/** 与锁定项相关的可审计记录字段（D8）。 */
function requestFields(request: LockedToggleRequest): Record<string, unknown> {
	return { dimension: request.dimension, item: request.item, enable: request.enable };
}

export async function resolveLockedToggle(
	ctx: ExtensionContext,
	request: LockedToggleRequest,
	api: LockedToggleApi,
): Promise<LockedToggleOutcome> {
	// 'unavailable' = 「问不到人」（非 TUI / 无 UI / 免确认期收口）——调用方必须把锁定原因
	// 说出来；'cancelled' = 人明确选了取消/Esc，此时保持安静。两者不能混成一个值，
	// 否则免确认期里按 Enter 会变成既没生效也没提示的静默无操作。
	if (ctx.mode !== 'tui' || !isAttended(ctx)) {
		log.info('locked toggle unavailable', {
			...requestFields(request),
			mode: ctx.mode,
			hasUI: ctx.hasUI,
		});
		return 'unavailable';
	}
	const active = api.describeActive();
	if (!active) {
		log.info('locked toggle unavailable', { ...requestFields(request), reason: 'no-active' });
		return 'unavailable';
	}
	const candidates = api.findSwitchCandidates(request.dimension, request.item, request.enable);
	const items = [
		...candidates.map((candidate) => ({
			value: `switch:${candidate.name}`,
			label: `切换到预设「${candidate.label ?? candidate.name}」`,
			detail: [candidate.summary],
			hint: 'Enter 切换预设（会重新应用其锁定）',
		})),
		{
			value: 'override',
			label: `在当前预设「${active.preset}」中临时突破`,
			detail: [
				`${request.enable ? '启用' : '停用'}「${request.item}」仅对本次激活生效，不写配置`,
			],
			hint: 'Enter 仅本次激活临时突破，不写配置',
		},
		{
			value: 'cancel',
			label: '取消',
			detail: ['不改任何状态，不记录偏好证据'],
			hint: 'Enter/Esc 取消：不改任何状态',
		},
	];
	// dialog-source: human 锁定项操作入口，仅人类主动调用（ADR-0161 B 类）
	const pickedValue = await ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) =>
			new PresetListPanel(
				{
					title: `锁定项：${request.item}`,
					items,
					hint: `被预设「${active.preset}」锁定：${active.reason}`,
					keys: '↑↓ 选择 · Enter 确认 · Esc 取消',
				},
				makeThemeColors(theme),
				done,
				() => tui.terminal.rows,
			),
	);
	if (!pickedValue || pickedValue === 'cancel') {
		log.info('locked toggle cancelled', { ...requestFields(request), preset: active.preset });
		return 'cancelled';
	}
	if (pickedValue === 'override') {
		const ok = await api.temporaryOverride(
			request.dimension,
			request.item,
			request.enable,
			ctx,
		);
		// 人类已明确确认：失败时不能当成「取消」静默收场，返回 failed 由调用方提示
		return ok ? 'overridden' : 'failed';
	}
	if (pickedValue.startsWith('switch:')) {
		const name = pickedValue.slice('switch:'.length);
		const ok = await api.switchPreset(name, ctx);
		return ok ? 'switched' : 'failed';
	}
	return 'cancelled';
}

/**
 * 创建带「进行中」守卫的锁定项处理入口：`/tools` 与 `/skills` 共用同一份
 * outcome 分支、错误文案与留痕，调用方只需提供生效后的重绘回调（D8 / DRY）。
 */
export function createLockedToggleRunner(): (
	ctx: ExtensionContext,
	request: LockedToggleRequest,
	api: LockedToggleApi,
	callbacks: LockedToggleCallbacks,
) => void {
	let pending = false;
	return (ctx, request, api, callbacks) => {
		if (pending) return;
		pending = true;
		void resolveLockedToggle(ctx, request, api)
			.then((outcome) => {
				pending = false;
				if (outcome === 'cancelled' || outcome === 'unavailable') {
					if (outcome === 'unavailable') {
						// 问不到人（非 TUI / 免确认期收口）→ 必须把拒绝原因说出来，
						// 不能留成按了 Enter 什么也没发生的静默无操作。
						ctx.ui.notify(callbacks.lockedReason, 'error');
					}
					return;
				}
				if (outcome === 'failed') {
					ctx.ui.notify('切换预设/临时突破未生效（预设状态可能已变化，请重试）', 'error');
					return;
				}
				callbacks.onApplied();
				ctx.ui.notify(
					outcome === 'switched' ? '已切换预设' : '已临时突破，仅本次激活生效',
					'info',
				);
			})
			.catch((err) => {
				pending = false;
				log.error('locked toggle handling failed', {
					...requestFields(request),
					error: err instanceof Error ? err.message : String(err),
				});
				ctx.ui.notify('锁定项处理失败', 'error');
			});
	};
}
