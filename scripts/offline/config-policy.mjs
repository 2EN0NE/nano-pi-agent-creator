#!/usr/bin/env node
/**
 * 离线包的配置策略（打包侧与安装侧共用；只用 node 内置模块，随包分发也能跑）。
 *
 * 职责：
 *  1. sanitizeSettings：剥掉内嵌凭据与机器本地键，得到可携带的 bundle 设置
 *  2. mergeSettings：bundle 设置与目标机既有设置合并——目标机偏好优先，受管包声明按 catalog 重建
 *  3. scopeExtensionsData：按已发布单元映射收集插件配置（只收 config.json；排会话级/历史数据）
 *  4. mergeExtensionsData：安装时把 bundle 配置作种子（目标机既有配置默认保留）
 *  5. migrateLayout：接管旧平铺布局（受管扩展/技能/prompt/主题、@zenone 软链、文件依赖）
 *
 * CLI 子命令见文件末尾 usage。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 单元安装 id → extensions-data 目录名（两者的命名不一致时的显式映射） */
export const CONFIG_DIR_ALIASES = {
	worktree: 'pi-worktree',
	'_widget-wrangler': 'widget-wrangler',
};

export function configDirForUnit(unitId) {
	return Object.hasOwn(CONFIG_DIR_ALIASES, unitId) ? CONFIG_DIR_ALIASES[unitId] : unitId;
}

