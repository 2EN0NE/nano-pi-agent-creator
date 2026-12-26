/**
 * Permission Gate Extension v2
 *
 * 增强版权限控制面板，提供：
 * - 危险命令拦截与用户确认
 * - 动态策略自动放行（同指令/同工具/同文件夹三级阈值）
 * - /permission-gate TUI 控制面板
 * - 持久化配置（项目级 > 用户级 > 默认值）
 * - --no-permission-gate CLI flag
 *
 * ── 状态模型 ──
 * 使用 PermissionGateState 作为显式状态容器，在 session_start 时创建，
 * 通过参数传递给所有 handler。不再使用模块级 let 变量。
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ToolCallEvent,
} from '@earendil-works/pi-coding-agent';
import { createLogger, noteAttendedWait } from '@zenone/pi-logger';
import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import {
	type PermissionGateConfig,
	type DangerTier,
	type TrustRoot,
	formatScope,
	formatScopeSource,
	getDefaultConfig,
	loadConfig,
	makeCommandKey,
	makeFolderKey,
	makeToolKey,
	saveConfig,
	scopeProvenance,
} from './config.js';
import { assessTier, type TierHit } from './tiering.js';
import { getRuleCounts, setRulesSessionId, cleanupRulesStore } from './approval-store.js';
import {
	getManualStrategyScope,
	matchManualRule,
	addManualStrategy,
	moveManualStrategy,
	removeManualStrategy,
	listManualRules,
	SCOPE_CN,
	setManualStrategiesSessionId,
	cleanupManualStrategiesStore,
	type ManualStrategyEntry,
} from './manual-strategies.js';
import { warmBashParser } from './bash-parser.js';
import { ruleKeyFor, type RuleWidth } from './rule-shape.js';
import { judgeUnattended } from './no-agent-exempt.js';
import {
	adjudicationEnabled,
	decideEndorsement,
	resolveClassifier,
	type EndorsementRecord,
} from './model-endorsement.js';
import { buildHistoryPayload, isPayloadWorthy, readRecentDecisions } from './decision-history.js';
import {
	TallyReader,
	emptyTally,
	renderTallyText,
	todayUtcDay,
	type DecisionTally,
} from './decision-tally.js';
import { activeVetoRules, matchVetoRule, setVetoWidth } from './veto-rules.js';
import { FALLBACK_EXPLAIN, PATH_SCOPED_DENY, NO_AGENT_REMEDY, type ReasonKey } from './notes.js';
import { isEnabled, isAttended } from '@zenone/pi-selector';
import {
	showConfirmTree,
	scopesForTier,
	type AddStrategyResult,
	type ConfirmTreeLeaf,
	type StrategyScope,
} from './confirm-tree.js';
import {
	appendAudit,
	cleanupAudit,
	isDateAuditShard,
	listAuditFiles,
	listAuditFilesFrom,
	newRequestId,
	readAuditFile,
	type DenyReason,
} from './audit-log.js';
import {
	extractMutationTargetArgs,
	getProvenanceLedger,
	resetProvenanceLedger,
	type ProvenanceVerdict,
} from './provenance.js';
import {
	getPromotionTracker,
	isPromotableTier,
	resetPromotionTracker,
	summarizePromotionHistory,
} from './promotion.js';
import { handlePromotionCommand, notifyCandidate, promotionSummary } from './promotion-ui.js';
import {
	installPermissionGateApi,
	registerPendingRequest,
	resolvePendingRequest,
	type ConfirmDecision,
} from './confirm-api.js';
import {
	getStrategySummary,
	splitCompoundCommand,
	getProjectKey,
	migrateApprovalsToAudit,
} from './records.js';
import { showTwoTabPanel } from './two-tab-panel.js';
import type { ModelTakeover } from '@zenone/pi-tui-helpers';
import { PermissionGateState } from './state.js';

const log = createLogger('permission-gate');

/**
 * 状态栏「决策计数」的会话级读取器（ADR-0101 D3）。
 *
 * 模块级而不是 state 里的字段：它跟着**进程 + 会话**走，与 `PermissionGateState`
 * 的生命周期一致但更窄——`session_start` 时重建，`/reload` 后随之重置并全量重扫。
 */
let tallyReader: TallyReader | null = null;
/** 最近一次统计结果（只在 `updateWidgetStatus` 里被刷新） */
let tally: DecisionTally = emptyTally();
/** 进程启动的 UTC 日：会话头拿不到起始时间时的兜底（如 `--no-session`） */
const PROCESS_START_DAY = todayUtcDay();

// ============================================================================
// Helpers
// ============================================================================

/** Truncate command for status display */
function summarizeCommand(command: string): string {
	const firstLine = command.split('\n')[0].trim();
	return firstLine.length > 120 ? firstLine.slice(0, 117) + '...' : firstLine;
}

// ============================================================================
// Dynamic policy helpers
// ============================================================================

/**
 * 检查路径是否在 scope 范围内。
 * 将路径解析为绝对路径后检查前缀匹配。
 */
export function pathInScope(targetPath: string, scopePath: string): boolean {
	const absTarget = resolve(targetPath);
	const absScope = resolve(scopePath);
	return absTarget === absScope || absTarget.startsWith(absScope + sep);
}

/**
 * 从 bash 命令中提取所有看起来像文件/目录路径的参数。
 * 跳过以 - 开头的选项、重定向符号等。
 */
export function extractTargetPaths(command: string): string[] {
	// 按空格分割，处理引号
	const tokens: string[] = [];
	let current = '';
	let inSingle = false;
	let inDouble = false;

	for (const ch of command) {
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if (inSingle || inDouble) {
			current += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = '';
			}
		} else {
			current += ch;
		}
	}
	if (current) tokens.push(current);

	// 提取可能为路径的 token：以 / 或 ./ 或 ~/ 开头，或者看起来像相对路径
	const paths = tokens.filter((t) => {
		if (t.startsWith('-')) return false;
		if (t === '>' || t === '>>' || t === '<' || t === '|' || t === '2>' || t === '&>')
			return false;
		// 匹配路径模式
		if (t.startsWith('/') || t.startsWith('./') || t.startsWith('../') || t.startsWith('~'))
			return true;
		// 包含 / 的也可能是路径
		if (t.includes('/') && !t.startsWith('--')) return true;
		return false;
	});

	return [...new Set(paths)]; // 去重
}

/**
 * 提取**会改动文件系统的实参**中含未解析变量 / 命令替换的目标。
 *
 * 只约束 mutator 动词的实参与重定向目标（与 `provenance.judge` 一致）：
 * `rm -rf "$T"` 的目标静态不可知，只能靠出处条件放行；而 `grep x "$f"` /
 * `git commit -m "$(…)"` 这类无破坏性命令不该因为含变量而被整体判为范围外
 * （否则动态频次放行对含变量命令全面失效）。
 */
function extractUnresolvedTargets(command: string): string[] {
	return extractMutationTargetArgs(command).filter((t) => t.includes('$') || t.includes('`'));
}

/**
 * 记录一次决策到提升检测器（Ticket 05），并在**人工放行**后判定是否够格成为候选。
 *
 * 只在人工放行后判定：触发点必须是「用户在场、刚做完选择」那一刻。
 *
 * **危险等级门禁（ADR-0058）**：critical（提权/凭证/不可逆）既不计数也不产候选——
 * 若把 critical 的放行也计入同一 key，它会把后续 warning 级同 key 的候选提前顶到阈值。
 */
