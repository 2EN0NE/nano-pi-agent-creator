#!/usr/bin/env node
/**
 * 离线安装的加载探针（ADR-0069 D6；物化包布局）。
 *
 * 目的：在"安装成功"与"插件真的能用"之间补一道逐项可观测的验证。
 * - 扩展入口：从 `<agent>/<namespace>/catalog.json` 读单元清单，用 pi 运行时自带的 jiti
 *   逐个 import（每个独立子进程 + 超时），失败不牵连其他扩展
 * - 静态资源：私有资源目录必须留在单元目录内；`@zenone/*` 必须在**单元自身的**
 *   node_modules 里可解析（包布局是自带依赖副本，不再依赖顶层链接）
 * - 声明一致性：settings 的本地包声明与本命名空间 catalog 必须一一对应（悬空/缺失都点名）
 * - 原生包：直接 require，暴露 glibc / 平台不匹配
 * - 工具二进制：spawn `rg --version` / `fd --version`
 *
 * 只用 node 内置模块 + 运行时目录里的 jiti，不依赖任何 npm 包（离线机没有 npm）。
 *
 * 用法：
 *   node probe.mjs --agent-dir ~/.pi/agent --runtime ~/.local/share/pi-offline/runtime \
 *                  --report ~/.pi/agent/load-report.json [--namespace NS] [--timeout 30000] [--skip-tools]
 *   node probe.mjs --preflight --runtime <runtime>       # 只校验运行时布局（pack 后自检）
 *   node probe.mjs --one <entry.ts> --runtime ...        # 子进程内部使用
 *   node probe.mjs --native <pkgName> --agent-dir ...    # 子进程内部使用
 *
 * 退出码：
 *   0 = 探针跑完（扩展级失败项见报告，由安装器隔离）
 *   1 = 参数/执行失败（--preflight 校验不通过也走这条）
 *   2 = pi 运行时自身不可用（仅完整探针）——安装器据此中止，不做扩展隔离
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { NON_LOCAL_SOURCE } from './config-policy.mjs';

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
	const out = { timeout: 30000 };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const next = () => argv[++i];
		if (a === '--agent-dir') out.agentDir = next();
		else if (a === '--runtime') out.runtime = next();
		else if (a === '--report') out.report = next();
		else if (a === '--namespace') out.namespace = next();
		else if (a === '--timeout') out.timeout = Number(next());
		else if (a === '--one') out.one = next();
		else if (a === '--native') out.native = next();
		else if (a === '--skip-tools') out.skipTools = true;
		else if (a === '--preflight') out.preflight = true;
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));

/**
 * pi 加载器给扩展注入的 jiti 别名（见 pi `dist/core/extensions/loader.js` 的 getAliases）。
 * 不还原这份映射，扩展里的 `import '@earendil-works/pi-tui'` 就只能靠目录上溯解析——离线机上
 * 没有仓库 node_modules，会一律失败，进而把整批扩展误判为"不可加载"并隔离掉。
 * 目标不可达 = 运行时布局变了（bundle 与探针不匹配），属于必须大声失败的构建问题。
 */
