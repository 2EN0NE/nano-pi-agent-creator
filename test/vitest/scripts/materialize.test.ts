import { describe, expect, it, vi } from 'vitest';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	dirSha256,
	extensionInstallId,
	materialize,
	mergeSettingsPackages,
} from '../../../scripts/lib/materialize.mjs';

const renameFault = vi.hoisted(() => ({ destination: '' }));
vi.mock('node:fs', async (original) => {
	const fs = await original<typeof import('node:fs')>();
	return {
		...fs,
		renameSync: (
			src: Parameters<typeof fs.renameSync>[0],
			dest: Parameters<typeof fs.renameSync>[1],
		) => {
			if (dest === renameFault.destination)
				throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
			fs.renameSync(src, dest);
		},
	};
});

/** 造一个最小仓库：一个扩展（import 一个纯库）+ 一个技能 + 一个软桥接 */
function makeRepo(): string {
	const root = mkdtempSync(join(tmpdir(), 'materialize-'));
	const write = (rel: string, content: string) => {
		const p = join(root, rel);
		mkdirSync(join(p, '..'), { recursive: true });
		writeFileSync(p, content);
	};
	write(
		'package.json',
		JSON.stringify({
			name: 'demo-repo',
			version: '1.2.3',
			piBundle: { namespace: 'demo-repo' },
		}),
	);
	write(
		'extensions/meta/pi-lib/package.json',
		JSON.stringify({
			name: '@zenone/pi-lib',
			version: '0.3.0',
			pi: { extensions: ['./index.ts'] },
			piCopySafe: true,
		}),
	);
	write('extensions/meta/pi-lib/index.ts', 'export const LIBN = 1;\n');
	write(
		'extensions/acc/feat/package.json',
		JSON.stringify({
			name: '@zenone/pi-feat',
			version: '2.0.0',
			pi: {
				extensions: ['./index.ts'],
				skills: ['./skills'],
				requiresOptional: ['@zenone/pi-other'],
			},
		}),
	);
	write(
		'extensions/acc/feat/index.ts',
		"import { LIBN } from '@zenone/pi-lib';\nexport default LIBN;\n",
	);
	write(
		'extensions/acc/feat/skills/feat-skill/SKILL.md',
		'---\nname: feat-skill\ndescription: x\n---\nbody\n',
	);
	write(
		'skills/analyze/some-skill/SKILL.md',
		'---\nname: some-skill\ndescription: y\nversion: 0.4.0\n---\nbody\n',
	);
	return root;
}

function targetIn(root: string): string {
	return join(root, 'target', 'demo-repo');
}

