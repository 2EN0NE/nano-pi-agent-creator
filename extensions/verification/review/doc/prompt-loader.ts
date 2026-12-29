/**
 * doc-review / prompt-loader — 类型注册表 + prompt.md 分节加载
 *
 * 判据是**插件资产**（ADR-0081）：资源从插件目录（`import.meta.url`）读，
 * 不读任何用户配置目录；缺分节即 fail-fast 报出缺失的分节名。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROMPT_SECTIONS, type DocType, type DocTypeConfig } from './types.js';

export const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

/** 按 `## <section>` 分节；section 名需在白名单内（正文里的 `##` 标题不算分节） */
export function parsePromptSections(md: string): Map<string, string> {
	const sections = new Map<string, string>();
	let current: string | null = null;
	let buf: string[] = [];

	for (const line of md.split('\n')) {
		const match = /^##\s+(.+?)\s*$/.exec(line);
		const name = match ? match[1].trim() : null;
		if (match && name && (PROMPT_SECTIONS as readonly string[]).includes(name)) {
			if (current) sections.set(current, buf.join('\n').trim());
			current = name;
			buf = [];
			continue;
		}
		if (current) buf.push(line);
	}
	if (current) sections.set(current, buf.join('\n').trim());
	return sections;
}

export function loadType(config: DocTypeConfig, pluginDir = PLUGIN_DIR): DocType {
	const file = join(pluginDir, 'profiles', config.id, 'prompt.md');
	const md = readFileSync(file, 'utf-8');
	const prompts = parsePromptSections(md);
	const missing = PROMPT_SECTIONS.filter((section) => !prompts.has(section));
	if (missing.length > 0) {
		throw new Error(
			`doc-review: 类型 "${config.id}" 的 prompt.md 缺少分节: ${missing.join(', ')}`,
		);
	}
	return { ...config, prompts };
}

export function loadTypes(pluginDir = PLUGIN_DIR): DocType[] {
	const raw = readFileSync(join(pluginDir, 'config.json'), 'utf-8');
	let parsed: { types?: DocTypeConfig[] };
	try {
		parsed = JSON.parse(raw) as { types?: DocTypeConfig[] };
	} catch (error) {
		throw new Error(
			`doc-review: config.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const types = parsed.types ?? [];
	if (types.length === 0) throw new Error('doc-review: config.json 未声明任何类型');
	for (const type of types) {
		if (type.reference !== 'none' && type.reference !== 'optional') {
			throw new Error(`doc-review: 类型 "${type.id}" 的 reference 只能是 none | optional`);
		}
	}
	return types.map((type) => loadType(type, pluginDir));
}

/** `{var}` 模板替换（未知变量原样保留，便于发现拼错） */
export function fillTemplate(text: string, vars: Record<string, string | number>): string {
	return text.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (whole, key: string) =>
		key in vars ? String(vars[key]) : whole,
	);
}
