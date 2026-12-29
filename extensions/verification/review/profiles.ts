/**
 * review / profiles — 审查方案注册表与按需资源加载
 *
 * 为什么分两级：`config.json` 是轻量注册表（id/label/verb 等元数据），而每个方案的
 * `prompt.md`（~20KB × 3）与 `verdict.json` 只有在真正执行该方案时才用得上。
 * 启动阶段（模块加载 + 会话恢复）只允许读 `config.json` 元数据，不得读取任何
 * prompt.md / verdict.json（工单 01 的懒加载契约）。
 *
 * 资源按需读取并缓存（进程内复用），缺节 / verdict 规则缺键仍在首次加载该方案时
 * fail-fast；启动期的完整性保障由 vitest 静态资产测试承担。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

/** 第一屏方案选择器里「文稿评审」的特殊选项值（不是代码类 scheme profile） */
export const DOC_REVIEW_OPTION_ID = 'doc-review';

export interface VerdictRule {
	safeValues: string[];
	blockingValues: string[];
	headings: string[];
	stopHeadings: string[];
}

export interface FindingsRule {
	headings: string[];
	boundaryHeadings: string[];
}

export interface FindingLineRule {
	priorityTag: string;
	excludeDefinitionPatterns: string[];
	excludePlaceholderPatterns: string[];
}

export interface ProfileConfig {
	id: string;
	label: string;
	verb: string;
	object: string;
	/**
	 * 快照目标（`folder`）用的名词。
	 *
	 * `object` 是**差异**名词（如「代码变更」），拼进「审查文件夹/文件的…」会与「快照模式看全量、
	 * 无 diff」自相矛盾，故快照档单独取词（缺省回落 `object`）。
	 */
	snapshotObject?: string;
	/** 选择器里的一行说明（缺省 = 无说明） */
	description?: string;
	/** 项目级审查指南文件名；缺省 = 该方案不加载项目指南文件 */
	guidelinesFile?: string;
	/**
	 * 是否提供循环修复（缺省 true）。
	 *
	 * false 的语义是「不允许扩展驱动模型自动改写被审工件」——因此既不提供循环入口，
	 * 也就不需要判定结束条件（`verdict.json` 不读、不存在）。
	 */
	supportsLoopFixing?: boolean;
	/** 直接带目标的入口（`/review staged` 等）缺省使用哪个方案；全表至多一个 */
	default?: boolean;
}

export interface ReviewProfile {
	id: string;
	label: string;
	verb: string;
	object: string;
	snapshotObject: string;
	description: string;
	isDefault: boolean;
	guidelinesFile?: string;
	supportsLoopFixing: boolean;
	prompts: Map<string, string>;
	verdict?: VerdictRule;
	findings?: FindingsRule;
	findingLine?: FindingLineRule;
}

/** prompt.md 的 section 白名单（`## <section>` 分节，正文内 `## ` 标题不属于分节符） */
export const PROMPT_SECTIONS = [
	'rubric',
	'staged',
	'uncommitted',
	'localChanges',
	'baseBranch',
	'baseBranchFallback',
	'commit',
	'commitWithTitle',
	'sinceCommit',
	'sinceCommitWithTitle',
	'pullRequest',
	'pullRequestFallback',
	'folder',
	'summary',
	'fix',
] as const;

/**
 * 文件读取的最小接缝：测试可替换/监视它，证明「启动加载阶段不读 prompt.md / verdict.json」。
 * 生产路径直接走 `readFileSync`，不引入额外抽象。
 */
export const profileFsOps = {
	readFileSync(path: string): string {
		return readFileSync(path, 'utf-8');
	},
};

