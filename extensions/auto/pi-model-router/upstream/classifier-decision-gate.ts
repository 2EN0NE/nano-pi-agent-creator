/**
 * [pi-model-router patch-37] /ui-decision 总控门控（ADR-0168 D10 / ADR-0140 D2）。
 *
 * 请求前先查 token：禁用时不发分类模型请求（以 offline 方式只走规则/默认档位）；
 * 采纳前再查一次，并在 ui-decision:changed 时中止在途请求，丢弃其结果并回退离线规则/默认档。
 */
import { logWarn } from "./logging.ts";

export interface DecisionEventBus {
	emit(event: string, payload?: unknown): void;
}

export interface ClassifierDecisionGate {
	token(): string | null;
	abortInFlight(): void;
	run<T>(input: {
		readonly callerSignal?: AbortSignal;
		readonly classify: (signal: AbortSignal | undefined, offline: boolean) => Promise<T>;
		readonly fallback: () => Promise<T>;
	}): Promise<T>;
}

export function createClassifierDecisionGate(
	events: DecisionEventBus | undefined,
	capabilityId: string,
): ClassifierDecisionGate {
	const active = new Set<AbortController>();
	const token = (): string | null => {
		let value: string | null = "no-controller";
		try {
			events?.emit("ui-decision:query", {
				id: capabilityId,
				begin: () => {
					value = null;
				},
				reply: (next: string | null) => {
					value = next;
				},
			});
		} catch (error) {
			// 总线抛错 = 总控状态不可知。ADR-0168 D10 的语义是「总控禁用时不发分类模型请求」，
			// 「读不到」必须按禁用处理（fail-closed），否则门控坏了反而放行 → 每轮白花一次模型请求。
			logWarn(
				`[bifrost] ui-decision gate query failed for ${capabilityId}; treating the classifier as disabled for this turn: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return null;
		}
		return value;
	};
	const abortInFlight = (): void => {
		for (const controller of active) controller.abort(new Error("ui-decision changed"));
	};
	const run = async <T>(input: {
		readonly callerSignal?: AbortSignal;
		readonly classify: (signal: AbortSignal | undefined, offline: boolean) => Promise<T>;
		readonly fallback: () => Promise<T>;
	}): Promise<T> => {
		const allowedAtStart = token() !== null;
		const gate = new AbortController();
		active.add(gate);
		try {
			const signal = input.callerSignal
				? AbortSignal.any([input.callerSignal, gate.signal])
				: gate.signal;
			let result = await input.classify(signal, !allowedAtStart);
			const revoked = gate.signal.aborted || (allowedAtStart && token() === null);
			if (revoked && input.callerSignal?.aborted !== true) {
				result = await input.fallback();
			}
			return result;
		} finally {
			active.delete(gate);
		}
	};
	return { token, abortInFlight, run };
}
