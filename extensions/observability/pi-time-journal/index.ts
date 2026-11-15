/**
 * /time — pi 时间账本（本地优先）
 *
 * 三层：采集（按键桶 + 点事件 + herdr 看板信号）→ 派生（双轨区间 + 形式 + 团队归并）
 * → 呈现（面板 / 四件套导出）。决策见 ADR-0113，实现契约见 `.scratch/pi-time-journal/spec.md`。
 *
 * 命令：
 *   /time                     面板（项目视图 ⇄ 时间线视图）
 *   /time export [--project]  导出四件套（默认全局；项目级锚 repoRoot）
 *   /time purge --before <date> | --all   删除原始分片（需确认）
 */

import { VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { resolveConfigPaths } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MinuteAccumulator } from './collect/accumulator.ts';
import { localDayKey, localDayStart, shiftDayStart } from './collect/clock.ts';
import { startHerdr, type HerdrClient } from './collect/herdr.ts';
import { FlushQueue } from './collect/flush-queue.ts';
import { wireLifecycle } from './collect/lifecycle.ts';
import type { AgentStatusRecord, RawRecord } from './collect/types.ts';
import { RawWriter } from './collect/writer.ts';
import { loadConfig } from './config/store.ts';
import type { TimeJournalConfig } from './config/defaults.ts';
import { aggregateMinutes, totalsOf, type CwdMinutes } from './derive/aggregate.ts';
import { buildTimelines, sumCounts } from './derive/episodes.ts';
import {
	bucketRatios,
	createRepoRootResolver,
	gitRepoRoot,
	groupByProject,
	type GroupOptions,
} from './derive/project.ts';
import { readRaw } from './raw/read.ts';
import { runBackfill } from './raw/backfill.ts';
import { purgeRaw } from './raw/purge.ts';
import { loadCheckpoint, saveCheckpoint } from './state/checkpoint.ts';
import { addRegistryEntry, loadRegistry } from './state/registry.ts';
import { TimePanel, type PanelProject, type PanelTimeline, type Styler } from './ui/panel.ts';
import { formatMinutes } from './ui/format.ts';

const log = createLogger('pi-time-journal');

const PLUGIN = 'pi-time-journal';
const OFF_VALUES = new Set(['off', '0', 'false', 'no']);
const FLUSH_INTERVAL_MS = 60_000;
const STATUS_KEY = 'tj';

/** 采集是否启用。只给测试 harness 与用户显式关闭用（照抄 PI_EVENTLOG 纪律）。 */
export function isEnabled(): boolean {
	const raw = process.env.PI_TIMEJOURNAL?.trim().toLowerCase();
	if (!raw) return true;
	return !OFF_VALUES.has(raw);
}

export function writerName(): string {
	const host = os.hostname().replace(/[^a-zA-Z0-9._-]/g, '-');
	return `pi-${host}`;
}

export function dataRoot(): string {
	return resolveConfigPaths(PLUGIN).userDir;
}

/**
 * 插件版本：目录插件自带 package.json。
 *
 * 两种失败模式分开：读不到文件（打包布局变了）→ warn + 'unknown'，不阻塞导出；
 * 文件在但 JSON 解析不了（打包缺陷）→ 抛错，不让一份"看起来完整"的留档长期缺出处。
 */
function readPluginVersion(): string {
	const file = path.join(import.meta.dirname, 'package.json');
	let text: string;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (err) {
		log.warn('cannot read package.json (%s): %s', file, String(err));
		return 'unknown';
	}
	const parsed = JSON.parse(text) as { version?: string };
	return parsed.version ?? 'unknown';
}

// ============================================================================
// 采集
// ============================================================================

interface SessionState {
	flush: () => void;
	stop: () => void;
	root: string;
	/** purge 之后丢弃（或按日期保留）内存缓冲，避免下一次 flush 把删掉的数据写回来。 */
	drop: (before?: string) => void;
}

