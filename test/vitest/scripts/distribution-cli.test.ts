import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import { dirSha256 } from '../../../scripts/lib/materialize.mjs';

const root = process.cwd();
const namespace = 'nano-pi-agent-creator';
const fixtures: string[] = [];
const fixture = () => {
	const dir = mkdtempSync(join(tmpdir(), 'distribution-cli-'));
	fixtures.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const runIn = (cwd: string, script: string, ...args: string[]) => {
	const { status, stdout, stderr, error } = spawnSync(
		process.execPath,
		[join(root, 'scripts', script), ...args],
		{ cwd, encoding: 'utf8' },
	);
	if (error) throw error;
	return { status, output: stdout + stderr };
};
const run = (script: string, ...args: string[]) => runIn(root, script, ...args);
const verify = (target: string, flag = '--verify-catalog') =>
	run('check-distribution.mjs', flag, '--target', target, '--error');

// 默认布局已切到 package；本文件绝大多数用例验的是平铺语义（旧布局残留、剪枝、预检），
// 所以在**唯一入口**显式钉住 `--layout flat`，需要包布局的用例自己传 `--layout package`。
const sync = (target: string, ...args: string[]) => {
	const effective = args.includes('--layout') ? args : [...args, '--layout', 'flat'];
	const { status, stdout, stderr, error } = spawnSync(
		join(root, 'node_modules/.bin/tsx'),
		[
			join(root, 'scripts/sync-to-local-pi.ts'),
			...(target ? ['--target', target] : []),
			...effective,
		],
		{ cwd: root, encoding: 'utf8' },
	);
	if (error) throw error;
	return { status, output: stdout + stderr };
};

it('平铺预检识别命名空间外的本地包，并尊重禁用过滤', () => {
	const dir = fixture();
	const bundle = join(dir, 'vendor');
	const agent = join(dir, 'agent');
	mkdirSync(agent);
	expect(run('export-plugins.mjs', '--ext', 'pi-config', '-o', bundle).status).toBe(0);
	const source = `../vendor/${namespace}/pi-config`;
	const settings = join(agent, 'settings.json');
	writeFileSync(settings, JSON.stringify({ packages: [source] }));
	expect(sync(agent, '--ext', 'pi-config')).toMatchObject({
		status: 1,
		output: expect.stringContaining('同名 package 布局扩展'),
	});
	writeFileSync(settings, JSON.stringify({ packages: [{ source, extensions: [] }] }));
	expect(sync(agent, '--ext', 'pi-config', '--dry-run').status).toBe(0);
});

it('平铺形态升级拒绝移动显式引用的旧入口', () => {
	const dir = fixture();
	mkdirSync(join(dir, 'extensions'));
	const old = join(dir, 'extensions/quit.ts');
	const raw = 'export default function () {}\n';
	writeFileSync(old, raw);
	writeFileSync(
		join(dir, 'settings.json'),
		JSON.stringify({ extensions: ['./extensions/quit.ts'] }),
	);
	expect(sync(dir, '--ext', 'quit')).toMatchObject({
		status: 1,
		output: expect.stringContaining('请先迁移显式引用'),
	});
	expect(readFileSync(old, 'utf8')).toBe(raw);
});

it.each(['answer.ts', 'answer.js', 'linked:answer.ts'])(
	'平铺形态升级将旧入口 %s 备份到自动发现目录之外',
	(entry) => {
		const dir = fixture();
		mkdirSync(join(dir, 'extensions'));
		const [kind, linkedName] = entry.split(':');
		const old = join(dir, 'extensions', linkedName ?? kind);
		const local = 'export default function customizedAnswer() {}\n';
		if (linkedName) {
			writeFileSync(join(dir, 'legacy.ts'), local);
			symlinkSync('../legacy.ts', old);
		} else writeFileSync(old, local);
		expect(sync(dir, '--ext', 'answer', '--dry-run').output).toContain(
			'would back up form-conflict',
		);
		expect(readFileSync(old, 'utf8')).toBe(local);
		const result = sync(dir, '--ext', 'answer');
		expect(result.status).toBe(0);
		const backup = result.output.match(/\[BACKUP form-conflict\] .* → (.*)/)?.[1];
		expect(backup).toBeDefined();
		expect(readFileSync(backup!, 'utf8')).toBe(local);
		if (linkedName) expect(lstatSync(backup!).isSymbolicLink()).toBe(true);
		expect(() => lstatSync(old)).toThrow(/ENOENT/);
		expect(lstatSync(join(dir, 'extensions/answer/index.ts')).isFile()).toBe(true);
	},
);

it('平铺形态升级拒绝丢失旧入口的禁用规则', () => {
	const dir = fixture();
	mkdirSync(join(dir, 'extensions'));
	const old = join(dir, 'extensions/protected-paths.ts');
	const settings = join(dir, 'settings.json');
	const rule = '-extensions/protected-paths.ts';
	const raw = JSON.stringify({ extensions: [rule] });
	writeFileSync(old, 'export default function () {}\n');
	writeFileSync(settings, raw);
	expect(sync(dir, '--ext', 'protected-paths')).toMatchObject({
		status: 1,
		output: expect.stringContaining(rule),
	});
	expect(lstatSync(old).isFile()).toBe(true);
	expect(readFileSync(settings, 'utf8')).toBe(raw);
	expect(() => lstatSync(join(dir, 'extensions/protected-paths/index.ts'))).toThrow(/ENOENT/);
});

it('旧包 manifest 的排除规则先于 settings 包级过滤', () => {
	const dir = fixture();
	const legacy = join(dir, 'legacy');
	const entry = join(legacy, 'extensions/answer/index.ts');
	mkdirSync(join(legacy, 'extensions/answer'), { recursive: true });
	copyFileSync(join(root, 'extensions/tui/answer/index.ts'), entry);
	const manifest = join(legacy, 'package.json');
	writeFileSync(
		join(dir, 'settings.json'),
		JSON.stringify({
			packages: [{ source: './legacy', extensions: ['**/*.ts'] }],
		}),
	);
	const args = ['--layout', 'package', '--ext', 'answer', '--dry-run'];
	writeFileSync(
		manifest,
		JSON.stringify({ pi: { extensions: ['./extensions', '!**/index.ts'] } }),
	);
	expect(sync(dir, ...args).status).toBe(0);
	writeFileSync(manifest, JSON.stringify({ pi: { extensions: ['./extensions'] } }));
	expect(sync(dir, ...args)).toMatchObject({ status: 1, output: expect.stringContaining(entry) });
});

it('ui-decision 已归用户级：随 --all 取件，项目 profile 不再收它', () => {
	const dir = fixture();
	const exported = run('export-plugins.mjs', '--all', '--dry-run', '-o', dir);
	expect(exported.status).toBe(0);
	expect(exported.output).toContain('/ui-decision');
	expect(
		run('export-plugins.mjs', '--all', '--ext', 'ui-decision', '--dry-run', '-o', dir).output,
	).toContain('/ui-decision');
	// 该断言验的是「默认项目同步」的行为，默认布局已是 package，这里显式钉住 package。
	const project = sync('', '--profile', 'project', '--layout', 'package', '--dry-run');
	expect(project.status).toBe(0);
	// 已归 user-install：project profile 必须排除它（否则两个 profile 重复注册）。
	expect(project.output).not.toContain('ui-decision');
	// user-install 一侧用配置断言：dry-run 输出只列「有变化」的单元，
	// 本机已装时不会出现 ui-decision，无法据此判断归属。
	const { profiles } = yaml.load(
		readFileSync(join(root, 'scripts/sync-profiles.yaml'), 'utf8'),
	) as {
		profiles: {
			'user-install': { extensions: string[] };
			project: { exclude: { extensions: string[] } };
		};
	};
	expect(profiles['user-install'].extensions).toContain('ui-decision');
	expect(profiles.project.exclude.extensions).toContain('ui-decision');
	expect(sync(dir, '--layout', 'package', '--ext', 'ui-decision').status).toBe(0);
});

it('重新同步选中但漂移的包会拒绝，保留本地修改和 catalog', () => {
	const dir = fixture();
	const args = ['--layout', 'package', '--ext', 'answer'];
	expect(sync(dir, ...args).status).toBe(0);
	const installed = join(dir, namespace, 'answer/index.ts');
	const catalog = join(dir, namespace, 'catalog.json');
	const before = readFileSync(catalog, 'utf8');
	const local = readFileSync(installed, 'utf8') + '\n// local customization\n';
	writeFileSync(installed, local);
	expect(sync(dir, ...args)).toMatchObject({
		status: 1,
		output: expect.stringContaining('drift'),
	});
	expect(readFileSync(installed, 'utf8')).toBe(local);
	expect(readFileSync(catalog, 'utf8')).toBe(before);
});

it('预检和体检都拒绝内容已改动的同名显式旧入口', () => {
	const dir = fixture();
	const legacy = join(dir, 'legacy');
	mkdirSync(legacy);
	writeFileSync(join(legacy, 'answer.ts'), 'export default function customized() {}');
	const settings = join(dir, 'settings.json');
	writeFileSync(settings, JSON.stringify({ extensions: ['./legacy/answer.ts'] }));
	expect(sync(dir, '--layout', 'package', '--ext', 'answer')).toMatchObject({
		status: 1,
		output: expect.stringContaining('legacy/answer.ts'),
	});
	expect(run('export-plugins.mjs', '--ext', 'answer', '-o', dir).status).toBe(0);
	writeFileSync(
		settings,
		JSON.stringify({
			extensions: ['./legacy/answer.ts'],
			packages: [{ source: `./${namespace}/answer` }],
		}),
	);
	expect(verify(dir, '--verify')).toMatchObject({
		status: 1,
		output: expect.stringContaining('legacy/answer.ts'),
	});
});

it('迁移保留被显式技能路径引用的旧扩展', () => {
	const dir = fixture();
	const old = join(dir, 'extensions/custom-compaction');
	cpSync(join(root, 'extensions/context/custom-compaction'), old, { recursive: true });
	const raw = '{"skills":["./extensions/custom-compaction/skills/compaction-adapter/SKILL.md"]}';
	const settings = join(dir, 'settings.json');
	writeFileSync(settings, raw);
	expect(run('migrate-to-package-layout.mjs', '--target', dir, '--yes')).toMatchObject({
		status: 1,
		output: expect.stringContaining('skills 引用'),
	});
	expect(lstatSync(join(old, 'skills/compaction-adapter/SKILL.md')).isFile()).toBe(true);
	expect(readFileSync(settings, 'utf8')).toBe(raw);
});

it('版本门禁和全量导出拒绝缺少 manifest 的扩展入口', () => {
	const dir = fixture();
	const unit = join(dir, 'extensions/auto/sample/src');
	mkdirSync(unit, { recursive: true });
	writeFileSync(join(unit, 'index.ts'), 'export default function sample() {}');
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ piBundle: { namespace } }));
	for (const result of [
		runIn(dir, 'check-version-sources.mjs', '--error'),
		runIn(dir, 'export-plugins.mjs', '--all', '-o', join(dir, 'out')),
	]) {
		expect(result).toMatchObject({
			status: 1,
			output: expect.stringContaining('缺 package.json'),
		});
	}
	expect(() => lstatSync(join(dir, 'out'))).toThrow(/ENOENT/);
});

