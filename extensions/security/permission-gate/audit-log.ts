/**
 * permission-gate — 全量命令审计日志（T6，ADR-0027）
 *
 * 每次命令执行（全部工具调用，不只被拦截的）生成唯一 ID 并记录。
 * JSONL 按天分片存储，默认保留半年滚动清理；放行规则与配置永久保留。
 *
 * 存储：~/.pi/agent/extensions-data/permission-gate/audit/YYYY-MM-DD.jsonl
 * 每行一条 JSON（append-only，O(1) 追加）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '@zenone/pi-logger';
import type { DangerTier } from './config.js';
import type { EndorsementRecord } from './model-endorsement.js';

const log = createLogger('permission-gate:audit');

/**
 * 审计决策：
 *   allow         — 直接放行（未命中规则）
 *   ask           — 用户确认放行
 *   auto          — 规则自动放行
 *   deny          — 用户拒绝（确认框中选择拒绝；由写入端标记 `denyCause`）
 *   blocked-no-ui — 无界面时的自动拦截（**不是**用户意图，不得计入「用户拒绝」）
 *   deny-legacy   — 旧数据迁移而来的条目（成因不可判定）
 */
export type AuditDecision =
	| 'allow'
	| 'ask'
	| 'auto'
	| 'deny'
	| 'blocked-no-ui'
	| 'deny-legacy'
	/** 远端豁免模式生效时按声明自动放行（ADR-0068） */
	| 'allowed-unattended';

/**
 * 人拒绝的**原因**三档（ticket 04 / ADR-0125 D5）。
 *
 * 与 `denyCause`（谁拒绝的：人 / 系统 / 模型）是**正交**的两轴：这里只回答「人为什么拒绝」。
 * 只有 `danger` 可以进危险标签集；`unwanted` / `mistake` 属**摩擦信号**，混进标签会把
 * 「此刻不想跑」当成「危险」（ADR-0125 背景里 19 条人拒绝中 14 条就是这种噪声）。
 */
export type DenyReason = 'danger' | 'unwanted' | 'mistake';

/**
 * 读拒绝原因。**缺字段一律 `unknown`，绝不默认归入 `danger`**——
 * 历史行没有这个字段，默认危险会凭空造出一批「人判定为危险」的假标签。
 */
export function denyReasonOf(entry: Pick<AuditEntry, 'denyReason'>): DenyReason | 'unknown' {
	// 手改 / 未来新增的取值不得被静默归入某一档：分析侧会把「非命中」算成「非安全」，
	// 历史详情又会显示成另一种文案——两处解释不一致比缺字段更危险。
	const v = entry.denyReason;
	return v === 'danger' || v === 'unwanted' || v === 'mistake' ? v : 'unknown';
}

/** 拒绝类决策的成因分类（`unknown` = 拆分前写入的历史行，成因不可判定） */
export type DenyCause = 'user' | 'no-ui' | 'unattended' | 'model' | 'unknown';

/** 是否属于「拒绝」类决策（用户拒绝 / 无界面自动拦截 / 远端豁免自动拒绝 / 迁移条目） */
export function isDenyDecision(decision: AuditDecision): boolean {
	return decision === 'deny' || decision === 'blocked-no-ui' || decision === 'deny-legacy';
}

/**
 * 拒绝成因分类；非拒绝类决策返回 null。
 *
 * - `deny` 且**写入端标记了** `denyCause` → 按标记归类
 * - `deny` 无标记 → 拆分前写入的历史行（也带 sessionId/projectPath，靠字段无法区分），
 *   成因**不可判定**，不得当作用户拒绝
 * - `blocked-no-ui` → 无界面自动拦截（不是用户意图）
 * - `deny-legacy` → 旧数据迁移条目，成因不可判定
 */
export function classifyDeny(entry: Pick<AuditEntry, 'decision' | 'denyCause'>): DenyCause | null {
	switch (entry.decision) {
		case 'blocked-no-ui':
			return 'no-ui';
		case 'deny-legacy':
			return 'unknown';
		case 'deny':
			return entry.denyCause ?? 'unknown';
		default:
			return null;
	}
}