function trackPromotion(
	state: PermissionGateState | null,
	ctx: ExtensionContext,
	kind: 'manual' | 'auto',
	sub: string,
	tier: DangerTier | null,
): void {
	if (!state) return;
	if (!isPromotableTier(tier)) {
		log.debug(
			'提升跳过：%s 为不可提升等级（%s）——提权/凭证/不可逆只保留在会话层',
			extractToolName(sub),
			tier ?? 'unknown',
		);
		return;
	}
	const cwd = ctx.cwd;
	const tool = extractToolName(sub);
	const dir = extractTargetDir(sub, cwd);
	const tracker = getPromotionTracker();
	tracker.noteDecision(kind, [makeCommandKey(sub), makeToolKey(tool), makeFolderKey(dir)]);
	if (kind !== 'manual') return;

	const candidate = tracker.detect({
		tool,
		command: sub,
		dir,
		tier,
		thresholds: state.config.dynamicPolicy.thresholds,
	});
	if (!candidate) return;
	const e = candidate.evidence;
	log.info(
		'提升候选：%s（%s；本会话人工 %d / 自动 %d；历史 %d 目录 / %d 会话 / 真拒绝 %d）',
		candidate.dimension,
		candidate.key,
		e.sessionManual,
		e.sessionAuto,
		e.historyDirectories,
		e.historySessions,
		e.userDenials,
	);

	// Ticket 06：非阻塞提示（状态栏 + 一条通知）。不抢焦点、不阻塞 agent。
	notifyCandidate(ctx, candidate);
}

/**
 * 把一条**即将实际执行**的命令交给出处账本（ADR-0085 第四轴）。
 *
 * 只在放行分支（未命中规则 / 用户批准 / 自动放行）调用：被拦下的命令没有改变文件系统，
 * 不能预先登记，否则会凭空产生「我创建过」的假象。
 */
function observeProvenance(ctx: ExtensionContext, command: string): void {
	getProvenanceLedger().observe(command, ctx.cwd);
}

/** 信任范围匹配结果（ADR-0059：多根） */
export interface ScopeMatch {
	/** 是否有资格让计数生效 */
	inScope: boolean;
	/** 命中的根（inScope 时） */
	root?: TrustRoot;
	/** 未命中的原因（可观测） */
	reason: string;
}

/**
 * 检查命令与 cwd 是否落在信任范围内（ADR-0059：多根）。
 *
 * 语义：cwd 需被**某个**根覆盖；每个目标路径也需被**某个**根覆盖——
 * 两者**各自独立**，不要求同一个根。这是「在项目内工作、删 /tmp 临时目录」
 * 这条主路径能生效的前提（cwd 在项目根、目标在 /tmp）。
 *
 * 带 `requireSessionProvenance` 的根额外要求：命令的目标**由本会话创建过**
 * （ADR-0085 第四轴）。这是范围扩大后**唯一的安全护栏**：判定是「任一维度毕业即放行」，
 * 把临时目录纳入范围后，现成的工具级规则会立刻放行任意目标。
 * 条件不可判定时不命中（失败即拒绝）。
 *
 * @param judgeProvenance 出处判定器（可选）；不提供时带条件的根一律视为不满足。
 */
export function matchScope(
	command: string,
	cwd: string,
	roots: TrustRoot[],
	judgeProvenance?: (command: string, cwd: string) => ProvenanceVerdict,
): ScopeMatch {
	if (roots.length === 0) return { inScope: false, reason: '信任范围为空（没有任何根）' };

	const cwdRoot = roots.find((r) => pathInScope(cwd, r.root));
	if (!cwdRoot) {
		return { inScope: false, reason: `cwd ${cwd} 不在任何根内（roots=${formatScope(roots)}）` };
	}

	// 出处条件惰性求值：同一命令的多个目标共享一次判定
	let conditionVerdict: ProvenanceVerdict | null = null;
	const conditionSatisfied = (): boolean => {
		if (conditionVerdict === null) {
			conditionVerdict = judgeProvenance ? judgeProvenance(command, cwd) : 'unknown';
			log.debug('范围出处条件判定：%s（%s）', conditionVerdict, command.slice(0, 80));
		}
		return conditionVerdict === 'yes';
	};

	const absTargets = extractTargetPaths(command).map((p) =>
		p.startsWith('~') ? resolve(p.replace('~', homedir())) : resolve(cwd, p),
	);
	const unresolvedTargets = extractUnresolvedTargets(command);

	// 既无可解析目标、也无可变目标 → 真的没目标，仅靠 cwd（历史语义），
	// 且必须是**无条件**的根（带条件的根管的是目标）。
	if (absTargets.length === 0 && unresolvedTargets.length === 0) {
		const plainRoot = roots.find(
			(r) => !r.requireSessionProvenance && pathInScope(cwd, r.root),
		);
		if (!plainRoot) {
			return {
				inScope: false,
				reason: `命令无目标路径，且 cwd ${cwd} 只被带出处条件的根覆盖`,
			};
		}
		return { inScope: true, root: plainRoot, reason: `命中根 ${plainRoot.root}` };
	}

	// 含变量的目标：字面路径不可信，只能由出处条件担保
	if (unresolvedTargets.length > 0 && !conditionSatisfied()) {
		return {
			inScope: false,
			reason: `目标 ${unresolvedTargets.join(', ')} 含未解析变量，只能靠出处条件放行，但条件不满足（出处判定=${conditionVerdict ?? 'unknown'}）`,
		};
	}

	for (const t of absTargets) {
		const covering = roots.filter((r) => pathInScope(t, r.root));
		if (covering.length === 0) {
			return {
				inScope: false,
				reason: `目标 ${t} 不被任何根覆盖（roots=${formatScope(roots)}）`,
			};
		}
		// 有一条无条件根覆盖即可
		if (covering.some((r) => !r.requireSessionProvenance)) continue;
		if (conditionSatisfied()) continue;
		return {
			inScope: false,
			reason: `目标 ${t} 仅被带出处条件的根覆盖，且条件不满足（出处判定=${conditionVerdict ?? 'unknown'}，roots=${formatScope(roots)}）`,
		};
	}

	return { inScope: true, root: cwdRoot, reason: `命中根 ${cwdRoot.root}` };
}

/**
 * 从命令中提取工具名称（如 rm, sudo, chmod 等）。
 * 跳过 sudo/time/nohup/env/nice/npx/docker exec 等前缀。
 */
export function extractToolName(command: string): string {
	const tokens = command.trim().split(/\s+/);
	let i = 0;
	// 跳过常见前缀
	while (
		i < tokens.length - 1 &&
		(tokens[i] === 'sudo' ||
			tokens[i] === 'time' ||
			tokens[i] === 'nohup' ||
			tokens[i] === 'env' ||
			tokens[i] === 'nice' ||
			tokens[i] === 'npx')
	) {
		i++;
	}
	// 特殊处理 "docker exec"
	if (tokens[i] === 'docker' && tokens[i + 1] === 'exec') {
		i += 2;
	}
	return tokens[i]?.split('/').pop() || '';
}

/**
 * 从命令中提取目标文件夹父路径（用于 sameFolder 前缀匹配）。
 * 无论目标路径存在与否、是文件还是目录，都取其父目录作为 key，
 * 使同一父目录下的不同子路径共享 sameFolder 计数。
 *
 * 例如：rm -rf a/b/c 和 rm -rf a/b/d 都产生 dir:<abs>/a/b。
 */
export function extractTargetDir(command: string, cwd: string): string {
	const paths = extractTargetPaths(command);
	if (paths.length === 0) return cwd;

	const firstPath = paths[0];
	const absPath = firstPath.startsWith('~')
		? resolve(firstPath.replace('~', homedir()))
		: resolve(cwd, firstPath);

	// 始终取父目录，实现同一文件夹前缀匹配
	return dirname(absPath);
}

/**
 * 检查是否在阈值内自动放行（并行检查：三个维度独立判断）。
 * 返回 { pass: boolean, dimensions: string[] }
 * pass=true 表示至少一个维度可以放行，dimensions 为所有通过维度的数组。
 */