function piAliases(runtime) {
	const nm = path.join(runtime, 'node_modules');
	const pi = (rel) => path.join(nm, rel);
	const targets = {
		'@earendil-works/pi-coding-agent': pi('@earendil-works/pi-coding-agent/dist/index.js'),
		'@earendil-works/pi-agent-core': pi('@earendil-works/pi-agent-core/dist/index.js'),
		'@earendil-works/pi-tui': pi('@earendil-works/pi-tui/dist/index.js'),
		'@earendil-works/pi-ai': pi('@earendil-works/pi-ai/dist/compat.js'),
		'@earendil-works/pi-ai/compat': pi('@earendil-works/pi-ai/dist/compat.js'),
		'@earendil-works/pi-ai/models': pi('@earendil-works/pi-ai/dist/models.js'),
		'@earendil-works/pi-ai/oauth': pi('@earendil-works/pi-ai/dist/oauth.js'),
		'@earendil-works/pi-ai/providers/all': pi('@earendil-works/pi-ai/dist/providers/all.js'),
	};
	const aliases = {};
	for (const [spec, target] of Object.entries(targets)) {
		if (!fs.existsSync(target))
			throw new Error(
				`运行时缺少 ${spec} 的实现文件：${target}（bundle 不完整或 pi 布局已变）`,
			);
		aliases[spec] = target;
		// @mariozechner/* 是 pi 的旧包名，加载器把它们映射到同一份实现
		aliases[spec.replace('@earendil-works/', '@mariozechner/')] = target;
	}
	const requirePi = createRequire(
		path.join(nm, '@earendil-works', 'pi-coding-agent', 'package.json'),
	);
	for (const spec of ['typebox', 'typebox/compile', 'typebox/value']) {
		let target;
		try {
			target = requirePi.resolve(spec);
		} catch (err) {
			throw new Error(`运行时里解析不到 ${spec}：${err.message}`, { cause: err });
		}
		aliases[spec] = target;
		aliases[`@sinclair/${spec}`] = target;
	}
	return aliases;
}

function jitiFor(runtime) {
	const candidates = [
		path.join(runtime, 'node_modules', 'jiti'),
		path.join(
			runtime,
			'node_modules',
			'@earendil-works',
			'pi-coding-agent',
			'node_modules',
			'jiti',
		),
	];
	for (const c of candidates) {
		if (fs.existsSync(path.join(c, 'package.json'))) {
			const require = createRequire(path.join(c, 'package.json'));
			return require(c).createJiti(SELF, {
				interopDefault: true,
				moduleCache: false,
				alias: piAliases(runtime),
			});
		}
	}
	throw new Error(`运行时里找不到 jiti：${candidates.join(' / ')}`);
}

/**
 * 运行时预检：pi 的 jiti 别名映射与 jiti 本身都必须可达。
 *
 * 布局漂移（pi 升级改了 dist 结构 / bundle 不完整）时，每个扩展都会加载失败。那不是
 * "某个扩展坏了"，隔离它们等于把整个安全栈静默下掉 —— 所以这里返回错误，由调用方
 * 决定大声失败（pack 时中止打包、安装时中止安装），而不是走逐项隔离。
 */
function preflightError(runtime) {
	try {
		jitiFor(runtime); // 内部构建 piAliases，目标缺失 / jiti 缺失都会 throw
		return null;
	} catch (err) {
		return err && err.message ? err.message : String(err);
	}
}

/** 子进程：尝试 import 单个扩展入口 */
async function runOne(entry, runtime) {
	const jiti = jitiFor(runtime);
	await jiti.import(entry);
}

function packageDirs(agentDir, namespace) {
	if (!namespace) return [];
	const root = path.join(agentDir, namespace);
	const catalogPath = path.join(root, 'catalog.json');
	let text;
	try {
		text = fs.readFileSync(catalogPath, 'utf8');
	} catch (err) {
		// 只有"catalog 不存在"是正常的（旧 flat 布局 / 还没安装）；读不到不能当成空清单
		if (err.code === 'ENOENT') return [];
		throw new Error(`读不到 ${catalogPath}：${err.message}`, { cause: err });
	}
	// 坏 JSON 必须大声失败（与 collectPackages 同因）：静默返回空列表会让物化包里的依赖根
	// 悄悄退出原生包探测，报出「0 失败」的假绿
	const catalog = JSON.parse(text);
	if (!Array.isArray(catalog.items)) throw new Error(`${catalogPath}: items 不是数组`);
	return catalog.items
		.map((item) => path.join(root, item.id))
		.filter((dir) => fs.existsSync(dir));
}

