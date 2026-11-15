/**
 * 落盘与保留：**共享实现**在 `@zenone/pi-analytics-export`（决策票 06 的 S2）。
 *
 * 本文件保留本插件侧的窄包装（名字与签名不变），行为由共享包保证：
 * 整目录原子写、只裁剪符合命名格式的目录、保留 N 份。
 *
 * 历史理由（仍成立）：落点是**用户级** `~/.pi/agent/extensions-data/session-analytics/exports/`——
 * 这个扩展装在 `user-install` profile 上，会在任何项目的 cwd 里被打开；锚在仓库 `tmp/`
 * 会让导出散落在走过的每个项目里，还会污染别人仓库的 `git status`。
 */
export {
	EXPORT_DIR_PATTERN,
	EXPORT_RETENTION,
	exportDirName,
	pruneExports,
	writeExportSnapshot,
	type ExportFile,
} from '@zenone/pi-analytics-export';
