import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getAgentDir, loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { readdirSync, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { ResourceItem, SkillEntry } from './types.js';

const log = createLogger('resources-tree');

// ── Resource Discovery (startup header) ───────────────────────────

function scanDirResources(agentDir: string, label: string): ResourceItem[] {
	const items: ResourceItem[] = [];

	const skillsDir = join(agentDir, 'skills');
	if (existsSync(skillsDir)) {
		try {
			for (const e of readdirSync(skillsDir, { withFileTypes: true })) {
				if (e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md')))
					items.push({
						name: e.name,
						type: 'skill',
						sourceLabel: label,
						path: join(skillsDir, e.name, 'SKILL.md'),
					});
			}
		} catch {
			/* skip */
		}
	}

	const extDir = join(agentDir, 'extensions');
	if (existsSync(extDir)) {
		try {
			for (const e of readdirSync(extDir, { withFileTypes: true })) {
				if (e.isFile() && e.name.endsWith('.ts'))
					items.push({
						name: e.name.replace(/\.ts$/, ''),
						type: 'extension',
						sourceLabel: label,
						path: join(extDir, e.name),
					});
				else if (e.isDirectory() && !e.name.startsWith('.')) {
					const idx = join(extDir, e.name, 'index.ts');
					if (existsSync(idx))
						items.push({
							name: e.name,
							type: 'extension',
							sourceLabel: label,
							path: idx,
						});
				}
			}
		} catch {
			/* skip */
		}
	}

	const themesDir = join(agentDir, 'themes');
	if (existsSync(themesDir)) {
		try {
			for (const e of readdirSync(themesDir, { withFileTypes: true })) {
				if (e.isFile() && (e.name.endsWith('.json') || e.name.endsWith('.ts')))
					items.push({
						name: e.name.replace(/\.(json|ts)$/, ''),
						type: 'theme',
						sourceLabel: label,
						path: join(themesDir, e.name),
					});
			}
		} catch {
			/* skip */
		}
	}
	return items;
}

function resolveNpmPackageDir(pkg: string, npmRoot: string): string | null {
	const dir = join(npmRoot, pkg);
	if (existsSync(dir)) return dir;
	if (pkg.startsWith('@')) {
		const parts = pkg.split('/');
		if (parts.length === 2) {
			const scoped = join(npmRoot, parts[0], parts[1]);
			if (existsSync(scoped)) return scoped;
		}
	}
	return null;
}

/**
 * 包内扩展入口：manifest 有 `pi.extensions` 时按它解析（自包含包就是这样声明的），
 * 否则退回「包根下的顶层 .ts 文件」（无 manifest 的旧式 npm 包）。
 */
function packageExtensions(label: string, dir: string): ResourceItem[] {
	const items: ResourceItem[] = [];
	const pkg = readPackageJson(join(dir, 'package.json'));
	const entries = Array.isArray(pkg?.pi?.extensions) ? (pkg.pi.extensions as unknown[]) : null;

	const add = (name: string, path: string) =>
		items.push({ name, type: 'extension', sourceLabel: label, path });

	if (entries) {
		for (const raw of entries) {
			if (typeof raw !== 'string' || raw.startsWith('!')) continue;
			const rel = raw.replace(/^\.\//, '');
			const abs = join(dir, rel);
			if (!existsSync(abs)) continue;
			if (isDirectory(abs)) {
				const idx = join(abs, 'index.ts');
				add(rel.split('/').pop() ?? rel, existsSync(idx) ? idx : abs);
			} else {
				const base = rel.split('/').pop() ?? rel;
				const name =
					base === 'index.ts'
						? (dir.split('/').pop() ?? base)
						: base.replace(/\.ts$/, '');
				add(name, abs);
			}
		}
		return items;
	}

	try {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (e.isFile() && e.name.endsWith('.ts')) {
				const n = e.name.replace(/\.ts$/, '');
				if (n === 'index' || n === 'types' || n.startsWith('_')) continue;
				add(n, join(dir, e.name));
			}
		}
	} catch {
		/* skip */
	}
	return items;
}

function readPackageJson(path: string): { pi?: { extensions?: unknown } } | null {
	return readJsonOrNull<{ pi?: { extensions?: unknown } }>(path);
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function scanPackage(name: string, dir: string, label = `npm:${name}`): ResourceItem[] {
	const items: ResourceItem[] = packageExtensions(label, dir);
	const sd = join(dir, 'skills');
	if (existsSync(sd)) {
		try {
			for (const e of readdirSync(sd, { withFileTypes: true }))
				if (e.isDirectory() && existsSync(join(sd, e.name, 'SKILL.md')))
					items.push({
						name: e.name,
						type: 'skill',
						sourceLabel: label,
						path: join(sd, e.name, 'SKILL.md'),
					});
		} catch {
			/* skip */
		}
	}
	const td = join(dir, 'themes');
	if (existsSync(td)) {
		try {
			for (const e of readdirSync(td, { withFileTypes: true }))
				if (e.isFile() && (e.name.endsWith('.json') || e.name.endsWith('.ts')))
					items.push({
						name: e.name.replace(/\.(json|ts)$/, ''),
						type: 'theme',
						sourceLabel: label,
						path: join(td, e.name),
					});
		} catch {
			/* skip */
		}
	}
	return items;
}

/**
 * settings.json 的 `packages[]` 两种形态都接受：字符串，或 `{ source: string }` 对象。
 * 解析规则跟随 pi：`npm:` 前缀装进 npm 目录；`file:` 与裸路径都按**settings 文件所在目录**
 * 解析（`file://` 取绝对路径、`~/` 展开家目录）；git/url 源跳过（不在本机磁盘上，无法枚举）。
 *
 * 口径与 `scripts/lib/materialize.mjs` 的 `nonLocalSource` 保持一致——两处各写一套正是
 * 「同一份声明在同步里有效、在资源树里消失」的成因（SPEC-0002 C14）。
 */
const REMOTE_SOURCE = /^(?:npm|git|github|https?|ssh|builtin):/i;

/** `npm:@scope/pkg@1.2.3` → `@scope/pkg`；`npm:pkg@1.2.3` → `pkg`（scoped 的版本号也要剥掉）。 */
function npmPackageName(spec: string): string {
	const at = spec.startsWith('@') ? spec.indexOf('@', spec.indexOf('/')) : spec.indexOf('@');
	return at > 0 ? spec.slice(0, at) : spec;
}

/** `file:///a/b` / `file:/a/b` / `~/x` / `./x` → 绝对路径；解析不到则 null。 */
function resolveLocalSource(source: string, settingsDir: string): string | null {
	let raw = source;
	if (/^file:/i.test(source)) {
		raw = source.slice('file:'.length);
		if (raw.startsWith('//')) raw = raw.slice(2);
	} else if (raw === '~' || raw.startsWith(`~${sep}`) || raw.startsWith('~/')) {
		raw = join(homedir(), raw.slice(1));
	}
	if (!raw) return null;
	const dir = resolve(settingsDir, raw);
	return existsSync(dir) ? dir : null;
}

/** 家目录缩写（边界感知：`/Users/jojo2` 不会被误当成 `/Users/jojo` 的子路径）。 */
function displayPath(path: string): string {
	const rel = relative(homedir(), path);
	return rel && !rel.startsWith('..') ? `~/${rel.split(sep).join('/')}` : path;
}

/**
 * 读 JSON；文件不存在返回 null（正常情况），**其余失败一律 `log.warn` 点名**。
 * 迁移期最常见的故障就是 `packages[]` 写坏或指向不存在的目录——静默吞掉会让「清单为空」
 * 与「配置坏掉」长得一模一样。
 */
function readJsonOrNull<T>(path: string): T | null {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		log.warn('解析 %s 失败：%s', path, (error as Error).message);
		return null;
	}
}

interface SettingsPackages {
	packages: unknown[];
	dir: string;
}

function readSettingsPackages(settingsPath: string): SettingsPackages | null {
	const settings = readJsonOrNull<{ packages?: unknown }>(settingsPath);
	if (!settings) return null;
	const dir = dirname(settingsPath);
	if (settings.packages === undefined) return { packages: [], dir };
	if (!Array.isArray(settings.packages)) {
		log.warn(
			'%s 的 packages 必须是数组（收到 %s），已忽略',
			settingsPath,
			typeof settings.packages,
		);
		return { packages: [], dir };
	}
	return { packages: settings.packages, dir };
}

function resolvePackageSource(
	entry: unknown,
	settingsDir: string,
	npmRoot: string,
): { label: string; dir: string } | null {
	const source = typeof entry === 'string' ? entry : (entry as { source?: unknown })?.source;
	if (typeof source !== 'string' || !source) return null;
	if (source.startsWith('npm:')) {
		const name = npmPackageName(source.slice(4));
		const dir = resolveNpmPackageDir(name, npmRoot);
		return dir ? { label: source, dir } : null;
	}
	if (REMOTE_SOURCE.test(source)) return null; // git:/https:/ssh: 等非本地源
	const dir = resolveLocalSource(source, settingsDir);
	if (!dir) {
		log.warn('packages 声明指向不存在的目录：%s（相对 %s）', source, settingsDir);
		return null;
	}
	// 标签取**所在命名空间**（单元目录的父目录）而非单元自身：包布局下几十个单元共用一个来源，
	// 否则启动头会从「一行一个来源」退化成「一行一个单元」。
	return { label: displayPath(dirname(dir)), dir };
}

/** settings 中声明的**本地路径**包目录（跳过 npm:/git:/url: 源）。 */
function localPackageDirs(settingsPath: string): string[] {
	const parsed = readSettingsPackages(settingsPath);
	if (!parsed) return [];
	const dirs: string[] = [];
	for (const entry of parsed.packages) {
		const source = typeof entry === 'string' ? entry : (entry as { source?: unknown })?.source;
		if (typeof source !== 'string' || !source || REMOTE_SOURCE.test(source)) continue;
		const dir = resolveLocalSource(source, parsed.dir);
		if (dir) dirs.push(dir);
	}
	return dirs;
}

function scanPackagesFromSettings(settingsPath: string, npmRoot: string): ResourceItem[] {
	const parsed = readSettingsPackages(settingsPath);
	if (!parsed) return [];
	const items: ResourceItem[] = [];
	for (const entry of parsed.packages) {
		const resolved = resolvePackageSource(entry, parsed.dir, npmRoot);
		if (!resolved) continue;
		items.push(...scanPackage(basename(resolved.dir), resolved.dir, resolved.label));
	}
	return items;
}

export interface ScannedResources {
	skills: ResourceItem[];
	extensions: ResourceItem[];
	themes: ResourceItem[];
}

export interface ScanRoots {
	/** 用户级 agent 目录（`~/.pi/agent`） */
	userDir: string;
	/** 项目级 `.pi` 目录 */
	projectDir: string;
	/** `~/.agents` */
	agentsDir: string;
	/** npm 包根（`<agentDir>/npm/node_modules`） */
	npmRoot: string;
}

export function scanResources(roots: ScanRoots): ScannedResources {
	const user = scanDirResources(roots.userDir, '~/.pi/agent');
	const project = scanDirResources(roots.projectDir, '.pi');
	const agents = scanDirResources(roots.agentsDir, '.agents');
	// 三源合并：目录（平铺残留/第三方手工安装）+ settings 的本地路径包 + settings 的 npm: 包。
	const packages = [
		...scanPackagesFromSettings(join(roots.userDir, 'settings.json'), roots.npmRoot),
		...scanPackagesFromSettings(join(roots.projectDir, 'settings.json'), roots.npmRoot),
	];

	const flat = [...user, ...project, ...agents];
	const merged = [...flat];
	// 同一 id 出现多次时只计一次：目录形态先出现者优先，包之间也去重
	// （`npm:x@1.2.3` 与 `npm:x` 指向同一目录，不能算两个单元）。
	const seen = new Set(flat.map((i) => `${i.type}:${i.name}`));
	for (const item of packages) {
		const key = `${item.type}:${item.name}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(item);
	}

	return {
		skills: merged.filter((i) => i.type === 'skill'),
		extensions: merged.filter((i) => i.type === 'extension'),
		themes: merged.filter((i) => i.type === 'theme'),
	};
}

export function scanAllResources(ctx: ExtensionContext): ScannedResources {
	// 走 pi 的配置根（尊重 PI_CODING_AGENT_DIR）：写死 ~/.pi/agent 会让沙箱/e2e 读到真实宿主的声明。
	const userDir = getAgentDir();
	return scanResources({
		userDir,
		projectDir: join(ctx.cwd, '.pi'),
		agentsDir: join(homedir(), '.agents'),
		npmRoot: join(userDir, 'npm', 'node_modules'),
	});
}

// ── Skills FS loader (widget, before before_agent_start) ──────────

export function loadAllSkillsFromFs(): SkillEntry[] {
	const result: SkillEntry[] = [];

	const userDir = join(getAgentDir(), 'skills');
	if (existsSync(userDir)) {
		const loaded = loadSkillsFromDir({ dir: userDir, source: 'user' });
		for (const s of loaded.skills) {
			result.push({
				name: s.name,
				filePath: s.filePath,
				sourceInfo: { source: s.sourceInfo.source, scope: s.sourceInfo.scope },
			});
		}
	}

	const projectDir = join(process.cwd(), '.pi', 'skills');
	if (existsSync(projectDir)) {
		const loaded = loadSkillsFromDir({ dir: projectDir, source: 'project' });
		for (const s of loaded.skills) {
			result.push({
				name: s.name,
				filePath: s.filePath,
				sourceInfo: { source: s.sourceInfo.source, scope: s.sourceInfo.scope },
			});
		}
	}

	const npmRoot = join(getAgentDir(), 'npm', 'node_modules');
	if (existsSync(npmRoot)) {
		for (const pkg of readdirSync(npmRoot, { withFileTypes: true })) {
			if (!pkg.isDirectory()) continue;
			const skillsDir = join(npmRoot, pkg.name, 'skills');
			if (!existsSync(skillsDir)) continue;
			const loaded = loadSkillsFromDir({
				dir: skillsDir,
				source: `npm:${pkg.name}`,
			});
			for (const s of loaded.skills) {
				result.push({
					name: s.name,
					filePath: s.filePath,
					sourceInfo: {
						source: s.sourceInfo.source,
						scope: s.sourceInfo.scope as string | undefined,
					},
				});
			}
		}
	}

	// 自包含包（settings 的**本地路径**条目）：技能随包存放，不在 `~/.pi/agent/skills` 下。
	// 迁移后这类包是技能的主要来源之一，漏掉就会让 widget 少报技能。
	const seen = new Set(result.map((s) => s.filePath));
	for (const settingsPath of [
		join(getAgentDir(), 'settings.json'),
		join(process.cwd(), '.pi', 'settings.json'),
	]) {
		for (const pkgDir of localPackageDirs(settingsPath)) {
			const skillsDir = join(pkgDir, 'skills');
			if (!existsSync(skillsDir)) continue;
			const loaded = loadSkillsFromDir({ dir: skillsDir, source: `local:${pkgDir}` });
			for (const s of loaded.skills) {
				if (seen.has(s.filePath)) continue;
				seen.add(s.filePath);
				result.push({
					name: s.name,
					filePath: s.filePath,
					sourceInfo: {
						source: s.sourceInfo.source,
						scope: s.sourceInfo.scope as string | undefined,
					},
				});
			}
		}
	}

	// Agent-private skills (~/.agents/skills/ — used by Pi's native loader).
	const agentsDir = join(homedir(), '.agents', 'skills');
	if (existsSync(agentsDir)) {
		const loaded = loadSkillsFromDir({ dir: agentsDir, source: 'local' });
		for (const s of loaded.skills) {
			result.push({
				name: s.name,
				filePath: s.filePath,
				sourceInfo: {
					source: s.sourceInfo.source,
					scope: s.sourceInfo.scope as string | undefined,
				},
			});
		}
	}

	return result;
}