/** 子进程：require 单个原生包 */
function runNative(spec, agentDir) {
	const roots = [
		path.join(agentDir, 'npm', 'node_modules'),
		path.join(agentDir, 'node_modules'),
		path.join(agentDir, 'git'),
		...packageDirs(agentDir, args.namespace),
	];
	const tried = [];
	for (const root of roots) {
		const marker = path.join(root, 'noop.js');
		const require = createRequire(marker);
		try {
			const resolved = require.resolve(spec, { paths: [root] });
			require(resolved);
			return;
		} catch (err) {
			if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(spec)) {
				tried.push(`${root}: 未安装`);
				continue;
			}
			throw err;
		}
	}
	throw new Error(`在 agent 目录里找不到 ${spec}（${tried.join('; ')}）`);
}

function fail(msg) {
	process.stderr.write(`${msg}\n`);
	process.exit(1);
}

function discoverNamespace(agentDir) {
	if (args.namespace) return args.namespace;
	try {
		for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (fs.existsSync(path.join(agentDir, entry.name, 'catalog.json'))) return entry.name;
		}
	} catch {
		/* agent 目录不存在：下面按无可加载单元处理 */
	}
	return null;
}

/**
 * 物化包布局：从 catalog 收集待测扩展，并校验目录/入口/版本/声明一致性。
 * 返回 { extensions, packageIssues, packageVersions, declaredPackages }。
 */
function collectPackages(agentDir, namespace) {
	const root = path.join(agentDir, namespace);
	const issues = [];
	const extensions = [];
	const versions = {};
	let catalog;
	try {
		catalog = JSON.parse(fs.readFileSync(path.join(root, 'catalog.json'), 'utf8'));
	} catch (err) {
		issues.push({ id: '(catalog)', error: `catalog.json 不可读：${err.message}` });
		return {
			extensions,
			packageIssues: issues,
			packageVersions: versions,
			declaredPackages: 0,
		};
	}
	if (!Array.isArray(catalog.items)) {
		issues.push({ id: '(catalog)', error: 'catalog.items 不是数组' });
		return {
			extensions,
			packageIssues: issues,
			packageVersions: versions,
			declaredPackages: 0,
		};
	}
	for (const item of catalog.items) {
		const dir = path.join(root, item.id);
		versions[item.id] = item.version;
		if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
			issues.push({ id: item.id, error: `单元目录缺失：${dir}` });
			continue;
		}
		if (item.kind === 'skill') {
			const skillFile = item.entry ? path.resolve(dir, item.entry) : null;
			if (!skillFile || !fs.existsSync(skillFile))
				issues.push({ id: item.id, error: `技能入口缺失：${item.entry ?? '(声明为空)'}` });
			continue;
		}
		let packageVersion = null;
		try {
			packageVersion = JSON.parse(
				fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
			).version;
		} catch (err) {
			issues.push({ id: item.id, error: `package.json 不可读：${err.message}` });
		}
		if (packageVersion && packageVersion !== item.version)
			issues.push({
				id: item.id,
				error: `版本不符：catalog=${item.version} 盘上 package.json=${packageVersion}`,
			});
		if (!item.loaded) continue;
		const entry = item.entry ? path.resolve(dir, item.entry) : null;
		if (!entry) {
			issues.push({ id: item.id, error: 'catalog 声明为已加载但缺入口' });
			continue;
		}
		extensions.push({
			name: item.id,
			entry,
			dir,
			kind: 'package',
			version: item.version,
		});
	}
	// settings 的本地包声明与 catalog 双向对齐
	const declared = new Set();
	const settingsPath = path.join(agentDir, 'settings.json');
	let settings;
	try {
		settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
		if (!settings || typeof settings !== 'object' || Array.isArray(settings))
			throw new Error('顶层必须是 JSON 对象');
	} catch (err) {
		// 解析失败不能回退成空对象：那会把「settings.json 坏了」伪装成
		// 「每个单元都未在 settings.packages 声明」，误导排障。
		issues.push({ id: '(settings.json)', error: `settings.json 不可读：${err.message}` });
		return {
			extensions,
			packageIssues: issues,
			packageVersions: versions,
			declaredPackages: 0,
		};
	}
	const nsRoot = path.resolve(root);
	for (const entry of Array.isArray(settings.packages) ? settings.packages : []) {
		const source = typeof entry === 'string' ? entry : entry?.source;
		if (typeof source !== 'string') continue;
		if (NON_LOCAL_SOURCE.test(source.trim())) continue;
		const resolved = path.resolve(agentDir, source);
		if (resolved === nsRoot || resolved.startsWith(nsRoot + path.sep)) {
			const rel = path.relative(nsRoot, resolved);
			declared.add(rel);
			if (!catalog.items.some((i) => i.id === rel))
				issues.push({ id: rel, error: `settings 声明了 catalog 中不存在的包：${source}` });
		}
	}
	for (const item of catalog.items) {
		if (item.loaded && !declared.has(item.id))
			issues.push({ id: item.id, error: `catalog 单元未在 settings.packages 中声明` });
	}
	return {
		extensions,
		packageIssues: issues,
		packageVersions: versions,
		declaredPackages: declared.size,
	};
}