const SECRET_KEY =
	/^(?:api[_-]?key|apikey|access[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|credential|credentials|private[_-]?key)$/i;
const MACHINE_LOCAL_KEYS = ['defaultProvider', 'defaultModel'];

/** 深扫含非空字符串密钥值的键路径（用于门禁与测试） */
export function findSecretKeys(value, at = '', out = []) {
	if (Array.isArray(value)) {
		value.forEach((v, i) => findSecretKeys(v, `${at}[${i}]`, out));
	} else if (value && typeof value === 'object') {
		for (const [key, v] of Object.entries(value)) {
			const p = at ? `${at}.${key}` : key;
			if (SECRET_KEY.test(key) && typeof v === 'string' && v.trim()) out.push(p);
			findSecretKeys(v, p, out);
		}
	}
	return out;
}

function stripSecrets(node) {
	if (Array.isArray(node)) return node.map(stripSecrets);
	if (!node || typeof node !== 'object') return node;
	const out = {};
	for (const [key, value] of Object.entries(node)) {
		if (SECRET_KEY.test(key)) continue;
		out[key] = stripSecrets(value);
	}
	return out;
}

/** 非本地源的包声明（`npm:` / `git:` / …）——bundle 可携带的声明，目标机不会悬空 */
export const NON_LOCAL_SOURCE = /^(npm|git|github|https?|ssh|builtin):/;

function sourceOf(entry) {
	return typeof entry === 'string' ? entry : entry?.source;
}

/**
 * 可携带的 bundle 设置：去掉内嵌凭据、机器本地默认模型键、本地路径包声明。
 * 迁移（`packages`）只保留非本地源（npm/git/...），本地路径在目标机必然悬空。
 */
export function sanitizeSettings(settings) {
	const clean = stripSecrets(settings ?? {});
	if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return {};
	for (const key of MACHINE_LOCAL_KEYS) delete clean[key];
	if (Array.isArray(clean.packages)) {
		clean.packages = clean.packages.filter((entry) => {
			const source = sourceOf(entry);
			return typeof source === 'string' && NON_LOCAL_SOURCE.test(source.trim());
		});
		if (clean.packages.length === 0) delete clean.packages;
	}
	return clean;
}

function isNamespaceEntry(entry, namespace, targetDir) {
	const source = sourceOf(entry);
	if (typeof source !== 'string') return false;
	const value = source.trim();
	if (NON_LOCAL_SOURCE.test(value)) return false;
	const base = path.resolve(targetDir ?? '.');
	const nsRoot = path.resolve(base, namespace);
	const resolved = path.resolve(base, value);
	return resolved === nsRoot || resolved.startsWith(nsRoot + path.sep);
}

/**
 * 合并 settings：
 *  - 默认（目标机有设置）：`{...bundle, ...target}` —— 目标机偏好优先，bundle 只补缺
 *  - `overwrite` 或目标机无设置：以 bundle 作底
 *  - `packages`：去掉所有指向本命名空间（含陈旧/悬空）的条目，再按 catalog 的 loaded 单元精确重建；
 *    非本命名空间条目（npm 包、用户自己的本地包）原样保留，并把 bundle 有而目标机尚未声明的
 *    非本地声明按 `source` 补入（bundle 的 `deps/npm` 随包安装，不声明就永远不会被加载）
 */
export function mergeSettings({
	bundle = {},
	target = null,
	namespace,
	ids = [],
	targetDir,
	overwrite = false,
}) {
	const bundleBase = bundle && typeof bundle === 'object' && !Array.isArray(bundle) ? bundle : {};
	const targetBase =
		target && typeof target === 'object' && !Array.isArray(target) ? target : null;
	const useTarget = targetBase !== null && !overwrite;
	const next = useTarget ? { ...bundleBase, ...targetBase } : { ...bundleBase };
	const targetPackages = Array.isArray(targetBase?.packages) ? targetBase.packages : [];
	const bundlePackages = Array.isArray(bundleBase?.packages) ? bundleBase.packages : [];
	const sourceKey = (entry) => {
		const source = sourceOf(entry);
		return typeof source === 'string' ? source.trim() : null;
	};
	// 目标 packages 为空数组时仍以 bundle 的非本地声明补缺（pi 清空包声明会写出 packages: []）
	const basePackages = useTarget && targetPackages.length > 0 ? targetPackages : bundlePackages;
	const kept = (Array.isArray(basePackages) ? basePackages : []).filter(
		(entry) => !isNamespaceEntry(entry, namespace, targetDir),
	);
	// bundle 补缺：目标机已声明的条目一条都不动（保留目标机选择），只补 bundle 有而目标机没有的
	// 非本地声明。缺了这步，`deps/npm` 里已装好的第三方插件永远不会被加载（静默功能缺失）。
	const seen = new Set(kept.map(sourceKey).filter(Boolean));
	const added = [];
	if (useTarget) {
		for (const entry of bundlePackages) {
			const key = sourceKey(entry);
			if (!key || !NON_LOCAL_SOURCE.test(key) || seen.has(key)) continue;
			seen.add(key);
			added.push(entry);
		}
	}
	const ours = ids.map((id) => ({ source: `./${namespace}/${id}` }));
	const packages = [...kept, ...added, ...ours];
	if (packages.length > 0 || Array.isArray(next.packages)) next.packages = packages;
	return {
		settings: next,
		stats: {
			keptPackages: kept.length,
			addedPackages: added.length,
			declaredPackages: ours.length,
			source: useTarget ? 'target' : 'bundle',
		},
	};
}

function copyMissing(src, dest) {
	const st = fs.statSync(src);
	if (st.isDirectory()) {
		fs.mkdirSync(dest, { recursive: true });
		let added = 0;
		let skipped = 0;
		for (const entry of fs.readdirSync(src)) {
			const result = copyMissing(path.join(src, entry), path.join(dest, entry));
			added += result.added;
			skipped += result.skipped;
		}
		return { added, skipped };
	}
	if (fs.existsSync(dest)) return { added: 0, skipped: 1 };
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(src, dest);
	fs.chmodSync(dest, st.mode);
	return { added: 1, skipped: 0 };
}

/** 安装时合并插件配置：默认只在目标缺失时种子写入；overwrite 时整目录替换 */
export function mergeExtensionsData({ bundleDir, targetDir, overwrite = false }) {
	if (!fs.existsSync(bundleDir)) return { added: 0, skipped: 0, replaced: false };
	if (overwrite) {
		fs.rmSync(targetDir, { recursive: true, force: true });
		fs.mkdirSync(path.dirname(targetDir), { recursive: true });
		fs.cpSync(bundleDir, targetDir, { recursive: true });
		return { added: 1, skipped: 0, replaced: true };
	}
	fs.mkdirSync(targetDir, { recursive: true });
	const { added, skipped } = copyMissing(bundleDir, targetDir);
	return { added, skipped, replaced: false };
}

/** 会话级配置文件名（`<sessionId>.json`）——不进包，也不该被当作便携配置 */
export const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

/**
 * 打包侧收集插件配置：只收已发布单元对应的目录，且只收顶层的 `config.json`。
 * 会话级覆盖（`<sessionId>.json`）、备份（`*.bak*`）、日志/流数据（`*.log` / `*.jsonl`）
 * 与历史子目录一概不进包。
 */
export function scopeExtensionsData({ agentDir, outDir, unitIds }) {
	const sourceRoot = path.join(agentDir, 'extensions-data');
	const dirs = [...new Set(unitIds.map(configDirForUnit))].sort();
	const included = [];
	const skipped = [];
	let bytes = 0;
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(outDir, { recursive: true });
	for (const dir of dirs) {
		const from = path.join(sourceRoot, dir);
		if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) continue;
		for (const name of fs.readdirSync(from).sort()) {
			const full = path.join(from, name);
			// stat 失败（EACCES/ELOOP 等）不能静默跳过：那会让配置从包里无声消失，
			// 门禁只能看到"包里没有"而发现不了丢件。
			const st = fs.statSync(full);
			if (!st.isFile()) continue;
			if (name !== 'config.json' || SESSION_FILE.test(name)) {
				skipped.push(`${dir}/${name}`);
				continue;
			}
			const to = path.join(outDir, dir, name);
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.copyFileSync(full, to);
			bytes += st.size;
			included.push(`${dir}/${name}`);
		}
	}
	for (const dir of dirs) {
		const from = path.join(sourceRoot, dir);
		if (!fs.existsSync(from)) continue;
		for (const name of fs.readdirSync(from)) {
			if (name === 'config.json') continue;
			if (!skipped.includes(`${dir}/${name}`)) skipped.push(`${dir}/${name}`);
		}
	}
	return {
		dirs: [...new Set(included.map((p) => p.split('/')[0]))],
		files: included,
		bytes,
		skipped,
	};
}

