/**
 * 判定模型能力的能力 ID。总控状态本身只有 `ui-decision` 插件一个真相来源：
 * 进程内路径（`/sleep` 面板 → `runOnce`）经 `pi.events` 的 `ui-decision:query` 查询，
 * 不在此处复制总控的校验逻辑（ADR-0184 D2）。没有该事件通路的调用方（独立夜间入口）
 * 暂停夜间质检，而不是自建一份门禁。
 */
export const CAPABILITY_CONFLICT = 'pi-sleep-memory:conflict-advice';
export const CAPABILITY_NIGHT_QC = 'pi-sleep-memory:night-quality';
