/**
 * 导出快照：把 TUI 内存里的聚合结果投影成与 UI 状态无关的全量表。
 *
 * 不变量：**一次导出 = 一个时刻的完整派生状态**。函数签名不收「当前视图 / 当前窗口」，
 * 因为那份状态属于屏幕，不属于留档——同一份 sessions 数据必须产出同一份快照。
 *
 * 视角约定：
 * - `model` / `cwd` / `dow` / `tod` → sessions · messages · tokens · cost（与 TUI 表格列一致）
 * - `tool` / `skill` → calls · sessions（能力维度没有 token/cost 归因，见 ADR-0076 决策 4）
 * - `tool` 额外有 errors（TUI 表格的 err% 分子），归到独立 metric 而不是塞进 calls
 */
import { DOW_NAMES, TOD_BUCKETS } from '../index.ts';
import type { BreakdownData, BreakdownView, RangeAgg } from '../index.ts';
import { createHash } from 'node:crypto';

export type ExportMetric = 'sessions' | 'messages' | 'tokens' | 'cost' | 'calls' | 'errors';

/**
 * 每个视图导出的 metric 档位。声明顺序同时决定 CSV 里的行分组顺序，
 * 因此它也是导出层的唯一真源（`EXPORT_VIEW_ORDER` 就取自它的键序）。
 */
export const EXPORT_METRICS: Record<BreakdownView, ExportMetric[]> = {
	model: ['sessions', 'messages', 'tokens', 'cost'],
	cwd: ['sessions', 'messages', 'tokens', 'cost'],
	dow: ['sessions', 'messages', 'tokens', 'cost'],
	tod: ['sessions', 'messages', 'tokens', 'cost'],
	tool: ['calls', 'sessions', 'errors'],
	skill: ['calls', 'sessions'],
};

/** 导出时的视图顺序（与 TUI 的 `VIEWS` 同序，但由上面的 metric 表推导，避免第二处真源）。 */
export const EXPORT_VIEW_ORDER = Object.keys(EXPORT_METRICS) as BreakdownView[];

export interface ExportDailyRow {
	window: number;
	/** 本地日 key（YYYY-MM-DD） */
	date: string;
	sessions: number;
	messages: number;
	tokens: number;
	cost: number;
	toolCalls: number;
	skillCalls: number;
}

export interface ExportBreakdownRow {
	window: number;
	view: BreakdownView;
	key: string;
	metric: ExportMetric;
	value: number;
}

export interface ExportSnapshot {
	daily: ExportDailyRow[];
	breakdown: ExportBreakdownRow[];
}

type MetricMapBuilder = (range: RangeAgg) => Map<ExportMetric, Map<string, number>>;

/** 视图 → 每个 metric 对应的聚合 Map。用 Record 保证新增视图时类型检查会报缺项。 */
const METRIC_MAPS: Record<BreakdownView, MetricMapBuilder> = {
	model: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['sessions', r.modelSessions],
			['messages', r.modelMessages],
			['tokens', r.modelTokens],
			['cost', r.modelCost],
		]),
	cwd: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['sessions', r.cwdSessions],
			['messages', r.cwdMessages],
			['tokens', r.cwdTokens],
			['cost', r.cwdCost],
		]),
	dow: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['sessions', r.dowSessions],
			['messages', r.dowMessages],
			['tokens', r.dowTokens],
			['cost', r.dowCost],
		]),
	tod: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['sessions', r.todSessions],
			['messages', r.todMessages],
			['tokens', r.todTokens],
			['cost', r.todCost],
		]),
	tool: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['calls', r.toolCalls],
			['sessions', r.toolSessions],
			['errors', r.toolErrors],
		]),
	skill: (r) =>
		new Map<ExportMetric, Map<string, number>>([
			['calls', r.skillCalls],
			['sessions', r.skillSessions],
		]),
};

/** 某视图在某窗口下的 metric → (key → value)。导出与测试共用，避免各写一套字段映射。 */
export function metricValueMaps(
	view: BreakdownView,
	range: RangeAgg,
): Map<ExportMetric, Map<string, number>> {
	return METRIC_MAPS[view](range);
}

/**
 * 该视图的行键顺序。
 *
 * - `dow` / `tod` 是**固定维度**：桶全在（含 0 值），读者可以依赖行数；
 * 顺序取 canonical 顺序而不是 Map 插入序——插入序取决于文件遍历顺序，不可复现。
 * - 其余维度只导出出现过的键，按「主 metric 降序、再按键名字典序」排队（与 TUI 表格同序）。
 */
function orderedKeys(view: BreakdownView, maps: Map<ExportMetric, Map<string, number>>): string[] {
	if (view === 'dow') return [...DOW_NAMES];
	if (view === 'tod') return TOD_BUCKETS.map((b) => b.key);
	const union = new Set<string>();
	for (const m of maps.values()) for (const k of m.keys()) union.add(k);
	const primary = maps.get(EXPORT_METRICS[view][0]!)!;
	return [...union].sort((a, b) => {
		const diff = (primary.get(b) ?? 0) - (primary.get(a) ?? 0);
		if (diff !== 0) return diff;
		return a < b ? -1 : a > b ? 1 : 0;
	});
}

/** 构建全量快照。窗口按天数升序；每个窗口都完整展开所有视图的所有 metric。 */
export function buildExportSnapshot(data: BreakdownData): ExportSnapshot {
	const windows = [...data.ranges.keys()].sort((a, b) => a - b);
	const daily: ExportDailyRow[] = [];
	const breakdown: ExportBreakdownRow[] = [];

	for (const days of windows) {
		const range = data.ranges.get(days)!;

		for (const day of range.days) {
			daily.push({
				window: days,
				date: day.dayKeyLocal,
				sessions: day.sessions,
				messages: day.messages,
				tokens: day.tokens,
				cost: day.totalCost,
				toolCalls: day.totalCalls,
				skillCalls: day.totalSkillCalls,
			});
		}

		for (const view of EXPORT_VIEW_ORDER) {
			const maps = metricValueMaps(view, range);
			const keys = orderedKeys(view, maps);
			for (const metric of EXPORT_METRICS[view]) {
				const values = maps.get(metric)!;
				for (const key of keys) {
					breakdown.push({
						window: days,
						view,
						key,
						metric,
						value: values.get(key) ?? 0,
					});
				}
			}
		}
	}

	return { daily, breakdown };
}

/**
 * 快照指纹：CSV / HTML / 元数据三者同源的唯一凭据。
 * 用稳定序列化（数组顺序即输出顺序）算 sha256，同输入必然同指纹。
 */
export function snapshotFingerprint(snapshot: ExportSnapshot): string {
	return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}
