/**
 * review — 循环策略层（ADR-0146 D4、D10）
 *
 * 两项策略：`loopFixing.maxPasses`（最多跑几轮）与 `loopFixing.blockingLevels`
 * （哪些优先级阻止收敛，默认 P0/P1）。它们回答的是「这个仓库的循环有多严」，
 * 与「本次会话要不要循环、修在哪条分支」（会话决策，仍存 session entry）是两层东西。
 *
 * 合并顺序由 pi-config 决定：项目级 > 用户级 > 内置默认。项目级锚**仓库根**——
 * `.pi/` 每个 worktree 各一份，锚在会话 cwd 会让主仓库里配的上限在成员 worktree 里静默消失。
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	createConfigStore,
	readJsonFile,
	resolveConfigPaths,
	writeJsonAtomic,
} from '@zenone/pi-config';
import type { ConfigSource, ConfigStore } from '@zenone/pi-config/types';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('review:config');

/** 插件在 `extensions-data/` 下的目录名 */
export const REVIEW_CONFIG_PLUGIN = 'review';

export const DEFAULT_MAX_PASSES = 10;
export const MIN_MAX_PASSES = 1;
export const MAX_MAX_PASSES = 50;

/** 可选的优先级档位（顺序即规范化后的输出顺序：严 → 宽） */
export const ALL_BLOCKING_LEVELS = ['P0', 'P1', 'P2', 'P3'] as const;
export type BlockingLevel = (typeof ALL_BLOCKING_LEVELS)[number];

/** 默认：与 doc-review 的阻塞口径一致（ADR-0079 / ADR-0146 D3） */
export const DEFAULT_BLOCKING_LEVELS: readonly BlockingLevel[] = ['P0', 'P1'];

export interface LoopPolicyConfig {
	loopFixing?: { maxPasses?: number; blockingLevels?: string[] };
	/** 文稿评审的分块配置段（工单 03：doc-review 并入 review 后的统一配置） */
	doc?: unknown;
}

export interface LoopPolicy {
	maxPasses: number;
	/** 规范化后的阻塞等级（升序、去重、只含 P0–P3） */
	blockingLevels: BlockingLevel[];
	/** 该项生效值来自哪一层；非法值回落默认时也报 `default`，不冒充设置层 */
	maxPassesSource: ConfigSource;
	blockingLevelsSource: ConfigSource;
	/**
	 * 该键被显式写在哪一层（未写 = `undefined`）。
	 *
	 * 与 `*Source` 不是一回事：上层写了**非法值**时 `*Source` 是 `default`，而写盘目标仍必须是
	 * 那一层——否则面板 Space 会写到被遮挡的下层，生效值一点没变、屏幕只是把数字弹回原样。
	 */
	maxPassesScope?: 'user' | 'project';
	blockingLevelsScope?: 'user' | 'project';
}

/** 解析命令/面板输入的上限：只接受区间内的整数，拒绝时给出可读原因 */
export function parseMaxPasses(
	raw: string,
): { ok: true; value: number } | { ok: false; reason: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, reason: '缺少数值' };
	if (!/^\d+$/.test(trimmed)) return { ok: false, reason: `「${trimmed}」不是正整数` };
	const value = Number(trimmed);
	if (value < MIN_MAX_PASSES || value > MAX_MAX_PASSES) {
		return { ok: false, reason: `需在 ${MIN_MAX_PASSES}–${MAX_MAX_PASSES} 之间` };
	}
	return { ok: true, value };
}

/**
 * 解析阻塞等级：`P0,P1` / `P0 P1` / `p0,p1` 都接受；输出按 P0→P3 规范化。
 *
 * 拒绝空集（「什么都不阻塞」会让循环第一轮就收尾，是静默失效而不是配置）与未知档位。
 */
export function parseBlockingLevels(
	raw: string,
): { ok: true; value: BlockingLevel[] } | { ok: false; reason: string } {
	const tokens = raw
		.split(/[\s,，、]+/)
		.map((token) => token.trim().toUpperCase())
		.filter(Boolean);
	if (tokens.length === 0) {
		return { ok: false, reason: '至少给一个等级（如 P0,P1）' };
	}
	const unknown = tokens.find(
		(token) => !(ALL_BLOCKING_LEVELS as readonly string[]).includes(token),
	);
	if (unknown) return { ok: false, reason: `未知等级「${unknown}」：可选 P0 / P1 / P2 / P3` };
	return { ok: true, value: canonicalLevels(tokens as BlockingLevel[]) };
}

