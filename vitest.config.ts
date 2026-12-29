import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/vitest/**/*.test.ts'],
		exclude: ['**/node_modules/**', '**/.pi/**', '**/results/**'],
		// 统一注入测试 git 提交身份（见 test/README.md「Git Ident 注入约定」）
		setupFiles: [
			'test/vitest/setup/git-ident.ts',
			'test/vitest/setup/org-root.ts',
			'test/vitest/setup/schedule-root.ts',
		],
		// e2e 测试可能耗时较长
		testTimeout: 60_000,
		hookTimeout: 60_000,
		// TUI 测试（node-pty）会启动真实 pi -a 进程且操作沙箱文件系统，
		// 并行执行会导致沙箱/端口冲突、TTY 竞争和 stale 状态拾取。
		// 使用 forks pool + 串行文件执行确保测试可靠。
		pool: 'forks',
		fileParallelism: false,
		// 时区统一钉 UTC：本仓的日期/时间戳/指纹测试一律按 UTC 写基线，
		// 否则「本地 UTC+8 绿、CI（UTC）红」这类时区炸弹会反复出现。
		// 这里是**唯一**注入点：npm 脚本不再用 `TZ=UTC` 前缀（那是 POSIX shell 语法，
		// Windows 的 cmd/PowerShell 下 `npm test` 会直接报错，ADR-0151），
		// 所以无论 `npm test` 还是 `npx vitest run` 都由这一行生效。
		//
		// `PI_SANDBOX_CHAIN=off`：sandbox 的目录级策略链会从 cwd 扫到 `/`（与 ADR-0072 的
		// preset 链同型），不兜默认值时开发机上真实的 `.pi/extensions-data/sandbox/config.json`
		// 会渗进用例。要测链的用例必须显式传 `chainDisabled: false`（见
		// `test/vitest/extensions/sandbox.policy.test.ts` 的 `loadTrusted`）。
		env: { TZ: 'UTC', PI_SANDBOX_CHAIN: 'off' },
		// JUnit 落点与 CI 判定解耦：`npm run test:ci` 在本地跑时也带 `--reporter junit`，
		// 若 outputFile 只挂在 CI 分支上，本地会退化成一整份 XML 打到 stdout（ADR-0151）。
		outputFile: {
			junit: 'test/results/vitest-junit.xml',
		},
		// CI 环境下额外输出 JUnit 格式
		...(process.env.CI ? { reporter: ['default', 'junit'] } : {}),
	},
});
