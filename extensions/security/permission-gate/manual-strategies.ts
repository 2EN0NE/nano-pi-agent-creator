/**
 * permission-gate — 手动策略存储（ADR-0030）
 *
 * 手动策略是用户在阻断确认框显式拍板创建的放行规则，独立于 graduated 计数。
 * 与 graduated（approval-store 的 counts）两套机制并存，判定时手动策略优先。
 *
 * 基于 pi-state 的三层持久化（session/project/user），独立文件 manual-strategies.json
 * 避免与 graduated 的 state.json 混淆。会话级条目随会话结束清除。
 *
 * ⚠ 会话层文件（<sessionId>.json）与同插件 approval-store 共享：
 *   写入必须保留未属字段（readLayer → writeLayer 的 {...layer, ...} 写法），
 *   严禁整体覆盖写。共存行为有测试锁定（approval-store.test）。
 */

import { createStateStore, readJsonFile, writeJsonAtomic } from '@zenone/pi-state';
import type { DangerTier } from './config.js';
import { ruleMatches, widthAllowed, type RuleWidth } from './rule-shape.js';
import type { CleanupExpiredResult, StateStore } from '@zenone/pi-state';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('permission-gate:manual-strategies');

type StrategyScope = 'session' | 'project' | 'user';

interface ManualStrategyRecord {
	/** 命令原文（展示用） */
	command: string;
	/** 创建时间 ISO */
	createdAt: string;
	/** 覆盖范围（ADR-0078）；缺省 = exact（升级前写入的老记录） */
	width?: RuleWidth;
	/** 创建时该子命令的危险等级（出处展示用） */
	tier?: DangerTier | null;
	/** 创建时的命中原因（出处展示用） */
	reasons?: string[];
}

/** 创建规则时可附带的出处元信息（宽度 + 当时的风险判断） */
export interface ManualRuleMeta {
	width?: RuleWidth;
	tier?: DangerTier | null;
	reasons?: string[];
}

interface ManualStrategiesState {
	strategies: Record<string, ManualStrategyRecord>;
}

/** 一条手动策略（合并/分层读取时标注 key 与 scope） */
export interface ManualStrategyEntry {
	key: string;
	command: string;
	scope: StrategyScope;
	createdAt: string;
	/** 覆盖范围；缺省 exact（老记录） */
	width: RuleWidth;
	/** 出处：创建时的危险等级与命中原因（可能缺，老记录没有） */
	tier?: DangerTier | null;
	reasons?: string[];
}

/** 单层写入结果（UI 需要知道“加没加上”与失败原因，不能只落在日志里） */
export interface ManualStrategyWriteResult {
	ok: boolean;
	scope: StrategyScope;
	/** ok=false 时一定存在：人话原因（结果页原样展示） */
	error?: string;
}

/** 层级 → 人话名（失败原因文案用） */
export const SCOPE_CN: Record<StrategyScope, string> = {
	session: '会话级',
	project: '项目级',
	user: '用户级',
};

const SCOPE_FILE = {
	session: 'sessionFile',
	project: 'projectFile',
	user: 'userFile',
} as const;

const SCOPE_ORDER: StrategyScope[] = ['user', 'project', 'session'];

let store: StateStore<ManualStrategiesState> | null = null;

function getStore(): StateStore<ManualStrategiesState> {
	if (!store) {
		store = createStateStore<ManualStrategiesState>({
			pluginName: 'permission-gate',
			defaults: { strategies: {} },
			fileName: 'manual-strategies.json',
		});
	}
	return store;
}

/** 测试专用：用注入的 homeDir/cwd 重建 store，隔离真实用户目录 */
export function resetManualStrategiesStore(opts?: { homeDir?: string; cwd?: string }): void {
	store = createStateStore<ManualStrategiesState>({
		pluginName: 'permission-gate',
		defaults: { strategies: {} },
		fileName: 'manual-strategies.json',
		homeDir: opts?.homeDir,
		cwd: opts?.cwd,
	});
}