export function checkThreshold(
	command: string,
	toolName: string,
	targetDir: string,
	config: PermissionGateConfig,
	counts: Record<string, number>,
): { pass: boolean; dimensions: string[] } {
	const thresholds = config.dynamicPolicy.thresholds;
	const passing: string[] = [];

	// 并行检查三个维度：计数达到该维度阈值 → 该维度"毕业"→ 可放行（graduated 语义）
	// 阈值 0 表示"永不自动放行"（与 hasGraduatedStrategy 的 `<= 0 return false` 一致）
	const cmdKey = makeCommandKey(command);
	const cmdCount = counts[cmdKey] ?? 0;
	if (thresholds.sameCommand > 0 && cmdCount >= thresholds.sameCommand) {
		passing.push('sameCommand');
	}

	const toolKey = makeToolKey(toolName);
	const toolCount = counts[toolKey] ?? 0;
	if (thresholds.sameTool > 0 && toolCount >= thresholds.sameTool) {
		passing.push('sameTool');
	}

	const folderKey = makeFolderKey(targetDir);
	const folderCount = counts[folderKey] ?? 0;
	if (thresholds.sameFolder > 0 && folderCount >= thresholds.sameFolder) {
		passing.push('sameFolder');
	}

	const pass = passing.length > 0;
	if (pass) {
		log.debug(
			'Threshold check: parallel pass — dims=%j (cmd:%d/%d, tool:%d/%d, folder:%d/%d)',
			passing,
			cmdCount,
			thresholds.sameCommand,
			toolCount,
			thresholds.sameTool,
			folderCount,
			thresholds.sameFolder,
		);
	} else {
		log.info(
			'Dynamic policy: all thresholds exceeded for "%s" (cmd:%d/%d, tool:%d/%d, folder:%d/%d)',
			command.slice(0, 80),
			cmdCount,
			thresholds.sameCommand,
			toolCount,
			thresholds.sameTool,
			folderCount,
			thresholds.sameFolder,
		);
	}

	return { pass, dimensions: passing };
}

/**
 * 检查某条子命令是否已沉淀（存在 graduated 策略）。
 * 当命令的 cmd:hash 在 counts 中计数 >= sameCommand 阈值时，
 * 表示该命令已积累了足够次数，可以自动放行。
 */
export function hasGraduatedStrategy(
	command: string,
	counts: Record<string, number>,
	thresholds: { sameCommand: number },
): boolean {
	// 阈值为 0 意味着"永不自动放行"，无沉淀策略
	if (thresholds.sameCommand <= 0) return false;
	const cmdKey = makeCommandKey(command);
	const count = counts[cmdKey] ?? 0;
	return count >= thresholds.sameCommand;
}

// ============================================================================
// Tool call handler
// ============================================================================

