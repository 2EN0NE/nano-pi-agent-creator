import { logWarn } from "./logging.ts";
/**
 * [pi-model-router patch-4] 配置与运行态的落点（ADR-0172 D4/D5）。
 *
 * 上游把配置写 `cwd/.pi/bifrost.json`、运行态写 `cwd/.pi/bifrost-*.json`。本仓的规矩是：
 * 配置走 `pi-config` 双层（池在用户级、偏好可项目级覆盖），运行态落用户级 extensions-data，
 * 与 cwd 解耦——健康度与分类缓存是 provider 事实，不是项目事实；cwd 内的产物会污染仓库，
 * 也会被 pi-rewind 当成可回滚的会话产物。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ROUTER_PLUGIN_NAME = "pi-model-router";

/** 上游运行态在 cwd 里的前缀；命中它的旧路径会被重定向到 runtime 目录。 */
export const LEGACY_RUNTIME_PREFIX = ".pi/bifrost-";

/** 本仓约定的旧配置位置（迁移提示用，不再作为读取来源）。 */
export const LEGACY_CONFIG_RELATIVE = ".pi/bifrost.json";

/**
 * 测试钩子（与 `PI_PRESET_CHAIN` 同型，**只允许测试 harness 设置**）：上游套件假定运行态就在
 * `cwd/.pi/`，为了让 2200 个既有用例继续自证，测试进程把它指回 cwd；生产不设这两个变量，
 * 因此运行态照 ADR-0172 D5 落在用户级 extensions-data，与 cwd 无关。
 */
/**
 * agent 目录：**不 import pi 包**——上游有个「把源码整目录复制到临时目录再跑」的故障注入测试，
 * 复制体里没有 node_modules，任何 pi 包 import 都会让它 ERR_MODULE_NOT_FOUND。
 * 生产路径由接线层注入（`@zenone/pi-config` 算出的 runtimeDir），这里只是兜底。
 */
function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? homedir(), ".pi", "agent");
}

function runtimeDirOverride(cwd?: string): string | undefined {
	const explicit = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
	if (explicit) return explicit;
	if (process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD === "1") return join(cwd ?? process.cwd(), ".pi");
	return undefined;
}

export function runtimeDir(cwd?: string): string {
	return (
		runtimeDirOverride(cwd) ??
		bridge()?.runtimeDir ??
		join(agentDir(), "extensions-data", ROUTER_PLUGIN_NAME, "runtime")
	);
}

export function runtimeFile(name: string, cwd?: string, legacyName?: string): string {
	return join(runtimeDir(cwd), runtimeDirOverride(cwd) && legacyName ? legacyName : name);
}

/** `.pi/bifrost-cache.jsonl` → `cache.jsonl`（保留扩展名，去掉上游前缀与产品名）。 */
export function runtimeNameForLegacy(defaultRelativePath: string): string {
	return defaultRelativePath.slice(LEGACY_RUNTIME_PREFIX.length);
}

/**
 * 配置文件路径：优先用接线层通过 `globalThis.__piModelRouterPaths` 注入的值（由 `@zenone/pi-config`
 * 产出，ADR-0172 D4）。注入缺失时（上游单测直接 import 本模块）按同一形状本地推导，
 * 保证测试与真实运行看到同一组路径。
 */
interface RouterPathBridge {
	plugin: string;
	userFile: string;
	projectFile: string;
	runtimeDir: string;
}

function bridge(): RouterPathBridge | undefined {
	return (globalThis as { __piModelRouterPaths?: RouterPathBridge }).__piModelRouterPaths;
}

export function routerConfigFiles(cwd: string): { userFile: string; projectFile: string } {
	const injected = bridge();
	if (injected) return { userFile: injected.userFile, projectFile: injected.projectFile };
	const userDir = join(agentDir(), "extensions-data", ROUTER_PLUGIN_NAME);
	return {
		userFile: join(userDir, "config.json"),
		projectFile: join(cwd, ".pi", "extensions-data", ROUTER_PLUGIN_NAME, "config.json"),
	};
}

/**
 * 运行态状态文件相对 agent 目录的落点，供用户可见文案使用（ADR-0172 D5）。
 *
 * 运行态从 `cwd/.pi/bifrost-*` 搬进用户级 runtime 之后，提示里再写 `.pi/bifrost-state.json`
 * 就是把用户指向一个永远不会被读写的文件——legacy-conflict / runtime-state-invalid 两条
 * 修复指引都只能靠它，所以文案统一改用这里的一处事实源（纯常量，不引入 IO：渲染层要保持无副作用）。
 */
export const RUNTIME_STATE_HINT = `extensions-data/${ROUTER_PLUGIN_NAME}/runtime/state.json`;

const warned = new Set<string>();

function warnOnce(path: string, message: string): void {
	if (warned.has(path)) return;
	warned.add(path);
	// 上游侧用的是 console（本仓 eslint 对 upstream/ 已登记豁免）；接线层不经过这里。
	logWarn(`[pi-model-router] ${message}`);
}

/**
 * 旧运行态文件的迁移提示：只 warn、不读（唯一例外是 v1 可靠性 store 的一次性迁移，
 * 由 reliability-migration 自行读旧路径）。因此在重定向发生时调用。
 */
export function noteLegacyRuntimeFile(cwd: string, defaultRelativePath: string): void {
	const legacy = join(cwd, defaultRelativePath);
	if (!existsSync(legacy)) return;
	warnOnce(
		legacy,
		`ignoring legacy runtime file ${legacy}; runtime state now lives in ${runtimeDir()}（旧文件不会被读取或更新，可自行删除）`,
	);
}

/** 旧配置文件提示：`.pi/bifrost.json` 不再是配置来源。 */
export function noteLegacyConfigFile(cwd: string): void {
	const legacy = join(cwd, LEGACY_CONFIG_RELATIVE);
	if (!existsSync(legacy)) return;
	const next = routerConfigFiles(cwd);
	warnOnce(
		legacy,
		`ignoring legacy config ${legacy}；配置已迁到 ${next.userFile}（用户级）与 ${next.projectFile}（项目级）`,
	);
}
