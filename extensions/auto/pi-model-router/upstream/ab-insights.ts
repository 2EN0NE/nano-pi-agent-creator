/**
 * [pi-model-router patch-61] A/B 效果摘要与人工确认调优提升（ADR-0194 / ADR-0180）。
 *
 * 严格通过 pi-lab 公共 ExperimentAPI（弱依赖全局桥）读取后验结果；pi-lab 缺失时优雅降级。
 * 任何配置变更都先产出候选建议，经用户确认（且目标文件未陈旧）才原子落盘；支持安全撤销。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { routerConfigFiles, runtimeFile } from './router-paths.ts';
import { modelProfilesPath } from './model-profiles.ts';
import { logWarn } from './logging.ts';
import { formatLocalTime, localDayKey } from './zh-copy.ts';

/** 诊断日志去重（有界）：同一查询/上下文键失败只留一次原因，避免面板刷新刷屏 */
const warnedAbFailures = new Set<string>();
function warnAbOnce(key: string, message: string, error?: unknown): void {
	if (warnedAbFailures.has(key) || warnedAbFailures.size >= 200) return;
	warnedAbFailures.add(key);
	logWarn(message, { ...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}) });
}

export const STRATEGY_EXPERIMENT = 'router-strategy';
export const EFFECTIVENESS_EXPERIMENT = 'router-model-effectiveness';

/** 最小样本量门禁：每个臂至少需要的样本数（不足时明确标注样本不足） */
export const MIN_SAMPLES_PER_ARM = 20;
/** 胜出概率门槛：候选建议仅在证据足够强时生成 */
export const WIN_PROBABILITY_GATE = 0.8;

export interface LabArmAnalysis {
	readonly armId: string;
	readonly n: number;
	readonly mean: number;
	readonly credibleInterval: { low: number; high: number };
	readonly winProbability: number;
}

export interface LabQueryResult {
	readonly metricId: string;
	readonly arms: readonly LabArmAnalysis[];
}

export interface LabExperimentApi {
	queryByCtxKey?: (metricId: string, ctxKey: string, options?: { since?: string }) => Promise<LabQueryResult>;
	query?: (metricId: string, context?: unknown, options?: { since?: string }) => Promise<LabQueryResult>;
	getContextKeys?: () => Promise<string[]>;
}

export interface LabManagerLike {
	getExperiment?: (name: string) => LabExperimentApi | undefined;
}

function labManager(): LabManagerLike | undefined {
	return (globalThis as { __labApi?: { getExperimentManager?: () => LabManagerLike } }).__labApi
		?.getExperimentManager?.();
}

export interface AbSummarySection {
	readonly key: string;
	readonly title: string;
	readonly lines: readonly string[];
	readonly insufficient: boolean;
}

export interface AbInsightOptions {
	/** 只看该时间之后的新样本（ISO），默认全部 */
	readonly since?: string;
	readonly manager?: LabManagerLike;
}

/** 读取两类实验的中文摘要（样本不足显式标注） */
export async function collectAbSummaries(options: AbInsightOptions = {}): Promise<AbSummarySection[]> {
	const mgr = options.manager ?? labManager();
	if (!mgr?.getExperiment) return [];
	const since = options.since;
	const sections: AbSummarySection[] = [];

	const strategy = mgr.getExperiment(STRATEGY_EXPERIMENT);
	if (strategy?.queryByCtxKey && strategy.getContextKeys) {
		let keys: string[] = [];
		try {
			keys = await strategy.getContextKeys();
		} catch (error) {
			warnAbOnce(`context-keys:${STRATEGY_EXPERIMENT}`, '[ab] failed to list strategy experiment context keys', error);
			keys = [];
		}
		if (keys.length === 0) keys = ['global'];
		for (const key of keys) {
			const result = await safeQuery(strategy, 'task_success', key, since);
			if (!result || totalSamples(result) === 0) continue;
			sections.push(summarizeStrategy(key, result));
		}
	}

	const effectiveness = mgr.getExperiment(EFFECTIVENESS_EXPERIMENT);
	if (effectiveness?.queryByCtxKey && effectiveness.getContextKeys) {
		let keys: string[] = [];
		try {
			keys = await effectiveness.getContextKeys();
		} catch (error) {
			warnAbOnce(
				`context-keys:${EFFECTIVENESS_EXPERIMENT}`,
				'[ab] failed to list effectiveness experiment context keys',
				error,
			);
			keys = [];
		}
		if (keys.length === 0) keys = ['global'];
		for (const key of keys) {
			const result = await safeQuery(effectiveness, 'task_success', key, since);
			if (!result || totalSamples(result) === 0) continue;
			sections.push(summarizeModelEffectiveness(key, result));
		}
	}
	return sections;
}