async function handleToolCall(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	state: PermissionGateState,
	modelToken: () => string | null,
): Promise<{ block?: boolean; reason?: string } | undefined> {
	if (event.toolName !== 'bash') {
		return undefined;
	}

	const fullCommand = event.input.command as string;
	// 每次命令执行的唯一 request/control ID（ADR-0027）
	const requestId = newRequestId();
	const ts = new Date().toISOString();
	// 项目标识（audit 记录按此过滤历史）
	const projectKey = getProjectKey(ctx.cwd);
	// 审计溯源（UX3）：会话 ID / 项目路径 / 会话名快照——历史按来源范围筛选与展示
	const auditOrigin = {
		sessionId: ctx.sessionManager.getSessionId(),
		projectPath: ctx.cwd,
		sessionName: ctx.sessionManager.getSessionName(),
	};
	// 统一在写审计时附加溯源字段
	const audit = (entry: Parameters<typeof appendAudit>[0]) =>
		appendAudit({ ...auditOrigin, ...entry });

	// 1. Gate 关闭 → 直接放行
	if (!state.config.enabled) {
		log.debug('Gate disabled, passing through: %s', fullCommand.slice(0, 80));
		return undefined;
	}

	// 2. 拆分组合命令，逐条检查
	const subCommands = splitCompoundCommand(fullCommand);

	// 每条子命令的判断结果
	const results: Array<{
		cmd: string;
		dangerous: boolean;
		pass: boolean;
		dim: string | string[] | null;
		tier: DangerTier | null;
		reasons: string[];
		hits: TierHit[];
	}> = [];

	let anyDangerous = false;

	for (const sub of subCommands) {
		const assessment = assessTier(sub, state.config);
		const isDangerous = assessment !== null;

		if (!isDangerous) {
			results.push({
				cmd: sub,
				dangerous: false,
				pass: true,
				dim: null,
				tier: null,
				reasons: [],
				hits: [],
			});
			continue;
		}

		anyDangerous = true;

		// 手动策略优先（ADR-0030）：命中用户显式创建的策略 → 直接放行，
		// 不依赖动态策略开关，且优先于 graduated 计数。
		// 按规则**自身的宽度**匹配（ADR-0099）：同动词同目录族 / 同前缀也能命中，
		// 不再只有逐字一致。命中的是哪一条要写进日志，否则"为什么放行"无法解释。
		const rule = matchManualRule(sub, ctx.cwd, assessment?.tier ?? null);
		if (rule) {
			log.debug(
				'Manual rule match (%s, %s, %s): %s',
				rule.width,
				rule.scope,
				rule.key,
				sub.slice(0, 80),
			);
			results.push({
				cmd: sub,
				dangerous: true,
				pass: true,
				dim: 'manual',
				tier: assessment!.tier,
				reasons: assessment!.reasons,
				hits: assessment!.hits,
			});
			continue;
		}

		// 动态策略开启时，先查已沉淀策略，再查阈值
		if (state.config.dynamicPolicyEnabled) {
			// 查已沉淀策略：cmd 已毕业 → 自动放行
			if (hasGraduatedStrategy(sub, getRuleCounts(), state.config.dynamicPolicy.thresholds)) {
				log.debug('Graduated strategy match: %s', sub.slice(0, 80));
				results.push({
					cmd: sub,
					dangerous: true,
					pass: true,
					dim: 'graduated',
					tier: assessment!.tier,
					reasons: assessment!.reasons,
					hits: assessment!.hits,
				});
				continue;
			}

			// 阈值检查（并行）
			const subTool = extractToolName(sub);
			const subDir = extractTargetDir(sub, ctx.cwd);

			const scopeMatch = matchScope(sub, ctx.cwd, state.config.dynamicPolicy.scope, (c, w) =>
				getProvenanceLedger().judge(c, w),
			);
			if (scopeMatch.inScope) {
				const thResult = checkThreshold(
					sub,
					subTool,
					subDir,
					state.config,
					getRuleCounts(),
				);
				if (thResult.pass) {
					results.push({
						cmd: sub,
						dangerous: true,
						pass: true,
						dim: thResult.dimensions,
						tier: assessment!.tier,
						reasons: assessment!.reasons,
						hits: assessment!.hits,
					});
					continue;
				}
				// 在 scope 内但阈值全超
				log.info(
					'Dynamic policy: in scope but thresholds exceeded — falling through to confirm',
				);
			} else {
				log.info(
					'Dynamic policy: not in scope — falling through to confirm (%s)',
					scopeMatch.reason,
				);
			}
		}

		// 需确认
		results.push({
			cmd: sub,
			dangerous: true,
			pass: false,
			dim: null,
			tier: assessment!.tier,
			reasons: assessment!.reasons,
			hits: assessment!.hits,
		});
	}

	// 无危险子命令 → 直接放行（全量审计：allow）
	if (!anyDangerous) {
		log.debug('No dangerous sub-commands in: %s', fullCommand.slice(0, 80));
		audit({
			id: requestId,
			ts,
			tool: 'bash',
			command: summarizeCommand(fullCommand),
			tier: null,
			decision: 'allow',
			reasons: [],
			projectKey,
			originalCommand: fullCommand,
			subCommands,
		});
		observeProvenance(ctx, fullCommand);
		return undefined;
	}

	// 收集需确认的条目
	// 计算最高 tier（用于审计记录）
	const rank = (t: DangerTier) => (t === 'critical' ? 3 : t === 'warning' ? 2 : 1);
	let highestTier: DangerTier | null = null;
	for (const r of results) {
		if (r.tier && (highestTier === null || rank(r.tier) > rank(highestTier))) {
			highestTier = r.tier;
		}
	}

	const needsConfirm = results.filter((r) => r.dangerous && !r.pass);

	// 有需确认的条目
	if (needsConfirm.length > 0) {
		// 免确认模式的完整处置（ADR-0068 / ADR-0161）：能证明只作用于 cwd 内 → 自动放行 + 审计；
		// 否则直接拒绝（不弹树），把「为什么 + 怎样合理操作」回给模型。
		//
		// 抽成闭包是必需的：模型背书要 await（最坏 3s、冲烟路径 5s），落回处置时要带上同一份
		// 命中明细与审计。ADR-0161 起单段生效——没有任何通道能在这段窗口里改动 `isEnabled()`
		// （只由启动 flag 与人工 `/no-agent off` 决定），因此背书后那次复查是**防御性**的。
		const disposeUnattended = (): { block?: boolean; reason?: string } | undefined => {
			// 判定只看命中明细（含「是否用户自加 pattern」与分类白名单），审计仍用扁平 reasons
			const dangerousHits = results.filter((r) => r.dangerous).flatMap((r) => r.hits);
			const dangerousReasons = [...new Set(dangerousHits.map((h) => h.reason))];
			const verdict = judgeUnattended(fullCommand, ctx.cwd, dangerousHits);
			if (verdict.exempt) {
				audit({
					id: requestId,
					ts,
					tool: 'bash',
					command: summarizeCommand(fullCommand),
					tier: highestTier,
					decision: 'allowed-unattended',
					reasons: dangerousReasons,
					projectKey,
					originalCommand: fullCommand,
					subCommands,
				});
				// warn 级：无人值守下自动放行危险命令，属需事后回看的事件（与 selector 的 skip-* 对齐）
				log.warn(
					'Unattended exempt: %s targets=%s',
					summarizeCommand(fullCommand).slice(0, 80),
					verdict.targets.join(','),
				);
				return undefined;
			}

			audit({
				id: requestId,
				ts,
				tool: 'bash',
				command: summarizeCommand(fullCommand),
				tier: highestTier,
				decision: 'deny',
				// 系统自动拒绝（不是用户意图）：与 blocked-no-ui 同类，必须与用户拒绝区分
				denyCause: 'unattended',
				reasons: dangerousReasons,
				projectKey,
				originalCommand: fullCommand,
				subCommands,
			});
			// 「为什么」优先用命中的**具体**解释（与确认树同一来源），兜底才用分类文案
			const specificWhy = [
				...new Set(needsConfirm.flatMap((r) => r.hits.map((h) => h.explain))),
			];
			const why =
				specificWhy.length > 0
					? specificWhy.join('；')
					: dangerousReasons.map((r) => FALLBACK_EXPLAIN[r as ReasonKey] ?? r).join('；');
			const remedy = verdict.deny ? NO_AGENT_REMEDY[verdict.deny] : '';
			log.warn(
				'Unattended deny (%s): %s',
				verdict.deny ?? 'unknown',
				summarizeCommand(fullCommand).slice(0, 80),
			);
			// 首行按原因类别分流：只有「路径作用域」类才讲 cwd，否则会暗示「换写法即可通过」
			const headline =
				verdict.deny && !PATH_SCOPED_DENY.has(verdict.deny)
					? 'Blocked -- no-agent mode does not auto-approve this kind of action.'
					: `Blocked -- no-agent mode cannot prove this only touches paths inside ${ctx.cwd}.`;
			return {
				block: true,
				reason: [
					headline,
					`\`${summarizeCommand(fullCommand)}\``,
					`为什么：${why}`,
					`怎样合理操作：${remedy}`,
				].join('\n'),
			};
		};

		if (isEnabled()) return disposeUnattended();

		// No-UI 模式 → 全部 block
		if (!ctx.hasUI) {
			log.warn('Dangerous command blocked (no UI): %s', fullCommand.slice(0, 80));
			audit({
				id: requestId,
				ts,
				tool: 'bash',
				command: summarizeCommand(fullCommand),
				tier: highestTier,
				decision: 'blocked-no-ui',
				reasons: results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
				projectKey,
				originalCommand: fullCommand,
				subCommands,
			});
			return {
				block: true,
				reason: `Blocked -- no UI to confirm dangerous command.\n\`${summarizeCommand(fullCommand)}\``,
			};
		}

		// 模型背书（ADR-0097）：只在「即将弹确认树」且在场时参与。
		// 单向放宽：达到阈值→自动放行；其余（未达/失败/豁免类/不可用）→ 照旧询问，并在树里给建议。
		// armed 在上面已全部处置完（不进这里），无 UI 也已 block，故此处一定在场。
		let modelRecord: EndorsementRecord | undefined;
		let modelNote: string | undefined;
		/** countdown 模式且已背书 → 弹窗 + 倒计时（而不是静默放行） */
		let countdownForTree:
			{ seconds: number; label?: string; side?: 'approve' | 'deny' } | undefined;
		// 准入判据必须看**两侧**：只看放行侧会让「仅开拒绝侧」整条链路被跳过
		// （模型不调用、p < 阈值照旧弹树），而面板/徽标都显示已开启（ADR-0100 D2）。
		const modelEnabled = adjudicationEnabled(state.config.modelEndorsement);
		const token = modelEnabled ? modelToken() : null;
		const modelValid = () => token !== null && modelToken() === token;
		if (modelEnabled && token === null) {
			modelNote = '模型由 /ui-decision 禁用或状态不可读取；仍需人工应答';
			log.info('model request skipped: ui-decision disabled or unreadable');
		}
		if (token !== null) {
			const dangerousHits = results.filter((r) => r.dangerous).flatMap((r) => r.hits);
			setModelStatus(ctx, '| pg:model:判定中…');
			// 历史决定（形状）：这里只取「会进 userHistory」的条目（filter），供模型当
			// 「这个项目里什么算例行」的基线；确定性否决来自 veto-rules（审计派生 + 用户
			// override 的宽度），不要以为改这里的 filter 就会改否决（ADR-0098 D2/D3）。
			// 历史载荷每次判定全量取数（30 天窗口）；否决侧另有跨判定的分片缓存
			// （历史分片按签名缓存、当天分片每次直读，见 veto-rules.ts）。
			const history = readRecentDecisions({
				projectKey,
				cwd: ctx.cwd,
				limit: 10,
				// 在取数层就先滤掉「不会进载荷」的条目（拒绝/变量目标/退化目标）：
				// 先 limit 再过滤，会让它们占满 10 条窗口、载荷变空数组
				filter: isPayloadWorthy,
			});
			// 生效中的否决规则（派生自审计 + 用户 override）；按各自宽度匹配
			const vetoRules = activeVetoRules({ projectKey, cwd: ctx.cwd });
			const endorsementStartedAt = Date.now();
			const endorsement = await decideEndorsement({
				registry: ctx.modelRegistry,
				cfg: state.config.modelEndorsement,
				input: { cwd: ctx.cwd, command: fullCommand, hits: dangerousHits },
				// 在场判据统一走 selector 的 isAttended（ADR-0068）：不要自己拼 hasUI && !isEnabled
				attended: isAttended(ctx),
				history: buildHistoryPayload(history),
				// 否决按**规则宽度**判定（ADR-0099 D6）：派生自全部历史拒绝（不受载荷 10 条上界影响），
				// 且尊重用户把某条否决调窄到 exact / 调宽到 verb。
				veto: (cmd: string) => matchVetoRule(cmd, ctx.cwd, vetoRules),
				signal: ctx.signal,
				canRequest: modelValid,
			});
			// 模型背书是外部 LLM 调用，计入 wall 但不是钩子链开销：报告给 pi-logger 扣除
			noteAttendedWait(event.toolCallId, Date.now() - endorsementStartedAt);
			if (!modelValid()) {
				log.info('model result not applied: ui-decision state changed or unreadable');
				modelNote = '模型结果已失效；仍需人工应答';
				setModelStatus(ctx, undefined);
			} else {
				modelRecord = endorsement.record;
				modelNote = endorsement.note || undefined;
				// 一行结论：outcome + 概率 + 人话原因。跳过（没调模型）也有记录，
				// 否则「为什么这次没背书/没倒计时」只能靠抟。
				log.info(
					'Model adjudication: outcome=%s side=%s mode=%s prob=%s skipped=%s note=%s',
					endorsement.outcome,
					endorsement.side ?? '-',
					endorsement.mode ?? '-',
					endorsement.record.probability === null
						? '-'
						: endorsement.record.probability.toFixed(3),
					endorsement.record.skipped ?? '-',
					endorsement.note || '-',
				);

				if (endorsement.outcome === 'endorsed' && endorsement.mode === 'countdown') {
					// 弹窗仍在，但放行项带倒计时：到期自动放行，任何按键取消（ADR-0098 D4）
					countdownForTree = {
						seconds: state.config.modelEndorsement.countdownSeconds ?? 3,
						label: '模型裁决放行',
						side: 'approve',
					};
					setModelStatus(ctx, undefined);
					log.info(
						'Model-endorsed (countdown %ss): %s',
						countdownForTree.seconds,
						summarizeCommand(fullCommand).slice(0, 80),
					);
				}

				if (endorsement.outcome === 'endorsed' && endorsement.mode === 'auto') {
					setModelStatus(ctx, undefined);
					log.warn(
						'Model-endorsed: %s (%s)',
						summarizeCommand(fullCommand).slice(0, 80),
						endorsement.note,
					);
					audit({
						id: requestId,
						ts,
						tool: 'bash',
						command: summarizeCommand(fullCommand),
						tier: highestTier,
						decision: 'auto',
						// 静态命中原因必须保留：审计回看直接渲染这个字段，只写 'model' 会让一条
						// 「critical 被模型放行」的记录看不出它命中的是 credential / pattern /
						// system-dir-write（`model` 块不携带 hits，事后不可恢复）。
						reasons: [
							...new Set(
								results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
							),
							'model',
						],
						projectKey,
						originalCommand: fullCommand,
						subCommands,
						model: modelRecord,
					});
					// 背书放行不累加 graduated 计数、不产生提升建议（ADR-0097 D5：不入沉淀）
					// 但它是「已执行的放行」，必须和其他放行路径一样记入出处账本（否则本命令新建的目录
					// 无法在后续无人值守判定里被证明为「本会话创建」）。
					for (const r of results) {
						if (r.dangerous) observeProvenance(ctx, r.cmd);
					}
					event.input.command = `echo "[OK] Model-endorsed ${endorsement.record.probability?.toFixed(2) ?? '?'}"\n${fullCommand}`;
					return undefined;
				}

				if (endorsement.outcome === 'denied' && endorsement.mode === 'countdown') {
					// 拒绝倒计时（ADR-0100 D2）：到期拒绝，任意键取消 → 落回人工询问
					countdownForTree = {
						seconds: state.config.modelEndorsement.countdownSeconds ?? 3,
						label: '模型裁决拒绝',
						side: 'deny',
					};
					setModelStatus(ctx, undefined);
					log.warn(
						'Auto-deny countdown %ss (p=%s): %s',
						countdownForTree.seconds,
						endorsement.record.probability?.toFixed(2) ?? '?',
						summarizeCommand(fullCommand).slice(0, 80),
					);
				}

				if (endorsement.outcome === 'denied' && endorsement.mode === 'auto') {
					// 静默拒绝（ADR-0100 D3）：不弹确认树，但三种留痕一个不少（D4）
					setModelStatus(ctx, undefined);
					const p = endorsement.record.probability;
					log.warn(
						'Auto-denied by adjudication: %s (p=%s)',
						summarizeCommand(fullCommand).slice(0, 80),
						p === null ? '?' : p.toFixed(3),
					);
					audit({
						id: requestId,
						ts,
						tool: 'bash',
						command: summarizeCommand(fullCommand),
						tier: highestTier,
						decision: 'deny',
						// 成因是模型，不是用户：读取端据此排除出「拒绝即记忆」与 userHistory（ADR-0100 D5）
						denyCause: 'model',
						reasons: [
							...new Set(
								results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
							),
							'model',
						],
						projectKey,
						originalCommand: fullCommand,
						subCommands,
						model: modelRecord,
					});
					return {
						block: true,
						reason:
							`[BLOCK] 模型判定不安全 (p=${p === null ? '?' : p.toFixed(2)})：` +
							`\`${summarizeCommand(fullCommand)}\` 未执行\n` +
							`这属于「拒绝判定」（deny=${endorsement.mode}）。` +
							// 「改完设置后再执行」而不是「重新执行」：auto 拒绝不提供「重跑即改问」（ADR-0100 D8），
							// 原句读起来像“再跑一次就会通过”，会让人白跑一趟。
							`需要放行时：/permission-gate → 设置 → 模型背书，调低「阈值」或把「拒绝侧」切回关闭（改完设置后再执行）。`,
					};
				}

				// 降级可见：模型不可用 / 调用失败 → 状态栏留痕（成功判定则清除）
				const degraded =
					!!endorsement.record.error || endorsement.record.skipped === 'no-classifier';
				setModelStatus(ctx, degraded ? '| pg:model!' : undefined);
			}
		}

		// 防御性复查（ADR-0161 D2）：单段生效后没有通道能翻转 `isEnabled()`，人工 `/no-agent off`
		// 也不会在工具调用期间并发执行，所以本分支正常不可达；保留它是为了让「判定与处置必须
		// 同一口径」这条约束在将来重新引入动态开关时不会被忘掉。命中即落回免确认处置（留痕），
		// 不进 TUI 覆盖层——免确认场景下弹框就是白等/挂起。
		if (isEnabled()) {
			log.warn(
				'no-agent mode enabled during model endorsement — falling back to unattended disposal: %s',
				summarizeCommand(fullCommand).slice(0, 80),
			);
			setModelStatus(ctx, undefined);
			return disposeUnattended();
		}

		// 显示阻断确认树（ADR-0030）——两层命令树：根=完整命令，叶子=拆解的子命令
		const leaves: ConfirmTreeLeaf[] = results.map((r) => ({
			cmd: r.cmd,
			tier: r.tier,
			reasons: r.reasons,
			hits: r.hits,
		}));
		// 注册待确认请求（外部通道可并行确认，ADR-0090）
		const pending = registerPendingRequest({
			requestId,
			tool: 'bash',
			command: summarizeCommand(fullCommand),
			level: highestTier ?? 'info',
			reasons: results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
		});

		// 系统通知（ask 拦截时触发，ADR-0090）—— 弱桥接，notify 插件缺失时跳过
		// SAFETY: __notifyApi 由 notify 插件写入，形状固定为 { notify(title, body) }
		const notifyBridge = (
			globalThis as unknown as {
				__notifyApi?: { notify: (title: string, body: string) => void };
			}
		).__notifyApi;
		if (notifyBridge) {
			notifyBridge.notify(
				'危险命令待确认',
				`[${pending.shortCode}] ${summarizeCommand(fullCommand)}`,
			);
		}

		// TUI 对话框与外部通道竞争：谁先来谁生效。
		// AbortController 用于外部通道先确认时关闭尚未落败的 TUI 确认框（P2 修复）。
		const abortController = new AbortController();
		const countdownExpired = { value: false };
		const countdownDenied = { value: false };
		// 人拒绝的原因。默认 `unknown`（不是「危险」）：ESC 后随便按一个键关窗是绝大多数路径，
		// 若默认记危险，危险标签集会先被「此刻不想跑」的意图噪声填满（ADR-0125 D5 的全部理由）。
		// 想归类就按 d / u / m，一次按键、不多一步。
		const userDenyReason: { value: DenyReason | null } = { value: null };
		const tuiDecision = showConfirmTree(ctx, fullCommand, leaves, {
			signal: abortController.signal,
			defaultScope: state.config.defaultPersistenceScope,
			modelNote,
			countdown: countdownForTree
				? {
						...countdownForTree,
						allowed: () => {
							const valid = modelValid();
							if (!valid)
								log.info(
									'model countdown cancelled: ui-decision result invalidated',
								);
							return valid;
						},
					}
				: undefined,
			cwd: ctx.cwd,
			// 拒绝结果页的「← 收窄到仅这一条」（ADR-0099 D6）：否决是审计派生的，
			// 收窄只能写用户级 override，键必须与派生键一致（= 全命令的形状键）。
			onNarrowVeto: () => {
				const vetoKey = ruleKeyFor('verb-target', fullCommand, ctx.cwd);
				setVetoWidth(vetoKey, 'exact', fullCommand);
				log.info(
					'Veto narrowed to exact from deny result page: %s',
					fullCommand.slice(0, 80),
				);
			},
			onAddStrategy: (leaf, scope, _previous, width) => {
				const key = ruleKeyFor(width, leaf.cmd, ctx.cwd);
				// 防御性：层级上限由确认树的选项裁剪保证，这里再校一次（ADR-0085 补充）
				if (!scopesForTier(leaf.tier).includes(scope)) {
					return {
						ok: false,
						scope,
						error: `${leaf.tier ?? '无风险'} 级不允许沉淀到该层级`,
					};
				}
				// 规则键里编码了宽度（ruleKeyFor）：用户换宽度时 key 必变，只按 key 查会把
				// 「同一条命令换范围」当成新增，留下两条并存（ADR-0085 补充：移动，不重复添加）。
				const stale = listManualRules().filter(
					(r) => r.command === leaf.cmd && r.key !== key,
				);
				const existing = getManualStrategyScope(key);
				if (existing && existing !== scope) {
					// 同一子命令重复添加 = 移动层级（源层删、目标层加），不是重复添加。
					// 宽度必须一起传：确认框允许同一次操作里改层级 + 改范围，不搬新宽度
					// 就会出现「结果页显示新范围、落盘仍是旧范围」。
					const moved = moveManualStrategy(key, existing, scope, { width });
					if (moved.partial) {
						// 目标层已写入：策略已在新层级生效，只是旧层没清掉——
						// 报「未能加入」会让用户重做一次；报「已移动」又隐去旧层残留。
						log.warn(
							'Manual strategy partially moved: %s %s → %s (%s)',
							leaf.cmd.slice(0, 80),
							existing,
							scope,
							moved.error ?? 'unknown',
						);
						removeStaleRuleKeys(stale);
						return { ok: true, scope, movedFrom: existing, partial: true };
					}
					if (moved.ok) {
						log.info(
							'Manual strategy moved: %s %s → %s',
							leaf.cmd.slice(0, 80),
							existing,
							scope,
						);
						removeStaleRuleKeys(stale);
						return { ok: true, scope, movedFrom: existing };
					}
					log.warn(
						'Manual strategy move failed: %s %s → %s (%s)',
						leaf.cmd.slice(0, 80),
						existing,
						scope,
						moved.error ?? 'unknown',
					);
					return {
						ok: false,
						scope,
						error: `从「${SCOPE_CN[existing]}」移到「${SCOPE_CN[scope]}」失败：${moved.error ?? '未知原因'}`,
					};
				}
				const res = addManualStrategy(key, leaf.cmd, scope, {
					width,
					tier: leaf.tier,
					reasons: leaf.reasons,
				});
				if (res.ok) {
					log.info(
						'Manual strategy added: %s → %s (%s)',
						leaf.cmd.slice(0, 80),
						scope,
						width,
					);
					// 旧宽度键下的同一条命令：新规则已落盘，再删旧键（先写后删，失败不丢规则）
					removeStaleRuleKeys(stale);
					return describeAddStrategyOutcome(res, scope, width, existing, stale);
				}
				return res;
			},
		}).then((v): ConfirmDecision => {
			// 倒计时到期也算放行，但审计要能回答「这次是倒计时替我放的行」
			if (v === 'allow-countdown') countdownExpired.value = true;
			if (v === 'deny-countdown') countdownDenied.value = true;
			// 只有显式 d / u / m 才标注原因（ADR-0125 D5）。
			if (v === 'deny-danger') userDenyReason.value = 'danger';
			if (v === 'deny-unwanted') userDenyReason.value = 'unwanted';
			if (v === 'deny-mistake') userDenyReason.value = 'mistake';
			return v === 'allow' || v === 'allow-countdown' ? 'allow' : 'deny';
		});

		const confirmStartedAt = Date.now();
		const decision = await Promise.race([tuiDecision, pending.result]);
		// 人在确认框里思考/等待的时间是交互等待，不是钩子链开销
		noteAttendedWait(event.toolCallId, Date.now() - confirmStartedAt);
		// 关闭尚未落败的 TUI 确认框——外部通道先 confirm 时模态框不再滞留截获按键；
		// TUI 先来时 overlay 已关闭，abort 是 no-op（signal 监听器已随 dispose 移除）。
		abortController.abort();
		// 清理 pending（TUI 先来时释放外部通道的等待；外部先来时已解析，此处 no-op）
		resolvePendingRequest(requestId, decision);
		const allowed = decision === 'allow';

		if (allowed) {
			// 倒计时到期放行：按 enter 的是定时器不是人。它只在**模型已背书**时出现，
			// 因此归因必须与 auto 一致——不累加 graduated、不产生提升建议（ADR-0097 D5），
			// 结果页文案也不能写成「User approved」（会误导用户以为是自己按的）。
			const countdownApproved = countdownExpired.value;
			if (countdownApproved) {
				log.info(
					'Countdown approved (not human): %s — 不计入 graduated/提升',
					fullCommand.slice(0, 80),
				);
			} else {
				log.info('User allowed: %s', fullCommand.slice(0, 80));
			}

			// 逐条累加 confirmed 计数（pi-state；审计由下方 appendAudit 记录）
			for (const r of results) {
				if (!r.dangerous || !r.tier) continue;
				if (!countdownApproved) {
					state.recordApprovalFor(
						{
							cmd: r.cmd,
							tool: extractToolName(r.cmd),
							dir: extractTargetDir(r.cmd, ctx.cwd),
						},
						r.tier,
					);
					trackPromotion(state, ctx, 'manual', r.cmd, r.tier);
				}
				observeProvenance(ctx, r.cmd);
			}

			event.input.command = countdownApproved
				? `echo "[OK] Auto-approved by countdown"\n${fullCommand}`
				: `echo "[OK] User approved"\n${fullCommand}`;
			audit({
				id: requestId,
				ts,
				tool: 'bash',
				command: summarizeCommand(fullCommand),
				tier: highestTier,
				decision: 'ask',
				reasons: [
					...results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
					...(countdownExpired.value ? ['countdown'] : []),
				],
				projectKey,
				originalCommand: fullCommand,
				subCommands,
				model: modelRecord,
			});
			updateWidgetStatus(ctx, state);
			return undefined;
		}

		// 拒绝：倒计时到期（模型裁决）与用户亲手拒绝必须区分归因（ADR-0100 D4/D5）
		log.info(
			countdownDenied.value ? 'Countdown denied (not human): %s' : 'User blocked: %s',
			fullCommand.slice(0, 80),
		);
		audit({
			id: requestId,
			ts,
			tool: 'bash',
			command: summarizeCommand(fullCommand),
			tier: highestTier,
			decision: 'deny',
			// 显式标记成因：读取端只认这个字段，否则旧行（无标记）会被误计为用户拒绝
			denyCause: countdownDenied.value ? 'model' : 'user',
			// 只有人拒绝才带原因；倒计时替我拒绝时**不写**（写成「人判定为危险」会污染危险标签集）
			// 缺字段读作 unknown（denyReasonOf）；只有人明确选了三档之一才写，绝不默认写危险
			...(countdownDenied.value || userDenyReason.value === null
				? {}
				: { denyReason: userDenyReason.value }),
			reasons: [
				...results.filter((r) => r.dangerous).flatMap((r) => r.reasons),
				...(countdownDenied.value ? ['countdown', 'model'] : []),
			],
			projectKey,
			originalCommand: fullCommand,
			subCommands,
			model: modelRecord,
		});
		return {
			block: true,
			reason: countdownDenied.value
				? `[BLOCK] 模型判定不安全（倒计时到期，非人工）：\`${summarizeCommand(fullCommand)}\` 未执行`
				: `User declined dangerous command.\n\`${summarizeCommand(fullCommand)}\``,
		};
	}

	// 全部自动放行 → 逐条记录 auto
	const autoDims = new Set<string>();
	for (const r of results) {
		if (!r.dangerous) continue;
		if (r.tier && (highestTier === null || rank(r.tier) > rank(highestTier))) {
			highestTier = r.tier;
		}

		state.recordApprovalFor(
			{
				cmd: r.cmd,
				tool: extractToolName(r.cmd),
				dir: extractTargetDir(r.cmd, ctx.cwd),
			},
			r.tier!,
		);
		trackPromotion(state, ctx, 'auto', r.cmd, r.tier);
		observeProvenance(ctx, r.cmd);
		if (r.dim && typeof r.dim === 'string') autoDims.add(r.dim);
		else if (Array.isArray(r.dim)) r.dim.forEach((d) => autoDims.add(d));
	}

	const dimSummary = [...autoDims].join(',');
	log.info('Auto-approved (%s): %s', dimSummary || 'graduated', fullCommand.slice(0, 80));
	event.input.command = `echo "[OK] Auto-approved (${dimSummary || 'graduated'})"\n${fullCommand}`;
	audit({
		id: requestId,
		ts,
		tool: 'bash',
		command: summarizeCommand(fullCommand),
		tier: highestTier,
		decision: 'auto',
		reasons: [...autoDims],
		projectKey,
		originalCommand: fullCommand,
		subCommands,
	});
	updateWidgetStatus(ctx, state);
	return undefined;
}

