/**
 * /session-analytics
 *
 * Interactive TUI that analyzes ~/.pi/agent/sessions (recursively, *.jsonl) and shows
 * last 7/30/90 days of:
 * - sessions/day · messages/day · tokens/day · cost/day
 * - breakdown views: model · cwd · weekday · time-of-day · tool · skill
 * - ability views (tool/skill) have two metric axes: calls · sessions
 *
 * Graph:
 * - GitHub-contributions-style calendar (weeks x weekdays)
 * - Hue: weighted mix of popular model colors (weighted by the selected metric)
 * - Brightness: selected metric per day (log-scaled)
 */

import {
	BorderedLoader,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
	Key,
	matchesKey,
	type Component,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from '@earendil-works/pi-tui';
import { topBorder, withPluginHelp } from '@zenone/pi-tui-helpers';
import os from 'node:os';
import path from 'node:path';
import { createReadStream, readFileSync } from 'node:fs';
import readline from 'node:readline';
import { factDetails, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import {
	parseSessionStartFromFilename,
	walkSessionFiles as sharedWalkSessionFiles,
} from '@zenone/pi-analytics-export';

const log = createLogger('session-analytics');

type ModelKey = string; // `${provider}/${model}`
type CwdKey = string; // normalized cwd path
type DowKey = string; // "Mon", "Tue", etc.
type TodKey = string; // "after-midnight", "morning", "afternoon", "evening", "night"
type ToolKey = string; // tool name as recorded in the session (`bash`, `read`, `lens_diagnostics`…)
type SkillKey = string; // skill name as recorded in session entries
/** 技能名 → 来源（`auto` / `npm:<pkg>` / `extension:<x>` / `local`） */
type SkillSource = string;
/**
 * 版本桶的版本值：完整 semver，或 `unknown`（无快照 / 解析不到）、`builtin`（内置工具）。
 * 见 ADR-0165 D1/D2。
 */
type VersionKey = string;

/** 会话内版本快照条目的 customType（ADR-0165 D2）。 */
export const VERSION_SNAPSHOT_TYPE = 'session-analytics:versions';
/** 版本快照契约版本。 */
const VERSION_SNAPSHOT_SCHEMA = 1;
const UNKNOWN_VERSION: VersionKey = 'unknown';
const BUILTIN_VERSION: VersionKey = 'builtin';

export interface VersionSnapshotData {
	v: 1;
	tools: Record<string, { plugin: string; version: string }>;
	skills: Record<string, { version: string }>;
	/** `builtin:` 来源的工具名（不参与版本拆分，但导出需显式标 `builtin`） */
	builtins: string[];
}

/** 版本桶在全局「首见」表里的键：能力名 + 版本（NUL 分隔避免与名字里的字符混淆）。 */
function versionBucketKey(name: string, version: VersionKey): string {
	return `${name}\u0000${version}`;
}

export type BreakdownView = 'model' | 'cwd' | 'dow' | 'tod' | 'tool' | 'skill';

/**
 * 视图顺序（`↑`/`↓` 循环）。也是 metric 合法集合的声明表：
 * 不同视图能表达的 metric 并不相同，切视图时 metric 必须落在新视图的合法集合内，
 * 否则渲染层会拿到一个它无法表达的档位。
 */
const VIEWS: BreakdownView[] = ['model', 'cwd', 'dow', 'tod', 'tool', 'skill'];

const METRICS_FOR_VIEW: Record<BreakdownView, MeasurementMode[]> = {
	model: ['sessions', 'messages', 'tokens'],
	cwd: ['sessions', 'messages', 'tokens'],
	dow: ['sessions', 'messages', 'tokens'],
	tod: ['sessions', 'messages', 'tokens'],
	// 能力视图表达不了 token/cost：一条 assistant message 可含 N 个 toolCall，
	// call 级归因在数据上不存在（ADR-0076 决策 4）。
	tool: ['calls', 'sessions'],
	skill: ['calls', 'sessions'],
};

/** metric 档位的显示标签（不同视图可显示的档位不同）。 */
const METRIC_LABELS: Record<MeasurementMode, string> = {
	sessions: 'sess',
	messages: 'msg',
	tokens: 'tok',
	calls: 'calls',
};

/** 某视图可表达的 metric 档位；第一项即该视图的夹取回退档（非法/越界档落到这里）。 */
export function metricsForView(view: BreakdownView): MeasurementMode[] {
	return METRICS_FOR_VIEW[view];
}

/** 把 metric 夹到该视图的合法集合：非法档位回退到该视图的夹取回退档（第一项）。 */
export function clampMeasurement(
	view: BreakdownView,
	measurement: MeasurementMode,
): MeasurementMode {
	const allowed = METRICS_FOR_VIEW[view];
	return allowed.includes(measurement) ? measurement : (allowed[0] ?? 'sessions');
}

/** 在一个视图内循环切换 metric（`tab` / `shift+tab`）。 */
export function nextMeasurement(
	view: BreakdownView,
	current: MeasurementMode,
	direction: 1 | -1,
): MeasurementMode {
	const allowed = METRICS_FOR_VIEW[view];
	const idx = Math.max(0, allowed.indexOf(clampMeasurement(view, current)));
	return allowed[(idx + allowed.length + direction) % allowed.length] ?? 'sessions';
}

/** 循环切换视图，并把 metric 夹到新视图的合法集合。 */
export function nextView(
	current: BreakdownView,
	direction: 1 | -1,
	measurement: MeasurementMode,
): { view: BreakdownView; measurement: MeasurementMode } {
	const idx = Math.max(0, VIEWS.indexOf(current));
	const view = VIEWS[(idx + VIEWS.length + direction) % VIEWS.length] ?? 'model';
	return { view, measurement: clampMeasurement(view, measurement) };
}

export const DOW_NAMES: DowKey[] = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const TOD_BUCKETS: { key: TodKey; label: string; from: number; to: number }[] = [
	{ key: 'after-midnight', label: '凌晨 (0–5)', from: 0, to: 5 },
	{ key: 'morning', label: '上午 (6–11)', from: 6, to: 11 },
	{ key: 'afternoon', label: '下午 (12–16)', from: 12, to: 16 },
	{ key: 'evening', label: '傍晚 (17–21)', from: 17, to: 21 },
	{ key: 'night', label: '夜间 (22–23)', from: 22, to: 23 },
];

function todBucketForHour(hour: number): TodKey {
	for (const b of TOD_BUCKETS) {
		if (hour >= b.from && hour <= b.to) return b.key;
	}
	return 'after-midnight';
}

function todBucketLabel(key: TodKey): string {
	return TOD_BUCKETS.find((b) => b.key === key)?.label ?? key;
}

interface ParsedSession {
	filePath: string;
	startedAt: Date;
	dayKeyLocal: string; // YYYY-MM-DD (local)
	cwd: CwdKey | null;
	dow: DowKey;
	tod: TodKey;
	modelsUsed: Set<ModelKey>;
	messages: number;
	tokens: number;
	totalCost: number;
	costByModel: Map<ModelKey, number>;
	messagesByModel: Map<ModelKey, number>;
	tokensByModel: Map<ModelKey, number>;
	/** 工具调用次数（按工具名） */
	toolCalls: Map<ToolKey, number>;
	/** 其中失败的次数（`toolResult.isError`） */
	toolErrors: Map<ToolKey, number>;
	/** 工具调用按（工具名 → 版本桶）计次数（ADR-0165 D1/D4） */
	toolVersionCalls: Map<ToolKey, Map<VersionKey, number>>;
	/** 按（工具名 → 版本桶）计失败次数 */
	toolVersionErrors: Map<ToolKey, Map<VersionKey, number>>;
	/** 技能激活次数（显式调用 + 目录校验过的文件读取） */
	skillCalls: Map<SkillKey, number>;
	/** 技能激活按（技能名 → 版本桶）计次数 */
	skillVersionCalls: Map<SkillKey, Map<VersionKey, number>>;
	/** 技能来源（来自本会话目录清单；同名技能可能对应多个来源） */
	skillSources: Map<SkillKey, Set<SkillSource>>;
	/** 本会话中无法校验的技能文件读取次数（缺目录清单时 > 0） */
	skillReadsUnverified: number;
	/** 目录清单存在、但读取路径未登记的次数（未计入激活） */
	skillReadsUnmatched: number;
	/** `skillReadsUnmatched` 中父目录名命中已登记技能名的次数（很可能是同名技能的其他安装副本） */
	skillReadsOtherCopy: number;
	/** 会话 id（`session` 条目的 id，缺省时取文件名后缀）；被拒成本定位到具体会话用 */
	sessionId: string;
	/** 因不合理（脏数据）被拒的成本条目数 */
	costRejected: number;
	/** 被拒条目里最大的那个成本值（展示用） */
	costRejectedMax: number;
}

interface DayAgg {
	date: Date; // local midnight
	dayKeyLocal: string;
	sessions: number;
	messages: number;
	tokens: number;
	totalCost: number;
	/** 当日全部工具调用总数（日历亮度用） */
	totalCalls: number;
	costByModel: Map<ModelKey, number>;
	sessionsByModel: Map<ModelKey, number>;
	messagesByModel: Map<ModelKey, number>;
	tokensByModel: Map<ModelKey, number>;
	sessionsByCwd: Map<CwdKey, number>;
	messagesByCwd: Map<CwdKey, number>;
	tokensByCwd: Map<CwdKey, number>;
	costByCwd: Map<CwdKey, number>;
	sessionsByTod: Map<TodKey, number>;
	messagesByTod: Map<TodKey, number>;
	tokensByTod: Map<TodKey, number>;
	costByTod: Map<TodKey, number>;
	callsByTool: Map<ToolKey, number>;
	sessionsByTool: Map<ToolKey, number>;
	/** 当日至少有 1 次工具调用的会话数（能力视图 sess 口径的日历亮度） */
	sessionsWithToolCalls: number;
	/** 当日技能激活总数（日历亮度用） */
	totalSkillCalls: number;
	skillCallsByDay: Map<SkillKey, number>;
	sessionsBySkill: Map<SkillKey, number>;
	/** 当日至少有 1 次技能激活的会话数（能力视图 sess 口径的日历亮度） */
	sessionsWithSkill: number;
}

export interface RangeAgg {
	days: DayAgg[];
	dayByKey: Map<string, DayAgg>;
	sessions: number;
	totalMessages: number;
	totalTokens: number;
	totalCost: number;
	modelCost: Map<ModelKey, number>;
	modelSessions: Map<ModelKey, number>; // number of sessions where model was used
	modelMessages: Map<ModelKey, number>;
	modelTokens: Map<ModelKey, number>;
	cwdCost: Map<CwdKey, number>;
	cwdSessions: Map<CwdKey, number>;
	cwdMessages: Map<CwdKey, number>;
	cwdTokens: Map<CwdKey, number>;
	dowCost: Map<DowKey, number>;
	dowSessions: Map<DowKey, number>;
	dowMessages: Map<DowKey, number>;
	dowTokens: Map<DowKey, number>;
	todCost: Map<TodKey, number>;
	todSessions: Map<TodKey, number>;
	todMessages: Map<TodKey, number>;
	todTokens: Map<TodKey, number>;
	totalCalls: number;
	toolCalls: Map<ToolKey, number>;
	toolSessions: Map<ToolKey, number>;
	toolErrors: Map<ToolKey, number>;
	/** 工具调用按（工具 → 版本桶）的次数 / 会话数 / 失败次数（ADR-0165 D4） */
	toolVersionCalls: Map<ToolKey, Map<VersionKey, number>>;
	toolVersionSessions: Map<ToolKey, Map<VersionKey, number>>;
	toolVersionErrors: Map<ToolKey, Map<VersionKey, number>>;
	/** 本窗口内至少有 1 次工具调用的会话数（能力视图 sess 口径 share 的分母） */
	sessionsWithToolCalls: number;
	totalSkillCalls: number;
	skillCalls: Map<SkillKey, number>;
	skillSessions: Map<SkillKey, number>;
	/** 技能激活按（技能 → 版本桶）的次数 / 会话数（ADR-0165 D4） */
	skillVersionCalls: Map<SkillKey, Map<VersionKey, number>>;
	skillVersionSessions: Map<SkillKey, Map<VersionKey, number>>;
	/** 本窗口内至少有 1 次技能激活的会话数（能力视图 sess 口径 share 的分母） */
	sessionsWithSkill: number;
	/** 技能的来源集合（跨会话取并集，避免取值取决于遍历顺序） */
	skillSources: Map<SkillKey, Set<SkillSource>>;
	/** 本窗口内无法校验的技能文件读取次数（仅标记口径可用） */
	skillReadsUnverified: number;
	/** 本窗口内目录清单存在但路径未登记的读取次数（未计入激活） */
	skillReadsUnmatched: number;
	/** `skillReadsUnmatched` 中父目录名命中已登记技能名的次数 */
	skillReadsOtherCopy: number;
	/** 本窗口内被拒（不合理）的成本条目数 */
	costRejected: number;
	/** 被拒成本涉及的会话（会话 id → 其中最大的被拒成本），供面板提示定位 */
	costRejectedSessions: Map<string, number>;
}

interface RGB {
	r: number;
	g: number;
	b: number;
}

export interface BreakdownData {
	generatedAt: Date;
	/** 扫描/解析计数：导出元数据用（留档必须能说明数据完整性） */
	scanStats: { filesScanned: number; sessionsParsed: number };
	ranges: Map<number, RangeAgg>;
	/** 全局（扫描窗口内）每个工具最早出现的本地日 key，用于「首见」列的 ≥Nd 判定 */
	toolFirstDay: Map<ToolKey, string>;
	/** 同上，技能维度 */
	skillFirstDay: Map<SkillKey, string>;
	/** 按版本桶的首见（键 = `versionBucketKey(能力名, 版本)`，ADR-0165 D4） */
	toolVersionFirstDay: Map<string, string>;
	skillVersionFirstDay: Map<string, string>;
	palette: {
		modelColors: Map<ModelKey, RGB>;
		otherColor: RGB;
		orderedModels: ModelKey[];
	};
	cwdPalette: {
		cwdColors: Map<CwdKey, RGB>;
		otherColor: RGB;
		orderedCwds: CwdKey[];
	};
	dowPalette: {
		dowColors: Map<DowKey, RGB>;
		orderedDows: DowKey[];
	};
	todPalette: {
		todColors: Map<TodKey, RGB>;
		orderedTods: TodKey[];
	};
	toolPalette: {
		toolColors: Map<ToolKey, RGB>;
		otherColor: RGB;
		orderedTools: ToolKey[];
	};
	skillPalette: {
		skillColors: Map<SkillKey, RGB>;
		otherColor: RGB;
		orderedSkills: SkillKey[];
	};
}

const SESSION_ROOT = path.join(os.homedir(), '.pi', 'agent', 'sessions');
const RANGE_DAYS = [7, 30, 90] as const;

type MeasurementMode = 'sessions' | 'messages' | 'tokens' | 'calls';

type BreakdownProgressPhase = 'scan' | 'parse' | 'finalize';

interface BreakdownProgressState {
	phase: BreakdownProgressPhase;
	foundFiles: number;
	parsedFiles: number;
	totalFiles: number;
	currentFile?: string;
}

function setBorderedLoaderMessage(loader: BorderedLoader, message: string) {
	// BorderedLoader wraps a (Cancellable)Loader which supports setMessage(),
	// but it doesn't expose it publicly. Access the inner loader for progress updates.
	const inner = (loader as any)['loader']; // eslint-disable-line @typescript-eslint/no-explicit-any
	if (inner && typeof inner.setMessage === 'function') {
		inner.setMessage(message);
	}
}

// Dark-ish background and empty cell color (close to GitHub dark)
const DEFAULT_BG: RGB = { r: 13, g: 17, b: 23 };
const EMPTY_CELL_BG: RGB = { r: 22, g: 27, b: 34 };

// Default palette (assigned to top models)
const PALETTE: RGB[] = [
	{ r: 64, g: 196, b: 99 }, // green
	{ r: 47, g: 129, b: 247 }, // blue
	{ r: 163, g: 113, b: 247 }, // purple
	{ r: 255, g: 159, b: 10 }, // orange
	{ r: 244, g: 67, b: 54 }, // red
];

function clamp01(x: number): number {
	return Math.max(0, Math.min(1, x));
}

function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
	return {
		r: Math.round(lerp(a.r, b.r, t)),
		g: Math.round(lerp(a.g, b.g, t)),
		b: Math.round(lerp(a.b, b.b, t)),
	};
}

function weightedMix(colors: Array<{ color: RGB; weight: number }>): RGB {
	let total = 0;
	let r = 0;
	let g = 0;
	let b = 0;
	for (const c of colors) {
		if (!Number.isFinite(c.weight) || c.weight <= 0) continue;
		total += c.weight;
		r += c.color.r * c.weight;
		g += c.color.g * c.weight;
		b += c.color.b * c.weight;
	}
	if (total <= 0) return EMPTY_CELL_BG;
	return {
		r: Math.round(r / total),
		g: Math.round(g / total),
		b: Math.round(b / total),
	};
}

function ansiFg(rgb: RGB, text: string): string {
	return `\x1b[38;2;${rgb.r};${rgb.g};${rgb.b}m${text}\x1b[0m`;
}

function dim(text: string): string {
	return `\x1b[2m${text}\x1b[0m`;
}

function bold(text: string): string {
	return `\x1b[1m${text}\x1b[0m`;
}

function formatCount(n: number): string {
	if (!Number.isFinite(n) || n === 0) return '0';
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
	return n.toLocaleString('en-US');
}

function formatUsd(cost: number): string {
	if (!Number.isFinite(cost)) return '$0.00';
	if (cost >= 1) return `$${cost.toFixed(2)}`;
	if (cost >= 0.1) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(4)}`;
}

/**
 * Abbreviate a path for display. Strategy:
 * - Replace home dir with ~
 * - If still too long, keep first segment + last N segments with … in between
 * Examples:
 *   /Users/mitsuhiko/Development/agent-stuff  →  ~/Development/agent-stuff
 *   /Users/mitsuhiko/Development/minijinja/minijinja-go  →  ~/…/minijinja/minijinja-go
 */
function abbreviatePath(p: string, maxWidth = 40): string {
	const home = os.homedir();
	let display = p;
	if (display.startsWith(home)) {
		display = '~' + display.slice(home.length);
	}
	if (display.length <= maxWidth) return display;

	const parts = display.split('/').filter(Boolean);
	// Always keep the first part (~ or root indicator) and try to keep as many trailing parts as possible
	if (parts.length <= 2) return display;

	const prefix = parts[0]; // typically "~"
	// Try keeping last N parts, increasing until it fits
	for (let keep = parts.length - 1; keep >= 1; keep--) {
		const tail = parts.slice(parts.length - keep);
		const candidate = prefix + '/…/' + tail.join('/');
		if (candidate.length <= maxWidth || keep === 1) return candidate;
	}
	return display;
}

function padRight(s: string, n: number): string {
	const delta = n - s.length;
	return delta > 0 ? s + ' '.repeat(delta) : s;
}

function padLeft(s: string, n: number): string {
	const delta = n - s.length;
	return delta > 0 ? ' '.repeat(delta) + s : s;
}

/**
 * 按**显示宽度**右填充。
 *
 * `padRight`/`padLeft` 用 `.length`，只对纯 ASCII 成立；能力视图的表头/数据含 `≤`
 * 这类非 ASCII 字符（`≥7d`），且 a) 不能保证将来不出宽字符，b) 仓库规范要求
 * 对齐一律走 `visibleWidth`（docs/ui/template-ui/AGENTS.md「口径统一」）。
 */
function padRightW(s: string, n: number): string {
	const delta = n - visibleWidth(s);
	return delta > 0 ? s + ' '.repeat(delta) : s;
}

function padLeftW(s: string, n: number): string {
	const delta = n - visibleWidth(s);
	return delta > 0 ? ' '.repeat(delta) + s : s;
}

function toLocalDayKey(d: Date): string {
	const yyyy = d.getFullYear();
	const mm = String(d.getMonth() + 1).padStart(2, '0');
	const dd = String(d.getDate()).padStart(2, '0');
	return `${yyyy}-${mm}-${dd}`;
}

function localMidnight(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function addDaysLocal(d: Date, days: number): Date {
	const x = new Date(d);
	x.setDate(x.getDate() + days);
	return x;
}

function countDaysInclusiveLocal(start: Date, end: Date): number {
	// Avoid ms-based day math because DST transitions can make a “day” 23/25h in local time.
	let n = 0;
	for (let d = new Date(start); d <= end; d = addDaysLocal(d, 1)) n++;
	return n;
}

function mondayIndex(date: Date): number {
	// Mon=0 .. Sun=6
	return (date.getDay() + 6) % 7;
}

function modelKeyFromParts(provider?: unknown, model?: unknown): ModelKey | null {
	const p = typeof provider === 'string' ? provider.trim() : '';
	const m = typeof model === 'string' ? model.trim() : '';
	if (!p && !m) return null;
	if (!p) return m;
	if (!m) return p;
	return `${p}/${m}`;
}

function normalizedLowerString(value: unknown): string {
	return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isFauxModelReference(parts: {
	api?: unknown;
	provider?: unknown;
	model?: unknown;
	modelId?: unknown;
}): boolean {
	// pi-ai's test/mock provider is registered as api "faux:<random>" with provider "faux"
	// and default model ids like "faux-1".  It can emit token estimates, but those are
	// synthetic and should not affect real session usage breakdowns.
	const api = normalizedLowerString(parts.api);
	if (api === 'faux' || api.startsWith('faux:')) return true;
	if (normalizedLowerString(parts.provider) === 'faux') return true;

	const model = normalizedLowerString(parts.model ?? parts.modelId);
	return model === 'faux' || model.startsWith('faux-');
}

function extractProviderModelAndUsage(obj: any): {
	api?: any;
	provider?: any;
	model?: any;
	modelId?: any;
	usage?: any;
} {
	// Session format varies across versions.
	// - Newer: { provider, model, usage } on the message wrapper
	// - Older: { message: { provider, model, usage } }
	const msg = obj?.message;
	return {
		api: obj?.api ?? msg?.api,
		provider: obj?.provider ?? msg?.provider,
		model: obj?.model ?? msg?.model,
		modelId: obj?.modelId ?? msg?.modelId,
		usage: obj?.usage ?? msg?.usage,
	};
}

function extractCostTotal(usage: any): number {
	if (!usage) return 0;
	const c = usage?.cost;
	if (typeof c === 'number') return Number.isFinite(c) ? c : 0;
	if (typeof c === 'string') {
		const n = Number(c);
		return Number.isFinite(n) ? n : 0;
	}
	const t = c?.total;
	if (typeof t === 'number') return Number.isFinite(t) ? t : 0;
	if (typeof t === 'string') {
		const n = Number(t);
		return Number.isFinite(n) ? n : 0;
	}
	return 0;
}

/**
 * 单条 usage 的隐含单价上限（USD / 百万 token）。
 *
 * 全库 216,403 条带成本的记录里最高合法隐含单价约 $47/Mtok；取 $1000/Mtok 既给未来涨价
 * 留足空间，又能挡住数量级级别的脏数据 —— 2026-12-10 有一条会话的 usage.cost 被写成
 * `{input:111, output:222, cacheRead:333, total:999999}`（隐含 $40,638,801/Mtok），
 * 单条就把 30 天成本从 $337 拉到 $1,000,336。
 */
const MAX_IMPLIED_USD_PER_MTOK = 1000;

/** token 为 0 时算不出单价，用单条绝对上限兜底（真实的单条消息成本不可能到 $100）。 */
const MAX_USAGE_COST_USD = 100;

/**
 * 成本合理性判定：不可信时返回原因字符串，可信返回 `null`。
 *
 * 纯函数，单测直接钉住；判定只看「成本与 token 是否自洽」，不查模型目录，
 * 因此对目录外模型 / 老会话同样有效。
 */
export function implausibleCostReason(cost: number, tokens: number): string | null {
	if (!(cost > 0)) return null;
	if (tokens > 0) {
		const ratePerMtok = (cost / tokens) * 1e6;
		if (ratePerMtok > MAX_IMPLIED_USD_PER_MTOK) {
			return `implied $${ratePerMtok.toFixed(0)}/Mtok > $${MAX_IMPLIED_USD_PER_MTOK}/Mtok`;
		}
		return null;
	}
	if (cost > MAX_USAGE_COST_USD) {
		return `$${cost} > $${MAX_USAGE_COST_USD} with 0 tokens`;
	}
	return null;
}

function extractTokensTotal(usage: any): number {
	// Usage format varies across providers and pi versions.
	// We try a few common shapes:
	// - { totalTokens }
	// - { total_tokens }
	// - { promptTokens, completionTokens }
	// - { prompt_tokens, completion_tokens }
	// - { input_tokens, output_tokens }
	// - { inputTokens, outputTokens }
	// - { tokens: number | { total } }
	if (!usage) return 0;

	const readNum = (v: any): number => {
		if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
		if (typeof v === 'string') {
			const n = Number(v);
			return Number.isFinite(n) ? n : 0;
		}
		return 0;
	};

	let total = 0;
	// direct totals
	total =
		readNum(usage?.totalTokens) ||
		readNum(usage?.total_tokens) ||
		readNum(usage?.tokens) ||
		readNum(usage?.tokenCount) ||
		readNum(usage?.token_count);
	if (total > 0) return total;

	// nested tokens object
	total =
		readNum(usage?.tokens?.total) ||
		readNum(usage?.tokens?.totalTokens) ||
		readNum(usage?.tokens?.total_tokens);
	if (total > 0) return total;

	// sum of parts
	const a =
		readNum(usage?.promptTokens) ||
		readNum(usage?.prompt_tokens) ||
		readNum(usage?.inputTokens) ||
		readNum(usage?.input_tokens);
	const b =
		readNum(usage?.completionTokens) ||
		readNum(usage?.completion_tokens) ||
		readNum(usage?.outputTokens) ||
		readNum(usage?.output_tokens);
	const sum = a + b;
	return sum > 0 ? sum : 0;
}

/**
 * 递归收集会话文件：**共享实现**在 `@zenone/pi-analytics-export`（决策票 06 的 S2）。
 * 只共享"怎么读"；"怎么理解 entry"仍是本文件的语义投影。
 */
async function walkSessionFiles(
	root: string,
	startCutoffLocal: Date,
	signal?: AbortSignal,
	onFound?: (found: number) => void,
): Promise<string[]> {
	return sharedWalkSessionFiles(root, { sinceLocalMidnight: startCutoffLocal, signal, onFound });
}

/** 递增嵌套计数表：outer（能力名）→ inner（版本桶）→ 次数。 */
function bumpNested(
	m: Map<string, Map<string, number>>,
	outer: string,
	inner: string,
	n = 1,
): void {
	let byVer = m.get(outer);
	if (!byVer) {
		byVer = new Map<string, number>();
		m.set(outer, byVer);
	}
	byVer.set(inner, (byVer.get(inner) ?? 0) + n);
}

/** 工具/技能的版本解析入参（运行期对象的结构子集，单测可注入假实现）。 */
export interface VersionSnapshotToolInfo {
	name: string;
	sourceInfo?: { path?: string };
}

export interface VersionSnapshotCommandInfo {
	name: string;
	source?: string;
	sourceInfo?: { path?: string };
}

/**
 * 从某个路径向上找 `package.json` 并读 `name` / `version`。
 *
 * 入口文件可能在 `src/` 下，装机布局的扩展目录可能有 `node_modules` 副本，所以按目录
 * 逐级向上找第一个可解析的 `package.json`；找不到/解析失败返回 null（调用方记 unknown）。
 */
function packageIdentityNear(
	startPath: string,
	readFile: (p: string) => string | null,
): { plugin: string; version: string } | null {
	// 只认绝对路径：合成路径（`<inline:…>` 等）或相对路径会相对 cwd 解析，
	// 可能误读到当前仓库的 package.json —— 宁可 unknown 也不误归属。
	if (!path.isAbsolute(startPath)) return null;
	let dir = path.dirname(startPath);
	for (let i = 0; i < 8; i++) {
		const pkgPath = path.join(dir, 'package.json');
		const raw = readFile(pkgPath);
		if (raw !== null) {
			try {
				const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown };
				const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
				const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
				return {
					plugin: name || 'unknown',
					version: version || UNKNOWN_VERSION,
				};
			} catch {
				return null;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/** 读技能 `SKILL.md` frontmatter 的 `version`（无则 null → 回退宿主扩展版本）。 */
function skillFrontmatterVersion(text: string | null): string | null {
	if (!text) return null;
	const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!fm) return null;
	const m = /^version:\s*(.+)$/m.exec(fm[1]!);
	if (!m) return null;
	const v = m[1]!.trim().replace(/^['"]|['"]$/g, '');
	return v || null;
}

/**
 * 解析「工具/技能 → 版本」快照（ADR-0165 D2）。
 *
 * 工具版本取 `sourceInfo.path` 向上找到的 `package.json`（`plugin` 用包名，跨 profile 稳定）；
 * 技能版本取 `SKILL.md` frontmatter，内嵌技能（无 `version`）回退宿主扩展的 `package.json`；
 * 解析不到写 `unknown`。`builtin:` 路径的工具只进 `builtins` 名单，不参与版本拆分。
 * 记录键按名字排序、`builtins` 去重排序，保证同一安装态产出同一份 JSON（去重比较依赖它）。
 */
export function resolveVersionSnapshot(
	tools: readonly VersionSnapshotToolInfo[],
	commands: readonly VersionSnapshotCommandInfo[],
	readFile: (p: string) => string | null,
): VersionSnapshotData {
	const toolMap: Record<string, { plugin: string; version: string }> = {};
	const builtinSet = new Set<string>();
	for (const tool of tools) {
		const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
		if (!name) continue;
		const entryPath = typeof tool.sourceInfo?.path === 'string' ? tool.sourceInfo.path : '';
		if (entryPath.startsWith('builtin:')) {
			builtinSet.add(name);
			continue;
		}
		const resolved = entryPath ? packageIdentityNear(entryPath, readFile) : null;
		toolMap[name] = resolved ?? { plugin: 'unknown', version: UNKNOWN_VERSION };
	}

	const skillMap: Record<string, { version: string }> = {};
	for (const cmd of commands) {
		if (cmd?.source !== 'skill') continue;
		const name = typeof cmd.name === 'string' ? cmd.name.trim() : '';
		if (!name) continue;
		const skillPath = typeof cmd.sourceInfo?.path === 'string' ? cmd.sourceInfo.path : '';
		const fmVersion = skillPath ? skillFrontmatterVersion(readFile(skillPath)) : null;
		const hostVersion = fmVersion
			? null
			: skillPath
				? packageIdentityNear(skillPath, readFile)?.version
				: null;
		skillMap[name] = { version: fmVersion ?? hostVersion ?? UNKNOWN_VERSION };
	}

	const sortRecord = <T>(rec: Record<string, T>): Record<string, T> =>
		Object.fromEntries(
			Object.keys(rec)
				.sort()
				.map((k) => [k, rec[k]!]),
		);
	return {
		v: VERSION_SNAPSHOT_SCHEMA,
		tools: sortRecord(toolMap),
		skills: sortRecord(skillMap),
		builtins: [...builtinSet].sort(),
	};
}

/** 解析单个会话文件。导出供单测使用（扩展入口的其余逻辑保持内部）。 */
export async function parseSessionFile(
	filePath: string,
	signal?: AbortSignal,
): Promise<ParsedSession | null> {
	const fileName = path.basename(filePath);
	let startedAt = parseSessionStartFromFilename(fileName);
	let currentModel: ModelKey | null = null;
	let currentModelIsFaux = false;
	let cwd: CwdKey | null = null;

	const modelsUsed = new Set<ModelKey>();
	let messages = 0;
	let tokens = 0;
	let totalCost = 0;
	/** 因不合理（脏数据）被拒的成本条目数 */
	let costRejected = 0;
	/** 被拒条目里最大的成本值（展示用） */
	let costRejectedMax = 0;
	/** 会话 id：优先取 `session` 条目的 id，缺省时用文件名里下划线后的那段 */
	let sessionId = fileName
		.replace(/\.jsonl$/, '')
		.split('_')
		.slice(1)
		.join('_');
	const costByModel = new Map<ModelKey, number>();
	const messagesByModel = new Map<ModelKey, number>();
	const tokensByModel = new Map<ModelKey, number>();
	const toolCalls = new Map<ToolKey, number>();
	const toolErrors = new Map<ToolKey, number>();
	/** 按（工具 → 版本桶）的次数 / 失败次数（ADR-0165 D1/D4） */
	const toolVersionCalls = new Map<ToolKey, Map<VersionKey, number>>();
	const toolVersionErrors = new Map<ToolKey, Map<VersionKey, number>>();
	/** toolCallId → 工具名 + 当时的版本桶，供 toolResult 回查 */
	const callIdToTool = new Map<string, { name: ToolKey; version: VersionKey }>();
	/** 显式 `/skill:<n>` 调用次数（pi 在 user 消息里注入 `<skill name="…">` 块），按版本桶 */
	const skillMarkerCounts = new Map<SkillKey, Map<VersionKey, number>>();
	/** 候选的技能文件读取（仅 `read` 的结构化 `path`），连同读取时刻的版本快照，待目录校验 */
	const skillReadPaths: Array<{ path: string; versions: Map<SkillKey, VersionKey> }> = [];
	/** 本会话目录清单：技能文件路径 → 技能名 + 来源 */
	const skillCatalog = new Map<string, { name: SkillKey; source: SkillSource }>();
	/** 当前生效的版本快照（能力名 → 版本桶）；初始为空 = 无快照，一律 unknown */
	let currentToolVersions = new Map<ToolKey, VersionKey>();
	let currentSkillVersions = new Map<SkillKey, VersionKey>();

	const toolVersionOf = (name: ToolKey): VersionKey =>
		currentToolVersions.get(name) ?? UNKNOWN_VERSION;
	const skillVersionOf = (name: SkillKey): VersionKey =>
		currentSkillVersions.get(name) ?? UNKNOWN_VERSION;

	/**
	 * 收集一次工具调用或失败标记。
	 *
	 * 调用次数只计 `toolCall` 片段；失败数由 `toolResult.isError` 计入，工具名优先取 result
	 * 自带的 `toolName`，缺失时按 `toolCallId` 回溯到发起它的那次调用。版本桶跟随同一归属：
	 * 失败按发起那次调用的版本计入。
	 */
	const accrueToolCall = (msg: any): void => {
		const content = msg?.content;
		if (Array.isArray(content)) {
			for (const part of content) {
				if (part?.type !== 'toolCall') continue;
				const name = typeof part.name === 'string' ? part.name.trim() : '';
				if (!name) continue;
				const version = toolVersionOf(name);
				toolCalls.set(name, (toolCalls.get(name) ?? 0) + 1);
				bumpNested(toolVersionCalls, name, version);
				if (typeof part.id === 'string') callIdToTool.set(part.id, { name, version });
			}
		}

		if (msg?.role !== 'toolResult' || msg?.isError !== true) return;
		const direct = typeof msg.toolName === 'string' ? msg.toolName.trim() : '';
		const byId =
			typeof msg.toolCallId === 'string' ? callIdToTool.get(msg.toolCallId) : undefined;
		const name = direct || byId?.name;
		if (!name) return;
		toolErrors.set(name, (toolErrors.get(name) ?? 0) + 1);
		bumpNested(toolVersionErrors, name, byId?.version ?? toolVersionOf(name));
	};

	/**
	 * 收集显式技能调用标记（只在 user 消息的文本里出现）。
	 *
	 * 判据锚定文本**开头**：pi 注入的 `<skill name="…">` 块始终是消息正文的首个内容，
	 * 而描述/粘贴的格式说明里也会出现同样字面量（含占位符 `<skill name="...">`），
	 * 按任意位置匹配会造出伪技能（ADR-0076 决策 5）。
	 */
	const accrueSkillMarkers = (msg: any): void => {
		if (msg?.role !== 'user') return;
		const content = msg?.content;
		const texts: string[] = [];
		if (typeof content === 'string') texts.push(content);
		else if (Array.isArray(content)) {
			for (const part of content) {
				if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
			}
		}
		for (const text of texts) {
			for (const m of text.matchAll(/^\s*<skill name="([^"]+)"/g)) {
				const name = m[1]?.trim();
				if (name) bumpNested(skillMarkerCounts, name, skillVersionOf(name));
			}
		}
	};

	/**
	 * 收集候选的技能文件读取；是否算“使用”留到读完目录清单后再判。
	 *
	 * 只认读类工具 `read` 的**结构化路径参数**。`edit`/`write`/`bash` 的参数里出现
	 * `SKILL.md` 或安装路径并不代表技能被加载（写文档、`cp`、`diff` 都会命中），
	 * 按整段参数序列化做子串匹配会把自研技能系统性刷高（ADR-0076 决策 5）。
	 */
	const accrueSkillReads = (msg: any): void => {
		const content = msg?.content;
		if (!Array.isArray(content)) return;
		for (const part of content) {
			if (part?.type !== 'toolCall' || part?.name !== 'read') continue;
			const target = part.arguments?.path;
			if (typeof target !== 'string') continue;
			if (!/[\\/]SKILL\.md$/.test(target)) continue;
			// 记下读取时刻的快照引用（快照更新时总是换新 Map），归属用读取当时而非会话末尾的版本
			skillReadPaths.push({ path: target, versions: currentSkillVersions });
		}
	};

	/** 收集本会话的目录清单（`skills-cache` custom 条目）。 */
	const accrueSkillCatalog = (entry: any): void => {
		const skills = entry?.data?.skills;
		if (!Array.isArray(skills)) return;
		for (const s of skills) {
			const name = typeof s?.name === 'string' ? s.name.trim() : '';
			const filePath = typeof s?.filePath === 'string' ? s.filePath : '';
			if (!name || !filePath) continue;
			const source = typeof s?.sourceInfo?.source === 'string' ? s.sourceInfo.source : '';
			skillCatalog.set(filePath, { name, source });
		}
	};

	/**
	 * 收集版本快照（`session-analytics:versions` custom 条目，ADR-0165 D2）。
	 * 每遇到一条就把「当前生效版本」整体替换——之后的调用按新快照归属。
	 */
	const accrueVersionSnapshot = (entry: any): void => {
		const data = entry?.data;
		if (!data || typeof data !== 'object') return;
		if (data.v !== VERSION_SNAPSHOT_SCHEMA) {
			log.warn(
				`Version snapshot ignored (unsupported schema) | ${filePath} v=${String(data.v)}`,
			);
			return;
		}
		const nextTools = new Map<ToolKey, VersionKey>();
		if (Array.isArray(data.builtins)) {
			for (const b of data.builtins) {
				if (typeof b === 'string' && b.trim()) nextTools.set(b.trim(), BUILTIN_VERSION);
			}
		}
		if (data.tools && typeof data.tools === 'object') {
			for (const [name, meta] of Object.entries(data.tools)) {
				if (!name.trim()) continue;
				const v = (meta as { version?: unknown })?.version;
				nextTools.set(
					name.trim(),
					typeof v === 'string' && v.trim() ? v.trim() : UNKNOWN_VERSION,
				);
			}
		}
		currentToolVersions = nextTools;

		const nextSkills = new Map<SkillKey, VersionKey>();
		if (data.skills && typeof data.skills === 'object') {
			for (const [name, meta] of Object.entries(data.skills)) {
				if (!name.trim()) continue;
				const v = (meta as { version?: unknown })?.version;
				nextSkills.set(
					name.trim(),
					typeof v === 'string' && v.trim() ? v.trim() : UNKNOWN_VERSION,
				);
			}
		}
		currentSkillVersions = nextSkills;
	};

	const stream = createReadStream(filePath, { encoding: 'utf8' });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

	try {
		for await (const line of rl) {
			if (signal?.aborted) {
				rl.close();
				stream.destroy();
				return null;
			}
			if (!line) continue;
			let obj: any;
			try {
				obj = JSON.parse(line);
			} catch {
				continue;
			}

			if (obj?.type === 'session') {
				if (typeof obj?.id === 'string' && obj.id.trim()) sessionId = obj.id.trim();
				if (!startedAt && typeof obj?.timestamp === 'string') {
					const d = new Date(obj.timestamp);
					if (Number.isFinite(d.getTime())) startedAt = d;
				}
				if (typeof obj?.cwd === 'string' && obj.cwd.trim()) {
					cwd = obj.cwd.trim();
				}
				continue;
			}

			if (obj?.type === 'model_change') {
				if (
					isFauxModelReference({
						api: obj.api,
						provider: obj.provider,
						modelId: obj.modelId,
					})
				) {
					currentModel = null;
					currentModelIsFaux = true;
					continue;
				}

				const mk = modelKeyFromParts(obj.provider, obj.modelId);
				currentModel = mk;
				currentModelIsFaux = false;
				if (mk) {
					modelsUsed.add(mk);
				}
				continue;
			}

			/**
			 * 把一条 usage 的成本纳进汇总；不可信（脏数据）则跳过并留 warn。
			 * 返回实际计入的成本（被拒 / 无成本时为 0）。
			 */
			const acceptCost = (u: unknown, tok: number, detail: string): number => {
				const c = extractCostTotal(u);
				if (!(c > 0)) return 0;
				const reason = implausibleCostReason(c, tok);
				if (reason) {
					costRejected += 1;
					if (c > costRejectedMax) costRejectedMax = c;
					log.warn(
						`Usage cost rejected | ${filePath} ${detail} tokens=${tok} cost=${c} reason=${reason}`,
					);
					return 0;
				}
				return c;
			};

			/** 把一条 usage 的 token/成本累加进汇总与按模型 Map，并留一条明细日志。 */
			const accrueUsage = (mk: ModelKey, u: unknown, detail: string): void => {
				const tok = extractTokensTotal(u);
				const c = acceptCost(u, tok, detail);
				if (tok > 0) {
					tokens += tok;
					tokensByModel.set(mk, (tokensByModel.get(mk) ?? 0) + tok);
				}
				if (c > 0) {
					totalCost += c;
					costByModel.set(mk, (costByModel.get(mk) ?? 0) + c);
				}
				if (tok > 0 || c > 0) {
					log.debug(`Usage entry | ${detail} bucket=${mk} tokens=${tok} cost=${c}`);
				}
			};

			// 非 message 条目也可能计费：`usage`（缓存保温）按模型归桶，
			// compaction / branch_summary 归 "Tools/summaries"（与内置 footer 口径一致）。
			// 它们不是对话消息，因此不计入 messages / messagesByModel。
			// 新增条目类型只需在这里加一个 case —— 归桶/累加逻辑共用 accrueUsage。
			switch (obj?.type) {
				case 'usage': {
					const u = obj?.usage;
					if (
						isFauxModelReference({
							api: obj?.api,
							provider: obj?.provider,
							model: obj?.model,
						})
					) {
						continue;
					}
					const mk = modelKeyFromParts(obj?.provider, obj?.model) ?? currentModel;
					if (mk) accrueUsage(mk, u, `kind=${String(obj?.kind ?? '')}`);
					continue;
				}
				case 'compaction':
				case 'branch_summary': {
					// 这两类条目自身不带 provider/model，只能按当前模型判断 faux ——
					// 与 message/usage 同口径：mock 模型的合成 token 不计入统计。
					if (currentModelIsFaux) continue;
					accrueUsage('Tools/summaries', obj?.usage, `kind=${obj?.type}`);
					continue;
				}
				case 'message':
					accrueToolCall(obj?.message);
					accrueSkillMarkers(obj?.message);
					accrueSkillReads(obj?.message);
					break;
				case 'custom':
					if (obj?.customType === 'skills-cache') accrueSkillCatalog(obj);
					else if (obj?.customType === VERSION_SNAPSHOT_TYPE) accrueVersionSnapshot(obj);
					continue;
				default:
					continue;
			}

			const { api, provider, model, modelId, usage } = extractProviderModelAndUsage(obj);
			const explicitMk =
				modelKeyFromParts(provider, model) ?? modelKeyFromParts(provider, modelId);
			if (isFauxModelReference({ api, provider, model, modelId })) {
				currentModel = null;
				currentModelIsFaux = true;
				continue;
			}
			if (!explicitMk && currentModelIsFaux) continue;

			const mk = explicitMk ?? currentModel ?? 'unknown';
			if (explicitMk) {
				currentModel = explicitMk;
				currentModelIsFaux = false;
			}
			modelsUsed.add(mk);

			messages += 1;
			messagesByModel.set(mk, (messagesByModel.get(mk) ?? 0) + 1);

			const tok = extractTokensTotal(usage);
			if (tok > 0) {
				tokens += tok;
				tokensByModel.set(mk, (tokensByModel.get(mk) ?? 0) + tok);
			}

			const cost = acceptCost(usage, tok, `model=${mk}`);
			if (cost > 0) {
				totalCost += cost;
				costByModel.set(mk, (costByModel.get(mk) ?? 0) + cost);
			}
		}
	} finally {
		rl.close();
		stream.destroy();
	}

	if (!startedAt || (messages === 0 && modelsUsed.size === 0 && tokens === 0 && totalCost === 0))
		return null;

	if (costRejected > 0) {
		log.warn(`Session cost rejected | ${filePath} rejected=${costRejected} entries`);
	}

	// 技能使用的合口径：显式标记 + 目录校验过的文件读取（ADR-0076 决策 5）。
	// 读取侧必须命中目录清单登记的路径，否则不计入 —— 这正是「加载技能」与「在仓库里翻看
	// 技能源文件」的分界线。缺目录清单时会话退化为 marker-only，并留下可观测痕迹。
	// 版本桶（ADR-0165 D4）：同一技能按版本分桶计数，标记与读取在同桶内取并集（max），
	// 跨桶各自计数（中途 reload 升级后重新调用/读取会记到新版本桶）。
	const skillVersionCalls = new Map<SkillKey, Map<VersionKey, number>>();
	for (const [name, byVer] of skillMarkerCounts) {
		for (const [version, n] of byVer) bumpNested(skillVersionCalls, name, version, n);
	}
	const skillSources = new Map<SkillKey, Set<SkillSource>>();
	let skillReadsUnverified = 0;
	let skillReadsUnmatched = 0;
	let skillReadsOtherCopy = 0;

	if (skillCatalog.size > 0) {
		const countedByRead = new Set<string>();
		const catalogNames = new Set<SkillKey>();
		for (const meta of skillCatalog.values()) catalogNames.add(meta.name);
		for (const read of skillReadPaths) {
			// 相对路径按会话 cwd 解析后再比对——否则形如 `.pi/skills/x/SKILL.md` 的读取
			// 永远不可能等于目录清单里的绝对路径，会被无痕丢掉。
			const resolvedPath =
				cwd && !path.isAbsolute(read.path) ? path.resolve(cwd, read.path) : read.path;
			const meta = skillCatalog.get(resolvedPath);
			if (!meta) {
				// 目录清单存在但未命中：不计入激活（ADR-0076 决策 5），但必须可观测，
				// 否则「同名技能的另一份安装副本」这类真实加载会被静默少计。
				skillReadsUnmatched += 1;
				const name = path.basename(path.dirname(resolvedPath));
				if (name && catalogNames.has(name)) skillReadsOtherCopy += 1;
				continue;
			}
			const version = read.versions.get(meta.name) ?? UNKNOWN_VERSION;
			// 同一会话内重复读取同一技能的同一版本（如压缩后重读）不算「又用了一次」
			const dedupeKey = versionBucketKey(meta.name, version);
			if (countedByRead.has(dedupeKey)) continue;
			countedByRead.add(dedupeKey);
			// marker 与读取是同一次加载的两种痕迹：桶内取并集（max），不叠加成 2 次
			if ((skillVersionCalls.get(meta.name)?.get(version) ?? 0) < 1) {
				bumpNested(skillVersionCalls, meta.name, version, 1);
			}
		}
		for (const meta of skillCatalog.values()) {
			if (!meta.source) continue;
			const sources = skillSources.get(meta.name) ?? new Set<SkillSource>();
			sources.add(meta.source);
			skillSources.set(meta.name, sources);
		}
	} else {
		skillReadsUnverified = skillReadPaths.length;
	}

	const skillCalls = new Map<SkillKey, number>();
	for (const [name, byVer] of skillVersionCalls) {
		let total = 0;
		for (const n of byVer.values()) total += n;
		if (total > 0) skillCalls.set(name, total);
	}

	const dayKeyLocal = toLocalDayKey(startedAt);
	const dow = DOW_NAMES[mondayIndex(startedAt)];
	const tod = todBucketForHour(startedAt.getHours());
	return {
		filePath,
		startedAt,
		dayKeyLocal,
		cwd,
		dow,
		tod,
		modelsUsed,
		messages,
		tokens,
		totalCost,
		costByModel,
		messagesByModel,
		tokensByModel,
		toolCalls,
		toolErrors,
		toolVersionCalls,
		toolVersionErrors,
		skillCalls,
		skillVersionCalls,
		skillSources,
		skillReadsUnverified,
		skillReadsUnmatched,
		skillReadsOtherCopy,
		sessionId,
		costRejected,
		costRejectedMax,
	};
}

function buildRangeAgg(days: number, now: Date): RangeAgg {
	const end = localMidnight(now);
	const start = addDaysLocal(end, -(days - 1));
	const outDays: DayAgg[] = [];
	const dayByKey = new Map<string, DayAgg>();

	for (let i = 0; i < days; i++) {
		const d = addDaysLocal(start, i);
		const dayKeyLocal = toLocalDayKey(d);
		const day: DayAgg = {
			date: d,
			dayKeyLocal,
			sessions: 0,
			messages: 0,
			tokens: 0,
			totalCost: 0,
			totalCalls: 0,
			costByModel: new Map(),
			sessionsByModel: new Map(),
			messagesByModel: new Map(),
			tokensByModel: new Map(),
			sessionsByCwd: new Map(),
			messagesByCwd: new Map(),
			tokensByCwd: new Map(),
			costByCwd: new Map(),
			sessionsByTod: new Map(),
			messagesByTod: new Map(),
			tokensByTod: new Map(),
			costByTod: new Map(),
			callsByTool: new Map(),
			sessionsByTool: new Map(),
			sessionsWithToolCalls: 0,
			totalSkillCalls: 0,
			skillCallsByDay: new Map(),
			sessionsBySkill: new Map(),
			sessionsWithSkill: 0,
		};
		outDays.push(day);
		dayByKey.set(dayKeyLocal, day);
	}

	return {
		days: outDays,
		dayByKey,
		sessions: 0,
		totalMessages: 0,
		totalTokens: 0,
		totalCost: 0,
		modelCost: new Map(),
		modelSessions: new Map(),
		modelMessages: new Map(),
		modelTokens: new Map(),
		cwdCost: new Map(),
		cwdSessions: new Map(),
		cwdMessages: new Map(),
		cwdTokens: new Map(),
		dowCost: new Map(),
		dowSessions: new Map(),
		dowMessages: new Map(),
		dowTokens: new Map(),
		todCost: new Map(),
		todSessions: new Map(),
		todMessages: new Map(),
		todTokens: new Map(),
		totalCalls: 0,
		toolCalls: new Map(),
		toolSessions: new Map(),
		toolErrors: new Map(),
		toolVersionCalls: new Map(),
		toolVersionSessions: new Map(),
		toolVersionErrors: new Map(),
		sessionsWithToolCalls: 0,
		totalSkillCalls: 0,
		skillCalls: new Map(),
		skillSessions: new Map(),
		skillVersionCalls: new Map(),
		skillVersionSessions: new Map(),
		sessionsWithSkill: 0,
		skillSources: new Map(),
		skillReadsUnverified: 0,
		skillReadsUnmatched: 0,
		skillReadsOtherCopy: 0,
		costRejected: 0,
		costRejectedSessions: new Map(),
	};
}

function addSessionToRange(range: RangeAgg, session: ParsedSession): void {
	const day = range.dayByKey.get(session.dayKeyLocal);
	if (!day) return;

	range.sessions += 1;
	range.totalMessages += session.messages;
	range.totalTokens += session.tokens;
	range.totalCost += session.totalCost;
	day.sessions += 1;
	day.messages += session.messages;
	day.tokens += session.tokens;
	day.totalCost += session.totalCost;

	// Sessions-per-model (presence)
	for (const mk of session.modelsUsed) {
		day.sessionsByModel.set(mk, (day.sessionsByModel.get(mk) ?? 0) + 1);
		range.modelSessions.set(mk, (range.modelSessions.get(mk) ?? 0) + 1);
	}

	// Messages-per-model
	for (const [mk, n] of session.messagesByModel.entries()) {
		day.messagesByModel.set(mk, (day.messagesByModel.get(mk) ?? 0) + n);
		range.modelMessages.set(mk, (range.modelMessages.get(mk) ?? 0) + n);
	}

	// Tokens-per-model
	for (const [mk, n] of session.tokensByModel.entries()) {
		day.tokensByModel.set(mk, (day.tokensByModel.get(mk) ?? 0) + n);
		range.modelTokens.set(mk, (range.modelTokens.get(mk) ?? 0) + n);
	}

	// Cost-per-model
	for (const [mk, cost] of session.costByModel.entries()) {
		day.costByModel.set(mk, (day.costByModel.get(mk) ?? 0) + cost);
		range.modelCost.set(mk, (range.modelCost.get(mk) ?? 0) + cost);
	}

	// Tool 调用 — 次数跨会话累加，会话口径按「本会话用过」计 1（presence）
	for (const [tool, n] of session.toolCalls.entries()) {
		day.callsByTool.set(tool, (day.callsByTool.get(tool) ?? 0) + n);
		day.sessionsByTool.set(tool, (day.sessionsByTool.get(tool) ?? 0) + 1);
		day.totalCalls += n;
		range.toolCalls.set(tool, (range.toolCalls.get(tool) ?? 0) + n);
		range.toolSessions.set(tool, (range.toolSessions.get(tool) ?? 0) + 1);
		range.totalCalls += n;
	}
	if (session.toolCalls.size > 0) {
		day.sessionsWithToolCalls += 1;
		range.sessionsWithToolCalls += 1;
	}
	for (const [tool, n] of session.toolErrors.entries()) {
		range.toolErrors.set(tool, (range.toolErrors.get(tool) ?? 0) + n);
	}
	// 版本桶（ADR-0165 D4）：calls 跨会话累加，sess 按「本会话在该桶用过」计 1；
	// 同一会话跨版本时两个桶都计 sess（桶内去重，跨桶各自计）。
	for (const [tool, byVer] of session.toolVersionCalls) {
		for (const [version, n] of byVer) {
			bumpNested(range.toolVersionCalls, tool, version, n);
			bumpNested(range.toolVersionSessions, tool, version);
		}
	}
	for (const [tool, byVer] of session.toolVersionErrors) {
		for (const [version, n] of byVer) bumpNested(range.toolVersionErrors, tool, version, n);
	}

	// 技能激活 — 同口径：次数累加，会话口径按 presence 计 1
	for (const [skill, n] of session.skillCalls.entries()) {
		day.skillCallsByDay.set(skill, (day.skillCallsByDay.get(skill) ?? 0) + n);
		day.sessionsBySkill.set(skill, (day.sessionsBySkill.get(skill) ?? 0) + 1);
		day.totalSkillCalls += n;
		range.skillCalls.set(skill, (range.skillCalls.get(skill) ?? 0) + n);
		range.skillSessions.set(skill, (range.skillSessions.get(skill) ?? 0) + 1);
		range.totalSkillCalls += n;
	}
	// 来源跨会话取并集：不依赖会话遍历顺序（readdir 顺序），同一数据多次运行结果一致
	for (const [skill, sources] of session.skillSources.entries()) {
		const acc = range.skillSources.get(skill) ?? new Set<SkillSource>();
		for (const source of sources) acc.add(source);
		range.skillSources.set(skill, acc);
	}
	if (session.skillCalls.size > 0) {
		day.sessionsWithSkill += 1;
		range.sessionsWithSkill += 1;
	}
	// 技能版本桶：与工具同口径（次数累加，会话数按桶内 presence）
	for (const [skill, byVer] of session.skillVersionCalls) {
		for (const [version, n] of byVer) {
			bumpNested(range.skillVersionCalls, skill, version, n);
			bumpNested(range.skillVersionSessions, skill, version);
		}
	}
	range.skillReadsUnverified += session.skillReadsUnverified;
	range.skillReadsUnmatched += session.skillReadsUnmatched;
	range.skillReadsOtherCopy += session.skillReadsOtherCopy;
	if (session.costRejected > 0) {
		range.costRejected += session.costRejected;
		const key = session.sessionId || session.filePath;
		const prev = range.costRejectedSessions.get(key) ?? 0;
		if (session.costRejectedMax > prev)
			range.costRejectedSessions.set(key, session.costRejectedMax);
	}

	// CWD aggregation
	const cwd = session.cwd;
	if (cwd) {
		day.sessionsByCwd.set(cwd, (day.sessionsByCwd.get(cwd) ?? 0) + 1);
		range.cwdSessions.set(cwd, (range.cwdSessions.get(cwd) ?? 0) + 1);
		day.messagesByCwd.set(cwd, (day.messagesByCwd.get(cwd) ?? 0) + session.messages);
		range.cwdMessages.set(cwd, (range.cwdMessages.get(cwd) ?? 0) + session.messages);
		day.tokensByCwd.set(cwd, (day.tokensByCwd.get(cwd) ?? 0) + session.tokens);
		range.cwdTokens.set(cwd, (range.cwdTokens.get(cwd) ?? 0) + session.tokens);
		day.costByCwd.set(cwd, (day.costByCwd.get(cwd) ?? 0) + session.totalCost);
		range.cwdCost.set(cwd, (range.cwdCost.get(cwd) ?? 0) + session.totalCost);
	}

	// Day-of-week aggregation
	const dow = session.dow;
	range.dowSessions.set(dow, (range.dowSessions.get(dow) ?? 0) + 1);
	range.dowMessages.set(dow, (range.dowMessages.get(dow) ?? 0) + session.messages);
	range.dowTokens.set(dow, (range.dowTokens.get(dow) ?? 0) + session.tokens);
	range.dowCost.set(dow, (range.dowCost.get(dow) ?? 0) + session.totalCost);

	// Time-of-day aggregation
	const tod = session.tod;
	day.sessionsByTod.set(tod, (day.sessionsByTod.get(tod) ?? 0) + 1);
	day.messagesByTod.set(tod, (day.messagesByTod.get(tod) ?? 0) + session.messages);
	day.tokensByTod.set(tod, (day.tokensByTod.get(tod) ?? 0) + session.tokens);
	day.costByTod.set(tod, (day.costByTod.get(tod) ?? 0) + session.totalCost);
	range.todSessions.set(tod, (range.todSessions.get(tod) ?? 0) + 1);
	range.todMessages.set(tod, (range.todMessages.get(tod) ?? 0) + session.messages);
	range.todTokens.set(tod, (range.todTokens.get(tod) ?? 0) + session.tokens);
	range.todCost.set(tod, (range.todCost.get(tod) ?? 0) + session.totalCost);
}

function sortMapByValueDesc<K extends string>(m: Map<K, number>): Array<{ key: K; value: number }> {
	return [...m.entries()]
		.map(([key, value]) => ({ key, value }))
		.sort((a, b) => b.value - a.value);
}

/**
 * 升序：值小在前；同值时「首见更晚」在前，再同则按名字。
 *
 * 能力视图的用途是发现「新做的东西到底有没有被用」，而它天然只有个位数调用次数 ——
 * 按值升序后头部堆满大量「都是 1 次」的项，光按名字排只会把人埋回去。
 * 把首见更晚的排在前面，新的东西才自己浮到顶上。
 */
function sortMapByValueAsc<K extends string>(
	m: Map<K, number>,
	firstDay: Map<K, string>,
): Array<{ key: K; value: number }> {
	return [...m.entries()]
		.map(([key, value]) => ({ key, value }))
		.sort((a, b) => {
			if (a.value !== b.value) return a.value - b.value;
			const fa = firstDay.get(a.key) ?? '';
			const fb = firstDay.get(b.key) ?? '';
			// 首见降序（新在前）；缺失记为 '' 自然落到最后。
			if (fa !== fb) return fa > fb ? -1 : 1;
			return a.key < b.key ? -1 : Number(a.key > b.key);
		});
}

const OTHER_COLOR: RGB = { r: 160, g: 160, b: 160 };

/**
 * 按 popularity 取 topN，依次套 PALETTE。
 *
 * 四个视图的调色板只差「popularity 取哪个 Map」，其余逻辑共用；返回的 Map 保持插入顺序
 * （= popularity 降序），图例直接按它的 keys 渲染。
 */
function topNPalette<K extends string>(popularity: Map<K, number>, topN: number): Map<K, RGB> {
	const ordered = sortMapByValueDesc(popularity)
		.slice(0, topN)
		.map((x) => x.key);
	const colors = new Map<K, RGB>();
	for (let i = 0; i < ordered.length; i++) {
		colors.set(ordered[i], PALETTE[i % PALETTE.length]);
	}
	return colors;
}

function choosePaletteFromLast30Days(
	range30: RangeAgg,
	topN = 4,
): {
	modelColors: Map<ModelKey, RGB>;
	otherColor: RGB;
	orderedModels: ModelKey[];
} {
	// Prefer cost if any cost exists, else tokens, else messages, else sessions.
	const costSum = [...range30.modelCost.values()].reduce((a, b) => a + b, 0);
	const popularity =
		costSum > 0
			? range30.modelCost
			: range30.totalTokens > 0
				? range30.modelTokens
				: range30.totalMessages > 0
					? range30.modelMessages
					: range30.modelSessions;

	const modelColors = topNPalette(popularity, topN);
	return {
		modelColors,
		otherColor: OTHER_COLOR,
		orderedModels: [...modelColors.keys()],
	};
}

function chooseCwdPaletteFromLast30Days(
	range30: RangeAgg,
	topN = 4,
): {
	cwdColors: Map<CwdKey, RGB>;
	otherColor: RGB;
	orderedCwds: CwdKey[];
} {
	const costSum = [...range30.cwdCost.values()].reduce((a, b) => a + b, 0);
	const popularity =
		costSum > 0
			? range30.cwdCost
			: range30.totalTokens > 0
				? range30.cwdTokens
				: range30.totalMessages > 0
					? range30.cwdMessages
					: range30.cwdSessions;

	const cwdColors = topNPalette(popularity, topN);
	return {
		cwdColors,
		otherColor: OTHER_COLOR,
		orderedCwds: [...cwdColors.keys()],
	};
}

function chooseToolPaletteFromLast30Days(
	range30: RangeAgg,
	topN = 4,
): {
	toolColors: Map<ToolKey, RGB>;
	otherColor: RGB;
	orderedTools: ToolKey[];
} {
	// 工具没有 token/cost 可归因（ADR-0076 决策 4），按调用次数排序；
	// 无调用时退回会话口径（会话数不可为 0 而同时存在调用）。
	const popularity = range30.totalCalls > 0 ? range30.toolCalls : range30.toolSessions;

	const toolColors = topNPalette(popularity, topN);
	return {
		toolColors,
		otherColor: OTHER_COLOR,
		orderedTools: [...toolColors.keys()],
	};
}

function chooseSkillPaletteFromLast30Days(
	range30: RangeAgg,
	topN = 4,
): {
	skillColors: Map<SkillKey, RGB>;
	otherColor: RGB;
	orderedSkills: SkillKey[];
} {
	const popularity = range30.totalSkillCalls > 0 ? range30.skillCalls : range30.skillSessions;

	const skillColors = topNPalette(popularity, topN);
	return {
		skillColors,
		otherColor: OTHER_COLOR,
		orderedSkills: [...skillColors.keys()],
	};
}

// Fixed palette for day-of-week: weekdays get cool tones, weekend gets warm
const DOW_PALETTE: RGB[] = [
	{ r: 47, g: 129, b: 247 }, // Mon – blue
	{ r: 64, g: 196, b: 99 }, // Tue – green
	{ r: 163, g: 113, b: 247 }, // Wed – purple
	{ r: 47, g: 175, b: 200 }, // Thu – teal
	{ r: 100, g: 200, b: 150 }, // Fri – mint
	{ r: 255, g: 159, b: 10 }, // Sat – orange
	{ r: 244, g: 67, b: 54 }, // Sun – red
];

function buildDowPalette(): {
	dowColors: Map<DowKey, RGB>;
	orderedDows: DowKey[];
} {
	const dowColors = new Map<DowKey, RGB>();
	for (let i = 0; i < DOW_NAMES.length; i++) {
		dowColors.set(DOW_NAMES[i], DOW_PALETTE[i]);
	}
	return { dowColors, orderedDows: [...DOW_NAMES] };
}

// Fixed palette for time-of-day buckets
const TOD_PALETTE: Map<TodKey, RGB> = new Map([
	['after-midnight', { r: 100, g: 60, b: 180 }], // deep purple
	['morning', { r: 255, g: 200, b: 50 }], // golden yellow
	['afternoon', { r: 64, g: 196, b: 99 }], // green
	['evening', { r: 47, g: 129, b: 247 }], // blue
	['night', { r: 60, g: 40, b: 140 }], // dark indigo
]);

function buildTodPalette(): {
	todColors: Map<TodKey, RGB>;
	orderedTods: TodKey[];
} {
	const todColors = new Map<TodKey, RGB>();
	const orderedTods: TodKey[] = [];
	for (const b of TOD_BUCKETS) {
		const c = TOD_PALETTE.get(b.key);
		if (c) todColors.set(b.key, c);
		orderedTods.push(b.key);
	}
	return { todColors, orderedTods };
}

function dayMixedColor(
	day: DayAgg,
	colorMap: Map<string, RGB>,
	otherColor: RGB,
	mode: MeasurementMode,
	view: BreakdownView = 'model',
): RGB {
	const parts: Array<{ color: RGB; weight: number }> = [];
	let otherWeight = 0;

	let map: Map<string, number>;
	if (view === 'dow') {
		// For dow, each day IS a single dow – use the dow color directly
		const dowKey = DOW_NAMES[mondayIndex(day.date)];
		const c = colorMap.get(dowKey);
		return c ?? otherColor;
	} else if (view === 'tod') {
		if (mode === 'tokens') {
			map =
				day.tokens > 0
					? day.tokensByTod
					: day.messages > 0
						? day.messagesByTod
						: day.sessionsByTod;
		} else if (mode === 'messages') {
			map = day.messages > 0 ? day.messagesByTod : day.sessionsByTod;
		} else {
			map = day.sessionsByTod;
		}
	} else if (view === 'cwd') {
		if (mode === 'tokens') {
			map =
				day.tokens > 0
					? day.tokensByCwd
					: day.messages > 0
						? day.messagesByCwd
						: day.sessionsByCwd;
		} else if (mode === 'messages') {
			map = day.messages > 0 ? day.messagesByCwd : day.sessionsByCwd;
		} else {
			map = day.sessionsByCwd;
		}
	} else if (view === 'tool') {
		map = mode === 'calls' ? day.callsByTool : day.sessionsByTool;
	} else if (view === 'skill') {
		map = mode === 'calls' ? day.skillCallsByDay : day.sessionsBySkill;
	} else {
		if (mode === 'tokens') {
			map =
				day.tokens > 0
					? day.tokensByModel
					: day.messages > 0
						? day.messagesByModel
						: day.sessionsByModel;
		} else if (mode === 'messages') {
			map = day.messages > 0 ? day.messagesByModel : day.sessionsByModel;
		} else {
			map = day.sessionsByModel;
		}
	}

	for (const [mk, w] of map.entries()) {
		const c = colorMap.get(mk);
		if (c) parts.push({ color: c, weight: w });
		else otherWeight += w;
	}
	if (otherWeight > 0) parts.push({ color: otherColor, weight: otherWeight });
	return weightedMix(parts);
}

function graphDayValue(
	day: DayAgg,
	kind: 'sessions' | 'messages' | 'tokens' | 'calls',
	view: BreakdownView,
): number {
	switch (kind) {
		case 'tokens':
			return day.tokens;
		case 'messages':
			return day.messages;
		case 'calls':
			return view === 'skill' ? day.totalSkillCalls : day.totalCalls;
		case 'sessions':
			// 能力视图的 sess = 「出现过该能力的会话数」，与表格 sess 列同口径；
			// 其他视图的 sess 就是当日会话总数。
			if (view === 'skill') return day.sessionsWithSkill;
			if (view === 'tool') return day.sessionsWithToolCalls;
			return day.sessions;
	}
}

function graphMetricForRange(
	range: RangeAgg,
	mode: MeasurementMode,
	view: BreakdownView = 'model',
): { kind: 'sessions' | 'messages' | 'tokens' | 'calls'; max: number; denom: number } {
	const maxOf = (kind: 'sessions' | 'messages' | 'tokens' | 'calls'): number =>
		Math.max(0, ...range.days.map((d) => graphDayValue(d, kind, view)));

	if (mode === 'calls') {
		// 能力视图的亮度按各自的激活总数算（工具 vs 技能不混合）。
		// 窗口内零调用时如实返回 0：日历留空、摘要显示 0，**不回退**到会话口径 ——
		// 回退会让亮度取自「有会话」而色相取自空调用集，画出自相矛盾的一格。
		const maxCalls = maxOf('calls');
		return { kind: 'calls', max: maxCalls, denom: Math.log1p(maxCalls) };
	}

	if (mode === 'tokens') {
		const maxTokens = maxOf('tokens');
		if (maxTokens > 0) return { kind: 'tokens', max: maxTokens, denom: Math.log1p(maxTokens) };
		// fall back if tokens aren't available
		mode = 'messages';
	}

	if (mode === 'messages') {
		const maxMessages = maxOf('messages');
		if (maxMessages > 0)
			return {
				kind: 'messages',
				max: maxMessages,
				denom: Math.log1p(maxMessages),
			};
		// fall back if messages aren't available
		mode = 'sessions';
	}

	const maxSessions = maxOf('sessions');
	return { kind: 'sessions', max: maxSessions, denom: Math.log1p(maxSessions) };
}

function weeksForRange(range: RangeAgg): number {
	const days = range.days;
	const start = days[0].date;
	const end = days[days.length - 1].date;
	const gridStart = addDaysLocal(start, -mondayIndex(start));
	const gridEnd = addDaysLocal(end, 6 - mondayIndex(end));
	const totalGridDays = countDaysInclusiveLocal(gridStart, gridEnd);
	return Math.ceil(totalGridDays / 7);
}

function renderGraphLines(
	range: RangeAgg,
	colorMap: Map<string, RGB>,
	otherColor: RGB,
	mode: MeasurementMode,
	options?: { cellWidth?: number; gap?: number },
	view: BreakdownView = 'model',
): string[] {
	const days = range.days;
	const start = days[0].date;
	const end = days[days.length - 1].date;

	const gridStart = addDaysLocal(start, -mondayIndex(start));
	const gridEnd = addDaysLocal(end, 6 - mondayIndex(end));
	const totalGridDays = countDaysInclusiveLocal(gridStart, gridEnd);
	const weeks = Math.ceil(totalGridDays / 7);

	const cellWidth = Math.max(1, Math.floor(options?.cellWidth ?? 1));
	const gap = Math.max(0, Math.floor(options?.gap ?? 1));
	const block = '█'.repeat(cellWidth);
	const gapStr = ' '.repeat(gap);

	const metric = graphMetricForRange(range, mode, view);
	const denom = metric.denom;

	// Label only Mon/Wed/Fri like GitHub (saves space)
	const labelByRow = new Map<number, string>([
		[0, '一'],
		[2, '三'],
		[4, '五'],
	]);

	const lines: string[] = [];
	for (let row = 0; row < 7; row++) {
		const label = labelByRow.get(row);
		let line = label ? padRight(label, 3) + ' ' : '    ';

		for (let w = 0; w < weeks; w++) {
			const cellDate = addDaysLocal(gridStart, w * 7 + row);
			const inRange = cellDate >= start && cellDate <= end;
			const colGap = w < weeks - 1 ? gapStr : '';
			if (!inRange) {
				line += ' '.repeat(cellWidth) + colGap;
				continue;
			}

			const key = toLocalDayKey(cellDate);
			const day = range.dayByKey.get(key);
			const value = day ? graphDayValue(day, metric.kind, view) : 0;

			if (!day || value <= 0) {
				line += ansiFg(EMPTY_CELL_BG, block) + colGap;
				continue;
			}

			const hue = dayMixedColor(day, colorMap, otherColor, mode, view);
			let t = denom > 0 ? Math.log1p(value) / denom : 0;
			t = clamp01(t);
			const minVisible = 0.2;
			const intensity = minVisible + (1 - minVisible) * t;
			const rgb = mixRgb(DEFAULT_BG, hue, intensity);
			line += ansiFg(rgb, block) + colGap;
		}

		lines.push(line);
	}

	return lines;
}

function displayModelName(modelKey: string): string {
	const idx = modelKey.indexOf('/');
	return idx === -1 ? modelKey : modelKey.slice(idx + 1);
}

function renderModelTable(range: RangeAgg, mode: MeasurementMode, maxRows = 8): string[] {
	// Keep this relatively narrow: model + selected metric + cost + share.
	const metric = graphMetricForRange(range, mode);
	const kind = metric.kind;

	let perModel: Map<ModelKey, number>;
	let total = 0;
	let label = kind;

	if (kind === 'tokens') {
		perModel = range.modelTokens;
		total = range.totalTokens;
	} else if (kind === 'messages') {
		perModel = range.modelMessages;
		total = range.totalMessages;
	} else {
		perModel = range.modelSessions;
		total = range.sessions;
	}

	const sorted = sortMapByValueDesc(perModel);
	const rows = sorted.slice(0, maxRows);

	const valueWidth = kind === 'tokens' ? 10 : 8;
	const modelWidth = Math.min(52, Math.max('model'.length, ...rows.map((r) => r.key.length)));

	const lines: string[] = [];
	lines.push(
		`${padRight('model', modelWidth)}  ${padLeft(label, valueWidth)}  ${padLeft('cost', 10)}  ${padLeft('share', 6)}`,
	);
	lines.push(
		`${'-'.repeat(modelWidth)}  ${'-'.repeat(valueWidth)}  ${'-'.repeat(10)}  ${'-'.repeat(6)}`,
	);

	for (const r of rows) {
		const value = perModel.get(r.key) ?? 0;
		const cost = range.modelCost.get(r.key) ?? 0;
		const share = total > 0 ? `${Math.round((value / total) * 100)}%` : '0%';
		lines.push(
			`${padRight(r.key.slice(0, modelWidth), modelWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
		);
	}

	if (sorted.length === 0) {
		lines.push(dim('(no model data found)'));
	}

	return lines;
}