export interface AuditEntry {
	/** 唯一 ID（request/control ID，供外部通道凭 ID 确认） */
	id: string;
	/** ISO 时间戳 */
	ts: string;
	/** 工具名（bash 等） */
	tool: string;
	/** 命令摘要 */
	command: string;
	/** 危险分级（null = 未命中规则直接放行） */
	tier: DangerTier | null;
	/** 决策结果 */
	decision: AuditDecision;
	/**
	 * 拒绝成因（仅拒绝类决策有意义）。
	 *
	 * 写入端只在**确知**成因时标记（用户拒绝 → `'user'`，远端豁免自动拒绝 → `'unattended'`）；旧行缺此字段，
	 * 读取端归类为 `unknown`，绝不把「拆分前的无界面拦截」误计入用户拒绝。
	 */
	denyCause?: DenyCause;
	/**
	 * 人拒绝的**原因**（仅 `denyCause === 'user'` 时有意义）。
	 *
	 * 缺字段 = 该字段引入前的历史行或非人工拒绝，读取端归为 `unknown`，不得当成危险。
	 */
	denyReason?: DenyReason;
	/** 命中维度 */
	reasons: string[];
	/** 项目标识（getProjectKey 的 git:/path: sha 前缀），历史/策略 tab 按此过滤 */
	projectKey?: string;
	/** 产生该记录的项目绝对路径（cwd），历史按来源范围筛选 + 展示路径（UX3） */
	projectPath?: string;
	/** 产生该记录的会话 ID（sessionManager.getSessionId），历史-会话 tab 筛选 */
	sessionId?: string;
	/** 产生该记录时的会话名快照（getSessionName），历史详情展示；会话改名后详情另读最新名 */
	sessionName?: string;
	/** 完整原始命令（不截断），历史/策略 tab 展示用 */
	originalCommand?: string;
	/** 拆分后的子命令列表（完整原文，供策略 tab 反查子命令 hash） */
	subCommands?: string[];
	/**
	 * 模型背书留痕（ADR-0097）：**过不过都记**。
	 *
	 * 参与过（含未达阈值、调用失败、豁免类、未配置）就有该块；模式关闭的旧行没有。
	 * 用于回答「为什么这次没自动放行」以及事后算模型与人工决策的不一致率。
	 */
	model?: EndorsementRecord;
}

/** 默认保留天数（半年） */
export const DEFAULT_RETENTION_DAYS = 180;

let auditHomeDir: string = homedir();

/** 审计分片目录（状态栏「决策计数」增量读取时要用绝对路径，ADR-0101 D3） */
export function auditDir(): string {
	return join(auditHomeDir, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
}

function todayFile(ts: string): string {
	const date = ts.slice(0, 10); // YYYY-MM-DD
	return join(auditDir(), `${date}.jsonl`);
}

/** 已告警过的非日期命名分片（避免每次 session_start 重复刷屏） */
let warnedOddShard = new Set<string>();

/** 测试专用：注入 homeDir 隔离真实用户目录 */
export function resetAuditStore(homeDir: string): void {
	auditHomeDir = homeDir;
	warnedOddShard = new Set();
}

/** 生成唯一请求/控制 ID */
export function newRequestId(): string {
	return randomUUID();
}

// ── 审计健康（失败可见性，ADR-0027 审计完整性） ──
// 追加失败不能静默——审计是全量追溯与回检的数据源。
// 连续失败达到阈值后把单条 warn 升级为 error 并给出处置指引，
// 同时通过 getAuditHealth() 暴露给调用方（widget / 面板可展示）。
const AUDIT_WARN_ESCALATION = 3;

interface AuditHealth {
	/** 自上次成功以来的连续失败次数 */
	consecutiveFailures: number;
	/** 累计失败次数 */
	totalFailures: number;
	/** 最近一次失败原因（无失败为 undefined） */
	lastError: string | undefined;
	/** 是否已发出 error 级告警（连续失败 >= AUDIT_WARN_ESCALATION） */
	escalated: boolean;
	/** 最近一次写入是否成功 */
	ok: boolean;
}

const health: AuditHealth = {
	consecutiveFailures: 0,
	totalFailures: 0,
	lastError: undefined,
	escalated: false,
	ok: true,
};

/** 查询审计写入健康状态（供测试与 UI/日志展示） */
export function getAuditHealth(): AuditHealth {
	return { ...health };
}

/** 测试专用：重置健康计数 */
export function resetAuditHealth(): void {
	health.consecutiveFailures = 0;
	health.totalFailures = 0;
	health.lastError = undefined;
	health.escalated = false;
	health.ok = true;
}

/**
 * 追加一条审计记录（O(1) 追加到当天分片）。
 * 目录不存在时自动创建。
 */
export function appendAudit(entry: AuditEntry): void {
	const file = todayFile(entry.ts);
	try {
		mkdirSync(auditDir(), { recursive: true });
		appendFileSync(file, JSON.stringify(entry) + '\n', 'utf-8');
		health.consecutiveFailures = 0;
		health.escalated = false;
		health.ok = true;
		health.lastError = undefined;
	} catch (err) {
		const msg = String((err as Error).message ?? err);
		health.consecutiveFailures++;
		health.totalFailures++;
		health.lastError = msg;
		health.ok = false;
		// 审计写失败不影响命令执行（在每次 tool_call 热路径），但不得静默：
		// 连续失败升级为 error 级告警，提示磁盘/权限问题与审计缺失风险。
		if (health.consecutiveFailures >= AUDIT_WARN_ESCALATION && !health.escalated) {
			health.escalated = true;
			log.error(
				'AUDIT WRITE FAILING (%d consecutive): %s — audit log incomplete; check disk space/permissions for %s',
				health.consecutiveFailures,
				msg,
				file,
			);
		} else {
			log.warn('failed to append audit entry: %s', msg);
		}
	}
}

/** 目录读不出来时只告警一次：分片清单在 `tool_call` 热路径每次拦截都会跑，逐次 warn 会刷屏 */
let listWarned = false;

/**
 * 列出所有审计分片文件名（YYYY-MM-DD.jsonl）。
 *
 * 目录读不出来时返回 null，**不**折叠成空清单：签名要区分「目录里没有分片」与「证明不出来」，
 * 折叠会让「证明不出」被当成「审计没变」。面向 UI 的宽松版本是 {@link listAuditFiles}。
 */
function listAuditFileNames(): string[] | null {
	const dir = auditDir();
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir)
			.filter((f) => f.endsWith('.jsonl'))
			.sort();
	} catch (err) {
		if (!listWarned) {
			listWarned = true;
			log.warn(
				'audit 目录读取失败（分片清单不可用，签名无法证明审计未变）：%s (%s)',
				dir,
				err,
			);
		}
		return null;
	}
}