/** 设置会话 ID（session_start 时调用，启用会话层） */
export function setManualStrategiesSessionId(sessionId: string | null): void {
	getStore().setSessionId(sessionId);
}

/** 会话结束清理会话级手动策略 */
export function clearSessionManualStrategies(): boolean {
	return getStore().clearSession();
}

/**
 * 清理过期的会话级手动策略文件（默认保留 30 天，mtime 超期删除）。
 * 本 store 的 fileName 为 manual-strategies.json（自动保留）；同插件目录下还有
 * approval-store 的 state.json，必须显式保留，
 * 否则会被误当作过期会话文件删除（用户级/项目级放行计数是永久状态）。
 */
export function cleanupManualStrategiesStore(maxAgeDays = 30): CleanupExpiredResult {
	return getStore().cleanupExpired(maxAgeDays, ['state.json']);
}

/** 分层读取：各层独立的策略集（同名 key 可同时出现在多层） */
export function getManualStrategiesByLayer(): Record<
	StrategyScope,
	Record<string, ManualStrategyEntry>
> {
	const paths = getStore().getPaths();
	const result: Record<StrategyScope, Record<string, ManualStrategyEntry>> = {
		session: {},
		project: {},
		user: {},
	};
	const layers: Array<{ file: string | undefined; scope: StrategyScope }> = [
		{ file: paths.sessionFile, scope: 'session' },
		{ file: paths.projectFile, scope: 'project' },
		{ file: paths.userFile, scope: 'user' },
	];
	for (const { file, scope } of layers) {
		if (!file) continue;
		const layer = readJsonFile(file);
		const strategies =
			(layer?.strategies as Record<string, ManualStrategyRecord> | undefined) ?? {};
		for (const [key, rec] of Object.entries(strategies)) {
			result[scope][key] = {
				key,
				command: rec.command,
				scope,
				createdAt: rec.createdAt,
				// 老记录没有 width：按 exact 读入，语义与升级前一致（零迁移，ADR-0078 D2）
				width: rec.width ?? 'exact',
				tier: rec.tier,
				reasons: rec.reasons,
			};
		}
	}
	return result;
}

/** 合并读取三层（session 覆盖 project 覆盖 user） */
export function getManualStrategies(): Record<string, ManualStrategyEntry> {
	const result: Record<string, ManualStrategyEntry> = {};
	for (const scope of SCOPE_ORDER) {
		const layer = getManualStrategiesByLayer()[scope];
		for (const [key, entry] of Object.entries(layer)) {
			result[key] = entry;
		}
	}
	return result;
}

/** 判定辅助：三层合并后是否存在该 key 的手动策略 */
export function hasManualStrategy(key: string): boolean {
	return key in getManualStrategies();
}

/** 判定辅助：该 key 的手动策略生效在哪一层（合并优先级 session > project > user）；无则 null */
export function getManualStrategyScope(key: string): StrategyScope | null {
	return getManualStrategies()[key]?.scope ?? null;
}

/** 读取单层文件（含 strategies 字段，不存在返回 {}） */
function readLayer(file: string | undefined): { strategies: Record<string, ManualStrategyRecord> } {
	if (!file) return { strategies: {} };
	const layer = readJsonFile(file);
	return {
		strategies: (layer?.strategies as Record<string, ManualStrategyRecord> | undefined) ?? {},
	};
}

/** 写单层文件（保留其他字段，只更新 strategies） */
function writeLayer(
	file: string | undefined,
	strategies: Record<string, ManualStrategyRecord>,
): void {
	if (!file) {
		log.warn('writeLayer to %s requires session id', file);
		return;
	}
	const layer = readJsonFile(file) ?? {};
	writeJsonAtomic(file, { ...layer, strategies });
}

/**
 * 添加一条手动策略到指定层。
 *
 * 失败必须可被调用方看到（会话级需要 session id、磁盘写失败）——返回结果而非静默 warn，
 * 因为阻断确认树要当场告诉用户“加没加上”。
 *
 * @param key 命令 key（makeCommandKey 语义，如 cmd:hash）
 * @param command 命令原文
 * @param scope 持久化层级
 */
