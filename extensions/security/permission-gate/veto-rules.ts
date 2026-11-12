/**
 * permission-gate — 确定性否决的规则化与解除（ADR-0078 D6/D7，票 04/05）
 *
 * 否决是**审计派生**的（每次读取重算），所以"删除/调窄"必须另存：
 * 用户级 `veto-overrides.json` 按形状键记录 `{removed, width, command, at}`，
 * 读取时生效集合 = 派生条目 − 已解除 + 宽度覆盖。审计保持 append-only。
 *
 * 宽度语义（与手动放行共用同一套词，ADR-0078 D1）：
 *   verb-target（默认）= 同动词 + 同目标父目录族；exact = 仅当时那一条命令。
 * 调窄到 exact 后，同族其他命令重新回到正常判定路径。
 */

import { createStateStore, readJsonFile, writeJsonAtomic } from '@zenone/pi-state';
import { createLogger } from '@zenone/pi-logger';
import { auditFileSignature, listAuditFiles, readAuditFile, type AuditEntry } from './audit-log.js';
import { readDeclinedEntries, type AuditRowReader } from './decision-history.js';
import { ruleMatches, type RuleWidth } from './rule-shape.js';

const log = createLogger('permission-gate:veto');

export interface VetoOverride {
	/** 已解除（面板删除）；缺省 = 仍然生效 */
	removed?: boolean;
	/** 宽度覆盖（面板调窄/调宽）；缺省 = verb-target */
	width?: RuleWidth;
	/** 产生该否决的命令原文（调窄到 exact 时需要它来做逐字比对） */
	command?: string;
	at: string;
}

interface VetoOverrideState {
	overrides: Record<string, VetoOverride>;
}

let store: ReturnType<typeof createStateStore<VetoOverrideState>> | null = null;

function getStore(): ReturnType<typeof createStateStore<VetoOverrideState>> {
	if (!store) {
		store = createStateStore<VetoOverrideState>({
			pluginName: 'permission-gate',
			defaults: { overrides: {} },
			fileName: 'veto-overrides.json',
		});
	}
	return store;
}

/** 测试专用：用注入的 homeDir/cwd 重建 store */
export function resetVetoRulesStore(opts?: { homeDir?: string; cwd?: string }): void {
	invalidateVetoCache();
	store = createStateStore<VetoOverrideState>({
		pluginName: 'permission-gate',
		defaults: { overrides: {} },
		fileName: 'veto-overrides.json',
		homeDir: opts?.homeDir,
		cwd: opts?.cwd,
	});
}

/** 用户级文件路径（override 只写用户级：机器无关的"我解除过什么"） */
function userFile(): string | undefined {
	return getStore().getPaths().userFile;
}

function readOverrides(): Record<string, VetoOverride> {
	try {
		const file = userFile();
		if (!file) return {};
		const layer = readJsonFile(file);
		return (layer?.overrides as Record<string, VetoOverride> | undefined) ?? {};
	} catch (err) {
		// 状态文件读不出来时**不能**当作"没有解除"静默继续：那会让已删除的否决复活。
		// 但也不能让闸门整体崩掉——放进日志并让调用方看到空表（fail-closed 的方向是"多问"）。
		log.warn('veto overrides 读取失败，按空表处理（可能导致已解除的否决复活）：%s', err);
		return {};
	}
}

/**
 * 写 override 表。
 *
 * 必须直写 JSON（不用 StateStore.upsert）：upsert 是 merge 语义，**删不掉键**——
 * 而"清除 override"恰恰需要删键，否则解除记录会永久积压。
 * 读改写保留同文件里的其他字段（与 manual-strategies 的 writeLayer 同款约定）。
 */
function writeOverrides(overrides: Record<string, VetoOverride>): void {
	const file = userFile();
	if (!file) {
		log.warn('veto overrides 写入失败：未解析到用户级配置路径');
		return;
	}
	const layer = readJsonFile(file) ?? {};
	writeJsonAtomic(file, { ...layer, overrides });
	getStore().reload();
	// override 表**不进**派生缓存的键：它每次派生都重新读（小文件），所以本进程与其他进程的
	// 写入都即时生效，不需要在这里挂失效钩子。
}

