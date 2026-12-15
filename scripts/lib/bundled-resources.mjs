/**
 * 插件自带资源（skills / prompts）的唯一发现实现（ADR-0164）。
 *
 * 只认 `package.json` 的 `pi.skills` / `pi.prompts` 声明（数组，可为 glob）；
 * 未声明 = 本插件不提供内嵌资源（返回空）——**不**回退目录约定。
 *
 * 为什么不回退：pi 对字符串源 package（`npm:`/`git:`/路径字符串）是「出现任一
 * `pi.<资源>` 字段就四类全按显式声明」，目录约定会整体失效；而运行期贡献式扩展
 * （如 org，ADR-0042 D4）故意不声明，回退会把它们本应只在岗可见的技能装到全局。
 */
import { globSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const KINDS = ['skills', 'prompts'];
const MAX_DEPTH = 6;

function stat(path) {
	try {
		return statSync(path);
	} catch (error) {
		// 只有「不存在」算缺省；权限 / 路径形态错误（EACCES / ENOTDIR / ELOOP）不能
		// 当成「没声明」，否则已声明的资源会静默不装（sync / 离线清单都不报错）。
		if (error.code === 'ENOENT') return undefined;
		throw error;
	}
}

/**
 * 读 `package.json` 的 `pi.skills` / `pi.prompts`（未声明 = undefined）。
 * 缺 `package.json`（单文件扩展形态）返回 `{}`；解析/形状/路径逃逸一律带路径抛出——
 * 静默 `{}` 会让内嵌资源「没报错但也没装」。
 */
export function readBundledDeclarations(extensionDir) {
	const manifest = join(extensionDir, 'package.json');
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(manifest, 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return {};
		throw new Error(`${manifest}: ${error.message}`, { cause: error });
	}
	if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))
		throw new Error(`${manifest}: package.json 必须是 JSON 对象`);
	const out = {};
	for (const kind of KINDS) {
		const declared = pkg?.pi?.[kind];
		if (declared === undefined) continue;
		if (!Array.isArray(declared) || declared.some((item) => typeof item !== 'string'))
			throw new Error(`${manifest}: pi.${kind} 必须是字符串数组`);
		for (const item of declared) {
			// 与 `manifestEntry`（materialize）同口径：声明不得逃出单元目录。
			// 逃出去时包布局的暂存副本里路径不存在 → catalog 丢条目、内嵌技能 version
			// 守卫静默失效，而预检仍按仓库路径列出它，两边结论不一致。
			if (!item || isAbsolute(item) || item.split(/[\\/]/).includes('..'))
				throw new Error(
					`${manifest}: pi.${kind} 的路径必须是单元内相对路径（收到 ${JSON.stringify(item)}）`,
				);
		}
		out[kind] = declared;
	}
	return out;
}

function expandPatterns(root, patterns) {
	return patterns.flatMap((pattern) => {
		if (!/[*?]/.test(pattern)) return [resolve(root, pattern)];
		return globSync(pattern, { cwd: root })
			.filter((match) => match.split(/[\\/]/).every((part) => !part.startsWith('.')))
			.map((match) => resolve(root, match));
	});
}

/** 按条目路径去重：重叠声明（`["./prompts", "./prompts/*.md"]`）会从目录根与文件根各命中一次。 */
function dedupeByPath(items) {
	const seen = new Set();
	return items.filter(({ path }) => !seen.has(path) && seen.add(path));
}

function resourceRoots(extensionDir, kind) {
	const declared = readBundledDeclarations(extensionDir)[kind];
	if (declared === undefined) return [];
	return expandPatterns(extensionDir, declared);
}

function collectSkillDirs(dir, depth, out) {
	const info = stat(dir);
	if (!info?.isDirectory() || depth > MAX_DEPTH) return;
	if (stat(join(dir, 'SKILL.md'))?.isFile()) {
		out.push({ name: basename(dir), path: dir });
		return;
	}
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		if (entry.isDirectory()) collectSkillDirs(join(dir, entry.name), depth + 1, out);
	}
}

function collectPromptFiles(path, depth, out) {
	const info = stat(path);
	if (!info || depth > MAX_DEPTH) return;
	if (info.isFile()) {
		if (path.endsWith('.md')) out.push({ name: basename(path), path });
		return;
	}
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		collectPromptFiles(join(path, entry.name), depth + 1, out);
	}
}

/** 扩展自带的技能目录（`[{ name, path }]`，只认 `pi.skills` 声明）。 */
export function listBundledSkills(extensionDir) {
	const out = [];
	for (const root of resourceRoots(extensionDir, 'skills')) collectSkillDirs(root, 0, out);
	return dedupeByPath(out);
}

/** 扩展自带的 prompt 模板文件（`[{ name, path }]`，`name` 含 `.md`，与顶层 prompts/ 命名一致）。 */
export function listBundledPrompts(extensionDir) {
	const out = [];
	for (const root of resourceRoots(extensionDir, 'prompts')) collectPromptFiles(root, 0, out);
	return dedupeByPath(out);
}
