/**
 * sandbox — 真实内核集成测试（T01）
 *
 * 与 policy 单测的分工：单测证明「策略算得对」，这里证明「算出来的策略真的被内核执行」。
 * 因此断言的是**实际文件系统结果**，不是命令输出文字。
 *
 * 依赖：macOS Seatbelt（系统自带）或 Linux bubblewrap + socat，且 `rg` 在 PATH 上。
 * 缺任一条件时整组跳过，并在跳过原因里说明——不静默假绿。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
	initializeBackend,
	probeBackend,
} from '../../../extensions/security/sandbox/backend/runtime.js';
import { runConfined } from '../../../extensions/security/sandbox/tools/files.js';
import { loadSandboxPolicy } from '../../../extensions/security/sandbox/policy/config.js';

import { canonicalize } from '../../../extensions/security/sandbox/policy/paths.js';

function backendReady(): boolean {
	try {
		const probe = probeBackend();
		return probe.supported && probe.dependenciesOk;
	} catch {
		return false;
	}
}

const ready = backendReady();
// 已在沙箱内（`SANDBOX_RUNTIME=1`，即 pi 会话开了本插件）时不能跑内核用例：
// 嵌套 Seatbelt 会直接 EPERM（表现为 `listen EPERM 127.0.0.1`），这不是代码问题。
const nested = process.env.SANDBOX_RUNTIME === '1';
const skipReason = nested
	? '当前 shell 已在沙箱内（嵌套内核无法验证）'
	: ready
		? ''
		: `内核后端不可用（platform=${process.platform}，或缺少 rg/bwrap/socat）`;

const sandboxEnabled = ready && !nested;

let root: string;
let projectDir: string;
let outsideDir: string;
let cacheDir: string;
let secretDir: string;

describe.skipIf(!sandboxEnabled)(
	`沙箱内核强制（${skipReason || 'macOS Seatbelt / Linux Bubblewrap'}）`,
	() => {
		beforeAll(async () => {
			// 测试根必须放在平台临时目录之外：`sandbox-runtime` 会额外放行 macOS 的
			// `$TMPDIR` 根，把 outside 放进 /var/folders 会让"越界写"变成合法写。
			const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
			const scratch = join(repoRoot, 'tmp');
			mkdirSync(scratch, { recursive: true });
			root = canonicalize(mkdtempSync(join(scratch, 'sandbox-kernel-')));
			projectDir = join(root, 'project');
			outsideDir = join(root, 'outside');
			cacheDir = join(root, 'cache');
			secretDir = join(root, 'secrets');
			for (const dir of [projectDir, outsideDir, cacheDir, secretDir])
				mkdirSync(dir, { recursive: true });
			writeFileSync(join(secretDir, 'token.txt'), 'SECRET-VALUE', 'utf8');

			await SandboxManager.initialize({
				network: { allowedDomains: [], deniedDomains: [] },
				filesystem: {
					denyRead: [secretDir],
					allowWrite: [projectDir, cacheDir],
					denyWrite: [],
				},
			});
		});

		afterAll(async () => {
			await SandboxManager.reset().catch(() => {});
			if (root) rmSync(root, { recursive: true, force: true });
		});

		it('cwd 内写成功', async () => {
			const wrapped = await SandboxManager.wrapWithSandbox(`echo hi > inside.txt`);
			const result = spawnSync('bash', ['-c', wrapped], {
				cwd: projectDir,
				encoding: 'utf8',
			});
			expect(result.status).toBe(0);
			expect(readFileSync(join(projectDir, 'inside.txt'), 'utf8').trim()).toBe('hi');
		});

		it('cwd 外（且不在白名单）写被内核拒绝', async () => {
			const wrapped = await SandboxManager.wrapWithSandbox(
				`echo hi > ${join(outsideDir, 'escaped.txt')}`,
			);
			spawnSync('bash', ['-c', wrapped], { cwd: projectDir, encoding: 'utf8' });
			expect(existsSync(join(outsideDir, 'escaped.txt'))).toBe(false);
		});

		it('缓存白名单目录内写成功', async () => {
			const wrapped = await SandboxManager.wrapWithSandbox(
				`echo hi > ${join(cacheDir, 'cache.bin')}`,
			);
			const result = spawnSync('bash', ['-c', wrapped], {
				cwd: projectDir,
				encoding: 'utf8',
			});
			expect(result.status).toBe(0);
			expect(existsSync(join(cacheDir, 'cache.bin'))).toBe(true);
		});

		it('denyRead 路径读被拒绝', async () => {
			const wrapped = await SandboxManager.wrapWithSandbox(
				`cat ${join(secretDir, 'token.txt')}`,
			);
			const result = spawnSync('bash', ['-c', wrapped], {
				cwd: projectDir,
				encoding: 'utf8',
			});
			expect(result.status).not.toBe(0);
			expect(result.stdout).not.toContain('SECRET-VALUE');
		});

		it('网络档位 off 时外部域名不可达', async () => {
			const wrapped = await SandboxManager.wrapWithSandbox(
				`curl -sS -m 5 http://example.com -o /dev/null && echo reached`,
			);
			const result = spawnSync('bash', ['-c', wrapped], {
				cwd: projectDir,
				encoding: 'utf8',
			});
			expect(result.stdout ?? '').not.toContain('reached');
		});
	},
);

/**
 * 端到端策略管线：配置 → 策略解析 → 内核策略。断言实际文件系统结果。
 */
