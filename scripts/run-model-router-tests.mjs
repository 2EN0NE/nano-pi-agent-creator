#!/usr/bin/env node
/**
 * `npm run test:model-router` 的跨平台包装（ADR-0151 D3/D6）。
 *
 * 为什么需要它：上游套件需要 3 个测试专用环境变量，POSIX 的 `VAR=1 node ...` 前缀在
 * Windows 原生 cmd.exe 下会直接报错。这里用 Node 注入环境变量后再拉起 node:test，
 * 并把 cwd 固定到上游快照目录，两种 shell 下语义一致。
 *
 * 额外 argv 原样转发，便于定点跑：
 *   npm run test:model-router -- tests/config.test.ts
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const upstreamDir = join(repoRoot, 'extensions', 'auto', 'pi-model-router', 'upstream');
const extraArgs = process.argv.slice(2);
// 只跑 `.test.ts` 一支（2098 条）：上游的 65 个 `*.test.mjs` 是**上游本仓自身**的工程门禁/发布/
// 验收套件（ast-grep、complexity、crap、release、verify-release、acceptance-live），依赖上游
// scripts、外部 CLI 与网络，vendored 布局下实测大片失败；行为用例都在 `.ts` 一支里。
// 这条口子登记在插件 `UPSTREAM.md`「门禁豁免」表——改这段即改变 CI 的信号面。
const targets = extraArgs.length > 0 ? extraArgs : ['tests/*.test.ts', 'modules/*/tests/*.test.ts'];

// ── 按名排除的上游用例 ────────────────────────────────────────────────
// `--test-skip-pattern` 是把命中用例**整条移出运行集**（不是标 skipped），所以每一条都必须
// 在这里登记理由；改动此表即改变 CI 的信号面。
//
// macOS 时序：规则安全探测的 spawnSync 子进程预算只有 500ms（`BACKTRACKING_PROBE_TIMEOUT_MS`），
// shell 夹具在 macOS 上稳定超时 → 本机必红、ubuntu CI 通过。因此**只在 darwin 排除**，
// 好让 CI 仍然真的跑这三条（其中含 fail-closed 的「未终止 verdict 不得放行」断言）。
const MACOS_TIMING_SKIPS = [
	'rejects one timed-out pattern and keeps probing the rest',
	'rejects unterminated verdicts instead of admitting an incomplete result',
	'keeps candidate preview and probe',
];
// 环境绑定：需要「隔离源副本」旁边有 node_modules；副本落在 /tmp，没有可解析的
// `@earendil-works/pi-coding-agent`，任何平台都会 ERR_MODULE_NOT_FOUND。
// 修法是改夹具的副本策略，不是放宽断言。
const ENVIRONMENT_SKIPS = ['fault control: complete-on-refresh-failure'];
const skippedNames = [
	...ENVIRONMENT_SKIPS,
	...(process.platform === 'darwin' ? MACOS_TIMING_SKIPS : []),
];
const skipFlags = skippedNames.length > 0 ? [`--test-skip-pattern=${skippedNames.join('|')}`] : [];

const child = spawnSync(
	process.execPath,
	['--test', '--experimental-strip-types', ...skipFlags, ...targets],
	{
		cwd: upstreamDir,
		stdio: 'inherit',
		env: {
			...process.env,
			PI_MODEL_ROUTER_RUNTIME_IN_CWD: '1',
			PI_MODEL_ROUTER_OPT_IN: '1',
			PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES: '1',
		},
	},
);
// 启动失败（execPath 不可用、cwd 丢失）必须炸出来，不要伪装成「测试通过/失败」。
if (child.error) throw child.error;
process.exit(child.status ?? 1);
