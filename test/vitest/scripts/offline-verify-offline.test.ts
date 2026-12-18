/**
 * offline 依赖树完整性自检（`scripts/offline/verify-offline.mjs`）— Vitest 集成测试
 *
 * 这个脚本是 pack 的**打包前门禁**（有截断则 `die`），它的判据错了就等于门禁形同虚设：
 *   1. 假阴性：被截断的包报"通过" → 离线包带着白屏/零样式的插件上线（本测试的主目标）；
 *   2. 假阳性：干净机器报"截断" → pack 无故中止，开发被迫绕开门禁；
 *   3. 退出码语义：`1` 只能表示"发现截断"，否则调用方会把脚本崩溃误诊成资源损坏。
 *
 * 直接跑真实脚本（不抽纯函数）：判据依赖 marker/索引/切片的真实布局，复刻一份等于测影子实现。
 * 夹具按 `@plannotator/pi-extension` 的 `packApp()` 格式造：`页面 + marker + 索引JSON行 + 资源原文`。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const VERIFY = join(REPO_ROOT, 'scripts/offline/verify-offline.mjs');
const MARKER = '<plaintext hidden><!--plannotator:packed-assets-->';

const PAGE = `<!doctype html><html><head><link rel="stylesheet" href="/assets/style-AAA.css"><script src="/assets/index-BBB.js"></script></head><body><div id="root"></div></body></html>`;

interface RunResult {
	rc: number;
	stdout: string;
	stderr: string;
	report: Record<string, unknown> | null;
}

function run(agentDir: string, extraArgs: string[] = []): RunResult {
	const work = mkdtempSync(join(tmpdir(), 'pi-offline-verify-'));
	const reportPath = join(work, 'verify.json');
	try {
		let rc = 0;
		let stdout = '';
		let stderr = '';
		try {
			stdout = execFileSync(
				process.execPath,
				[VERIFY, '--agent-dir', agentDir, '--report', reportPath, ...extraArgs],
				{ cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' },
			);
		} catch (err) {
			const e = err as { status?: number; stdout?: string; stderr?: string };
			rc = e.status ?? -1;
			stdout = e.stdout ?? '';
			stderr = e.stderr ?? '';
		}
		let report: Record<string, unknown> | null = null;
		try {
			report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
		} catch {
			report = null;
		}
		return { rc, stdout, stderr, report };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** 按 packApp() 的真实格式造一个打包型 UI：页面 + marker + 索引行 + 资源原文。 */
function buildPacked(page: string, assets: Record<string, string>): string {
	const index: Record<string, { type: string; start: number; end: number }> = {};
	const data: string[] = [];
	let offset = 0;
	for (const [name, content] of Object.entries(assets)) {
		index[name] = { type: 'text/javascript', start: offset, end: offset + content.length };
		data.push(content);
		offset += content.length;
	}
	return `${page}${MARKER}${JSON.stringify(index)}\n${data.join('')}`;
}

const ASSETS = {
	'/assets/style-AAA.css': 'body{margin:0}'.repeat(200),
	'/assets/index-BBB.js': 'console.log("hello")'.repeat(500),
};

/** 在临时 agent 目录的 npm 树里放一个文件，返回 agentDir。 */
function agentWith(relPath: string, content: string): string {
	const agentDir = mkdtempSync(join(tmpdir(), 'pi-offline-verify-agent-'));
	const full = join(agentDir, relPath);
	mkdirSync(resolve(full, '../'), { recursive: true });
	writeFileSync(full, content);
	return agentDir;
}

const PKG = 'npm/node_modules/@acme/ui/plannotator.html';

