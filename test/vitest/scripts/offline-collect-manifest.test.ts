/**
 * offline collect 清单不变量 — Vitest 集成测试（无网络、无 pi 运行时）
 *
 * 物化包布局（新离线 ADR / ADR-0137 D11）下钉住的不变量：
 *   1. package 清单来自统一物化器产出的 catalog，manifest 与 catalog 一一对应
 *   2. 每个单元自带 @zenone/* 依赖副本（闭包完整）、副本无 `pi` 字段（D4）、包内无软链
 *   3. 主题通配列表收齐仓库全部主题；原生包扫描不含临时目录与 pi 运行时内部
 *   4. 清单不再产出平铺字段（extensions / skills / prompts / zenoneLinks）
 *
 * 直接跑真实脚本（而非抽出来的纯函数）：清单推导与物化器在真实仓库布局上执行，
 * 复刻一份纯函数等于测影子实现；这里用空 agent 目录把外部依赖降到零。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute, sep } from 'node:path';
import { createRequire } from 'node:module';

const REPO_ROOT = resolve(__dirname, '../../..');
const COLLECT = join(REPO_ROOT, 'scripts/offline/collect.mjs');
const require_ = createRequire(import.meta.url);
const yaml = require_('js-yaml');

interface ManifestPackage {
	id: string;
	kind: 'extension' | 'skill';
	loaded: boolean;
	version: string;
	entry: string | null;
	sourceName?: string | null;
	sha256: string;
	skills?: string[];
	libraries?: Record<string, string>;
}

interface CatalogItem {
	id: string;
	kind: 'extension' | 'skill';
	loaded: boolean;
	version: string;
	entry: string | null;
	sha256: string;
}

interface Manifest {
	schemaVersion: number;
	namespace: string;
	arch: string;
	localDev: boolean;
	catalogSha256: string;
	packages: ManifestPackage[];
	themes: { name: string; source: string }[];
	managedExtensions: string[];
	managedSkills: string[];
	nativePackages: { name: string; root: string }[];
	extensions?: unknown;
	skills?: unknown;
	zenoneLinks?: unknown;
}

interface CollectResult {
	work: string;
	manifest: Manifest;
	catalog: { items: CatalogItem[] };
	payloadRoot: string;
}

function collectManifest(): CollectResult {
	const work = mkdtempSync(join(tmpdir(), 'pi-offline-collect-'));
	const agentDir = join(work, 'agent');
	const payloadRoot = join(work, 'payload');
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(payloadRoot, { recursive: true });
	const out = join(work, 'manifest.json');
	execFileSync(
		process.execPath,
		[
			COLLECT,
			'--arch',
			'local',
			'--agent-dir',
			agentDir,
			'--payload',
			payloadRoot,
			'--out',
			out,
		],
		{ cwd: REPO_ROOT, stdio: 'pipe' },
	);
	const manifest = JSON.parse(readFileSync(out, 'utf8')) as Manifest;
	const catalog = JSON.parse(
		readFileSync(join(payloadRoot, manifest.namespace, 'catalog.json'), 'utf8'),
	) as { items: CatalogItem[] };
	return { work, manifest, catalog, payloadRoot };
}

function* walkSources(target: string): Generator<string> {
	const st = statSync(target);
	if (st.isFile()) {
		if (/\.(ts|mts|js|mjs|cjs)$/.test(target)) yield target;
		return;
	}
	for (const entry of readdirSync(target)) {
		if (entry === 'node_modules' || entry.startsWith('.')) continue;
		yield* walkSources(join(target, entry));
	}
}

const result = collectManifest();
const { manifest, catalog, work, payloadRoot } = result;
const nsRoot = join(payloadRoot, manifest.namespace);

afterAll(() => {
	rmSync(work, { recursive: true, force: true });
});

describe('offline collect（物化包清单）', () => {
	it('--arch local 标记为 localDev，schemaVersion 2 且声明 namespace', () => {
		expect(manifest.arch).toBe('local');
		expect(manifest.localDev).toBe(true);
		expect(manifest.schemaVersion).toBe(2);
		expect(manifest.namespace).toBe('nano-pi-agent-creator');
	});

	it('manifest.packages 与 catalog 一一对应，目录与入口都落盘', () => {
		expect(catalog.items.length).toBe(manifest.packages.length);
		expect(manifest.catalogSha256).toMatch(/^[0-9a-f]{64}$/);
		for (const item of catalog.items) {
			const listed = manifest.packages.find((p) => p.id === item.id);
			expect(listed, `${item.id} 必须在 manifest.packages`).toBeDefined();
			expect(listed?.kind).toBe(item.kind);
			expect(listed?.version).toBe(item.version);
			expect(listed?.sha256).toBe(item.sha256);
			const dir = join(nsRoot, item.id);
			expect(existsSync(dir), `${item.id} 目录必须存在`).toBe(true);
			if (item.loaded && item.entry)
				expect(existsSync(resolve(dir, item.entry)), `${item.id} 入口必须存在`).toBe(true);
		}
	});

	it('user-install 单元全在包里，project-only 单元不进包', () => {
		const profiles = yaml.load(
			readFileSync(join(REPO_ROOT, 'scripts/sync-profiles.yaml'), 'utf8'),
		).profiles;
		const want = profiles['user-install'];
		const ids = new Set(manifest.packages.map((p) => p.id));
		for (const ext of want.extensions)
			expect(ids.has(ext.replace(/^DEMO:/, 'demo-')), `扩展 ${ext} 必须进包`).toBe(true);
		for (const skill of want.skills) expect(ids.has(`skill-${skill}`)).toBe(true);
		expect(ids.has('smart-context')).toBe(false);
		expect(ids.has('skill-e2e-test')).toBe(false);
	});

	it('每个单元的 @zenone/* 依赖在自身 node_modules 内可解析（闭包完整）', () => {
		const missing: string[] = [];
		for (const pkg of manifest.packages.filter((p) => p.kind === 'extension')) {
			const dir = join(nsRoot, pkg.id);
			const specifier = /['"](@zenone\/[a-z0-9][a-z0-9._-]*)['"]/g;
			for (const file of walkSources(dir)) {
				const text = readFileSync(file, 'utf8')
					.replace(/\/\*[\s\S]*?\*\//g, '')
					.replace(/^\s*\/\/.*$/gm, '');
				for (const m of text.matchAll(specifier)) {
					if (pkg.sourceName === m[1]) continue;
					const libDir = join(dir, 'node_modules', ...m[1].split('/'));
					if (!existsSync(join(libDir, 'package.json')))
						missing.push(`${pkg.id} → ${m[1]}（${file.replace(REPO_ROOT + '/', '')}）`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	it('依赖副本去掉 pi 字段（D4 单例纪律），其包版本与 catalog 记录一致', () => {
		const bad: string[] = [];
		for (const p of manifest.packages.filter((x) => x.kind === 'extension')) {
			for (const [name, version] of Object.entries(p.libraries ?? {})) {
				const manifestPath = join(
					nsRoot,
					p.id,
					'node_modules',
					...name.split('/'),
					'package.json',
				);
				const lib = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
					string,
					unknown
				>;
				if (Object.hasOwn(lib, 'pi')) bad.push(`${p.id}:${name} 含 pi 字段`);
				if (lib.version !== version) bad.push(`${p.id}:${name} 版本漂移`);
			}
		}
		expect(bad).toEqual([]);
	});

	it('纯库包 @zenone/pi-state 作为依赖副本随宿主进入包内', () => {
		const dir = join(nsRoot, 'pi-config', 'node_modules', '@zenone', 'pi-state');
		expect(existsSync(join(dir, 'package.json'))).toBe(true);
	});

	it('扩展内嵌技能随宿主包、顶层技能为 skill-* 单元', () => {
		expect(manifest.managedSkills).toContain('preset');
		expect(manifest.managedSkills).toContain('commit');
		expect(manifest.managedSkills).not.toContain('org-chief');
		expect(existsSync(join(nsRoot, 'pi-logger', 'skills', 'pi-logger', 'SKILL.md'))).toBe(true);
		expect(existsSync(join(nsRoot, 'skill-commit', 'skills', 'commit', 'SKILL.md'))).toBe(true);
	});

	it('主题通配列表与字符串通配等价：收齐仓库全部主题', () => {
		const repoThemes = readdirSync(join(REPO_ROOT, 'themes'))
			.filter((f) => f.endsWith('.json'))
			.map((f) => f.replace(/\.json$/, ''))
			.sort();
		expect(repoThemes.length).toBeGreaterThan(0);
		expect(manifest.themes.map((t) => t.name).sort()).toEqual(repoThemes);
	});

	it('原生包扫描不越界：落点相对 agent 目录，不含临时目录与 pi 运行时内部 node_modules', () => {
		for (const n of manifest.nativePackages) {
			expect(n.root.startsWith('tmp/')).toBe(false);
			expect(n.root).not.toContain('@earendil-works/pi-coding-agent/node_modules');
			// 安装器会把 root 拼进 $AGENT_DIR —— 不能是绝对路径，也不能带 `..` 逃出 agent 目录
			expect(isAbsolute(n.root)).toBe(false);
			expect(n.root.split(sep)).not.toContain('..');
		}
	});

	it('清单不再产出平铺字段，物化包内无软链', () => {
		expect(manifest.extensions).toBeUndefined();
		expect(manifest.skills).toBeUndefined();
		expect(manifest.zenoneLinks).toBeUndefined();
		const links: string[] = [];
		const stack = [nsRoot];
		while (stack.length) {
			const dir = stack.pop() as string;
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const p = join(dir, e.name);
				if (e.isSymbolicLink()) links.push(p);
				else if (e.isDirectory()) stack.push(p);
			}
		}
		expect(links).toEqual([]);
	});
});
