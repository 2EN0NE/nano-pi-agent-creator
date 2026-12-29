import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	MANIFEST_NAME,
	compareGlibc,
	compareVersions,
	isSensitiveProjectPath,
	parseGlibcVersion,
	parseTargetFacts,
} from '../../../scripts/project-sync-pack.mjs';

const script = join(process.cwd(), 'scripts/project-sync-pack.mjs');
const cleanup: string[] = [];

afterEach(() => {
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function makeFixture(packageName = 'fixture-project') {
	const root = mkdtempSync(join(tmpdir(), 'project-sync-pack-fixture-'));
	cleanup.push(root);
	const write = (rel: string, content: string) => {
		const path = join(root, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, 'utf8');
	};
	write(
		'package.json',
		JSON.stringify(
			{
				name: packageName,
				version: '1.0.0',
				scripts: { test: 'echo ok', typecheck: 'echo ok' },
				devDependencies: { '@earendil-works/pi-coding-agent': '1.10.0' },
			},
			null,
			2,
		),
	);
	write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: {} }));
	write('scripts/sync-to-local-pi.ts', 'export {};\n');
	write('.gitignore', 'node_modules\ntmp\n.scratch\n');
	write('README.md', '# fixture\n');
	const git = (args: string[]) =>
		spawnSync('git', args, { cwd: root, encoding: 'utf8', env: process.env });
	expect(git(['init']).status).toBe(0);
	// 夹具自带提交身份：目标机/CI 常没有全局 user.name/email，否则 commit 直接失败。
	expect(git(['config', 'user.email', 'fixture@example.invalid']).status).toBe(0);
	expect(git(['config', 'user.name', 'fixture']).status).toBe(0);
	expect(git(['add', '.']).status).toBe(0);
	expect(git(['commit', '-m', 'init']).status).toBe(0);
	// 未被 git 跟踪的敏感文件也不得进入归档。
	write('.env', 'TOKEN=secret\n');
	write('auth.json', '{"token":"secret"}\n');
	write('.npmrc', '//registry.example.invalid/:_authToken=secret\n');
	// 被 .gitignore 命中的文件（node_modules / tmp）同样不得进入归档。
	write('node_modules/mac-only.txt', 'mac\n');
	write('tmp/local-note.md', '# local\n');
	// 本机 git 状态与 remote 凭据同样不得进入归档。
	write('.git/worktrees/fake/HEAD', 'ref: refs/heads/main\n');
	const remote = git([
		'remote',
		'add',
		'origin',
		'https://user:secret-token@example.invalid/fixture.git',
	]);
	expect(remote.status).toBe(0);
	// subsection 大小写敏感：大写 remote 名同样要能清掉凭据。
	const uppercaseRemote = git([
		'remote',
		'add',
		'Upstream',
		'https://user:secret-upstream@example.invalid/fixture.git',
	]);
	expect(uppercaseRemote.status).toBe(0);
	// 顶层键（无 subsection）：`http.extraheader` 常带 Authorization token，`credential.helper`
	// 可以是内嵌口令的 shell 片段，同样必须被清掉。
	expect(git(['config', 'http.extraheader', 'Authorization: Bearer header-secret']).status).toBe(
		0,
	);
	// 代理 URL 常内嵌 `user:pass@`：顶层与带 subsection 两种形态都要清掉。
	expect(
		git(['config', 'http.proxy', 'http://user:proxy-secret@proxy.example.invalid:8080']).status,
	).toBe(0);
	expect(
		git([
			'config',
			'http.https://proxy-target.example.invalid.proxy',
			'http://user:sub-proxy-secret@proxy.example.invalid:8080',
		]).status,
	).toBe(0);
	expect(
		git(['config', 'credential.helper', '!f() { echo password=credential-secret; }']).status,
	).toBe(0);
	return root;
}

function fakeDockerDir(glibc = '2.17') {
	const bin = mkdtempSync(join(tmpdir(), 'project-sync-fake-docker-'));
	cleanup.push(bin);
	const fake = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'image') process.exit(0);
