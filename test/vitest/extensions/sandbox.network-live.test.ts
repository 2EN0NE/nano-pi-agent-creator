/**
 * sandbox — 网络白名单的**真实**可达性断言（T07，选入型用例）
 *
 * 默认跳过：需要外网，会让 CI 不确定（同仓 e2e 亦禁外部网络）。
 * 需要证明时手动跑：
 *
 *   SANDBOX_NET_E2E=1 npx vitest run test/vitest/extensions/sandbox.network-live.test.ts
 *
 * 断言的是实际 HTTP 结果，不是「命令没报错」。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canonicalize } from '../../../extensions/security/sandbox/policy/paths.js';
import { probeBackend } from '../../../extensions/security/sandbox/backend/runtime.js';

const probe = probeBackend();
// 已在沙箱内跑（`SANDBOX_RUNTIME=1`）时不能验证网络档位：嵌套 Seatbelt 直接 EPERM。
const nested = process.env.SANDBOX_RUNTIME === '1';
const enabled =
	process.env.SANDBOX_NET_E2E === '1' && !nested && probe.supported && probe.dependenciesOk;
const reason = nested
	? '当前 shell 已在沙箱内（嵌套无法验证网络）'
	: process.env.SANDBOX_NET_E2E === '1'
		? '内核后端不可用'
		: '未设置 SANDBOX_NET_E2E=1（默认跳过外部网络断言）';

let workDir: string;

async function init(allowedDomains: string[], deniedDomains: string[] = []): Promise<void> {
	await SandboxManager.reset().catch(() => {});
	await SandboxManager.initialize({
		network: { allowedDomains, deniedDomains },
		filesystem: { denyRead: [], allowWrite: [workDir], denyWrite: [] },
	});
}

/** 返回 curl 的 http_code（连不上/被拦时为 000）。 */
async function httpCode(url: string): Promise<string> {
	const wrapped = await SandboxManager.wrapWithSandbox(
		`curl -sS -m 10 -o /dev/null -w '%{http_code}' ${url}`,
	);
	const result = spawnSync('bash', ['-c', wrapped], { cwd: workDir, encoding: 'utf8' });
	return (result.stdout ?? '').trim() || '000';
}

describe.skipIf(!enabled)(`网络白名单真实可达性（${reason}）`, () => {
	beforeAll(() => {
		const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
		const scratch = join(repoRoot, 'tmp');
		mkdirSync(scratch, { recursive: true });
		workDir = canonicalize(mkdtempSync(join(scratch, 'sandbox-netlive-')));
	});

	afterAll(async () => {
		await SandboxManager.reset().catch(() => {});
		if (workDir) rmSync(workDir, { recursive: true, force: true });
	});

	// 正向用例也在本文件里（ADR-0163 D2 判据要「域名可达 / 不可达」两条腿）：
	// `off` / 白名单外都表现为不可达，只有正向断言能证明「白名单内真的通了」。
	// 注意：`sandbox-runtime` 0.0.26 的代理在部分机器上出口会超时（同一台机器直连 curl 正常），
	// 此时正向用例也会红——那是运行时行为不是策略错误，见 README「已知边界」。

	it('allowlist 档：白名单内域名可达（正向腿）', async () => {
		await init(['example.com']);
		expect(await httpCode('https://example.com')).toBe('200');
	});

	// 通配 `*` 不是本库支持的形态（`domainPatternSchema` 拒绝、`matchesDomainPattern` 只认 `*.`），
	// 下发它等于全禁——所以策略层永远不下发 `*`（见 policy/config.ts 的 effectiveAllowedDomains）。
	it('`*` 不是可用的通配：下发它等于全禁（策略层因此不下发它）', async () => {
		await init(['*']);
		expect(await httpCode('https://example.com')).not.toBe('200');
	});

	it('白名单外域名不可达', async () => {
		await init(['example.com']);
		expect(await httpCode('https://www.iana.org')).not.toBe('200');
	});

	it('deniedDomains 优先于 allowedDomains', async () => {
		await init(['example.com'], ['example.com']);
		expect(await httpCode('https://example.com')).not.toBe('200');
	});

	it('off 档（空白名单）全禁', async () => {
		await init([]);
		expect(await httpCode('https://example.com')).not.toBe('200');
	});
});