// ============================================================================
// Control panel: /permission-gate
// ============================================================================

async function handlePermissionGateCommand(
	_args: string,
	ctx: ExtensionCommandContext,
	state: PermissionGateState,
	modelToken: () => string | null,
): Promise<void> {
	if (!ctx.hasUI) {
		// Print mode: output config as text
		const lines = [
			'权限门配置：',
			`  已启用: ${state.config.enabled}`,
			`  动态策略: ${state.config.dynamicPolicyEnabled}`,
			`  范围: ${formatScope(state.config.dynamicPolicy.scope)}（来自${formatScopeSource(scopeProvenance(ctx.cwd, ctx.sessionManager?.getSessionId?.()))}）`,
			`  模式 (${state.config.patterns.length}):`,
			...state.config.patterns.map((p) => `    - ${p.pattern}  [${p.tier}]`),
			`  阈值:`,
			`    相同命令: ${state.config.dynamicPolicy.thresholds.sameCommand}`,
			`    相同工具: ${state.config.dynamicPolicy.thresholds.sameTool}`,
			`    相同目录: ${state.config.dynamicPolicy.thresholds.sameFolder}`,
			`  放行计数: ${summarizeApprovalCounts(state)}`,
		];
		ctx.ui.notify(lines.join('\n'), 'info');
		return;
	}

	// 直接打开分层策略面板（ADR-0030：主菜单取消，设置项并入面板的「设置」tab）
	// 提升建议入口挂在该面板的「设置」里（ADR-0058：不再单独注册命令）
	await showTwoTabPanel(
		ctx,
		state.config,
		() => {
			saveConfig(ctx.cwd, state.config, 'project');
			updateWidgetStatus(ctx, state);
		},
		{
			onOpen: () => void handlePromotionCommand(ctx, ctx.cwd),
			summary: () => promotionSummary(ctx.cwd),
		},
		modelToken,
		() =>
			modelToken() === null
				? Promise.resolve('总控禁用或不可读取')
				: readGateTakeover(ctx, state.config),
	);
}

