#!/usr/bin/env node
/**
 * 为离线包生成清单（manifest 的骨架部分）+ 物化插件包。
 *
 * 在源机（有仓库 node_modules）执行，因此可以放心用 js-yaml 解析 sync-profiles.yaml；
 * 产物只作为 pack 的输入，离线机不会运行本文件。
 *
 * 形态（schemaVersion 2，ADR-0137 D11 / 新离线 ADR）：
 *  - 按 user-install profile 选中分发单元，交给统一物化器生成 `<payload>/<namespace>/`
 *    （自包含单元 + catalog.json）——这是目标机唯一的插件安装源；
 *  - manifest 记录物化单元（id/kind/version/entry/sha256）、受管资产名、主题清单、
 *    原生包换血清单（含物化包内的依赖树）；
 *  - 不再产出平铺源码清单（extensions/skills/prompts/zenoneLinks）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { materialize, CATALOG_FILE } from '../lib/materialize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

function parseArgs(argv) {
	const out = {
		arch: 'x64',
		agentDir: path.join(process.env.HOME || '', '.pi', 'agent'),
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--arch') out.arch = argv[++i];
		else if (a === '--agent-dir') out.agentDir = argv[++i];
		else if (a === '--out') out.out = argv[++i];
		else if (a === '--payload') out.payload = argv[++i];
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
const arch = args.arch;
const agentDir = path.resolve(args.agentDir);
if (!args.payload) {
	process.stderr.write('[collect] 缺少 --payload <目录>（物化产物落点）\n');
	process.exit(1);
}
const payloadRoot = path.resolve(args.payload);

function readJson(p, fallback = null) {
	let text;
	try {
		text = fs.readFileSync(p, 'utf8');
	} catch (err) {
		// 只有"文件不存在"是正常情况；权限 / IO 错误不能当成"没声明"，否则清单会静默改变结论
		if (err.code === 'ENOENT') return fallback;
		fail(`读不到 ${p}：${err.message}`);
	}
	try {
		return JSON.parse(text);
	} catch (err) {
		// 构建期清单：坏 JSON 会让入口/桥接/本地包闭包静默走另一条路，必须大声失败
		fail(`${p} 不是合法 JSON：${err.message}`);
	}
}

function fail(msg) {
	process.stderr.write(`[collect] ${msg}\n`);
	process.exit(1);
}

// ── 1. pi 版本（钉仓库 devDependency） ───────────────────────────────
const repoPkg = readJson(path.join(REPO_ROOT, 'package.json'));
if (!repoPkg) fail(`读不到 ${path.join(REPO_ROOT, 'package.json')}`);
const rawPi =
	repoPkg.devDependencies?.['@earendil-works/pi-coding-agent'] ||
	repoPkg.dependencies?.['@earendil-works/pi-coding-agent'];
if (!rawPi) fail('package.json 里没有 @earendil-works/pi-coding-agent 依赖，无法确定 pi 版本');
const piVersion = String(rawPi).replace(/^[\^~=v\s]+/, '');
if (!/^\d+\.\d+\.\d+/.test(piVersion)) fail(`无法从 "${rawPi}" 解析出版本号`);

const namespace = repoPkg.piBundle?.namespace;
if (!namespace || !/^[\w][\w.-]*$/.test(namespace))
	fail('根 package.json 缺少有效的 piBundle.namespace（ADR-0137 D2）');

// ── 2. repo 身份 ─────────────────────────────────────────────────────
function git(...a) {
	try {
		return execFileSync('git', a, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
	} catch {
		// git 不可用 / 不在 git 树：返回 null 表示"未知"，不要伪装成空字符串（那是"干净工作区"）
		return null;
	}
}
const repoCommit = git('rev-parse', 'HEAD') ?? '';
const repoShort = repoCommit.slice(0, 8) || 'unknown';
const repoStatus = git('status', '--porcelain');
const repoDirty = repoStatus === null ? null : repoStatus.length > 0;

// ── 3. 用户安装清单（profile 是唯一事实来源） ────────────────────────
const require_ = createRequire(path.join(REPO_ROOT, 'package.json'));
let yaml;
try {
	yaml = require_('js-yaml');
} catch {
	fail('仓库里没有 js-yaml，无法解析 scripts/sync-profiles.yaml（先 npm install）');
}
const profilesPath = path.join(REPO_ROOT, 'scripts', 'sync-profiles.yaml');
if (!fs.existsSync(profilesPath)) fail(`找不到 ${profilesPath}`);
const profiles = yaml.load(fs.readFileSync(profilesPath, 'utf8'))?.profiles;
const userInstall = profiles?.['user-install'];
if (!userInstall) fail('sync-profiles.yaml 里没有 user-install profile');
const wantExtensions = Array.isArray(userInstall.extensions) ? userInstall.extensions : [];
if (wantExtensions.length === 0) fail('user-install.extensions 为空，拒绝生成空包');
const wantSkills = Array.isArray(userInstall.skills) ? userInstall.skills : [];
const rawThemes = userInstall.themes;
const wantThemesWildcard =
	rawThemes === '*' || (Array.isArray(rawThemes) && rawThemes.includes('*'));
const wantThemes = wantThemesWildcard ? '*' : Array.isArray(rawThemes) ? rawThemes : [];

// ── 4. 物化插件包（唯一安装源，ADR-0137 D11）─────────────────────────
const targetRoot = path.join(payloadRoot, namespace);
const selectedIds = [
	...wantExtensions.map((name) => `extension:${name}`),
	...wantSkills.map((name) => `skill:${name}`),
];
let catalog;
try {
	const result = materialize({
		repoRoot: REPO_ROOT,
		targetRoot,
		namespace,
		selectedIds,
		mode: 'export',
		targetKind: 'bundle',
		onUnknown: 'error',
	});
	catalog = result.catalog;
} catch (error) {
	fail(`物化失败：${error?.message ?? error}`);
}
if (!Array.isArray(catalog.items) || catalog.items.length === 0) fail('物化器产出的 catalog 为空');

const catalogBytes = fs.readFileSync(path.join(targetRoot, CATALOG_FILE));
const catalogSha256 = createHash('sha256').update(catalogBytes).digest('hex');

// 物化落盘自检：每个条目目录、入口与 catalog 声明一致（打包侧门禁的一部分）
for (const item of catalog.items) {
	const dir = path.join(targetRoot, item.id);
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
		fail(`物化条目缺目录：${item.id}（${dir}）`);
	if (item.loaded && item.entry && !fs.existsSync(path.resolve(dir, item.entry)))
		fail(`物化条目入口缺失：${item.id} → ${item.entry}`);
}

// ── 5. 主题（通配列表与字符串通配等价） ─────────────────────────────
const themesRoot = path.join(REPO_ROOT, 'themes');
const themes = [];
if (fs.existsSync(themesRoot)) {
	for (const entry of fs.readdirSync(themesRoot).sort()) {
		if (!entry.endsWith('.json')) continue;
		const name = entry.replace(/\.json$/, '');
		if (wantThemes === '*' || wantThemes.includes(name)) {
			themes.push({ name, source: path.relative(REPO_ROOT, path.join(themesRoot, entry)) });
		}
	}
}

// ── 6. 原生包：darwin → linux 映射（版本必须与已装 darwin 版一致） ──
const linuxArch = arch; // npm 的 linux 包用 x64 / arm64
const NATIVE_RULES = [
	{
		test: /^@ast-grep\/(napi|cli)-darwin-(?:arm64|x64)$/,
		linux: (m) => `@ast-grep/${m[1]}-linux-${linuxArch}-gnu`,
	},
	{
		test: /^@yuuang\/ffi-rs-darwin-(?:arm64|x64)$/,
		linux: () => `@yuuang/ffi-rs-linux-${linuxArch}-gnu`,
	},
	{
		test: /^@ff-labs\/fff-bin-darwin-(?:arm64|x64)$/,
		linux: () => `@ff-labs/fff-bin-linux-${linuxArch}-gnu`,
	},
	{ test: /^@img\/sharp-darwin-(?:arm64|x64)$/, linux: () => `@img/sharp-linux-${linuxArch}` },
	{
		test: /^@img\/sharp-libvips-darwin-(?:arm64|x64)$/,
		linux: () => `@img/sharp-libvips-linux-${linuxArch}`,
	},
	{
		test: /^@typescript\/typescript-darwin-(?:arm64|x64)$/,
		linux: () => `@typescript/typescript-linux-${linuxArch}`,
	},
	{
		test: /^@amaster\.ai\/pi-video-gen-ffmpeg-darwin-(?:arm64|x64)$/,
		linux: () => `@amaster.ai/pi-video-gen-ffmpeg-linux-${linuxArch}`,
	},
	{
		test: /^@mariozechner\/clipboard-darwin-(?:arm64|x64|universal)$/,
		linux: () => `@mariozechner/clipboard-linux-${linuxArch}-gnu`,
	},
];

/**
 * 扫描给定根下的 darwin-only 原生包。
 * baseDir 用于计算 `root`（相对 agent 目录的落点路径）；skip 列表排除不进包的子树。
 */