function startSession(pi: ExtensionAPI, ctx: ExtensionContext): SessionState {
	const root = dataRoot();
	const name = writerName();
	const acc = new MinuteAccumulator(name);
	const writer = new RawWriter({ root, writer: name });
	let lastCwd = ctx.cwd;
	// 落盘重试策略是独立单元（collect/flush-queue.ts）：失败保留、有限次重试、超限停采
	const queue = new FlushQueue({
		maxFailures: MAX_FLUSH_FAILURES,
		write: (records) => writer.append(records),
		onSuccess: ({ written }) => {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
			log.debug('flushed %d records', written);
		},
		onFailure: ({ failures, error, records }) => {
			log.error(
				'flush failed (%d consecutive, %d records kept): %s',
				failures,
				records,
				String(error),
			);
		},
		onGiveUp: ({ failures }) => {
			clearInterval(timer);
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, '| tj:write-failed');
			log.error('collector stopped after %d consecutive flush failures', failures);
		},
	});
	const push = (record: RawRecord): void => queue.push(record);
	const flush = (): void => queue.flush(acc.drain());

	// gen_missing 节流：只在**本进程存活期内**发生的缺失才告警（老会话回放不算契约违反），
	// 且首次 + 每 10 次才落一条，避免长会话刷屏。同一节流也作用于 raw 记录。
	const processStart = Date.now();
	let genMissing = 0;
	const stopLifecycle = wireLifecycle(pi, {
		cwdOf: (c) => {
			lastCwd = c.cwd;
			return c.cwd;
		},
		sink: { push },
		sessionId: (c) => c.sessionManager.getSessionId(),
		onGenMissing: (info) => {
			if (info.ts < processStart) return; // 老会话的历史消息：不是本次契约违反
			genMissing++;
			push({ t: 'gen_missing', ts: info.ts, model: info.model, cwd: info.cwd });
			if (genMissing === 1 || genMissing % 10 === 0) {
				log.warn(
					'assistant message without durationMs (gen span missing, count=%d, model=%s)',
					genMissing,
					info.model,
				);
			}
		},
	});

	// 按键：只在 TUI 模式下存在；处理器内零 I/O（实测 0.10µs/次）。
	let unsubscribeKeys: (() => void) | undefined;
	if (ctx.mode === 'tui' && typeof ctx.ui?.onTerminalInput === 'function') {
		unsubscribeKeys = ctx.ui.onTerminalInput(() => {
			acc.onKey(lastCwd);
			return undefined;
		});
	}

	const pane = process.env.HERDR_PANE_ID ?? '';
	let herdr: HerdrClient | undefined;
	if (ctx.mode === 'tui') {
		herdr = startHerdr({
			paneId: pane || undefined,
			sessionFile: ctx.sessionManager?.getSessionFile?.(),
			handlers: {
				onFocus: (on) => push({ t: 'focus', ts: Date.now(), pane, on, cwd: lastCwd }),
				onScroll: () => acc.onScroll(lastCwd),
				onAgentStatus: (st) =>
					push({
						t: 'agent_status',
						ts: Date.now(),
						pane,
						st,
						cwd: lastCwd,
					} satisfies AgentStatusRecord),
				onTier: (tier, reason) => {
					if (tier === 'absent') log.info('herdr absent (%s) — 退化为纯 pi 信号', reason);
					else log.info('herdr %s (%s)', tier, reason);
					if (ctx.hasUI) {
						ctx.ui.setStatus(
							STATUS_KEY,
							tier === 'subscribed' ? undefined : `| tj:herdr=${tier}`,
						);
					}
				},
			},
		});
	}

	scheduleBackfill(root);

	const timer = setInterval(flush, FLUSH_INTERVAL_MS);
	timer.unref?.();

	log.info(
		'collector started: writer=%s root=%s keys=%s',
		name,
		root,
		unsubscribeKeys ? 'on' : 'off',
	);

	const drop = (before?: string): void => {
		const keepPoint = (r: RawRecord): boolean => {
			const ts = r.t === 'b' ? r.m : r.ts;
			return before !== undefined && localDayKey(ts) >= before;
		};
		queue.retain(keepPoint);
		const keptBuckets = acc.drain().filter((b) => keepPoint(b));
		acc.addBuckets(keptBuckets);
		log.info('dropped buffered records (before=%s)', before ?? 'all');
	};

	return {
		root,
		flush,
		drop,
		stop: () => {
			clearInterval(timer);
			flush();
			stopLifecycle();
			unsubscribeKeys?.();
			herdr?.stop();
		},
	};
}

/** 连续写盘失败上限：达到后停采（数据留在内存缓冲，由用户处理磁盘问题）。 */
const MAX_FLUSH_FAILURES = 3;

/** 历史回填：每自然日至多一次（全量约 5s，异步跑，不阻塞会话启动）。 */
function scheduleBackfill(root: string): void {
	const today = localDayKey(Date.now());
	if (loadCheckpoint(PLUGIN).lastBackfillDay === today) return;
	void (async () => {
		try {
			const result = await runBackfill({
				sessionsRoot: path.join(os.homedir(), '.pi', 'agent', 'sessions'),
				root,
				writer: `backfill-${os.hostname().replace(/[^a-zA-Z0-9._-]/g, '-')}`,
				days: 30,
			});
			saveCheckpoint(PLUGIN, { lastBackfillDay: today, days: 30, lastResult: result });
		} catch (err) {
			log.error('backfill failed: %s', String(err));
		}
	})();
}