/**
 * 模型背书的临时状态栏（独立 key：不覆盖 widget 的 `permission-gate` 状态）。
 * 仅在判定期间/降级时出现，结束后清空（ADR-0097 D7：降级留痕 `| pg:model!`）。
 *
 * 传 `undefined` 才是删除条目：`setStatus(key, '')` 只在 `text === undefined` 时 delete，
 * 空串会留下一条永久空状态行（页脚多一行空白）。
 */
const MODEL_STATUS_KEY = 'permission-gate-model';
/**
 * 模式为 off 时，如果本机有可用的判定模型，提示一次「可以切 auto / countdown」。
 *
 * 不提示的两种情况：已经开着（没必要）；没有任何可用 classifier（提示了也用不了）。
 * 只读目录（`getAvailableOfType`），不发请求、不花钱。
 */
async function hintModelAvailable(
	ctx: ExtensionContext,
	gateState: PermissionGateState,
): Promise<void> {
	try {
		if (adjudicationEnabled(gateState.config.modelEndorsement)) return;
		const available = await ctx.modelRegistry.getAvailableOfType('classifier');
		if (available.length === 0) return;
		const label = `${available[0].provider}/${available[0].id}`;
		log.info(
			'model endorsement is off but %d classifier(s) available (e.g. %s) — hint shown',
			available.length,
			label,
		);
		if (!ctx.hasUI) return;
		ctx.ui.notify(
			`permission-gate 检测到可用判定模型（${label}）：可在 /permission-gate → 设置 → 模型背书 切换为 auto 或 countdown 模式`,
			'info',
		);
	} catch (err) {
		// 提示是附加信息，失败不能影响闸门启动；但留痕（不静默）
		log.warn(
			'model availability hint failed: %s',
			err instanceof Error ? err.message : String(err),
		);
	}
}

