/**
 * `?` 帮助契约测试：帮助表里出现的命令必须由同一插件真实注册。
 *
 * 不依赖运行时加载（插件工厂会拉起配置/日志/上下文），改为静态解析扩展源码：
 * - 帮助命令表对象（同时含 usage + description）
 * - `pi.registerCommand(...)` 的命令名（含选项对象 name 形态）
 * 这能拦住「帮助里写了命令但注册表里没有」的漂移；动态模板暂按首个命令 token 校验。
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const HELP_OBJECT_RE = /\{[^{}]*\}/gs;

function collectTs(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === '.pi') continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) {
			if (name === 'tests' || name === 'fixtures') continue;
			collectTs(full, out);
		} else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
			out.push(full);
		}
	}
	return out;
}

function readStringProperty(body: string, key: string): string | null {
	const re = new RegExp(
		String.raw`\b${key}\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|` +
			'`((?:\\\\[\\s\\S]|[^`\\\\])*)`' +
			')',
	);
	const m = re.exec(body);
	return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

function helpUsages(src: string): string[] {
	const usages: string[] = [];
	for (const match of src.matchAll(HELP_OBJECT_RE)) {
		const body = match[0];
		const usage = readStringProperty(body, 'usage');
		const description = readStringProperty(body, 'description');
		if (usage !== null && description !== null) usages.push(usage);
	}
	return usages;
}

function registeredCommands(src: string): string[] {
	const names: string[] = [];
	for (const m of src.matchAll(/registerCommand\(\s*['"]([^'"]+)['"]/g)) names.push(m[1]!);
	for (const m of src.matchAll(/registerCommand\(\s*\{[\s\S]*?\bname\s*:\s*['"]([^'"]+)['"]/g)) {
		names.push(m[1]!);
	}
	return names;
}

function helpCommandToken(usage: string): string | null {
	if (!usage.startsWith('/')) return null;
	const m = /^\/([A-Za-z0-9_-]+)/.exec(usage);
	return m?.[1] ?? null;
}

function extensionDirs(): string[] {
	const dirs: string[] = [];
	for (const category of readdirSync(join(REPO_ROOT, 'extensions'))) {
		const categoryDir = join(REPO_ROOT, 'extensions', category);
		if (!statSync(categoryDir).isDirectory()) continue;
		for (const name of readdirSync(categoryDir)) {
			const dir = join(categoryDir, name);
			if (statSync(dir).isDirectory() && existsSync(join(dir, 'package.json'))) {
				dirs.push(dir);
			}
		}
	}
	return dirs;
}

describe('help commands registered', () => {
	it('帮助表命令均能在同一插件注册表中找到真实 registerCommand', () => {
		const problems: string[] = [];
		for (const dir of extensionDirs()) {
			const files = collectTs(dir);
			const commands = new Set(
				files.flatMap((f) => registeredCommands(readFileSync(f, 'utf8'))),
			);
			for (const file of files) {
				for (const usage of helpUsages(readFileSync(file, 'utf8'))) {
					const token = helpCommandToken(usage);
					if (!token) {
						problems.push(
							`${relative(REPO_ROOT, file)}: help usage 缺少斜杠命令: ${usage}`,
						);
					} else if (!commands.has(token)) {
						problems.push(
							`${relative(REPO_ROOT, file)}: 帮助命令 /${token} 未在同插件 registerCommand 中注册`,
						);
					}
				}
			}
		}
		expect(problems).toEqual([]);
	});
});