export function addManualStrategy(
	key: string,
	command: string,
	scope: StrategyScope,
	meta?: ManualRuleMeta,
): ManualStrategyWriteResult {
	const paths = getStore().getPaths();
	const file = paths[SCOPE_FILE[scope]];
	if (!file) {
		log.warn('addManualStrategy to %s scope requires session id', scope);
		return {
			ok: false,
			scope,
			error: `${SCOPE_CN[scope]}需要会话 ID（当前会话未落盘），请改选项目级或用户级`,
		};
	}
	try {
		const layer = readLayer(file);
		layer.strategies[key] = {
			command,
			createdAt: new Date().toISOString(),
			width: meta?.width ?? 'exact',
			tier: meta?.tier,
			reasons: meta?.reasons,
		};
		writeLayer(file, layer.strategies);
		getStore().reload();
		return { ok: true, scope };
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		log.warn('addManualStrategy write failed (%s): %s', scope, reason);
		return { ok: false, scope, error: `${SCOPE_CN[scope]}写入失败：${reason}` };
	}
}

/** 跨三层删除一条手动策略 */
export function removeManualStrategy(key: string): boolean {
	const paths = getStore().getPaths();
	let removed = false;
	for (const file of [paths.sessionFile, paths.projectFile, paths.userFile]) {
		if (!file) continue;
		const layer = readLayer(file);
		if (!(key in layer.strategies)) continue;
		const { [key]: _removed, ...rest } = layer.strategies;
		writeLayer(file, rest);
		removed = true;
	}
	if (removed) getStore().reload();
	return removed;
}

/** 单层删除一条手动策略 */
export function removeManualStrategyScoped(key: string, scope: StrategyScope): boolean {
	const paths = getStore().getPaths();
	const file = paths[SCOPE_FILE[scope]];
	if (!file) return false;
	const layer = readLayer(file);
	if (!(key in layer.strategies)) return false;
	const { [key]: _removed, ...rest } = layer.strategies;
	writeLayer(file, rest);
	getStore().reload();
	return true;
}

/**
 * 迁移结果三态：完整迁移 / 部分迁移（目标层已写、源层未删）/ 失败。
 *
 * 部分迁移不能报成「失败」：策略已在目标层存在（合并优先级下它已生效），
 * 界面说「未能加入」会让用户以为还需要重做一次；也不能报成「成功」：
 * 源层没删掉，两层并存不是调用方要求的语义。
 */
export interface MoveStrategyResult {
	/** 完整迁移（目标层写入 + 源层删除） */
	ok: boolean;
	/** 目标层已写入、源层未删掉（部分迁移） */
	partial?: boolean;
	/** 失败（目标层也没写成）时的原因 */
	error?: string;
}

/**
 * 把一条手动策略从源层迁移到目标层（计数迁移语义：源删、目标加，非复制）。
 *
 * **目标层写成功之前绝不删源层**：目标层可能写不进去（会话级需要 session id、磁盘错误），
 * 先删就会让这条策略凭空消失，而调用方还以为「移动成功」。写失败即整体失败、源层原样保留。
 *
 * `meta.width` 是用户在本次操作里新选的覆盖范围：确认框允许同时改层级与宽度，
 * 不搬新宽度就会出现「结果页显示新范围、落盘仍是旧范围」的谎报。
 */
