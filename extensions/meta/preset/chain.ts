/**
 * 目录级 preset 策略链（ADR-0072）
 *
 * 在 `<dir>/.agents/preset.jsonc` 放一份策略，从 cwd 向上直到文件系统根，逐层解析
 * （远 → 近），得到本次启动真正施加的「净效果」。
 *
 * 设计要点（全部来自 ADR-0072 的裁决，改动前先读它）：
 * - **纯函数模块**：不 import pi 运行时，扫描/解析/合并全部可脱离 pi 单测。
 * - **层序唯一**：每个目录至多一个文件 ⇒ 结果只依赖「文件内容 + cwd + 默认工具选择」，
 *   与目录遍历顺序无关（确定性可复算）。
 * - **合并语义与 pi 的 `defaultTools` 一致**：纯名列表 = 整体替换；`+name`/`-name` = 在当前
 *   结果上增减；`[]` = 空集（ADR-0071）；缺失 / `null` = 无规则。
 * - **未知项不阻塞**：未知顶层字段、非法取值、语法错误只记录在结果里，由调用方展示。
 */

import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
// 宽度口径（AGENTS.md「TUI 设计约定」）：对齐/截断只用 visibleWidth，禁止用 .length——
// 策略文件路径可能含中文目录名，按码元长度算出的"48 列"会真的超宽。
import { visibleWidth } from '@earendil-works/pi-tui';

/** 策略文件所在目录名（与 pi 的 `.agents/skills` 同一命名空间，避免 `.agent`/`.agents` 手滑）。 */
export const POLICY_DIR = '.agents';
/** 策略文件名。 */
export const POLICY_FILE = 'preset.jsonc';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ChainThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * preset 配置字段（canonical 定义）。
 *
 * 三态（ADR-0071）：字段缺失 / `null` = 无规则；`[]` = 空集；非空数组 = 白名单。
 */
export interface PresetPolicy {
	/** Provider name (e.g., "anthropic", "openai") */
	provider?: string;
	/** Model ID (e.g., "claude-sonnet-4-5") */
	model?: string;
	/** Thinking level */
	thinkingLevel?: ChainThinkingLevel;
	/** Tools: 白名单（封闭集）。`[]` = 无任何工具可用 */
	tools?: string[];
	/** Skills: 白名单。`[]` = 全部禁止 */
	skills?: string[];
	/** Instructions to append to system prompt */
	instructions?: string;
}

/** 单个策略文件的内容（`name` 仅用于展示）。 */
export interface PolicyLayer extends PresetPolicy {
	name?: string;
}

/** 单文件解析结果（`policy` 缺席 = 该文件被忽略）。 */
export interface PolicyFileResult {
	path: string;
	policy?: PolicyLayer;
	/** 文件级失败原因（语法错误 / 顶层不是对象 / 读取失败）。 */
	error?: string;
	/** 未知顶层字段（字段被忽略）。 */
	unknownKeys: string[];
	/** 类型/取值非法的字段（字段被忽略）。 */
	invalidKeys: string[];
}

const STRING_KEYS = ['name', 'provider', 'model', 'instructions'] as const;
const LIST_KEYS = ['tools', 'skills'] as const;
const KNOWN_KEYS: readonly string[] = [...STRING_KEYS, ...LIST_KEYS, 'thinkingLevel'];

/**
 * 去掉 JSONC 的注释与尾随逗号。
 *
 * 与 pi 自带的 `stripJsonComments`（`dist/utils/json.js`，未从包根导出）同一套字符串
 * 保护策略，额外支持 `/* *\/` 块注释——策略文件是给人手写的，注释是它存在的理由。
 *
 * ⚠ 用函数形式的 `replace`：整段文本里可能含 `$&` / `$$` 之类的替换模式（策略文件里的
 * instructions 完全可能有），字符串形式会静默改写内容。
 */
export function stripJsonComments(input: string): string {
	const noComments = input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) =>
		m[0] === '"' ? m : '',
	);
	return noComments.replace(
		/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
		(m, tail: string | undefined) => tail ?? (m[0] === '"' ? m : ''),
	);
}

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * 解析一份策略文本。非法内容一律降级为「该字段被忽略」，只有整体不可解析才返回 `error`。
 */
