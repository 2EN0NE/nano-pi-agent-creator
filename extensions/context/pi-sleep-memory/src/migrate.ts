import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readGate, readTaskRule, setTaskGate, setTaskRule } from '@zenone/pi-schedule';
import {
	configPath,
	loadUserConfig,
	readProjectPolicy,
	saveUserConfig,
	writePrivateFile,
} from './config.ts';
import { layout, ensureStore, withStoreLock, appendRunEvent } from './store.ts';
import { projectAnchorInfo } from './project.ts';
import { SLEEP_TASK_ID, sleepScheduleRoot, sleepScheduleSpec } from './schedule.ts';
import type { ScheduleDeps } from './schedule.ts';
import type { Candidate, CaptureRecord, FormalMemory, SleepConfig } from './types.ts';

export interface MigrationMapping {
	from: string;
	to: string;
}

export interface MigrationReport {
	changed: boolean;
	backups: string[];
	mappings: MigrationMapping[];
	counts: {
		config: number;
		capture: number;
		candidates: number;
		memories: number;
		quarantine: number;
	};
}

const EMPTY_REPORT: MigrationReport = {
	changed: false,
	backups: [],
	mappings: [],
	counts: { config: 0, capture: 0, candidates: 0, memories: 0, quarantine: 0 },
};

function backupStamp(now: Date): string {
	return now.toISOString().replace(/[:.]/g, '-');
}

function backup(path: string, now: Date, backups: string[]): void {
	if (!existsSync(path)) return;
	const target = `${path}.bak.${backupStamp(now)}`;
	writePrivateFile(target, readFileSync(path, 'utf8'));
	backups.push(target);
}

function readJsonArray<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
	if (!Array.isArray(raw)) throw new Error(`数据文件不是数组：${path}`);
	return raw as T[];
}

function readJsonLines<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line, index) => {
			try {
				return JSON.parse(line) as T;
			} catch (error) {
				throw new Error(
					`第 ${index + 1} 行解析失败 ${path}: ${error instanceof Error ? error.message : 'unknown'}`,
				);
			}
		});
}

/** 旧路径若仍能解析到 git 仓库且其锚点不同于自身，则归并到该锚点；不可解析的路径保持原样。 */
function mapFor(path: string, mappings: Map<string, string>): string {
	const cached = mappings.get(path);
	if (cached) return cached;
	const info = projectAnchorInfo(path);
	let target = path;
	if (info.gitRoot && info.anchor !== path) target = info.anchor;
	mappings.set(path, target);
	return target;
}

const MIGRATION_MARKER_VERSION = 1;

function markerPath(root: string): string {
	return join(layout(root).root, 'migrations.json');
}

/**
 * 迁移完成标记：已迁移后 O(1) 短路，避免每次 session_start / 打开面板 / 运行都全量读盘 + spawn git。
 * 标记文件损坏必须大声失败（不静默重跑或跳过）。
 */
function migrationApplied(root: string): boolean {
	const path = markerPath(root);
	if (!existsSync(path)) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		throw new Error(
			`迁移标记文件无法解析 ${path}: ${error instanceof Error ? error.message : 'unknown'}`,
		);
	}
	const version =
		parsed && typeof parsed === 'object' && 'version' in parsed
			? (parsed as { version?: unknown }).version
			: undefined;
	if (typeof version !== 'number') throw new Error(`迁移标记文件缺少 version 字段：${path}`);
	return version >= MIGRATION_MARKER_VERSION;
}

function writeMigrationMarker(root: string, now: Date): void {
	writePrivateFile(
		markerPath(root),
		`${JSON.stringify({ version: MIGRATION_MARKER_VERSION, migratedAt: now.toISOString() }, null, 2)}\n`,
	);
}

/**
 * 存量 worktree 数据幂等迁移（ADR-0187 D1）：把仍可解析到 git 仓库的旧 worktree/子目录项目键
 * 归并到主仓库根。只在非只读生命周期点调用；无变化时不备份、不写盘。
 * 完成后写迁移标记（`data/migrations.json`），后续调用直接短路。
 */