it('用户级迁移保留当前项目声明的旧扩展', () => {
	const dir = fixture();
	const agent = join(dir, 'agent');
	const project = join(dir, 'project');
	const old = join(agent, 'extensions/pi-config');
	mkdirSync(join(agent, 'extensions'), { recursive: true });
	mkdirSync(join(project, '.pi'), { recursive: true });
	cpSync(join(root, 'extensions/meta/pi-config'), old, { recursive: true });
	cpSync(join(root, 'extensions/meta/pi-config'), join(project, 'extensions/meta/pi-config'), {
		recursive: true,
	});
	copyFileSync(join(root, 'package.json'), join(project, 'package.json'));
	const settings = join(project, '.pi/settings.json');
	const raw = '{"extensions":["../../agent/extensions/pi-config/index.ts"]}';
	writeFileSync(settings, raw);
	const { status, stderr } = spawnSync(
		process.execPath,
		[join(root, 'scripts/migrate-to-package-layout.mjs'), '--target', agent, '--yes'],
		{
			cwd: project,
			encoding: 'utf8',
			env: { ...process.env, PI_CODING_AGENT_DIR: agent },
		},
	);
	expect(status).toBe(1);
	expect(stderr).toContain('.pi/settings.json');
	expect(lstatSync(join(old, 'index.ts')).isFile()).toBe(true);
	expect(readFileSync(settings, 'utf8')).toBe(raw);
});