export function parsePolicyText(path: string, raw: string): PolicyFileResult {
	const unknownKeys: string[] = [];
	const invalidKeys: string[] = [];

	let data: unknown;
	try {
		data = JSON.parse(stripJsonComments(raw));
	} catch (err) {
		return { path, error: describeError(err), unknownKeys, invalidKeys };
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		return { path, error: '顶层必须是对象', unknownKeys, invalidKeys };
	}
	const rec = data as Record<string, unknown>;
	const policy: PolicyLayer = {};

	for (const key of Object.keys(rec)) {
		if (!KNOWN_KEYS.includes(key)) unknownKeys.push(key);
	}

	for (const key of STRING_KEYS) {
		const value = rec[key];
		if (value === undefined || value === null) continue;
		if (typeof value === 'string' && value.trim().length > 0) policy[key] = value.trim();
		else invalidKeys.push(key);
	}

	const thinking = rec.thinkingLevel;
	if (thinking !== undefined && thinking !== null) {
		if (
			typeof thinking === 'string' &&
			(THINKING_LEVELS as readonly string[]).includes(thinking)
		) {
			policy.thinkingLevel = thinking as ChainThinkingLevel;
		} else {
			invalidKeys.push('thinkingLevel');
		}
	}

	for (const key of LIST_KEYS) {
		const value = rec[key];
		if (value === undefined || value === null) continue;
		if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
			const entries = (value as string[]).map((v) => v.trim());
			const kept = entries.filter((v) => v.length > 0);
			if (kept.length === 0 && entries.length > 0) {
				// `[""]` 这类「写错了」的数组：整字段按非法丢弃（= 无规则）。绝不能落成 `[]`
				// ——ADR-0071 把它读成空集（没有任何工具可用），手滑一个空字符串就让 agent 失去全部工具。
				invalidKeys.push(key);
				continue;
			}
			// 部分空条目：合法条目照常保留，但要点名（ADR-0072 D6「忽略 + 可见」）。
			if (kept.length !== entries.length) invalidKeys.push(key);
			policy[key] = kept;
		} else {
			invalidKeys.push(key);
		}
	}

	return { path, policy, unknownKeys, invalidKeys };
}

/**
 * 扫描到的一个候选路径。
 *
 * `statError` 非空 = 路径**可能**存在但 stat 失败（权限等）。它必须进入链报告：
 * 「文件存在却读不到」静默当作不存在，等于静默放宽权限（ADR-0072 D2 点名的最难发现的失败模式）。
 */
export interface PolicyPathHit {
	path: string;
	statError?: string;
}

