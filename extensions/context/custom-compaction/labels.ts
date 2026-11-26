/**
 * 面向用户的标签映射（纯数据，无 IO）。
 *
 * 面板与预览里出现的都是"给人看的词"，不要直接暴露内部 id / 英文档位：
 * UAT 反馈 `-> smart-compact` 这类写法看不懂。
 * 单独成模块（不放在 policy.ts）是为了让 TUI 组件不必依赖 policy.ts 的 fs/pi-config 依赖。
 */

const METHOD_LABELS: Record<string, string> = {
	default: '默认摘要',
	'smart-compact': 'Smart 压缩',
	passthrough: '直通(不压缩)',
	wait: '不压缩',
};

export function methodLabel(id: string): string {
	return METHOD_LABELS[id] ?? id;
}