function scanNativePackages({ baseDir, roots, skip = [] }) {
	const found = [];
	for (const root of roots) {
		if (!fs.existsSync(root)) continue;
		const stack = [{ dir: root, depth: 0 }];
		while (stack.length > 0) {
			const { dir, depth } = stack.pop();
			let entries;
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const e of entries) {
				if (!e.isDirectory()) continue;
				const full = path.join(dir, e.name);
				if (skip.some((s) => full === s || full.startsWith(s + path.sep))) continue;
				if (e.name.startsWith('@')) {
					stack.push({ dir: full, depth });
					continue;
				}
				// 只认"真正的包目录"：必须有 package.json，且不能是 prebuilds/<platform> 这类子目录
				if (
					/darwin/.test(e.name) &&
					fs.existsSync(path.join(full, 'package.json')) &&
					path.basename(dir) !== 'prebuilds'
				) {
					const pkg = readJson(path.join(full, 'package.json'));
					const parentDir = path.dirname(full);
					const scopeName = path.basename(parentDir);
					const isScoped = scopeName.startsWith('@');
					const name = isScoped ? `${scopeName}/${e.name}` : e.name;
					// root 必须是 node_modules 根（不是 scope 目录），否则安装路径会变成 @scope/@scope/pkg
					const nodeModulesRoot = isScoped ? path.dirname(parentDir) : parentDir;
					const rule = NATIVE_RULES.find((r) => r.test.test(name));
					found.push({
						name,
						version: pkg?.version || null,
						linuxName: rule ? rule.linux(name.match(rule.test)) : null,
						root: path.relative(baseDir, nodeModulesRoot),
						absPath: full,
					});
					continue;
				}
				if (depth < 12) stack.push({ dir: full, depth: depth + 1 });
			}
		}
	}
	return found;
}

