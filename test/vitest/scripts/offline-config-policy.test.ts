/**
 * 离线配置策略（scripts/offline/config-policy.mjs）— Vitest 单元测试
 *
 * 钉住四类不能退的语义：
 *  1. 脱敏：内嵌凭据与机器本地键不进 bundle；门禁能识别残留密钥
 *  2. settings 合并：目标机偏好优先、第三方包声明保留、命名空间声明按 catalog 重建（无悬空/重复）
 *  3. 配置作用域：只收已发布单元的 config.json（排除会话级/备份/历史数据），别名映射正确
 *  4. 旧布局迁移：受管平铺资产被移出加载路径且可回滚，未知扩展默认保留
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	existsSync,
	symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as policy from '../../../scripts/offline/config-policy.mjs';

type Json = Record<string, unknown>;

const sanitize = policy.sanitizeSettings as unknown as (s: Json) => Json;
const findSecrets = policy.findSecretKeys as unknown as (v: unknown) => string[];
const merge = policy.mergeSettings as unknown as (o: Json) => {
	settings: Json;
	stats: {
		keptPackages: number;
		addedPackages: number;
		declaredPackages: number;
		source: string;
	};
};
const scope = policy.scopeExtensionsData as unknown as (o: Json) => {
	dirs: string[];
	files: string[];
	bytes: number;
	skipped: string[];
};
const mergeData = policy.mergeExtensionsData as unknown as (o: Json) => {
	added: number;
	skipped: number;
	replaced: boolean;
};
interface MigrateSummary {
	migratedExtensions: string[];
	removedExtensions: string[];
	unknownExtensions: string[];
	migratedSkills: string[];
	removedSkills: string[];
	removedPrompts: string[];
	removedThemes: string[];
	linksRemoved: string[];
	depsCleaned: string[];
	layoutBackup: string | null;
}
const migrate = policy.migrateLayout as unknown as (o: Json) => MigrateSummary;
const configDirForUnit = policy.configDirForUnit as unknown as (id: string) => string;

let work: string;
beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), 'pi-config-policy-'));
});
afterEach(() => {
	rmSync(work, { recursive: true, force: true });
});

describe('sanitizeSettings / findSecretKeys', () => {
	it('剥掉嵌套凭据字段与机器本地键，保留可携带偏好与非本地包声明', () => {
		const clean = sanitize({
			theme: 'mine',
			defaultProvider: 'local-proxy',
			defaultModel: 'some-model',
			packages: [
				'npm:pi-lens',
				'./nano-pi-agent-creator/todos',
				{ source: './local/pkg' },
				'git:github.com/a/b',
			],
			'pi-image-gen': {
				customProviders: {
					cpa: { baseUrl: 'http://127.0.0.1:8317/v1', apiKey: 'secret-key' },
				},
			},
		});
		expect(clean.theme).toBe('mine');
		expect(clean.defaultProvider).toBeUndefined();
		expect(clean.defaultModel).toBeUndefined();
		expect(clean.packages).toEqual(['npm:pi-lens', 'git:github.com/a/b']);
		expect(findSecrets(clean)).toEqual([]);
		expect(JSON.stringify(clean)).not.toContain('secret-key');
	});

	it('findSecretKeys 能识别残留密钥字段（门禁）', () => {
		expect(findSecrets({ a: { api_key: 'x' }, b: [{ token: 'y' }, { ok: 'z' }] })).toEqual([
			'a.api_key',
			'b[0].token',
		]);
		expect(findSecrets({ apiKey: '' })).toEqual([]);
	});
});

describe('mergeSettings', () => {
	const ids = ['todos', 'skill-commit'];
	it('目标机有设置时偏好优先，陈旧命名空间条目被清掉并精确重建声明', () => {
		const { settings } = merge({
			bundle: { theme: 'bundle-theme', quietStartup: true, packages: ['npm:from-bundle'] },
			target: {
				theme: 'my-theme',
				defaultProvider: 'my-local',
				packages: [
					'npm:my-third-party',
					{ source: './nano-pi-agent-creator/todos' },
					{ source: './nano-pi-agent-creator/ghost-pkg' },
				],
			},
			namespace: 'nano-pi-agent-creator',
			ids,
			targetDir: '/tmp/agent',
		});
		expect(settings.theme).toBe('my-theme');
		expect(settings.quietStartup).toBe(true);
		expect(settings.defaultProvider).toBe('my-local');
		expect(settings.packages).toEqual([
			'npm:my-third-party',
			'npm:from-bundle',
			{ source: './nano-pi-agent-creator/todos' },
			{ source: './nano-pi-agent-creator/skill-commit' },
		]);
	});

	it('bundle 的第三方声明按 source 并集补缺：已声明的不重复，目标机的陈旧声明原样保留', () => {
		const { settings, stats } = merge({
			bundle: {
				packages: [
					'npm:pi-lens',
					'npm:new-in-this-bundle',
					{ source: 'npm:pi-web-access' },
				],
			},
			target: {
				packages: [
					'npm:pi-lens',
					'npm:dropped-in-this-bundle',
					{ source: './ns/ghost-pkg' },
				],
			},
			namespace: 'ns',
			ids: ['a'],
			targetDir: '/tmp/agent',
		});
		expect(settings.packages).toEqual([
			'npm:pi-lens',
			'npm:dropped-in-this-bundle',
			'npm:new-in-this-bundle',
			{ source: 'npm:pi-web-access' },
			{ source: './ns/a' },
		]);
		expect(stats.addedPackages).toBe(2);
		expect(stats.keptPackages).toBe(2);
	});

	it('全新目标机以 bundle 为底，bundle 的非本地包声明被保留', () => {
		const { settings } = merge({
			bundle: { theme: 'bundle-theme', packages: ['npm:pi-lens'] },
			target: null,
			namespace: 'ns',
			ids: ['a'],
			targetDir: '/tmp/agent',
		});
		expect(settings.packages).toEqual(['npm:pi-lens', { source: './ns/a' }]);
	});

	it('overwrite 时以 bundle 为准（目标机偏好不保留）', () => {
		const { settings } = merge({
			bundle: { theme: 'bundle-theme', packages: ['npm:pi-lens'] },
			target: { theme: 'my-theme', defaultProvider: 'mine' },
			namespace: 'ns',
			ids: ['a'],
			overwrite: true,
			targetDir: '/tmp/agent',
		});
		expect(settings.theme).toBe('bundle-theme');
		expect(settings.defaultProvider).toBeUndefined();
		expect(settings.packages).toEqual(['npm:pi-lens', { source: './ns/a' }]);
	});

	it('目标机 packages 为空数组时仍以 bundle 的非本地包声明补缺', () => {
		const { settings } = merge({
			bundle: { packages: ['npm:pi-lens'], theme: 'bundle-theme' },
			target: { packages: [], theme: 'my-theme' },
			namespace: 'ns',
			ids: ['a'],
			targetDir: '/tmp/agent',
		});
		expect(settings.packages).toEqual(['npm:pi-lens', { source: './ns/a' }]);
		expect(settings.theme).toBe('my-theme');
	});

	it('绝对路径指向命名空间目录的声明同样被识别为受管条目', () => {
		const { settings } = merge({
			bundle: {},
			target: { packages: ['/tmp/agent/ns/old-unit', 'npm:x'] },
			namespace: 'ns',
			ids: ['a'],
			targetDir: '/tmp/agent',
		});
		expect(settings.packages).toEqual(['npm:x', { source: './ns/a' }]);
	});
});

describe('scopeExtensionsData / mergeExtensionsData', () => {
	it('只收已发布单元的 config.json，排除会话级/备份/历史与未发布目录', () => {
		const agent = join(work, 'agent');
		const data = join(agent, 'extensions-data');
		mkdirSync(join(data, 'permission-gate'), { recursive: true });
		writeFileSync(join(data, 'permission-gate', 'config.json'), '{"a":1}');
		writeFileSync(
			join(data, 'permission-gate', '01a1f746-b953-7260-a5c8-e6ea1b9b9f53.json'),
			'{}',
		);
		writeFileSync(join(data, 'permission-gate', 'config.json.bak-1'), '{}');
		mkdirSync(join(data, 'permission-gate', 'audit'), { recursive: true });
		writeFileSync(join(data, 'permission-gate', 'audit', 'x.json'), '{}');
		mkdirSync(join(data, 'pi-worktree'), { recursive: true });
		writeFileSync(join(data, 'pi-worktree', 'config.json'), '{"b":2}');
		mkdirSync(join(data, 'widget-wrangler'), { recursive: true });
		writeFileSync(join(data, 'widget-wrangler', 'config.json'), '{"c":3}');
		mkdirSync(join(data, 'retired-plugin'), { recursive: true });
		writeFileSync(join(data, 'retired-plugin', 'config.json'), '{"d":4}');

		const out = join(work, 'out');
		const stats = scope({
			agentDir: agent,
			outDir: out,
			unitIds: ['permission-gate', 'worktree', '_widget-wrangler'],
		});
		expect(stats.files.sort()).toEqual([
			'permission-gate/config.json',
			'pi-worktree/config.json',
			'widget-wrangler/config.json',
		]);
		expect(existsSync(join(out, 'permission-gate', 'config.json'))).toBe(true);
		expect(
			existsSync(join(out, 'permission-gate', '01a1f746-b953-7260-a5c8-e6ea1b9b9f53.json')),
		).toBe(false);
		expect(existsSync(join(out, 'permission-gate', 'audit'))).toBe(false);
		expect(existsSync(join(out, 'retired-plugin'))).toBe(false);
		expect(configDirForUnit('worktree')).toBe('pi-worktree');
		expect(configDirForUnit('_widget-wrangler')).toBe('widget-wrangler');
		expect(configDirForUnit('todos')).toBe('todos');
	});

	it('安装合并：默认只在目标缺失时写入种子；overwrite 整目录替换', () => {
		const bundle = join(work, 'bundle');
		const target = join(work, 'target');
		mkdirSync(join(bundle, 'todos'), { recursive: true });
		writeFileSync(join(bundle, 'todos', 'config.json'), '{"seed":true}');
		mkdirSync(join(target, 'todos'), { recursive: true });
		writeFileSync(join(target, 'todos', 'config.json'), '{"mine":true}');
		writeFileSync(join(target, 'e2e-marker.txt'), 'keep');

		const first = mergeData({ bundleDir: bundle, targetDir: target, overwrite: false });
		expect(first.replaced).toBe(false);
		expect(readFileSync(join(target, 'todos', 'config.json'), 'utf8')).toBe('{"mine":true}');
		expect(existsSync(join(target, 'e2e-marker.txt'))).toBe(true);

		rmSync(join(target, 'todos'), { recursive: true, force: true });
		mergeData({ bundleDir: bundle, targetDir: target, overwrite: false });
		expect(readFileSync(join(target, 'todos', 'config.json'), 'utf8')).toBe('{"seed":true}');

		mergeData({ bundleDir: bundle, targetDir: target, overwrite: true });
		expect(readFileSync(join(target, 'todos', 'config.json'), 'utf8')).toBe('{"seed":true}');
		expect(existsSync(join(target, 'e2e-marker.txt'))).toBe(false);
	});
});

describe('migrateLayout', () => {
	const manifest = {
		managedExtensions: ['todos', 'uv'],
		managedSkills: ['commit'],
		managedThemes: ['dayowl'],
		managedPrompts: [],
	};
	const prevBundle = {
		bundleVersion: 'old',
		managedExtensions: ['todos', 'retired-ext'],
		managedSkills: ['commit', 'ghost-skill'],
		managedThemes: ['dayowl', 'old-theme'],
		managedPrompts: ['old-prompt.md'],
	};

	function setup(): string {
		const agent = join(work, 'agent');
		mkdirSync(join(agent, 'extensions', 'todos'), { recursive: true });
		mkdirSync(join(agent, 'extensions', 'retired-ext'), { recursive: true });
		mkdirSync(join(agent, 'extensions', 'third-party'), { recursive: true });
		writeFileSync(join(agent, 'extensions', 'todos', 'index.ts'), 'export default 1');
		writeFileSync(join(agent, 'extensions', 'uv.ts'), 'export default 1');
		writeFileSync(join(agent, 'extensions', 'retired-ext', 'index.ts'), 'export default 1');
		writeFileSync(join(agent, 'extensions', 'third-party', 'index.ts'), 'export default 1');
		mkdirSync(join(agent, 'skills', 'commit'), { recursive: true });
		writeFileSync(join(agent, 'skills', 'commit', 'SKILL.md'), '# commit');
		mkdirSync(join(agent, 'skills', 'ghost-skill'), { recursive: true });
		writeFileSync(join(agent, 'skills', 'ghost-skill', 'SKILL.md'), '# ghost');
		mkdirSync(join(agent, 'prompts'), { recursive: true });
		writeFileSync(join(agent, 'prompts', 'old-prompt.md'), 'x');
		mkdirSync(join(agent, 'themes'), { recursive: true });
		writeFileSync(join(agent, 'themes', 'old-theme.json'), '{}');
		mkdirSync(join(agent, 'node_modules', '@zenone'), { recursive: true });
		symlinkSync('../../extensions/todos', join(agent, 'node_modules', '@zenone', 'pi-todos'));
		writeFileSync(
			join(agent, 'package.json'),
			JSON.stringify({
				private: true,
				dependencies: {
					'@zenone/pi-todos': './extensions/todos',
					'@zenone/pi-other': '^1.0.0',
				},
			}),
		);
		return agent;
	}

	it('受管平铺资产移出加载路径、可回滚；未知扩展默认保留；软链与文件依赖清理', () => {
		const agent = setup();
		const summary = migrate({
			agentDir: agent,
			manifest,
			prevBundle,
			ts: '20261218-000000',
			pruneUnknown: false,
		});
		expect(summary.migratedExtensions.sort()).toEqual(['todos', 'uv']);
		expect(summary.removedExtensions).toEqual(['retired-ext']);
		expect(summary.migratedSkills).toEqual(['commit']);
		expect(summary.removedSkills).toEqual(['ghost-skill']);
		expect(summary.removedPrompts).toEqual(['old-prompt.md']);
		expect(summary.removedThemes).toEqual(['old-theme']);
		expect(summary.linksRemoved).toEqual(['@zenone/pi-todos']);
		expect(summary.depsCleaned).toEqual(['@zenone/pi-todos']);
		expect(summary.unknownExtensions).toEqual(['third-party']);
		expect(readdirSync(join(agent, 'extensions-disabled')).sort()).toEqual([
			'retired-ext.removed-20261218-000000',
			'todos.migrated-20261218-000000',
			'uv.migrated-20261218-000000.ts',
		]);
		expect(readdirSync(join(agent, 'extensions'))).toEqual(['third-party']);
		expect(
			existsSync(
				join(agent, '.layout-backup-20261218-000000', 'skills', 'commit', 'SKILL.md'),
			),
		).toBe(true);
		expect(
			existsSync(
				join(agent, '.layout-backup-20261218-000000', 'skills', 'ghost-skill', 'SKILL.md'),
			),
		).toBe(true);
		expect(existsSync(join(agent, 'skills', 'commit'))).toBe(false);
		expect(existsSync(join(agent, 'themes', 'old-theme.json'))).toBe(false);
		expect(
			existsSync(join(agent, '.layout-backup-20261218-000000', 'themes', 'old-theme.json')),
		).toBe(true);
		expect(existsSync(join(agent, 'prompts', 'old-prompt.md'))).toBe(false);
		expect(existsSync(join(agent, 'node_modules', '@zenone', 'pi-todos'))).toBe(false);
		const pkg = JSON.parse(readFileSync(join(agent, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};
		expect(pkg.dependencies).toEqual({ '@zenone/pi-other': '^1.0.0' });
	});

	it('--prune-unknown-extensions 时才移走未知扩展', () => {
		const agent = setup();
		const summary = migrate({
			agentDir: agent,
			manifest,
			prevBundle: null,
			ts: '20261218-000001',
			pruneUnknown: true,
		});
		expect(summary.unknownExtensions).toEqual(['retired-ext', 'third-party']);
		expect(existsSync(join(agent, 'extensions', 'retired-ext'))).toBe(false);
		expect(existsSync(join(agent, 'extensions', 'third-party'))).toBe(false);
	});

	it('agent/package.json 损坏时大声失败（不静默跳过依赖清理）', () => {
		const agent = setup();
		writeFileSync(join(agent, 'package.json'), '{not json');
		expect(() =>
			migrate({
				agentDir: agent,
				manifest,
				prevBundle,
				ts: '20261218-000002',
				pruneUnknown: false,
			}),
		).toThrow(/package\.json 不是合法 JSON/);
	});

	it('悬空软链的点名与迁移不再静默跳过', () => {
		const agent = join(work, 'agent-dangling');
		mkdirSync(join(agent, 'extensions'), { recursive: true });
		// 受管扩展的悬空软链：existsSync 为 false，必须靠 statSync 的 ENOENT 分支迁走
		symlinkSync('/nonexistent/target', join(agent, 'extensions', 'todos'));
		// 未知扩展的悬空软链：要点名（可被剪枝），不能无声留下
		symlinkSync('/nonexistent/other', join(agent, 'extensions', 'weird-ext'));
		const summary = migrate({
			agentDir: agent,
			manifest,
			prevBundle: null,
			ts: '20261218-000003',
			pruneUnknown: false,
		});
		expect(summary.migratedExtensions).toEqual(['todos']);
		expect(summary.unknownExtensions).toEqual(['weird-ext']);
		expect(readdirSync(join(agent, 'extensions-disabled'))).toEqual([
			'todos.migrated-20261218-000003',
		]);
	});
});

describe('isolateUnits', () => {
	const isolate = policy.isolateUnits as unknown as (o: Json) => {
		disabled: { name: string; reason: string; at: string; dir: string }[];
		catalogRemoved: number;
		settingsRemoved: number;
	};

	function setupIsolate(): string {
		const agent = join(work, 'agent-iso');
		const ns = join(agent, 'ns');
		mkdirSync(join(ns, 'todos'), { recursive: true });
		mkdirSync(join(ns, 'kept-unit'), { recursive: true });
		writeFileSync(join(ns, 'todos', 'index.ts'), 'throw new Error("boom")');
		writeFileSync(join(ns, 'kept-unit', 'index.ts'), 'export default 1');
		const items = ['todos', 'kept-unit'].map((id) => ({
			id,
			kind: 'extension',
			loaded: true,
			version: '1.0.0',
			entry: './index.ts',
		}));
		writeFileSync(join(ns, 'catalog.json'), JSON.stringify({ items }, null, 2) + '\n');
		writeFileSync(
			join(agent, 'settings.json'),
			JSON.stringify({
				theme: 'mine',
				packages: ['npm:pi-lens', { source: './ns/todos' }, { source: './ns/kept-unit' }],
			}),
		);
		return agent;
	}

	it('移出单元目录，并同步摘掉 settings.packages 与 catalog.json 条目', () => {
		const agent = setupIsolate();
		const result = isolate({
			agentDir: agent,
			namespace: 'ns',
			ts: '20261218-000004',
			failures: [{ name: 'todos', error: 'boom' }],
		});
		expect(result.disabled.map((d) => d.name)).toEqual(['todos']);
		expect(result.catalogRemoved).toBe(1);
		expect(result.settingsRemoved).toBe(1);
		expect(existsSync(join(agent, 'ns', 'todos'))).toBe(false);
		expect(existsSync(join(agent, 'extensions-disabled', 'todos.20261218-000004'))).toBe(true);
		// 后续探针的判据：catalog 与 settings 声明一致、目录都在
		const catalog = JSON.parse(readFileSync(join(agent, 'ns', 'catalog.json'), 'utf8')) as {
			items: { id: string }[];
		};
		expect(catalog.items.map((i) => i.id)).toEqual(['kept-unit']);
		const settings = JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8')) as {
			theme: string;
			packages: unknown[];
		};
		expect(settings.packages).toEqual(['npm:pi-lens', { source: './ns/kept-unit' }]);
		expect(settings.theme).toBe('mine');
	});

	it('catalog.json 损坏时大声失败（不静默跳过同步）', () => {
		const agent = setupIsolate();
		writeFileSync(join(agent, 'ns', 'catalog.json'), '{not json');
		expect(() =>
			isolate({
				agentDir: agent,
				namespace: 'ns',
				ts: '20261218-000005',
				failures: [{ name: 'kept-unit', error: 'boom' }],
			}),
		).toThrow(/JSON/);
	});
});
