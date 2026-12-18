/**
 * 打包侧门禁（scripts/offline/pack-gate.mjs）— Vitest 集成测试
 *
 * 门禁是"产物坏了不离厂"的最后屏障。这里直接跑真实脚本，钉住正例与四类负例：
 * 篡改 catalog / manifest 与 catalog 不符 / settings 泄露密钥或含本地路径声明 /
 * 物化包树里的截断资源。任一负例都必须非零退出并给出可读原因。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../..');
const GATE = join(REPO_ROOT, 'scripts/offline/pack-gate.mjs');

let work: string;
beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), 'pi-pack-gate-'));
});
afterEach(() => {
	rmSync(work, { recursive: true, force: true });
});

const NS = 'demo-ns';

function buildPayload({
	settings = { theme: 't' } as Record<string, unknown>,
	withTruncated = false,
} = {}) {
	const payload = join(work, 'payload');
	const nsRoot = join(payload, NS);
	mkdirSync(join(payload, 'config'), { recursive: true });
	mkdirSync(join(nsRoot, 'unit-a'), { recursive: true });
	writeFileSync(
		join(nsRoot, 'unit-a', 'package.json'),
		JSON.stringify({
			name: '@acme/unit-a',
			version: '1.0.0',
			pi: { extensions: ['./index.ts'] },
		}),
	);
	writeFileSync(join(nsRoot, 'unit-a', 'index.ts'), 'export default () => {};\n');
	if (withTruncated) {
		const marker = '<plaintext hidden><!--plannotator:packed-assets-->';
		const page =
			'<!doctype html><html><head><link rel="stylesheet" href="/assets/style-AA.css"></head><body></body></html>';
		const css = 'body{margin:0}'.repeat(100);
		const index = JSON.stringify({
			'/assets/style-AA.css': { type: 'text/css', start: 0, end: css.length },
		});
		const full = `${page}${marker}${index}\n${css}`;
		writeFileSync(join(nsRoot, 'unit-a', 'ui.html'), full.slice(0, full.length - 40));
	}
	const catalog = {
		schema: 3,
		namespace: NS,
		items: [
			{
				id: 'unit-a',
				kind: 'extension',
				loaded: true,
				version: '1.0.0',
				versionSource: 'package',
				entry: './index.ts',
				sourceName: '@acme/unit-a',
				skills: [],
				libraries: {},
				sha256: 'x'.repeat(64),
				bytes: 10,
			},
		],
	};
	const catalogText = `${JSON.stringify(catalog, null, 2)}\n`;
	writeFileSync(join(nsRoot, 'catalog.json'), catalogText);
	writeFileSync(join(payload, 'config', 'settings.json'), JSON.stringify(settings, null, 2));
	const manifest = {
		schemaVersion: 2,
		namespace: NS,
		catalogSha256: createHash('sha256').update(catalogText).digest('hex'),
		packages: catalog.items,
		themes: [],
	};
	const manifestPath = join(work, 'manifest.json');
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
	return { payload, manifestPath, catalogPath: join(nsRoot, 'catalog.json') };
}

function runGate(payload: string, manifestPath: string): { rc: number; stderr: string } {
	try {
		execFileSync(process.execPath, [GATE, '--payload', payload, '--manifest', manifestPath], {
			cwd: REPO_ROOT,
			encoding: 'utf8',
			stdio: 'pipe',
		});
		return { rc: 0, stderr: '' };
	} catch (err) {
		const e = err as { status?: number; stderr?: string };
		return { rc: e.status ?? -1, stderr: e.stderr ?? '' };
	}
}

describe('offline pack-gate', () => {
	it('正例：catalog↔manifest 一致、无密钥、无平铺源码 → 退出码 0', () => {
		const { payload, manifestPath } = buildPayload();
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(0);
	});

	it('负例：catalog 被篡改 → 哈希/一致性失败', () => {
		const { payload, manifestPath, catalogPath } = buildPayload();
		const text = readFileSync(catalogPath, 'utf8');
		writeFileSync(catalogPath, text.replace('1.0.0', '1.0.1'));
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(1);
		expect(r.stderr).toMatch(/catalog 哈希不一致|元数据不符/);
	});

	it('负例：settings 泄露内嵌密钥或含本地路径包声明 → 拒绝', () => {
		const leaked = buildPayload({
			settings: {
				'pi-image-gen': { customProviders: { cpa: { apiKey: 'sk-leak' } } },
				packages: ['./local/somewhere'],
			},
		});
		const r1 = runGate(leaked.payload, leaked.manifestPath);
		expect(r1.rc).toBe(1);
		expect(r1.stderr).toMatch(/密钥字段/);
		expect(r1.stderr).toMatch(/本地路径声明/);
	});

	it('负例：产物混入平铺受管源码 → 拒绝', () => {
		const { payload, manifestPath } = buildPayload();
		mkdirSync(join(payload, 'source', 'extensions'), { recursive: true });
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(1);
		expect(r.stderr).toMatch(/平铺受管源码/);
	});

	it('负例：manifest 与 catalog 单元不一致（缺单元）→ 拒绝并点名', () => {
		const { payload, manifestPath } = buildPayload();
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
			packages: unknown[];
		};
		manifest.packages = [];
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(1);
		expect(r.stderr).toMatch(
			/数量\(0\)与 catalog\(1\)不一致|catalog 条目不在 manifest\.packages/,
		);
	});

	it('负例：物化条目缺目录 → 拒绝并点名', () => {
		const { payload, manifestPath } = buildPayload();
		rmSync(join(payload, NS, 'unit-a'), { recursive: true, force: true });
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(1);
		expect(r.stderr).toMatch(/物化条目缺目录：unit-a/);
	});

	it('负例：物化包树里的截断资源 → 拒绝并点名', () => {
		const { payload, manifestPath } = buildPayload({ withTruncated: true });
		const r = runGate(payload, manifestPath);
		expect(r.rc).toBe(1);
		expect(r.stderr).toMatch(/被截断/);
	});
});
