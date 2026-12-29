/**
 * [pi-model-router patch-60] pi-lab 双正交在线实验接入（ADR-0194 / ADR-0086）。
 *
 * 严格弱依赖（globalThis.__labApi 桥接）：pi-lab 缺失时静默降级，零报错。
 *  ① router-strategy（select 型）：会话级稳定分流 70/15/15 —— weighted / in-pool-explore / pool-judgment；
 *  ② router-model-effectiveness（record 型）：只记不干预，按模型 × `tier:signal` 分桶。
 */
import { existsSync, readFileSync } from 'node:fs';
import {
	STRATEGY_ARMS,
	strategyArmFor as stableStrategyArmFor,
} from './upstream/experiment-arms.ts';
import { STRATEGY_EXPERIMENT, EFFECTIVENESS_EXPERIMENT } from './upstream/ab-insights.ts';
import { logWarn } from './upstream/logging.ts';
import { routerConfigFiles } from './upstream/router-paths.ts';
import { loadModelProfiles } from './upstream/model-profiles.ts';

export { STRATEGY_ARMS };

export interface LabExperimentLike {
	select?: (context?: unknown) => Promise<string>;
	record?: (
		armId: string,
		outcome: { metrics: Record<string, number> },
		context?: unknown,
	) => Promise<void>;
	info?: () => { name: string };
}

interface LabManagerLike {
	registerWeakExperiment?: (def: unknown) => LabExperimentLike | undefined;
}

export interface RouterLabHandles {
	readonly strategy?: LabExperimentLike;
	readonly effectiveness?: LabExperimentLike;
	/** 效果实验已声明的臂 id 集合（= 可派发模型键）；未命中臂的样本会被 pi-lab 静默忽略，据此留痕 */
	readonly effectivenessArms?: ReadonlySet<string>;
}

/** 运行期注册表模型的最小形状（用于把池模式展开为真实派发键 `provider/id`） */
export interface RouterLabAvailableModel {
	readonly provider?: unknown;
	readonly id?: unknown;
	readonly type?: unknown;
}

function poolEntryIds(entry: string, available: readonly RouterLabAvailableModel[]): string[] {
	if (entry.includes('/')) return [entry];
	// 与 routing.ts `modelLowerMatches` 同口径：不含 `/` 的条目是 id/provider 子串模式。
	const lower = entry.toLowerCase();
	const out: string[] = [];
	for (const model of available) {
		if (model.type === 'classifier') continue;
		if (typeof model.provider !== 'string' || typeof model.id !== 'string') continue;
		if (
			model.id.toLowerCase().includes(lower) ||
			model.provider.toLowerCase().includes(lower)
		) {
			out.push(`${model.provider}/${model.id}`);
		}
	}
	return out;
}

/**
 * 从当前配置的模型池与评分档案派生效果实验臂（ADR-0194：臂 = 实际派发模型 ID）。
 * 池条目的子串模式（不含 `/`，如 `claude`）按运行期注册表展开为真实模型键，
 * 避免记录时会话模型键不在声明臂内而被 pi-lab 聚合静默丢弃。
 */
export function effectivenessArmsFor(
	cwd: string = process.cwd(),
	available: readonly RouterLabAvailableModel[] = [],
): Array<{ id: string; label: string; weight: number }> {
	const ids = new Set<string>();
	const { userFile, projectFile } = routerConfigFiles(cwd);
	for (const file of [userFile, projectFile]) {
		if (!existsSync(file)) continue;
		try {
			const doc = JSON.parse(readFileSync(file, 'utf8')) as {
				models?: Record<string, unknown>;
			};
			const pools = doc?.models;
			if (!pools || typeof pools !== 'object') continue;
			for (const value of Object.values(pools)) {
				if (typeof value === 'string') {
					for (const id of poolEntryIds(value, available)) ids.add(id);
				} else if (Array.isArray(value)) {
					for (const item of value) {
						if (typeof item === 'string') {
							for (const id of poolEntryIds(item, available)) ids.add(id);
						}
					}
				}
			}
		} catch (error) {
			logWarn(
				`[pi-model-router] router config ${file} could not be parsed for effectiveness arms (${
					error instanceof Error ? error.message : String(error)
				}); config pool models skipped`,
			);
		}
	}
	try {
		for (const id of Object.keys(loadModelProfiles(cwd).models ?? {})) ids.add(id);
	} catch (error) {
		logWarn(
			`[pi-model-router] model profiles could not be loaded for effectiveness arms (${
				error instanceof Error ? error.message : String(error)
			})`,
		);
	}
	return [...ids].map((id) => ({ id, label: id, weight: 1 }));
}