/** 该分桶下 `task_success` 的样本总数；0 说明只有生命周期等无关指标（如 TurnAttributor 的 `global` 伪分桶） */
function totalSamples(result: LabQueryResult): number {
	return result.arms.reduce((sum, arm) => sum + (Number.isFinite(arm.n) ? arm.n : 0), 0);
}

async function safeQuery(
	api: LabExperimentApi,
	metricId: string,
	ctxKey: string,
	since?: string,
): Promise<LabQueryResult | undefined> {
	try {
		const result = await api.queryByCtxKey?.(metricId, ctxKey, since ? { since } : undefined);
		return result ?? undefined;
	} catch (error) {
		warnAbOnce(`query:${metricId}:${ctxKey}:${since ?? ''}`, `[ab] experiment query failed (${metricId}/${ctxKey})`, error);
		return undefined;
	}
}

function pct(value: number): string {
	return `${(value * 100).toFixed(0)}%`;
}

function summarizeStrategy(key: string, result: LabQueryResult): AbSummarySection {
	const arms = [...result.arms];
	// strategy 的臂里，pool-judgment 在池内选模未启用（或被预算/pin 阻断）时永远拿不到样本；
	// 只对已分配到样本的臂判定「样本不足」，未取样的臂单独标注，否则摘要永久显示样本不足。
	const sampled = arms.filter((arm) => arm.n > 0);
	const insufficient =
		sampled.length === 0 || sampled.some((arm) => arm.n < MIN_SAMPLES_PER_ARM);
	const lines = arms.map((arm) => {
		if (arm.n === 0) return `  ${arm.armId}：暂无样本（未分配到或被策略/预算阻断）`;
		const share = pct(arm.winProbability);
		return `  ${arm.armId}：n=${arm.n}，胜出概率 ${share}，均值 ${arm.mean.toFixed(2)}`;
	});
	if (insufficient) lines.push(`  （样本不足，暂不下结论；每臂至少需 ${MIN_SAMPLES_PER_ARM} 个样本）`);
	return {
		key: `strategy:${key}`,
		title: `选模策略对照 · ${key}`,
		lines,
		insufficient,
	};
}

function summarizeModelEffectiveness(key: string, result: LabQueryResult): AbSummarySection {
	const arms = [...result.arms];
	// effectiveness 的臂来自配置池 + profiles 全量模型，大量模型从未被派发（n=0）；
	// 只对实际有样本的臂判定「样本不足」，否则摘要永久显示样本不足。
	const sampled = arms.filter((arm) => arm.n > 0);
	const insufficient =
		sampled.length === 0 || sampled.some((arm) => arm.n < MIN_SAMPLES_PER_ARM);
	const ranked = [...sampled].sort((a, b) => b.winProbability - a.winProbability || b.mean - a.mean);
	const lines = ranked.slice(0, 4).map((arm, index) => {
		return `  ${index + 1}. ${arm.armId}：n=${arm.n}，胜出概率 ${pct(arm.winProbability)}`;
	});
	if (insufficient) lines.push(`  （样本不足，暂不下结论；每臂至少需 ${MIN_SAMPLES_PER_ARM} 个样本）`);
	return {
		key: `effectiveness:${key}`,
		title: `模型实效对照 · ${key}`,
		lines,
		insufficient,
	};
}

export const AB_SUMMARY_UNAVAILABLE_LINES = ["实验数据不可用（未安装或未加载 pi-lab），暂无 A/B 摘要。"];

/** pi-lab 是否可用（决定面板打开前是否需要等待异步摘要加载） */
export function hasLabExperimentManager(): boolean {
	return Boolean(labManager()?.getExperiment);
}

