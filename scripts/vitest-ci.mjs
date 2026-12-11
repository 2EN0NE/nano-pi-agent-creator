#!/usr/bin/env node
/**
 * `npm run test:ci` 的跨平台包装（ADR-0151 D3）。
 *
 * 为什么需要它：`TZ=UTC CI=true vitest ...` 的环境变量前缀是 POSIX shell 语法，cmd.exe /
 * PowerShell 下 `npm test` 会直接报错，所以前缀必须去掉；但 `CI` 本身带语义——
 * vitest 的 CI 模式，以及 `test/vitest/helpers/sandbox.ts` 里 `useMockLLM` 的默认值来源。
 * 这里用 Node 注入环境变量后再拉起 vitest：两种 shell 下语义一致，本地 `test:ci`
 * 仍然等价于 CI（不再出现「本地 CI 模式去起真实模型」这种静默差异）。
 *
 * 报告形状（default + junit、outputFile 落点）**不在这里重复声明**：`CI=true` 会命中
 * `vitest.config.ts` 的 CI 分支，那里是唯一来源——wrapper 再写一遍 `--reporter` 会因 CLI
 * 优先而静默盖掉配置改动。
 *
 * 额外 argv 原样转发，便于定点跑：
 *   npm run test:ci -- test/vitest/scripts/materialize.test.ts
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// 直接跑 vitest 的 ESM 入口，而不是 `node_modules/.bin/vitest`：后者在 Windows 上是 .cmd，
// spawn 需要 shell 才能执行（D3 不允许）。
const require = createRequire(import.meta.url);
const vitestCli = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');

const child = spawnSync(
	process.execPath,
	[vitestCli, 'run', '--pool', 'forks', ...process.argv.slice(2)],
	{ stdio: 'inherit', env: { ...process.env, CI: 'true' } },
);
// 启动失败（vitest 缺失、execPath 不可用）必须炸出来，不要伪装成「测试通过/失败」。
if (child.error) throw child.error;
process.exit(child.status ?? 1);