it('导出的 web-browser 脚本离开源码树后仍能启动', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--skill', 'web-browser', '-o', dir).status).toBe(0);
	const unit = join(dir, namespace, 'skill-web-browser');
	const scripts = join(unit, 'skills/web-browser/scripts');
	const result = spawnSync(process.execPath, [join(scripts, 'nav.js')], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, NODE_PATH: '' },
	});
	expect(result.stderr).toBe('');
	expect(result.status).toBe(1); // 缺 URL，正常进入用法分支，不连接浏览器
	expect(result.stdout).toContain('Usage: nav.js <url>');
	expect(verify(dir).status).toBe(0);
	rmSync(join(scripts, 'node_modules/ws'), { recursive: true });
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	const { sha256, bytes } = dirSha256(unit);
	Object.assign(catalog.items[0], { sha256, bytes });
	writeFileSync(path, JSON.stringify(catalog));
	expect(verify(dir)).toMatchObject({ status: 1, output: expect.stringContaining('ws') });
});

it('有 catalog 时仍报告未登记插件的显式旧入口', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'quit', '-o', dir).status).toBe(0);
	const legacy = join(dir, 'old-config');
	cpSync(join(root, 'extensions/meta/pi-config'), legacy, { recursive: true });
	writeFileSync(
		join(dir, 'settings.json'),
		JSON.stringify({ packages: [`./${namespace}/quit`], extensions: ['./old-config'] }),
	);
	expect(verify(dir, '--verify').status).toBe(0);
	expect(verify(dir, '--verify-legacy')).toMatchObject({
		status: 1,
		output: expect.stringContaining('old-config'),
	});
});