export interface VetoRule {
	/** 形状键（派生自审计，稳定） */
	key: string;
	/** 产生该否决的命令原文 */
	command: string;
	/** 记录该拒绝时的会话 cwd（相对父目录据此还原） */
	cwd: string;
	ts: string;
	/** 生效宽度：默认 verb-target，可被 override 改 */
	width: RuleWidth;
	/** 已被用户解除（面板默认不展示为"生效中"，但可恢复） */
	removed: boolean;
	/** 宽度是否被用户改过（面板标注） */
	overridden: boolean;
}

export interface ListVetoRulesOptions {
	projectKey: string;
	cwd: string;
	days?: number;
	/**
	 * 注入分片读取器（见 AuditRowReader）。
	 *
	 * 传了它就是**唯一**数据源：本函数不做任何缓存/旁路读取，所有分片都经它读。
	 * 闸门热路径请用 {@link activeVetoRules}（它按分片可变性缓存，且不接受注入读取器，
	 * 避免「注入的 rows 在缓存命中时被静默忽略」这类两种语义混用）。
	 */
	rows?: AuditRowReader;
	/** 注入分片清单（与 rows 配套）；缺省 = listAuditFiles()（见 ReadDeclinedEntriesOptions） */
	files?: readonly string[];
}

/** 派生 + override 合并后的全部否决规则（含已解除，按时间倒序） */
export function listVetoRules(opts: ListVetoRulesOptions): VetoRule[] {
	const overrides = readOverrides();
	return readDeclinedEntries({
		projectKey: opts.projectKey,
		cwd: opts.cwd,
		...(opts.days === undefined ? {} : { days: opts.days }),
		rows: opts.rows,
		files: opts.files,
	}).map((entry) => {
		const o = overrides[entry.key];
		return {
			key: entry.key,
			command: o?.command ?? entry.command,
			cwd: entry.cwd,
			ts: entry.ts,
			width: o?.width ?? 'verb-target',
			// 解除只对**该时刻之前**的拒绝有效：否则一条 tombstone 会把之后同形状的新拒绝
			// 也一并判为已解除（「拒绝即记忆」在这里静默失效，且 UI 已看不到可撤销的痕迹）。
			removed: o?.removed === true && o.at >= entry.ts,
			overridden: o?.width !== undefined,
		};
	});
}

// ── 闸门路径的派生缓存 ──
// `tool_call` 热路径每次拦截都要派生否决集，而否决要覆盖整个保留期（默认 365 天）：
// 实测 76 分片 / 18MB ≈ 120ms 同步读盘 + 逐行 JSON.parse，且随保留期线性增长。
//
// 分片按**可变性**分两类，这是缓存能命中的前提：每次拦截都会往当天分片追加一条审计，
// 若把当天分片算进签名，签名必然每次都变（实测缓存命中率为 0，等于没优化）。
//   · 历史分片（< 今天）：跨天后不再被本进程/其他进程追加 → 解析结果按签名缓存。
//     签名（名 + 大小 + mtime）覆盖 cleanup 删除，以及跨天边界上仍往昨天分片追加的迟到写入。
//   · 当天分片：每次必读（单文件，毫秒量级）。
// override 表不参与缓存：每次派生重新读（小文件），本进程与其他进程的写入都即时生效。
// 不得把 override 以任何形式固化进缓存结果，否则「解除/调窄」会滞后。
//
// 证明不出「历史分片没变」（签名 null）时**不重建**缓存：沿用上一次成功读到的历史分片
// 解析结果（连同它的分片清单），只在完全没有缓存时才回退到磁盘全量派生。
// 方向选择：陈旧否决只会导致「多问」，丢弃否决会导致「不问」——后者是 fail-open。
//
// 代价（知情接受）：缓存的是历史分片的**解析结果**（保留期全量，实测约 18MB JSON / 76 分片
// 对应几十 MB 堆），换来的是每次拦截只 stat 一遍历史分片 + 解析当天分片。
interface FrozenShardCache {
	signature: string;
	rows: Map<string, AuditEntry[]>;
}

let frozenCache: FrozenShardCache | null = null;
/**
 * 观测用计数：hits = 「历史分片缓存可用」的调用数（当天分片始终直读，不计入），
 * misses = 签名变化/首次调用导致的重建数，bypasses = 证明不出历史分片没变的次数。
 * 单测（`veto-rules.test.ts`）靠它证明缓存真的在命中，而不是靠耗时猜测；e2e 不读这些计数。
 */
const cacheStats = { hits: 0, misses: 0, bypasses: 0 };

