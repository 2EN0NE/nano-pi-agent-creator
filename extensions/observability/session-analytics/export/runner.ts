/**
 * 导出编排：聚合结果 → 快照 → 文件内容 → 落盘 → 滚动保留。
 *
 * 这一层是唯一碰文件系统的入口；`index.ts` 只在用户按键时调用它（动态导入，
 * 保持模块图无环）。快照与渲染都是纯函数，因此同样的会话数据必然得到同样的文件。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfigPaths } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import type { BreakdownData } from '../index.ts';
import { buildExportSnapshot } from './snapshot.ts';
import { renderBreakdownCsv, renderDailyCsv } from './csv.ts';
import { buildRunMeta, renderRunMetaJson } from './meta.ts';
import { loadReportStyles, renderHtmlReport } from './html.ts';
import { pruneExports, writeExportSnapshot } from './write.ts';
import type { ExportFile } from './write.ts';

const PLUGIN_NAME = 'session-analytics';

/** 与扩展入口同一个日志器名：导出留痕落在同一份日志里（日志位置见 pi-logger 技能）。 */
const log = createLogger(PLUGIN_NAME);

/** 显式比较器（默认 `.sort()` 是字符串序，容易在数字上出错；这里明确写清意图）。 */
function compareStrings(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/** 导出根目录（用户级，跨 cwd 统一）。 */
export function defaultExportsRoot(): string {
	return join(resolveConfigPaths(PLUGIN_NAME).userDir, 'exports');
}

/**
 * 插件版本：目录插件自带 package.json，值是元数据里「插件版本」那一项（ADR-0104 D5）。
 *
 * 两种失败模式分开处理，不要把打包缺陷伪装成正常降级：
 * - **读不到文件**（ENOENT/EACCES：打包布局变了、package.json 没随目录分发）是边界级可降级项：
 *   留 warn 后返回 `unknown`，元数据宁可缺不可编，但必须有信号。
 * - **文件在、JSON 解析不了**是打包/构建缺陷，大声抛错（带路径上下文）——静默降级会让
 *   一份看起来完整的留档长期缺失版本出处而无人发现。
 */
export function readPluginVersion(): string {
	// 本文件在 <plugin>/export/runner.ts，插件 package.json 在其父目录
	const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));

	let raw: string;
	try {
		raw = readFileSync(pkgPath, 'utf8');
	} catch (err) {
		log.warn(
			'Cannot read plugin package.json, metadata version falls back to "unknown" | path=%s err=%s',
			pkgPath,
			String(err),
		);
		return 'unknown';
	}

	let pkg: { version?: unknown };
	try {
		pkg = JSON.parse(raw) as { version?: unknown };
	} catch (err) {
		throw new Error(`Invalid plugin package.json at ${pkgPath}: ${String(err)}`, {
			cause: err,
		});
	}

	if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
		log.warn('Plugin package.json has no version field, using "unknown" | path=%s', pkgPath);
		return 'unknown';
	}
	return pkg.version;
}

export interface RunExportOptions {
	/** 数据源根目录，写进元数据（`~/.pi/agent/sessions`） */
	sessionsRoot: string;
	exportsRoot?: string;
	pluginVersion?: string;
	piVersion?: string;
	at?: Date;
	retention?: number;
}

export interface RunExportResult {
	/** 本次导出的目录绝对路径 */
	dir: string;
	/** 目录内文件名（升序） */
	files: string[];
	/** 本次被保留策略删除的旧目录名 */
	pruned: string[];
}

export async function runAnalyticsExport(
	data: BreakdownData,
	opts: RunExportOptions,
): Promise<RunExportResult> {
	const at = opts.at ?? new Date();
	const exportsRoot = opts.exportsRoot ?? defaultExportsRoot();
	const pluginVersion = opts.pluginVersion ?? readPluginVersion();
	const piVersion = opts.piVersion ?? 'unknown';
	const retention = opts.retention;

	const snapshot = buildExportSnapshot(data);
	const dailyCsv = renderDailyCsv(snapshot);
	const breakdownCsv = renderBreakdownCsv(snapshot);
	const styles = loadReportStyles();

	// 文件名与内容生产者一对一：`run-meta.json` 的 `files` 字段与真正写盘的清单
	// 由同一处派生，不再有「两份手工清单改一处漏一处」的漂移面。
	// （内容延迟求值：html 与 meta 互相需要对方的最终文本，但文件名列表只需名字。）
	const producers: Array<{ name: string; content: () => string }> = [
		{ name: 'daily.csv', content: () => dailyCsv },
		{ name: 'breakdown.csv', content: () => breakdownCsv },
		{ name: 'index.html', content: () => renderHtmlReport(snapshot, meta, styles) },
		{ name: 'run-meta.json', content: () => renderRunMetaJson(meta) },
	];
	const fileNames = producers.map((p) => p.name).sort(compareStrings);

	const meta = buildRunMeta(data, snapshot, {
		exportedAt: at,
		sessionsRoot: opts.sessionsRoot,
		pluginVersion,
		piVersion,
		files: fileNames,
	});

	const files: ExportFile[] = producers.map((p) => ({ name: p.name, content: p.content() }));

	const sortedNames = fileNames;
	const sortedWindows = [...data.ranges.keys()].sort((a, b) => a - b);
	const dir = await writeExportSnapshot(exportsRoot, files, { at });
	log.info(
		'Snapshot exported | dir=%s files=%s windowDays=%s dailyRows=%s breakdownRows=%s',
		dir,
		sortedNames.join(','),
		sortedWindows.join('/'),
		snapshot.daily.length,
		snapshot.breakdown.length,
	);

	// 清理失败只告警：快照已经写盘，导出就算成功（工单 03 #4）。旧目录留到下次再清。
	let pruned: string[] = [];
	try {
		pruned = await pruneExports(exportsRoot, retention);
	} catch (err) {
		log.warn('Retention cleanup failed, snapshot kept as-is | %s', String(err));
	}
	if (pruned.length > 0) {
		log.info('Retention pruned %s old snapshot(s) | %s', pruned.length, pruned.join(','));
	}

	return { dir, files: sortedNames, pruned };
}