function labManager(): LabManagerLike | undefined {
	return (
		globalThis as { __labApi?: { getExperimentManager?: () => LabManagerLike } }
	).__labApi?.getExperimentManager?.();
}

/** 稳定分桶（与 pi-lab stableHashAssign 同口径，复用上游实验臂模块，单一事实源） */
export function strategyArmFor(sessionId: string): string {
	return stableStrategyArmFor(sessionId);
}

const COMMON_SIGNAL_METRICS = [
	{
		id: 'task_success',
		type: 'binary' as const,
		direction: 'maximize' as const,
		description: '回合成功（排除模型不匹配）',
	},
	{
		id: 'turn_cost_usd',
		type: 'continuous' as const,
		direction: 'minimize' as const,
		description: '单轮回合费用（美元）',
	},
	{
		id: 'turn_latency_ms',
		type: 'continuous' as const,
		direction: 'minimize' as const,
		description: '单轮耗时（毫秒）',
	},
	{
		id: 'user_rollback',
		type: 'binary' as const,
		direction: 'minimize' as const,
		description: '用户回退/短间隔重发纠正信号',
	},
	{
		id: 'user_good',
		type: 'binary' as const,
		direction: 'maximize' as const,
		description: '会话标记 GOOD 标签',
	},
	{
		id: 'user_bad',
		type: 'binary' as const,
		direction: 'minimize' as const,
		description: '会话标记 BAD 标签',
	},
];

/**
 * 在 session_start 注册双正交实验。返回可空句柄（pi-lab 缺失时为 undefined 字段）。
 */