/** 列出所有审计分片文件名（宽松版：目录读不出来时当空清单） */
export function listAuditFiles(): string[] {
	const names = listAuditFileNames();
	if (names === null) return [];
	listWarned = false;
	return names;
}

/** 是否为规范的日期命名分片（`YYYY-MM-DD.jsonl`） */
export function isDateAuditShard(file: string): boolean {
	return /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file);
}

/**
 * 列出覆盖 [floorDay, 今天] 的审计分片文件名（升序）。
 *
 * 会话启动只需回放本会话产生的审计行（会话从 `floorDay` 开始），
 * 不必同步解析全部历史分片（本机实测 112 分片 / 67.8MB ≈ 377ms）。
 * 非日期命名的 `.jsonl` 分片会被跳过并告警一次（否则出处账本/命令计数会被静默截断）。
 */
export function listAuditFilesFrom(floorDay: string): string[] {
	return listAuditFiles().filter((f) => {
		if (!isDateAuditShard(f)) {
			if (!warnedOddShard.has(f)) {
				warnedOddShard.add(f);
				log.warn('审计分片命名不合规（非 YYYY-MM-DD.jsonl），已跳过、不计入回放：%s', f);
			}
			return false;
		}
		return f.slice(0, 10) >= floorDay;
	});
}

/** 读取某个分片的全部条目 */
export function readAuditFile(file: string): AuditEntry[] {
	const path = join(auditDir(), file);
	if (!existsSync(path)) return [];
	const lines = readFileSync(path, 'utf-8').split('\n');
	const entries: AuditEntry[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as AuditEntry);
		} catch {
			// 跳过损坏行
		}
	}
	return entries;
}

/**
 * 审计分片的「内容版本」（文件名 + 大小 + mtime）。
 *
 * 给「审计派生的派生结果」当缓存键用：任何 append / 覆盖都会改变它，所以不需要在写入端
 * 挂失效钩子，也不会有 TTL 窗口内的陈旧读。逐文件 stat 的代价（76 分片约亚毫秒级）远低于
 * 重新解析全部行（本机实测 18MB / 76 分片 ≈ 120ms 同步 I/O）。
 *
 * @param opts.exclude 跳过该分片（只用于「当天分片每次必读、不进缓存」的调用方）
 * @returns 分片清单签名；无法证明「审计没变」（目录消失/读不出来/stat 失败）时返回 null。
 *          调用方不得把缓存当作本次签名有效；安全路径可沿用上一次解析结果——陈旧否决只会
 *          导致「多问」，而重算会因宽松清单读不到目录而得到**空否决集**（即「不问」，fail-open）。
 */
export function auditFileSignature(opts?: { exclude?: string }): string | null {
	const dir = auditDir();
	const names = listAuditFileNames();
	if (names === null) return null;
	let sig = '';
	for (const f of names) {
		if (f === opts?.exclude) continue;
		try {
			const st = statSync(join(dir, f));
			sig += `${f}:${st.size}:${st.mtimeMs};`;
		} catch (err) {
			// 分片在 list 与 stat 之间被清理/删除，或权限变化：签名不可信 → 让调用方重算
			log.debug('audit 分片 stat 失败，签名不可用：%s (%s)', f, err);
			return null;
		}
	}
	listWarned = false;
	return sig;
}

/**
 * 滚动清理：删除 retentionDays 天之前的分片。
 * @returns 删除的文件数
 */
export function cleanupAudit(retentionDays: number = DEFAULT_RETENTION_DAYS): number {
	const files = listAuditFiles();
	if (files.length === 0) return 0;

	// 保留最近 retentionDays 天的分片（按文件名 YYYY-MM-DD 排序，天然时间序）
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - retentionDays);
	const cutoffStr = cutoff.toISOString().slice(0, 10);

	let removed = 0;
	for (const f of files) {
		// 文件名 < cutoffStr → 过期（YYYY-MM-DD 字典序 == 时间序）
		if (f.replace('.jsonl', '') < cutoffStr) {
			try {
				rmSync(join(auditDir(), f), { force: true });
				removed++;
			} catch {
				// 忽略删除失败
			}
		}
	}
	return removed;
}
