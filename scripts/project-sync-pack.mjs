#!/usr/bin/env node
/**
 * 项目离线归档：只带本仓库源码、自己的依赖与验证入口，不带第三方 Pi 插件和个人状态。
 *
 * 用法：
 *   node scripts/project-sync-pack.mjs pack --target-arch x64 --target-node 22.19.0 \
 *     --target-pi 1.10.0 --target-glibc 2.17 --builder-image <linux-image>
 *   node scripts/project-sync-pack.mjs check
 *
 * pack 在源机运行；目标机解压归档后运行 check，再用仓库现有 sync。
 */
import {
	accessSync,
	constants,
	cpSync,
	createReadStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	statfsSync,
	writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = '.project-sync-manifest.json';
export const MIN_NODE_VERSION = '22.19.0';
const MIN_FREE_BYTES = 100 * 1024 * 1024;
const CONFIRM_INPUT_TIMEOUT_MS = 5 * 60 * 1000;
const SENSITIVE_NAMES = new Set(['auth.json', 'models.json', '.npmrc', '.netrc']);
const ARCH_TO_DOCKER = { x64: 'amd64', arm64: 'arm64' };
// 归档只带让 git 仓库可用的内部数据；worktrees/、logs/ 等本机状态与凭据配置不进归档。
const GIT_ENTRY_ALLOWLIST = [
	'HEAD',
	'config',
	'index',
	'objects',
	'refs',
	'packed-refs',
	'branches',
	'shallow',
];
// 用 `git config --list` 输出的 key 形态判据：带 subsection 的为 `section.<sub>.name`，
// 顶层键为 `section.name`（如 `http.extraheader`、`credential.helper`），两种形态都要覆盖。
// 企业代理 URL 常内嵌 `user:pass@`，`http.proxy` / `http.<url>.proxy` 同样是凭据项。
const SENSITIVE_GIT_CONFIG_KEY =
	/^(remote\..*\.(?:url|pushurl)|http\.(?:.*\.)?(?:extraheader|proxy)|credential\..*|url\..*\.insteadof)$/;
// 原生模块编译工具探测：docker 与 Linux 宿主两条构建路径共用同一份清单。
const NATIVE_BUILD_TOOLS_PROBE = 'command -v make && command -v g++ && command -v python3';

function probeBuildPrereqs(run) {
	const npm = run(['npm', '--version']);
	if (!npm.ok) return { ok: false, missing: `无法运行 npm：${npm.stderr || '未知错误'}` };
	const tools = run(['sh', '-c', NATIVE_BUILD_TOOLS_PROBE]);
	if (!tools.ok)
		return {
			ok: false,
			missing: `缺少原生模块编译工具（make/g++/python3）：${tools.stderr || '未知错误'}`,
		};
	return { ok: true, npmVersion: npm.stdout };
}

export function normalizeVersion(value) {
	return String(value ?? '')
		.trim()
		.replace(/^v/i, '');
}

export function compareVersions(left, right) {
	const a = normalizeVersion(left)
		.split(/[.+-]/)
		.map((part) => Number(part));
	const b = normalizeVersion(right)
		.split(/[.+-]/)
		.map((part) => Number(part));
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const av = Number.isFinite(a[index]) ? a[index] : 0;
		const bv = Number.isFinite(b[index]) ? b[index] : 0;
		if (av !== bv) return av < bv ? -1 : 1;
	}
	return 0;
}

export function compareGlibc(left, right) {
	const parse = (value) =>
		String(value ?? '')
			.trim()
			.split('.')
			.slice(0, 2)
			.map((part) => Number(part));
	const a = parse(left);
	const b = parse(right);
	for (let index = 0; index < 2; index += 1) {
		const av = Number.isFinite(a[index]) ? a[index] : 0;
		const bv = Number.isFinite(b[index]) ? b[index] : 0;
		if (av !== bv) return av < bv ? -1 : 1;
	}
	return 0;
}

export function parseGlibcVersion(text) {
	const raw = String(text ?? '');
	// 只有带 glibc 标识的输出才解析：musl 的 `ldd --version`（如 "Version 1.2.4"）没有该标识，
	// 若直接抓第一个 x.y 会被误当成 glibc 版本而放行不支持的构建机。
	if (!/GNU libc|GLIBC/i.test(raw)) return '';
	const match = raw.match(/(\d+\.\d+)(?:\.\d+)?/);
	return match?.[1] ?? '';
}

export function extractSemver(text) {
	const match = String(text ?? '').match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
	return match ? normalizeVersion(match[1]) : '';
}