function moveTo(src, dest) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.rmSync(dest, { recursive: true, force: true });
	fs.renameSync(src, dest);
}

/**
 * 接管旧布局（平铺扩展/技能/prompt/主题、@zenone 软链、agent 文件依赖），并剪枝受管残留。
 * 返回结构化摘要（安装器据此打印与写诊断）。
 */
export function migrateLayout({ agentDir, manifest, prevBundle, ts, pruneUnknown = false }) {
	const wantExt = new Set(manifest.managedExtensions ?? []);
	const wantSkills = new Set(manifest.managedSkills ?? []);
	const wantThemes = new Set(manifest.managedThemes ?? []);
	const wantPrompts = new Set(manifest.managedPrompts ?? []);
	const prevExt = new Set(prevBundle?.managedExtensions ?? []);
	const prevSkills = new Set(prevBundle?.managedSkills ?? []);
	const prevThemes = new Set(prevBundle?.managedThemes ?? []);
	const prevPrompts = new Set(prevBundle?.managedPrompts ?? []);
	const extDir = path.join(agentDir, 'extensions');
	const skillsDir = path.join(agentDir, 'skills');
	const promptsDir = path.join(agentDir, 'prompts');
	const themesDir = path.join(agentDir, 'themes');
	const disabledDir = path.join(agentDir, 'extensions-disabled');
	const layoutBackup = path.join(agentDir, `.layout-backup-${ts}`);
	const summary = {
		migratedExtensions: [],
		removedExtensions: [],
		unknownExtensions: [],
		migratedSkills: [],
		removedSkills: [],
		removedPrompts: [],
		removedThemes: [],
		linksRemoved: [],
		depsCleaned: [],
		layoutBackup: null,
	};

	const ensureLayoutBackup = () => {
		if (summary.layoutBackup) return summary.layoutBackup;
		fs.mkdirSync(layoutBackup, { recursive: true });
		summary.layoutBackup = layoutBackup;
		return layoutBackup;
	};

	// 先校验 agent/package.json（在移动任何资产之前）：损坏必须大声失败——探针与完整性
	// 自检都不读它，静默跳过会让旧 @zenone 文件依赖永久残留且无人点名。
	const pkgFile = path.join(agentDir, 'package.json');
	let agentPkg = null;
	if (fs.existsSync(pkgFile)) {
		try {
			agentPkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
		} catch (err) {
			throw new Error(`${pkgFile} 不是合法 JSON：${err.message}`, { cause: err });
		}
	}

	// 1) 扩展：上一版受管但本版下架 → extensions-disabled/<name>.removed-<ts>
	for (const name of [...prevExt].sort()) {
		if (wantExt.has(name)) continue;
		let moved = false;
		const dir = path.join(extDir, name);
		if (fs.existsSync(dir)) {
			moveTo(dir, path.join(disabledDir, `${name}.removed-${ts}`));
			moved = true;
		}
		for (const suffix of ['.ts', '.js', '.mjs']) {
			const file = path.join(extDir, `${name}${suffix}`);
			if (fs.existsSync(file)) {
				moveTo(file, path.join(disabledDir, `${name}.removed-${ts}${suffix}`));
				moved = true;
			}
		}
		if (moved) summary.removedExtensions.push(name);
	}

	// 2) 扩展：旧平铺目录里同名受管扩展（旧安装/手工/0.7x）必须让位，否则与新包双加载
	for (const name of [...wantExt].sort()) {
		let moved = false;
		const dir = path.join(extDir, name);
		if (fs.existsSync(dir)) {
			moveTo(dir, path.join(disabledDir, `${name}.migrated-${ts}`));
			moved = true;
		}
		for (const suffix of ['.ts', '.js', '.mjs']) {
			const file = path.join(extDir, `${name}${suffix}`);
			if (fs.existsSync(file)) {
				moveTo(file, path.join(disabledDir, `${name}.migrated-${ts}${suffix}`));
				moved = true;
			}
		}
		if (moved) summary.migratedExtensions.push(name);
	}

	// 3) 扩展：不属本包、也不在上一版受管清单里的条目 → 报告；--prune-unknown-extensions 才移走
	if (fs.existsSync(extDir)) {
		for (const name of fs.readdirSync(extDir).sort()) {
			const full = path.join(extDir, name);
			let st;
			try {
				st = fs.statSync(full);
			} catch (err) {
				// 悬空软链（ENOENT/ELOOP）：stat 不到 ≠ 目录里没有它——`fs.existsSync` 对悬空软链
				// 返回 false，前面的迁移步骤会漏掉它。受管项照样让位，未知项点名（可被剪枝）；
				// 其它 IO 错误（EACCES 等）不能静默跳过，否则条目会无声留在加载路径里。
				if (err.code !== 'ENOENT' && err.code !== 'ELOOP')
					throw new Error(`无法读取 ${full}：${err.message}`, { cause: err });
				const base = name.replace(/\.(ts|js|mjs)$/, '');
				if (wantExt.has(base)) {
					moveTo(full, path.join(disabledDir, `${base}.migrated-${ts}`));
					if (!summary.migratedExtensions.includes(base))
						summary.migratedExtensions.push(base);
				} else if (!prevExt.has(base)) {
					if (!summary.unknownExtensions.includes(base))
						summary.unknownExtensions.push(base);
					if (pruneUnknown) moveTo(full, path.join(disabledDir, `${base}.unknown-${ts}`));
				}
				continue;
			}
			const base = st.isDirectory() ? name : name.replace(/\.(ts|js|mjs)$/, '');
			if (st.isFile() && !/\.(ts|js|mjs)$/.test(name)) continue;
			if (wantExt.has(base) || prevExt.has(base)) continue;
			if (!summary.unknownExtensions.includes(base)) summary.unknownExtensions.push(base);
			if (pruneUnknown) {
				const suffix = st.isDirectory() ? '' : name.slice(base.length);
				moveTo(full, path.join(disabledDir, `${base}.unknown-${ts}${suffix}`));
			}
		}
	}

	// 4) 技能：受管平铺副本移到布局备份（包布局下 pi 从包内加载，留着会双加载）
	if (fs.existsSync(skillsDir)) {
		for (const name of fs.readdirSync(skillsDir).sort()) {
			const full = path.join(skillsDir, name);
			let st;
			try {
				st = fs.statSync(full);
			} catch (err) {
				// 同扩展扫描：悬空软链的受管技能照样移出加载路径；其它 IO 错误大声失败
				if (err.code !== 'ENOENT' && err.code !== 'ELOOP')
					throw new Error(`无法读取 ${full}：${err.message}`, { cause: err });
				if (wantSkills.has(name)) {
					moveTo(full, path.join(ensureLayoutBackup(), 'skills', name));
					summary.migratedSkills.push(name);
				}
				continue;
			}
			if (!st.isDirectory()) continue;
			if (wantSkills.has(name)) {
				moveTo(full, path.join(ensureLayoutBackup(), 'skills', name));
				summary.migratedSkills.push(name);
			} else if (prevSkills.has(name)) {
				moveTo(full, path.join(ensureLayoutBackup(), 'skills', name));
				summary.removedSkills.push(name);
			}
		}
	}

	// 5) prompt 模板：上一版受管且本版不再平铺提供 → 移出（现在随包内嵌）
	if (fs.existsSync(promptsDir)) {
		for (const name of fs.readdirSync(promptsDir).sort()) {
			if (wantPrompts.has(name)) continue;
			if (!prevPrompts.has(name)) continue;
			const full = path.join(promptsDir, name);
			if (!fs.existsSync(full)) continue;
			moveTo(full, path.join(ensureLayoutBackup(), 'prompts', name));
			summary.removedPrompts.push(name);
		}
	}

	// 6) 主题：上一版受管且本版下架 → 移入布局备份（不删除，可回滚；不依赖本次是否做了配置备份）
	if (fs.existsSync(themesDir)) {
		for (const name of [...prevThemes].sort()) {
			if (wantThemes.has(name)) continue;
			const full = path.join(themesDir, `${name}.json`);
			if (!fs.existsSync(full)) continue;
			moveTo(full, path.join(ensureLayoutBackup(), 'themes', `${name}.json`));
			summary.removedThemes.push(name);
		}
	}

	// 7) 旧平铺共享库软链与 agent package.json 的文件依赖（@zenone/* → ./extensions/*）
	const scopeDir = path.join(agentDir, 'node_modules', '@zenone');
	if (fs.existsSync(scopeDir) && fs.statSync(scopeDir).isDirectory()) {
		const extensionsRoot = path.resolve(extDir);
		for (const name of fs.readdirSync(scopeDir)) {
			const link = path.join(scopeDir, name);
			let st;
			try {
				st = fs.lstatSync(link);
			} catch {
				continue;
			}
			if (!st.isSymbolicLink()) continue;
			let real;
			try {
				real = fs.realpathSync(link);
			} catch {
				real = null;
			}
			const dangling = real === null;
			const pointsToFlat =
				real !== null &&
				(real === extensionsRoot || real.startsWith(extensionsRoot + path.sep));
			if (dangling || pointsToFlat) {
				fs.rmSync(link, { force: true });
				summary.linksRemoved.push(`@zenone/${name}`);
			}
		}
		try {
			if (fs.readdirSync(scopeDir).length === 0) fs.rmdirSync(scopeDir);
		} catch {
			/* 非空或有其他内容：保留 */
		}
	}
	if (agentPkg) {
		const deps = agentPkg.dependencies;
		if (deps && typeof deps === 'object') {
			let changed = false;
			for (const [name, spec] of Object.entries(deps)) {
				if (
					name.startsWith('@zenone/') &&
					typeof spec === 'string' &&
					spec.startsWith('./extensions/')
				) {
					delete deps[name];
					summary.depsCleaned.push(name);
					changed = true;
				}
			}
			if (changed) fs.writeFileSync(pkgFile, `${JSON.stringify(agentPkg, null, 2)}\n`);
		}
	}

	if (summary.layoutBackup) {
		fs.writeFileSync(
			path.join(summary.layoutBackup, 'manifest.json'),
			`${JSON.stringify({ createdAt: new Date().toISOString(), fromBundle: prevBundle?.bundleVersion ?? 'legacy/manual', ts, items: summary }, null, 2)}\n`,
		);
	}
	return summary;
}

