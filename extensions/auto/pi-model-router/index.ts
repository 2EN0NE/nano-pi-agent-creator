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
	bifrostExtension(wrapRouterCommand(pi));
}
