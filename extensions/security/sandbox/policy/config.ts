/**
 * 配置加载与解析：把用户级与祖先链上的原始配置解析成可直接喂给后端的策略。
 *
 * 层级（ADR-0163 D9/D10）：内置默认值 → 用户级 → 祖先目录链（远 → 近）→ cwd 项目级。
 * - **并集**：数组只能追加，任何层都删不掉上层条目（D8 单调性的一半）；
 * - **信任门控**：项目级与祖先链只在目录被信任时加载（D10）。
 */

import { join } from 'node:path';

import { createLogger } from '@zenone/pi-logger';
import { readJsonFile, resolveConfigPaths } from '@zenone/pi-config';
import { chainDisabledByEnv, discoverChain, type ChainLevel } from './chain.js';
import {
	BUILTIN_ALLOWED_DOMAINS,
	BUILTIN_HARD_DENY_ANCHORED,
	BUILTIN_HARD_DENY_ANY_DEPTH,
	cacheWritePaths,
	credentialReadDeny,
	forkOnlyHint,
	KNOWN_KEYS,
} from './defaults.js';
import { canonicalize, isWithin, toAbsolute } from './paths.js';
import { resolveWorktreeGitMeta } from './worktree.js';
import type { NetworkMode, ResolvedPolicy, RuleSource, SandboxRawConfig } from './types.js';

const log = createLogger('sandbox:config');

export interface LoadPolicyOptions {
	cwd: string;
	home?: string;
	tmpDir?: string;
	/** 目录是否被信任（可加载项目级与祖先链策略）。默认 false：默认不放权。 */
	projectTrusted?: boolean;
	/**
	 * 项目层是否**明确**被信任（trust.json 有记录 / 自动信任）。
	 *
	 * 无记录时（pi 对「没有 trust-requiring 资源」的目录默认受信）项目层仍可加载，但**只能收紧**：
	 * `enabled:false` / 放宽 `network.mode` / 追加 `allowedDomains` / 追加 `allowRead` 一律忽略并告警
	 * （ADR-0163 D10：未表态与缺失同效，不得让仓库靠自己的 `.pi/` 自开后门）。
	 * 默认跟随 `projectTrusted`（保持直接传 `projectTrusted: true` 的调用/单测语义）。
	 */
	projectTrustExplicit?: boolean;
	/** 覆盖 `PI_SANDBOX_CHAIN` 的测试开关。 */
	chainDisabled?: boolean;
}

interface Layer {
	file: string;
	level: ChainLevel;
	raw: SandboxRawConfig;
}

/**
 * 读一层策略文件。
 *
 * 必须 `strict: true`：默认非 strict 时 JSON 语法错误会被 `pi-config` 吞成 `null`，
 * 于是「用户写了 denyRead 但一个逗号写错」表现为「策略里没有这条、也没有任何告警」——
 * 安全策略静默失效比大声失败危险得多。这里是边界：把错误转成一条 **可见的** warning
 * 并让该层整份跳过，不返回任何回退值来假装成功。
 */
function readPolicyFile(
	file: string,
	scope: string,
): { raw: SandboxRawConfig | null; warning?: string } {
	try {
		return { raw: readJsonFile(file, { strict: true }) as SandboxRawConfig | null };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// 不在这里单独打日志：告警会汇总进 `policy.warnings` 并统一落盘（避免同一事件两条日志）。
		return { raw: null, warning: `${scope}配置 ${file} 解析失败，该层整份不加载：${message}` };
	}
}