export function migrateLegacyProjects(root: string, now = new Date()): MigrationReport {
	ensureStore(root);
	const paths = layout(root);
	// 配置与数据文件的读取都在 store 锁内完成，避免锁前快照覆盖并发保存的配置/采集。
	return withStoreLock(root, () => {
		if (migrationApplied(root)) return EMPTY_REPORT;
		const config = loadUserConfig(root);
		const mapping = new Map<string, string>();

		for (const key of Object.keys(config.projects)) mapFor(key, mapping);
		const captures = readJsonLines<CaptureRecord>(paths.capture);
		for (const record of captures) if (record.project) mapFor(record.project, mapping);
		const candidates = readJsonArray<Candidate>(paths.candidates);
		for (const candidate of candidates)
			if (candidate.project) mapFor(candidate.project, mapping);
		const memories = readJsonArray<FormalMemory>(paths.memories);
		for (const memory of memories) if (memory.project) mapFor(memory.project, mapping);
		const quarantine = readJsonLines<{ project?: string }>(paths.quarantine);
		for (const entry of quarantine) if (entry.project) mapFor(entry.project, mapping);

		const effective = [...mapping.entries()]
			.filter(([from, to]) => from !== to)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		if (!effective.length) {
			// 全量扫描后无可迁移项：写标记让后续调用 O(1) 短路。
			writeMigrationMarker(root, now);
			return EMPTY_REPORT;
		}
		const changeOf = new Map<string, string>(effective);
		// 被项目级 denyCapture 收紧的旧目录：锚点合并后不再授予采集授权（任一收紧即禁采），
		// 否则夜间无 cwd 的批量整理看不到原目录的策略文件而继续外发该项目的材料。
		const deniedAnchors = new Set<string>();
		for (const [key, grant] of Object.entries(config.projects)) {
			if (!grant.capture) continue;
			const target = changeOf.get(key);
			if (target && readProjectPolicy(key).denyCapture) deniedAnchors.add(target);
		}

		const backups: string[] = [];
		const counts = { config: 0, capture: 0, candidates: 0, memories: 0, quarantine: 0 };

		// 1) config.json：同锚点授权合并（capture 取并集，grantedAt 取最早）
		let nextConfig: SleepConfig | null = null;
		const projects: SleepConfig['projects'] = {};
		for (const [key, grant] of Object.entries(config.projects)) {
			const target = changeOf.get(key) ?? key;
			const previous = projects[target];
			if (!previous) {
				projects[target] = { ...grant };
			} else {
				const capture = previous.capture || grant.capture;
				const grantedAt =
					previous.grantedAt && grant.grantedAt
						? previous.grantedAt <= grant.grantedAt
							? previous.grantedAt
							: grant.grantedAt
						: (previous.grantedAt ?? grant.grantedAt);
				projects[target] = { capture, ...(grantedAt ? { grantedAt } : {}) };
			}
			if (target !== key) counts.config += 1;
		}
		for (const anchor of deniedAnchors) delete projects[anchor];
		if (counts.config > 0) {
			nextConfig = { ...config, projects };
			backup(configPath(root), now, backups);
			saveUserConfig(root, nextConfig);
		}

		// 2) capture.jsonl / quarantine.jsonl（行式）
		const rewriteLines = <T extends { project?: string }>(
			path: string,
			countKey: 'capture' | 'quarantine' | null,
		) => {
			const rows = readJsonLines<T>(path);
			let changed = 0;
			for (const row of rows) {
				if (!row.project) continue;
				const target = changeOf.get(row.project);
				if (!target) continue;
				row.project = target;
				changed += 1;
			}
			if (changed > 0) {
				backup(path, now, backups);
				writePrivateFile(
					path,
					rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '',
				);
				if (countKey) counts[countKey] = changed;
			}
			return changed;
		};
		rewriteLines<CaptureRecord>(paths.capture, 'capture');
		rewriteLines<{ project?: string }>(paths.quarantine, 'quarantine');

		// 3) candidates.json / memories.json（数组）
		const rewriteArray = <T extends { project?: string | null }>(
			path: string,
			countKey: 'candidates' | 'memories',
		) => {
			const rows = readJsonArray<T>(path);
			let changed = 0;
			for (const row of rows) {
				if (!row.project) continue;
				const target = changeOf.get(row.project);
				if (!target) continue;
				row.project = target;
				changed += 1;
			}
			if (changed > 0) {
				backup(path, now, backups);
				writePrivateFile(path, `${JSON.stringify(rows, null, 2)}\n`);
				counts[countKey] = changed;
			}
		};
		rewriteArray<Candidate>(paths.candidates, 'candidates');
		rewriteArray<FormalMemory>(paths.memories, 'memories');

		const mappings: MigrationMapping[] = effective.map(([from, to]) => ({ from, to }));
		const total =
			counts.config +
			counts.capture +
			counts.candidates +
			counts.memories +
			counts.quarantine;
		appendRunEvent(root, {
			event: 'projects-migrated',
			mappings: mappings.length,
			policyDenied: deniedAnchors.size,
			...counts,
		});
		writeMigrationMarker(root, now);
		return { changed: total > 0 || mappings.length > 0, backups, mappings, counts };
	});
}

