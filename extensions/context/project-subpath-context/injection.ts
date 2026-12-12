/**
 * 渲染：把注册表里**还没发过**的条目拼成一段 system-reminder（ADR-0115 D2）。
 *
 * 关键性质：同一文件版本（路径+mtime+size）一生只发一次；渲染顺序固定为
 * 父 → 子（更具体的目录排在后面，作为“覆盖前面”的提示）。
 */

import { projectPath } from './path.js';
import type { Registry } from './registry.js';

function attribute(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) =>
			({
				'&': '&amp;',
				'<': '&lt;',
				'>': '&gt;',
				'"': '&quot;',
				"'": '&apos;',
			})[character]!,
	);
}

/** 已发集合的键：路径 + 版本。文件改过就是新键，会重发。 */
export function sentKey(path: string, mtimeMs: number, size: number): string {
	return `${path}\0${mtimeMs}\0${size}`;
}

export interface RenderOptions {
	/** 是否允许渲染后代技能（ADR-0115 D4 的判定结果） */
	includeSkills: boolean;
}

export interface Rendered {
	text: string;
	/** 本次新发出（此前未发过）的上下文文件数 */
	instructions: number;
	/** 本次新发出的后代技能数 */
	skills: number;
}

/**
 * 渲染并**就地登记**到 `sent`。
 *
 * 返回 `undefined` 表示没有新内容——调用方据此避免无谓地改动工具结果。
 */
export function reminder(
	registry: Registry,
	sent: Set<string>,
	options: RenderOptions,
): Rendered | undefined {
	if (!registry.root) return;

	const depth = (directory: string) => projectPath(registry.root, directory).split('/').length;
	const instructions = [...registry.instructions.values()]
		.filter((instruction) => {
			const key = sentKey(instruction.path, instruction.mtimeMs, instruction.size);
			if (sent.has(key)) return false;
			sent.add(key);
			return true;
		})
		.sort((a, b) => {
			const left = projectPath(registry.root, a.directory);
			const right = projectPath(registry.root, b.directory);
			// 目录深度 → 规则序号 → 路径（ADR-0152 D3）
			return (
				left.split('/').length - right.split('/').length ||
				(a.ruleIndex ?? 0) - (b.ruleIndex ?? 0) ||
				a.path.localeCompare(b.path)
			);
		});

	const sections = instructions.map((instruction) => {
		const path = attribute(projectPath(registry.root, instruction.path));
		const scope = attribute(`${projectPath(registry.root, instruction.directory)}/**`);
		return `<instruction path="${path}" scope="${scope}">\n${instruction.content}\n</instruction>`;
	});

	const freshSkills = options.includeSkills
		? [...registry.skills.entries()]
				.sort(([a], [b]) => depth(a) - depth(b) || a.localeCompare(b))
				.flatMap(([, skills]) => skills)
				.filter((skill) => {
					// 与指令同构的判据：路径 + 版本。`SKILL.md` 改过就算新键，描述会重发。
					const key = sentKey(skill.filePath, skill.mtimeMs, skill.size);
					if (sent.has(key)) return false;
					sent.add(key);
					return true;
				})
				.map((skill) => ({
					...skill,
					filePath: projectPath(registry.root, skill.filePath),
				}))
		: [];
	const skillsSection = renderSkills(freshSkills);

	if (sections.length === 0 && !skillsSection) return;

	const parts: string[] = [];
	if (sections.length > 0) {
		parts.push(
			`The following project instructions were loaded from directories accessed during this session.
Each instruction applies only to files within its declared scope.

${sections.join('\n\n')}

More specific directory instructions take precedence within their scope.`,
		);
	}
	if (skillsSection) {
		parts.push(
			`The following project skills were loaded from .agents/skills directories accessed during this session.
${skillsSection}`,
		);
	}

	return {
		text: `<system-reminder type="directory-instructions">
${parts.join('\n\n')}
</system-reminder>`,
		instructions: instructions.length,
		skills: freshSkills.length,
	};
}

/**
 * 技能清单的渲染（与 pi 系统提示里的 `<available_skills>` 同形）。
 *
 * 不复用 pi 的 `formatSkillsForPrompt`：它要求传入 pi 的 `Skill` 全量结构（含诊断、
 * frontmatter 等本插件不持有的字段），且是内部导出而非扩展契约。渲染只有三行，
 * 自己写反而少一个不稳定依赖。
 */
function renderSkills(skills: { name: string; description: string; filePath: string }[]): string {
	if (skills.length === 0) return '';
	const items = skills.map((skill) => {
		const lines = [
			`  <skill>`,
			`    <name>${attributeText(skill.name)}</name>`,
			`    <description>${attributeText(skill.description)}</description>`,
			`    <location>${attributeText(skill.filePath)}</location>`,
			`  </skill>`,
		];
		return lines.join('\n');
	});
	return `<available_skills>\n${items.join('\n')}\n</available_skills>`;
}

function attributeText(value: string): string {
	return value.replace(
		/[&<>]/g,
		(character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!,
	);
}
