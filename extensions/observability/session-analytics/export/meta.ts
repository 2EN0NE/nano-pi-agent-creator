/**
 * 导出元数据：让留档**自述出处**。
 *
 * 一份 CSV 没有出处就不是留档——三个月后没人能说明它是哪台机器、哪段时间、
 * 按什么口径算出来的，也无法判断跑的时候有没有会话读失败。
 * 人可读产物（`index.html`）必须把这里的内容显示在页面上，而不是要求读者去翻 JSON。
 */
import type { BreakdownData } from '../index.ts';
import { EXPORT_METRICS, snapshotFingerprint } from './snapshot.ts';
import type { ExportSnapshot } from './snapshot.ts';

export interface RunMeta {
	/** 用户按下导出键的时刻（UTC ISO 8601） */
	exportedAt: string;
	/**
	 * 扫描窗口的**锚定时刻**（UTC ISO 8601）。
	 *
	 * 窗口边界（7/30/90 天各到哪里）与所有数值都以它为准：它在解析开始前取定，
	 * 解析耗时（几秒到几分钟）不影响窗口边界。**不是**「解析完成时刻」。
	 *
	 * 与 `exportedAt` 不是同一件事：面板可以开着很久再导出，那时数值仍来自锚定时刻。
	 * 留档要能判断「这份数字覆盖到什么时候」，只有 exportedAt 会错位。
	 */
	scannedAt: string;
	plugin: { name: string; version: string };
	piVersion: string;
	source: {
		/** 数据源根目录（`~/.pi/agent/sessions`） */
		sessionsRoot: string;
		/** 扫描到的会话文件数 */
		filesScanned: number;
		/** 成功解析的会话数（其余为空会话/不可解析/中断） */
		sessionsParsed: number;
	};
	windows: { days: number; from: string; to: string }[];
	/** 口径自述：每个视图导出了哪些 metric 档 */
	metricTaxonomy: { view: string; metrics: string[] }[];
	/** 本目录内含的文件名 */
	files: string[];
	/** 快照指纹（sha256） */
	fingerprint: string;
}

export interface BuildRunMetaOptions {
	exportedAt: Date;
	sessionsRoot: string;
	pluginVersion: string;
	piVersion: string;
	files: string[];
}

export function buildRunMeta(
	data: BreakdownData,
	snapshot: ExportSnapshot,
	opts: BuildRunMetaOptions,
): RunMeta {
	const windows = [...data.ranges.keys()]
		.sort((a, b) => a - b)
		.map((days) => {
			const range = data.ranges.get(days)!;
			return {
				days,
				from: range.days[0]!.dayKeyLocal,
				to: range.days[range.days.length - 1]!.dayKeyLocal,
			};
		});

	return {
		exportedAt: opts.exportedAt.toISOString(),
		scannedAt: data.generatedAt.toISOString(),
		plugin: { name: 'session-analytics', version: opts.pluginVersion },
		piVersion: opts.piVersion,
		source: {
			sessionsRoot: opts.sessionsRoot,
			filesScanned: data.scanStats.filesScanned,
			sessionsParsed: data.scanStats.sessionsParsed,
		},
		windows,
		metricTaxonomy: Object.entries(EXPORT_METRICS).map(([view, metrics]) => ({
			view,
			metrics: [...metrics],
		})),
		files: [...opts.files],
		fingerprint: snapshotFingerprint(snapshot),
	};
}

export function renderRunMetaJson(meta: RunMeta): string {
	return JSON.stringify(meta, null, 2) + '\n';
}
