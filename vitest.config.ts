import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/vitest/**/*.test.ts'],
		exclude: ['**/node_modules/**', '**/.pi/**', '**/results/**'],
		// 统一注入测试 git 提交身份（见 test/README.md「Git Ident 注入约定」）
		setupFiles: ['test/vitest/setup/git-ident.ts', 'test/vitest/setup/org-root.ts'],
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
		// npm 脚本里也加了 TZ=UTC，这里是「直接 npx vitest run」时的兜底。
		env: { TZ: 'UTC' },
		// CI 环境下额外输出 JUnit 格式
		...(process.env.CI
			? {
					reporter: ['default', 'junit'],
					outputFile: {
						junit: 'test/results/vitest-junit.xml',
					},
				}
			: {}),
	},
});