/** 面板/命令可直接渲染的扁平中文行；pi-lab 缺失或无样本时给出一行降级提示 */
export async function abSummaryLines(options: AbInsightOptions = {}): Promise<string[]> {
	const mgr = options.manager ?? labManager();
	if (!mgr?.getExperiment) return [...AB_SUMMARY_UNAVAILABLE_LINES];
	try {
		const sections = await collectAbSummaries(options);
		if (sections.length === 0) return ["暂无 A/B 实验样本。"];
		const lines: string[] = [];
		for (const section of sections) {
			if (lines.length > 0) lines.push("");
			lines.push(section.title);
			lines.push(...section.lines);
		}
		return lines;
	} catch (error) {
		logWarn('[ab] failed to build A/B summary', {
			error: error instanceof Error ? error.message : String(error),
		});
		return ["A/B 摘要读取失败，请稍后重试。"];
	}
}

// ── 调优建议与人工确认提升 ────────────────────────────────

export interface TuningTarget {
	readonly file: string;
	readonly configPath: readonly string[];
	readonly value: unknown;
	readonly previous: unknown;
}

export interface TuningSuggestion {
	readonly id: string;
	readonly kind: "lower-model-score" | "disable-pool-selection";
	readonly title: string;
	readonly reason: string;
	readonly evidenceSince?: string;
	readonly target: TuningTarget;
}

export interface AppliedTuning {
	readonly id: string;
	readonly at: string;
	readonly suggestion: TuningSuggestion;
}

export interface TuningState {
	/** 已拒绝或撤销的建议 ID（同批旧证据不立即重提） */
	readonly dismissed: readonly string[];
	/** 上次应用后的新证据时间窗起点（ISO），避免旧数据稀释新后验 */
	readonly since?: string;
	/** 已应用且可撤销的建议快照 */
	readonly applied?: readonly AppliedTuning[];
	/** 最近一次展示给用户的候选建议快照（apply 时据此校验目标未陈旧） */
	readonly pending?: readonly TuningSuggestion[];
	/** 状态文件损坏被隔离时的用户可见提示（不持久化） */
	readonly loadWarning?: string;
}

export function emptyTuningState(): TuningState {
	return { dismissed: [] };
}

/** 记录本次展示给用户的候选建议（含当时的 previous 旧值），供 apply 时做未陈旧校验 */
export function rememberPendingSuggestions(
	state: TuningState,
	suggestions: readonly TuningSuggestion[],
): TuningState {
	return { ...state, pending: [...suggestions] };
}