// ============================================================================
// 读视图（面板与导出共用）
// ============================================================================

interface DayView {
	root: string;
	scannedAt: number;
	dayKey: string;
	/** 视图覆盖的天数（1 = 单日；7/30/90 = 窗口聚合）。 */
	days: number;
	/** 是否锚在"今天"（决定标题后缀）。 */
	isToday: boolean;
	records: RawRecord[];
	readFiles: number;
	rows: CwdMinutes[];
	config: TimeJournalConfig;
	groupOptions: GroupOptions;
	projects: PanelProject[];
	timelines: PanelTimeline[];
	ratios: { noiseRatio: number; ungroupedRatio: number };
	counts: ReturnType<typeof sumCounts>;
}

export interface ViewOptions {
	/** 覆盖天数：1（默认）= 单日；7/30/90 = 窗口聚合。 */
	days?: number;
	/** 相对今天的日偏移（0 = 今天，-1 = 昨天）；与 `days` 组合即"截至该日的 N 天"。 */
	offsetDays?: number;
	/** 会话 cwd：仓库级配置/登记表锚到它的仓库根（缺省只读用户层）。 */
	cwd?: string;
}

function loadDayView(session: SessionState | null, opts: ViewOptions = {}): DayView {
	session?.flush();
	const root = session?.root ?? dataRoot();
	// 锚定时刻必须在解析之前取定（导出元数据里的 scannedAt 就是它）。
	const scannedAt = Date.now();
	const days = Math.max(1, opts.days ?? 1);
	const offsetDays = opts.offsetDays ?? 0;
	// 日历推进（不是 ±86400000）：春季夏令时那天只有 23 小时
	const anchor = shiftDayStart(localDayStart(scannedAt), offsetDays);
	const dayKeys = Array.from({ length: days }, (_, i) => localDayKey(shiftDayStart(anchor, -i)));
	const dayKey = localDayKey(anchor);
	const read = readRaw(root, { dayKeys });
	const rows = aggregateMinutes(read.records);
	// 仓库级覆盖锚 **repoRoot**（不是会话 cwd）：`.pi/` 被 gitignore，worktree 各有独立 `.pi/`
	const repoRoot = opts.cwd ? gitRepoRoot(opts.cwd) : null;
	const config = loadConfig(PLUGIN, { repoRoot });
	const registry = loadRegistry(PLUGIN, { repoRoot });
	const groupOptions: GroupOptions = {
		registry: registry.nonGit,
		noisePatterns: config.noisePatterns,
		repoRootOf: createRepoRootResolver(),
	};
	const groups = groupByProject(rows, groupOptions);
	const timelines = buildTimelines(read.records, { group: groupOptions, config });
	return {
		root,
		scannedAt,
		dayKey,
		days,
		isToday: offsetDays === 0,
		records: read.records,
		readFiles: read.files,
		rows,
		config,
		groupOptions,
		projects: groups.map((g) => ({
			key: g.key,
			label: g.label,
			kind: g.kind,
			activeMinutes: g.activeMinutes,
			humanMinutes: g.humanMinutes,
			agentMinutes: g.agentMinutes,
			children: g.children,
		})),
		timelines: timelines.map((t) => ({
			key: t.key,
			label: t.label,
			kind: t.kind,
			episodes: t.episodes,
			counts: t.counts,
		})),
		ratios: bucketRatios(groups),
		counts: sumCounts(timelines),
	};
}

// ============================================================================
// 导出
// ============================================================================

type ExportScopeKind = 'global' | 'project';

/** 项目级导出锚 **repoRoot**（worktree 各自有 `.pi`，锚 cwd 会把同一账本散成多份）。 */
function resolveScope(
	ctx: ExtensionContext,
	kind: ExportScopeKind,
): { kind: ExportScopeKind; root: string } {
	if (kind === 'global') return { kind, root: dataRoot() };
	const repoRoot = gitRepoRoot(ctx.cwd);
	if (!repoRoot) {
		throw new Error(`当前目录不是 git 仓库，无法做项目级导出：${ctx.cwd}`);
	}
	return { kind, root: repoRoot };
}

/** 导出必须覆盖最长窗口（90 天），不能只用面板的"今天"。 */
const EXPORT_WINDOW_DAYS = 90;

function windowDayKeys(anchorMs: number, days: number): string[] {
	const start = localDayStart(anchorMs);
	const keys: string[] = [];
	// 日历推进（不是 ±86400000）：春季夏令时那天只有 23 小时，固定毫秒数会丢一天
	for (let i = 0; i < days; i++) keys.push(localDayKey(shiftDayStart(start, -i)));
	return keys;
}