/**
 * 失败隔离（ADR-0069 D6 + ADR-0174 D5）：把加载失败的单元移出加载路径，并**同步**摘掉
 * `settings.packages` 与 `<ns>/catalog.json` 里的对应条目。catalog 是版本真相，不摘会让
 * 之后每一次探针都报「单元目录缺失 / 未在 settings.packages 声明」且 ok=false——与验收判据
 * 「packageIssues 为空」直接冲突，用户还会被引导去重跑同一个包（装回来→再失败→再隔离）。
 *
 * 返回 `{ disabled, catalogRemoved, settingsRemoved }`；`disabled` 与旧行为同形（写进报告）。
 */
export function isolateUnits({ agentDir, namespace, ts, failures }) {
	const pkgRoot = path.join(agentDir, namespace);
	const disabledDir = path.join(agentDir, 'extensions-disabled');
	const settingsPath = path.join(agentDir, 'settings.json');
	const catalogPath = path.join(pkgRoot, 'catalog.json');
	const disabled = [];
	const movedIds = new Set();
	for (const f of failures ?? []) {
		const name = typeof f === 'string' ? f : f?.name;
		if (!name) throw new Error('隔离清单里有一条缺少 name');
		const srcDir = path.join(pkgRoot, name);
		const dstDir = path.join(disabledDir, `${name}.${ts}`);
		let moved = false;
		try {
			if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
				fs.mkdirSync(disabledDir, { recursive: true });
				fs.rmSync(dstDir, { recursive: true, force: true });
				fs.renameSync(srcDir, dstDir);
				moved = true;
			}
		} catch (err) {
			// 移不动只记录原因并继续：隔离是降级路径，单个单元的 IO 失败不该把安装整体打回
			if (f && typeof f === 'object') f.moveError = String(err?.message ?? err);
		}
		if (moved) {
			movedIds.add(name);
			disabled.push({ name, reason: f.error || '加载失败', at: ts, dir: dstDir });
		}
	}

	const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
	if (!Array.isArray(catalog.items)) throw new Error(`${catalogPath}: items 不是数组`);
	const before = catalog.items.length;
	catalog.items = catalog.items.filter((item) => !movedIds.has(item.id));
	const catalogRemoved = before - catalog.items.length;
	if (catalogRemoved > 0) fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

	let settingsRemoved = 0;
	if (movedIds.size > 0 && fs.existsSync(settingsPath)) {
		// 坏 JSON 不能回退成空对象：那会把目标机全部设置写没，必须大声失败
		const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
		if (Array.isArray(settings.packages)) {
			const sources = new Set([...movedIds].map((id) => `./${namespace}/${id}`));
			const keep = settings.packages.filter((entry) => {
				const source = sourceOf(entry);
				return typeof source !== 'string' || !sources.has(source.trim());
			});
			settingsRemoved = settings.packages.length - keep.length;
			if (settingsRemoved > 0) {
				settings.packages = keep;
				fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
			}
		}
	}
	return { disabled, catalogRemoved, settingsRemoved };
}