/** 旧平铺布局的收集（无 catalog 时的兼容路径） */
function collectFlatExtensions(agentDir) {
	const extDir = path.join(agentDir, 'extensions');
	if (!fs.existsSync(extDir)) return [];
	const out = [];
	for (const name of fs.readdirSync(extDir).sort()) {
		const p = path.join(extDir, name);
		let st;
		try {
			st = fs.statSync(p);
		} catch {
			continue;
		}
		if (st.isFile()) {
			if (name.endsWith('.ts') || name.endsWith('.js') || name.endsWith('.mjs')) {
				out.push({ name: name.replace(/\.(ts|js|mjs)$/, ''), entry: p, dir: extDir });
			}
			continue;
		}
		const pkgPath = path.join(p, 'package.json');
		let declared = null;
		if (fs.existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
				const list = pkg?.pi?.extensions;
				if (Array.isArray(list) && list.length > 0) declared = path.resolve(p, list[0]);
			} catch (err) {
				out.push({
					name,
					entry: null,
					dir: p,
					error: `package.json 解析失败：${err.message}`,
				});
				continue;
			}
		}
		const fallback = [path.join(p, 'index.ts'), path.join(p, 'index.js')].find((f) =>
			fs.existsSync(f),
		);
		const entry = declared && fs.existsSync(declared) ? declared : fallback;
		// 与 pi 的加载器一致：既没有 pi.extensions 声明、也没有 index.* 的目录是"库目录"，
		// pi 会静默跳过，探针也不该把它算作失败（例如 extensions/pi-packages-manager）。
		if (entry) out.push({ name, entry, dir: p });
		else if (!declared) out.push({ name, entry: null, dir: p, skip: true });
		else
			out.push({
				name,
				entry: null,
				dir: p,
				error: '找不到入口（pi.extensions / index.ts 都不存在）',
			});
	}
	return out;
}

/** 递归列出扩展源码（跳过 node_modules / dist / 隐藏目录）；遍历失败记入 errors，不静默 */
function walkSourceFiles(target, out = [], errors = []) {
	let st;
	try {
		st = fs.statSync(target);
	} catch (err) {
		errors.push({ path: target, error: `statSync 失败：${err.message}` });
		return out;
	}
	if (st.isFile()) {
		if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(target)) out.push(target);
		return out;
	}
	let entries;
	try {
		entries = fs.readdirSync(target, { withFileTypes: true });
	} catch (err) {
		errors.push({ path: target, error: `readdirSync 失败：${err.message}` });
		return out;
	}
	for (const e of entries) {
		if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
		walkSourceFiles(path.join(target, e.name), out, errors);
	}
	return out;
}