describe('materialize（物化器）', () => {
	it('共享库未声明 piCopySafe 时拒绝拷贝（ADR-0137 D13）', () => {
		const repo = makeRepo();
		const manifest = join(repo, 'extensions/meta/pi-lib/package.json');
		const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
		delete pkg.piCopySafe;
		writeFileSync(manifest, JSON.stringify(pkg));

		expect(() =>
			materialize({
				repoRoot: repo,
				targetRoot: targetIn(repo),
				namespace: 'demo-repo',
				allUnits: true,
			}),
		).toThrow(/piCopySafe/);
	});

	it('增量同步为保留包保留原来的来源', () => {
		const repo = makeRepo();
		try {
			const opts = { repoRoot: repo, targetRoot: targetIn(repo), namespace: 'demo-repo' };
			const first = materialize({
				...opts,
				selectedIds: ['extension:feat', 'skill:some-skill'],
			});
			writeFileSync(join(repo, 'package.json'), '{"version":"2.0.0"}');
			const { catalog } = materialize({ ...opts, selectedIds: ['extension:feat'] });
			expect(catalog.items.find(({ id }) => id === 'feat')?.source?.packageVersion).toBe(
				'2.0.0',
			);
			expect(catalog.items.find(({ id }) => id === 'skill-some-skill')?.source).toEqual(
				first.catalog.source,
			);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it('检测归一化后大小写不敏感的安装名冲突', () => {
		const repo = makeRepo();
		try {
			// 两个只在大小写上不同的目录必须放在**不同父目录**下：同父目录在大小写不敏感的
			// 文件系统（macOS APFS / NTFS）上根本建不出来。原用例靠含冒号的目录名绕过这一点，
			// 而冒号是 NTFS 保留字符（ADR-0151），故改为跨分类目录。
			const clash = join(repo, 'extensions/meta/FEAT');
			mkdirSync(clash, { recursive: true });
			writeFileSync(
				join(clash, 'package.json'),
				JSON.stringify({
					name: '@zenone/pi-feat-clash',
					version: '1.0.0',
					pi: { extensions: ['./index.ts'] },
				}),
			);
			writeFileSync(join(clash, 'index.ts'), 'export default 1;\n');
			const targetRoot = targetIn(repo);
			expect(() =>
				materialize({ repoRoot: repo, targetRoot, namespace: 'demo-repo', allUnits: true }),
			).toThrow('重复分发单元');
			expect(existsSync(targetRoot)).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it('历史 DEMO: 前缀仍归一化为 demo- 落盘名（旧目标迁移垫片）', () => {
		expect(extensionInstallId('DEMO:catch-the-fox')).toBe('demo-catch-the-fox');
		expect(extensionInstallId('demo-catch-the-fox')).toBe('demo-catch-the-fox');
	});
	it('产出目录 + catalog，扩展自带库副本且副本剥掉 pi 字段', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const { catalog } = materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat', 'skill:some-skill'],
			mode: 'export',
			targetKind: 'bundle',
		});

		expect(catalog.schema).toBe(3);
		expect(catalog.namespace).toBe('demo-repo');
		expect(catalog.source.packageVersion).toBe('1.2.3');
		expect(catalog.target.kind).toBe('bundle');

		const feat = catalog.items.find((i) => i.id === 'feat');
		expect(feat?.kind).toBe('extension');
		expect(feat?.version).toBe('2.0.0');
		expect(feat?.versionSource).toBe('package');
		expect(feat?.skills).toEqual(['skills/feat-skill']);
		expect(feat?.requiresOptional).toEqual(['@zenone/pi-other']);
		expect(feat?.libraries).toEqual({ '@zenone/pi-lib': '0.3.0' });

		const skill = catalog.items.find((i) => i.id === 'skill-some-skill');
		expect(skill?.entry).toBe('skills/some-skill/SKILL.md');
		expect(feat?.runtimeRequires).toEqual([]);
		expect(skill?.kind).toBe('skill');
		expect(skill?.versionSource).toBe('frontmatter');
		expect(skill?.version).toBe('0.4.0');

		// 副本存在且剥掉 pi 字段
		const libPkg = JSON.parse(
			readFileSync(
				join(targetRoot, 'feat', 'node_modules', '@zenone', 'pi-lib', 'package.json'),
				'utf8',
			),
		);
		expect(libPkg.name).toBe('@zenone/pi-lib');
		expect(libPkg.pi).toBeUndefined();

		expect(existsSync(join(targetRoot, 'catalog.json'))).toBe(true);
	});

	it('sha256 稳定，内容变化即变化', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const staleSource = join(repo, 'extensions/acc/feat/stale.ts');
		writeFileSync(staleSource, 'old');
		const a = materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat'],
		});
		const b = materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat'],
		});
		expect(a.catalog).toEqual(b.catalog);

		rmSync(staleSource);
		writeFileSync(join(repo, 'extensions/acc/feat/index.ts'), 'export default 42;\n');
		const c = materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat'],
		});
		expect(c.catalog.items[0].sha256).not.toBe(a.catalog.items[0].sha256);
		expect(existsSync(join(targetRoot, 'feat', 'stale.ts'))).toBe(false);
		expect(existsSync(join(targetRoot, 'feat', 'node_modules'))).toBe(false);
	});

	it('prune 只删本命名空间内、不在本次产物里的目录', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat', 'skill:some-skill'],
		});
		// 造一个无关目录 + 一个应被剪掉的旧单元
		mkdirSync(join(targetRoot, 'stale-unit'), { recursive: true });
		writeFileSync(join(targetRoot, 'stale-unit', 'index.ts'), 'export default 1;\n');
		const stray = join(repo, 'target', 'other-namespace');
		mkdirSync(stray, { recursive: true });

		const { removed } = materialize({
			repoRoot: repo,
			targetRoot,
			namespace: 'demo-repo',
			selectedIds: ['extension:feat'],
			pruneKinds: ['extension', 'skill'],
		});
		expect(removed).toEqual(['skill-some-skill']);
		expect(existsSync(join(targetRoot, 'stale-unit'))).toBe(true);
		expect(existsSync(join(targetRoot, 'skill-some-skill'))).toBe(false);
		expect(existsSync(stray)).toBe(true);
	});

	it('同层 packages 的额外入口引用阻止剪枝', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const settingsFile = join(targetRoot, '../settings.json');
		const options = { repoRoot: repo, targetRoot, namespace: 'demo-repo', settingsFile };
		materialize({ ...options, selectedIds: ['extension:feat'] });
		const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
		settings.packages.push({ source: './demo-repo/feat/index.ts' });
		writeFileSync(settingsFile, JSON.stringify(settings));
		const result = materialize({ ...options, pruneKinds: ['extension'] });
		expect(result.removed).toEqual([]);
		expect(result.pruneWarnings).toEqual([expect.stringContaining('feat/index.ts')]);
		expect(existsSync(join(targetRoot, 'feat/index.ts'))).toBe(true);
		expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual(settings);
	});

	it('硬依赖缺失即拒绝物化（pi.requires 闭包校验）', () => {
		const repo = makeRepo();
		const pkgPath = join(repo, 'extensions/acc/feat/package.json');
		const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
		pkg.pi.requires = ['@zenone/pi-absent'];
		writeFileSync(pkgPath, JSON.stringify(pkg));
		expect(() =>
			materialize({
				repoRoot: repo,
				targetRoot: targetIn(repo),
				namespace: 'demo-repo',
				selectedIds: ['extension:feat'],
			}),
		).toThrow(/硬依赖 @zenone\/pi-absent/);
	});

	it('settings 提交失败后恢复被替换、被剪枝的目录和旧 catalog', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const settingsFile = join(repo, 'target/settings.json');
		const options = { repoRoot: repo, targetRoot, namespace: 'demo-repo', settingsFile };
		materialize({ ...options, selectedIds: ['extension:feat', 'skill:some-skill'] });
		const before = readFileSync(join(targetRoot, 'catalog.json'), 'utf8');
		const settings = readFileSync(settingsFile, 'utf8');
		const checksum = dirSha256(join(targetRoot, 'feat'));
		const skill = dirSha256(join(targetRoot, 'skill-some-skill'));
		writeFileSync(join(repo, 'extensions/acc/feat/index.ts'), 'export default 42;');
		renameFault.destination = settingsFile;
		try {
			expect(() =>
				materialize({ ...options, selectedIds: ['extension:feat'], pruneKinds: ['skill'] }),
			).toThrow(/发布失败，已回滚.*injected rename failure/);
		} finally {
			renameFault.destination = '';
		}
		expect(dirSha256(join(targetRoot, 'skill-some-skill'))).toEqual(skill);
		expect(readFileSync(settingsFile, 'utf8')).toBe(settings);
		expect(readFileSync(join(targetRoot, 'catalog.json'), 'utf8')).toBe(before);
		expect(dirSha256(join(targetRoot, 'feat'))).toEqual(checksum);
		expect(existsSync(join(repo, 'target/.materialize.lock'))).toBe(false);
	});

	it('只同步点名项时不会重新启用保留包，缺孤立目录会阻塞', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const settingsFile = join(repo, 'target/settings.json');
		const options = { repoRoot: repo, targetRoot, namespace: 'demo-repo', settingsFile };
		materialize({ ...options, selectedIds: ['extension:feat', 'skill:some-skill'] });
		const settings = JSON.stringify({ packages: ['./demo-repo/feat'] });
		writeFileSync(settingsFile, settings);
		expect(() => materialize({ ...options, selectedIds: ['extension:feat'] })).toThrow(
			/保留包缺少 settings 声明：skill-some-skill/,
		);
		expect(readFileSync(settingsFile, 'utf8')).toBe(settings);
		materialize({ ...options, selectedIds: ['skill:some-skill'] });
		rmSync(join(targetRoot, 'skill-some-skill'), { recursive: true });
		expect(() => materialize({ ...options, selectedIds: ['extension:feat'] })).toThrow(
			/skill-some-skill/,
		);
	});

	it.each(['directory-only', 'declaration-only', 'drift', 'prune-drift'])(
		'不发布不一致的目标：%s',
		(fault) => {
			const repo = makeRepo();
			const targetRoot = targetIn(repo);
			const settingsFile = join(repo, 'target/settings.json');
			const options = { repoRoot: repo, targetRoot, namespace: 'demo-repo', settingsFile };
			materialize({ ...options, selectedIds: ['extension:feat', 'skill:some-skill'] });
			const skill = join(targetRoot, 'skill-some-skill');
			if (fault === 'directory-only')
				writeFileSync(settingsFile, JSON.stringify({ packages: ['./demo-repo/feat'] }));
			if (fault === 'declaration-only') rmSync(skill, { recursive: true });
			if (fault === 'drift' || fault === 'prune-drift')
				writeFileSync(join(skill, 'skills/some-skill/SKILL.md'), 'changed');
			const catalog = readFileSync(join(targetRoot, 'catalog.json'), 'utf8');
			const settings = readFileSync(settingsFile, 'utf8');
			expect(() =>
				materialize({
					...options,
					selectedIds: ['extension:feat'],
					pruneKinds: fault === 'drift' ? [] : ['skill'],
				}),
			).toThrow(/skill-some-skill/);
			expect(readFileSync(join(targetRoot, 'catalog.json'), 'utf8')).toBe(catalog);
			expect(readFileSync(settingsFile, 'utf8')).toBe(settings);
			expect(existsSync(skill)).toBe(fault !== 'declaration-only');
		},
	);

	it('明确拒绝链接 settings，不发布包或 catalog', () => {
		const repo = makeRepo();
		const targetRoot = targetIn(repo);
		const actual = join(repo, 'settings.json');
		const settingsFile = join(repo, 'target/settings.json');
		mkdirSync(join(repo, 'target'));
		writeFileSync(actual, '{}');
		symlinkSync(actual, settingsFile);
		expect(() =>
			materialize({
				repoRoot: repo,
				targetRoot,
				namespace: 'demo-repo',
				settingsFile,
				selectedIds: ['extension:feat'],
			}),
		).toThrow(/符号链接.*settings.json/);
		expect(readFileSync(actual, 'utf8')).toBe('{}');
		expect(existsSync(targetRoot)).toBe(false);
	});

	it('未知单元 id 快速失败', () => {
		const repo = makeRepo();
		expect(() =>
			materialize({
				repoRoot: repo,
				targetRoot: targetIn(repo),
				namespace: 'demo-repo',
				selectedIds: ['nope'],
			}),
		).toThrow(/未知分发单元/);
	});

	it('dirSha256 包含 node_modules', () => {
		const repo = makeRepo();
		const dir = join(repo, 'extensions/acc/feat');
		const before = dirSha256(dir).sha256;
		mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
		writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'noise');
		writeFileSync(join(dir, 'package-lock.json'), '{"noise":1}');
		expect(dirSha256(dir).sha256).not.toBe(before);
	});
});