/** 缓存命中计数快照（只读；测试与手工探针用来证明缓存真的在命中） */
export function getVetoCacheStats(): { hits: number; misses: number; bypasses: number } {
	return { ...cacheStats };
}

/** 当天分片名（appendAudit 只往当天分片追加，见 audit-log.ts 的 todayFile） */
function todayShardName(): string {
	return `${new Date().toISOString().slice(0, 10)}.jsonl`;
}

/** 丢弃历史分片缓存（store 重建后调用） */
function invalidateVetoCache(): void {
	frozenCache = null;
	cacheStats.hits = 0;
	cacheStats.misses = 0;
	cacheStats.bypasses = 0;
}

/**
 * 仍然生效的否决规则（闸门路径带缓存；面板用 {@link listVetoRules} 保证新鲜）。
 *
 * 不接受注入读取器/清单：热路径的数据源只能是「历史分片缓存 + 当天分片直读」，注入会让
 * 缓存与注入内容二者语义打架（历史分片命中缓存时注入的 rows 会被静默忽略）。
 */
export type ActiveVetoRulesOptions = Omit<ListVetoRulesOptions, 'rows' | 'files'>;

/** 历史分片走缓存、当天分片每次直读的读取器 */
function readerForCache(cache: FrozenShardCache, today: string): AuditRowReader {
	return (file) => {
		if (file === today) return readAuditFile(file);
		const hit = cache.rows.get(file);
		if (hit) return hit;
		const parsed = readAuditFile(file);
		cache.rows.set(file, parsed);
		return parsed;
	};
}

export function activeVetoRules(opts: ActiveVetoRulesOptions): VetoRule[] {
	const today = todayShardName();
	const signature = auditFileSignature({ exclude: today });
	if (signature === null) {
		cacheStats.bypasses++;
		if (!frozenCache) {
			// 首次调用就证明不出「历史分片没变」：没有可沿用的结果，只能按磁盘派生一次。
			return listVetoRules(opts).filter((r) => !r.removed);
		}
		// 降级但**不丢光**上次的结果：审计目录读不出来时宽松的 listAuditFiles() 返回空集，
		// 会让已生效的否决静默失效（fail-open）。清单取「当前能列出的 + 缓存里上次读到的 + 当天」，
		// 当天分片仍直读；解除/调窄仍每次重新读 override，所以不会滞后。
		return listVetoRules({
			...opts,
			rows: readerForCache(frozenCache, today),
			files: [...new Set([...listAuditFiles(), ...frozenCache.rows.keys(), today])],
		}).filter((r) => !r.removed);
	}
	if (frozenCache?.signature === signature) {
		cacheStats.hits++;
	} else {
		cacheStats.misses++;
		frozenCache = { signature, rows: new Map() };
	}
	return listVetoRules({ ...opts, rows: readerForCache(frozenCache, today) }).filter(
		(r) => !r.removed,
	);
}

/** 判定：这条命令是否撞上某条生效中的否决（按各自宽度匹配）；返回命中的规则 */
export function matchVetoRule(
	command: string,
	cwd: string,
	rules: readonly VetoRule[],
): VetoRule | null {
	for (const rule of rules) {
		if (rule.removed) continue;
		if (ruleMatches({ width: rule.width, command: rule.command }, command, rule.cwd || cwd)) {
			return rule;
		}
	}
	return null;
}

/** 解除一条否决（tombstone：刷新/重启后不复活） */
export function removeVetoRule(key: string): void {
	const overrides = readOverrides();
	const prev = overrides[key];
	writeOverrides({
		...overrides,
		[key]: { ...prev, removed: true, at: new Date().toISOString() },
	});
	log.info('Veto removed: %s', key);
}

/** 调窄/调宽一条否决（调窄到 exact = 只否决当时那一条命令） */
export function setVetoWidth(key: string, width: RuleWidth, command?: string): void {
	const overrides = readOverrides();
	const prev = overrides[key];
	writeOverrides({
		...overrides,
		[key]: { ...prev, width, command: command ?? prev?.command, at: new Date().toISOString() },
	});
	log.info('Veto width set: %s → %s', key, width);
}

/** 撤销对该键的一切 override（恢复派生行为） */
export function clearVetoOverride(key: string): void {
	const overrides = readOverrides();
	if (!(key in overrides)) return;
	const { [key]: _drop, ...rest } = overrides;
	writeOverrides(rest);
	log.info('Veto override cleared: %s', key);
}