export function parseTargetFacts(options) {
	const problems = [];
	const arch = String(options.targetArch ?? '').trim();
	const node = normalizeVersion(options.targetNode);
	const pi = normalizeVersion(options.targetPi);
	const glibc = String(options.targetGlibc ?? '').trim();
	if (!arch) problems.push('缺少 --target-arch（x64|arm64）');
	else if (!Object.hasOwn(ARCH_TO_DOCKER, arch))
		problems.push(`--target-arch 只支持 x64|arm64：${arch}`);
	if (!node) problems.push('缺少 --target-node（目标机 node -v）');
	else if (!/^\d+\.\d+\.\d+$/.test(node))
		problems.push(`--target-node 必须是精确版本号：${node}`);
	else if (compareVersions(node, MIN_NODE_VERSION) < 0)
		problems.push(`目标 Node ${node} 低于最低要求 ${MIN_NODE_VERSION}`);
	if (!pi) problems.push('缺少 --target-pi（目标机 pi --version）');
	else if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(pi))
		problems.push(`--target-pi 必须是版本号：${pi}`);
	if (!glibc) problems.push('缺少 --target-glibc（目标机 glibc 下限，如 2.17）');
	else if (!/^\d+\.\d+$/.test(glibc)) problems.push(`--target-glibc 必须形如 2.17：${glibc}`);
	return { problems, target: { arch, node, pi, glibc } };
}

export function isSensitiveProjectPath(relativePath) {
	const parts = String(relativePath)
		.split(/[\\/]+/)
		.filter(Boolean);
	return parts.some((part) => SENSITIVE_NAMES.has(part) || /^\.env/.test(part));
}

export function listProjectFiles(root) {
	const result = spawnSync(
		'git',
		['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
		{
			cwd: root,
			encoding: 'utf8',
			maxBuffer: 128 * 1024 * 1024,
		},
	);
	if (result.status !== 0)
		throw new Error(`读取项目文件清单失败：${(result.stderr || result.stdout || '').trim()}`);
	return result.stdout
		.split('\0')
		.filter(Boolean)
		.filter((path) => !isSensitiveProjectPath(path))
		.filter((path) => existsSync(join(root, path)))
		.sort((left, right) => left.localeCompare(right));
}

function parseCli(argv) {
	const command = argv[0] ?? '';
	const options = {};
	const valueFlags = new Map([
		['--target-arch', 'targetArch'],
		['--target-node', 'targetNode'],
		['--target-pi', 'targetPi'],
		['--target-glibc', 'targetGlibc'],
		['--builder-image', 'builderImage'],
		['--output', 'output'],
		['--root', 'root'],
	]);
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--help' || arg === '-h') options.help = true;
		else if (valueFlags.has(arg)) {
			const value = argv[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`${arg} 缺参数`);
			options[valueFlags.get(arg)] = value;
			index += 1;
		} else throw new Error(`未知参数：${arg}`);
	}
	return { command, options };
}

function readJson(file) {
	return JSON.parse(readFileSync(file, 'utf8'));
}

function commandOutput(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: 'utf8',
		timeout: 20_000,
		...options,
	});
	return {
		ok: result.status === 0 && !result.error,
		stdout: (result.stdout ?? '').trim(),
		stderr: (result.stderr ?? '').trim(),
		error: result.error,
	};
}

function addCheck(checks, ok, name, detail = '', warning = false) {
	checks.push({ ok, name, detail, warning });
}

function printChecks(checks) {
	for (const check of checks) {
		const tag = !check.ok ? 'FAIL' : check.warning ? 'WARN' : 'PASS';
		console.log(`[${tag}] ${check.name}${check.detail ? `：${check.detail}` : ''}`);
	}
}

function sourceGitInfo(root) {
	const head = commandOutput('git', ['rev-parse', 'HEAD'], { cwd: root });
	const status = commandOutput('git', ['status', '--porcelain'], { cwd: root });
	return {
		commit: head.ok ? head.stdout : '',
		dirty: status.ok ? status.stdout.length > 0 : null,
	};
}

function hostGlibc() {
	const runtime = String(process.report?.getReport?.().header?.glibcVersionRuntime ?? '');
	const runtimeMatch = runtime.match(/(\d+\.\d+)/);
	if (runtimeMatch) return runtimeMatch[1];
	const ldd = commandOutput('ldd', ['--version']);
	return parseGlibcVersion(`${ldd.stdout}\n${ldd.stderr}`);
}

