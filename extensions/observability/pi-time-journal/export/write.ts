/**
 * 落盘与保留：**共享实现**在 `@zenone/pi-analytics-export`（决策票 06 的 S2）。
 *
 * 本文件只做本插件侧的窄包装，避免调用点散落包名细节；行为（整目录原子写、
 * 只裁剪符合命名格式的目录、保留 N 份）由共享包保证，与 session-analytics 同源。
 */

export {
	EXPORT_DIR_PATTERN,
	exportDirName,
	pruneExports,
	writeExportSnapshot,
} from '@zenone/pi-analytics-export';