it.each([{ args: ['--dr-run'] }, { args: ['--skill'] }, { args: ['--out', 'second-target'] }])(
	'拒绝无效导出参数 $args 且保留旧产物',
	({ args }) => {
		const dir = fixture();
		const flags = ['-o', dir];
		expect(run('export-plugins.mjs', ...flags, '--ext', 'quit', '--ext', 'notify').status).toBe(
			0,
		);
		const path = join(dir, namespace, 'catalog.json');
		const before = readFileSync(path, 'utf8');
		expect(run('export-plugins.mjs', ...flags, '--ext', 'quit', ...args).status).toBe(1);
		expect(readFileSync(path, 'utf8')).toBe(before);
		expect(lstatSync(join(dir, namespace, 'notify')).isDirectory()).toBe(true);
	},
);

it('迁移保留未知扩展可能使用的共享链接和 file: 声明，并点名消费者', () => {
	const dir = fixture();
	mkdirSync(join(dir, 'extensions'));
	writeFileSync(
		join(dir, 'extensions/custom.ts'),
		"import { createLogger } from '@zenone/pi-logger'; export default () => createLogger('custom');",
	);
	const links = join(dir, 'node_modules/@zenone');
	mkdirSync(links, { recursive: true });
	const source = join(root, 'extensions/meta/pi-logger');
	const link = join(links, 'pi-logger');
	symlinkSync(source, link);
	const pkg = join(dir, 'package.json');
	const raw = JSON.stringify({ dependencies: { '@zenone/pi-logger': `file:${source}` } });
	writeFileSync(pkg, raw);
	const result = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
	expect(result.status).toBe(1);
	expect(result.output).toContain('extensions/custom.ts');
	expect(result.output).toContain('@zenone/pi-logger');
	expect(lstatSync(link).isSymbolicLink()).toBe(true);
	expect(readFileSync(pkg, 'utf8')).toBe(raw);
});

it('体检按 manifest 身份识别已改名的旧扩展', () => {
	const dir = fixture();
	const legacy = join(dir, 'extensions/alternate');
	mkdirSync(legacy, { recursive: true });
	for (const name of ['package.json', 'index.ts'])
		copyFileSync(join(root, 'extensions/meta/pi-config', name), join(legacy, name));
	expect(verify(dir, '--verify-legacy')).toMatchObject({
		status: 1,
		output: expect.stringContaining('alternate'),
	});
});

it('体检识别改名目录中的已知旧包名，即使入口内容已变', () => {
	const dir = fixture();
	const legacy = join(dir, 'extensions/alternate');
	mkdirSync(legacy, { recursive: true });
	writeFileSync(
		join(legacy, 'package.json'),
		'{"name":"pi-extension-org","pi":{"extensions":["./index.ts"]}}',
	);
	writeFileSync(join(legacy, 'index.ts'), 'export default function legacy() {}');
	expect(verify(dir, '--verify-legacy')).toMatchObject({
		status: 1,
		output: expect.stringContaining('alternate'),
	});
});

it('迁移保留 settings 直接引用的旧入口，即使没有共享依赖', () => {
	const dir = fixture();
	const entry = join(dir, 'extensions/quit.ts');
	mkdirSync(join(dir, 'extensions'));
	copyFileSync(join(root, 'extensions/tui/quit/index.ts'), entry);
	const settings = join(dir, 'settings.json');
	const raw = '{"extensions":["./extensions/quit.ts"]}';
	writeFileSync(settings, raw);
	expect(run('migrate-to-package-layout.mjs', '--target', dir, '--yes')).toMatchObject({
		status: 1,
		output: expect.stringContaining('./extensions/quit.ts'),
	});
	expect(lstatSync(entry).isFile()).toBe(true);
	expect(readFileSync(settings, 'utf8')).toBe(raw);
});

it('体检拒绝与包内容不符的入口、加载标记和技能元数据', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'quit', '-o', dir).status).toBe(0);
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	Object.assign(catalog.items[0], { entry: null, loaded: false, skills: ['skills/missing'] });
	writeFileSync(path, JSON.stringify(catalog));
	const result = verify(dir);
	expect(result.status).toBe(1);
	for (const key of ['entry', 'loaded', 'skills']) expect(result.output).toContain(key);
});

it.each(['demo-catch-the-fox', 'DEMO:catch-the-fox'])(
	'选择名 %s 导出到 demo-catch-the-fox（冒号已退役，ADR-0151；旧名靠垫片）',
	(selected) => {
		const dir = fixture();
		expect(run('export-plugins.mjs', '--ext', selected, '-o', dir).status).toBe(0);
		expect(lstatSync(join(dir, namespace, 'demo-catch-the-fox')).isDirectory()).toBe(true);
		expect(verify(dir).status).toBe(0);
	},
);

it('导出拒绝非 semver 版本', () => {
	const dir = fixture();
	const skill = join(dir, 'skills/tooling/example');
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ piBundle: { namespace } }));
	writeFileSync(join(skill, 'SKILL.md'), '---\nname: example\nversion: not-a-version\n---\n');
	const result = runIn(dir, 'export-plugins.mjs', '--skill', 'example', '-o', join(dir, 'out'));
	expect(result.status).toBe(1);
	expect(result.output).toContain('SKILL.md');
});