/**
 * 静态资源断言（ADR-0074 D1：私有资源必须留在扩展目录内、共享单元必须走本地包）：
 * 扩展在运行时按 `dirname(import.meta.url)` 拼出来的
 * 私有资源目录必须真实存在，它 import 的 `@zenone/*` 本地包必须可解析。
 *
 * 包布局下依赖副本在单元自己的 `node_modules/` 里（不是顶层 agent/node_modules），
 * 所以本地包可达性以单元目录为根判断。
 */
function staticResourceFailures(agentDir, extensions) {
	const out = [];
	for (const ext of extensions) {
		if (ext.skip || !ext.entry) continue;
		let isFile;
		try {
			isFile = fs.statSync(ext.entry).isFile();
		} catch (err) {
			out.push({
				name: ext.name,
				entry: ext.entry,
				error: `入口 statSync 失败：${err.message}`,
			});
			continue;
		}
		const extDir = isFile ? path.dirname(ext.entry) : ext.entry;
		const libRoot = ext.kind === 'package' ? ext.dir : agentDir;
		const walkErrors = [];
		const files = isFile ? [ext.entry] : walkSourceFiles(extDir, [], walkErrors);
		// 读不到源码 = 该扩展的静态资源断言无法判定，必须报失败，不能说“0 失败”。
		for (const w of walkErrors)
			out.push({ name: ext.name, entry: w.path, error: `遍历源码失败：${w.error}` });
		const missing = new Set();
		const unlinked = new Set();
		const unreadable = [];
		for (const file of files) {
			let text;
			try {
				text = fs.readFileSync(file, 'utf8');
			} catch (err) {
				unreadable.push(`${file}（${err.message}）`);
				continue;
			}
			// 剥掉块注释与整行行注释：注释里的示例（join(__dirname,'shims')、@zenone/xxx）
			// 不是真实引用，误判会导致扩展被错隔离。
			text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
			const idents = new Set();
			for (const m of text.matchAll(
				/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:path\.)?dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)/g,
			)) {
				idents.add(m[1]);
			}
			for (const m of text.matchAll(
				/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:import\.meta\.dirname|dirname\(\s*import\.meta\.filename\s*\))/g,
			)) {
				idents.add(m[1]);
			}
			for (const id of idents) {
				const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				const re = new RegExp(
					`(?:join|resolve)\\(\\s*${escaped}\\s*,\\s*['"]([^'"]+)['"]`,
					'g',
				);
				for (const m of text.matchAll(re)) {
					const rel = m[1];
					if (!rel || rel.startsWith('.') || path.isAbsolute(rel)) continue;
					if (!fs.existsSync(path.resolve(extDir, rel))) missing.add(rel);
				}
			}
			for (const m of text.matchAll(
				/(?:from\s*|import\(\s*|require\(\s*)['"](@zenone\/[a-z0-9][a-z0-9._-]*)(?:\/[^'"]*)?['"]/g,
			)) {
				const dir = path.join(libRoot, 'node_modules', ...m[1].split('/'));
				if (!fs.existsSync(dir)) unlinked.add(m[1]);
			}
		}
		if (missing.size === 0 && unlinked.size === 0 && unreadable.length === 0) continue;
		const parts = [];
		if (unreadable.length > 0) parts.push(`源码不可读：${unreadable.join(', ')}`);
		if (missing.size > 0) parts.push(`私有资源目录缺失：${[...missing].join(', ')}`);
		if (unlinked.size > 0) parts.push(`本地包未链接：${[...unlinked].join(', ')}`);
		out.push({ name: ext.name, entry: ext.entry, error: parts.join('；') });
	}
	return out;
}