/** 由 A/B 后验生成候选调优建议（仅证据足够时） */
export function generateTuningSuggestions(input: {
	readonly summaries: readonly AbSummarySection[];
	readonly strategyResult?: { readonly key: string; readonly result: LabQueryResult };
	readonly effectiveness?: { readonly key: string; readonly result: LabQueryResult };
	readonly profilesFile: string;
	/** 原始档案 JSON：用于取建议目标的真实旧值（loadModelProfiles 会把缺失维度归一化为中性 3） */
	readonly rawProfiles?: Record<string, unknown>;
	readonly configFile: string;
	readonly config: { readonly poolSelection?: { readonly enabled?: boolean } };
	readonly evidenceSince?: string;
	readonly state?: TuningState;
}): TuningSuggestion[] {
	const { summaries, strategyResult, effectiveness, profilesFile, configFile, config } = input;
	if (summaries.length === 0) return [];
	const suggestions: TuningSuggestion[] = [];
	const dismissed = new Set(input.state?.dismissed ?? []);

	// ① 关停负收益的池内选模
	if (strategyResult && strategyResult.result.arms.length > 0) {
		const arms = strategyResult.result.arms;
		const poolArm = arms.find((arm) => arm.armId === 'pool-judgment');
		const bestOther = arms
			.filter((arm) => arm.armId !== 'pool-judgment')
			.sort((a, b) => b.winProbability - a.winProbability)[0];
		if (
			config.poolSelection?.enabled === true &&
			poolArm &&
			bestOther &&
			poolArm.n >= MIN_SAMPLES_PER_ARM &&
			bestOther.n >= MIN_SAMPLES_PER_ARM &&
			bestOther.winProbability >= WIN_PROBABILITY_GATE &&
			poolArm.winProbability < 0.1
		) {
			const id = `disable-pool-selection:${strategyResult.key}:${input.evidenceSince ?? 'all'}`;
			if (!dismissed.has(id)) {
				suggestions.push({
					id,
					kind: 'disable-pool-selection',
					title: '建议关停池内选模（负收益）',
					reason: `${bestOther.armId} 胜出概率 ${pct(bestOther.winProbability)}，池内选模仅 ${pct(poolArm.winProbability)}（n=${poolArm.n}）`,
					...(input.evidenceSince ? { evidenceSince: input.evidenceSince } : {}),
					target: {
						file: configFile,
						configPath: ['poolSelection', 'enabled'],
						value: false,
						previous: true,
					},
				});
			}
		}
	}

	// ② 某模型在实效对照中显著落后 → 建议下调其综合评分
	if (effectiveness && effectiveness.result.arms.length > 0) {
		// 从未被派发的臂（n=0）不得参与排名，否则排在末尾的 n=0 臂会拖垮样本门槛。
		const sampled = effectiveness.result.arms.filter((arm) => arm.n > 0);
		const ranked = [...sampled].sort((a, b) => b.winProbability - a.winProbability);
		const best = ranked[0];
		const worst = ranked[ranked.length - 1];
		if (
			best &&
			worst &&
			best.armId !== worst.armId &&
			best.winProbability >= WIN_PROBABILITY_GATE &&
			worst.winProbability < 0.1 &&
			worst.n >= MIN_SAMPLES_PER_ARM &&
			best.n >= MIN_SAMPLES_PER_ARM
		) {
			// 只用原始档案的旧值：loadModelProfiles 会给缺失维度补中性默认值，拿它当 previous
			// 会生成永远无法 apply（目标已陈旧）的建议；原始档案不可用时直接跳过。
			const rawCoding =
				input.rawProfiles === undefined
					? undefined
					: getPath(input.rawProfiles, ['models', worst.armId, 'scores', 'coding']);
			const currentScore = typeof rawCoding === 'number' ? rawCoding : undefined;
			if (currentScore !== undefined && currentScore > 1) {
				const nextScore = currentScore - 1;
				const id = `lower-model-score:${worst.armId}:${effectiveness.key}:${input.evidenceSince ?? 'all'}`;
				if (!dismissed.has(id)) {
					suggestions.push({
						id,
						kind: 'lower-model-score',
						title: `建议下调模型 ${worst.armId} 的编码评分`,
						reason: `${worst.armId} 胜出概率仅 ${pct(worst.winProbability)}（n=${worst.n}），落后 ${best.armId}（${pct(best.winProbability)}）`,
						...(input.evidenceSince ? { evidenceSince: input.evidenceSince } : {}),
						target: {
							file: profilesFile,
							configPath: ['models', worst.armId, 'scores', 'coding'],
							value: nextScore,
							previous: currentScore,
						},
					});
				}
			}
		}
	}
	return suggestions;
}

function readJsonObject(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`${path} 不是 JSON 对象（实际为 ${Array.isArray(parsed) ? '数组' : parsed === null ? 'null' : typeof parsed}）`);
	}
	return parsed as Record<string, unknown>;
}

type JsonScalar = string | number | boolean | null;
type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };

function getPath(doc: Record<string, unknown>, path: readonly string[]): JsonValue | undefined {
	let current: unknown = doc;
	for (const key of path) {
		if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current as JsonValue | undefined;
}

function setPath(doc: Record<string, unknown>, path: readonly string[], value: unknown): void {
	let current: Record<string, unknown> = doc;
	for (let i = 0; i < path.length - 1; i++) {
		const key = path[i]!;
		const next = current[key];
		if (!next || typeof next !== 'object' || Array.isArray(next)) current[key] = {};
		current = current[key] as Record<string, unknown>;
	}
	current[path[path.length - 1]!] = value;
}

function writeAtomicJson(path: string, doc: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
	renameSync(tmp, path);
}

export interface SuggestionPreview {
	readonly targetFile: string;
	readonly diff: readonly string[];
	readonly evidenceSince?: string;
}

/** 采纳前预览：目标文件、变更前后与证据时间窗 */
export function previewSuggestion(suggestion: TuningSuggestion): SuggestionPreview {
	const { target } = suggestion;
	return {
		targetFile: target.file,
		diff: [
			`- ${target.configPath.join('.')}: ${JSON.stringify(target.previous)}`,
			`+ ${target.configPath.join('.')}: ${JSON.stringify(target.value)}`,
		],
		...(suggestion.evidenceSince ? { evidenceSince: suggestion.evidenceSince } : {}),
	};
}

export interface ApplyResult {
	readonly ok: boolean;
	readonly message: string;
	/** 变更前目标文件内容（撤销用） */
	readonly previousContent?: string | null;
}

/** 确认后落盘：先校验目标值未陈旧（仍等于预览时的旧值），再原子写回 */
export function confirmSuggestion(suggestion: TuningSuggestion): ApplyResult {
	const { target } = suggestion;
	let previousContent: string | null = null;
	try {
		previousContent = existsSync(target.file) ? readFileSync(target.file, 'utf8') : null;
	} catch (error) {
		return { ok: false, message: `读取目标文件失败：${error instanceof Error ? error.message : String(error)}` };
	}
	let doc: Record<string, unknown>;
	try {
		doc = readJsonObject(target.file);
	} catch (error) {
		return { ok: false, message: `目标文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
	}
	const current = getPath(doc, target.configPath);
	if (current !== target.previous) {
		return {
			ok: false,
			message: `目标已陈旧（${target.configPath.join('.')} 当前为 ${JSON.stringify(current)}，预期为 ${JSON.stringify(target.previous)}），请重新生成建议。`,
		};
	}
	setPath(doc, target.configPath, target.value);
	try {
		writeAtomicJson(target.file, doc);
	} catch (error) {
		return { ok: false, message: `写入失败：${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, message: `已应用：${target.configPath.join('.')} → ${JSON.stringify(target.value)}`, previousContent };
}

/** 撤销建议：仅当当前值仍是我们写入的值（无无关后续编辑冲突）时回退到旧值 */
export function undoSuggestion(suggestion: TuningSuggestion): ApplyResult {
	const { target } = suggestion;
	let doc: Record<string, unknown>;
	try {
		doc = readJsonObject(target.file);
	} catch (error) {
		return { ok: false, message: `目标文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
	}
	const current = getPath(doc, target.configPath);
	if (current !== target.value) {
		return {
			ok: false,
			message: `撤销失败：${target.configPath.join('.')} 已被后续修改（当前 ${JSON.stringify(current)}），拒绝覆盖无关编辑。`,
		};
	}
	setPath(doc, target.configPath, target.previous);
	try {
		writeAtomicJson(target.file, doc);
	} catch (error) {
		return { ok: false, message: `撤销写入失败：${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, message: `已撤销：${target.configPath.join('.')} 恢复为 ${JSON.stringify(target.previous)}` };
}

export function dismissSuggestion(state: TuningState, suggestionId: string): TuningState {
	const remainingPending = state.pending?.filter((item) => item.id !== suggestionId);
	if (state.dismissed.includes(suggestionId)) return state;
	return {
		...state,
		dismissed: [...state.dismissed, suggestionId],
		...(remainingPending ? { pending: remainingPending } : {}),
	};
}

export function tuningStatePath(): string {
	return runtimeFile('ab-tuning-state.json', process.cwd());
}

export function loadTuningState(path = tuningStatePath()): TuningState {
	try {
		if (!existsSync(path)) return emptyTuningState();
		const doc = readJsonObject(path);
		const dismissed = Array.isArray(doc.dismissed)
			? doc.dismissed.filter((v): v is string => typeof v === 'string')
			: [];
		const applied = Array.isArray(doc.applied)
			? (doc.applied as unknown[]).filter(
					(item): item is AppliedTuning =>
						!!item &&
						typeof item === 'object' &&
						typeof (item as AppliedTuning).id === 'string' &&
						typeof (item as AppliedTuning).at === 'string' &&
						!!(item as AppliedTuning).suggestion,
				)
			: undefined;
		const pending = Array.isArray(doc.pending)
			? (doc.pending as unknown[]).filter(
					(item): item is TuningSuggestion =>
						!!item &&
						typeof item === 'object' &&
						typeof (item as TuningSuggestion).id === 'string' &&
						typeof (item as TuningSuggestion).kind === 'string' &&
						!!(item as TuningSuggestion).target &&
						typeof (item as TuningSuggestion).target === 'object',
				)
			: undefined;
		return {
			dismissed,
			...(typeof doc.since === 'string' ? { since: doc.since } : {}),
			...(applied && applied.length > 0 ? { applied } : {}),
			...(pending && pending.length > 0 ? { pending } : {}),
		};
	} catch (error) {
		// 边界：状态文件损坏不应阻断命令；隔离损坏文件并返回用户可见提示，
		// 避免已应用/已拒绝记录静默丢失。
		const message = error instanceof Error ? error.message : String(error);
		let quarantined: string | undefined;
		try {
			if (existsSync(path)) {
				const day = localDayKey();
				let target = `${path}.corrupt-${day}`;
				for (let index = 1; existsSync(target) && index < 1000; index += 1) {
					target = `${path}.corrupt-${day}-${index}`;
				}
				quarantined = target;
				renameSync(path, quarantined);
			}
		} catch (renameError) {
			logWarn('[ab] failed to quarantine unreadable tuning state', {
				path,
				error: renameError instanceof Error ? renameError.message : String(renameError),
			});
		}
		logWarn('[ab] tuning state could not be loaded; starting from empty state', {
			path,
			error: message,
		});
		return {
			...emptyTuningState(),
			loadWarning: `调优状态文件无法解析（${message}），已${quarantined ? `隔离为 ${quarantined}` : '忽略'}；此前已应用/已拒绝的记录不可用，请重新生成建议。`,
		};
	}
}

export function saveTuningState(state: TuningState, path = tuningStatePath()): void {
	// loadWarning 是损坏文件被隔离时的一次性用户提示，只存在于内存态，不落盘（见 TuningState 注释）。
	const persisted: TuningState = {
		dismissed: state.dismissed,
		...(state.since !== undefined ? { since: state.since } : {}),
		...(state.applied !== undefined ? { applied: state.applied } : {}),
		...(state.pending !== undefined ? { pending: state.pending } : {}),
	};
	writeAtomicJson(path, persisted);
}

export function markApplied(
	state: TuningState,
	suggestion: TuningSuggestion,
	at = new Date().toISOString(),
): TuningState {
	const remainingPending = state.pending?.filter((item) => item.id !== suggestion.id);
	return {
		...state,
		since: at,
		applied: [...(state.applied ?? []), { id: suggestion.id, at, suggestion }],
		...(remainingPending ? { pending: remainingPending } : {}),
	};
}

export function markUndone(state: TuningState, suggestionId: string): TuningState {
	return {
		...dismissSuggestion(state, suggestionId),
		applied: (state.applied ?? []).filter((entry) => entry.id !== suggestionId),
	};
}

/** 面向命令/面板的中文建议预览行（含目标文件、diff 与证据时间窗） */
export function tuningSuggestionLines(suggestions: readonly TuningSuggestion[]): string[] {
	if (suggestions.length === 0) return [];
	const lines: string[] = ['候选调优建议（需人工确认后才落盘）：'];
	for (const suggestion of suggestions) {
		const preview = previewSuggestion(suggestion);
		lines.push('  [' + suggestion.id + '] ' + suggestion.title);
		lines.push('    依据：' + suggestion.reason);
		lines.push('    目标文件：' + preview.targetFile);
		for (const line of preview.diff) lines.push('    ' + line);
		lines.push('    证据时间窗：' + (preview.evidenceSince ? formatLocalTime(preview.evidenceSince) : '全部样本'));
	}
	lines.push('  采纳：/model-router ab apply <id> · 拒绝：/model-router ab dismiss <id> · 撤销：/model-router ab undo <id>');
	return lines;
}

/** 通过 pi-lab 公共 API 与本地配置档案生成实时调优建议（pi-lab 缺失时返回空） */
export async function collectTuningSuggestions(
	options: AbInsightOptions & {
		readonly state?: TuningState;
		readonly configFile?: string;
		readonly profilesFile?: string;
		readonly cwd?: string;
	} = {},
): Promise<TuningSuggestion[]> {
	const mgr = options.manager ?? labManager();
	if (!mgr?.getExperiment) return [];
	const cwd = options.cwd ?? process.cwd();
	const state = options.state ?? loadTuningState();
	const since = options.since ?? state.since;
	const summaries = await collectAbSummaries({ ...options, since });
	if (summaries.length === 0) return [];
	const configFile = options.configFile ?? routerConfigFiles(cwd).userFile;
	const profilesFile = options.profilesFile ?? modelProfilesPath(cwd);
	let config: { poolSelection?: { enabled?: boolean } };
	try {
		config = readJsonObject(configFile) as { poolSelection?: { enabled?: boolean } };
	} catch (error) {
		// 配置解析失败必须显式暴露给调用方，不能当空配置继续生成建议。
		throw new Error(
			`读取配置失败（${configFile}）：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let rawProfiles: Record<string, unknown> | undefined;
	try {
		rawProfiles = existsSync(profilesFile) ? readJsonObject(profilesFile) : {};
	} catch (error) {
		// 边界：损坏的档案文件已由 loadModelProfiles 告警并降级为空档案；此时无法判断真实旧值，
		// 跳过依赖档案旧值的建议（不静默使用归一化默认值伪造 previous）。
		logWarn('[ab] failed to read raw model profiles for suggestion preconditions', {
			path: profilesFile,
			error: error instanceof Error ? error.message : String(error),
		});
		rawProfiles = undefined;
	}
	const out: TuningSuggestion[] = [];
	const seen = new Set<string>();
	// 同一配置目标按分桶 key 会生成多条 id 不同的候选（采纳一条后其余必然「目标已陈旧」），
	// 按 target 去重，只保留先出现（同一目标）的一条。
	const seenTargets = new Set<string>();
	const add = (items: TuningSuggestion[]) => {
		for (const item of items) {
			const targetKey = `${item.target.file}\u0000${item.target.configPath.join('.')}`;
			if (seen.has(item.id) || seenTargets.has(targetKey)) continue;
			seen.add(item.id);
			seenTargets.add(targetKey);
			out.push(item);
		}
	};
	const strategy = mgr.getExperiment(STRATEGY_EXPERIMENT);
	const effectiveness = mgr.getExperiment(EFFECTIVENESS_EXPERIMENT);
	const queryResults = async (
		api: LabExperimentApi | undefined,
	): Promise<Array<{ key: string; result: LabQueryResult }>> => {
		if (!api?.queryByCtxKey || !api.getContextKeys) return [];
		let keys: string[] = [];
		try {
			keys = await api.getContextKeys();
		} catch (error) {
			warnAbOnce(`context-keys:${api === strategy ? STRATEGY_EXPERIMENT : EFFECTIVENESS_EXPERIMENT}`, '[ab] failed to list experiment context keys for suggestions', error);
			keys = [];
		}
		if (keys.length === 0) keys = ['global'];
		const out: Array<{ key: string; result: LabQueryResult }> = [];
		for (const key of keys) {
			const result = await safeQuery(api, 'task_success', key, since);
			if (result && totalSamples(result) > 0) out.push({ key, result });
		}
		return out;
	};
	for (const { key, result } of await queryResults(strategy)) {
		add(
			generateTuningSuggestions({
				summaries,
				strategyResult: { key, result },
				profilesFile,
				...(rawProfiles !== undefined ? { rawProfiles } : {}),
				configFile,
				config,
				...(since ? { evidenceSince: since } : {}),
				state,
			}),
		);
	}
	for (const { key, result } of await queryResults(effectiveness)) {
		add(
			generateTuningSuggestions({
				summaries,
				effectiveness: { key, result },
				profilesFile,
				...(rawProfiles !== undefined ? { rawProfiles } : {}),
				configFile,
				config,
				...(since ? { evidenceSince: since } : {}),
				state,
			}),
		);
	}
	return out;
}

/** 内部导出供测试使用 */
export const __test = { getPath, setPath, readJsonObject };