/** 去重 + 按 P0→P3 排序（配置文件里写成乱序也能得到稳定结果） */
function canonicalLevels(levels: readonly string[]): BlockingLevel[] {
	return ALL_BLOCKING_LEVELS.filter((level) => levels.includes(level));
}

/**
 * 按**生效等级**统计阻塞条目数。
 *
 * 不能写死 P0/P1：等级可配（ADR-0146 D10）后，`["P0","P1","P2"]` 下只有 `[P2]` 的那一轮
 * 会算出「上轮阻塞 0」，而循环明明还在跑——同一份状态里两个数字互相否定。
 */
export function countBlocking(counts: Record<string, number>, levels: readonly string[]): number {
	return levels.reduce((sum, level) => sum + (counts[level] ?? 0), 0);
}

/** 计数明细 `P0×1 P1×2`：只列生效等级，与 `countBlocking` 同一口径 */
export function blockingBreakdown(
	counts: Record<string, number>,
	levels: readonly string[],
): string {
	return levels.map((level) => `${level}×${counts[level] ?? 0}`).join(' ');
}

/** 一次阻塞判定的计数口径（三个展示面共用，见 `tallyBlocking()`） */
export interface BlockingTally {
	/** 生效等级内的阻塞条目数 */
	blocked: number;
	/** 计数明细 `P0×1 P1×2`（只列生效等级） */
	breakdown: string;
	/**
	 * 真 = 计数为 0 但**结论词**判阻塞（`basis=verdict`）：该轮没有生效等级的 `[Pn]` 行可数，
	 * 展示时若照抄数字就会输出「未收敛 + 阻塞 0」这对自相矛盾的说法，必须改说判定依据。
	 */
	verdictOnly: boolean;
}

/**
 * 阻塞计数的统一口径：生效等级求和 + 「零计数是否只是 verdict 判的」。
 *
 * 三个展示面（状态栏 `loopStatusText`、pass 通知、报告摘要 `summaryCounts`）措辞各不相同
 * （宽度预算与受众不同），但**判据**只能有一处：各写一遍就会出现「改一处漏两处」，
 * 而漏掉的那处恰好是用户最常看的那一行。
 */
export function tallyBlocking(
	counts: Record<string, number>,
	levels: readonly string[],
	basis?: string,
): BlockingTally {
	const blocked = countBlocking(counts, levels);
	return {
		blocked,
		breakdown: blockingBreakdown(counts, levels),
		verdictOnly: blocked === 0 && basis === 'verdict',
	};
}

/** 配置层里读到的值：`null` = 未配置；`[]` = 非法（调用方回落默认并留日志） */
function readConfiguredLevels(raw: unknown): BlockingLevel[] | null {
	if (raw === undefined) return null;
	if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) return [];
	// 与命令入口（`parseBlockingLevels`）同一口径：**任一**未知档位就让整条配置作废。
	// 不能只做 `canonicalLevels()` 过滤——`["P0","P9"]` 会被悄悄窄化成 `["P0"]`，
	// 用户写了笔误解的档位，代价是 P1 从此静默不再阻止收敛（ADR-0146 D10）。
	const levels = (raw as string[]).map((level) => level.trim().toUpperCase());
	if (levels.some((level) => !(ALL_BLOCKING_LEVELS as readonly string[]).includes(level))) {
		return [];
	}
	return canonicalLevels(levels);
}

/**
 * 仓库根（worktree 内指向主仓库）：`--git-common-dir` 的父目录。
 *
 * 为什么必须锚仓库根：`.pi/` 通常被 gitignore，每个 worktree 各持一份；锚在会话 cwd
 * 会让「项目级上限」变成「当前目录上限」。非 git 目录回落到 cwd（不抛错）。
 *
 * 导出是为了让 vitest 用真实 `git worktree` 钉住这条语义（`test/.../review-config.test.ts`）。
 */