describe('mergeSettingsPackages（settings 合并）', () => {
	const settings = {
		theme: 'system',
		packages: ['npm:pi-lens', { source: './demo-repo/old', extensions: [] }],
	};

	it('保留第三方 npm 条目，只增删本命名空间条目', () => {
		const { next, added, removed } = mergeSettingsPackages(settings, {
			namespace: 'demo-repo',
			addIds: ['feat'],
			removeIds: ['old'],
		});
		const sources = (next.packages as unknown[]).map((e) =>
			typeof e === 'string' ? e : (e as { source: string }).source,
		);
		expect(sources).toContain('npm:pi-lens');
		expect(sources).toContain('./demo-repo/feat');
		expect(sources).not.toContain('./demo-repo/old');
		expect(added).toContain('./demo-repo/feat');
		expect(removed).toContain('./demo-repo/old');
	});

	it('增删其他包时保留已有条目的加载过滤与顺序', () => {
		const retained = { source: './demo-repo/old', autoload: false, extensions: [] };
		const { next } = mergeSettingsPackages(
			{ packages: [retained, 'npm:pi-lens'] },
			{ namespace: 'demo-repo', addIds: ['feat'] },
		);
		expect(next.packages).toEqual([retained, 'npm:pi-lens', { source: './demo-repo/feat' }]);
	});

	it('无变化时不改写 packages（避免写盘抖动）', () => {
		const stable = { packages: ['npm:pi-lens'] };
		const { next, changed } = mergeSettingsPackages(stable, {
			namespace: 'demo-repo',
		});
		expect(changed).toBe(false);
		expect(next.packages).toBe(stable.packages);
	});
});