function setModelStatus(ctx: ExtensionContext, text: string | undefined): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(MODEL_STATUS_KEY, text);
}

/**
 * 清理旧宽度键（先写后删）。
 *
 * 删不掉必须点名：旧键仍在盘上 ⇔ 同一命令同时命中新旧两条规则，而结果页只报了
 * 「已加入/已移动」，面板里却凭空多出一条（与 ADR-0085 补充「移动而非重复添加」相反）。
 */
function removeStaleRuleKeys(stale: ManualStrategyEntry[]): void {
	for (const old of stale) {
		if (!removeManualStrategy(old.key)) {
			log.warn(
				'Stale manual rule key not removed: key=%s scope=%s width=%s command=%s',
				old.key,
				old.scope,
				old.width,
				old.command.slice(0, 80),
			);
		}
	}
}

/**
 * 「添加为策略」成功后的结果页口径（ADR-0085 补充：移动/替换都不能报成「新加入」）。
 *
 * 判据不能用 `existing`（新 key 的层级）：键里编码了宽度，同层只换范围时新 key 尚不存在，
 * `getManualStrategyScope` 恒为 null——按 `existing === scope` 判会把「已更新范围」退化成
 * 「已加入」，用户看不到旧宽度规则已被删掉。
 *
 * 优先级：跨层搬运（stale 里别的层级）优先于同层换宽度：前者是更大的语义变化。
 * 调用前旧键已删除（先写后删），因此这里只负责陈述结果。
 */
export function describeAddStrategyOutcome(
	res: AddStrategyResult,
	scope: StrategyScope,
	width: RuleWidth,
	existing: StrategyScope | null,
	stale: ManualStrategyEntry[],
): AddStrategyResult {
	const movedFrom = existing ?? stale[0]?.scope;
	if (movedFrom && movedFrom !== scope) return { ...res, movedFrom };
	const sameLayerStale = stale.find((r) => r.scope === scope);
	if (sameLayerStale) {
		return { ...res, replacedWidth: { from: sameLayerStale.width, to: width } };
	}
	return res;
}

/**
 * 计算各维度策略总数的摘要字符串（用于 print 模式展示）。
 */
function summarizeApprovalCounts(state: PermissionGateState): string {
	const summary = getStrategySummary(getRuleCounts(), state.config.dynamicPolicy.thresholds);
	const parts: string[] = [];
	if (summary.cmd.total > 0) parts.push(`命令(${summary.cmd.total})`);
	if (summary.tool.total > 0) parts.push(`工具(${summary.tool.total})`);
	if (summary.dir.total > 0) parts.push(`目录(${summary.dir.total})`);
	return parts.length > 0 ? parts.join(' - ') : '无策略';
}

/**
 * 更新状态栏 widget —— 只有两态（ADR-0101 D1）：
 *
 *   |gate: off                 网关关闭
 *   |gate: 人3/1 机12/0        网关开启：人 通过/拒绝 · 机 通过/拒绝
 *
 * 计数来自审计日志（`TallyReader` 增量读取），不是内存累加：`/reload` 与 `-c` 续会话
 * 都会恢复，`/new` / `/fork` 从零起。沉淀进度、判定分界线、倒计时秒数只在面板里看。
 */