function runChild(childArgs, timeout) {
	const res = spawnSync(process.execPath, [SELF, ...childArgs], {
		encoding: 'utf8',
		timeout,
		killSignal: 'SIGKILL',
	});
	const errText = (res.stderr || '').trim();
	const outText = (res.stdout || '').trim();
	let error = null;
	if (res.error && res.error.code === 'ETIMEDOUT')
		error = `超时（>${Math.round(timeout / 1000)}s）`;
	else if (res.status !== 0)
		error = errText.split('\n').slice(0, 6).join(' | ') || `退出码 ${res.status}`;
	return { ok: !error, error, output: outText };
}

function probeTools(agentDir, timeout) {
	const results = [];
	for (const tool of ['rg', 'fd']) {
		const bin = path.join(agentDir, 'bin', tool);
		if (!fs.existsSync(bin)) {
			results.push({
				name: tool,
				ok: false,
				error: `缺少 ${bin}（PI_OFFLINE=1 时 pi 不会下载）`,
			});
			continue;
		}
		const res = spawnSync(bin, ['--version'], {
			encoding: 'utf8',
			timeout: Math.min(timeout, 15000),
		});
		const line =
			(res.stdout || '').trim().split('\n')[0] || (res.stderr || '').trim().split('\n')[0];
		if (res.status === 0) results.push({ name: tool, ok: true, version: line });
		else results.push({ name: tool, ok: false, error: line || `退出码 ${res.status}` });
	}
	return results;
}

const KNOWN_NATIVE_SPECS = [
	'sharp',
	'@ast-grep/napi',
	'@yuuang/ffi-rs',
	'@ff-labs/fff-node',
	'@typescript/typescript',
	'node-pty',
	'web-tree-sitter',
	'tree-sitter-bash',
];

function nativeSpecs(agentDir, namespace) {
	const dirs = [
		path.join(agentDir, 'npm', 'node_modules'),
		path.join(agentDir, 'node_modules'),
		...packageDirs(agentDir, namespace).map((d) => path.join(d, 'node_modules')),
	];
	const specs = [];
	for (const spec of KNOWN_NATIVE_SPECS) {
		if (dirs.some((root) => fs.existsSync(path.join(root, spec)))) specs.push(spec);
	}
	return specs;
}

