/**
 * 资源发现的「三源合并」（SPEC-0002 C14）
 *
 * 为什么测：迁移到自包含包布局后，扩展不再躺在 `extensions/` 目录里，而是由
 * `settings.json` 的 `packages[]` 以**本地相对路径**声明。旧的发现逻辑只解析 `npm:`
 * 前缀条目，本地路径包被整段跳过——症状不是报错，而是「资源树里插件全没了」。
 *
 * 这里钉住四件事：
 *   ① 同一 target 的平铺布局与内容等价的包布局，显示同一份清单；
 *   ② `packages[]` 的相对路径按 **settings 文件所在目录**解析（不是 cwd、不是 agent 目录）；
 *   ③ `{ source }` 对象形态与裸字符串形态等价（pi 两种都收）；
 *   ④ 同一 id 在目录与包两处并存时只显示一次（避免迁移期重复计数）。
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanResources } from '../../../extensions/context/resources-tree/scanner.js';
import { renderResourceGroups } from '../../../extensions/context/resources-tree/header.js';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';

interface Fixture {
	root: string;
	userDir: string;
	projectDir: string;
	agentsDir: string;
	npmRoot: string;
}

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), 'rt-scanner-'));
	const userDir = join(root, 'agent');
	const projectDir = join(root, 'proj', '.pi');
	const agentsDir = join(root, 'agents');
	const npmRoot = join(userDir, 'npm', 'node_modules');
	mkdirSync(userDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentsDir, { recursive: true });
	mkdirSync(npmRoot, { recursive: true });
	return { root, userDir, projectDir, agentsDir, npmRoot };
}

function write(path: string, content = ''): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, content);
}

/** 自包含单元：`<namespace>/<id>/{package.json,index.ts}`（纯技能单元无 index.ts、`pi.extensions` 为空） */
function selfContainedUnit(nsDir: string, id: string, extra: { skill?: string } = {}): void {
	const hasExtension = !extra.skill || id !== extra.skill;
	write(
		join(nsDir, id, 'package.json'),
		JSON.stringify({
			name: `@zenone/${id}`,
			version: '1.0.0',
			pi: { extensions: hasExtension ? ['./index.ts'] : [] },
		}),
	);
	if (hasExtension) write(join(nsDir, id, 'index.ts'), 'export default () => {};\n');
	if (extra.skill) write(join(nsDir, id, 'skills', extra.skill, 'SKILL.md'), '# s\n');
}

function settings(dir: string, packages: unknown[]): void {
	write(join(dir, 'settings.json'), JSON.stringify({ packages }));
}