function renderCwdTable(range: RangeAgg, mode: MeasurementMode, maxRows = 8): string[] {
	const metric = graphMetricForRange(range, mode);
	const kind = metric.kind;

	let perCwd: Map<CwdKey, number>;
	let total = 0;
	let label = kind;

	if (kind === 'tokens') {
		perCwd = range.cwdTokens;
		total = range.totalTokens;
	} else if (kind === 'messages') {
		perCwd = range.cwdMessages;
		total = range.totalMessages;
	} else {
		perCwd = range.cwdSessions;
		total = range.sessions;
	}

	const sorted = sortMapByValueDesc(perCwd);
	const rows = sorted.slice(0, maxRows);

	const valueWidth = kind === 'tokens' ? 10 : 8;
	const displayPaths = rows.map((r) => abbreviatePath(r.key, 40));
	const cwdWidth = Math.min(
		42,
		Math.max('directory'.length, ...displayPaths.map((p) => p.length)),
	);

	const lines: string[] = [];
	lines.push(
		`${padRight('directory', cwdWidth)}  ${padLeft(label, valueWidth)}  ${padLeft('cost', 10)}  ${padLeft('share', 6)}`,
	);
	lines.push(
		`${'-'.repeat(cwdWidth)}  ${'-'.repeat(valueWidth)}  ${'-'.repeat(10)}  ${'-'.repeat(6)}`,
	);

	for (let i = 0; i < rows.length; i++) {
		const r = rows[i];
		const value = perCwd.get(r.key) ?? 0;
		const cost = range.cwdCost.get(r.key) ?? 0;
		const share = total > 0 ? `${Math.round((value / total) * 100)}%` : '0%';
		lines.push(
			`${padRight(displayPaths[i].slice(0, cwdWidth), cwdWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
		);
	}

	if (sorted.length === 0) {
		lines.push(dim('(no directory data found)'));
	}

	return lines;
}

function dowMetricForRange(
	range: RangeAgg,
	mode: MeasurementMode,
): {
	kind: 'sessions' | 'messages' | 'tokens';
	perDow: Map<DowKey, number>;
	total: number;
} {
	const metric = graphMetricForRange(range, mode);
	const kind = metric.kind;

	if (kind === 'tokens') {
		return { kind, perDow: range.dowTokens, total: range.totalTokens };
	}
	if (kind === 'messages') {
		return { kind, perDow: range.dowMessages, total: range.totalMessages };
	}
	// 周几分面没有 calls 口径（工具调用不按星期归因），退回会话口径
	return { kind: 'sessions', perDow: range.dowSessions, total: range.sessions };
}

function renderDowDistributionLines(
	range: RangeAgg,
	mode: MeasurementMode,
	dowColors: Map<DowKey, RGB>,
	width: number,
): string[] {
	const { kind, perDow, total } = dowMetricForRange(range, mode);
	const dayWidth = 3;
	const pctWidth = 4; // "100%"
	const valueWidth = kind === 'tokens' ? 10 : 8;
	const showValue = width >= dayWidth + 1 + 10 + 1 + pctWidth + 1 + valueWidth;
	const fixedWidth = dayWidth + 1 + 1 + pctWidth + (showValue ? 1 + valueWidth : 0);
	const barWidth = Math.max(1, width - fixedWidth);
	const fallbackColor: RGB = { r: 160, g: 160, b: 160 };

	const lines: string[] = [];
	for (const dow of DOW_NAMES) {
		const value = perDow.get(dow) ?? 0;
		const share = total > 0 ? value / total : 0;
		let filled = share > 0 ? Math.round(share * barWidth) : 0;
		if (share > 0) filled = Math.max(1, filled);
		filled = Math.min(barWidth, filled);
		const empty = Math.max(0, barWidth - filled);

		const color = dowColors.get(dow) ?? fallbackColor;
		const filledBar = filled > 0 ? ansiFg(color, '█'.repeat(filled)) : '';
		const emptyBar = empty > 0 ? ansiFg(EMPTY_CELL_BG, '█'.repeat(empty)) : '';
		const pct = padLeft(`${Math.round(share * 100)}%`, pctWidth);

		let line = `${padRight(dow, dayWidth)} ${filledBar}${emptyBar} ${pct}`;
		if (showValue) line += ` ${padLeft(formatCount(value), valueWidth)}`;
		lines.push(line);
	}

	return lines;
}

function renderDowTable(range: RangeAgg, mode: MeasurementMode): string[] {
	const { kind, perDow, total } = dowMetricForRange(range, mode);
	const valueWidth = kind === 'tokens' ? 10 : 8;
	const dowWidth = 5; // "day  "

	const lines: string[] = [];
	lines.push(
		`${padRight('day', dowWidth)}  ${padLeft(kind, valueWidth)}  ${padLeft('cost', 10)}  ${padLeft('share', 6)}`,
	);
	lines.push(
		`${'-'.repeat(dowWidth)}  ${'-'.repeat(valueWidth)}  ${'-'.repeat(10)}  ${'-'.repeat(6)}`,
	);

	// Always show in Mon–Sun order
	for (const dow of DOW_NAMES) {
		const value = perDow.get(dow) ?? 0;
		const cost = range.dowCost.get(dow) ?? 0;
		const share = total > 0 ? `${Math.round((value / total) * 100)}%` : '0%';
		lines.push(
			`${padRight(dow, dowWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
		);
	}

	return lines;
}

function renderTodTable(range: RangeAgg, mode: MeasurementMode): string[] {
	const metric = graphMetricForRange(range, mode);
	const kind = metric.kind;

	let perTod: Map<TodKey, number>;
	let total = 0;

	if (kind === 'tokens') {
		perTod = range.todTokens;
		total = range.totalTokens;
	} else if (kind === 'messages') {
		perTod = range.todMessages;
		total = range.totalMessages;
	} else {
		perTod = range.todSessions;
		total = range.sessions;
	}

	const valueWidth = kind === 'tokens' ? 10 : 8;
	const todWidth = 22; // widest label

	const lines: string[] = [];
	lines.push(
		`${padRight('time of day', todWidth)}  ${padLeft(kind, valueWidth)}  ${padLeft('cost', 10)}  ${padLeft('share', 6)}`,
	);
	lines.push(
		`${'-'.repeat(todWidth)}  ${'-'.repeat(valueWidth)}  ${'-'.repeat(10)}  ${'-'.repeat(6)}`,
	);

	// Always show in chronological order
	for (const b of TOD_BUCKETS) {
		const value = perTod.get(b.key) ?? 0;
		const cost = range.todCost.get(b.key) ?? 0;
		const share = total > 0 ? `${Math.round((value / total) * 100)}%` : '0%';
		lines.push(
			`${padRight(b.label, todWidth)}  ${padLeft(formatCount(value), valueWidth)}  ${padLeft(formatUsd(cost), 10)}  ${padLeft(share, 6)}`,
		);
	}

	return lines;
}

/**
 * 首见列的显示值。
 *
 * `toolFirstDay` 是**全局（扫描窗口内）**最早出现的日 key，因此“早于本范围起点”意味着
 * 它在统计窗口之前就已存在 —— 事实是「**至少** N 天前首见」，显示 `≥Nd` 而不是伪造一个
 * 具体日期（ADR-0076 决策 7）。方向必须与字形一致：这一列的用途就是判断某项能力是不是
 * 新采纳的，写成 `≤Nd` 会得出相反结论。
 */
function formatFirstSeen(
	firstDay: string | undefined,
	rangeStart: Date,
	windowDays: number,
): string {
	if (!firstDay) return '-';
	if (firstDay < toLocalDayKey(rangeStart)) return `≥${windowDays}d`;
	return firstDay.slice(5); // MM-DD
}

/** 来源列的显示值：排序去重后逗号连接，保证同一数据每次渲染一致。 */
function formatSkillSources(sources: Set<SkillSource> | undefined): string {
	if (!sources || sources.size === 0) return '-';
	return [...sources].sort().join(',');
}

/** 能力表一次的可视行数；同时作为翻页步长。 */
const ABILITY_TABLE_ROWS = 8;

interface AbilityTableOptions {
	offset: number;
	ascending: boolean;
	pageSize: number;
	/** 版本维度展开态（ADR-0165 D5）：false = 折叠（多版本行前 `+`），true = 展开版本子行 */
	expanded?: boolean;
	/** 按版本桶的首见表（键 = versionBucketKey） */
	versionFirstDay?: Map<string, string>;
}

interface AbilityTableResult {
	lines: string[];
	offset: number;
}

/** 能力表显示行：父行（折叠/合计）或版本子行。 */
interface AbilityDisplayRow {
	key: string;
	/** 有值 = 版本子行；无值 = 父行 */
	version?: VersionKey;
	label: string;
}

const EMPTY_VERSION_FIRST_DAY = new Map<string, string>();

/**
 * 该能力是否可展开版本子行（ADR-0165 D3）：≥2 个版本桶（含 unknown），且工具侧「非内置」。
 * 内置工具哪怕混了 legacy 的 unknown 桶也不拆版本维度。
 */
function isExpandableVersionBuckets(
	buckets: Map<VersionKey, number> | undefined,
	isTool: boolean,
): boolean {
	if (!buckets || buckets.size < 2) return false;
	if (isTool && buckets.has(BUILTIN_VERSION)) return false;
	return true;
}

/** 版本子行顺序：与父行同一口径；升序时同值按首见更晚优先（与父行排序规则一致）。 */
function sortedVersionEntries(
	buckets: Map<VersionKey, number> | undefined,
	ascending: boolean,
	name: string,
	firstDay: Map<string, string>,
): Array<{ version: VersionKey; value: number }> {
	if (!buckets) return [];
	const entries = [...buckets.entries()].map(([version, value]) => ({ version, value }));
	entries.sort((a, b) => {
		if (a.value !== b.value) return ascending ? a.value - b.value : b.value - a.value;
		if (ascending) {
			const fa = firstDay.get(versionBucketKey(name, a.version)) ?? '';
			const fb = firstDay.get(versionBucketKey(name, b.version)) ?? '';
			if (fa !== fb) return fa > fb ? -1 : 1;
		}
		return a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
	});
	return entries;
}

/** 窗口内是否有任一可展开的版本行（决定 footer 是否提示 space）。 */
function hasExpandableVersions(range: RangeAgg, view: BreakdownView): boolean {
	if (view === 'tool') {
		for (const buckets of range.toolVersionCalls.values()) {
			if (isExpandableVersionBuckets(buckets, true)) return true;
		}
		return false;
	}
	if (view === 'skill') {
		for (const buckets of range.skillVersionCalls.values()) {
			if (isExpandableVersionBuckets(buckets, false)) return true;
		}
		return false;
	}
	return false;
}

/** 能力表显示行数（含展开的版本子行），用于翻页/视口键判定。 */
function abilityDisplayRowCount(
	range: RangeAgg,
	view: 'tool' | 'skill',
	expanded: boolean,
): number {
	if (view === 'tool') {
		let count = range.toolCalls.size;
		if (expanded) {
			for (const buckets of range.toolVersionCalls.values()) {
				if (isExpandableVersionBuckets(buckets, true)) count += buckets.size;
			}
		}
		return count;
	}
	let count = range.skillCalls.size;
	if (expanded) {
		for (const buckets of range.skillVersionCalls.values()) {
			if (isExpandableVersionBuckets(buckets, false)) count += buckets.size;
		}
	}
	return count;
}

/** 把排序后的能力行摊平成显示行：折叠 `+ name`，展开 `- name` + 缩进 `@version` 子行。 */
function buildAbilityDisplayRows(
	sorted: Array<{ key: string; value: number }>,
	opts: AbilityTableOptions,
	versionBasis: Map<string, Map<VersionKey, number>>,
	isTool: boolean,
): AbilityDisplayRow[] {
	const expanded = opts.expanded === true;
	const firstDay = opts.versionFirstDay ?? EMPTY_VERSION_FIRST_DAY;
	const out: AbilityDisplayRow[] = [];
	for (const r of sorted) {
		const expandable = isExpandableVersionBuckets(versionBasis.get(r.key), isTool);
		const prefix = expandable ? (expanded ? '- ' : '+ ') : '';
		out.push({ key: r.key, label: `${prefix}${r.key}` });
		if (expandable && expanded) {
			for (const e of sortedVersionEntries(
				versionBasis.get(r.key),
				opts.ascending,
				r.key,
				firstDay,
			)) {
				out.push({ key: r.key, version: e.version, label: `  @${e.version}` });
			}
		}
	}
	return out;
}

/** 表尾：当前窗口 / 总条目 / 排序口径与方向 / share 的分母。 */
function abilityTableFooter(
	offset: number,
	shown: number,
	total: number,
	basis: 'calls' | 'sess',
	ascending: boolean,
	shareOf: number,
	shareUnit: string,
	pageSize: number,
): string {
	const window = `rows ${offset + 1}-${offset + shown} of ${total}`;
	const scroll = total > pageSize ? ' · PgUp/PgDn scroll' : '';
	// share 的分母必须与口径同源：`calls` 用调用总数，`sess` 只能用「用过这类能力的会话数」。
	// 若 `sess` 也用窗口内全部会话，会被大量零调用的短会话稀释成个位数百分比。
	return dim(
		`  ${window} · sort: ${basis} ${ascending ? 'asc' : 'desc'} · share of ${formatCount(shareOf)} ${shareUnit}${scroll}`,
	);
}

function renderToolTable(
	range: RangeAgg,
	mode: MeasurementMode,
	toolFirstDay: Map<ToolKey, string>,
	windowDays: number,
	opts: AbilityTableOptions,
): AbilityTableResult {
	// 两列始终同时展示：metric 只决定排序与 share 的分母，不再复用一个列名。
	// （否则 `sess` 口径下会出现两个都叫 sess 的列，直接歧义。）
	const byCalls = mode === 'calls';
	const sortBasis = byCalls ? range.toolCalls : range.toolSessions;
	const shareTotal = byCalls ? range.totalCalls : range.sessionsWithToolCalls;
	const shareUnit = byCalls ? 'calls' : 'tool sessions';
	const sorted = opts.ascending
		? sortMapByValueAsc(sortBasis, toolFirstDay)
		: sortMapByValueDesc(sortBasis);
	const versionBasis = byCalls ? range.toolVersionCalls : range.toolVersionSessions;
	const displayRows = buildAbilityDisplayRows(sorted, opts, versionBasis, true);
	const maxOffset = Math.max(0, displayRows.length - opts.pageSize);
	const offset = Math.min(maxOffset, Math.max(0, opts.offset));
	const rows = displayRows.slice(offset, offset + opts.pageSize);
	const versionFirstDay = opts.versionFirstDay ?? EMPTY_VERSION_FIRST_DAY;

	const callsWidth = 8;
	const sessWidth = 6;
	const errWidth = 5;
	const shareWidth = 6;
	const firstWidth = 5;
	const toolWidth = Math.min(
		26,
		Math.max(visibleWidth('tool'), ...rows.map((r) => visibleWidth(r.label))),
	);

	const lines: string[] = [];
	lines.push(
		`${padRightW('tool', toolWidth)}  ${padLeftW('calls', callsWidth)}  ${padLeftW('sess', sessWidth)}  ${padLeftW('err%', errWidth)}  ${padLeftW('share', shareWidth)}  ${padLeftW('first', firstWidth)}`,
	);
	lines.push(
		`${'-'.repeat(toolWidth)}  ${'-'.repeat(callsWidth)}  ${'-'.repeat(sessWidth)}  ${'-'.repeat(errWidth)}  ${'-'.repeat(shareWidth)}  ${'-'.repeat(firstWidth)}`,
	);

	const emitRow = (
		label: string,
		calls: number,
		sessions: number,
		errors: number,
		firstDay: string | undefined,
	): void => {
		const errPct = calls > 0 ? `${Math.round((errors / calls) * 100)}%` : '-';
		const shareValue = byCalls ? calls : sessions;
		const share = shareTotal > 0 ? `${Math.round((shareValue / shareTotal) * 100)}%` : '0%';
		lines.push(
			`${padRightW(truncateToWidth(label, toolWidth), toolWidth)}  ${padLeftW(formatCount(calls), callsWidth)}  ${padLeftW(formatCount(sessions), sessWidth)}  ${padLeftW(errPct, errWidth)}  ${padLeftW(share, shareWidth)}  ${padLeftW(formatFirstSeen(firstDay, range.days[0].date, windowDays), firstWidth)}`,
		);
	};

	for (const r of rows) {
		if (r.version === undefined) {
			emitRow(
				r.label,
				range.toolCalls.get(r.key) ?? 0,
				range.toolSessions.get(r.key) ?? 0,
				range.toolErrors.get(r.key) ?? 0,
				toolFirstDay.get(r.key),
			);
		} else {
			const version = r.version;
			emitRow(
				r.label,
				range.toolVersionCalls.get(r.key)?.get(version) ?? 0,
				range.toolVersionSessions.get(r.key)?.get(version) ?? 0,
				range.toolVersionErrors.get(r.key)?.get(version) ?? 0,
				versionFirstDay.get(versionBucketKey(r.key, version)),
			);
		}
	}

	if (sorted.length === 0) {
		lines.push(dim('(no tool calls in this window)'));
	} else {
		lines.push(
			abilityTableFooter(
				offset,
				rows.length,
				displayRows.length,
				byCalls ? 'calls' : 'sess',
				opts.ascending,
				shareTotal,
				shareUnit,
				opts.pageSize,
			),
		);
	}

	return { lines, offset };
}

function renderSkillTable(
	range: RangeAgg,
	mode: MeasurementMode,
	skillFirstDay: Map<SkillKey, string>,
	windowDays: number,
	opts: AbilityTableOptions,
): AbilityTableResult {
	// 与 tool 表同形：calls / sess 两列常驻，metric 只决定排序与 share 分母
	const byCalls = mode === 'calls';
	const sortBasis = byCalls ? range.skillCalls : range.skillSessions;
	const shareTotal = byCalls ? range.totalSkillCalls : range.sessionsWithSkill;
	const shareUnit = byCalls ? 'skill activations' : 'skill sessions';
	const sorted = opts.ascending
		? sortMapByValueAsc(sortBasis, skillFirstDay)
		: sortMapByValueDesc(sortBasis);
	const versionBasis = byCalls ? range.skillVersionCalls : range.skillVersionSessions;
	const displayRows = buildAbilityDisplayRows(sorted, opts, versionBasis, false);
	const maxOffset = Math.max(0, displayRows.length - opts.pageSize);
	const offset = Math.min(maxOffset, Math.max(0, opts.offset));
	const rows = displayRows.slice(offset, offset + opts.pageSize);
	const versionFirstDay = opts.versionFirstDay ?? EMPTY_VERSION_FIRST_DAY;

	const callsWidth = 8;
	const sessWidth = 6;
	const sourceWidth = 20;
	const shareWidth = 6;
	const firstWidth = 5;
	const skillWidth = Math.min(
		24,
		Math.max(visibleWidth('skill'), ...rows.map((r) => visibleWidth(r.label))),
	);

	const lines: string[] = [];
	lines.push(
		`${padRightW('skill', skillWidth)}  ${padLeftW('calls', callsWidth)}  ${padLeftW('sess', sessWidth)}  ${padRightW('source', sourceWidth)}  ${padLeftW('share', shareWidth)}  ${padLeftW('first', firstWidth)}`,
	);
	lines.push(
		`${'-'.repeat(skillWidth)}  ${'-'.repeat(callsWidth)}  ${'-'.repeat(sessWidth)}  ${'-'.repeat(sourceWidth)}  ${'-'.repeat(shareWidth)}  ${'-'.repeat(firstWidth)}`,
	);

	const emitRow = (
		label: string,
		calls: number,
		sessions: number,
		source: string,
		firstDay: string | undefined,
	): void => {
		const shareValue = byCalls ? calls : sessions;
		const share = shareTotal > 0 ? `${Math.round((shareValue / shareTotal) * 100)}%` : '0%';
		lines.push(
			`${padRightW(truncateToWidth(label, skillWidth), skillWidth)}  ${padLeftW(formatCount(calls), callsWidth)}  ${padLeftW(formatCount(sessions), sessWidth)}  ${padRightW(truncateToWidth(source, sourceWidth), sourceWidth)}  ${padLeftW(share, shareWidth)}  ${padLeftW(formatFirstSeen(firstDay, range.days[0].date, windowDays), firstWidth)}`,
		);
	};

	for (const r of rows) {
		const source = formatSkillSources(range.skillSources.get(r.key));
		if (r.version === undefined) {
			emitRow(
				r.label,
				range.skillCalls.get(r.key) ?? 0,
				range.skillSessions.get(r.key) ?? 0,
				source,
				skillFirstDay.get(r.key),
			);
		} else {
			const version = r.version;
			emitRow(
				r.label,
				range.skillVersionCalls.get(r.key)?.get(version) ?? 0,
				range.skillVersionSessions.get(r.key)?.get(version) ?? 0,
				source,
				versionFirstDay.get(versionBucketKey(r.key, version)),
			);
		}
	}

	if (sorted.length === 0) {
		lines.push(dim('(no skill activations in this window)'));
	} else {
		lines.push(
			abilityTableFooter(
				offset,
				rows.length,
				displayRows.length,
				byCalls ? 'calls' : 'sess',
				opts.ascending,
				shareTotal,
				shareUnit,
				opts.pageSize,
			),
		);
	}

	return { lines, offset };
}

/** 图例标题：侧栏与窄屏回退两处共用，避免窄屏落到 `Time of day:` 的错显。 */
function legendTitleFor(view: BreakdownView): string {
	if (view === 'model') return 'Top models (30d palette):';
	if (view === 'cwd') return 'Top directories (30d palette):';
	if (view === 'tool') return 'Top tools (30d palette):';
	if (view === 'skill') return 'Top skills (30d palette):';
	return 'Time of day:';
}

/**
 * 日历描述里的量纲名。
 *
 * 能力视图的亮度不全是“会话总数”：`calls` 是调用次数，`sess` 是“当日用过该能力的
 * 会话数”。若一律写 `sessions/day`，会和摘要行的“全部会话数”同词不同量。
 */
function graphKindLabel(view: BreakdownView, kind: MeasurementMode): string {
	if (view === 'skill' && kind === 'calls') return 'skill activations';
	if ((view === 'tool' || view === 'skill') && kind === 'sessions') return `${view} sessions`;
	return kind;
}

/**
 * 被拒成本提示行（`! 已忽略 1 条不合理的成本记录：$999999.00（会话 01a2605e-…）`）。
 *
 * 金额失真比少算更危险：一条脏数据能把总额拉高 6 个数量级，所以拒掉之后
 * 必须在面板上明说，并给出会话 id 让用户能定位到具体会话。
 */
function costRejectedNotice(range: RangeAgg): string | null {
	if (range.costRejected <= 0) return null;
	const sessions = [...range.costRejectedSessions.entries()].sort((a, b) => b[1] - a[1]);
	const shown = sessions
		.slice(0, 2)
		.map(([id, max]) => `${formatUsd(max)}（会话 ${id}）`)
		.join('、');
	const more = sessions.length > 2 ? ` 等 ${sessions.length} 个会话` : '';
	return `! 已忽略 ${formatCount(range.costRejected)} 条不合理的成本记录：${shown}${more}`;
}

function rangeSummary(
	range: RangeAgg,
	days: number,
	mode: MeasurementMode,
	view: BreakdownView = 'model',
): string {
	const avg = range.sessions > 0 ? range.totalCost / range.sessions : 0;
	const costPart =
		range.totalCost > 0
			? `${formatUsd(range.totalCost)} · avg ${formatUsd(avg)}/session`
			: `$0.0000`;

	if (mode === 'calls') {
		// 能力视图的 calls 口径不是工具总数：skill 视图看的是技能激活数。
		const [total, label] =
			view === 'skill'
				? [range.totalSkillCalls, 'skill activations']
				: [range.totalCalls, 'tool calls'];
		return `Last ${days} days: ${formatCount(range.sessions)} sessions · ${formatCount(total)} ${label} · ${costPart}`;
	}
	if (mode === 'tokens') {
		return `Last ${days} days: ${formatCount(range.sessions)} sessions · ${formatCount(range.totalTokens)} tokens · ${costPart}`;
	}
	if (mode === 'messages') {
		return `Last ${days} days: ${formatCount(range.sessions)} sessions · ${formatCount(range.totalMessages)} messages · ${costPart}`;
	}
	return `Last ${days} days: ${formatCount(range.sessions)} sessions · ${costPart}`;
}

/**
 * 把已解析的会话聚合成三个窗口的看板数据（纯计算，不碰文件系统）。
 *
 * 导出供单测直接构造数据 —— 测试不该为了验证聚合或渲染而去造真实会话目录。
 */
export function aggregateSessions(
	sessions: ParsedSession[],
	now: Date,
	/**
	 * 扫描阶段的事实（扫描了多少文件、成功解析了多少）。**必填**：这里不给默认值——
	 * 漏传时元数据会静默声称「扫了 N 个、全部解析成功」，而 `run-meta.json` 正是用来
	 * 判断数据完整性的那一项（ADR-0104 D5）。生产入口 `computeBreakdown` 传真实计数。
	 */
	scanStats: { filesScanned: number; sessionsParsed: number },
): BreakdownData {
	const ranges = new Map<number, RangeAgg>();
	for (const d of RANGE_DAYS) ranges.set(d, buildRangeAgg(d, now));

	/** 全局（扫描窗口内）每个工具最早出现的本地日 key */
	const toolFirstDay = new Map<ToolKey, string>();
	/** 同上，技能维度 */
	const skillFirstDay = new Map<SkillKey, string>();
	/** 按版本桶的首见（键 = versionBucketKey） */
	const toolVersionFirstDay = new Map<string, string>();
	const skillVersionFirstDay = new Map<string, string>();

	const trackFirst = (m: Map<string, string>, key: string, day: string): void => {
		const seen = m.get(key);
		if (!seen || day < seen) m.set(key, day);
	};

	for (const session of sessions) {
		for (const tool of session.toolCalls.keys()) {
			trackFirst(toolFirstDay, tool, session.dayKeyLocal);
		}
		for (const [tool, byVer] of session.toolVersionCalls) {
			for (const version of byVer.keys()) {
				trackFirst(
					toolVersionFirstDay,
					versionBucketKey(tool, version),
					session.dayKeyLocal,
				);
			}
		}
		for (const skill of session.skillCalls.keys()) {
			trackFirst(skillFirstDay, skill, session.dayKeyLocal);
		}
		for (const [skill, byVer] of session.skillVersionCalls) {
			for (const version of byVer.keys()) {
				trackFirst(
					skillVersionFirstDay,
					versionBucketKey(skill, version),
					session.dayKeyLocal,
				);
			}
		}

		const sessionDay = localMidnight(session.startedAt);
		for (const d of RANGE_DAYS) {
			const range = ranges.get(d)!;
			const start = range.days[0].date;
			const end = range.days[range.days.length - 1].date;
			if (sessionDay < start || sessionDay > end) continue;
			addSessionToRange(range, session);
		}
	}

	const palette = choosePaletteFromLast30Days(ranges.get(30)!, 4);
	const cwdPalette = chooseCwdPaletteFromLast30Days(ranges.get(30)!, 4);
	const dowPalette = buildDowPalette();
	const todPalette = buildTodPalette();
	const toolPalette = chooseToolPaletteFromLast30Days(ranges.get(30)!, 4);
	const skillPalette = chooseSkillPaletteFromLast30Days(ranges.get(30)!, 4);
	return {
		generatedAt: now,
		scanStats,
		ranges,
		toolFirstDay,
		skillFirstDay,
		toolVersionFirstDay,
		skillVersionFirstDay,
		palette,
		cwdPalette,
		dowPalette,
		todPalette,
		toolPalette,
		skillPalette,
	};
}

async function computeBreakdown(
	signal?: AbortSignal,
	onProgress?: (update: Partial<BreakdownProgressState>) => void,
): Promise<BreakdownData> {
	const now = new Date();
	const range90Start = buildRangeAgg(90, now).days[0].date;

	onProgress?.({
		phase: 'scan',
		foundFiles: 0,
		parsedFiles: 0,
		totalFiles: 0,
		currentFile: undefined,
	});

	const candidates = await walkSessionFiles(SESSION_ROOT, range90Start, signal, (found) => {
		onProgress?.({ phase: 'scan', foundFiles: found });
	});

	const totalFiles = candidates.length;
	onProgress?.({
		phase: 'parse',
		foundFiles: totalFiles,
		totalFiles,
		parsedFiles: 0,
		currentFile: totalFiles > 0 ? path.basename(candidates[0]!) : undefined,
	});

	let parsedFiles = 0;
	const sessions: ParsedSession[] = [];
	for (const filePath of candidates) {
		if (signal?.aborted) break;
		parsedFiles += 1;
		onProgress?.({
			phase: 'parse',
			parsedFiles,
			totalFiles,
			currentFile: path.basename(filePath),
		});

		const session = await parseSessionFile(filePath, signal);
		if (session) sessions.push(session);
	}

	onProgress?.({ phase: 'finalize', currentFile: undefined });

	return aggregateSessions(sessions, now, {
		filesScanned: totalFiles,
		sessionsParsed: sessions.length,
	});
}

/** 导出触发：由外部注入 IO 能力（组件本身不碰文件系统，单测可注入假实现）。 */
export interface BreakdownComponentOptions {
	onExport?: () => Promise<{ dir: string }>;
}

/** 导出供单测直接调用 `render(width)`（不需要真 TUI）。 */
export class BreakdownComponent implements Component {
	/**
	 * 全屏视口（`tuiMode: fullscreen`，默认）会把视口键（PgUp/PgDn、ctrl+↑/↓、ctrl+home/end）
	 * 拿去滚 transcript，只有声明这个能力才会转给本组件——能力表翻页依赖它。
	 *
	 * 必须是**按视图生效的 getter**，不能写成无条件 `true`：本组件挂在 editor slot 并持有焦点
	 * （`showTopExtensionDialog` → `setFocus`），声明后 `TuiAltScreen` 会把这些键全部转进来，
	 * 而 model/cwd/dow/tod 四个视图没有翻页需求、收到后什么也不做——等于面板打开期间把
	 * transcript 的翻页/跳转键变成死键。`Editor` 对同一能力也是条件 getter（autocomplete
	 * 打开时才捕获）。
	 */
	get capturesViewportInput(): boolean {
		const range = this.data.ranges.get(RANGE_DAYS[this.rangeIndex])!;
		const count =
			this.view === 'tool' || this.view === 'skill'
				? abilityDisplayRowCount(range, this.view, this.versionsExpanded)
				: 0;
		return count > this.pageRows();
	}

	private data: BreakdownData;
	private tui: TUI;
	private onDone: () => void;
	private rangeIndex = 1; // default 30d
	private measurement: MeasurementMode = 'sessions';
	private view: BreakdownView = 'model';
	/** 能力视图表格的排序方向：false = 多到少（默认），true = 少到多。 */
	private sortAscending = false;
	/** 版本维度展开态（ADR-0165 D5）：全局开关，tool / skill 视图共用；默认折叠。 */
	private versionsExpanded = false;
	/** 能力视图表格的窗口起点；render 里回写夹取后的真实值。 */
	private tableOffset = 0;
	private cachedWidth?: number;
	private cachedHeight?: number;
	private cachedLines?: string[];

	private pageRows(): number {
		return Math.max(1, Math.min(ABILITY_TABLE_ROWS, (this.tui.terminal?.rows ?? 40) - 12));
	}
	private readonly onExport?: () => Promise<{ dir: string }>;
	/** 导出状态行文本：`null` = 未导出过（成功与失败共用一行，失败时文本自带前缀）。 */
	private exportNotice: string | null = null;
	private exporting = false;

	constructor(
		data: BreakdownData,
		tui: TUI,
		onDone: () => void,
		options: BreakdownComponentOptions = {},
	) {
		this.data = data;
		this.tui = tui;
		this.onDone = onDone;
		this.onExport = options.onExport;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	handleInput(data: string): void {
		if (
			matchesKey(data, Key.escape) ||
			matchesKey(data, Key.ctrl('c')) ||
			data.toLowerCase() === 'q'
		) {
			this.onDone();
			return;
		}

		if (this.onExport && data.toLowerCase() === 'e') {
			void this.exportSnapshot();
			return;
		}

		if (
			matchesKey(data, Key.tab) ||
			matchesKey(data, Key.shift('tab')) ||
			data.toLowerCase() === 't'
		) {
			const dir = matchesKey(data, Key.shift('tab')) ? -1 : 1;
			this.measurement = nextMeasurement(this.view, this.measurement, dir);
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		const abilityView = this.view === 'tool' || this.view === 'skill';

		// 空格：展开/收起版本子行（ADR-0165 D5）。tool / skill 共用同一开关；
		// 非能力视图或无多版本行时不产生变化。
		if (abilityView && (data === ' ' || matchesKey(data, Key.space))) {
			const range = this.data.ranges.get(RANGE_DAYS[this.rangeIndex])!;
			if (hasExpandableVersions(range, this.view)) {
				this.versionsExpanded = !this.versionsExpanded;
				this.tableOffset = 0;
				this.invalidate();
				this.tui.requestRender();
			}
			return;
		}

		// 排序方向：只对能力视图生效（它们才有可能是长列表）。
		if (abilityView && data.toLowerCase() === 's') {
			this.sortAscending = !this.sortAscending;
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		if (
			this.capturesViewportInput &&
			(matchesKey(data, Key.pageDown) || matchesKey(data, Key.pageUp))
		) {
			// 只做位移，不回读总数：条目数只有 render 后才知道，这里回读会依赖「先渲染过」这个
			// 隐式前提（首按键就失效）。越界由 render 夹取，并把真实值写回。
			const dir = matchesKey(data, Key.pageUp) ? -1 : 1;
			this.tableOffset = Math.max(0, this.tableOffset + dir * this.pageRows());
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		const prev = () => {
			this.rangeIndex = (this.rangeIndex + RANGE_DAYS.length - 1) % RANGE_DAYS.length;
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
		};
		const next = () => {
			this.rangeIndex = (this.rangeIndex + 1) % RANGE_DAYS.length;
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
		};

		if (matchesKey(data, Key.left) || data.toLowerCase() === 'h') prev();
		if (matchesKey(data, Key.right) || data.toLowerCase() === 'l') next();

		if (
			matchesKey(data, Key.up) ||
			matchesKey(data, Key.down) ||
			data.toLowerCase() === 'j' ||
			data.toLowerCase() === 'k'
		) {
			const dir = matchesKey(data, Key.up) || data.toLowerCase() === 'k' ? -1 : 1;
			// 不能叫 next：会和上面的「下一个范围」助手同名遮蔽
			const nav = nextView(this.view, dir, this.measurement);
			this.view = nav.view;
			this.measurement = nav.measurement;
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		// 数字直达范围：同样要回到表格首页（窗口变了，旧偏移无意义）。
		const jumpToRange = (idx: number) => {
			this.rangeIndex = idx;
			this.tableOffset = 0;
			this.invalidate();
			this.tui.requestRender();
		};
		if (data === '1') jumpToRange(0);
		if (data === '2') jumpToRange(1);
		if (data === '3') jumpToRange(2);
	}

	/**
	 * 导出当前运行的全量快照。
	 *
	 * 重入保护是必须的：导出含文件 IO，连按 `e` 会并发写出同一秒目录；而「同一时刻
	 * 同一份数据」本来就该是一个快照，不是两个。
	 */
	private async exportSnapshot(): Promise<void> {
		if (!this.onExport || this.exporting) return;
		this.exporting = true;
		this.exportNotice = null;
		this.invalidate();
		this.tui.requestRender();
		try {
			const { dir } = await this.onExport();
			this.exportNotice = `exported → ${dir}`;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.error('failed to export analytics snapshot', err);
			this.exportNotice = `export failed: ${message}`;
		} finally {
			this.exporting = false;
			this.invalidate();
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const height = this.tui.terminal?.rows ?? 40;
		if (this.cachedWidth === width && this.cachedHeight === height && this.cachedLines)
			return this.cachedLines;
		const compact = height < 30;

		const selectedDays = RANGE_DAYS[this.rangeIndex];
		const range = this.data.ranges.get(selectedDays)!;
		const metric = graphMetricForRange(range, this.measurement, this.view);

		const tab = (days: number, idx: number): string => {
			const selected = idx === this.rangeIndex;
			const label = `${days}d`;
			return selected ? bold(`[${label}]`) : dim(` ${label} `);
		};

		const metricTab = (mode: MeasurementMode, label: string): string => {
			const selected = mode === this.measurement;
			return selected ? bold(`[${label}]`) : dim(` ${label} `);
		};

		const viewTab = (v: BreakdownView, label: string): string => {
			const selected = v === this.view;
			return selected ? bold(`[${label}]`) : dim(` ${label} `);
		};

		const titleLine = bold(topBorder('── Session breakdown ', width));
		const metricTabs = metricsForView(this.view)
			.map((m) => metricTab(m, METRIC_LABELS[m]))
			.join('');
		const viewTabs = VIEWS.map((v) => viewTab(v, v)).join('');
		const tabsLine =
			`  ${tab(7, 0)}${tab(30, 1)}${tab(90, 2)}  ` + `${metricTabs}  ${viewTabs}`;

		// Choose colors and legend based on current view
		let activeColorMap: Map<string, RGB>;
		let activeOtherColor: RGB = { r: 160, g: 160, b: 160 };
		const legendItems: string[] = [];

		if (this.view === 'model') {
			activeColorMap = this.data.palette.modelColors;
			activeOtherColor = this.data.palette.otherColor;
			for (const mk of this.data.palette.orderedModels) {
				const c = activeColorMap.get(mk);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${displayModelName(mk)}`);
			}
			legendItems.push(`${ansiFg(activeOtherColor, '█')} other`);
		} else if (this.view === 'cwd') {
			activeColorMap = this.data.cwdPalette.cwdColors;
			activeOtherColor = this.data.cwdPalette.otherColor;
			for (const cwd of this.data.cwdPalette.orderedCwds) {
				const c = activeColorMap.get(cwd);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${abbreviatePath(cwd, 30)}`);
			}
			legendItems.push(`${ansiFg(activeOtherColor, '█')} other`);
		} else if (this.view === 'dow') {
			activeColorMap = this.data.dowPalette.dowColors;
			for (const dow of this.data.dowPalette.orderedDows) {
				const c = activeColorMap.get(dow);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${dow}`);
			}
		} else if (this.view === 'tool') {
			activeColorMap = this.data.toolPalette.toolColors;
			activeOtherColor = this.data.toolPalette.otherColor;
			for (const tool of this.data.toolPalette.orderedTools) {
				const c = activeColorMap.get(tool);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${tool}`);
			}
			legendItems.push(`${ansiFg(activeOtherColor, '█')} other`);
		} else if (this.view === 'skill') {
			activeColorMap = this.data.skillPalette.skillColors;
			activeOtherColor = this.data.skillPalette.otherColor;
			for (const skill of this.data.skillPalette.orderedSkills) {
				const c = activeColorMap.get(skill);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${skill}`);
			}
			legendItems.push(`${ansiFg(activeOtherColor, '█')} other`);
		} else {
			activeColorMap = this.data.todPalette.todColors;
			for (const tod of this.data.todPalette.orderedTods) {
				const c = activeColorMap.get(tod);
				if (c) legendItems.push(`${ansiFg(c, '█')} ${todBucketLabel(tod)}`);
			}
		}

		const kindLabel = graphKindLabel(this.view, metric.kind);
		const graphDescriptor =
			this.view === 'dow' ? `share of ${metric.kind} by weekday` : `${kindLabel}/day`;
		// 退化/脏数据都必须明说，不能静默给一个看起来没问题的数字。
		// 被拒成本排在最前：它直接影响金额，而 compact 窄屏只会展示第一条。
		const degradationLines: string[] = [];
		const rejectedNotice = costRejectedNotice(range);
		if (rejectedNotice) degradationLines.push(dim(rejectedNotice));
		if (this.view === 'skill') {
			if (range.skillReadsUnverified > 0) {
				degradationLines.push(
					dim(`${range.skillReadsUnverified} 次技能文件读取无法校验（marker-only）`),
				);
			}
			if (range.skillReadsUnmatched > 0) {
				const otherCopy =
					range.skillReadsOtherCopy > 0
						? `，其中 ${range.skillReadsOtherCopy} 次为同名技能的其他副本`
						: '';
				degradationLines.push(
					dim(
						`${range.skillReadsUnmatched} 次技能文件读取未登记于目录清单${otherCopy}（未计入）`,
					),
				);
			}
		}
		const summary =
			rangeSummary(range, selectedDays, metric.kind, this.view) +
			dim(`   (graph: ${graphDescriptor})`);

		let graphLines: string[];
		if (this.view === 'dow') {
			graphLines = renderDowDistributionLines(
				range,
				this.measurement,
				this.data.dowPalette.dowColors,
				width,
			);
		} else {
			const maxScale = selectedDays === 7 ? 4 : selectedDays === 30 ? 3 : 2;
			const weeks = weeksForRange(range);
			const leftMargin = 4; // "Mon " (or 4 spaces)
			const gap = 1;
			const graphArea = Math.max(1, width - leftMargin);
			// Each week column uses: cellWidth + gap. Last column also gets gap (fine; we truncate anyway).
			const idealCellWidth = Math.floor((graphArea + gap) / Math.max(1, weeks)) - gap;
			const cellWidth = Math.min(maxScale, Math.max(1, idealCellWidth));

			graphLines = renderGraphLines(
				range,
				activeColorMap,
				activeOtherColor,
				this.measurement,
				{ cellWidth, gap },
				this.view,
			);
		}
		// 表格按视图分发。用 `Record<BreakdownView, …>` 而不是 switch/嵌套三元：
		// 类型系统保证每个视图都有分派项，既不会漏也不会引入不可能的 default 分支。
		type TableRender = { lines: string[]; offset?: number };
		const tableRenderers: Record<BreakdownView, () => TableRender> = {
			model: () => ({ lines: renderModelTable(range, metric.kind, 8) }),
			cwd: () => ({ lines: renderCwdTable(range, metric.kind, 8) }),
			dow: () => ({ lines: renderDowTable(range, metric.kind) }),
			tod: () => ({ lines: renderTodTable(range, metric.kind) }),
			tool: () =>
				renderToolTable(range, this.measurement, this.data.toolFirstDay, selectedDays, {
					offset: this.tableOffset,
					ascending: this.sortAscending,
					pageSize: this.pageRows(),
					expanded: this.versionsExpanded,
					versionFirstDay: this.data.toolVersionFirstDay,
				}),
			skill: () =>
				renderSkillTable(range, this.measurement, this.data.skillFirstDay, selectedDays, {
					offset: this.tableOffset,
					ascending: this.sortAscending,
					pageSize: this.pageRows(),
					expanded: this.versionsExpanded,
					versionFirstDay: this.data.skillVersionFirstDay,
				}),
		};
		const table = tableRenderers[this.view]();
		const tableLines = table.lines;
		// 切窗口/切口径后条目数会变少，把夹取后的真实值回写，避免下次翻页从无效位置开始。
		this.tableOffset = table.offset ?? 0;

		const lines: string[] = [];
		lines.push(truncateToWidth(titleLine, width));
		lines.push(truncateToWidth(tabsLine, width));
		const abilityView = this.view === 'tool' || this.view === 'skill';
		const exportHint = this.onExport ? ' · e export' : '';
		const canPage = this.capturesViewportInput;
		// 版本维度展开提示：只在当前窗口真有可展开的多版本行时提示（否则空格按了没反应）
		const expandHint =
			abilityView && hasExpandableVersions(range, this.view)
				? ` · space ${this.versionsExpanded ? '收起' : '展开'}`
				: '';
		const hint = abilityView
			? `←/→ range · ↑/↓ view · tab metric · s sort${expandHint}${canPage ? ' · PgUp/PgDn scroll' : ''}${exportHint} · q to close`
			: `←/→ range · ↑/↓ view · tab metric${exportHint} · q to close`;
		const shortHint = abilityView
			? `Esc 返回${expandHint}${canPage ? ' · PgUp/PgDn 翻页' : ''} · Tab 口径${exportHint}`
			: `Esc 返回 · ↑/↓ 视图 · Tab 口径${exportHint}`;
		lines.push(truncateToWidth(dim(compact ? shortHint : hint), width));
		if (this.exporting) {
			lines.push(truncateToWidth(dim('  exporting snapshot…'), width));
		} else if (this.exportNotice) {
			lines.push(truncateToWidth(dim(`  ${this.exportNotice}`), width));
		}
		if (compact && abilityView) {
			// On short screens, devote the viewport to the table and preserve its page indicator.
			if (height >= 16) lines.push(truncateToWidth(summary, width));
			if (height >= 22 && width >= 72)
				lines.push(truncateToWidth(dim(legendTitleFor(this.view)), width));
			if (degradationLines[0] && height >= 16)
				lines.push(truncateToWidth(degradationLines[0], width));
			const body = height < 16 ? tableLines.filter((_, i) => i !== 1) : tableLines;
			this.cachedWidth = width;
			this.cachedHeight = height;
			this.cachedLines = [...lines, ...body.map((line) => truncateToWidth(line, width))];
			return this.cachedLines;
		}
		lines.push('');
		lines.push(truncateToWidth(summary, width));
		for (const degradation of degradationLines) {
			lines.push(truncateToWidth(degradation, width));
		}
		lines.push('');

		if (this.view === 'dow') {
			for (const gl of graphLines) lines.push(truncateToWidth(gl, width));
		} else {
			// Render legend on the RIGHT of the graph if there is space.
			const graphWidth = Math.max(0, ...graphLines.map((l) => visibleWidth(l)));
			const sep = 2;
			const legendWidth = width - graphWidth - sep;
			const showSideLegend = legendWidth >= 22;

			if (showSideLegend) {
				const legendBlock: string[] = [];
				legendBlock.push(dim(legendTitleFor(this.view)));
				legendBlock.push(...legendItems);
				// Fit into 7 rows (same as graph). If too many, show a final "+N more" line.
				const maxLegendRows = graphLines.length;
				let legendLines = legendBlock.slice(0, maxLegendRows);
				if (legendBlock.length > maxLegendRows) {
					const remaining = legendBlock.length - (maxLegendRows - 1);
					legendLines = [
						...legendBlock.slice(0, maxLegendRows - 1),
						dim(`+${remaining} more`),
					];
				}
				while (legendLines.length < graphLines.length) legendLines.push('');

				const padRightAnsi = (s: string, target: number): string => {
					const w = visibleWidth(s);
					return w >= target ? s : s + ' '.repeat(target - w);
				};

				for (let i = 0; i < graphLines.length; i++) {
					const left = padRightAnsi(graphLines[i] ?? '', graphWidth);
					const right = truncateToWidth(legendLines[i] ?? '', Math.max(0, legendWidth));
					lines.push(truncateToWidth(left + ' '.repeat(sep) + right, width));
				}
			} else {
				// Fallback: graph only (legend will be shown below).
				for (const gl of graphLines) lines.push(truncateToWidth(gl, width));
				lines.push('');
				// Compact legend below, left-aligned.
				lines.push(truncateToWidth(dim(legendTitleFor(this.view)), width));
				for (const it of legendItems) lines.push(truncateToWidth(it, width));
			}
		}

		lines.push('');
		for (const tl of tableLines) lines.push(truncateToWidth(tl, width));

		// Ensure no overly long lines (truncateToWidth already), but keep at least 1 line.
		this.cachedWidth = width;
		this.cachedHeight = height;
		this.cachedLines = lines.map((l) =>
			visibleWidth(l) > width ? truncateToWidth(l, width) : l,
		);
		return this.cachedLines;
	}
}

/** 读文件为字符串；失败返回 null（版本解析降级用，不抛）。 */
function readFileSafe(filePath: string): string | null {
	try {
		return readFileSync(filePath, 'utf8');
	} catch {
		return null;
	}
}

/**
 * 写入会话内版本快照（ADR-0165 D2）。
 *
 * `session_start`（含 `/reload`、`pi -c` 恢复）触发；与当前分支最近一条快照相同时不追加
 * （版本未变的重载不产生冗余条目）。解析失败、append 失败都只告警，绝不影响会话启动/继续。
 * 入参收窄为实际用到的三个能力 + 分支条目，便于单测注入假实现。
 */
export function writeVersionSnapshotIfChanged(
	pi: Pick<ExtensionAPI, 'getAllTools' | 'getCommands' | 'appendEntry'>,
	branchEntries: readonly unknown[],
): void {
	let snapshot: VersionSnapshotData;
	try {
		snapshot = resolveVersionSnapshot(pi.getAllTools(), pi.getCommands(), readFileSafe);
	} catch (err) {
		log.warn('Version snapshot resolution failed | %s', String(err));
		return;
	}

	const unknownTools = Object.entries(snapshot.tools)
		.filter(([, meta]) => meta.version === UNKNOWN_VERSION)
		.map(([name]) => name);
	const unknownSkills = Object.entries(snapshot.skills)
		.filter(([, meta]) => meta.version === UNKNOWN_VERSION)
		.map(([name]) => name);
	if (unknownTools.length > 0 || unknownSkills.length > 0) {
		log.warn(
			'Version snapshot has unknown versions | tools=%s skills=%s',
			unknownTools.join(',') || '-',
			unknownSkills.join(',') || '-',
		);
	}

	let last: unknown = null;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i] as {
			type?: unknown;
			customType?: unknown;
			data?: unknown;
		};
		if (entry?.type === 'custom' && entry?.customType === VERSION_SNAPSHOT_TYPE) {
			last = entry.data;
			break;
		}
	}
	// 键序由 resolveVersionSnapshot 排序保证稳定，JSON 相等即内容相等
	if (last !== null && JSON.stringify(last) === JSON.stringify(snapshot)) return;

	try {
		pi.appendEntry(VERSION_SNAPSHOT_TYPE, snapshot);
		log.info(
			'Version snapshot written | tools=%d skills=%d builtins=%d',
			Object.keys(snapshot.tools).length,
			Object.keys(snapshot.skills).length,
			snapshot.builtins.length,
		);
	} catch (err) {
		log.warn('Version snapshot append failed | %s', String(err));
	}
}

const ANALYTICS_COMMAND = {
	usage: '/session-analytics',
	description: '查看近期会话统计。方向键切换窗口和视图；e 导出当前扫描的完整统计。',
};

export default function sessionBreakdownExtension(pi: ExtensionAPI) {
	// ADR-0165 D2: 会话开始（含 /reload、pi -c resume）把当前能力版本写进会话。
	// 失败只告警，绝不影响会话启动；没有快照的会话在分析时兼容为 unknown。
	pi.on('session_start', async (_event, ctx) => {
		try {
			let branch: readonly unknown[] = [];
			try {
				branch = ctx.sessionManager.getBranch();
			} catch (err) {
				log.debug('Version snapshot branch read failed, assuming none | %s', String(err));
			}
			writeVersionSnapshotIfChanged(pi, branch);
		} catch (err) {
			log.warn('Version snapshot hook failed | %s', String(err));
		}
	});

	pi.registerCommand('session-analytics', {
		description: ANALYTICS_COMMAND.description,
		handler: async (_args, ctx: ExtensionContext) => {
			if (!ctx.hasUI) {
				// Non-interactive fallback: just notify.
				const data = await computeBreakdown(undefined);
				const range = data.ranges.get(30)!;
				pi.sendMessage(
					{
						customType: 'session-analytics',
						content: `Session breakdown (non-interactive)\n${rangeSummary(range, 30, 'sessions')}`,
						display: true,
						details: factDetails(
							makeFact({
								kind: 'notify',
								writer: 'session-analytics',
								channel: 'command',
								mode: ctx.mode,
								detail: { route: 'non-interactive-summary' },
							}),
						),
					},
					{ triggerTurn: false },
				);
				return;
			}

			let aborted = false;
			// dialog-source: human 命令入口：/session-analytics 面板，仅人类主动调用（ADR-0161 B 类）
			const data = await ctx.ui.custom<BreakdownData | null>((tui, theme, _kb, done) => {
				const baseMessage = 'Analyzing sessions (last 90 days)…';
				const loader = new BorderedLoader(tui, theme, baseMessage);

				const startedAt = Date.now();
				const progress: BreakdownProgressState = {
					phase: 'scan',
					foundFiles: 0,
					parsedFiles: 0,
					totalFiles: 0,
					currentFile: undefined,
				};

				const renderMessage = (): string => {
					const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
					if (progress.phase === 'scan') {
						return `${baseMessage}  scanning (${formatCount(progress.foundFiles)} files) · ${elapsed}s`;
					}
					if (progress.phase === 'parse') {
						return `${baseMessage}  parsing (${formatCount(progress.parsedFiles)}/${formatCount(progress.totalFiles)}) · ${elapsed}s`;
					}
					return `${baseMessage}  finalizing · ${elapsed}s`;
				};

				let intervalId: NodeJS.Timeout | null = null;
				const stopTicker = () => {
					if (intervalId) {
						clearInterval(intervalId);
						intervalId = null;
					}
				};

				// Update every 0.5s so long-running scans show some visible progress.
				setBorderedLoaderMessage(loader, renderMessage());
				intervalId = setInterval(() => {
					setBorderedLoaderMessage(loader, renderMessage());
				}, 500);

				loader.onAbort = () => {
					aborted = true;
					stopTicker();
					done(null);
				};

				computeBreakdown(loader.signal, (update) => Object.assign(progress, update))
					.then((d) => {
						stopTicker();
						if (!aborted) done(d);
					})
					.catch((err) => {
						stopTicker();
						log.error('failed to analyze sessions', err);
						if (!aborted) done(null);
					});

				return loader;
			});

			if (!data) {
				ctx.ui.notify(aborted ? '已取消' : '分析会话失败', aborted ? 'info' : 'error');
				return;
			}

			// dialog-source: human 命令入口：/session-analytics 面板，仅人类主动调用（ADR-0161 B 类）
			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				const panel = new BreakdownComponent(data, tui, done, {
					// 动态导入：导出层只在用户按键时加载，模块图因此不成环
					// （导出层需要从本文件拿类型与维度常量）。
					onExport: async () => {
						const { runAnalyticsExport } = await import('./export/runner.ts');
						return runAnalyticsExport(data, {
							sessionsRoot: SESSION_ROOT,
							piVersion: VERSION,
						});
					},
				});
				return withPluginHelp(panel, {
					commands: [ANALYTICS_COMMAND],
					title: 'session-analytics',
					footer: () => 2,
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (s) => theme.fg('accent', s),
					hintStyle: (s) => theme.fg('dim', s),
					ui: ctx.ui,
					close: done,
				});
			});
		},
	});
}
