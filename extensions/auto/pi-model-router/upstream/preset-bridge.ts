// [pi-model-router patch-13] preset 只读桥的消费侧（ADR-0171 D4 / ADR-0049）。
//
// preset 是 tools / skills / instructions / model / thinking 的唯一策略声明者。当它声明了
// `model` 维度时，**模型由 preset 决定**，router 必须退避：不派发、状态可见、pin 被拒。
// 这里只读 `globalThis.__presetApi.getState()`，不提供任何写方法——限制权只有 preset 与它的子工具。
import { logWarn } from "./logging.ts";

export interface PresetStateSnapshot {
	readonly name: string;
	readonly label?: string;
	readonly source?: string;
	readonly dimensions: {
		readonly model: boolean;
		readonly thinking: boolean;
		readonly tools: boolean;
		readonly skills: boolean;
		readonly instructions: boolean;
	};
}

interface PresetBridge {
	getState?: () => PresetStateSnapshot | null;
}

function bridge(): PresetBridge | undefined {
	return (globalThis as { __presetApi?: PresetBridge }).__presetApi;
}

/**
 * 桥存在但读不出可信快照（抛错 / 形态不符）时按「被接管」处理（fail-closed）。
 * ADR-0049：model 维度的策略声明权在 preset；桥坏了不能把权威静默让回给 router——
 * 宁可本轮不派发（面板明示「接管判断不可用」），也不越权改写 preset 选定的模型。
 *
 * 唯一例外是 `getState()` 明确返回 **`null`**：那是 preset 的正常回答「当前没有预设激活」
 * （`extensions/meta/preset/index.ts` 的 getState），router 自有模型权威。把 null 也当
 * 「桥坏了」会让装了 preset 的机器永远停在 paused-by-preset、从不派发。
 */
const UNAVAILABLE_TAKEOVER: PresetStateSnapshot = {
	name: "unavailable",
	label: "接管判断不可用",
	source: "preset-bridge-error",
	dimensions: { model: true, thinking: false, tools: false, skills: false, instructions: false },
};

/** 读 preset 当前快照；preset 扩展未加载（没有桥）或没有预设激活时返回 null——那时 router 自有模型权威。 */
export function readPresetState(): PresetStateSnapshot | null {
	const api = bridge();
	if (!api || typeof api.getState !== "function") return null;
	try {
		const state = api.getState();
		// 「没有预设激活」不是桥故障：null 是正常快照。
		if (state === null) return null;
		if (!state || typeof state !== "object" || typeof state.name !== "string") {
			logWarn("[bifrost] preset bridge returned malformed snapshot; treating model authority as taken over (fail-closed)");
			return UNAVAILABLE_TAKEOVER;
		}
		if (!state.dimensions || typeof state.dimensions !== "object") {
			logWarn("[bifrost] preset bridge snapshot has no dimensions; treating model authority as taken over (fail-closed)");
			return UNAVAILABLE_TAKEOVER;
		}
		return state;
	} catch (error) {
		logWarn(
			`[bifrost] preset bridge read failed; treating model authority as taken over (fail-closed): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return UNAVAILABLE_TAKEOVER;
	}
}

/** preset 声明了 model 维度时返回快照，否则 null。router 据此退避。 */
export function presetTakesOverModel(): PresetStateSnapshot | null {
	const state = readPresetState();
	return state?.dimensions.model ? state : null;
}
