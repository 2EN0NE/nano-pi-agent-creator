/**
 * [pi-model-router patch-19] 路由派发开关（先 opt-in 后改为 opt-out，ADR-0166 D5）。
 *
 * 历史：首版（票 20）要求用户显式 `/model-router on` 才派发。两段 bench 证据通过后（ADR-0166 D5：
 * 非劣段 `run-20261214-214333` 非劣 + 效用段 `run-20261214-220047` 相对 none 不劣），
 * 默认改为**开启**：没有标记 = 派发；`/model-router off` 写 `{version:1, enabled:false}` 关闭，
 * `/model-router on` 写回 true。
 *
 * 难点没变：状态分两层——
 *   · `state.enabled`          —— 「机制是否在跑」（自动探测需要它）
 *   · opt-in 标记（本文件）    —— 「是否授权**派发**」（默认 true，显式关闭才 false）
 * 不给 `state.enabled` 设默认 false：上游 bootstrap 资格判据依赖它，打死会让首次运行探测不启动
 * （实测挂死 auto-bootstrap 用例）。用独立文件而不是复用 `bifrost-state.json`：后者被
 * `hasBlockingRuntimePreferences` 当作「用户改过运行期偏好」从而影响 bootstrap 资格。
 */
import { existsSync, rmSync } from "node:fs";
import { readJsonFile, writeJsonFile } from "./storage.ts";
import { runtimeFile } from "./router-paths.ts";
import { logWarn } from "./logging.ts";

const MARKER_NAME = "router-opted-in.json";

export interface OptInState {
	readonly version: 1;
	/** 用户显式选择：是否允许派发 */
	readonly enabled: boolean;
	readonly at: string;
}

export function optInMarkerPath(cwd?: string): string {
	return runtimeFile(MARKER_NAME, cwd, MARKER_NAME);
}

export function readOptIn(cwd?: string): OptInState | undefined {
	const raw = readJsonFile<unknown>(optInMarkerPath(cwd));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	if (record.version !== 1 || typeof record.enabled !== "boolean") return undefined;
	return { version: 1, enabled: record.enabled, at: typeof record.at === "string" ? record.at : "" };
}

/**
 * 是否授权派发。ADR-0166 D5：证据通过后**默认开启**（opt-out）——
 * 没有标记 = 派发；只有用户显式 `/model-router off` 写了 `enabled:false` 才不派发。
 *
 * `PI_MODEL_ROUTER_OPT_IN=1` 是**测试专用**钩子（与 `PI_MODEL_ROUTER_RUNTIME_IN_CWD` 同型）：
 * 上游 2200 条用例的契约是「路由默认在跑」；默认开启后它冗余但保留（显式钉住该契约），
 * 只有 `test:model-router` 的脚本设它，生产环境不设。
 */
export function isOptedIn(cwd?: string): boolean {
	if (process.env.PI_MODEL_ROUTER_OPT_IN === "1") return true;
	return readOptIn(cwd)?.enabled !== false;
}

export function writeOptIn(enabled: boolean, cwd?: string): boolean {
	try {
		writeJsonFile(optInMarkerPath(cwd), { version: 1, enabled, at: new Date().toISOString() });
		return true;
	} catch (error) {
		logWarn(
			`[bifrost] opt-in marker could not be written (${optInMarkerPath(cwd)}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return false;
	}
}

/** 清空标记（`/model-router reload` 后回到「没表过态」的默认态；测试也用）。 */
export function clearOptIn(cwd?: string): void {
	try {
		rmSync(optInMarkerPath(cwd), { force: true });
	} catch {
		// 清不掉不是错误：下一次写入会覆盖。
	}
}

/** 标记存在即用户表过态（无论开还是关）；用于区分「默认开启」与「被显式关掉」。 */
export function hasOptInDecision(cwd?: string): boolean {
	return existsSync(optInMarkerPath(cwd)) && readOptIn(cwd) !== undefined;
}
