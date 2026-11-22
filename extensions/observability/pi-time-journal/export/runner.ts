/**
 * 导出编排：快照 → 四件套 → 落盘 → 保留。
 *
 * 入口层用动态 `import()` 调用本模块，模块图因此无环。
 * `exportsRoot` 可注入（vitest 走真实写盘，只是换个根目录）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveConfigPaths } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import type { RawRecord } from '../collect/types.ts';
import type { TimeJournalConfig } from '../config/defaults.ts';
import { buildTimelines } from '../derive/episodes.ts';
import { recordTelemetry } from '../derive/telemetry.ts';
import type { GroupOptions } from '../derive/project.ts';
import { snapshotToCsv } from './csv.ts';
import { renderHtmlReport } from './html.ts';
import { buildRunMeta, fingerprintSnapshot } from './meta.ts';
import { buildSnapshot, sortSnapshot, WINDOWS } from './snapshot.ts';
import { pruneExports, writeExportSnapshot } from './write.ts';

const log = createLogger('pi-time-journal');

export interface ExportScope {
	kind: 'global' | 'project';
	/** 落点根（全局 = 用户级 extensions-data；项目 = repoRoot 的 extensions-data）。 */
	root: string;
}

export interface ExportRequest {
	records: readonly RawRecord[];
	group: GroupOptions;
	config: TimeJournalConfig;
	home: string;
	scannedAt: number;
	exportedAt?: number;
	plugin: { name: string; version: string };
	piVersion?: string;
	source: {
		sessionsRoot: string;
		filesScanned: number;
		sessionsParsed: number;
		rawFiles: number;
		rawRecords: number;
	};
	/** 历史覆盖自述（ADR-0122 `D6`）：horizon 天数 + 回填累计覆盖首日（`null` = 从未回填）。 */
	coverage: { horizonDays: number; coverageFromMs: number | null };
	scope: ExportScope;
	/** 覆盖落点（测试注入）。 */
	exportsRoot?: string;
	retention?: number;
	telemetry?: { contract: string; schema: string; conformance: string };
}

export interface ExportResult {
	dir: string;
	files: string[];
	bytes: number;
	fingerprint: string;
	scope: ExportScope['kind'];
}

const PLUGIN = 'pi-time-journal';

/** 全局落点：用户级；项目落点：repoRoot（不是 cwd——worktree 各自有 `.pi`）。 */
export function defaultExportsRoot(scope: ExportScope, pluginDir?: string): string {
	if (pluginDir) return path.join(pluginDir, 'exports');
	const dir =
		scope.kind === 'global'
			? resolveConfigPaths(PLUGIN).userDir
			: resolveConfigPaths(PLUGIN, { cwd: scope.root }).projectDir;
	return path.join(dir, 'exports');
}

/**
 * 目标是否被 git 忽略。
 *
 * `gitCwd` 必须是**已存在的**仓库目录（`git -C` 需要真实目录），`target` 可以尚不存在——
 * 我们要判断的是"导出写进去会不会弄脏 git status"，所以查的是将要创建的目录，而不是仓库根。
 * 不是仓库 / git 不可用 → `undefined`（不判断，也不误报警）。
 */
export function isGitIgnored(target: string, gitCwd: string): boolean | undefined {
	try {
		execFileSync('git', ['-C', gitCwd, 'check-ignore', '-q', '--', target], {
			stdio: ['ignore', 'ignore', 'ignore'],
			timeout: 3000,
		});
		return true;
	} catch (err) {
		const status = (err as { status?: number }).status;
		if (status === 1) return false; // 未被忽略
		return undefined; // 不是 git 仓库 / git 不可用
	}
}

function loadStyles(): string {
	try {
		return fs.readFileSync(path.join(import.meta.dirname, 'template.css'), 'utf8');
	} catch {
		return '';
	}
}

export async function runExport(req: ExportRequest): Promise<ExportResult> {
	const exportedAt = req.exportedAt ?? Date.now();
	const snapshot = sortSnapshot(
		buildSnapshot({
			records: req.records,
			group: req.group,
			config: req.config,
			home: req.home,
			scannedAt: req.scannedAt,
			windows: WINDOWS,
		}),
	);

	// 派生层用官方契约表达一次（span + typed metric），把摘要写进元数据。
	// 这不是第二套口径：它读的是同一份 records，测试断言与 CSV 的 model 视图逐值相等。
	const telemetry = await recordTelemetry({
		records: req.records,
		timelines: buildTimelines(req.records, { group: req.group, config: req.config }),
	});

	const meta = buildRunMeta({
		snapshot,
		scannedAt: req.scannedAt,
		exportedAt,
		plugin: req.plugin,
		piVersion: req.piVersion,
		source: req.source,
		coverage: req.coverage,
		windows: WINDOWS,
		gaps: req.config.gaps,
		scope: req.scope,
		gitIgnored:
			req.scope.kind === 'project'
				? isGitIgnored(path.join(req.scope.root, '.pi'), req.scope.root)
				: undefined,
		labelNormalized: snapshot.labelNormalized,
		episodeKeyEscaped: snapshot.episodeKeyEscaped,
		skillDetection: 'marker-only',
		telemetry: {
			// 缺契约包时如实自述（fail-open，见 derive/telemetry.ts）：不能自称 passed
			contract: telemetry.contract,
			schema: 'pi.tj',
			conformance: telemetry.contract === 'pi-telemetry' ? 'passed' : 'unavailable',
			spans: telemetry.spans,
			tokens: telemetry.tokens,
			cost: Number(telemetry.cost.toFixed(6)),
			turns: telemetry.turns,
		},
	});

	const csv = snapshotToCsv(snapshot);
	const html = renderHtmlReport({ snapshot, styles: loadStyles(), meta });
	const files: Record<string, string> = {
		'daily.csv': csv.daily,
		'breakdown.csv': csv.breakdown,
		'run-meta.json': `${JSON.stringify(meta, null, 2)}\n`,
		'index.html': html,
	};

	const exportsRoot = req.exportsRoot ?? defaultExportsRoot(req.scope);
	const written = await writeExportSnapshot(
		exportsRoot,
		Object.entries(files).map(([name, content]) => ({ name, content })),
		{ at: exportedAt },
	);
	const pruned = await pruneExports(exportsRoot, req.retention ?? 20);
	if (pruned.length > 0) log.info('pruned %d old export(s)', pruned.length);

	const bytes = Object.values(files).reduce((n, c) => n + Buffer.byteLength(c), 0);
	const fingerprint = fingerprintSnapshot(snapshot);
	log.info(
		'export written: scope=%s dir=%s bytes=%d fingerprint=%s',
		req.scope.kind,
		written,
		bytes,
		fingerprint.slice(0, 12),
	);
	return {
		dir: written,
		files: Object.keys(files),
		bytes,
		fingerprint,
		scope: req.scope.kind,
	};
}