async function exportView(
	view: DayView,
	ctx: ExtensionContext,
	kind: ExportScopeKind,
): Promise<string> {
	const { runExport } = await import('./export/runner.ts');
	const scope = resolveScope(ctx, kind);
	const wide = readRaw(view.root, { dayKeys: windowDayKeys(view.scannedAt, EXPORT_WINDOW_DAYS) });
	const result = await runExport({
		records: wide.records,
		group: view.groupOptions,
		config: view.config,
		home: os.homedir(),
		scannedAt: view.scannedAt,
		plugin: { name: PLUGIN, version: readPluginVersion() },
		piVersion: VERSION,
		source: {
			sessionsRoot: path.join(os.homedir(), '.pi', 'agent', 'sessions'),
			// 三个计数语义不同，不能互相顶替：raw 分片数 / 回填真实解析过的会话数 / raw 行数
			filesScanned: wide.files,
			sessionsParsed: loadCheckpoint(PLUGIN).lastResult?.sessions ?? 0,
			rawFiles: wide.files,
			rawRecords: wide.records.length,
		},
		scope,
		retention: view.config.export.retention,
	});
	return `exported → ${result.dir}`;
}

// ============================================================================
// purge
// ============================================================================

interface PurgeArgs {
	before?: string;
	all: boolean;
}

export function parsePurgeArgs(argv: readonly string[]): PurgeArgs {
	let before: string | undefined;
	let all = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--all') all = true;
		else if (a === '--before') before = argv[++i];
		else if (a.startsWith('--before=')) before = a.slice('--before='.length);
	}
	if (before && !/^\d{4}-\d{2}-\d{2}$/.test(before)) {
		throw new Error(`--before 需要 YYYY-MM-DD，收到：${before}`);
	}
	if (!before && !all) {
		throw new Error('purge 需要 --before <YYYY-MM-DD> 或 --all');
	}
	return { before, all };
}

/** 删除不可撤销 → 必须人工确认（命令主动发起，属 B 类；无 UI 时拒绝而不是静默删）。 */
async function handlePurge(
	argv: readonly string[],
	ctx: ExtensionContext,
	session: SessionState | null,
): Promise<void> {
	let args: PurgeArgs;
	try {
		args = parsePurgeArgs(argv);
	} catch (err) {
		ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify('purge 需要交互确认，非交互模式下拒绝执行', 'warning');
		return;
	}
	const scope = args.all ? '全部原始分片' : `${args.before} 之前的原始分片`;
	const ok = await ctx.ui.confirm('删除时间账本', `将删除 ${scope}（不可撤销）。继续？`);
	if (!ok) {
		ctx.ui.notify('已取消', 'info');
		return;
	}
	const result = purgeRaw(dataRoot(), args);
	// 关键：删完之后清内存缓冲，否则下一次 flush / shutdown 会把刚删的分片写回来
	session?.drop(args.all ? undefined : args.before);
	ctx.ui.notify(`已删除 ${result.removed.length} 个分片，保留 ${result.kept} 个`, 'info');
	log.info('purge done: removed=%d kept=%d', result.removed.length, result.kept);
}

// ============================================================================
// 面板
// ============================================================================

function summarize(view: DayView): string {
	const totals = totalsOf(view.rows);
	const lines = [
		`今日活跃 ${formatMinutes(totals.activeMinutes)} · 我 ${formatMinutes(totals.humanMinutes)} · 它 ${formatMinutes(totals.agentMinutes)}`,
	];
	for (const p of view.projects.slice(0, 10)) {
		const label = p.kind === 'named' ? p.label : `[${p.kind}]`;
		lines.push(
			`  ${formatMinutes(p.activeMinutes)}  ${formatMinutes(p.humanMinutes)}  ${formatMinutes(p.agentMinutes)}  ${label}`,
		);
	}
	lines.push(
		`介入 ${view.counts.humanEpisodes} 段 · 自主 ${view.counts.agentRuns} 段 · ${view.counts.agentTurns} 轮`,
	);
	lines.push(
		`噪声 ${Math.round(view.ratios.noiseRatio * 100)}% · 未归组 ${Math.round(view.ratios.ungroupedRatio * 100)}%`,
	);
	return lines.join('\n');
}

/**
 * 非 git 项目登记表的最小写入口（P3：登记表原来只能手改 JSON）。
 *
 * 只写**用户级**：仓库级登记表属于仓库声明，由人在仓库里显式维护。
 */