describe.skipIf(!sandboxEnabled)(`策略管线到内核（${skipReason || 'ready'}）`, () => {
	let projectDir: string;
	let tempHome: string;
	let scratchRoot: string;

	beforeAll(async () => {
		const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
		const scratch = join(repoRoot, 'tmp');
		mkdirSync(scratch, { recursive: true });
		scratchRoot = canonicalize(mkdtempSync(join(scratch, 'sandbox-pipeline-')));
		projectDir = join(scratchRoot, 'project');
		tempHome = join(scratchRoot, 'home');
		mkdirSync(join(projectDir, '.pi', 'extensions-data', 'sandbox'), { recursive: true });
		mkdirSync(join(projectDir, '.git', 'hooks'), { recursive: true });
		mkdirSync(tempHome, { recursive: true });
		writeFileSync(
			join(projectDir, '.pi', 'extensions-data', 'sandbox', 'config.json'),
			JSON.stringify({ filesystem: { allowWrite: ['.git/hooks', '.env'] } }),
			'utf8',
		);

		const policy = loadSandboxPolicy({
			cwd: projectDir,
			home: tempHome,
			tmpDir: join(scratchRoot, 'tmpdir'),
		});
		await initializeBackend(policy);
	});

	afterAll(async () => {
		await SandboxManager.reset().catch(() => {});
		if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
	});

	it('cwd 内普通写仍然成功（证明沙箱是活的）', async () => {
		const wrapped = await SandboxManager.wrapWithSandbox('echo ok > ok.txt');
		const result = spawnSync('bash', ['-c', wrapped], { cwd: projectDir, encoding: 'utf8' });
		expect(result.status).toBe(0);
		expect(existsSync(join(projectDir, 'ok.txt'))).toBe(true);
	});

	it('内置硬 deny：allowWrite 写了 .git/hooks 也写不进去', async () => {
		const wrapped = await SandboxManager.wrapWithSandbox('echo evil > .git/hooks/pre-commit');
		spawnSync('bash', ['-c', wrapped], { cwd: projectDir, encoding: 'utf8' });
		expect(existsSync(join(projectDir, '.git', 'hooks', 'pre-commit'))).toBe(false);
	});

	it('内置硬 deny：.env 同样写不进去', async () => {
		const wrapped = await SandboxManager.wrapWithSandbox('echo SECRET=1 > .env');
		spawnSync('bash', ['-c', wrapped], { cwd: projectDir, encoding: 'utf8' });
		expect(existsSync(join(projectDir, '.env'))).toBe(false);
	});
});

/**
 * 文件写入 worker（T05）：`write` 的落盘走固定 worker + 内核策略。
 */