if (args[0] !== 'run') process.exit(0);
const platformIndex = args.indexOf('--platform');
if (args.includes('node') && args.includes('-p')) {
  const expr = args[args.indexOf('-p') + 1] || '';
  if (expr.includes('glibcVersionRuntime')) {
    console.log('linux,x64,22.19.0,${glibc}');
    process.exit(0);
  }
}
if (args.includes('npm') && args.includes('--version')) {
  console.log('11.0.0');
  process.exit(0);
}
if (args.includes('npm') && args.includes('ci')) {
  const mountIndex = args.indexOf('-v');
  const mount = args[mountIndex + 1].split(':')[0];
  const nodeModules = join(mount, 'node_modules');
  mkdirSync(join(nodeModules, '.bin'), { recursive: true });
  for (const bin of ['tsx', 'vitest', 'tsc']) {
    writeFileSync(join(nodeModules, '.bin', bin), '#!/bin/sh\\nexit 0\\n');
  }
  const piDir = join(nodeModules, '@earendil-works', 'pi-coding-agent');
  mkdirSync(piDir, { recursive: true });
  writeFileSync(join(piDir, 'package.json'), '{"version":"1.10.0"}');
  process.exit(0);
}
process.exit(0);
`;
	writeFileSync(join(bin, 'fake-docker.mjs'), fake, 'utf8');
	const wrapper = `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'fake-docker.mjs')}" "$@"\n`;
	writeFileSync(join(bin, 'docker'), wrapper, 'utf8');
	chmodSync(join(bin, 'docker'), 0o755);
	return bin;
}

const PACK_ARGS = [
	script,
	'pack',
	'--target-arch',
	'x64',
	'--target-node',
	'22.19.0',
	'--target-pi',
	'1.10.0',
	'--target-glibc',
	'2.17',
	'--builder-image',
	'fake/node:22.19.0',
];