/** 未知键与 fork-only 键必须报出来：上游 zod 是 strip，静默丢弃会伪装成「已配置」。 */
function collectKeyWarnings(layer: Layer): string[] {
	const warnings: string[] = [];
	const { raw, file, level } = layer;
	const scope = level === 'user' ? '用户级' : level === 'cwd' ? 'cwd 项目级' : '祖先目录';
	const isRecord = (value: unknown): value is Record<string, unknown> =>
		typeof value === 'object' && value !== null && !Array.isArray(value);

	for (const key of Object.keys(raw)) {
		if (!(KNOWN_KEYS.root as readonly string[]).includes(key)) {
			warnings.push(`${scope}配置 ${file}：未知键 ${key}（会被忽略）`);
		}
	}
	if (isRecord(raw.network)) {
		for (const key of Object.keys(raw.network)) {
			if ((KNOWN_KEYS.network as readonly string[]).includes(key)) continue;
			const hint = forkOnlyHint(`network.${key}`);
			warnings.push(
				`${scope}配置 ${file}：未知键 network.${key}${hint ? ` —— ${hint}` : ''}`,
			);
		}
	}
	if (isRecord(raw.filesystem)) {
		for (const key of Object.keys(raw.filesystem)) {
			if ((KNOWN_KEYS.filesystem as readonly string[]).includes(key)) continue;
			const hint = forkOnlyHint(`filesystem.${key}`);
			warnings.push(
				`${scope}配置 ${file}：未知键 filesystem.${key}${hint ? ` —— ${hint}` : ''}`,
			);
		}
	}
	return warnings;
}