function preflightRepo(root, target, repoPiVersion, checks) {
	const pkgPath = join(root, 'package.json');
	if (!existsSync(pkgPath)) {
		addCheck(checks, false, '项目源码', '缺少 package.json');
		return;
	}
	const pkg = readJson(pkgPath);
	let pkgOk = true;
	if (!pkg.name) {
		addCheck(checks, false, '项目包名', 'package.json 缺少 name');
		pkgOk = false;
	}
	if (!existsSync(join(root, 'package-lock.json'))) {
		addCheck(checks, false, '依赖锁', '缺少 package-lock.json');
		pkgOk = false;
	}
	if (!existsSync(join(root, 'scripts', 'sync-to-local-pi.ts'))) {
		addCheck(checks, false, '同步入口', '缺少 scripts/sync-to-local-pi.ts');
		pkgOk = false;
	}
	if (pkg.scripts?.test == null || pkg.scripts?.typecheck == null) {
		addCheck(checks, false, '测试脚本', 'package.json 缺少 test 或 typecheck');
		pkgOk = false;
	}
	if (!existsSync(join(root, '.git'))) {
		addCheck(
			checks,
			false,
			'Git 工作目录',
			'缺少 .git；请从主仓库打包，不在 linked worktree 中',
		);
		pkgOk = false;
	} else if (!statSync(join(root, '.git')).isDirectory()) {
		addCheck(checks, false, 'Git 工作目录', '.git 不是目录；linked worktree 暂不支持');
		pkgOk = false;
	} else {
		const git = commandOutput('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root });
		if (!git.ok || git.stdout !== 'true') {
			addCheck(checks, false, 'Git 工作目录', '无法读取 git 工作树');
			pkgOk = false;
		}
	}
	if (pkgOk)
		addCheck(checks, true, '项目源码', `${pkg.name ?? basename(root)}，Git 与依赖锁齐全`);
	if (
		target.pi &&
		repoPiVersion &&
		normalizeVersion(target.pi) !== normalizeVersion(repoPiVersion)
	) {
		addCheck(
			checks,
			true,
			'Pi 版本差异',
			`目标声明 ${target.pi}，仓库开发依赖 ${repoPiVersion}；需在目标机用真实 Pi 验证兼容性`,
			true,
		);
	}
}

function dockerProbe(target, image) {
	const platformArch = ARCH_TO_DOCKER[target.arch];
	const platform = `linux/${platformArch}`;
	const baseArgs = ['run', '--rm', '--platform', platform];
	const inspect = commandOutput('docker', ['image', 'inspect', image]);
	if (!inspect.ok)
		return {
			ok: false,
			detail: `docker image inspect ${image} 失败：${inspect.error?.message || inspect.stderr || '未知错误'}（若只是未拉取，请先 docker pull --platform ${platform} ${image}）`,
		};
	const probe = commandOutput('docker', [
		...baseArgs,
		image,
		'node',
		'-p',
		"process.platform+','+process.arch+','+process.version+','+(process.report.getReport().header.glibcVersionRuntime||'')",
	]);
	if (!probe.ok)
		return {
			ok: false,
			detail: `镜像内无法运行 Node：${probe.stderr || probe.error?.message || '未知错误'}`,
		};
	const [platformName, arch, nodeRaw, glibc] = probe.stdout.split(',');
	if (platformName !== 'linux')
		return { ok: false, detail: `镜像平台应为 linux，实际 ${platformName || '未知'}` };
	if (arch !== target.arch)
		return { ok: false, detail: `镜像 Node 架构应为 ${target.arch}，实际 ${arch || '未知'}` };
	const nodeVersion = normalizeVersion(nodeRaw);
	if (nodeVersion !== target.node)
		return {
			ok: false,
			detail: `镜像 Node 版本 ${nodeVersion || '未知'} 与目标 ${target.node} 不一致`,
		};
	if (!glibc)
		return { ok: false, detail: '镜像 Node 没有提供 glibc 版本（当前只支持 glibc Linux）' };
	if (compareGlibc(glibc, target.glibc) > 0)
		return {
			ok: false,
			detail: `镜像 glibc ${glibc} 新于目标基线 ${target.glibc}；原生依赖可能无法在目标机加载`,
		};
	const prereq = probeBuildPrereqs((args) =>
		commandOutput('docker', [...baseArgs, image, ...args]),
	);
	if (!prereq.ok) return { ok: false, detail: `镜像内${prereq.missing}` };
	return {
		ok: true,
		builder: {
			mode: 'docker',
			image,
			platform,
			nodeVersion,
			glibc,
			npmVersion: prereq.npmVersion,
		},
		detail: `${image}（${platform}，Node ${nodeVersion}，glibc ${glibc}）`,
	};
}

function hostBuilderProbe(target) {
	if (process.platform !== 'linux')
		return {
			ok: false,
			detail: `当前是 ${process.platform}，请用 --builder-image 指定与目标兼容的 Linux 镜像`,
		};
	const nodeVersion = normalizeVersion(process.version);
	if (nodeVersion !== target.node)
		return { ok: false, detail: `当前 Node ${nodeVersion} 与目标 Node ${target.node} 不一致` };
	if (process.arch !== target.arch)
		return { ok: false, detail: `当前架构 ${process.arch} 与目标架构 ${target.arch} 不一致` };
	const glibc = hostGlibc();
	if (!glibc) return { ok: false, detail: '当前主机无法识别 glibc' };
	if (compareGlibc(glibc, target.glibc) > 0)
		return { ok: false, detail: `当前 glibc ${glibc} 新于目标基线 ${target.glibc}` };
	const prereq = probeBuildPrereqs((args) => commandOutput(args[0], args.slice(1)));
	if (!prereq.ok) return { ok: false, detail: `当前主机${prereq.missing}` };
	return {
		ok: true,
		builder: {
			mode: 'host',
			nodeVersion,
			glibc,
			npmVersion: prereq.npmVersion,
		},
		detail: `当前 Linux 主机（Node ${nodeVersion}，glibc ${glibc}）`,
	};
}

function resolveBuilder(root, options, target, checks) {
	let builder = null;
	if (options.builderImage) {
		const probe = dockerProbe(target, options.builderImage);
		addCheck(checks, probe.ok, '构建环境', probe.detail);
		if (probe.ok) builder = probe.builder;
	} else {
		const probe = hostBuilderProbe(target);
		addCheck(
			checks,
			probe.ok,
			'构建环境',
			probe.ok ? probe.detail : `${probe.detail}（也可用 --builder-image）`,
		);
		if (probe.ok) builder = probe.builder;
	}
	if (builder) {
		for (const tool of ['git', 'tar', 'gzip']) {
			const found = commandOutput(tool, ['--version'], { cwd: root });
			addCheck(
				checks,
				found.ok,
				`打包工具 ${tool}`,
				found.ok ? found.stdout.split('\n')[0] : `缺少 ${tool}`,
			);
		}
	}
	return builder;
}

function outputArchivePath(root, options, target, packageName) {
	const outputDir = resolve(root, options.output ?? join('tmp', 'offline-project'));
	// 作用域包名含 `/`（如 `@scope/name`）：直接拼接会让归档落到未创建的子目录，先脱敏。
	const safeName = String(packageName)
		.replace(/^@/, '')
		.replace(/[\\/]+/g, '-');
	const stageName = `${safeName}-offline-project-${target.arch}-node${target.node}`;
	return { outputDir, stageName, archivePath: join(outputDir, `${stageName}.tar.gz`) };
}

function preflightPack(options, root = resolve(options.root ?? process.cwd())) {
	const checks = [];
	const parsed = parseTargetFacts({
		targetArch: options.targetArch,
		targetNode: options.targetNode,
		targetPi: options.targetPi,
		targetGlibc: options.targetGlibc,
	});
	for (const problem of parsed.problems) addCheck(checks, false, '目标机条件', problem);
	let pkg = null;
	if (existsSync(join(root, 'package.json'))) pkg = readJson(join(root, 'package.json'));
	const repoPiVersion = normalizeVersion(
		pkg?.devDependencies?.['@earendil-works/pi-coding-agent'] ?? '',
	);
	preflightRepo(root, parsed.target, repoPiVersion, checks);
	// 目标机条件不完整时，不连接 Docker，也不进入 Y 确认。
	if (parsed.problems.length > 0) {
		return { checks, target: parsed.target, builder: null, root, pkg, archive: null };
	}
	const builder = resolveBuilder(root, options, parsed.target, checks);
	const archive = outputArchivePath(root, options, parsed.target, pkg?.name ?? 'project');
	if (existsSync(archive.archivePath))
		addCheck(checks, false, '归档落点', `已存在：${archive.archivePath}`);
	return { checks, target: parsed.target, builder, root, pkg, archive };
}

function sanitizeGitConfig(configFile) {
	const list = spawnSync('git', ['config', '--file', configFile, '--list'], {
		encoding: 'utf8',
	});
	if (list.status !== 0)
		throw new Error(
			`读取 .git/config 失败：${(list.stderr || '').trim() || String(list.status)}`,
		);
	for (const line of list.stdout.split('\n').filter(Boolean)) {
		const key = line.split('=')[0];
		if (!SENSITIVE_GIT_CONFIG_KEY.test(key.toLowerCase())) continue;
		// subsection 名大小写敏感：判断时用小写，删除时必须用原始 key，否则找不到条目。
		const unset = spawnSync('git', ['config', '--file', configFile, '--unset-all', key], {
			encoding: 'utf8',
		});
		if (unset.status !== 0)
			throw new Error(
				`清理 .git/config 凭据失败（${key}）：${(unset.stderr || '').trim() || String(unset.status)}`,
			);
	}
}

function copyGitState(sourceGitDir, destinationGitDir) {
	mkdirSync(destinationGitDir, { recursive: true });
	for (const entry of GIT_ENTRY_ALLOWLIST) {
		const from = join(sourceGitDir, entry);
		if (!existsSync(from)) continue;
		cpSync(from, join(destinationGitDir, entry), {
			recursive: true,
			dereference: false,
			verbatimSymlinks: true,
		});
	}
	const configFile = join(destinationGitDir, 'config');
	if (existsSync(configFile)) sanitizeGitConfig(configFile);
}

function prepareStage(root, stageDir) {
	mkdirSync(stageDir, { recursive: true });
	for (const relativePath of listProjectFiles(root)) {
		const source = join(root, relativePath);
		const destination = join(stageDir, relativePath);
		mkdirSync(dirname(destination), { recursive: true });
		cpSync(source, destination, {
			recursive: true,
			preserveTimestamps: true,
			dereference: false,
			verbatimSymlinks: true,
		});
	}
	copyGitState(join(root, '.git'), join(stageDir, '.git'));
}

function runBuilderInstall(stageDir, builder) {
	const env = { ...process.env, HUSKY: '0' };
	if (builder.mode === 'host') {
		const result = spawnSync('npm', ['ci'], { cwd: stageDir, env, stdio: 'inherit' });
		if (result.status !== 0)
			throw new Error(`npm ci 失败（退出码 ${result.status ?? 'null'}）`);
		return;
	}
	const args = ['run', '--rm', '--platform', builder.platform];
	if (typeof process.getuid === 'function' && typeof process.getgid === 'function')
		args.push('--user', `${process.getuid()}:${process.getgid()}`);
	args.push(
		'-v',
		`${stageDir}:/work`,
		'-w',
		'/work',
		'-e',
		'HOME=/tmp',
		'-e',
		'HUSKY=0',
		'-e',
		`npm_config_cache=/tmp/project-sync-npm-${process.pid}`,
		builder.image,
		'npm',
		'ci',
	);
	const result = spawnSync('docker', args, { env, stdio: 'inherit' });
	if (result.status !== 0)
		throw new Error(`Docker 内 npm ci 失败（退出码 ${result.status ?? 'null'}）`);
}

function verifyInstalledDependencies(stageDir, manifest) {
	const requiredBinaries = ['tsx', 'vitest', 'tsc'];
	for (const binary of requiredBinaries) {
		const target = join(stageDir, 'node_modules', '.bin', binary);
		if (!existsSync(target)) throw new Error(`依赖安装后缺少 node_modules/.bin/${binary}`);
	}
	const piManifest = join(
		stageDir,
		'node_modules',
		'@earendil-works',
		'pi-coding-agent',
		'package.json',
	);
	if (!existsSync(piManifest)) throw new Error('依赖安装后缺少 @earendil-works/pi-coding-agent');
	const installedPi = normalizeVersion(readJson(piManifest).version);
	if (!installedPi) throw new Error('无法读取已安装的 Pi 版本');
	return { ...manifest, projectPiVersion: installedPi };
}

async function createArchive(archivePath, stageParent, stageName) {
	const result = spawnSync('tar', ['-czf', archivePath, '-C', stageParent, stageName], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	if (result.status !== 0) {
		// 清理本次失败留下的半成品，避免下次被「归档已存在」挡住。
		rmSync(archivePath, { force: true });
		throw new Error(`tar 归档失败：${(result.stderr || '').trim() || result.status}`);
	}
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
	return { bytes: statSync(archivePath).size, sha256: hash.digest('hex') };
}

async function confirmY() {
	const prompt = '确认以上前置条件均满足并继续打包？输入 Y 继续，其他任意输入取消：';
	if (process.stdin.isTTY) {
		process.stdout.write(prompt);
		const { createInterface } = await import('node:readline/promises');
		const readline = createInterface({ input: process.stdin, output: process.stdout });
		try {
			return (await readline.question('')).trim();
		} finally {
			readline.close();
		}
	}
	process.stdout.write(prompt);
	// 非 TTY 下若 stdin 是从未关闭的管道，无超时会永久挂起；超时按取消处理。
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(null), CONFIRM_INPUT_TIMEOUT_MS);
	});
	const read = (async () => {
		let input = '';
		for await (const chunk of process.stdin) input += chunk;
		return input;
	})();
	try {
		const answer = await Promise.race([read, timeout]);
		process.stdout.write('\n');
		if (answer === null) {
			console.log(`等待确认输入超时（${CONFIRM_INPUT_TIMEOUT_MS / 1000} 秒），已取消。`);
			process.stdin.destroy();
			return '';
		}
		return String(answer).trim();
	} finally {
		clearTimeout(timer);
	}
}