function handleRegistry(rest: readonly string[], ctx: ExtensionContext): void {
	if (rest[0] !== 'add') {
		const entries = loadRegistry(PLUGIN).nonGit;
		const lines = entries.map((e) => `  ${e.label}  ←  ${e.path}`);
		ctx.ui.notify(
			entries.length === 0
				? '登记表为空（/time registry add <path> [label] 添加）'
				: `登记表 ${entries.length} 条：\n${lines.join('\n')}`,
			'info',
		);
		return;
	}
	const target = rest[1];
	if (!target) {
		ctx.ui.notify('用法：/time registry add <path> [label]', 'warning');
		return;
	}
	const abs = path.resolve(ctx.cwd, target);
	const label = rest.slice(2).join(' ') || abs;
	addRegistryEntry(PLUGIN, { path: abs, label });
	ctx.ui.notify(`已登记：${label} ← ${abs}`, 'info');
}

/** 窗口循环：单日 → 7 → 30 → 90 → 单日（与导出的 dt 口径共用 WINDOWS 常量）。 */
function nextWindow(days: number): number {
	if (days === 1) return 7;
	if (days === 7) return 30;
	if (days === 30) return 90;
	return 1;
}

async function showPanel(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	session: SessionState | null,
	initial: DayView,
): Promise<void> {
	const view = initial;
	if (!ctx.hasUI) {
		pi.sendMessage(
			{
				customType: 'pi-time-journal',
				content: `时间账本 · ${view.dayKey}\n${summarize(view)}`,
				display: true,
			},
			{ triggerTurn: false },
		);
		return;
	}
	const onExport = async (): Promise<string> => exportView(loadDayView(session), ctx, 'global');
	// 面板内的导航状态活在闭包里：← → 移动锚日，t 换窗口。
	let days = view.days;
	let offsetDays = 0;
	const toPanel = (
		v: DayView,
	): Parameters<typeof TimePanel.prototype.render> extends never
		? never
		: ConstructorParameters<typeof TimePanel>[0] => ({
		dayKey: v.dayKey,
		windowDays: v.days,
		isToday: v.isToday,
		projects: v.projects,
		totals: totalsOf(v.rows),
		ratios: v.ratios,
		home: os.homedir(),
		timelines: v.timelines,
		onExport,
		onShiftDay: async (delta) => {
			offsetDays += delta;
			return toPanel(loadDayView(session, { days, offsetDays }));
		},
		onCycleWindow: async () => {
			days = nextWindow(days);
			return toPanel(loadDayView(session, { days, offsetDays }));
		},
	});
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		const styler: Styler = {
			accent: (text) => theme.fg('accent', text),
			dim: (text) => theme.fg('dim', text),
			muted: (text) => theme.fg('muted', text),
			bold: (text) => theme.bold(text),
		};
		return new TimePanel(toPanel(view), styler, tui, done);
	});
}

// ============================================================================
// 入口
// ============================================================================

export default function piTimeJournalExtension(pi: ExtensionAPI): void {
	let session: SessionState | null = null;

	pi.on('session_start', (_event, ctx) => {
		if (!isEnabled()) {
			log.info('collector disabled by PI_TIMEJOURNAL');
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, '| tj:off');
			return;
		}
		session?.stop();
		session = startSession(pi, ctx);
	});

	pi.on('session_shutdown', () => {
		session?.stop();
		session = null;
	});

	pi.registerCommand('time', {
		description:
			'时间账本：/time 面板（项目 ⇄ 时间线，← → 切日，t 切窗口）· /time export [--project] · /time purge · /time registry',
		handler: async (rawArgs, ctx) => {
			if (!isEnabled() && !rawArgs.trim().startsWith('purge')) {
				if (ctx.hasUI)
					ctx.ui.notify('pi-time-journal 已停用（PI_TIMEJOURNAL=off）', 'info');
				return;
			}
			const argv = rawArgs.trim().split(/\s+/).filter(Boolean);
			if (argv[0] === 'purge') {
				await handlePurge(argv.slice(1), ctx, session);
				return;
			}
			if (argv[0] === 'registry') {
				handleRegistry(argv.slice(1), ctx);
				return;
			}
			if (argv[0] === 'export') {
				const view = loadDayView(session);
				try {
					const message = await exportView(
						view,
						ctx,
						argv.includes('--project') ? 'project' : 'global',
					);
					ctx.ui.notify(message, 'info');
				} catch (err) {
					ctx.ui.notify(
						`export failed: ${err instanceof Error ? err.message : String(err)}`,
						'error',
					);
				}
				return;
			}
			await showPanel(pi, ctx, session, loadDayView(session));
		},
	});
}
