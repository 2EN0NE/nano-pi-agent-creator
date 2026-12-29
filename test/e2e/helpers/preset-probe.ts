/**
 * e2e 探针：读出 `globalThis.__presetApi.getState()` 的只读快照（ADR-0171 D4 / 票 13）。
 *
 * 用途：断言「preset 暴露了激活名 + 已声明维度」这件事实本身——它没有 UI 可见面，
 * 只能从运行时桥上看。仅测试用，不进 extensions/。
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface PresetApi {
	getState?: () => unknown;
	getInstructions?: () => string | null;
}

export default function (pi: ExtensionAPI) {
	pi.on('before_agent_start', () => {
		const api = (globalThis as { __presetApi?: PresetApi }).__presetApi;
		const hasWriteMethods =
			api !== undefined &&
			['set', 'apply', 'clear', 'setState', 'activate'].some(
				(key) => typeof (api as Record<string, unknown>)[key] === 'function',
			);
		console.log(
			`[preset-probe] state=${JSON.stringify(api?.getState?.() ?? null)} writeMethods=${hasWriteMethods}`,
		);
	});
}