it('体检拒绝与文件一致但非法的 manifest 版本', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'quit', '-o', dir).status).toBe(0);
	const unit = join(dir, namespace, 'quit');
	const manifest = join(unit, 'package.json');
	const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
	pkg.version = '01.2.3';
	writeFileSync(manifest, JSON.stringify(pkg));
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	const { sha256, bytes } = dirSha256(unit);
	Object.assign(catalog.items[0], { version: pkg.version, sha256, bytes });
	writeFileSync(path, JSON.stringify(catalog));
	expect(verify(dir)).toMatchObject({ status: 1, output: expect.stringContaining('非 semver') });
});

it('重复版本键阻断版本门禁与导出', () => {
	const dir = fixture();
	const skill = join(dir, 'skills/tooling/example');
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ piBundle: { namespace } }));
	writeFileSync(
		join(skill, 'SKILL.md'),
		'---\nname: example\ndescription: Example\nversion: 0.1.0\nversion: 1.0.0\n---\n',
	);
	const output = join(dir, 'out');
	for (const result of [
		runIn(dir, 'check-version-sources.mjs', '--error'),
		runIn(dir, 'export-plugins.mjs', '--skill', 'example', '-o', output),
	]) {
		expect(result.status).toBe(1);
		expect(result.output).toContain('SKILL.md');
	}
	expect(() => lstatSync(join(output, namespace))).toThrow(/ENOENT/);
});

it('体检对缺失或非法 catalog 返回失败', () => {
	const dir = fixture();
	const missing = run('check-distribution.mjs', '--verify-catalog', dir);
	expect(missing.output).toContain(dir);
	expect(run('check-distribution.mjs', '--verify-catalog', dir, '--report-only').status).toBe(0);
	expect(missing.status).toBe(1);
	expect(missing.output).toContain('catalog.json');
	mkdirSync(join(dir, namespace));
	writeFileSync(join(dir, namespace, 'catalog.json'), '{bad');
	expect(verify(dir).status).toBe(1);
});

it('体检复核包和技能的版本元数据，并检测执行位漂移', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'uv', '--skill', 'e2e-test', '-o', dir).status).toBe(
		0,
	);
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	catalog.items.find(({ id }: { id: string }) => id === 'uv').versionSource = 'frontmatter';
	catalog.items.find(({ id }: { id: string }) => id === 'skill-e2e-test').version = '9.9.9';
	writeFileSync(path, JSON.stringify(catalog));
	const versions = verify(dir);
	expect(versions.status).toBe(1);
	expect(versions.output).toContain('uv: catalog version/versionSource');
	expect(versions.output).toContain('skill-e2e-test: catalog version/versionSource');
	chmodSync(join(dir, namespace, 'uv/shims/pip'), 0o644);
	const shim = verify(dir);
	expect(shim.status).toBe(1);
	expect(shim.output).toContain('uv: 目录内容或执行权限');
});

it('检查托管库副本的实际存在和内容', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'todos', '-o', dir).status).toBe(0);
	expect(verify(dir).status).toBe(0);
	rmSync(join(dir, namespace, 'todos/node_modules/@zenone/pi-logger'), { recursive: true });
	const result = verify(dir);
	expect(result.status).toBe(1);
	expect(result.output).toContain('drift');
	expect(result.output).toContain('pi-logger');
});

it('混合同名扩展和技能，且 --all 包含技能', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'uv', '--skill', 'uv', '-o', dir).status).toBe(0);
	const catalog = JSON.parse(readFileSync(join(dir, namespace, 'catalog.json'), 'utf8'));
	expect(catalog.items.map(({ id }: { id: string }) => id)).toEqual(['skill-uv', 'uv']);
	const all = run('export-plugins.mjs', '--all', '-o', join(dir, 'new-export'), '--dry-run');
	expect(all.status).toBe(0);
	expect(all.output).toContain('skill-e2e-test@');
});

it('org 在岗依赖必须随包存在，体检读取 runtimeRequires', () => {
	const dir = fixture();
	const missing = run('export-plugins.mjs', '--ext', 'org', '-o', dir);
	expect(missing.status).toBe(1);
	expect(missing.output).toContain('@zenone/pi-control');
	expect(run('export-plugins.mjs', '--ext', 'org', '--ext', 'control', '-o', dir).status).toBe(0);
	expect(verify(dir, '--verify-deps').status).toBe(0);
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	expect(catalog.items.find(({ id }: { id: string }) => id === 'org').runtimeRequires).toEqual([
		'@zenone/pi-control',
	]);
	catalog.items = catalog.items.filter(({ id }: { id: string }) => id !== 'control');
	writeFileSync(path, JSON.stringify(catalog));
	expect(verify(dir, '--verify-deps').output).toContain('@zenone/pi-control');
	expect(verify(dir, '--verify-deps').status).toBe(1);
});

