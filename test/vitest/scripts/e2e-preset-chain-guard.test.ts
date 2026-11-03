/**
 * `preset-ancestor-guard.sh` 的 `chain_guard_work_root` 行为测试
 *
 * 它守护的是 `preset` 链用例里对 `${PI_E2E_CHAIN_WORK}/mitsupi-e2e-preset-chain/<slug>`
 * 的 `rm -rf`，因此必须是 **fail-closed**：判不出来就拒绝，而不是放行。
 *
 * 覆盖两条曾经 fail-open 的绕过路径（审查实测均能通过旧实现）：
 *   - 相对路径（首跑时目录尚不存在）：旧实现只在 `[[ -d ]]` 成立时才规范化 →
 *     直接用原始字符串比对，四个分支全不命中；而 `rm -rf` 按**用例 cwd**（仓库根）解析。
 *   - 指向仓库 / $HOME 的软链：旧实现用 `pwd`（逻辑路径，保留软链名）→ 字符串比对绕过。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('../../e2e/helpers/preset-ancestor-guard.sh', import.meta.url));

let root: string;
let repo: string;
let home: string;
let work: string;

interface GuardResult {
	output: string;
	status: number;
}

/** source 守卫（其末尾在 source 期调用 chain_guard_work_root，失败即 exit 1）。 */
function runGuard(env: Record<string, string>): GuardResult {
	const full: Record<string, string> = {
		PATH: process.env.PATH ?? '/usr/bin:/bin',
		ROOT_DIR: repo,
		HOME: home,
		...env,
	};
	try {
		const out = execFileSync('/bin/bash', ['-c', `set -u; source '${GUARD}'`], {
			env: full,
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { output: out, status: 0 };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; status?: number };
		return { output: `${e.stdout ?? ''}${e.stderr ?? ''}`, status: e.status ?? 1 };
	}
}

beforeEach(() => {
	// tmpdir 在 macOS 上是 /var/... 的逻辑路径（/var → /private/var）：这里刻意取物理路径，
	// 让「合法根」用例不与软链解析纠缠。
	root = execFileSync('mktemp', ['-d', join(tmpdir(), 'chain-guard-XXXXXX')], {
		encoding: 'utf-8',
	}).trim();
	repo = join(root, 'repo');
	home = join(root, 'home');
	work = join(root, 'chain-work');
	mkdirSync(repo, { recursive: true });
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('chain_guard_work_root', () => {
	it('绝对路径、不存在、在仓库与 $HOME 之外 → 放行（且不对目标产生副作用）', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: work });
		expect(r.output).toBe('');
		expect(r.status).toBe(0);
		// 校验阶段不得 mkdir：非法目标也会走到这里，凭空建目录属于副作用
		expect(existsSync(work)).toBe(false);
	});

	it('含 `..` 段 → 拒绝（比对目标与 rm -rf 目标会错位）', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: `${root}/repo/../chain-work` });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得含 . 或 .. 段');
	});

	it('相对路径（首跑时不存在）→ 拒绝：按用例 cwd 解析会与校验错位', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: 'tmp/chain-work' });
		expect(r.status).toBe(1);
		expect(r.output).toContain('必须是绝对路径');
	});

	it('相对路径即使已存在 → 同样拒绝（判据是绝对性，不是存在性）', () => {
		mkdirSync(join(repo, 'tmp', 'chain-work'), { recursive: true });
		const r = runGuard({ PI_E2E_CHAIN_WORK: 'tmp/chain-work' });
		expect(r.status).toBe(1);
		expect(r.output).toContain('必须是绝对路径');
	});

	it('在仓库内 → 拒绝（模块解析会被仓库 node_modules 掩盖）', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: join(repo, 'chain-work') });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得在仓库内');
	});

	it('软链指向仓库 → 拒绝（必须取物理路径，pwd 的逻辑路径会绕过）', () => {
		const link = join(root, 'link-to-repo');
		symlinkSync(repo, link);
		const r = runGuard({ PI_E2E_CHAIN_WORK: link });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得');
	});

	it('软链指向 $HOME → 拒绝', () => {
		const link = join(root, 'link-to-home');
		symlinkSync(home, link);
		const r = runGuard({ PI_E2E_CHAIN_WORK: link });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得是 $HOME');
	});

	it('是 / → 拒绝', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: '/' });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得是 / 或空串');
	});

	it('是仓库的祖先 → 拒绝', () => {
		const r = runGuard({ PI_E2E_CHAIN_WORK: root });
		expect(r.status).toBe(1);
		expect(r.output).toContain('不得是仓库根或其祖先');
	});
});