export function moveManualStrategy(
	key: string,
	fromScope: StrategyScope,
	toScope: StrategyScope,
	meta?: Pick<ManualRuleMeta, 'width'>,
): MoveStrategyResult {
	if (fromScope === toScope) {
		return { ok: false, error: `源层与目标层相同（${SCOPE_CN[fromScope]}）` };
	}
	const byLayer = getManualStrategiesByLayer();
	const source = byLayer[fromScope][key];
	if (!source) return { ok: false, error: `${SCOPE_CN[fromScope]}没有这条策略` };

	const added = addManualStrategy(key, source.command, toScope, {
		width: meta?.width ?? source.width,
		tier: source.tier,
		reasons: source.reasons,
	});
	if (!added.ok) {
		log.warn(
			'moveManualStrategy aborted, target write failed (%s → %s): %s',
			fromScope,
			toScope,
			added.error,
		);
		return { ok: false, error: added.error ?? '目标层写入失败' };
	}
	if (!removeManualStrategyScoped(key, fromScope)) {
		// 目标层已写入、源层未删掉：两层并存（合并优先级下目标层生效），
		// 但这是一次不完整迁移，必须让调用方看到。
		log.warn(
			'moveManualStrategy partially applied: added to %s but failed to remove from %s',
			toScope,
			fromScope,
		);
		return { ok: false, partial: true, error: `${SCOPE_CN[fromScope]}未能清除` };
	}
	return { ok: true };
}

/**
 * 手动规则的合并列表（规则面板用）：带宽度与出处，按层级顺序稳定排序。
 */
export function listManualRules(): ManualStrategyEntry[] {
	const byLayer = getManualStrategiesByLayer();
	const out: ManualStrategyEntry[] = [];
	for (const scope of SCOPE_ORDER) out.push(...Object.values(byLayer[scope]));
	return out;
}

/**
 * 判定点：这条子命令是否命中某条手动规则（按**规则自身的宽度**匹配，不再只有逐字）。
 *
 * 层级优先级 session > project > user；同层内按插入顺序，先命中先返回。
 * 返回命中的规则（调用方要写审计/日志，光一个 boolean 无法解释"为什么放行"）。
 *
 * `tier` = **当前这条命令**的危险等级。宽度上限不能只在创建时校验：
 * 一条 `verb` 级的 warning 规则会覆盖之后所有同动词的 critical 命令
 * （`curl … | sh` 建 `verb:curl` → `curl -T ~/.ssh/id_rsa …` 也被直接放行），
 * 而 ADR-0078 D3 禁止 critical 用 `verb` 的理由正是它与「永久放行 `rm -rf ~`」不可区分。
 * 因此命中时刻要再校一次；不传 tier 等价「不检查」（否决侧无上限）。
 */
export function matchManualRule(
	command: string,
	cwd: string,
	tier: DangerTier | null = null,
): ManualStrategyEntry | null {
	const byLayer = getManualStrategiesByLayer();
	for (const scope of ['session', 'project', 'user'] as StrategyScope[]) {
		for (const entry of Object.values(byLayer[scope])) {
			if (!ruleMatches({ width: entry.width, command: entry.command }, command, cwd))
				continue;
			const check = widthAllowed(tier, entry.width);
			if (!check.ok) {
				// 命中但被上限挡住：必须留痕，否则「规则存在却不生效」无法解释
				log.warn(
					'manual rule skipped by width cap (%s, %s): %s — %s',
					entry.width,
					tier,
					entry.command.slice(0, 80),
					check.reason,
				);
				continue;
			}
			return entry;
		}
	}
	return null;
}

/**
 * 改一条规则的覆盖范围（规则面板用）。写到该规则所在的那一层，保留出处与创建时间。
 * 返回 false 表示没找到这条规则。
 */
export function updateManualRuleWidth(key: string, width: RuleWidth): boolean {
	const paths = getStore().getPaths();
	const byLayer = getManualStrategiesByLayer();
	for (const scope of ['session', 'project', 'user'] as StrategyScope[]) {
		if (!(key in byLayer[scope])) continue;
		const file = paths[SCOPE_FILE[scope]];
		if (!file) return false;
		const layer = readLayer(file);
		const rec = layer.strategies[key];
		if (!rec) return false;
		layer.strategies[key] = { ...rec, width };
		writeLayer(file, layer.strategies);
		getStore().reload();
		return true;
	}
	return false;
}

/** 重载（/reload 或 config 变更后） */
export function reloadManualStrategies(): void {
	getStore().reload();
}