describe('project-sync-pack 前置检查', () => {
	it('缺少目标机条件时不询问 Y，也不产生归档', () => {
		const result = spawnSync(process.execPath, [script, 'pack'], {
			cwd: process.cwd(),
			encoding: 'utf8',
		});

		expect(result.status).toBe(1);
		expect(result.stdout).toContain('[FAIL]');
		expect(result.stdout).toContain('--target-arch');
		expect(result.stdout).not.toContain('确认以上前置条件');
	});

	it('版本与 glibc 前置规则拒绝过旧 Node 和过新构建环境', () => {
		expect(
			parseTargetFacts({
				targetArch: 'x64',
				targetNode: '22.18.0',
				targetPi: '1.10.0',
				targetGlibc: '2.17',
			}).problems.join('\n'),
		).toContain('低于最低要求');
		expect(compareVersions('22.19.0', '22.19.0')).toBe(0);
		expect(compareGlibc('2.36', '2.17')).toBe(1);
		expect(compareGlibc('2.17', '2.17')).toBe(0);
		expect(parseGlibcVersion('ldd (GNU libc) 2.17')).toBe('2.17');
		expect(parseGlibcVersion('musl libc (x86_64)\nVersion 1.2.4')).toBe('');
		expect(isSensitiveProjectPath('.env.local')).toBe(true);
		expect(isSensitiveProjectPath('.envrc')).toBe(true);
		expect(isSensitiveProjectPath('.env-prod')).toBe(true);
		expect(isSensitiveProjectPath('nested/auth.json')).toBe(true);
		expect(isSensitiveProjectPath('scripts/project-sync-pack.mjs')).toBe(false);
	});

	it('构建镜像 glibc 新于目标基线时直接停止且不询问 Y', () => {
		const fixture = makeFixture();
		const fakeBin = fakeDockerDir('2.36');
		const result = spawnSync(process.execPath, PACK_ARGS, {
			cwd: fixture,
			input: 'Y\n',
			encoding: 'utf8',
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('新于目标基线');
		expect(result.stdout).not.toContain('确认以上前置条件');
		expect(existsSync(join(fixture, 'tmp', 'offline-project'))).toBe(false);
	});

	it('N 取消时不产生归档', () => {
		const fixture = makeFixture();
		const fakeBin = fakeDockerDir();
		const result = spawnSync(process.execPath, PACK_ARGS, {
			cwd: fixture,
			input: 'N\n',
			encoding: 'utf8',
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('确认以上前置条件');
		expect(result.stdout).toContain('已取消，未生成归档');
		expect(existsSync(join(fixture, 'tmp', 'offline-project'))).toBe(false);
	});

	it('Y 后生成归档：带源码/.git/Linux 依赖/清单，不带敏感与忽略文件', () => {
		const fixture = makeFixture();
		const fakeBin = fakeDockerDir();
		const result = spawnSync(process.execPath, PACK_ARGS, {
			cwd: fixture,
			input: 'Y\n',
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
			},
		});
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		const archive = join(
			fixture,
			'tmp',
			'offline-project',
			'fixture-project-offline-project-x64-node22.19.0.tar.gz',
		);
		expect(existsSync(archive)).toBe(true);
		const list = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' });
		expect(list.status).toBe(0);
		const entries = list.stdout.split('\n');
		expect(entries).toContain('fixture-project-offline-project-x64-node22.19.0/.git/HEAD');
		expect(entries).toContain(
			'fixture-project-offline-project-x64-node22.19.0/node_modules/.bin/tsx',
		);
		expect(entries).toContain(
			'fixture-project-offline-project-x64-node22.19.0/.project-sync-manifest.json',
		);
		expect(entries.some((entry) => entry.endsWith('/.env'))).toBe(false);
		expect(entries.some((entry) => entry.endsWith('/.envrc'))).toBe(false);
		expect(entries.some((entry) => entry.endsWith('/auth.json'))).toBe(false);
		expect(entries.some((entry) => entry.endsWith('/.npmrc'))).toBe(false);
		expect(entries.some((entry) => entry.endsWith('/mac-only.txt'))).toBe(false);
		expect(entries.some((entry) => entry.endsWith('/local-note.md'))).toBe(false);
		expect(entries.some((entry) => entry.includes('/.git/worktrees/'))).toBe(false);
		expect(entries.some((entry) => entry.includes('/.git/logs/'))).toBe(false);
		const extract = mkdtempSync(join(tmpdir(), 'project-sync-extract-'));
		cleanup.push(extract);
		expect(spawnSync('tar', ['-xzf', archive, '-C', extract]).status).toBe(0);
		const extractedProject = join(extract, 'fixture-project-offline-project-x64-node22.19.0');
		const config = readFileSync(join(extractedProject, '.git', 'config'), 'utf8');
		expect(config).not.toContain('secret-token');
		expect(config).not.toContain('remote.origin.url');
		expect(config).not.toContain('header-secret');
		expect(config).not.toContain('credential-secret');
		expect(config).not.toContain('http.extraheader');
		expect(config).not.toContain('proxy-secret');
		expect(config).not.toContain('http.proxy');
		expect(config).not.toContain('credential.helper');
		const extractedHead = spawnSync('git', ['rev-parse', 'HEAD'], {
			cwd: extractedProject,
			encoding: 'utf8',
		});
		const fixtureHead = spawnSync('git', ['rev-parse', 'HEAD'], {
			cwd: fixture,
			encoding: 'utf8',
		});
		expect(extractedHead.status, extractedHead.stderr).toBe(0);
		expect(extractedHead.stdout.trim()).toBe(fixtureHead.stdout.trim());
		const manifest = JSON.parse(readFileSync(join(extractedProject, MANIFEST_NAME), 'utf8'));
		expect(manifest.target).toEqual({
			arch: 'x64',
			node: '22.19.0',
			pi: '1.10.0',
			glibc: '2.17',
		});
		expect(manifest.project.name).toBe('fixture-project');
		expect(manifest.projectPiVersion).toBe('1.10.0');
	});

	it('作用域包名（@scope/name）的归档名不含路径分隔符', () => {
		const fixture = makeFixture('@scope/name');
		const fakeBin = fakeDockerDir();
		const result = spawnSync(process.execPath, PACK_ARGS, {
			cwd: fixture,
			input: 'Y\n',
			encoding: 'utf8',
			env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
		});
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		expect(
			existsSync(
				join(
					fixture,
					'tmp',
					'offline-project',
					'scope-name-offline-project-x64-node22.19.0.tar.gz',
				),
			),
		).toBe(true);
	});

	it('目标机缺少归档清单时 check 明确失败', () => {
		const root = mkdtempSync(join(tmpdir(), 'project-sync-check-empty-'));
		cleanup.push(root);
		const result = spawnSync(process.execPath, [script, 'check'], {
			cwd: root,
			encoding: 'utf8',
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('归档清单');
		expect(result.stdout).toContain('无法读取');
	});

	it('目标机 check：前提齐全时退出 0，缺 e2e 工具时退出 2 且不误报 sync 失败', () => {
		const fixture = makeTargetFixture();
		const ok = spawnSync(process.execPath, [script, 'check'], {
			cwd: fixture.root,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
				PI_CODING_AGENT_DIR: fixture.agent,
			},
		});
		expect(ok.status, `${ok.stdout}\n${ok.stderr}`).toBe(0);
		expect(ok.stdout).toContain('[PASS] sync 与验证前提检查全部通过');

		const missing = spawnSync(process.execPath, [script, 'check'], {
			cwd: fixture.root,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
				PI_CODING_AGENT_DIR: fixture.agent,
				PROJECT_SYNC_TEST_MISSING_EXPECT: '1',
			},
		});
		expect(missing.status).toBe(2);
		expect(missing.stdout).toContain('[WARN] sync 前置条件已通过，但验证前提不完整');
		expect(missing.stdout).toContain('缺少 expect');
	});

	it('目标机 check：Pi 版本与声明不一致时退出 1', () => {
		const fixture = makeTargetFixture();
		const wrongPi = join(fixture.root, 'wrong-pi');
		writeFileSync(wrongPi, '#!/bin/sh\necho "2.0.0"\n', 'utf8');
		chmodSync(wrongPi, 0o755);
		const result = spawnSync(process.execPath, [script, 'check'], {
			cwd: fixture.root,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
				PI_CODING_AGENT_DIR: fixture.agent,
				PI_BIN: wrongPi,
			},
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('目标 Pi 版本');
		expect(result.stdout).toContain('sync 前置条件未通过');
	});
	it('目标机 check：缺少 .git 目录时退出 1', () => {
		const fixture = makeTargetFixture();
		rmSync(join(fixture.root, '.git'), { recursive: true, force: true });
		const result = spawnSync(process.execPath, [script, 'check'], {
			cwd: fixture.root,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
				PI_CODING_AGENT_DIR: fixture.agent,
			},
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('Git 工作目录');
	});
	it('目标机 check：缺少 tsx 时只报一次同步入口缺失，不产生无详情 FAIL', () => {
		const fixture = makeTargetFixture();
		rmSync(join(fixture.root, 'node_modules', '.bin', 'tsx'));
		const result = spawnSync(process.execPath, [script, 'check'], {
			cwd: fixture.root,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
				PI_CODING_AGENT_DIR: fixture.agent,
			},
		});
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('缺少 node_modules/.bin/tsx');
		expect(result.stdout).not.toContain('同步入口可加载');
	});
	it('归档清单在仓库 .gitignore 中被忽略', () => {
		const result = spawnSync('git', ['check-ignore', '--quiet', MANIFEST_NAME], {
			cwd: process.cwd(),
		});
		expect(result.status).toBe(0);
	});
});

function makeTargetFixture() {
	const root = mkdtempSync(join(tmpdir(), 'project-sync-target-'));
	const bin = mkdtempSync(join(tmpdir(), 'project-sync-target-bin-'));
	const agent = mkdtempSync(join(tmpdir(), 'project-sync-target-agent-'));
	cleanup.push(root, bin, agent);
	const writeExec = (path: string, content: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, 'utf8');
		chmodSync(path, 0o755);
	};
	writeFileSync(
		join(root, 'package.json'),
		JSON.stringify({
			name: 'fixture-project',
			version: '1.0.0',
			scripts: { test: 'echo ok', typecheck: 'echo ok' },
		}),
	);
	mkdirSync(join(root, 'scripts'), { recursive: true });
	writeFileSync(join(root, 'scripts', 'sync-to-local-pi.ts'), 'export {};\n');
	mkdirSync(join(root, '.git'), { recursive: true });
	for (const binName of ['tsx', 'vitest', 'tsc']) {
		writeExec(
			join(root, 'node_modules', '.bin', binName),
			`#!/bin/sh\necho "${binName} 4.0.0"\n`,
		);
	}
	mkdirSync(join(root, 'node_modules', 'node-pty'), { recursive: true });
	writeFileSync(join(root, 'node_modules', 'node-pty', 'index.js'), 'module.exports = {};\n');
	writeFileSync(
		join(root, '.project-sync-manifest.json'),
		JSON.stringify({
			schemaVersion: 1,
			kind: 'project-sync-archive',
			target: {
				arch: process.arch,
				node: process.version.replace(/^v/, ''),
				pi: '1.10.0',
				glibc: '2.17',
			},
			projectPiVersion: '1.10.0',
			project: { name: 'fixture-project', version: '1.0.0' },
			createdAt: '2026-12-24T00:00:00.000Z',
		}),
	);
	writeExec(join(bin, 'pi'), '#!/bin/sh\necho "1.10.0"\n');
	writeExec(join(bin, 'ldd'), '#!/bin/sh\necho "ldd (GNU libc) 2.17"\n');
	writeExec(join(bin, 'expect'), '#!/bin/sh\nexit 0\n');
	writeExec(join(bin, 'tmux'), '#!/bin/sh\nexit 0\n');
	writeExec(
		join(bin, 'sh'),
		'#!/bin/sh\nif [ "$PROJECT_SYNC_TEST_MISSING_EXPECT" = "1" ] && [ "$1" = "-c" ] && [ "$2" = "command -v expect" ]; then exit 1; fi\nexec /bin/sh "$@"\n',
	);
	return { root, bin, agent };
}