it('体检从盘上 manifest 复核 catalog 漏记的硬依赖', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'org', '--ext', 'control', '-o', dir).status).toBe(0);
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	catalog.items = catalog.items.filter(({ id }: { id: string }) => id === 'org');
	catalog.items[0].runtimeRequires = [];
	writeFileSync(path, JSON.stringify(catalog));
	rmSync(join(dir, namespace, 'control'), { recursive: true });
	const result = verify(dir, '--verify-deps');
	expect(result.status).toBe(1);
	expect(result.output).toContain('catalog');
	expect(result.output).toContain('org: 硬依赖 @zenone/pi-control');
});

it.each([false, true])('迁移和体检都点名旧技能（符号链接：%s）', (linked) => {
	const dir = fixture();
	const skill = join(dir, 'skills/pi-logger/SKILL.md');
	mkdirSync(join(dir, 'skills/pi-logger'), { recursive: true });
	const source = join(root, 'extensions/meta/pi-logger/skills/pi-logger/SKILL.md');
	if (linked) symlinkSync(source, skill);
	else copyFileSync(source, skill);
	const migrated = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
	expect(migrated.status).toBe(1);
	expect(migrated.output).toContain('skills/pi-logger');
	const checked = verify(dir, '--verify-legacy');
	expect(checked.status).toBe(1);
	expect(checked.output).toContain('pi-logger');
});

it('导出不覆盖已有安装，体检接受 Pi 写入的无 ./ 相对路径', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'quit', '--ext', 'notify', '-o', dir).status).toBe(0);
	writeFileSync(
		join(dir, 'settings.json'),
		JSON.stringify({ packages: [`${namespace}/quit`, join(dir, namespace, 'notify')] }),
	);
	expect(verify(dir, '--verify').status).toBe(0);
	const rejected = run('export-plugins.mjs', '--ext', 'quit', '-o', dir);
	expect(rejected.status).toBe(1);
	expect(rejected.output).toContain('拒绝向已安装目标导出');
	expect(verify(dir, '--verify').status).toBe(0);
});

it('重导出不会剪掉被其他 agent 目录登记的包', () => {
	const dir = fixture();
	const agent = fixture();
	expect(run('export-plugins.mjs', '--ext', 'quit', '--ext', 'notify', '-o', dir).status).toBe(0);
	const unit = join(dir, namespace, 'notify');
	writeFileSync(join(agent, 'settings.json'), JSON.stringify({ packages: [unit] }));
	const catalog = join(dir, namespace, 'catalog.json');
	const original = readFileSync(catalog, 'utf8');
	expect(run('export-plugins.mjs', '--ext', 'quit', '-o', dir)).toMatchObject({
		status: 1,
		output: expect.stringContaining('拒绝覆盖已有取件目录'),
	});
	expect(readFileSync(catalog, 'utf8')).toBe(original);
	expect(lstatSync(join(unit, 'index.ts')).isFile()).toBe(true);
});

it.each(['link', 'unscoped-link', 'file'])('迁移不删除仍被保留的 %s 引用的旧扩展', (kind) => {
	const dir = fixture();
	const unit = join(dir, 'extensions/pi-config');
	mkdirSync(join(dir, 'extensions'));
	cpSync(join(root, 'extensions/meta/pi-config'), unit, { recursive: true });
	if (kind === 'link') {
		mkdirSync(join(dir, 'node_modules/@zenone'), { recursive: true });
		symlinkSync('../../extensions/pi-config', join(dir, 'node_modules/@zenone/alternate'));
	} else if (kind === 'unscoped-link') {
		mkdirSync(join(dir, 'node_modules'));
		symlinkSync('../extensions/pi-config', join(dir, 'node_modules/alternate'));
	} else {
		writeFileSync(
			join(dir, 'package.json'),
			'{"dependencies":{"alternate":"file:./extensions/pi-config"}}',
		);
	}
	expect(run('migrate-to-package-layout.mjs', '--target', dir, '--yes')).toMatchObject({
		status: 1,
		output: expect.stringContaining('保留仍被引用的旧资产'),
	});
	expect(lstatSync(join(unit, 'index.ts')).isFile()).toBe(true);
});

it.each(['-extensions/pi-config/index.ts', '!**/pi-config/index.ts'])(
	'拒绝丢弃禁用规则 %s',
	(rule) => {
		const dir = fixture();
		const unit = join(dir, 'extensions/pi-config');
		mkdirSync(join(dir, 'extensions'));
		cpSync(join(root, 'extensions/meta/pi-config'), unit, { recursive: true });
		const settings = join(dir, 'settings.json');
		const raw = JSON.stringify({ extensions: [rule] });
		writeFileSync(settings, raw);
		expect(run('migrate-to-package-layout.mjs', '--target', dir, '--yes')).toMatchObject({
			status: 1,
			output: expect.stringContaining(rule),
		});
		expect(readFileSync(settings, 'utf8')).toBe(raw);
		expect(lstatSync(join(unit, 'index.ts')).isFile()).toBe(true);
	},
);