// ── CLI ─────────────────────────────────────────────────────────────
function parseCli(argv) {
	const cmd = argv[0];
	const out = { cmd };
	for (let i = 1; i < argv.length; i += 1) {
		const a = argv[i];
		const take = () => {
			const v = argv[++i];
			if (v === undefined || v.startsWith('--')) throw new Error(`${a} 缺少参数值`);
			return v;
		};
		if (a === '--in') out.in = take();
		else if (a === '--out') out.out = take();
		else if (a === '--bundle') out.bundle = take();
		else if (a === '--target') out.target = take();
		else if (a === '--namespace') out.namespace = take();
		else if (a === '--target-dir') out.targetDir = take();
		else if (a === '--ids-file') out.idsFile = take();
		else if (a === '--bundle-dir') out.bundleDir = take();
		else if (a === '--agent-dir') out.agentDir = take();
		else if (a === '--out-dir') out.outDir = take();
		else if (a === '--manifest') out.manifest = take();
		else if (a === '--units-file') out.unitsFile = take();
		else if (a === '--prev-bundle') out.prevBundle = take();
		else if (a === '--ts') out.ts = take();
		else if (a === '--summary-file') out.summaryFile = take();
		else if (a === '--report') out.report = take();
		else if (a === '--failures-file') out.failuresFile = take();
		else if (a === '--overwrite') out.overwrite = true;
		else if (a === '--prune-unknown') out.pruneUnknown = true;
		else throw new Error(`未知参数：${a}`);
	}
	return out;
}

