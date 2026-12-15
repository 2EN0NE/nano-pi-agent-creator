/**
 * 插件自带资源发现（ADR-0164）的自测。
 *
 * 只认 `pi.skills` / `pi.prompts` 声明，**不**回退目录约定：否则运行期贡献式扩展
 * （如 org）本应只在岗可见的技能会被装到全局。
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	listBundledPrompts,
	listBundledSkills,
	readBundledDeclarations,
} from '../../../scripts/lib/bundled-resources.mjs';

function makeExt(pkg: unknown, files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), 'bundled-resources-'));
	writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(join(dir, name, '..'), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

const skill = '---\nname: demo\ndescription: demo\n---\nbody\n';
const prompt = '---\ndescription: demo\n---\nhi\n';

describe('插件自带资源发现', () => {
	it('未声明时返回空：不按 skills/、prompts/ 目录约定发现', () => {
		const dir = makeExt(
			{ name: 'demo', version: '1.0.0', pi: { extensions: ['./index.ts'] } },
			{ 'skills/demo/SKILL.md': skill, 'prompts/demo-cmd.md': prompt },
		);
		expect(listBundledSkills(dir)).toEqual([]);
		expect(listBundledPrompts(dir)).toEqual([]);
		expect(readBundledDeclarations(dir)).toEqual({});
	});

	it('显式空数组 = 本插件不提供内嵌资源', () => {
		const dir = makeExt(
			{ name: 'demo', pi: { extensions: ['./index.ts'], skills: [], prompts: [] } },
			{ 'skills/demo/SKILL.md': skill, 'prompts/demo-cmd.md': prompt },
		);
		expect(listBundledSkills(dir)).toEqual([]);
		expect(listBundledPrompts(dir)).toEqual([]);
	});

	it('声明优先：只取声明路径，不并入 skills/ 约定目录', () => {
		const dir = makeExt(
			{ name: 'demo', pi: { skills: ['./resources/skills'] } },
			{
				'resources/skills/declared/SKILL.md': skill,
				'skills/conventional/SKILL.md': skill,
			},
		);
		expect(listBundledSkills(dir).map((s) => s.name)).toEqual(['declared']);
	});

	it('支持 glob 声明', () => {
		const dir = makeExt(
			{ name: 'demo', pi: { prompts: ['./extra/*.md'] } },
			{ 'extra/one.md': prompt, 'extra/nested/two.md': prompt },
		);
		expect(listBundledPrompts(dir).map((p) => p.name)).toEqual(['one.md']);
	});

	it('声明的路径不存在时返回空（由门禁报 resources-declared-empty）', () => {
		const dir = makeExt({ name: 'demo', pi: { prompts: ['./nope'] } }, {});
		expect(listBundledPrompts(dir)).toEqual([]);
	});

	it('声明不是字符串数组时抛错', () => {
		const dir = makeExt({ name: 'demo', pi: { skills: './skills' } }, {});
		expect(() => readBundledDeclarations(dir)).toThrow(/pi\.skills 必须是字符串数组/);
	});

	it('package.json 不是合法 JSON 时带路径抛错（不静默当作未声明）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'bundled-resources-bad-'));
		writeFileSync(join(dir, 'package.json'), '{ "name": "demo", ');
		expect(() => readBundledDeclarations(dir)).toThrow(/package\.json/);
		expect(() => listBundledSkills(dir)).toThrow(/package\.json/);
	});

	it('缺 package.json（单文件扩展形态）→ {}', () => {
		const dir = mkdtempSync(join(tmpdir(), 'bundled-resources-none-'));
		expect(readBundledDeclarations(dir)).toEqual({});
	});

	it('重叠声明按解析后的路径去重（不返回同一资源两次）', () => {
		const dir = makeExt(
			{
				name: 'demo',
				pi: {
					skills: ['./skills', './skills/*'],
					prompts: ['./prompts', './prompts/*.md'],
				},
			},
			{ 'skills/demo/SKILL.md': skill, 'prompts/demo-cmd.md': prompt },
		);
		expect(listBundledSkills(dir).map((s) => s.name)).toEqual(['demo']);
		expect(listBundledPrompts(dir).map((p) => p.name)).toEqual(['demo-cmd.md']);
	});

	it('声明逃出单元目录（../ 或绝对路径）时抛错', () => {
		for (const bad of ['../shared', 'skills/../../shared', '/abs/skills']) {
			const dir = makeExt({ name: 'demo', pi: { skills: [bad] } }, {});
			expect(() => readBundledDeclarations(dir)).toThrow(/单元内相对路径/);
		}
	});

	it('stat 非 ENOENT 错误不吞：路径穿过文件（ENOTDIR）时抛错', () => {
		const dir = makeExt(
			{ name: 'demo', pi: { prompts: ['./prompts/one.md/sub'] } },
			{ 'prompts/one.md': prompt },
		);
		expect(() => listBundledPrompts(dir)).toThrow(/ENOTDIR/);
	});
});