async function pack(options) {
	const root = resolve(options.root ?? process.cwd());
	const preflight = preflightPack(options, root);
	printChecks(preflight.checks);
	console.log(
		`[INFO] 目标机声明（将在目标机解压后实测复验）：架构=${preflight.target.arch}，Node=${preflight.target.node}，Pi=${preflight.target.pi}，glibc 下限=${preflight.target.glibc}`,
	);
	// 源提交信息只在构建环境已确认可达时取（前置失败会在这里之前返回）。
	if (preflight.builder) {
		const gitInfo = sourceGitInfo(root);
		console.log(
			`[INFO] 源提交：${gitInfo.commit || '未知'}${gitInfo.dirty ? '（工作区有未提交改动）' : ''}`,
		);
	}
	if (preflight.checks.some((check) => !check.ok)) {
		console.log('前置条件未通过，尚未打包。');
		return 1;
	}
	const answer = await confirmY();
	if (answer !== 'Y') {
		console.log('已取消，未生成归档。');
		return 1;
	}

	// 暂存区放项目内已 gitignore 的 tmp/：Linux 构建机的 /tmp 常是容量受限的 tmpfs。
	const stageRoot = join(root, 'tmp');
	mkdirSync(stageRoot, { recursive: true });
	const stageParent = mkdtempSync(join(stageRoot, 'project-sync-pack-'));
	const stageDir = join(stageParent, preflight.archive.stageName);
	try {
		console.log(`[INFO] 准备项目副本（${preflight.archive.stageName}）…`);
		prepareStage(root, stageDir);
		const gitInfo = sourceGitInfo(root);
		const manifestBase = {
			schemaVersion: 1,
			kind: 'project-sync-archive',
			createdAt: new Date().toISOString(),
			target: preflight.target,
			builder: preflight.builder,
			project: {
				name: preflight.pkg?.name ?? 'project',
				version: preflight.pkg?.version ?? '',
				commit: gitInfo.commit,
				dirty: gitInfo.dirty,
			},
		};
		writeFileSync(
			join(stageDir, MANIFEST_NAME),
			`${JSON.stringify(manifestBase, null, 2)}\n`,
			'utf8',
		);
		console.log('[INFO] 安装 Linux 开发依赖（npm ci）…');
		runBuilderInstall(stageDir, preflight.builder);
		const manifest = verifyInstalledDependencies(stageDir, manifestBase);
		writeFileSync(
			join(stageDir, MANIFEST_NAME),
			`${JSON.stringify(manifest, null, 2)}\n`,
			'utf8',
		);
		mkdirSync(preflight.archive.outputDir, { recursive: true });
		console.log(`[INFO] 生成归档：${preflight.archive.archivePath}`);
		const result = await createArchive(
			preflight.archive.archivePath,
			stageParent,
			preflight.archive.stageName,
		);
		console.log(
			`[PASS] 归档已生成：${preflight.archive.archivePath}（${result.bytes} 字节，sha256=${result.sha256}）`,
		);
		console.log('[INFO] 目标机解压后运行：node scripts/project-sync-pack.mjs check');
		return 0;
	} finally {
		rmSync(stageParent, { recursive: true, force: true });
	}
}