export function repoRootFor(cwd: string): string | undefined {
	try {
		const out = execFileSync(
			'git',
			['rev-parse', '--path-format=absolute', '--git-common-dir'],
			{
				cwd,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			},
		).trim();
		return out ? dirname(out) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * cwd → 仓库根的记忆表（空串 = 已确认不是 git 仓库）。
 *
 * 读配置本身很便宜，但 `repoRootFor()` 要起一个 `git` 子进程；设置页每移动一次光标都会
 * 重读配置，不记住锚点就会在渲染路径上反复付这笔钱。同一个 cwd 的仓库根不会变。
 */
const REPO_ROOT_CACHE = new Map<string, string>();

function cachedRepoRoot(cwd: string): string | undefined {
	const cached = REPO_ROOT_CACHE.get(cwd);
	if (cached !== undefined) return cached || undefined;
	const root = repoRootFor(cwd) ?? '';
	REPO_ROOT_CACHE.set(cwd, root);
	return root || undefined;
}

export interface AnchorOptions {
	/** 显式 cwd（测试注入）；缺省取 process.cwd() 推导出的仓库根 */
	cwd?: string;
	homeDir?: string;
}

/** 项目级层的锚点：显式 cwd 优先，否则仓库根 → 进程 cwd */
function anchorCwd(opts?: AnchorOptions): string {
	if (opts?.cwd) return opts.cwd;
	return cachedRepoRoot(process.cwd()) ?? process.cwd();
}

/**
 * 按锚点缓存的 ConfigStore（每锚点一份实例）。
 *
 * 走 store 而不是一次性 `loadLayeredConfig`：后者每次调用都重读磁盘（无缓存），
 * 而这里会被面板的每次按键调到。写入不走 `store.save()`——它会把合并后的整份配置
 * 落到单层，等于把下层值物化进目标文件；见 `setMaxPasses()` 的读-改-写。
 */
const STORES = new Map<string, ConfigStore<LoopPolicyConfig>>();

function storeFor(anchor: string, homeDir?: string): ConfigStore<LoopPolicyConfig> {
	const key = `${homeDir ?? ''}\0${anchor}`;
	const cached = STORES.get(key);
	if (cached) return cached;
	const store = createConfigStore<LoopPolicyConfig>({
		pluginName: REVIEW_CONFIG_PLUGIN,
		defaults: {},
		cwd: anchor,
		homeDir,
	});
	STORES.set(key, store);
	return store;
}

type LoopPolicyKey = 'maxPasses' | 'blockingLevels';
type ConfigScope = 'user' | 'project';

/** 该层的 `loopFixing` 段是否显式给了某个键（来源判定按**键**，不按「层存在」） */
function provides(layer: LoopPolicyConfig | null, key: LoopPolicyKey): boolean {
	const value = layer?.loopFixing?.[key];
	// 空数组也算「给了」：它会被判定为非法并回落默认，但来源仍应指向写它的那一层
	return value !== undefined;
}

/**
 * 两个键各被显式写在哪一层（`undefined` = 两层都没写）。
 *
 * 不能用 `store.getActiveSource()`：它回答的是「最后应用了哪一层」，项目文件里只要放了
 * 别的字段就会被报成 `project`——而面板据此决定 Space 写到哪一层，误判会把用户级偏好
 * 写进仓库共享的项目级文件（ADR-0146 D4/D5）。
 *
 * **一次读两层**：`readJsonFile()` 不缓存（每次都 `readFileSync` + `JSON.parse`），而
 * `readLoopPolicy()` 在面板每次按键（`rebuild()`）都会被调到——按键重复读盘是白付的。
 * 同一个值既做「生效来源」，也做写盘目标（`*Scope`），故只算一次、两处共用。
 */
function scopesOf(
	anchor: string,
	homeDir: string | undefined,
): Record<LoopPolicyKey, ConfigScope | undefined> {
	const paths = resolveConfigPaths(REVIEW_CONFIG_PLUGIN, { cwd: anchor, homeDir });
	const project = readJsonFile(paths.projectFile) as LoopPolicyConfig | null;
	const user = readJsonFile(paths.userFile) as LoopPolicyConfig | null;
	const scopeOf = (key: LoopPolicyKey): ConfigScope | undefined => {
		if (provides(project, key)) return 'project';
		if (provides(user, key)) return 'user';
		return undefined;
	};
	return { maxPasses: scopeOf('maxPasses'), blockingLevels: scopeOf('blockingLevels') };
}

/** 读出生效策略与各项来源；非法值回落默认并留日志（不静默） */
export function readLoopPolicy(opts?: AnchorOptions): LoopPolicy {
	const anchor = anchorCwd(opts);
	const merged = storeFor(anchor, opts?.homeDir).get().loopFixing ?? {};
	const scopes = scopesOf(anchor, opts?.homeDir);

	let maxPasses = DEFAULT_MAX_PASSES;
	let maxPassesAccepted = false;
	const rawMax = merged.maxPasses;
	if (rawMax !== undefined) {
		const check = parseMaxPasses(String(rawMax));
		if (check.ok) {
			maxPasses = check.value;
			maxPassesAccepted = true;
		} else {
			log.warn(
				'Ignoring invalid loopFixing.maxPasses=%s (%s); falling back to %d',
				String(rawMax),
				check.reason,
				DEFAULT_MAX_PASSES,
			);
		}
	}

	let blockingLevels: BlockingLevel[] = [...DEFAULT_BLOCKING_LEVELS];
	const configuredLevels = readConfiguredLevels(merged.blockingLevels);
	const blockingLevelsAccepted = configuredLevels !== null && configuredLevels.length > 0;
	if (configuredLevels === null) {
		// 未配置 → 默认，来源 default
	} else if (!blockingLevelsAccepted) {
		log.warn(
			'Ignoring invalid loopFixing.blockingLevels=%s; falling back to default %s',
			JSON.stringify(merged.blockingLevels),
			DEFAULT_BLOCKING_LEVELS.join('/'),
		);
	} else {
		blockingLevels = configuredLevels;
	}

	return {
		maxPasses,
		blockingLevels,
		// 非法值已回落默认时，来源不冒充设置层（`*Scope` 仍指向写它的那一层，供写盘用）
		maxPassesSource: maxPassesAccepted ? (scopes.maxPasses ?? 'default') : 'default',
		blockingLevelsSource: blockingLevelsAccepted
			? (scopes.blockingLevels ?? 'default')
			: 'default',
		maxPassesScope: scopes.maxPasses,
		blockingLevelsScope: scopes.blockingLevels,
	};
}

/** `loopFixing` 段（读-改-写的最小单位） */
type LoopFixingConfig = NonNullable<LoopPolicyConfig['loopFixing']>;

/**
 * 读-改-写某一层的顶层键：保留同层其他字段，只替换 `key`。
 *
 * 所有可落盘的配置写入（`loopFixing` 两个键、`doc` 段）都走这里（否则各写一份必演成
 * 「改一个抹掉另一个」）。文件存在但读不出来时必须报错退出——`readJsonFile` 只在日志里
 * 留一条 warn，继续写就会把整份文件覆盖成一个键，同层其它内容静默丢失。
 *
 * @returns 是否真的写入磁盘（失败原因已进日志）
 */
function writeTopLevelKey(
	key: string,
	nextValue: (current: unknown) => unknown,
	scope: 'user' | 'project',
	opts?: AnchorOptions,
): { ok: boolean; file: string } {
	const anchor = anchorCwd(opts);
	const paths = resolveConfigPaths(REVIEW_CONFIG_PLUGIN, {
		cwd: anchor,
		homeDir: opts?.homeDir,
	});
	const file = scope === 'user' ? paths.userFile : paths.projectFile;

	const existing = readJsonFile(file) as Record<string, unknown> | null;
	if (existing === null && existsSync(file)) {
		log.error('Refusing to overwrite unreadable config file %s (invalid JSON?)', file);
		return { ok: false, file };
	}

	try {
		writeJsonAtomic(file, { ...(existing ?? {}), [key]: nextValue(existing?.[key]) });
	} catch (error) {
		log.error(
			'Failed to write %s to %s: %s',
			key,
			file,
			error instanceof Error ? error.message : String(error),
		);
		return { ok: false, file };
	}
	// store 是每锚点缓存的：不重载就会继续把旧值报给面板与循环
	storeFor(anchor, opts?.homeDir).reload();
	return { ok: true, file };
}

/**
 * 写 `loopFixing` 段的单个键：保留同层其他字段，只替换这一个键。
 *
 * 面板与 `/review setting` 的每个可落盘设置项都走这里（两个键分属不同设置项，但落盘语义必须一致）。
 */
function writeLoopFixingKey(
	patch: (current: LoopFixingConfig) => LoopFixingConfig,
	scope: 'user' | 'project',
	opts?: AnchorOptions,
): { ok: true; file: string } | { ok: false } {
	const written = writeTopLevelKey(
		'loopFixing',
		(current) => patch({ ...((current as LoopFixingConfig | undefined) ?? {}) }),
		scope,
		opts,
	);
	return written.ok ? { ok: true, file: written.file } : { ok: false };
}

/**
 * 写上限。这是**唯一**的写入路径：面板与 `/review setting` 都走它，
 * 校验、合并已有文件、原子写都在这里完成。
 */
export function setMaxPasses(
	value: number,
	scope: 'user' | 'project',
	opts?: AnchorOptions,
): boolean {
	const check = parseMaxPasses(String(value));
	if (!check.ok) {
		log.warn('Refusing to write invalid maxPasses=%s (%s)', String(value), check.reason);
		return false;
	}

	const written = writeLoopFixingKey(
		(current) => ({ ...current, maxPasses: check.value }),
		scope,
		opts,
	);
	if (!written.ok) return false;
	log.info('loopFixing.maxPasses=%d written to %s scope (%s)', check.value, scope, written.file);
	return true;
}

/**
 * 写阻塞等级。与 `setMaxPasses` 共用同一条读-改-写（`writeLoopFixingKey`）：
 * 两个键分属不同设置项，但落盘语义必须一致（否则改一个会抹掉另一个）。
 */
export function setBlockingLevels(
	levels: readonly string[],
	scope: 'user' | 'project',
	opts?: AnchorOptions,
): boolean {
	const check = parseBlockingLevels(levels.join(','));
	if (!check.ok) {
		log.warn(
			'Refusing to write invalid blockingLevels=%s (%s)',
			JSON.stringify(levels),
			check.reason,
		);
		return false;
	}

	const written = writeLoopFixingKey(
		(current) => ({ ...current, blockingLevels: check.value }),
		scope,
		opts,
	);
	if (!written.ok) return false;
	log.info(
		'loopFixing.blockingLevels=%s written to %s scope (%s)',
		check.value.join('/'),
		scope,
		written.file,
	);
	return true;
}

/** 配置文件的各层路径（设置页展示来源与路径用） */
export function loopPolicyPaths(opts?: AnchorOptions): { userFile: string; projectFile: string } {
	const paths = resolveConfigPaths(REVIEW_CONFIG_PLUGIN, {
		cwd: anchorCwd(opts),
		homeDir: opts?.homeDir,
	});
	return { userFile: paths.userFile, projectFile: paths.projectFile };
}

/** 文稿评审的配置段（review 统一配置的 `doc` 键）；undefined = 尚未配置（调用方回退旧 doc-review 配置） */
export function readReviewDocSection(opts?: AnchorOptions): { doc: unknown; anchor: string } {
	const anchor = anchorCwd(opts);
	const merged = storeFor(anchor, opts?.homeDir).get() as LoopPolicyConfig & { doc?: unknown };
	return { doc: merged.doc, anchor };
}

/**
 * 写入 review 统一配置的 `doc` 段（只替换 doc 键，保留同层其他字段）。
 * TUI 只写用户层（与 doc-review 原口径一致）。
 */
export function writeReviewDocSection(
	doc: unknown,
	scope: 'user' | 'project' = 'user',
	opts?: AnchorOptions,
): { ok: boolean; file: string } {
	return writeTopLevelKey('doc', () => doc, scope, opts);
}
