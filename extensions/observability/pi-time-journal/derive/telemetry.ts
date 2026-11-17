/**
 * 官方可观测契约的**门面**（ADR-0113 D8，T1）。
 *
 * 为什么分两层：`@earendil-works/pi-telemetry` 不是 pi 运行时提供的包
 * （`pi-coding-agent` 不依赖它、jiti 别名表里也没有它），安装态下从扩展目录向上
 * 解析不到 —— 静态 import 会让 `/time-journal export` 直接抛 MODULE_NOT_FOUND。
 * 所以真正的契约实现在 `telemetry-contract.ts`（静态依赖该包），这里只**动态**加载：
 *   - 能解析到（仓库根 node_modules / 目标环境装过）→ 正常投影，元数据写 `pi-telemetry`；
 *   - 解析不到 → 记一条 warn，降级成「只算聚合值」，导出照常可用。
 *
 * 聚合值（tokens / cost / turns）不依赖契约包，缺包时数字依然正确（不退化成 0），
 * 只是没有 span 投影与一致性套件覆盖。
 */

import { createLogger } from '@zenone/pi-logger';
import type { RawRecord } from '../collect/types.ts';
import type { ProjectTimeline } from './episodes.ts';

const log = createLogger('pi-time-journal');

export interface TelemetryRecording {
	/** 本次投影产出的 span 数（缺包降级时为 0）。 */
	spans: number;
	tokens: number;
	cost: number;
	turns: number;
	/** 契约投影是否真的做了；元数据据此自述（缺包时必须如实写 `unavailable`）。 */
	contract: 'pi-telemetry' | 'unavailable';
}

export interface RecordTelemetryOptions {
	records: readonly RawRecord[];
	timelines: readonly ProjectTimeline[];
}

/** 把 model 字符串（`provider/model`）拆开——`pi.ai.*` 的 provider 与 model 是两个属性。 */
export function splitModel(modelKey: string): { provider: string; model: string } {
	const i = modelKey.indexOf('/');
	if (i <= 0) return { provider: 'unknown', model: modelKey };
	return { provider: modelKey.slice(0, i), model: modelKey.slice(i + 1) };
}

type ContractModule = typeof import('./telemetry-contract.ts');

let contractPromise: Promise<ContractModule | null> | null = null;
let forcedUnavailable = false;

/** 仅供测试：模拟「目标环境没装 @earendil-works/pi-telemetry」。 */
export function __setTelemetryContractUnavailableForTest(value: boolean): void {
	forcedUnavailable = value;
	contractPromise = null;
}

/** 只加载一次：失败就被记成 null，不反复 warn、不反复尝试。 */
async function loadContract(): Promise<ContractModule | null> {
	if (forcedUnavailable) return null;
	contractPromise ??= import('./telemetry-contract.ts').catch((err: unknown) => {
		log.warn(
			'官方 telemetry 契约不可用（@earendil-works/pi-telemetry 未安装）：' +
				'本次导出跳过 span 投影，只统计聚合值。原因：%s',
			err instanceof Error ? err.message : String(err),
		);
		return null;
	});
	return contractPromise;
}

/** 不依赖契约包的聚合值（与契约实现的累加口径一致：只计有值的 gen 记录）。 */
function aggregate(opts: RecordTelemetryOptions): { tokens: number; cost: number; turns: number } {
	let tokens = 0;
	let cost = 0;
	let turns = 0;
	for (const timeline of opts.timelines) turns += timeline.counts.agentTurns;
	for (const r of opts.records) {
		if (r.t !== 'gen') continue;
		if (r.tokens !== undefined) tokens += r.tokens;
		if (r.cost !== undefined) cost += r.cost;
	}
	return { tokens, cost, turns };
}

/**
 * 把派生结果投影成官方契约（span + typed metric），并返回聚合摘要。
 *
 * 契约包缺失时降级为「只返回聚合值」——导出功能不因为缺一个可观测包而失败（fail-open）。
 */
export async function recordTelemetry(opts: RecordTelemetryOptions): Promise<TelemetryRecording> {
	const contract = await loadContract();
	if (contract) return contract.recordTelemetry(opts);
	return { ...aggregate(opts), spans: 0, contract: 'unavailable' };
}
