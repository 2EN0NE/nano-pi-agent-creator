/**
 * pi-model-router 的装载入口 —— 我们的接线层（上游源码放在 `upstream/`，另见 UPSTREAM.md）。
 *
 * 这里做三件事（都是**赋值到 globalThis**，上游模块在函数体内惰性读取，所以 ESM 的 import
 * 提升顺序不影响它——不要写成「在上游模块被求值之前」，静态 import 永远先于本模块体求值）：
 * 1. 把日志出口接到本仓 `pi-logger`（上游不能直接 import 我们的包：`@zenone/*` 内部用 `.js`
 *    后缀导入，`node --experimental-strip-types` 解析不了，而上游套件正是那个 loader 跑的）；
 * 2. 用 `@zenone/pi-config` 算出配置双层与运行态目录（ADR-0172 D4/D5：不手写路径拼接）；
 * 3. 转发上游的扩展工厂。
 */
import { dirname, join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { resolveConfigPaths } from '@zenone/pi-config';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import bifrostExtension from './upstream/index.ts';
import { wrapRouterCommand } from './help-wrapper.js';
import { withChineseUi } from './zh-wiring.ts';
import { initRouterLab, initRouterLabInput } from './lab-wiring.ts';

const PLUGIN = 'pi-model-router';
const log = createLogger(PLUGIN);

const cwd = process.cwd();
// `PI_CODING_AGENT_DIR` 是 pi 自己的配置根覆盖（e2e 的 pi-home-guard、多环境隔离都靠它）。
// pi 内核目录被重定向时 `os.homedir()` 仍指向真实 HOME —— 不跟随就会把配置/运行态写进用户
// 真实的 `~/.pi/agent`。路径**仍由 `@zenone/pi-config` 产出**（`agentDir` 选项），插件不拼
// `extensions-data`（AGENTS.md：路径单点归 pi-config）。
const { userFile, projectFile } = resolveConfigPaths(PLUGIN, {
	cwd,
	agentDir: process.env.PI_CODING_AGENT_DIR,
});
const runtimeDir = join(dirname(userFile), 'runtime');

interface RouterBridge {
	plugin: string;
	userFile: string;
	projectFile: string;
	runtimeDir: string;
}

interface RouterLoggerBridge {
	log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

(globalThis as { __piModelRouterPaths?: RouterBridge }).__piModelRouterPaths = {
	plugin: PLUGIN,
	userFile,
	projectFile,
	runtimeDir,
};

(globalThis as { __piModelRouterLogger?: RouterLoggerBridge }).__piModelRouterLogger = {
	log(level, message) {
		// 上游把整句前缀写进 message（如 `Bifrost: ...`），这里按级别原样转交。
		if (level === 'debug') log.debug(message);
		else if (level === 'info') log.info(message);
		else if (level === 'warn') log.warn(message);
		else log.error(message);
	},
};

export default function (pi: ExtensionAPI) {
	const wrapped = withChineseUi(wrapRouterCommand(pi));
	// ADR-0194：lab 的 input 处理器必须先于路由扩展注册——Pi 的 `emitInput` 遇到任一处理器
	// 返回 `handled` 会立即短路后续处理器，而路由在严格失败路径返回 handled（否则会丢回合
	// 起点更新、重发纠正回退归因与 `select()` 预登记）。重复注册由 WeakSet 幂等拦下。
	try {
		initRouterLabInput(wrapped);
	} catch (error) {
		// 边界：实验接线失败不影响路由（fail-open），但必须留痕便于排查接线异常。
		log.warn(
			`[pi-model-router] lab input wiring init failed; rollback attribution disabled: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	bifrostExtension(wrapped);
	try {
		initRouterLab(wrapped);
	} catch (error) {
		// 边界：实验接线失败不影响路由（fail-open），但必须留痕便于排查接线异常。
		log.warn(
			`[pi-model-router] lab wiring init failed; experiments disabled: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}
