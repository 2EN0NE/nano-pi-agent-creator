/**
 * 注册表与渲染（ADR-0115 D2）：同版本只发一次、父 → 子排序、技能受门控。
 */
import { describe, expect, it } from 'vitest';
import {
	reminder,
	sentKey,
} from '../../../../extensions/context/project-subpath-context/injection';
import { Registry } from '../../../../extensions/context/project-subpath-context/registry';
import type { Discovery } from '../../../../extensions/context/project-subpath-context/registry';

const ROOT = '/proj';

function instruction(directory: string, content = 'rule', version = 1) {
	return {
		path: `${directory}/AGENTS.md`,
		directory,
		content,
		mtimeMs: version * 1000,
		size: content.length,
	};
}

function discovery(partial: Partial<Discovery> = {}): Discovery {
	return {
		root: ROOT,
		file: `${ROOT}/a.ts`,
		directories: [],
		instructions: [],
		skills: new Map(),
		...partial,
	};
}

describe('Registry.apply', () => {
	it('累积不同目录的指令', () => {
		const registry = new Registry();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);
		registry.apply(
			discovery({ directories: ['/proj/lib'], instructions: [instruction('/proj/lib')] }),
		);
		expect(registry.instructions.size).toBe(2);
	});

	it('在某目录重新发现不到文件时移除旧指令（文件被删）', () => {
		const registry = new Registry();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);
		registry.apply(discovery({ directories: ['/proj/app'], instructions: [] }));
		expect(registry.instructions.size).toBe(0);
	});

	it('技能按目录整体替换', () => {
		const registry = new Registry();
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				skills: new Map([
					[
						'/proj/app',
						[
							{
								name: 'a',
								description: 'd',
								filePath: '/proj/app/.agents/skills/a/SKILL.md',
								mtimeMs: 1000,
								size: 10,
							},
						],
					],
				]),
			}),
		);
		registry.apply(discovery({ directories: ['/proj/app'], skills: new Map() }));
		expect(registry.counts().skills).toBe(0);
	});

	it('记录访问过的文件数', () => {
		const registry = new Registry();
		registry.apply(discovery({ file: '/proj/a.ts' }));
		registry.apply(discovery({ file: '/proj/b.ts' }));
		expect(registry.counts().files).toBe(2);
	});
});

describe('reminder', () => {
	it('无内容时返回 undefined', () => {
		expect(reminder(new Registry(), new Set(), { includeSkills: true })).toBeUndefined();
	});

	it('同版本只发一次，mtime/size 变化后重发', () => {
		const registry = new Registry();
		const sent = new Set<string>();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);

		const first = reminder(registry, sent, { includeSkills: true });
		expect(first?.instructions).toBe(1);
		expect(reminder(registry, sent, { includeSkills: true })).toBeUndefined();

		registry.apply(
			discovery({
				directories: ['/proj/app'],
				instructions: [instruction('/proj/app', 'rule2', 2)],
			}),
		);
		const second = reminder(registry, sent, { includeSkills: true });
		expect(second?.instructions).toBe(1);
		expect(second?.text).toContain('rule2');
	});

	it('父 → 子排序，且携带 cwd 相对路径与作用域', () => {
		const registry = new Registry();
		registry.apply(
			discovery({
				directories: ['/proj/app', '/proj/app/deep'],
				instructions: [
					instruction('/proj/app/deep', 'deep'),
					instruction('/proj/app', 'shallow'),
				],
			}),
		);
		const text = reminder(registry, new Set(), { includeSkills: true })?.text ?? '';
		expect(text.indexOf('path="app/AGENTS.md"')).toBeLessThan(
			text.indexOf('path="app/deep/AGENTS.md"'),
		);
		expect(text).toContain('scope="app/deep/**"');
		expect(text.startsWith('<system-reminder type="directory-instructions">')).toBe(true);
	});

	it('XML 属性里的特殊字符被转义', () => {
		const registry = new Registry();
		registry.apply(
			discovery({
				directories: ['/proj/we&ird'],
				instructions: [instruction('/proj/we&ird', 'x')],
			}),
		);
		const text = reminder(registry, new Set(), { includeSkills: true })?.text ?? '';
		expect(text).toContain('path="we&amp;ird/AGENTS.md"');
	});

	it('includeSkills=false 时不渲染后代技能，也不把它们标记为已发', () => {
		const registry = new Registry();
		const sent = new Set<string>();
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				instructions: [instruction('/proj/app')],
				skills: new Map([
					[
						'/proj/app',
						[
							{
								name: 'sk',
								description: 'desc',
								filePath: '/proj/app/.agents/skills/sk/SKILL.md',
								mtimeMs: 1000,
								size: 10,
							},
						],
					],
				]),
			}),
		);
		const gated = reminder(registry, sent, { includeSkills: false });
		expect(gated?.text).not.toContain('available_skills');
		// 指令照常登记（它确实发出去了）；**技能**不得被标记，否则解除门控后永远不再发。
		expect(sent.has(sentKey('/proj/app/AGENTS.md', 1000, 4))).toBe(true);
		expect(sent.has(sentKey('/proj/app/.agents/skills/sk/SKILL.md', 1000, 10))).toBe(false);

		const allowed = reminder(registry, sent, { includeSkills: true });
		expect(allowed?.skills).toBe(1);
		expect(allowed?.text).toContain('<location>app/.agents/skills/sk/SKILL.md</location>');
	});

	it('已发出的技能不会重复渲染', () => {
		const registry = new Registry();
		const sent = new Set<string>();
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				instructions: [instruction('/proj/app')],
				skills: new Map([
					[
						'/proj/app',
						[
							{
								name: 'sk',
								description: 'desc',
								filePath: '/proj/app/.agents/skills/sk/SKILL.md',
								mtimeMs: 1000,
								size: 10,
							},
						],
					],
				]),
			}),
		);
		reminder(registry, sent, { includeSkills: true });
		expect(reminder(registry, sent, { includeSkills: true })).toBeUndefined();
	});

	it('SKILL.md 版本变化后描述会重发（与指令同一判据）', () => {
		const registry = new Registry();
		const sent = new Set<string>();
		const skills = (version: number) =>
			new Map([
				[
					'/proj/app',
					[
						{
							name: 'sk',
							description: `desc-${version}`,
							filePath: '/proj/app/.agents/skills/sk/SKILL.md',
							mtimeMs: version * 1000,
							size: 10,
						},
					],
				],
			]);

		registry.apply(discovery({ directories: ['/proj/app'], skills: skills(1) }));
		expect(reminder(registry, sent, { includeSkills: true })?.text).toContain('desc-1');
		expect(reminder(registry, sent, { includeSkills: true })).toBeUndefined();

		registry.apply(discovery({ directories: ['/proj/app'], skills: skills(2) }));
		expect(reminder(registry, sent, { includeSkills: true })?.text).toContain('desc-2');
	});
});

describe('sentKey', () => {
	it('同路径不同版本是不同的键', () => {
		expect(sentKey('/a', 1, 2)).not.toBe(sentKey('/a', 1, 3));
	});
});