it('从落盘源码发现未列入 catalog 的传递共享库缺失', () => {
	const dir = fixture();
	expect(run('export-plugins.mjs', '--ext', 'todos', '-o', dir).status).toBe(0);
	const path = join(dir, namespace, 'catalog.json');
	const catalog = JSON.parse(readFileSync(path, 'utf8'));
	const item = catalog.items[0];
	const unit = join(dir, namespace, 'todos');
	delete item.libraries['@zenone/pi-state'];
	rmSync(join(unit, 'node_modules/@zenone/pi-state'), { recursive: true });
	const { sha256, bytes } = dirSha256(unit);
	Object.assign(item, { sha256, bytes });
	writeFileSync(path, JSON.stringify(catalog));
	expect(verify(dir)).toMatchObject({
		status: 1,
		output: expect.stringContaining('缺少包内共享库 @zenone/pi-state'),
	});
});

it('导出前拒绝缺失或不合规的 README', () => {
	const dir = fixture();
	const unit = join(dir, 'extensions/auto/sample');
	mkdirSync(unit, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ piBundle: { namespace } }));
	writeFileSync(join(unit, 'package.json'), JSON.stringify({ name: 'sample', version: '0.1.0' }));
	const output = join(dir, 'out');
	expect(runIn(dir, 'export-plugins.mjs', '--all', '-o', output).output).toContain(
		'缺 README.md',
	);
	writeFileSync(join(unit, 'README.md'), '# Sample');
	const invalid = runIn(dir, 'export-plugins.mjs', '--ext', 'sample', '-o', output);
	expect(invalid.status).toBe(1);
	expect(invalid.output).toContain('缺定位行');
	expect(() => lstatSync(output)).toThrow(/ENOENT/);
});