/** 解析 prompt.md：按 `## <section>` 分节，section 名需在 PROMPT_SECTIONS 白名单内 */
export function parsePromptSections(md: string): Map<string, string> {
	const sections = new Map<string, string>();
	const lines = md.split('\n');
	let current: string | null = null;
	let buf: string[] = [];

	for (const line of lines) {
		const m = line.match(/^##\s+(.+?)\s*$/);
		const name = m ? m[1].trim() : null;
		if (m && name && (PROMPT_SECTIONS as readonly string[]).includes(name)) {
			if (current) sections.set(current, buf.join('\n').trim());
			current = name;
			buf = [];
		} else if (current) {
			buf.push(line);
		}
	}
	if (current) sections.set(current, buf.join('\n').trim());
	return sections;
}

/**
 * 校验 verdict.json 的三块规则齐全。
 *
 * `JSON.parse(...) as T` 只做类型断言、不做键校验：少一个键的后果**不是**加载失败，而是
 * `hasBlockingFindings` 静默返回 false —— 循环修复第一轮就宣告「无阻塞问题」收尾。
 * 因此声明支持循环修复的方案必须在加载期 fail-fast。
 */
export function assertLoopRules(
	profileId: string,
	parsed: { verdict?: VerdictRule; findings?: FindingsRule; findingLine?: FindingLineRule },
): void {
	const missing = (['verdict', 'findings', 'findingLine'] as const).filter((key) => {
		const rule = parsed[key];
		return !rule || typeof rule !== 'object';
	});
	if (missing.length > 0) {
		throw new Error(
			`profile "${profileId}" 提供循环修复，但 verdict.json 缺少规则: ${missing.join(', ')}`,
		);
	}
}

interface ProfileResources {
	prompts: Map<string, string>;
	verdict?: VerdictRule;
	findings?: FindingsRule;
	findingLine?: FindingLineRule;
}

let cachedMetas: ReviewProfile[] | undefined;
let cachedDefault: ReviewProfile | undefined;
const resourceCache = new Map<string, ProfileResources>();

/** 读取 `config.json` 的原始注册表（不读任何提示词/判定规则） */
function readProfileConfigs(): ProfileConfig[] {
	const configRaw = profileFsOps.readFileSync(join(PLUGIN_DIR, 'config.json'));
	let config: { profiles: ProfileConfig[] };
	try {
		config = JSON.parse(configRaw) as { profiles: ProfileConfig[] };
	} catch (error) {
		throw new Error(
			`config.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const profiles = config.profiles ?? [];
	if (profiles.length === 0) throw new Error('review: config.json 未声明任何 profile');
	const explicitDefaults = profiles.filter((p) => p.default === true);
	if (explicitDefaults.length > 1) {
		throw new Error(
			`review: config.json 有多个 default profile (${explicitDefaults.map((p) => p.id).join(', ')})，至多允许一个`,
		);
	}
	return profiles;
}

function toProfileMeta(config: ProfileConfig): ReviewProfile {
	return {
		id: config.id,
		label: config.label,
		verb: config.verb,
		object: config.object,
		snapshotObject: config.snapshotObject ?? config.object,
		description: config.description ?? '',
		isDefault: config.default === true,
		guidelinesFile: config.guidelinesFile,
		supportsLoopFixing: config.supportsLoopFixing !== false,
		// 元数据态：资源尚未读取（hydrateProfile() 才补全）
		prompts: new Map(),
		verdict: undefined,
		findings: undefined,
		findingLine: undefined,
	};
}

/** 读取轻量的方案注册表元数据（首次调用时读 config.json 并缓存） */
export function loadProfileMetas(): ReviewProfile[] {
	return readProfileConfigs().map(toProfileMeta);
}

export function getProfileMetas(): ReviewProfile[] {
	if (!cachedMetas) cachedMetas = loadProfileMetas();
	return cachedMetas;
}

export function getDefaultProfile(): ReviewProfile {
	if (!cachedDefault) {
		const metas = getProfileMetas();
		const found = metas.find((p) => p.isDefault) ?? metas[0];
		if (!found) throw new Error('review: config.json 未声明任何 profile');
		cachedDefault = found;
	}
	return cachedDefault;
}

/** 按 id 取方案元数据；未知 id / 未指定一律回落默认方案（与旧 `getProfile()` 同口径） */
export function getProfile(id: string | undefined): ReviewProfile {
	if (!id) return getDefaultProfile();
	return getProfileMetas().find((p) => p.id === id) ?? getDefaultProfile();
}

/**
 * 方案选择器的初始光标：**上次用过的方案**；从未记录，或该 id 已不存在（改名 / 删档）时回落默认方案。
 *
 * 兜底必须与 `getProfile()` 同一口径：否则同一份过期状态在选择器里落到第 0 项、
 * 在 `/review staged` 里落到默认方案，「未知 profile id」就有了两种解释。
 * 抽成导出的纯函数是为了可被单测直接钉住（`showProfileSelector()` 在 `ctx.ui.custom` 内部）。
 */
export function resolveInitialProfileIndex(lastUsedId: string | undefined): number {
	const metas = getProfileMetas();
	// 文稿评审固定排在代码类方案之后的最后一项（index = metas.length）
	if (lastUsedId === DOC_REVIEW_OPTION_ID) return metas.length;
	const found = metas.findIndex((p) => p.id === lastUsedId);
	return found >= 0 ? found : metas.indexOf(getDefaultProfile());
}

/** 读取某个方案的资源（prompt.md + verdict.json）并缓存；缺节/损坏在此 fail-fast */
export function loadProfileResources(profile: ReviewProfile): ProfileResources {
	const cached = resourceCache.get(profile.id);
	if (cached) return cached;

	const dir = join(PLUGIN_DIR, 'profiles', profile.id);
	const promptMd = profileFsOps.readFileSync(join(dir, 'prompt.md'));

	let verdict: { verdict?: VerdictRule; findings?: FindingsRule; findingLine?: FindingLineRule } =
		{};
	if (profile.supportsLoopFixing) {
		const verdictPath = join(dir, 'verdict.json');
		let verdictRaw: string;
		try {
			verdictRaw = profileFsOps.readFileSync(verdictPath);
		} catch {
			throw new Error(
				`profile "${profile.id}" 提供循环修复，但缺少 verdict.json: ${verdictPath}`,
			);
		}
		try {
			verdict = JSON.parse(verdictRaw) as {
				verdict?: VerdictRule;
				findings?: FindingsRule;
				findingLine?: FindingLineRule;
			};
		} catch (error) {
			throw new Error(
				`profile "${profile.id}" 的 verdict.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		assertLoopRules(profile.id, verdict);
	}

	const prompts = parsePromptSections(promptMd);
	for (const sec of PROMPT_SECTIONS) {
		if (!prompts.has(sec)) {
			throw new Error(`profile "${profile.id}" 缺少 prompt section: ${sec}`);
		}
	}

	const resources: ProfileResources = {
		prompts,
		verdict: verdict.verdict,
		findings: verdict.findings,
		findingLine: verdict.findingLine,
	};
	resourceCache.set(profile.id, resources);
	return resources;
}

/**
 * 把元数据态方案按需补全为可执行方案（带提示词与判定规则），命中缓存则零 IO。
 *
 * 合成方案（注册表里没有的 id，测试常用）原样返回，避免测试被迫伪造磁盘文件。
 */
export function hydrateProfile(profile: ReviewProfile): ReviewProfile {
	if (profile.prompts.size > 0) return profile;
	const meta = getProfileMetas().find((p) => p.id === profile.id);
	if (!meta) return profile;
	const resources = loadProfileResources(meta);
	return { ...profile, ...resources };
}

/** 加载单个 profile 的全部资源（供 `loadProfiles()` 与测试使用） */
function loadFullProfile(config: ProfileConfig): ReviewProfile {
	const meta = toProfileMeta(config);
	const resources = loadProfileResources(meta);
	return { ...meta, ...resources };
}

/** 加载全部 profile（config.json 注册表顺序即选择器顺序）；会同步读全部 prompt/verdict */
export function loadProfiles(): ReviewProfile[] {
	return readProfileConfigs().map(loadFullProfile);
}

/** 测试用：清空元数据与资源缓存（验证「启动零读盘」/「按需加载一次」时重置状态） */
export function resetProfileCachesForTest(): void {
	cachedMetas = undefined;
	cachedDefault = undefined;
	resourceCache.clear();
}