export function registerRouterLab(
	cwd: string = process.cwd(),
	available: readonly RouterLabAvailableModel[] = [],
): RouterLabHandles {
	const mgr = labManager();
	if (!mgr?.registerWeakExperiment) return {};
	const effectArms = effectivenessArmsFor(cwd, available);
	let strategy: LabExperimentLike | undefined;
	let effectiveness: LabExperimentLike | undefined;
	try {
		strategy = mgr.registerWeakExperiment({
			owner: 'pi-model-router',
			name: STRATEGY_EXPERIMENT,
			contextKey: (c: { tier?: string }) => c?.tier ?? 'global',
			assignKey: (c: { sessionId?: string }) => c?.sessionId ?? 'unknown-session',
			arms: STRATEGY_ARMS,
			metrics: COMMON_SIGNAL_METRICS,
			strategy: 'stable-hash',
		});
	} catch (error) {
		strategy = undefined;
		logWarn('[pi-model-router] strategy experiment registration failed', {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (effectArms.length > 0) {
		try {
			effectiveness = mgr.registerWeakExperiment({
				owner: 'pi-model-router',
				name: EFFECTIVENESS_EXPERIMENT,
				contextKey: (c: { bucket?: string }) => c?.bucket ?? 'global',
				assignKey: 'global',
				arms: effectArms,
				metrics: COMMON_SIGNAL_METRICS,
				strategy: 'stable-hash',
			});
		} catch (error) {
			effectiveness = undefined;
			logWarn('[pi-model-router] effectiveness experiment registration failed', {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { strategy, effectiveness, effectivenessArms: new Set(effectArms.map((arm) => arm.id)) };
}

const warnedUndeclaredArms = new Set<string>();
function warnUndeclaredArmIfNeeded(handles: RouterLabHandles, model: string): void {
	const declared = handles.effectivenessArms;
	if (!declared || declared.has(model)) return;
	if (warnedUndeclaredArms.has(model) || warnedUndeclaredArms.size >= 200) return;
	warnedUndeclaredArms.add(model);
	logWarn(
		`[pi-model-router] effectiveness arm ${model} not declared at session_start; pi-lab aggregation ignores these samples`,
		{ model },
	);
}

export interface RouterTurnSample {
	readonly sessionId: string;
	readonly tier: string;
	readonly model: string;
	readonly signal: string;
	readonly outcome: 'success' | 'failure' | 'cancelled';
	readonly attribution?: 'model-mismatch';
	readonly costUsd?: number | null;
	readonly durationMs?: number;
	readonly userRollback?: boolean;
	/** 工具调用报错率（0-1）；无工具调用时缺省 */
	readonly toolErrorRate?: number;
	readonly userGood?: boolean;
	readonly userBad?: boolean;
	/** 路由决策实际生效的策略臂（缺省按 sessionId 稳定分桶） */
	readonly strategyArm?: string;
	/** 分配的探索臂被权威/预算阻断时禁止策略实验归因（对照臂与取消回合仍上报） */
	readonly exploreBlocked?: boolean;
}

/** 上报一轮效果样本到两个实验（弱依赖缺失则空操作） */
export async function recordRouterSample(
	handles: RouterLabHandles,
	sample: RouterTurnSample,
): Promise<void> {
	const success = sample.outcome === 'success' ? 1 : 0;
	const metrics: Record<string, number> = {
		// ADR-0194 D3：回应模型与派发模型不一致的回合不计入目标模型成功统计（省略该指标而非记 0）；
		// 用户取消（cancelled）同样不是模型失败信号，省略 task_success 避免污染实效对照。
		...(sample.attribution === 'model-mismatch' || sample.outcome === 'cancelled'
			? {}
			: { task_success: success }),
		...(typeof sample.costUsd === 'number' &&
		Number.isFinite(sample.costUsd) &&
		sample.costUsd >= 0
			? { turn_cost_usd: sample.costUsd }
			: {}),
		...(typeof sample.durationMs === 'number' ? { turn_latency_ms: sample.durationMs } : {}),
		...(sample.userRollback ? { user_rollback: 1 } : {}),
		...(typeof sample.toolErrorRate === 'number'
			? { tool_error_rate: sample.toolErrorRate }
			: {}),
		...(sample.userGood ? { user_good: 1 } : {}),
		...(sample.userBad ? { user_bad: 1 } : {}),
	};
	try {
		if (handles.effectiveness?.record) {
			warnUndeclaredArmIfNeeded(handles, sample.model);
			await handles.effectiveness.record(
				sample.model,
				{ metrics },
				{ bucket: `${sample.tier}:${sample.signal}` },
			);
		}
	} catch (error) {
		// 边界：遥测 fail-open，但写入失败必须留痕；不再向上抛（外层已把记录视作尽力而为）。
		logWarn('[pi-model-router] effectiveness sample record failed', {
			model: sample.model,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (sample.exploreBlocked) return;
	try {
		if (handles.strategy?.record) {
			const arm = sample.strategyArm ?? strategyArmFor(sample.sessionId);
			await handles.strategy.record(
				arm,
				{ metrics },
				{ tier: sample.tier, sessionId: sample.sessionId },
			);
		}
	} catch (error) {
		logWarn('[pi-model-router] strategy sample record failed', {
			sessionId: sample.sessionId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * 上报「上一轮回答被用户否决」的纠正信号（ADR-0194 D3 严格归因）：
 * 只写 `user_rollback` 一个指标到上一轮实际派发的模型/策略臂，不重复计入 task_success 等指标。
 */
export async function recordRouterRollback(
	handles: RouterLabHandles,
	target: {
		readonly sessionId: string;
		readonly tier: string;
		readonly model: string;
		readonly signal: string;
		readonly strategyArm?: string;
		readonly exploreBlocked?: boolean;
	},
): Promise<void> {
	const metrics: Record<string, number> = { user_rollback: 1 };
	try {
		if (handles.effectiveness?.record) {
			await handles.effectiveness.record(
				target.model,
				{ metrics },
				{ bucket: `${target.tier}:${target.signal}` },
			);
		}
	} catch (error) {
		logWarn('[pi-model-router] effectiveness rollback record failed', {
			model: target.model,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (target.exploreBlocked) return;
	try {
		if (handles.strategy?.record) {
			const arm = target.strategyArm ?? strategyArmFor(target.sessionId);
			await handles.strategy.record(
				arm,
				{ metrics },
				{ tier: target.tier, sessionId: target.sessionId },
			);
		}
	} catch (error) {
		logWarn('[pi-model-router] strategy rollback record failed', {
			sessionId: target.sessionId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