async function main() {
	if (args.one) return runOne(args.one, args.runtime);
	if (args.native) return runNative(args.native, args.agentDir);

	if (!args.runtime) fail('缺少 --runtime');
	if (args.preflight) {
		// 源机打包前的自检入口：只验证运行时布局，不碰扩展。
		const err = preflightError(path.resolve(args.runtime));
		if (err) fail(err);
		process.stdout.write('runtime preflight ok\n');
		return;
	}
	if (!args.agentDir) fail('缺少 --agent-dir');
	const agentDir = path.resolve(args.agentDir);
	const runtime = path.resolve(args.runtime);
	const timeout = Number.isFinite(args.timeout) ? args.timeout : 30000;

	// 运行时自身不可用（布局漂移 / bundle 不完整）：下面每个扩展都会失败，而隔离它们
	// 等于把整个安全栈静默下掉。退出码 2 = "运行时不可用"，与"某个扩展坏了（0）"区分，
	// 由安装器据此 die（ADR-0069 D6）。
	const runtimeError = preflightError(runtime);
	if (runtimeError) {
		const report = {
			generatedAt: new Date().toISOString(),
			agentDir,
			runtime,
			ok: false,
			runtimeError,
			extensionCount: 0,
			extensionFailures: [],
			nativeFailures: [],
			toolFailures: [],
			tools: [],
			nativeOk: [],
			extensionOk: [],
			extensionSkipped: [],
			extensionPaths: {},
			packageIssues: [],
			packageVersions: {},
		};
		const json = `${JSON.stringify(report, null, 2)}\n`;
		if (args.report) fs.writeFileSync(args.report, json);
		process.stdout.write(json);
		process.stderr.write(`运行时预检失败：${runtimeError}\n`);
		process.exitCode = 2;
		return;
	}

	const namespace = discoverNamespace(agentDir);
	const catalogPath = namespace ? path.join(agentDir, namespace, 'catalog.json') : null;
	// 指定/发现到命名空间却没有 catalog：不能静默回落到 flat 探针（那会把"物化包整套缺失"
	// 报成 0 失败），明确记为包声明问题并停止扩展加载检查。
	const catalogMissing = Boolean(catalogPath) && !fs.existsSync(catalogPath);
	const packageMode = Boolean(catalogPath) && !catalogMissing;
	let packageInfo;
	if (packageMode) {
		packageInfo = collectPackages(agentDir, namespace);
	} else if (catalogMissing) {
		packageInfo = {
			extensions: [],
			packageIssues: [
				{ id: '(catalog)', error: `命名空间目录缺少 catalog.json：${catalogPath}` },
			],
			packageVersions: {},
			declaredPackages: 0,
		};
	} else {
		packageInfo = {
			extensions: collectFlatExtensions(agentDir),
			packageIssues: [],
			packageVersions: {},
			declaredPackages: 0,
		};
	}
	const extensions = packageInfo.extensions;
	const extensionFailures = [];
	const extensionOk = [];
	const extensionSkipped = [];
	// 静态资源/本地包断言先跑：它的失败与"能否 import"正交，且更常被静默忽略
	const resourceFailures = staticResourceFailures(agentDir, extensions);
	const resourceFailed = new Map(resourceFailures.map((f) => [f.name, f]));
	extensionFailures.push(...resourceFailures);
	for (const ext of extensions) {
		if (ext.skip) {
			extensionSkipped.push(ext.name);
			continue;
		}
		if (!ext.entry) {
			extensionFailures.push({ name: ext.name, entry: null, error: ext.error });
			continue;
		}
		// 资源已断的扩展不再重复跑 import 检查（一条失败原因足够，避免重复隔离）
		if (resourceFailed.has(ext.name)) continue;
		const child = runChild(['--one', ext.entry, '--runtime', runtime], timeout);
		if (child.ok) extensionOk.push(ext.name);
		else extensionFailures.push({ name: ext.name, entry: ext.entry, error: child.error });
	}

	const nativeFailures = [];
	const nativeOk = [];
	for (const spec of nativeSpecs(agentDir, namespace)) {
		const childArgs = ['--native', spec, '--agent-dir', agentDir];
		if (namespace) childArgs.push('--namespace', namespace);
		const child = runChild(childArgs, timeout);
		if (child.ok) nativeOk.push(spec);
		else nativeFailures.push({ name: spec, error: child.error });
	}

	const tools = args.skipTools ? [] : probeTools(agentDir, timeout);
	const toolFailures = tools.filter((t) => !t.ok);

	const report = {
		generatedAt: new Date().toISOString(),
		agentDir,
		runtime,
		namespace,
		ok:
			extensionFailures.length === 0 &&
			nativeFailures.length === 0 &&
			toolFailures.length === 0 &&
			packageInfo.packageIssues.length === 0,
		extensionCount: extensions.length,
		extensionFailures,
		nativeFailures,
		toolFailures,
		tools,
		nativeOk,
		extensionOk,
		extensionSkipped,
		// 单元 id → 实际解析/加载的入口路径（ADR-0174 D5：报告要能回答"加载的是哪份代码"）
		extensionPaths: Object.fromEntries(
			extensions.filter((e) => e.entry).map((e) => [e.name, e.entry]),
		),
		staticResourceFailures: resourceFailures,
		packageIssues: packageInfo.packageIssues,
		packageVersions: packageInfo.packageVersions,
		declaredPackages: packageInfo.declaredPackages,
	};
	const json = `${JSON.stringify(report, null, 2)}\n`;
	if (args.report) fs.writeFileSync(args.report, json);
	process.stdout.write(json);
	// 探针失败不改变退出码：安装成功与否由安装器决定，失败项由安装器隔离（ADR-0069 D6）
}

main().catch((err) => {
	fail(err && err.stack ? err.stack : String(err));
});
