/**
 * 公共调度原因码 → 中文可读映射（ADR-0187 D6）。
 * 插件自定义原因优先展示上报的 reasonText；缺省时用本表翻译，再缺省回退为原始码（安全可读）。
 */
const REASON_LABELS = {
	ok: '成功',
	'schedule-skipped-once': '已设置单次跳过',
	'schedule-gate-disabled': '调度总控已禁用',
	'schedule-gate-unreadable': '调度总控不可读取（按禁止处理）',
	'env-file-insecure': '私有调度凭证权限过宽',
	'env-file-invalid': '私有调度凭证格式无效',
	'no-env-file': '未同步私有调度凭证',
	'credential-missing': '凭证环境变量未设置',
	'outside-window': '不在执行时间窗口',
	'already-ran-window': '本窗口已自动执行过',
	'run-locked': '已有任务在运行',
};

export function describeScheduleReason(reason, reasonText) {
	const text = typeof reasonText === 'string' ? reasonText.trim() : '';
	if (text) return text;
	if (typeof reason !== 'string' || !reason.trim()) return '无原因说明';
	return REASON_LABELS[reason] ?? reason;
}