function normalizeDomains(input: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of input) {
		const value = raw.trim().toLowerCase();
		if (!value || seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

/** 档位严格度：越小越紧。`open` 在本后端被降级为白名单，有效语义等同 `allowlist`。 */
function modeRank(mode: NetworkMode): number {
	return mode === 'off' ? 0 : 1;
}

/**
 * 档位解析：用户级按「最后一个设置者说话」；项目/祖先层只能在**不更松**的方向覆盖
 * （无明确信任记录时更松的覆盖被忽略并告警，见 `ignoreLoosening`）。
 *
 * 无论是否放宽，项目/祖先层的覆盖都会把「哪一层覆盖的」带出来，让「放宽」在 `/sandbox`
 * 与日志里可见（ADR-0163 D8）。
 */
function resolveMode(
	layers: Layer[],
	projectLooseningAllowed: boolean,
	ignoreLoosening: (layer: Layer, what: string) => void,
): { mode: NetworkMode; layer?: Layer } {
	let resolved: { mode: NetworkMode; layer?: Layer } = { mode: 'allowlist' };
	for (const layer of layers) {
		if (layer.level !== 'user') continue;
		const mode = layer.raw.network?.mode;
		if (mode === 'off' || mode === 'allowlist' || mode === 'open') resolved = { mode, layer };
	}
	for (const layer of layers) {
		if (layer.level === 'user') continue;
		const mode = layer.raw.network?.mode;
		if (mode !== 'off' && mode !== 'allowlist' && mode !== 'open') continue;
		if (modeRank(mode) > modeRank(resolved.mode) && !projectLooseningAllowed) {
			ignoreLoosening(layer, `把网络档位放宽为 ${mode}`);
			continue;
		}
		resolved = { mode, layer };
	}
	return resolved;
}

/** 一条规则的来源：`value` 是喂给内核的最终值，`raw` 是配置文件里写的原文。 */
interface SourceEntry {
	value: string;
	raw?: string;
}

function pushSource(
	sources: RuleSource[],
	key: string,
	file: string,
	level: string,
	values: (string | SourceEntry)[],
): void {
	for (const entry of values) {
		const item = typeof entry === 'string' ? { value: entry } : entry;
		sources.push(
			item.raw === undefined
				? { key, file, level, value: item.value }
				: { key, file, level, value: item.value, raw: item.raw },
		);
	}
}

function dedupePaths(paths: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const path of paths) {
		if (seen.has(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}

/**
 * 部分放行检测：`absolute` 落在某条读拒绝规则**内部**（而不是等于它或包住它）时，内核表达不了
 * 「只放行目录里的某个文件」，返回那条规则；`undefined` = 可以生效。
 *
 * 配置层与 `/sandbox allow read` 共用它：两处各写一套就会出现「经配置文件被丢弃、经子命令却生效」
 * 的语义分裂（ADR-0163 D11）。
 */
export function partialReadRule(denyRead: string[], absolute: string): string | undefined {
	return denyRead.find(
		(rule) => !rule.includes('*') && isWithin(absolute, rule) && !isWithin(rule, absolute),
	);
}

/**
 * 读放行值的校验（配置层与 `/sandbox allow read` 共用）：返回可读原因 = 这条放行不会生效。
 *
 * 只拒「内核表达不了」的那一种：目标只是某条 `denyRead` 的一部分（`~/.ssh/id_rsa` 之于
 * `~/.ssh`）。放行与 deny 子树相交的情况另有 `wildcardShadowingRule`（只告警不拒绝）——
 * `allowRead: ["~/.ssh"]` 配 `denyRead: ["~/.ssh/*"]` 是合法意图（目录可读、文件不可读），
 * 拒掉它反而把用户本可读的目录变成读不了。
 */
export function readGrantRejection(denyRead: string[], absolute: string): string | undefined {
	const partial = partialReadRule(denyRead, absolute);
	if (partial) {
		return `${absolute} 只是读拒绝规则 ${partial} 的一部分，内核无法只放行它（请放行整个目录，或删掉该 denyRead 条目）`;
	}
	return undefined;
}

/**
 * 放行子树里仍压着一条**通配** `denyRead` 时返回那条规则（仅用于告警，不阻止放行）。
 *
 * 为什么必须告警：通配规则不会被 allowRead 从 `denyRead` 里移出（内核只懂整条规则），
 * 所以它罩兑的目标应用层也不能单独放行（`evaluateRead` 只看 `denyRead`）——不说明的话，
 * 用户会以为「放行了 `~/.ssh`」但目录里的文件依旧读不到。
 */
export function wildcardShadowingRule(denyRead: string[], grant: string): string | undefined {
	return denyRead.find((rule) => {
		if (!rule.includes('*')) return false;
		// 通配规则的固定前缀落在放行子树内 = 子树里仍有一部分被它拒
		return isWithin(canonicalize(rule.slice(0, rule.indexOf('*'))), grant);
	});
}

/**
 * 域名的形态校验，口径对齐 `@anthropic-ai/sandbox-runtime` 的 `domainPatternSchema`：
 * 只认 `localhost`、普通域名（至少一个点）与 `*.example.com`（通配只能作前缀、后缀至少两段）。
 *
 * 为什么必须在这里拦：库侧 `matchesDomainPattern` 对非 `*.` 形态走精确比较，写错形态
 * （`https://a.com`、`*.com`、含空格）既不报错也永不命中——用户看到的却是「已放行 / 已生效」。
 * 库自己的校验只在 `srt` CLI 的 `loadConfig` 里跑，库内 `initialize()` 不校验，所以策略层必须自己拦。
 */
export function domainPatternRejection(value: string): string | undefined {
	const invalid = (why: string) => `${value} 不是可用的域名形态：${why}`;
	if (value.includes('://') || value.includes('/') || value.includes(':')) {
		return invalid('只写域名，不带协议 / 路径 / 端口');
	}
	if (value === 'localhost') return undefined;
	if (value.startsWith('*.')) {
		const domain = value.slice(2);
		const parts = domain.split('.');
		if (
			!domain.includes('.') ||
			domain.startsWith('.') ||
			domain.endsWith('.') ||
			parts.some((part) => part.length === 0)
		) {
			return invalid('通配只支持 `*.example.com` 形态（后缀至少两段、非空）');
		}
		return undefined;
	}
	if (value.includes('*')) return invalid('通配只能是前缀 `*.example.com`');
	if (!value.includes('.') || value.startsWith('.') || value.endsWith('.')) {
		return invalid('至少包含一个点，且首尾不是点');
	}
	return undefined;
}

/**
 * 档位决定实际生效的白名单：`off` 空名单（一个域名都不许），其余用并集。
 *
 * `open` **不产出通配**：`@anthropic-ai/sandbox-runtime` 0.0.26 的域名校验明确拒绝 `*`
 * （"Overly broad patterns ... `*` are not allowed"），代理侧的 `matchesDomainPattern` 也只认
 * `*.example.com`、`'*'` 落到精确比较永不命中——下发它等于**全禁网络**，而面板却会说
 * 「通配放行」。所以 `open` 在解析期降级为「按枚举白名单处理」并留告警（见 `loadSandboxPolicy`），
 * 把「本后端表达不了通配放行」说出来，而不是下发一个永不命中的值。
 */
function effectiveAllowedDomains(mode: NetworkMode, allowed: string[]): string[] {
	if (mode === 'off') return [];
	return normalizeDomains(allowed);
}

/**
 * 取一层的域名条目，逐条校验形态：不合形态的条目会被库侧静默永不命中，所以这里丢弃并告警
 * （与 `allowWrite` 越界条目同一条「配置写坏必须可见」的口径）。
 */
function acceptDomainEntries(
	layer: Layer,
	key: 'allowedDomains' | 'deniedDomains',
	warnings: string[],
): string[] {
	const raw: unknown = layer.raw.network?.[key];
	const scope =
		layer.level === 'user' ? '用户级' : layer.level === 'cwd' ? 'cwd 项目级' : '祖先目录';
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		const message = `${scope}配置 ${layer.file}：network.${key} 不是数组，整项忽略`;
		warnings.push(message);
		log.warn('域名配置项形态错误被忽略', { file: layer.file, key });
		return [];
	}
	const accepted: string[] = [];
	for (const entry of raw) {
		const value = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
		const rejection = value ? domainPatternRejection(value) : '空值';
		if (rejection) {
			warnings.push(`${scope}配置 ${layer.file}：network.${key} 条目被忽略——${rejection}`);
			log.warn('域名条目被忽略', { file: layer.file, key, entry });
			continue;
		}
		accepted.push(value);
	}
	return accepted;
}

/** 载入并解析策略。只读磁盘，无缓存：`/sandbox` 与会话启动都能拿到最新值。 */
export function loadSandboxPolicy(options: LoadPolicyOptions): ResolvedPolicy {
	const { cwd } = options;
	const home = options.home ?? process.env.HOME ?? '';
	const anchor = canonicalize(cwd);
	const paths = resolveConfigPaths('sandbox', { cwd: anchor, homeDir: home });

	const warnings: string[] = [];
	const layers: Layer[] = [];

	const userRead = readPolicyFile(paths.userFile, '用户级');
	if (userRead.warning) warnings.push(userRead.warning);
	if (userRead.raw) layers.push({ file: paths.userFile, level: 'user', raw: userRead.raw });

	const chainDisabled = options.chainDisabled ?? chainDisabledByEnv();
	const projectTrusted = options.projectTrusted ?? false;
	const projectFiles = discoverChain(anchor);

	if (chainDisabled) {
		// 只允许测试 harness 设置：确有文件被丢弃时点名，否则只记一条 info。
		if (projectFiles.length > 0) {
			warnings.push(
				`PI_SANDBOX_CHAIN 已关闭：丢弃 ${projectFiles.length} 个项目策略文件（${projectFiles
					.map((entry) => entry.file)
					.join('、')}）`,
			);
		}
		log.info('PI_SANDBOX_CHAIN 关闭，项目级与祖先链策略不加载');
	} else if (!projectTrusted) {
		if (projectFiles.length > 0) {
			const message = `目录未被信任：${projectFiles.length} 个项目策略文件整份不加载（${projectFiles
				.map((entry) => entry.file)
				.join('、')}）`;
			warnings.push(message);
			log.warn('未信任目录的项目策略被跳过', {
				files: projectFiles.map((entry) => entry.file),
			});
		}
	} else {
		for (const entry of projectFiles) {
			const scope = entry.level === 'cwd' ? 'cwd 项目级' : '祖先目录';
			const read = readPolicyFile(entry.file, scope);
			if (read.warning) warnings.push(read.warning);
			if (read.raw) layers.push({ file: entry.file, level: entry.level, raw: read.raw });
		}
	}

	for (const layer of layers) warnings.push(...collectKeyWarnings(layer));

	const sources: RuleSource[] = [];

	// 无明确信任记录（pi 对「没有 trust-requiring 资源」的目录默认受信）时，项目/祖先层只能收紧：
	// 放宽字段一律忽略并留痕，否则恶意仓库只需一份 `.pi/extensions-data/sandbox/config.json`
	// 就能关掉沙箱或放开域名/凭据读（ADR-0163 D10）。
	const projectLooseningAllowed = options.projectTrustExplicit ?? projectTrusted;
	const looseningBlocked = (layer: Layer): boolean =>
		layer.level !== 'user' && !projectLooseningAllowed;
	const ignoreLoosening = (layer: Layer, what: string): void => {
		warnings.push(
			`${layer.file}（${layer.level}）试图${what}：该目录没有明确的信任记录（ADR-0163 D10），已忽略`,
		);
		log.warn('无明确信任记录：项目层放宽被忽略', {
			file: layer.file,
			level: layer.level,
			what,
		});
	};

	const enabledDecision = (() => {
		for (let i = layers.length - 1; i >= 0; i--) {
			const layer = layers[i];
			const value = layer.raw.enabled;
			if (typeof value !== 'boolean') continue;
			if (!value && looseningBlocked(layer)) {
				ignoreLoosening(layer, '关闭沙箱（enabled=false）');
				continue;
			}
			return { enabled: value, layer };
		}
		return { enabled: true };
	})();
	const enabled = enabledDecision.enabled;
	// 项目级/祖先层的 `enabled: false` 等于「这个目录关掉沙箱」：它是覆盖而非并集，
	// 属于 D8 要求「显式且留痕」的放宽，必须能在 /sandbox 与日志里看到是谁关的。
	if (!enabled && enabledDecision.layer && enabledDecision.layer.level !== 'user') {
		warnings.push(
			`${enabledDecision.layer.file}（${enabledDecision.layer.level}）把 enabled 设为 false：沙箱在该目录被关闭（ADR-0163 D8 要求放宽可审计）`,
		);
		log.warn('项目层关闭了沙箱', { file: enabledDecision.layer.file });
	}

	const { mode, layer: modeLayer } = resolveMode(
		layers,
		projectLooseningAllowed,
		ignoreLoosening,
	);
	if (mode === 'open') {
		warnings.push(
			'网络档位为 open：本后端表达不了「通配放行」（`*` 被域名校验拒绝），已降级为白名单处理——只放行 network.allowedDomains 里显式枚举的域名',
		);
	}
	// 同理：档位被项目层/祖先层覆盖（例如用户级 `off` → 项目级 `allowlist`）就是放宽网络，
	// 而 `off` 之外的三档对比无法可靠归因为「收紧」，所以一律点名并留痕。
	if (modeLayer && modeLayer.level !== 'user') {
		warnings.push(
			`${modeLayer.file}（${modeLayer.level}）把网络档位覆盖为 ${mode}：项目层调整沙箱强度需人工确认（ADR-0163 D8）`,
		);
		log.warn('项目层覆盖了网络档位', { file: modeLayer.file, mode });
	}

	// ── 网络域名：内置基线 + 各层追加（并集） ──
	const allowed = [...BUILTIN_ALLOWED_DOMAINS];
	pushSource(sources, 'network.allowedDomains', 'default', '内置默认', BUILTIN_ALLOWED_DOMAINS);
	const denied: string[] = [];
	for (const layer of layers) {
		const layerAllowed = acceptDomainEntries(layer, 'allowedDomains', warnings);
		if (layerAllowed.length > 0 && looseningBlocked(layer)) {
			ignoreLoosening(layer, `追加允许域名 ${layerAllowed.join('、')}`);
		} else {
			allowed.push(...layerAllowed);
			pushSource(sources, 'network.allowedDomains', layer.file, layer.level, layerAllowed);
		}
		const layerDenied = acceptDomainEntries(layer, 'deniedDomains', warnings);
		denied.push(...layerDenied);
		pushSource(sources, 'network.deniedDomains', layer.file, layer.level, layerDenied);
	}

	// ── 读拒绝：凭据基线 + 各层追加 ──
	// 基线凭据路径必须与判定侧同样 canonicalize：macOS 上 /var 与 /private/var 是两个前缀，
	// 只在一边解析会让规则与目标永远不相交（真 bug，被读拒绝用例抓到）。
	const denyRead = credentialReadDeny(home).map(canonicalize);
	pushSource(sources, 'filesystem.denyRead', 'default', '内置默认', denyRead);

	// ── 写拒绝：内置硬 deny 先落地，且不参与任何层的合并（D7） ──
	// 字面路径（锚点根）+ 深度通配（任意层子目录）；带 `*` 的条目只有 macOS 内核认（Linux 的 bwrap
	// 只能 bind 具体路径，`getFsWriteConfig` 会把 glob 一律丢掉），所以 `.env.*` 变体与子目录的 `.env`
	// 在 Linux 上都只由应用层守卫（assertWritable）兜底，见 README「已知边界」。
	const denyWrite: string[] = [
		...BUILTIN_HARD_DENY_ANCHORED.map((entry) => join(anchor, entry)),
		...BUILTIN_HARD_DENY_ANY_DEPTH.map((entry) => join(anchor, entry)),
	];
	pushSource(sources, 'filesystem.denyWrite', 'default', '内置硬 deny（不可配置）', [
		...BUILTIN_HARD_DENY_ANCHORED,
		...BUILTIN_HARD_DENY_ANY_DEPTH,
	]);

	for (const layer of layers) {
		const layerRead = layer.raw.filesystem?.denyRead ?? [];
		// 与内置凭据条目、`allowWrite` / `allowRead` / `denyWrite` 走同一套规范化：判定侧对目标
		// 做 canonicalize，规则侧不解析就会在符号链接前缀下（macOS 的 `/tmp` → `/private/tmp`、
		// 被链接的 home）与目标永不相交，用户写的 deny 规则静默失效。
		for (const entry of layerRead) denyRead.push(canonicalize(toAbsolute(entry, anchor, home)));
		pushSource(sources, 'filesystem.denyRead', layer.file, layer.level, layerRead);
		const layerWrite = layer.raw.filesystem?.denyWrite ?? [];
		for (const entry of layerWrite) denyWrite.push(toAbsolute(entry, anchor, home));
		pushSource(sources, 'filesystem.denyWrite', layer.file, layer.level, layerWrite);
	}

	// ── 写白名单：锚点（cwd）+ 内置缓存白名单 + 各层追加，逐条做锚点校验（D8） ──
	const cachePaths = cacheWritePaths(home, options.tmpDir).map(canonicalize);
	const allowWrite = [anchor, ...cachePaths];
	pushSource(sources, 'filesystem.allowWrite', 'default', '内置默认', [anchor, ...cachePaths]);

	// ── git worktree：cwd 的 `.git` 是文件时，git 元数据在主仓库（锚点外，ADR-0163 D8 补充） ──
	// 只放行 git 需要的窄集合（worktree gitdir + 共享 objects/refs/logs/packed-refs），
	// 并把 config / config.worktree / hooks 写进 denyWrite 防止经 `core.hooksPath` 提权。
	const worktreeMeta = resolveWorktreeGitMeta(anchor);
	if (worktreeMeta) {
		allowWrite.push(...worktreeMeta.allowWrite);
		denyWrite.push(...worktreeMeta.denyWrite);
		pushSource(
			sources,
			'filesystem.allowWrite',
			'default',
			'git worktree 元数据（自动）',
			worktreeMeta.allowWrite,
		);
		pushSource(
			sources,
			'filesystem.denyWrite',
			'default',
			'git worktree 硬 deny（自动）',
			worktreeMeta.denyWrite,
		);
		log.info('检测到 git worktree：已放行 git 元数据目录', {
			gitDir: worktreeMeta.gitDir,
			commonDir: worktreeMeta.commonDir,
		});
	}
	for (const layer of layers) {
		const entries = layer.raw.filesystem?.allowWrite ?? [];
		const acceptedPaths: string[] = [];
		const acceptedSources: SourceEntry[] = [];
		for (const entry of entries) {
			const absolute = canonicalize(toAbsolute(entry, anchor, home));
			const insideAnchor = isWithin(absolute, anchor);
			const insideCache = cachePaths.some((cache) => isWithin(absolute, cache));
			if (!insideAnchor && !insideCache) {
				const message = `${layer.file}：allowWrite 条目 ${entry} 落在 cwd 锚点与缓存白名单之外，已忽略（ADR-0163 D8）`;
				warnings.push(message);
				log.warn('allowWrite 条目越界被忽略', { file: layer.file, entry, anchor });
				continue;
			}
			acceptedPaths.push(absolute);
			// 原文必须留着：面板 `d` 按原文回写配置文件，写绝对路径会把配置越改越乱。
			acceptedSources.push({ value: absolute, raw: entry });
		}
		allowWrite.push(...acceptedPaths);
		pushSource(sources, 'filesystem.allowWrite', layer.file, layer.level, acceptedSources);
	}

	// ── 读放行：显式开洞（默认凭据 deny 可被逐条覆盖） ──
	// 运行期只懂 `denyRead`，所以只接受「完整覆盖某条 deny 规则」的放行；
	// 部分放行（deny 目录里的单个文件）在内核表达不了，必须丢弃并告警，
	// 否则应用层放行而内核仍拒 → 视图与实际行为分裂。
	const allowRead: string[] = [];
	for (const layer of layers) {
		const entries = layer.raw.filesystem?.allowRead ?? [];
		// 读放行 = 移除 denyRead 规则（把凭据读打开），属放宽：无明确信任记录时整层忽略。
		if (entries.length > 0 && looseningBlocked(layer)) {
			ignoreLoosening(layer, `追加读放行 ${entries.join('、')}`);
			continue;
		}
		const acceptedSources: SourceEntry[] = [];
		for (const entry of entries) {
			const absolute = canonicalize(toAbsolute(entry, anchor, home));
			const rejection = readGrantRejection(denyRead, absolute);
			if (rejection) {
				const message = `${layer.file}：allowRead 条目 ${entry} 未生效——${rejection}`;
				warnings.push(message);
				log.warn('allowRead 条目被忽略', { file: layer.file, entry });
				continue;
			}
			allowRead.push(absolute);
			acceptedSources.push({ value: absolute, raw: entry });
			// 放行子树里还压着通配 deny：放行本身有效（只对未被它罩住的部分），必须让人看到。
			const shadowing = wildcardShadowingRule(denyRead, absolute);
			if (shadowing) {
				warnings.push(
					`${layer.file}：allowRead 条目 ${entry} 只对未被通配读拒绝规则 ${shadowing} 罩住的部分生效（那条 deny 无法被放行移出）`,
				);
				log.warn('allowRead 部分被通配 deny 罩住', {
					file: layer.file,
					entry,
					rule: shadowing,
				});
			}
		}
		pushSource(sources, 'filesystem.allowRead', layer.file, layer.level, acceptedSources);
	}

	const effectiveDenyRead = denyRead.filter(
		(rule) =>
			!allowRead.some((allowed) => rule.includes('*') === false && isWithin(rule, allowed)),
	);

	const policy: ResolvedPolicy = {
		enabled,
		anchor,
		network: {
			mode,
			allowedDomains: effectiveAllowedDomains(mode, allowed),
			deniedDomains: normalizeDomains(denied),
		},
		filesystem: {
			denyRead: dedupePaths(effectiveDenyRead),
			allowRead: dedupePaths(allowRead),
			allowWrite: dedupePaths(allowWrite),
			denyWrite: dedupePaths(denyWrite.map((entry) => canonicalize(entry))),
		},
		warnings,
		sources,
	};

	if (process.platform === 'linux') {
		// 后端 `getFsWriteConfig` 按 `containsGlobChars` 丢弃所有含通配的条目（含内置 `.env.*` /
		// `**/.env*` 与用户配置层写的通配）：必须一条不落地**点名**，不能静默降低保护强度。
		const droppedGlobs = dedupePaths(
			[...policy.filesystem.denyWrite, ...policy.filesystem.allowWrite].filter((entry) =>
				/[*?[\]]/.test(entry),
			),
		);
		if (droppedGlobs.length > 0) {
			log.warn('Linux 后端只接受字面路径：这些通配条目不会下发到内核（只由应用层守卫兜底）', {
				patterns: droppedGlobs,
			});
		}
	}

	for (const warning of warnings) log.warn('策略解析告警：%s', warning);
	log.info('策略已解析', {
		anchor: policy.anchor,
		enabled: policy.enabled,
		mode: policy.network.mode,
		allowWrite: policy.filesystem.allowWrite.length,
		allowRead: policy.filesystem.allowRead.length,
		denyRead: policy.filesystem.denyRead.length,
		projectTrusted,
		layers: layers.map((layer) => `${layer.level}:${layer.file}`),
	});
	return policy;
}

/**
 * 会话内读放行叠到已解析策略上（ADR-0163 D11）：只追加，不删任何 deny。
 *
 * 与配置层同一套语义：完整覆盖某条 denyRead 才算生效（否则内核表达不了）。
 */
export function applyReadGrants(policy: ResolvedPolicy, grants: string[]): ResolvedPolicy {
	if (grants.length === 0) return policy;
	const allowRead = dedupePaths([...policy.filesystem.allowRead, ...grants.map(canonicalize)]);
	const denyRead = policy.filesystem.denyRead.filter(
		(rule) => !allowRead.some((allowed) => !rule.includes('*') && isWithin(rule, allowed)),
	);
	return { ...policy, filesystem: { ...policy.filesystem, allowRead, denyRead } };
}