/** stat 错误码是否等价于「这一层没有策略文件」。 */
export function isAbsentStatError(code: string | undefined): boolean {
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/** stat 一个候选路径：只有 `ENOENT`/`ENOTDIR` 算不存在，其余错误带原因返回。 */
function statPolicyPath(path: string): PolicyPathHit | undefined {
	try {
		return statSync(path).isFile() ? { path } : undefined;
	} catch (err) {
		if (isAbsentStatError((err as NodeJS.ErrnoException).code)) return undefined;
		return { path, statError: describeError(err) };
	}
}

/** 从 cwd 向上到文件系统根的全部候选（含 stat 失败的层，**远 → 近**）。 */
export function scanPolicyPaths(cwd: string): PolicyPathHit[] {
	const found: PolicyPathHit[] = [];
	let dir = resolve(cwd);
	for (;;) {
		const candidate = join(dir, POLICY_DIR, POLICY_FILE);
		const hit = statPolicyPath(candidate);
		if (hit) found.unshift(hit);
		const parent = dirname(dir);
		if (parent === dir) return found;
		dir = parent;
	}
}

/**
 * 从 cwd 向上到文件系统根的全部**可读**策略文件（**远 → 近**）。
 *
 * ⚠ stat 失败的层在这里被丢掉（只用于扫描/测试）；**生产路径用 `readChain`**，
 * 它把这类层作为错误报告出来，避免「策略文件读不到 = 静默放宽权限」。
 */
export function findPolicyFiles(cwd: string): string[] {
	return scanPolicyPaths(cwd).flatMap((hit) => (hit.statError === undefined ? [hit.path] : []));
}

/** 读取并解析整条链（**远 → 近**）。stat 失败与解析失败都作为「该层错误」上报。 */
export function readChain(cwd: string): PolicyFileResult[] {
	return scanPolicyPaths(cwd).map((hit) => {
		if (hit.statError) {
			return {
				path: hit.path,
				error: `无法读取: ${hit.statError}`,
				unknownKeys: [],
				invalidKeys: [],
			};
		}
		try {
			return parsePolicyText(hit.path, readFileSync(hit.path, 'utf8'));
		} catch (err) {
			return {
				path: hit.path,
				error: `读取失败: ${describeError(err)}`,
				unknownKeys: [],
				invalidKeys: [],
			};
		}
	});
}

function isModifier(entry: string): boolean {
	return entry.startsWith('+') || entry.startsWith('-');
}

/**
 * 把一层 `tools`/`skills` 条目作用到当前结果上（与 pi `resolveDefaultTools` 同语义）：
 * 纯名列表整体替换；`+name`/`-name` 依次增删；`[]` = 空集。
 */
export function applyToolEntries(current: readonly string[], entries: readonly string[]): string[] {
	const plain = entries.filter((e) => !isModifier(e));
	const base = plain.length > 0 || entries.length === 0 ? [...plain] : [...current];
	for (const entry of entries) {
		if (!isModifier(entry)) continue;
		const name = entry.slice(1);
		if (!name) continue;
		const index = base.indexOf(name);
		if (entry.startsWith('+') && index === -1) base.push(name);
		else if (entry.startsWith('-') && index !== -1) base.splice(index, 1);
	}
	return base;
}

/** 集合字段的贡献摘要：空集 / 纯修饰项 / 纯名白名单三种写法要能区分开。 */
function summarizeList(label: string, entries: string[], emptyLabel: string): string {
	if (entries.length === 0) return `${label}=(${emptyLabel})`;
	if (entries.every(isModifier)) return `${label}: ${entries.join(' ')}`;
	return `${label}=[${entries.join(',')}]`;
}

/** 单层对结果的贡献摘要（人类可读，供启动横幅/日志）。 */
function summarizeLayer(policy: PolicyLayer): string[] {
	const out: string[] = [];
	if (policy.tools !== undefined) out.push(summarizeList('tools', policy.tools, '空集'));
	if (policy.skills !== undefined) out.push(summarizeList('skills', policy.skills, '全禁'));
	if (policy.provider && policy.model) out.push(`model=${policy.provider}/${policy.model}`);
	if (policy.thinkingLevel) out.push(`thinking=${policy.thinkingLevel}`);
	if (policy.instructions) out.push('instructions');
	return out;
}

/** 一层的展示报告。 */
export interface ChainLayerReport {
	path: string;
	/** 展示路径：`$HOME` 下用 `~`，过长时从中间截断（按显示列）。 */
	display: string;
	/** 本层贡献（如 `-bash` / `tools=[read,grep]` / `model=p/m`）。 */
	summary: string[];
	error?: string;
	unknownKeys: string[];
	invalidKeys: string[];
}

/** 整条链的解析结果。 */
export interface ChainResult {
	/** 是否至少有一个文件成功解析（false = 不干预启动状态）。 */
	active: boolean;
	/** 净效果（`tools`/`skills` 已按层合并；未做本机可用性过滤）。 */
	policy: PresetPolicy;
	/** 展示名（最近一层的 `name`；没有则用最近一层所在目录名）。 */
	name?: string;
	layers: ChainLayerReport[];
	/**
	 * 基线未加载（技能清单尚未收集）因而没有施加 `skills` 修饰项的层（展示路径）。
	 * 修饰项只有在「当前结果」已知时才有意义：把未知基线当空集会把它反转成「全禁」/
	 * 「单元素白名单」，故跳过并由调用方可见地上报（ADR-0072 D6 的「忽略 + 可见」）。
	 */
	skillsDeferred: string[];
}

/** `resolveChain` 的输入：只有「基线」与「已解析的层」，cwd 无关（文件由 `readChain` 选定）。 */
export interface ResolveChainOptions {
	/** 无任何层声明 tools 时的基线 = pi 的默认工具选择。 */
	baseTools: readonly string[];
	/**
	 * `skills` 只用修饰项时的基线（「本机已知技能全集」）。
	 * **未收集时必须是 `undefined`**，不能传 `[]`——空集会让 `-x` 变成「全禁」、`+x`
	 * 变成「只留 x」（技能清单要到首次 `before_agent_start` 才可用，ADR-0065）。
	 */
	baseSkills?: readonly string[];
}

/** 展示路径的最大宽度（字符）。留够空间给同行右侧的层贡献摘要。 */
const DISPLAY_PATH_MAX = 48;

/**
 * 超过 `max`（**显示列**，不是码元数）时保留首尾、中间用 `...` 顶掉。
 *
 * 尾部优先：所有层文件都叫 `.agents/preset.jsonc`，文件名是"这是策略文件"的锚点；
 * 剩余宽度留给目录（区分是哪一层）。按码点切，避免拆开代理对。
 */
function shortenPathMiddle(path: string, max: number): string {
	if (visibleWidth(path) <= max) return path;
	const chars = [...path];
	const budget = max - 3;
	const tailBudget = Math.max(0, Math.ceil(budget / 2));

	const tail: string[] = [];
	let tailWidth = 0;
	for (let i = chars.length - 1; i >= 0; i--) {
		const w = visibleWidth(chars[i]);
		if (tailWidth + w > tailBudget) break;
		tail.unshift(chars[i]);
		tailWidth += w;
	}

	const head: string[] = [];
	let used = 3 + tailWidth;
	for (let i = 0; i < chars.length - tail.length; i++) {
		const w = visibleWidth(chars[i]);
		if (used + w > max) break;
		head.push(chars[i]);
		used += w;
	}
	return `${head.join('')}...${tail.join('')}`;
}

/**
 * `PI_PRESET_CHAIN=off|0|false|no` → 关闭目录级策略链。
 *
 * 用途只有一个：**测试沙箱的隔离**。链从 cwd 扫到文件系统根，而 e2e/vitest 的沙箱目录在
 * 仓库内（仓库又在 `~/.Projects` 之下），开发机上真实存在的 `~/.agents/preset.jsonc`
 * 会渗进用例，使「无 preset」「/tools 未锁定」这类基线不可控。生产环境不要设置它：
 * 策略链是项目默认策略（ADR-0072 D4），关掉等于让已声明的项目策略静默失效。
 */
export function chainDisabledByEnv(raw: string | undefined = process.env.PI_PRESET_CHAIN): boolean {
	return /^(off|0|false|no)$/i.test((raw ?? '').trim());
}

/**
 * `$HOME` 相对路径展示（`~/.agents/preset.jsonc`）；过长时从**中间**截断。
 *
 * 中间截断而不是末尾：所有层文件都叫 `.agents/preset.jsonc`，可辨信息在**目录**上，
 * 而末尾的文件名是用户确认「这是策略文件」的锚点——两边都得留着。
 */
export function displayPolicyPath(path: string, home = process.env.HOME): string {
	const shown =
		home && (path === home || path.startsWith(home.endsWith('/') ? home : `${home}/`))
			? `~${path.slice(home.length)}`
			: path;
	return shortenPathMiddle(shown, DISPLAY_PATH_MAX);
}

/**
 * 逐层解析（远 → 近），得到净效果与每层贡献。
 *
 * `files` 必须按「远 → 近」排列（`readChain` / `findPolicyFiles` 已保证）。
 */
export function resolveChain(
	files: readonly PolicyFileResult[],
	options: ResolveChainOptions,
): ChainResult {
	const layers: ChainLayerReport[] = [];
	const policy: PresetPolicy = {};
	let tools: string[] | undefined;
	let skills: string[] | undefined;
	const skillsDeferred: string[] = [];
	let active = false;
	let name: string | undefined;
	let nearestDir: string | undefined;

	for (const file of files) {
		const display = displayPolicyPath(file.path);
		if (!file.policy) {
			layers.push({
				path: file.path,
				display,
				summary: [],
				error: file.error ?? '解析失败',
				unknownKeys: file.unknownKeys,
				invalidKeys: file.invalidKeys,
			});
			continue;
		}
		active = true;
		const layer = file.policy;
		layers.push({
			path: file.path,
			display,
			summary: summarizeLayer(layer),
			unknownKeys: file.unknownKeys,
			invalidKeys: file.invalidKeys,
		});

		if (layer.name) name = layer.name;
		nearestDir = dirname(dirname(file.path)); // <dir>/.agents/preset.jsonc → <dir>
		if (layer.tools !== undefined) {
			tools = applyToolEntries(tools ?? options.baseTools, layer.tools);
		}
		if (layer.skills !== undefined) {
			const baseline = skills ?? options.baseSkills;
			if (baseline !== undefined) {
				skills = applyToolEntries(baseline, layer.skills);
			} else if (layer.skills.length === 0 || layer.skills.some((e) => !isModifier(e))) {
				// 空集 / 纯白名单不依赖基线，可以确定施加。
				skills = applyToolEntries([], layer.skills);
			} else {
				skillsDeferred.push(display);
			}
		}
		if (layer.provider !== undefined) policy.provider = layer.provider;
		if (layer.model !== undefined) policy.model = layer.model;
		if (layer.thinkingLevel !== undefined) policy.thinkingLevel = layer.thinkingLevel;
		if (layer.instructions !== undefined) {
			policy.instructions = policy.instructions
				? `${policy.instructions}\n\n${layer.instructions}`
				: layer.instructions;
		}
	}

	if (tools !== undefined) policy.tools = tools;
	if (skills !== undefined) policy.skills = skills;

	// 状态栏只放目录名：绝对路径在窄终端里会把来源标记挤没（ADR-0072 D7 的 `repo(sub)`）。
	const nearestLabel = nearestDir ? basename(nearestDir) || nearestDir : undefined;
	return { active, policy, name: name ?? nearestLabel, layers, skillsDeferred };
}

/** 「相对于无 preset 管控」被排除掉的条目（供启动横幅的第二行）。 */
export interface ChainExclusions {
	/** 基线里有、净效果里没有的工具名。 */
	tools: string[];
	/**
	 * 基线里有、净效果里没有的技能名。
	 * `undefined` = 技能基线未就绪（冷启动），此时无法与「无管控」对比，待首轮补算后再算。
	 */
	skills?: string[];
}

/**
 * 净效果与「无 preset 管控」的差集（ADR-0072 D6「净效果」的补充：被排除的也要可见）。
 *
 * 纯函数：只吃链结果 + 基线，不碰文件系统与 pi 运行时。
 * 语义：`policy.<维度>` 为 `undefined` = 该维度不表态（无排除）；否则排除 = 基线 − 净效果。
 */
export function diffAgainstBaseline(
	chain: ChainResult,
	base: ResolveChainOptions,
): ChainExclusions {
	const activeTools = chain.policy.tools ?? base.baseTools;
	const tools = base.baseTools.filter((name) => !activeTools.includes(name));

	const activeSkills = chain.policy.skills;
	// 整条链都没声明 skills（且没有层因无基线被推迟）→ 这个维度没被管控，谈不上排除。
	if (activeSkills === undefined && chain.skillsDeferred.length === 0)
		return { tools, skills: [] };
	// 冷启动（技能清单尚未收集 / 修饰项被推迟）→ 无法与「无管控」对比，交给调用方显示待补算。
	if (activeSkills === undefined || base.baseSkills === undefined) return { tools };
	const kept = new Set(activeSkills);
	return { tools, skills: base.baseSkills.filter((name) => !kept.has(name)) };
}