export interface ScheduleMigrationReport {
	migrated: boolean;
	reason: string;
	backups: string[];
}

/**
 * 旧版本地定时配置一次性幂等迁移到 pi-schedule 控制态（ADR-0187 D3）：
 * 夜间开关 → 单任务总控开关（已存在 pi-schedule 显式开关时不覆盖）；
 * 非默认窗口 → pi-schedule 持久化执行规则（已存在持久化规则时不覆盖）；
 * 完成后写 `config.schedule.migrated = true` 并保留 `.bak` 备份与迁移日志。
 *
 * 仅在非只读入口调用（session_start / 面板打开 / 实际运行）；只读入口禁止调用。
 */
export function migrateLegacySchedule(
	root: string,
	deps: ScheduleDeps = {},
	now = new Date(),
): ScheduleMigrationReport {
	const config = loadUserConfig(root);
	if (config.schedule.migrated)
		return { migrated: false, reason: 'already-migrated', backups: [] };
	const scheduleRoot = sleepScheduleRoot(deps);
	const gate = readGate(scheduleRoot);
	if (!gate.readable) return { migrated: false, reason: 'schedule-gate-unreadable', backups: [] };
	// 1) 非默认窗口 → 持久化执行规则（已有持久化规则时不覆盖用户后续在 /schedule 的修改）
	const nonDefaultWindow = config.schedule.start !== '03:00' || config.schedule.end !== '06:00';
	if (nonDefaultWindow && !readTaskRule(SLEEP_TASK_ID, scheduleRoot)) {
		const res = setTaskRule(SLEEP_TASK_ID, sleepScheduleSpec(config), scheduleRoot);
		if (!res.ok)
			return { migrated: false, reason: `rule-save-failed:${res.reason}`, backups: [] };
	}
	// 2) 夜间开关 → 单任务总控开关（pi-schedule 尚无该任务显式开关时按旧开关写入）
	if (!Object.hasOwn(gate.tasks, SLEEP_TASK_ID)) {
		const res = setTaskGate(SLEEP_TASK_ID, config.schedule.enabled, scheduleRoot);
		if (!res.ok)
			return { migrated: false, reason: `gate-save-failed:${res.reason}`, backups: [] };
	}
	// 3) 备份 + 写入迁移标记（幂等）
	const backups: string[] = [];
	backup(configPath(root), now, backups);
	saveUserConfig(root, {
		...config,
		schedule: { ...config.schedule, migrated: true },
	});
	appendRunEvent(root, {
		event: 'schedule-migrated',
		enabled: config.schedule.enabled,
		window: `${config.schedule.start}-${config.schedule.end}`,
		windowRuleMigrated: nonDefaultWindow,
	});
	return { migrated: true, reason: 'migrated', backups };
}