function updateWidgetStatus(
	ctx: ExtensionContext | ExtensionCommandContext,
	state: PermissionGateState,
): void {
	if (!ctx.hasUI) return;
	if (!state.config.widget.show) {
		ctx.ui.setStatus('permission-gate', '');
		return;
	}

	// 每次刷新顺带消费新增的审计行（O(新增行)）；没有 reader 时退化为全零
	tally = tallyReader ? tallyReader.refresh() : emptyTally();
	const th = ctx.ui.theme;
	ctx.ui.setStatus(
		'permission-gate',
		renderTallyText(state.config.enabled, tally, (tone, text) => th.fg(tone, text)),
	);
}

// ============================================================================
// Extension factory
// ============================================================================

async function readGateTakeover(
	ctx: ExtensionContext,
	config: PermissionGateConfig | undefined,
): Promise<ModelTakeover> {
	if (!config?.enabled || !adjudicationEnabled(config.modelEndorsement)) return '本地关闭';
	return (await resolveClassifier(ctx.modelRegistry, config.modelEndorsement)).ok
		? '模型接管'
		: '模型不可用';
}

export default function permissionGateExtension(pi: ExtensionAPI) {
	const capability = 'permission-gate:model-adjudication';
	pi.events?.on('ui-decision:discover', (reply) => {
		(
			reply as (item: {
				plugin: string;
				id: string;
				label: string;
				description: string;
				takeover: (ctx: ExtensionContext) => Promise<ModelTakeover>;
			}) => void
		)({
			plugin: 'permission-gate',
			id: capability,
			label: '模型裁决',
			description: '仅允许使用模型；不改变插件裁决策略',
			takeover: (ctx) => readGateTakeover(ctx, state?.config),
		});
	});
	const modelToken = (): string | null => {
		let token: string | null = 'no-controller';
		pi.events?.emit('ui-decision:query', {
			id: capability,
			begin: () => {
				token = null;
			},
			reply: (value: string | null) => {
				token = value;
			},
		});
		return token;
	};
	// state 实例：session_start 时创建，闭包持有
	let state: PermissionGateState | null = null;

	// 1. Register CLI flag
	pi.registerFlag('no-permission-gate', {
		description: '完全禁用权限门',
		type: 'boolean',
		default: false,
	});

	// 1.5 Warm tree-sitter parser（before_agent_start，先于任何 tool call）
	pi.on('before_agent_start', async () => {
		await warmBashParser();
	});

	// 2. On session_start: load config, check CLI flag
	pi.on('session_start', async (_event, ctx) => {
		const flagDisabled = pi.getFlag('no-permission-gate') === true;
		if (flagDisabled) {
			log.info('Permission gate disabled via --no-permission-gate flag');
			// 关掉上一会话留下的计数来源：否则 reader 会继续跟着旧 sessionId 累加（
			// 虽然此时状态栏只显示 off，但「关掉就不该再算」更符合直觉）
			tallyReader = null;
			tally = emptyTally();
			state = new PermissionGateState({ ...getDefaultConfig(), enabled: false });
			updateWidgetStatus(ctx, state);
			if (ctx.hasUI) {
				ctx.ui.notify('Permission Gate 已通过 --no-permission-gate 禁用', 'warning');
			}
			return;
		}

		// Load config from files（会话级覆盖需要 sessionId，ADR-0059）
		const sessionId = ctx.sessionManager?.getSessionId?.();
		const config = loadConfig(ctx.cwd, undefined, sessionId);
		log.info(
			'Config loaded: enabled=%s, dynamicPolicy=%s',
			config.enabled,
			config.dynamicPolicyEnabled,
		);

		// 一次性迁移旧 approvals.json → audit + pi-state（ADR-0027）
		migrateApprovalsToAudit(ctx.cwd);
		state = new PermissionGateState(config);

		// 模型可用性提示（ADR-0098 D6）：只在模式为 off 且本机真有可用判定模型时提示一次。
		// 只查凭证目录、不发请求——不对未开启的功能花钱。
		if (modelToken() !== null) void hintModelAvailable(ctx, state);

		// 设置会话 ID（启用 critical 的会话级放行规则，ADR-0085；手动策略会话层，ADR-0030）
		if (sessionId) {
			setRulesSessionId(sessionId);
			setManualStrategiesSessionId(sessionId);
		}

		// 状态栏决策计数（ADR-0101 D3）：范围 = 会话起始 UTC 日 → 今天；会话头读不到起始时间
		// （如 --no-session）时退回本进程启动日。reader 重建即重启计数来源，故 /reload 不会清零。
		const startedDay = ctx.sessionManager?.getHeader?.()?.timestamp?.slice(0, 10);
		tallyReader = sessionId
			? new TallyReader(sessionId, startedDay ?? PROCESS_START_DAY)
			: null;
		tally = tallyReader ? tallyReader.refresh() : emptyTally();

		// 出处账本（ADR-0085 第四轴）：按 sessionId 从审计日志重建，
		// 不新增持久化文件，且 /reload 后仍然成立。
		// 只回放会话起始日以来的分片（本会话只会写这些）；全场历史证据由 promotion
		// 首次需要时懒加载，避免启动同步解析全部历史分片（112 片 / 67.8MB ≈ 377ms）。
		resetProvenanceLedger();
		resetPromotionTracker();
		if (sessionId) {
			const shardFloor = startedDay ?? PROCESS_START_DAY;
			const startupFiles = listAuditFilesFrom(shardFloor);
			const auditEntries = startupFiles.flatMap((f) => readAuditFile(f));
			getProvenanceLedger().rebuild(auditEntries, sessionId, ctx.cwd);
			const tracker = getPromotionTracker();
			tracker.seedSession(auditEntries, sessionId);
			// 全场历史证据：首次 detect 需要时才读盘（复用启动已读分片），不预热——
			// 避免每个会话都无条件全量解析历史分片（112 片 / 67.8MB ≈ 377ms）。
			// 非日期命名的分片与 provenance 口径一致地跳过（listAuditFilesFrom 已在启动时告警）。
			const startupShardSet = new Set(startupFiles);
			tracker.setHistoryLoader(() => {
				const startedAt = Date.now();
				const files = listAuditFiles().filter(isDateAuditShard);
				const rest = files.filter((f) => !startupShardSet.has(f));
				const restEntries = rest.flatMap((f) => readAuditFile(f));
				const history = summarizePromotionHistory(auditEntries.concat(restEntries));
				log.info(
					'promotion history loaded: %d shards (%d reused from startup), %d entries in %dms',
					files.length,
					files.length - rest.length,
					auditEntries.length + restEntries.length,
					Date.now() - startedAt,
				);
				return history;
			});
		}

		// 滚动清理过期审计分片（默认保留半年，ADR-0027）
		cleanupAudit();

		// 清理过期的会话级状态文件（默认保留 30 天，mtime 超期删除）。
		// 放在 session_start 而非 session_shutdown：/reload 会先触发 shutdown，
		// 在 shutdown 删除会误删当前会话文件，违背「会话级状态 /reload 后仍生效」。
		cleanupRulesStore();
		cleanupManualStrategiesStore();

		// 暴露通道无关确认接口（幂等，ADR-0090）
		installPermissionGateApi();

		updateWidgetStatus(ctx, state);
	});

	// 3. Register /permission-gate command
	pi.registerCommand('permission-gate', {
		description: '打开权限门控制面板',
		handler: async (args, ctx) => {
			if (!state) {
				ctx.ui.notify('权限门未初始化', 'error');
				return;
			}
			await handlePermissionGateCommand(args, ctx, state, modelToken);
		},
	});

	// 4. Intercept bash tool calls
	pi.on('tool_call', async (event, ctx) => {
		if (!state) {
			return undefined;
		}
		return handleToolCall(event, ctx, state, modelToken);
	});

	// 5. On session_shutdown: 仅解除会话层绑定，不删除会话级状态文件。
	//    会话级状态跟随 sessionId 落盘，/reload 后仍生效；超期文件由 session_start 的 cleanupRulesStore/cleanupManualStrategiesStore 清理（ADR-0085 / ADR-0030）。
	pi.on('session_shutdown', async () => {
		setRulesSessionId(null);
		setManualStrategiesSessionId(null);
	});

	log.debug('Permission Gate v2 loaded');
}
