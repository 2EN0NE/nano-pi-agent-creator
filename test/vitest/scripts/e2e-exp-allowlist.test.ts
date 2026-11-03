/**
 * 独立 `.exp` 脚本白名单
 *
 * 约定（test/README.md「两种测试模式」）：新测试用 `tui-expect.smoke.test.sh`——
 * 脱离 `tui_expect_test` 的独立 `.exp` 拿不到沙箱、就绪门与两段式收尾，pi 1.0 起
 * fullscreen 场景下长期假失败。
 *
 * 现状曾与文档相反：README / ADR-0004 写「`.exp` 已废弃」，而
 * `sync-tool/tui-integration.test.exp` 仍在、且被 runner 执行并通过。两边都要可信：
 * 要么迁移，要么**显式登记**。本门禁把「登记」变成可执行的约束——新增 `.exp`
 * 不登记即失败，避免文档再次与仓库现状背离。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const E2E_ROOT = join(REPO_ROOT, 'test', 'e2e');

/** 登记在册的例外（相对仓库根）：迁移或删除时同步移除这里的条目。 */
const REGISTERED_EXP: Readonly<Record<string, string>> = {
	'test/e2e/extensions/sync-tool/tui-integration.test.exp':
		'驱动 scripts/sync-to-local-pi.ts 的 raw-mode 多选提示（不经 pi TUI、不涉 fullscreen），改写成 tui_expect_test 需额外起一个 pi 会话',
};

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (full.endsWith('.test.exp')) out.push(relative(REPO_ROOT, full));
	}
	return out;
}

describe('独立 .exp 脚本', () => {
	it('必须在白名单里登记（未登记请改用 tui-expect.smoke.test.sh）', () => {
		const found = walk(E2E_ROOT).sort();
		const unregistered = found.filter((f) => !(f in REGISTERED_EXP));
		expect(
			unregistered,
			'新增独立 .exp 必须在 test/vitest/scripts/e2e-exp-allowlist.test.ts 的 REGISTERED_EXP 里登记理由；' +
				'默认形态是 tui-expect.smoke.test.sh（见 test/README.md）',
		).toEqual([]);
	});

	it('白名单不得登记已不存在的文件（防止文档继续背离现状）', () => {
		const found = new Set(walk(E2E_ROOT));
		const stale = Object.keys(REGISTERED_EXP).filter((f) => !found.has(f));
		expect(stale, '该 .exp 已迁移/删除 → 同步删掉 REGISTERED_EXP 里的条目').toEqual([]);
	});
});
