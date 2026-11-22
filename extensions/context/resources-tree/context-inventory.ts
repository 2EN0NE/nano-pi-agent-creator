/**
 * 启动发现（ADR-0124 修订记录：Context 语义统一）
 *
 * header 回答的问题是「启动时磁盘上哪些 context 文件会生效」，与面板的
 * 「一次请求付了多少」是两件事，因此这里**不重算 prompt 结构**，只做发现：
 *
 * - AGENTS 链一律交给 pi 自己的 `loadProjectContextFiles`（候选文件名、首个命中、
 *   worktree 遮蔽去重都由它负责），避免第二份「pi 加载规则」在插件里漂移；
 * - `SYSTEM.md` / `APPEND_SYSTEM.md` 按 pi 的规则补上：项目 `.pi/` 那份**需项目 trusted 才生效**，
 *   否则退回全局那份（两者互斥，不是叠加）；生效判定见 `effectivePromptScope`；
 * - 「存在但没生效」的候选单独计数，回答「我写了却没生效」这类困惑。
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';

/**
 * pi 在单个目录里的候选顺序（首个命中生效）。
 *
 * ⚠️ 这份清单是 pi `loadContextFileFromDir`（`dist/core/resource-loader.js`）的镜像，pi 未导出它。
 * 它**不参与**「哪些文件生效」的判定（生效集合直接来自 `loadProjectContextFiles`），
 * 只用于数出「存在但被同目录优先级压掉」的候选——pi 增删候选时这里会静默算少算多，
 * 故 `resources-tree-context-inventory.test.ts` 有一个用例逐名钉住「只放这个文件 → pi 确实加载它」。
 */
export const CONTEXT_CANDIDATES = [
	'AGENTS.override.md',
	'AGENTS.md',
	'AGENTS.MD',
	'CLAUDE.md',
	'CLAUDE.MD',
] as const;

/** 一个生效的 context 文件。 */
export interface EffectiveContextFile {
	path: string;
	chars: number;
}

/** 某类系统提示文件的项目级/全局级候选（按路径是否存在报出，不判断生效）。 */
export interface PromptFileEntry {
	project?: string;
	global?: string;
}

/** 启动时的 context 清单。 */
export interface ContextInventory {
	/** pi 真正会加载的文件（顺序即拼接顺序：全局 → 根的祖先 → … → cwd）。 */
	files: EffectiveContextFile[];
	/** 磁盘上存在、但因同目录优先级或 worktree 遮蔽而没生效的文件。 */
	shadowed: string[];
	/** 系统提示文件（写入 `preamble` section）。 */
	systemPrompt: PromptFileEntry;
	/** 追加系统提示文件（写入 `addendum` section）。 */
	appendSystemPrompt: PromptFileEntry;
}

/**
 * 谁真正生效（互斥，不叠加）：项目 trusted 且有项目文件 → 项目；否则 → 全局（若有）。
 *
 * 对应 pi 的 `discoverSystemPromptFile` / `discoverAppendSystemPromptFile`：
 * 项目文件在不 trusted 时**完全不加载**，此时也不会自动改读项目以外的祖先目录。
 */
export function effectivePromptScope(
	entry: PromptFileEntry,
	trusted: boolean,
): 'project' | 'global' | undefined {
	if (trusted && entry.project) return 'project';
	return entry.global ? 'global' : undefined;
}

/** 逐级上溯到根，返回每级目录（cwd 在前）。 */
function ancestorDirs(cwd: string): string[] {
	const dirs: string[] = [];
	let current = resolve(cwd);
	while (true) {
		dirs.push(current);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return dirs;
}

/** 某目录里所有存在的候选文件（不判断优先级；与 pi 一致：同名目录不算）。 */
function existingCandidates(dir: string): string[] {
	return CONTEXT_CANDIDATES.map((name) => join(dir, name)).filter((path) => isFile(path));
}

/** 是否为普通文件（pi 的候选判定同样跳过目录与非普通文件）。 */
function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * 列出启动时的 context 清单。
 *
 * @param cwd 会话工作目录
 * @param agentDir pi 用户配置目录（通常是 `~/.pi/agent`）
 */
export function discoverContextInventory(cwd: string, agentDir: string): ContextInventory {
	const effective = loadProjectContextFiles({ cwd: resolve(cwd), agentDir: resolve(agentDir) });
	const files: EffectiveContextFile[] = effective.map((file) => ({
		path: file.path,
		chars: file.content.length,
	}));

	// 用 inode 比较：macOS 的大小写不敏感文件系统会让 AGENTS.MD 与 AGENTS.md
	// 指向同一个文件，按字符串比会把候选重复计成「被遮蔽」。
	const effectiveKeys = new Set(files.map((file) => fileKey(file.path)));
	const shadowed: string[] = [];
	const seenShadowed = new Set<string>();
	for (const dir of [...ancestorDirs(cwd), resolve(agentDir)]) {
		for (const path of existingCandidates(dir)) {
			const key = fileKey(path);
			if (key === null || effectiveKeys.has(key) || seenShadowed.has(key)) continue;
			seenShadowed.add(key);
			shadowed.push(path);
		}
	}

	const projectPi = join(resolve(cwd), '.pi');
	const globalPi = resolve(agentDir);
	const find = (dir: string, name: string): string | undefined => {
		const path = join(dir, name);
		return existsSync(path) ? path : undefined;
	};

	return {
		files,
		shadowed,
		systemPrompt: {
			project: find(projectPi, 'SYSTEM.md'),
			global: find(globalPi, 'SYSTEM.md'),
		},
		appendSystemPrompt: {
			project: find(projectPi, 'APPEND_SYSTEM.md'),
			global: find(globalPi, 'APPEND_SYSTEM.md'),
		},
	};
}

/**
 * 文件身份：`dev:ino`。
 *
 * 不用路径比较——macOS 的大小写不敏感文件系统里 `AGENTS.MD` 与 `AGENTS.md`
 * 是同一个文件，按字符串比会把候选重复计成「被遮蔽」。
 */
function fileKey(path: string): string | null {
	try {
		const stat = statSync(path);
		return `${stat.dev}:${stat.ino}`;
	} catch {
		return null;
	}
}