describe('scanResources 三源合并', () => {
	it('平铺布局与包布局显示同一份清单', () => {
		const flat = fixture();
		write(join(flat.userDir, 'extensions', 'alpha', 'index.ts'));
		write(join(flat.userDir, 'extensions', 'beta', 'index.ts'));
		write(join(flat.userDir, 'skills', 'gamma', 'SKILL.md'), '# g\n');
		const flatResult = scanResources(flat);

		const pkg = fixture();
		const ns = join(pkg.userDir, 'nano-pi-agent-creator');
		selfContainedUnit(ns, 'alpha');
		selfContainedUnit(ns, 'beta');
		selfContainedUnit(ns, 'gamma', { skill: 'gamma' });
		settings(pkg.userDir, [
			'./nano-pi-agent-creator/alpha',
			'./nano-pi-agent-creator/beta',
			'./nano-pi-agent-creator/gamma',
		]);
		const pkgResult = scanResources(pkg);

		const names = (r: ReturnType<typeof scanResources>) => ({
			ext: r.extensions.map((i) => i.name).sort(),
			skill: r.skills.map((i) => i.name).sort(),
		});
		expect(names(pkgResult)).toEqual(names(flatResult));
		expect(names(flatResult)).toEqual({ ext: ['alpha', 'beta'], skill: ['gamma'] });
	});

	it('相对路径按 settings 文件所在目录解析，而不是 cwd 或 agent 目录', () => {
		const f = fixture();
		// 包放在项目的 .pi/ 下，settings 也在项目的 .pi/ —— 只有按 settings 目录解析才找得到
		selfContainedUnit(join(f.projectDir, 'vendor'), 'delta');
		settings(f.projectDir, [{ source: './vendor/delta' }]);

		const result = scanResources(f);
		expect(result.extensions.map((i) => i.name)).toEqual(['delta']);
		expect(result.extensions[0].path).toBe(join(f.projectDir, 'vendor', 'delta', 'index.ts'));
	});

	it('{ source } 对象与裸字符串等价', () => {
		const asString = fixture();
		selfContainedUnit(join(asString.userDir, 'ns'), 'eps');
		settings(asString.userDir, ['./ns/eps']);

		const asObject = fixture();
		selfContainedUnit(join(asObject.userDir, 'ns'), 'eps');
		settings(asObject.userDir, [{ source: './ns/eps' }]);

		// 两个 fixture 的临时根不同，来源标签必然不同——只比对单元身份
		const ids = (r: ReturnType<typeof scanResources>) =>
			r.extensions.map((i) => [i.name, i.type]);
		expect(ids(scanResources(asObject))).toEqual(ids(scanResources(asString)));
	});

	it('同一 id 在目录与包两处并存时只出现一次（目录形态优先）', () => {
		const f = fixture();
		write(join(f.userDir, 'extensions', 'zeta', 'index.ts'));
		selfContainedUnit(join(f.userDir, 'ns'), 'zeta');
		settings(f.userDir, ['./ns/zeta']);

		const ext = scanResources(f).extensions.filter((i) => i.name === 'zeta');
		expect(ext).toHaveLength(1);
		expect(ext[0].path).toBe(join(f.userDir, 'extensions', 'zeta', 'index.ts'));
	});

	it('npm: 包行为不变：带不带 @version 都能解析到目录', () => {
		const f = fixture();
		write(join(f.npmRoot, 'pi-tools', 'alpha.ts'));
		write(join(f.npmRoot, 'pi-tools', 'index.ts'));
		write(join(f.npmRoot, 'pi-tools', 'types.ts'));
		settings(f.userDir, ['npm:pi-tools@1.2.3', 'npm:pi-tools']);

		const ext = scanResources(f).extensions;
		// index/types 被跳过，且两条声明指向同一目录 → 只计一次
		expect(ext.map((i) => i.name)).toEqual(['alpha']);
	});

	it('scoped 包的版本号被剥掉（npm:@scope/pkg@1.0.0）', () => {
		const f = fixture();
		write(join(f.npmRoot, '@zenone', 'pi-config', 'api.ts'));
		settings(f.userDir, ['npm:@zenone/pi-config@0.1.0']);

		expect(scanResources(f).extensions.map((i) => i.name)).toEqual(['api']);
	});

	it('file:// 形态的本地声明被解析（不是当成远程源丢掉）', () => {
		const f = fixture();
		selfContainedUnit(join(f.root, 'vendor'), 'delta');
		settings(f.userDir, [`file://${join(f.root, 'vendor', 'delta')}`]);

		const ext = scanResources(f).extensions;
		expect(ext.map((i) => i.name)).toEqual(['delta']);
		expect(ext[0].path).toBe(join(f.root, 'vendor', 'delta', 'index.ts'));
	});

	it('同一命名空间下的多个单元共用一个来源标签（启动头不按单元膨胀）', () => {
		const f = fixture();
		const ns = join(f.userDir, 'nano-pi-agent-creator');
		for (const id of ['a1', 'a2', 'a3']) selfContainedUnit(ns, id);
		settings(f.userDir, [
			'./nano-pi-agent-creator/a1',
			'./nano-pi-agent-creator/a2',
			'./nano-pi-agent-creator/a3',
		]);

		const labels = new Set(scanResources(f).extensions.map((i) => i.sourceLabel));
		expect(labels.size).toBe(1);
		expect([...labels][0]).toContain('nano-pi-agent-creator');
	});

	it('git:/https: 等非本地源被跳过而不是当成相对路径', () => {
		const f = fixture();
		settings(f.userDir, ['git:github.com/x/y', 'https://github.com/x/y', 'npm:missing-pkg']);
		expect(scanResources(f).extensions).toEqual([]);
	});
});
describe('renderResourceGroups 在两种布局下渲染同一份清单', () => {
	const theme = () => makeMockTheme() as unknown as Parameters<typeof renderResourceGroups>[1];

	it('平铺与包布局的渲染输出逐行一致', () => {
		const flat = fixture();
		write(join(flat.userDir, 'extensions', 'alpha', 'index.ts'));
		write(join(flat.userDir, 'skills', 'gamma', 'SKILL.md'), '# g\n');
		write(join(flat.userDir, 'themes', 'night.json'), '{}');

		const pkg = fixture();
		const ns = join(pkg.userDir, 'nano-pi-agent-creator');
		selfContainedUnit(ns, 'alpha');
		selfContainedUnit(ns, 'gamma', { skill: 'gamma' });
		write(join(ns, 'gamma', 'themes', 'night.json'), '{}');
		settings(pkg.userDir, ['./nano-pi-agent-creator/alpha', './nano-pi-agent-creator/gamma']);

		// 清单内容必须一致（名称 + 分组名）；来源标签**故意不同**——包布局要显示单元装在哪，
		// 这正是观察面该给的 provenance，所以只比对「资源名」。
		const names = (lines: string[]) =>
			lines
				.map(stripAnsi)
				.map((l) => l.split('→').pop()!.trim())
				.filter(Boolean);
		expect(names(renderResourceGroups(scanResources(pkg), theme()))).toEqual(
			names(renderResourceGroups(scanResources(flat), theme())),
		);
		expect(names(renderResourceGroups(scanResources(pkg), theme()))).toEqual([
			'[Skills]',
			'gamma',
			'[Extensions]',
			'alpha',
			'[Themes]',
			'night',
		]);
	});
});