describe('offline verify-offline（依赖树完整性门禁）', () => {
	it('完整包 → 退出码 0，报告记录扫描计数且无 error', () => {
		const agentDir = agentWith(PKG, buildPacked(PAGE, ASSETS));
		try {
			const r = run(agentDir);
			expect(r.rc).toBe(0);
			expect(r.stdout).toContain('通过');
			expect(r.report?.uiChecked).toBe(1);
			expect(r.report?.assetsChecked).toBe(2);
			expect(r.report?.errors).toEqual([]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('尾部被截断（资源切片变短）→ 退出码 1 并点名资源', () => {
		const full = buildPacked(PAGE, ASSETS);
		const agentDir = agentWith(PKG, full.slice(0, full.length - 100));
		try {
			const r = run(agentDir);
			expect(r.rc).toBe(1);
			expect(String(r.report?.errors)).toMatch(/内嵌资源被截断/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('marker 之前就被截断（只剩页面前缀）→ 退出码 1，不得报“通过”', () => {
		// 只保留页面本体：引用 /assets/、没有索引、文档收不了尾
		const agentDir = agentWith(PKG, `${PAGE}<div id="half`);
		try {
			const r = run(agentDir);
			expect(r.rc).toBe(1);
			expect(String(r.report?.errors)).toMatch(/marker 之前就被截断/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('不误报：未打包但完整的 HTML（引用 /assets/ 且以 </html> 收尾）→ 0', () => {
		const agentDir = agentWith('npm/node_modules/plain/dist/index.html', PAGE);
		try {
			expect(run(agentDir).rc).toBe(0);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('不误报：不以 </html> 收尾且不引用 /assets/ 的片段（如 tslib 测试夹具）→ 0', () => {
		const agentDir = agentWith(
			'npm/node_modules/tslib/tslib.html',
			'<script src="tslib.js"></script>',
		);
		try {
			expect(run(agentDir).rc).toBe(0);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('索引条目残缺 → 退出码 1（不是脚本崩溃 3）', () => {
		const bad = `${PAGE}${MARKER}${JSON.stringify({ '/assets/a.js': null })}\nhello`;
		const agentDir = agentWith(PKG, bad);
		try {
			const r = run(agentDir);
			expect(r.rc).toBe(1);
			expect(String(r.report?.errors)).toMatch(/索引条目残缺/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('agent 目录不存在 → 退出码 2（与“发现截断”的 1 区分）', () => {
		const r = run(join(tmpdir(), 'pi-offline-verify-definitely-missing'));
		expect(r.rc).toBe(2);
		expect(r.stderr).toContain('agent 目录不存在');
	});

	it('--agent-dir 缺值 → 退出码 2 且报“缺少参数值”', () => {
		let rc = 0;
		let stderr = '';
		try {
			execFileSync(process.execPath, [VERIFY, '--agent-dir'], {
				cwd: REPO_ROOT,
				encoding: 'utf8',
				stdio: 'pipe',
			});
		} catch (err) {
			const e = err as { status?: number; stderr?: string };
			rc = e.status ?? -1;
			stderr = e.stderr ?? '';
		}
		expect(rc).toBe(2);
		expect(stderr).toContain('缺少参数值');
	});

	it('命名空间物化包（含 catalog.json 的目录）自动纳入扫描', () => {
		const agentDir = mkdtempSync(join(tmpdir(), 'pi-offline-verify-ns-'));
		const nsDir = join(agentDir, 'nano-pi-agent-creator');
		mkdirSync(join(nsDir, 'acme-ui'), { recursive: true });
		writeFileSync(join(nsDir, 'catalog.json'), '{"items":[]}');
		const full = buildPacked(PAGE, ASSETS);
		writeFileSync(join(nsDir, 'acme-ui', 'plannotator.html'), full);
		try {
			const okRun = run(agentDir);
			expect(okRun.rc).toBe(0);
			expect(okRun.report?.uiChecked).toBe(1);
			// 截断后必须被发现
			writeFileSync(
				join(nsDir, 'acme-ui', 'plannotator.html'),
				full.slice(0, full.length - 80),
			);
			const badRun = run(agentDir);
			expect(badRun.rc).toBe(1);
			expect(String(badRun.report?.errors)).toMatch(/被截断/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('npm staging 残留只作旁证（NOTE），不影响退出码', () => {
		const agentDir = agentWith(PKG, buildPacked(PAGE, ASSETS));
		mkdirSync(join(agentDir, 'npm/node_modules/.style-1a2B3c4D'), { recursive: true });
		try {
			const r = run(agentDir);
			expect(r.rc).toBe(0);
			expect(r.report?.stagingCount).toBe(1);
			expect(String(r.report?.notices)).toMatch(/staging 残留/);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