const rawNative = scanNativePackages({
	baseDir: agentDir,
	roots: [
		path.join(agentDir, 'node_modules'),
		path.join(agentDir, 'npm'),
		path.join(agentDir, 'git'),
	],
	// 临时目录（git 安装中间态）与 pi 运行时自带 node_modules 都不进包，不该被换血
	skip: [
		path.join(agentDir, 'tmp'),
		path.join(agentDir, 'node_modules', '@earendil-works', 'pi-coding-agent'),
	],
});
// 物化包内自带的依赖树：bundle 里的 `<namespace>/` 装着整个命名空间目录，
// 因此基准是 payload 根，`root` 才是安装后的 `<namespace>/<unit>/node_modules`。
const packageNative = scanNativePackages({
	baseDir: path.dirname(targetRoot),
	roots: [targetRoot],
});
const nativePackages = [...rawNative, ...packageNative].filter((n) =>
	/(^|\/)node_modules$/.test(n.root),
);
for (const n of nativePackages) {
	if (path.isAbsolute(n.root) || n.root.split(path.sep).includes('..'))
		fail(`原生包换血路径越界（必须落在 agent 目录内）：${n.name} → ${n.root}`);
}

const bundlesWithNative = [];
const seenNativeTargets = new Set();
for (const n of nativePackages) {
	if (!n.linuxName) {
		bundlesWithNative.push({
			...n,
			strategy: 'expected-degraded',
			reason: '没有对应的 linux 包映射规则',
		});
		continue;
	}
	// 同一个目标 linux 包只需下载一次；但每个 darwin 副本都要在目标机删掉
	const key = `${n.root}/${n.linuxName}`;
	if (seenNativeTargets.has(key)) {
		bundlesWithNative.push({
			...n,
			strategy: 'remove-only',
			reason: '同一 linux 包的重复 darwin 副本',
		});
		continue;
	}
	seenNativeTargets.add(key);
	bundlesWithNative.push({ ...n, strategy: 'npm-pack' });
}

// node-pty 没有 linux 预编译，需要在 Linux 容器里编译；拿不到就标记为预期降级
const nodePtyPath = path.join(agentDir, 'npm', 'node_modules', 'node-pty');
const compiled = [];
if (fs.existsSync(nodePtyPath)) {
	compiled.push({
		name: 'node-pty',
		root: 'npm/node_modules',
		strategy: 'docker-node-gyp',
		optional: true,
	});
}

// ── 7. 受管资产名（供安装器迁移/剪枝） ──────────────────────────────
const packages = catalog.items.map((item) => ({
	id: item.id,
	kind: item.kind,
	loaded: item.loaded,
	version: item.version,
	versionSource: item.versionSource,
	entry: item.entry,
	sourceName: item.sourceName ?? null,
	skills: item.skills ?? [],
	libraries: item.libraries ?? {},
	sha256: item.sha256,
	bytes: item.bytes,
	runtimeRequires: item.runtimeRequires ?? [],
	requiresOptional: item.requiresOptional ?? [],
}));
const managedExtensions = packages.filter((p) => p.kind === 'extension').map((p) => p.id);
const managedSkills = [
	...new Set([
		...packages.filter((p) => p.kind === 'skill').map((p) => p.id.slice('skill-'.length)),
		...packages.flatMap((p) =>
			(p.skills ?? []).map((rel) =>
				path.basename(rel.split('/').filter(Boolean).at(-1) ?? ''),
			),
		),
	]),
]
	.filter(Boolean)
	.sort();

const manifest = {
	schemaVersion: 2,
	piVersion,
	repoCommit,
	repoShort,
	repoDirty,
	arch,
	localDev: arch === 'local',
	namespace,
	catalogSha256,
	packages,
	managedExtensions,
	managedSkills,
	// 主题走仓库主题源（安装到 themes/），prompt 已全部随包内嵌（ADR-0164）
	managedThemes: themes.map((t) => t.name),
	managedPrompts: [],
	themes,
	nativePackages: bundlesWithNative,
	compiledPackages: compiled,
};

const json = `${JSON.stringify(manifest, null, 2)}\n`;
if (args.out) {
	fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
	fs.writeFileSync(path.resolve(args.out), json);
}
process.stdout.write(json);