function nearestExisting(path) {
	let current = resolve(path);
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return current;
}

function writable(path) {
	const existing = nearestExisting(path);
	if (!existing) return false;
	try {
		accessSync(existing, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function targetCheck(root) {
	const checks = [];
	const verifyChecks = [];
	const e2eChecks = [];
	const manifestPath = join(root, MANIFEST_NAME);
	let manifest;
	try {
		manifest = readJson(manifestPath);
		addCheck(checks, true, '归档清单', basename(manifestPath));
	} catch (error) {
		addCheck(checks, false, '归档清单', `无法读取 ${MANIFEST_NAME}：${error.message}`);
		printChecks(checks);
		return 1;
	}
	if (manifest.kind !== 'project-sync-archive' || manifest.schemaVersion !== 1)
		addCheck(checks, false, '归档清单', 'kind 或 schemaVersion 不匹配');
	const expected = manifest.target ?? {};
	if (!expected.arch || !expected.node || !expected.pi || !expected.glibc)
		addCheck(checks, false, '归档清单', 'target 缺 arch/node/pi/glibc');
	const actualArch = process.arch;
	const actualNode = normalizeVersion(process.version);
	const actualGlibc = hostGlibc();
	addCheck(
		checks,
		actualArch === expected.arch,
		'目标架构',
		`声明 ${expected.arch}，实际 ${actualArch}`,
	);
	addCheck(
		checks,
		actualNode === expected.node,
		'目标 Node 版本',
		`声明 ${expected.node}，实际 ${actualNode}`,
	);
	if (compareVersions(actualNode, MIN_NODE_VERSION) < 0)
		addCheck(checks, false, 'Node 最低版本', `实际 ${actualNode} < ${MIN_NODE_VERSION}`);
	if (!actualGlibc) addCheck(checks, false, '目标 glibc', '无法读取当前 glibc 版本');
	else
		addCheck(
			checks,
			compareGlibc(actualGlibc, expected.glibc) >= 0,
			'目标 glibc',
			`声明下限 ${expected.glibc}，实际 ${actualGlibc}`,
		);
	const piCommand = process.env.PI_BIN || 'pi';
	const piRun = commandOutput(piCommand, ['--version'], { cwd: root });
	const actualPi = piRun.ok ? extractSemver(piRun.stdout) : '';
	addCheck(
		checks,
		Boolean(actualPi),
		'目标 Pi',
		actualPi
			? `声明 ${expected.pi}，实际 ${actualPi}`
			: `无法运行 ${piCommand} --version：${piRun.stderr || piRun.error?.message || ''}`,
	);
	if (actualPi && expected.pi && actualPi !== expected.pi)
		addCheck(checks, false, '目标 Pi 版本', `声明 ${expected.pi}，实际 ${actualPi}`);
	if (actualPi && manifest.projectPiVersion && actualPi !== manifest.projectPiVersion)
		addCheck(
			checks,
			true,
			'Pi 兼容性',
			`目标 Pi ${actualPi} 与仓库开发版本 ${manifest.projectPiVersion} 不同；必须靠真实 e2e 验证`,
			true,
		);

	const tsx = join(root, 'node_modules', '.bin', 'tsx');
	if (!existsSync(tsx)) addCheck(checks, false, '同步入口依赖', '缺少 node_modules/.bin/tsx');
	else {
		const tsxRun = commandOutput(tsx, ['--version'], { cwd: root });
		addCheck(
			checks,
			tsxRun.ok,
			'同步入口依赖',
			tsxRun.ok ? `tsx ${tsxRun.stdout}` : `无法运行 tsx：${tsxRun.stderr || '未知错误'}`,
		);
		const syncHelp = commandOutput(tsx, ['scripts/sync-to-local-pi.ts', '--help'], {
			cwd: root,
		});
		addCheck(
			checks,
			syncHelp.ok,
			'同步入口可加载',
			syncHelp.ok
				? 'sync --help 可执行'
				: `sync 入口无法启动：${syncHelp.stderr || syncHelp.error?.message || '未知错误'}`,
		);
	}
	const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
	addCheck(checks, writable(root), '解压目录可写', root);
	addCheck(checks, writable(agentDir), 'Pi 配置目录可写', agentDir);
	let free = null;
	try {
		const stats = statfsSync(root);
		free = Number(stats.bavail) * Number(stats.bsize);
	} catch (error) {
		// 磁盘空间是文档声明的 sync 必需项：探测失败按 FAIL 报出，不静默跳过。
		addCheck(
			checks,
			false,
			'可用磁盘空间',
			`无法读取可用磁盘空间：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (free !== null)
		addCheck(
			checks,
			free >= MIN_FREE_BYTES,
			'可用磁盘空间',
			`${Math.floor(free / 1024 / 1024)} MiB`,
		);

	const packageEntry = join(root, 'package.json');
	const syncEntry = join(root, 'scripts', 'sync-to-local-pi.ts');
	addCheck(
		checks,
		existsSync(packageEntry) && existsSync(syncEntry),
		'同步入口',
		existsSync(packageEntry) && existsSync(syncEntry)
			? 'package.json 与 scripts/sync-to-local-pi.ts 存在'
			: '缺少 package.json 或 scripts/sync-to-local-pi.ts',
	);
	const gitDir = join(root, '.git');
	const gitDirOk = existsSync(gitDir) && statSync(gitDir).isDirectory();
	addCheck(
		checks,
		gitDirOk,
		'Git 工作目录',
		gitDirOk ? '.git 目录存在' : '缺少 .git 目录（归档不完整或来自 linked worktree）',
	);
	const git = commandOutput('git', ['--version'], { cwd: root });
	addCheck(checks, git.ok, '系统工具 git', git.ok ? git.stdout : '缺少 git');

	const vitest = join(root, 'node_modules', '.bin', 'vitest');
	const tsc = join(root, 'node_modules', '.bin', 'tsc');
	const vitestRun = existsSync(vitest)
		? commandOutput(vitest, ['--version'], { cwd: root })
		: { ok: false, stdout: '', stderr: '缺少 node_modules/.bin/vitest' };
	addCheck(
		verifyChecks,
		vitestRun.ok,
		'验证依赖 vitest',
		vitestRun.ok ? vitestRun.stdout : vitestRun.stderr,
	);
	const tscRun = existsSync(tsc)
		? commandOutput(tsc, ['--version'], { cwd: root })
		: { ok: false, stdout: '', stderr: '缺少 node_modules/.bin/tsc' };
	addCheck(verifyChecks, tscRun.ok, '验证依赖 tsc', tscRun.ok ? tscRun.stdout : tscRun.stderr);
	const npm = commandOutput('npm', ['--version'], { cwd: root });
	addCheck(verifyChecks, npm.ok, '验证依赖 npm', npm.ok ? npm.stdout : '无法运行 npm');
	const bash = commandOutput('bash', ['--version'], { cwd: root });
	addCheck(
		verifyChecks,
		bash.ok,
		'系统工具 bash',
		bash.ok ? bash.stdout.split('\n')[0] : '缺少 bash',
	);

	const pty = commandOutput(process.execPath, ['-e', "require('node-pty')"], { cwd: root });
	addCheck(
		e2eChecks,
		pty.ok,
		'原生依赖 node-pty',
		pty.ok ? '可加载' : `无法加载：${pty.stderr || pty.error?.message || '未知错误'}`,
	);
	for (const tool of ['expect', 'tmux']) {
		const found = commandOutput('sh', ['-c', `command -v ${tool}`], { cwd: root });
		addCheck(e2eChecks, found.ok, `系统工具 ${tool}`, found.ok ? found.stdout : `缺少 ${tool}`);
	}

	console.log(`[INFO] 目标机检查：${root}`);
	printChecks(checks);
	console.log('[INFO] 开发与 headless 验证前提：');
	printChecks(verifyChecks);
	console.log('[INFO] 真实 Pi TUI e2e 前提：');
	printChecks(e2eChecks);
	const coreOk = checks.every((check) => check.ok);
	const verifyOk =
		verifyChecks.every((check) => check.ok) && e2eChecks.every((check) => check.ok);
	if (!coreOk) {
		console.log('[FAIL] sync 前置条件未通过；不要继续安装。');
		return 1;
	}
	if (!verifyOk) {
		console.log('[WARN] sync 前置条件已通过，但验证前提不完整；不能声称验证通过。');
	} else {
		console.log('[PASS] sync 与验证前提检查全部通过。');
	}
	console.log('[INFO] 下一步：先用现有 sync 预演，再确认安装：');
	console.log(
		'  ./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --profile user-install --dry-run',
	);
	console.log('[INFO] 现有验证命令（均走沙箱，不修改真实 Pi 配置）：');
	console.log('  npm run typecheck');
	console.log('  npm test');
	console.log('  npm run lint:tui');
	console.log('  CI=true bash test/e2e/scripts/run-e2e.sh --ext <自己的插件> --tui');
	return verifyOk ? 0 : 2;
}

function usage() {
	console.log(`用法：
  node scripts/project-sync-pack.mjs pack --target-arch <x64|arm64> --target-node <x.y.z> \\
    --target-pi <x.y.z> --target-glibc <x.y> [--builder-image <linux-image>] [--output <dir>]
  node scripts/project-sync-pack.mjs check

pack：在源机检查前置条件，用户输入 Y 后生成项目离线归档。
       --builder-image 用 Docker 构建；Linux 主机可省略该参数直接构建。
check：在目标机解压归档后执行实测预检。
       退出码 0=sync 与验证前提都通过，2=sync 可用但验证前提不完整，1=sync 前置失败。`);
}

async function main(argv = process.argv.slice(2)) {
	const { command, options } = parseCli(argv);
	if (!command || command === '--help' || command === '-h' || options.help) {
		usage();
		return 0;
	}
	if (command === 'pack') return pack(options);
	if (command === 'check') return targetCheck(resolve(options.root ?? process.cwd()));
	throw new Error(`未知命令：${command}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	void (async () => {
		try {
			process.exitCode = await main();
		} catch (error) {
			console.log(`[FAIL] ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		}
	})();
}