function readJsonOptional(file) {
	if (!file || !fs.existsSync(file)) return null;
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function runCli(argv) {
	const o = parseCli(argv);
	if (o.cmd === 'sanitize-settings') {
		const raw = readJsonOptional(o.in) ?? {};
		const clean = sanitizeSettings(raw);
		const leaked = findSecretKeys(clean);
		if (leaked.length) throw new Error(`脱敏后仍含密钥字段：${leaked.join(', ')}`);
		fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
		fs.writeFileSync(path.resolve(o.out), `${JSON.stringify(clean, null, '\t')}\n`);
		process.stdout.write(`sanitized ${o.in ?? '(missing → {})'} → ${o.out}\n`);
		return;
	}
	if (o.cmd === 'merge-settings') {
		const bundle = readJsonOptional(o.bundle) ?? {};
		const target = readJsonOptional(o.target);
		const ids = fs
			.readFileSync(o.idsFile, 'utf8')
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		const { settings, stats } = mergeSettings({
			bundle,
			target,
			namespace: o.namespace,
			ids,
			targetDir: o.targetDir,
			overwrite: Boolean(o.overwrite),
		});
		fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
		fs.writeFileSync(path.resolve(o.out), `${JSON.stringify(settings, null, 2)}\n`);
		process.stdout.write(`${JSON.stringify(stats)}\n`);
		return;
	}
	if (o.cmd === 'merge-extensions-data') {
		const stats = mergeExtensionsData({
			bundleDir: o.bundleDir,
			targetDir: o.targetDir,
			overwrite: Boolean(o.overwrite),
		});
		process.stdout.write(`${JSON.stringify(stats)}\n`);
		return;
	}
	if (o.cmd === 'scope-extensions-data') {
		const manifest = readJsonOptional(o.manifest);
		let ids;
		if (manifest) {
			ids = (manifest.packages ?? []).filter((p) => p.kind === 'extension').map((p) => p.id);
		} else if (o.unitsFile) {
			ids = fs
				.readFileSync(o.unitsFile, 'utf8')
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean);
		} else throw new Error('scope-extensions-data 需要 --manifest 或 --units-file');
		const stats = scopeExtensionsData({ agentDir: o.agentDir, outDir: o.outDir, unitIds: ids });
		process.stdout.write(`${JSON.stringify(stats)}\n`);
		return;
	}
	if (o.cmd === 'migrate-layout') {
		const manifest = readJsonOptional(o.manifest);
		if (!manifest) throw new Error('migrate-layout 需要 --manifest');
		const prevBundle = readJsonOptional(o.prevBundle);
		const summary = migrateLayout({
			agentDir: o.agentDir,
			namespace: o.namespace,
			manifest,
			prevBundle,
			ts: o.ts,
			pruneUnknown: Boolean(o.pruneUnknown),
		});
		if (o.summaryFile) {
			fs.mkdirSync(path.dirname(path.resolve(o.summaryFile)), { recursive: true });
			fs.writeFileSync(path.resolve(o.summaryFile), `${JSON.stringify(summary, null, 2)}\n`);
		}
		process.stdout.write(`${JSON.stringify(summary)}\n`);
		return;
	}
	if (o.cmd === 'isolate-units') {
		const failures = o.failuresFile
			? JSON.parse(fs.readFileSync(path.resolve(o.failuresFile), 'utf8'))
			: (readJsonOptional(o.report)?.extensionFailures ?? []);
		if (!Array.isArray(failures)) throw new Error('隔离清单必须是数组');
		const result = isolateUnits({
			agentDir: o.agentDir,
			namespace: o.namespace,
			ts: o.ts,
			failures,
		});
		if (o.report) {
			const report = readJsonOptional(o.report);
			if (!report) throw new Error(`--report 指向的报告不存在：${o.report}`);
			report.extensionFailures = failures;
			report.disabled = result.disabled;
			report.disabledDir = path.join(o.agentDir, 'extensions-disabled');
			report.restoreHint = `恢复某个被隔离的单元：把 extensions-disabled/<name>.<ts> 移回 ${o.namespace}/<name>，并把它重新写进 settings.packages 与 ${o.namespace}/catalog.json`;
			fs.writeFileSync(path.resolve(o.report), `${JSON.stringify(report, null, 2)}\n`);
		}
		process.stdout.write(`${JSON.stringify(result.disabled)}\n`);
		return;
	}
	throw new Error(
		`未知子命令：${o.cmd ?? '(空)'}\n用法：config-policy.mjs <sanitize-settings|merge-settings|merge-extensions-data|scope-extensions-data|migrate-layout|isolate-units> ...`,
	);
}

function isDirectRun() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	try {
		runCli(process.argv.slice(2));
	} catch (err) {
		process.stderr.write(`[config-policy] ${err?.message ?? err}\n`);
		process.exit(1);
	}
}