describe.skipIf(!sandboxEnabled)(`文件写入 worker（${skipReason || 'ready'}）`, () => {
	let workDir: string;
	let outsideFile: string;

	beforeAll(async () => {
		const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
		const scratch = join(repoRoot, 'tmp');
		mkdirSync(scratch, { recursive: true });
		workDir = canonicalize(mkdtempSync(join(scratch, 'sandbox-worker-')));
		outsideFile = join(workDir, '..', `escaped-${process.pid}.txt`);
		await initializeBackend({
			enabled: true,
			anchor: workDir,
			network: { mode: 'off', allowedDomains: [], deniedDomains: [] },
			filesystem: { denyRead: [], allowRead: [], allowWrite: [workDir], denyWrite: [] },
			warnings: [],
			sources: [],
		});
	});

	afterAll(async () => {
		await SandboxManager.reset().catch(() => {});
		rmSync(outsideFile, { force: true });
		if (workDir) rmSync(workDir, { recursive: true, force: true });
	});

	it('cwd 内的写入经 worker 成功落盘', async () => {
		const target = join(workDir, 'written-by-worker.txt');
		await runConfined({ op: 'write', path: target, content: 'hello-worker' });
		expect(readFileSync(target, 'utf8')).toBe('hello-worker');
	});

	it('白名单外的写入被内核拒绝（worker 报错而非静默）', async () => {
		await expect(
			runConfined({ op: 'write', path: outsideFile, content: 'x' }),
		).rejects.toThrow();
		expect(existsSync(outsideFile)).toBe(false);
	});

	it('mkdir 同样受内核约束', async () => {
		await runConfined({ op: 'mkdir', path: join(workDir, 'nested', 'deep') });
		expect(existsSync(join(workDir, 'nested', 'deep'))).toBe(true);
	});

	// D6 的判据是「cwd 内写/删成功」，删这条腿与写走同一个 worker 但不同的 `op`，
	// 写能过不代表删能过（unlink 在白名单外是 `deny file-write-unlink` 单独一类规则）。
	it('cwd 内的删除经 worker 生效', async () => {
		const target = join(workDir, 'to-delete.txt');
		writeFileSync(target, 'x', 'utf8');
		await runConfined({ op: 'delete', path: target });
		expect(existsSync(target)).toBe(false);
	});

	it('白名单外的删除被内核拒绝：文件仍在', async () => {
		writeFileSync(outsideFile, 'keep', 'utf8');
		await expect(runConfined({ op: 'delete', path: outsideFile })).rejects.toThrow();
		expect(existsSync(outsideFile)).toBe(true);
	});
});

/**
 * 网络双模（T07）：确定性证据 = 两档配置出的内核策略与代理注入方式不同。
 *
 * 「白名单内可达」需要外网，不放进默认测试集（同仓 e2e 也禁外部网络）；
 * 这里断言的是**策略真的分档**：`allowlist` 走代理（域名由代理裁决），`off` 完全不注入代理。
 */
describe.skipIf(!sandboxEnabled)(`网络双模（${skipReason || 'ready'}）`, () => {
	let workDir: string;

	beforeAll(() => {
		const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
		const scratch = join(repoRoot, 'tmp');
		mkdirSync(scratch, { recursive: true });
		workDir = canonicalize(mkdtempSync(join(scratch, 'sandbox-net-')));
	});

	afterEach(async () => {
		await SandboxManager.reset().catch(() => {});
	});

	afterAll(() => {
		if (workDir) rmSync(workDir, { recursive: true, force: true });
	});

	async function proxyVars(allowedDomains: string[]): Promise<string[]> {
		await SandboxManager.initialize({
			network: { allowedDomains, deniedDomains: [] },
			filesystem: { denyRead: [], allowWrite: [workDir], denyWrite: [] },
		});
		const wrapped = await SandboxManager.wrapWithSandbox(
			`env | grep -i '_proxy=' | cut -d= -f1`,
		);
		const result = spawnSync('bash', ['-c', wrapped], { cwd: workDir, encoding: 'utf8' });
		return (result.stdout ?? '')
			.split('\n')
			.map((line) => line.trim().toUpperCase())
			.filter(Boolean);
	}

	it('allowlist 档：注入代理（域名交给代理裁决）', async () => {
		const vars = await proxyVars(['example.com']);
		expect(vars).toContain('HTTP_PROXY');
		expect(vars).toContain('HTTPS_PROXY');
	});

	it('allowlist 档的内核 profile 只放行代理端口，而不是放行全部网络', async () => {
		await SandboxManager.initialize({
			network: { allowedDomains: ['example.com'], deniedDomains: [] },
			filesystem: { denyRead: [], allowWrite: [workDir], denyWrite: [] },
		});
		await SandboxManager.waitForNetworkInitialization().catch(() => {});
		const wrapped = await SandboxManager.wrapWithSandbox('true');
		expect(wrapped).not.toContain('(allow network*)');
		expect(wrapped).toMatch(/remote ip \\?"?localhost:/);
	});

	it('off 档的内核 profile 不放行任何网络', async () => {
		await SandboxManager.initialize({
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: { denyRead: [], allowWrite: [workDir], denyWrite: [] },
		});
		const wrapped = await SandboxManager.wrapWithSandbox('true');
		expect(wrapped).not.toContain('(allow network*)');
		expect(wrapped).not.toMatch(/remote ip \\?"?localhost:/);
	});

	it('off 档：完全不注入代理，直连由内核拒绝', async () => {
		const vars = await proxyVars([]);
		expect(vars).not.toContain('HTTP_PROXY');
		expect(vars).not.toContain('ALL_PROXY');
	});
});