it('迁移拒绝未知参数和无显式目标的 --yes，默认目录不变', () => {
	const home = fixture();
	const extensions = join(home, '.pi/agent/extensions');
	mkdirSync(extensions, { recursive: true });
	const old = join(extensions, 'quit.ts');
	copyFileSync(join(root, 'extensions/tui/quit/index.ts'), old);
	for (const [args, message] of [
		[['--bogus', fixture(), '--yes'], '未知参数'],
		[['--yes'], '必须显式指定 --target'],
	] as const) {
		const result = spawnSync(
			process.execPath,
			['scripts/migrate-to-package-layout.mjs', ...args],
			{
				cwd: root,
				encoding: 'utf8',
				env: { ...process.env, HOME: home, USERPROFILE: home },
			},
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(message);
		expect(lstatSync(old).isFile()).toBe(true);
	}
});

it('迁移点名并保留悬空的 file: 依赖和 @zenone 链接', () => {
	const dir = fixture();
	const links = join(dir, 'node_modules/@zenone');
	mkdirSync(links, { recursive: true });
	const link = join(links, 'pi-edit');
	symlinkSync(join(dir, 'removed-source'), link);
	const pkg = join(dir, 'package.json');
	const raw = '{"dependencies":{"@zenone/pi-edit":"file:./removed-source"}}';
	writeFileSync(pkg, raw);
	const result = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
	expect(result.status).toBe(1);
	expect(result.output).toContain('dependencies.@zenone/pi-edit');
	expect(result.output).toContain('node_modules/@zenone/pi-edit');
	expect(readFileSync(pkg, 'utf8')).toBe(raw);
	expect(lstatSync(link).isSymbolicLink()).toBe(true);
});

it('迁移将已确认归属的旧目录连同本地修改移入可恢复备份', () => {
	const dir = fixture();
	const legacy = join(dir, 'extensions/pi-config');
	mkdirSync(join(dir, 'extensions'));
	cpSync(join(root, 'extensions/meta/pi-config'), legacy, { recursive: true });
	const local = readFileSync(join(legacy, 'index.ts'), 'utf8') + '\n// local customization\n';
	writeFileSync(join(legacy, 'index.ts'), local);
	writeFileSync(join(legacy, 'notes.txt'), 'local notes');
	const result = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
	expect(result.status, result.output).toBe(0);
	const backup = result.output.match(/旧扩展备份（可手动恢复）：(.+)/)?.[1];
	expect(backup).toBeTruthy();
	expect(readFileSync(join(backup!, 'pi-config/index.ts'), 'utf8')).toBe(local);
	expect(readFileSync(join(backup!, 'pi-config/notes.txt'), 'utf8')).toBe('local notes');
	expect(() => lstatSync(legacy)).toThrow(/ENOENT/);
});

it.each(['-extensions/quit/index.ts', '-extensions/quit.ts'])(
	'迁移逐一检查旧入口规则 %s',
	(rule) => {
		const dir = fixture();
		const legacy = join(dir, 'extensions/quit');
		mkdirSync(join(dir, 'extensions'));
		cpSync(join(root, 'extensions/tui/quit'), legacy, { recursive: true });
		copyFileSync(join(legacy, 'index.ts'), join(dir, 'extensions/quit.ts'));
		writeFileSync(join(dir, 'settings.json'), JSON.stringify({ extensions: [rule] }));
		const result = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
		expect(result).toMatchObject({ status: 1, output: expect.stringContaining(rule) });
		expect(lstatSync(legacy).isDirectory()).toBe(true);
		expect(lstatSync(join(dir, 'extensions/quit.ts')).isFile()).toBe(true);
	},
);

it('体检报告所有依赖字段和悬空的 @zenone 目录链接', () => {
	const dir = fixture();
	mkdirSync(join(dir, 'node_modules'));
	symlinkSync(join(dir, 'missing'), join(dir, 'node_modules/@zenone'));
	writeFileSync(
		join(dir, 'package.json'),
		JSON.stringify({
			optionalDependencies: { optional: 'file:./missing' },
			peerDependencies: { peer: 'file:./missing' },
		}),
	);
	const result = verify(dir, '--verify-legacy');
	expect(result.status).toBe(1);
	for (const item of [
		'optionalDependencies.optional',
		'peerDependencies.peer',
		'旧 @zenone 符号链接目录',
	])
		expect(result.output).toContain(item);
});

it('拒绝将真实 checkout 的 Git 失败写成来源不明的产物', () => {
	const dir = fixture();
	const result = spawnSync(
		process.execPath,
		['scripts/export-plugins.mjs', '--ext', 'quit', '-o', dir],
		{
			cwd: root,
			encoding: 'utf8',
			env: { ...process.env, GIT_DIR: join(dir, 'missing') },
		},
	);
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('无法读取分发来源的 Git 状态（git rev-parse）');
	expect(() => lstatSync(join(dir, namespace))).toThrow(/ENOENT/);
});

it('旧版 org 有匹配的入口内容时可迁移', () => {
	const dir = fixture();
	const legacy = join(dir, 'extensions/org');
	mkdirSync(legacy, { recursive: true });
	writeFileSync(
		join(legacy, 'package.json'),
		JSON.stringify({
			name: 'pi-extension-org',
			version: '0.1.0',
			private: true,
			pi: { extensions: ['./index.ts'] },
		}),
	);
	copyFileSync(join(root, 'extensions/auto/org/index.ts'), join(legacy, 'index.ts'));
	expect(run('migrate-to-package-layout.mjs', '--target', dir, '--yes').status).toBe(0);
	expect(() => lstatSync(legacy)).toThrow(/ENOENT/);
});

it('迁移只清除确认归属的旧依赖，不接管外部同名资产', () => {
	const dir = fixture();
	const links = join(dir, 'node_modules/@zenone');
	mkdirSync(links, { recursive: true });
	mkdirSync(join(dir, 'extensions/todos'), { recursive: true });
	mkdirSync(join(dir, 'external'));
	const ours = join(root, 'extensions/accuracy/edit');
	symlinkSync(ours, join(links, 'pi-edit'));
	symlinkSync(join(dir, 'external'), join(links, 'pi-todos'));
	const packagePath = join(dir, 'package.json');
	writeFileSync(
		packagePath,
		JSON.stringify({
			dependencies: {
				'@zenone/pi-edit': `file:${ours}`,
				'@zenone/pi-todos': 'file:./external',
			},
		}),
	);
	const result = run('migrate-to-package-layout.mjs', '--target', dir, '--yes');
	expect(result.status).toBe(1);
	expect(result.output).toContain('保留无法确认归属');
	expect(JSON.parse(readFileSync(packagePath, 'utf8')).dependencies).toEqual({
		'@zenone/pi-todos': 'file:./external',
	});
	expect(lstatSync(join(links, 'pi-todos')).isSymbolicLink()).toBe(true);
	expect(lstatSync(join(dir, 'extensions/todos')).isDirectory()).toBe(true);
	expect(() => lstatSync(join(links, 'pi-edit'))).toThrow(/ENOENT/);
});

it('包布局写入前拒绝同名的平铺扩展副本（C12 双加载）', () => {
	const dir = fixture();
	expect(sync(dir, '--ext', 'pi-config').status).toBe(0);
	const pkg = sync(dir, '--ext', 'pi-config', '--layout', 'package');
	expect(pkg.status).not.toBe(0);
	expect(pkg.output).toMatch(/同名旧布局扩展/);
	expect(pkg.output).toMatch(/pi-config/);
}, 180_000);

it('包布局写入前拒绝同名的平铺技能副本（C12 双加载）', () => {
	const dir = fixture();
	expect(sync(dir, '--skill', 'uv').status).toBe(0);
	const pkg = sync(dir, '--skill', 'uv', '--layout', 'package');
	expect(pkg.status).not.toBe(0);
	expect(pkg.output).toMatch(/同名旧布局技能/);
	expect(pkg.output).toMatch(/uv/);
}, 180_000);
