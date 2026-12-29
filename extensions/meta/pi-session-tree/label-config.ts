/**
 * 快速打标的配置层（ADR-0178 D5）：`/label` 与 leader 快捷键的配置，
 * 原先住在 `session-tree-label`，现并入 `pi-session-tree` 的配置。
 *
 * 形状：`{ leaderKey, labels: [{ key, label, aliases, description }], timeout }`，
 * 与 `rules`（tag 规则）并列。纯函数在这里，文件 I/O 在扩展入口。
 */

export interface LabelEntry {
	/** 快捷键字母（如 "g"） */
	key: string;
	/** 标签值（如 "好"） */
	label: string;
	/** 命令别名（如 ["good", "g"]） */
	aliases?: string[];
	/** 人类可读描述 */
	description?: string;
}

export interface LabelMarkConfig {
	/** 激活标签模式的快捷键（如 "alt+."） */
	leaderKey: string;
	/** 标签映射表 */
	labels: LabelEntry[];
	/** 标签模式超时毫秒数 */
	timeout: number;
}

export const DEFAULT_LABEL_MARK_CONFIG: LabelMarkConfig = {
	leaderKey: 'alt+.',
	labels: [
		{ key: 'g', label: '好', aliases: ['good', 'g'], description: '回答质量好' },
		{ key: 'b', label: '差', aliases: ['bad', 'b'], description: '回答质量差' },
	],
	timeout: 2000,
};

/** 新配置里出现任一这些键 = 用户已把打标配置迁移到 `pi-session-tree`。 */
const LABEL_MARK_KEYS = ['leaderKey', 'labels', 'timeout'] as const;

export interface LabelMarkConfigResolution {
	config: LabelMarkConfig;
	/** 是否来自旧 `session-tree-label` 配置（调用方须 `log.warn` 提示迁移） */
	migratedFromLegacy: boolean;
}

function cloneDefault(): LabelMarkConfig {
	return {
		leaderKey: DEFAULT_LABEL_MARK_CONFIG.leaderKey,
		timeout: DEFAULT_LABEL_MARK_CONFIG.timeout,
		labels: DEFAULT_LABEL_MARK_CONFIG.labels.map((l) => ({ ...l })),
	};
}

function normalizeEntry(raw: unknown): LabelEntry | null {
	if (raw === null || typeof raw !== 'object') return null;
	const item = raw as Record<string, unknown>;
	if (typeof item.key !== 'string' || item.key.trim() === '') return null;
	if (typeof item.label !== 'string' || item.label.trim() === '') return null;
	const entry: LabelEntry = { key: item.key.trim(), label: item.label.trim() };
	if (Array.isArray(item.aliases)) {
		const aliases = item.aliases.filter((a): a is string => typeof a === 'string' && a !== '');
		if (aliases.length > 0) entry.aliases = aliases;
	}
	if (typeof item.description === 'string' && item.description !== '') {
		entry.description = item.description;
	}
	return entry;
}

function overlay(base: LabelMarkConfig, layer: Record<string, unknown> | null): LabelMarkConfig {
	if (!layer) return base;
	const out: LabelMarkConfig = { ...base };
	if (typeof layer.leaderKey === 'string' && layer.leaderKey.trim() !== '') {
		out.leaderKey = layer.leaderKey.trim();
	}
	if (typeof layer.timeout === 'number' && Number.isFinite(layer.timeout) && layer.timeout > 0) {
		out.timeout = layer.timeout;
	}
	if (Array.isArray(layer.labels)) {
		// 数组替换（与 @zenone/pi-config 的合并语义一致）
		const labels = layer.labels
			.map(normalizeEntry)
			.filter((entry): entry is LabelEntry => entry !== null);
		if (labels.length > 0) out.labels = labels;
	}
	return out;
}

/**
 * 解析打标配置：新配置（`pi-session-tree` 的 user/project 层）里有任一打标键就按新配置走；
 * 否则退回**旧路径** `session-tree-label` 的 user/project 层兜底读一次（ADR-0178 D5）。
 * 两层参数均为 null 表示该层文件不存在。
 */
export function resolveLabelMarkConfig(
	nextLayers: ReadonlyArray<Record<string, unknown> | null>,
	legacyLayers: ReadonlyArray<Record<string, unknown> | null>,
): LabelMarkConfigResolution {
	const nextHas = nextLayers.some(
		(layer) =>
			layer !== null &&
			typeof layer === 'object' &&
			LABEL_MARK_KEYS.some((key) => key in layer),
	);
	if (nextHas) {
		let config = cloneDefault();
		for (const layer of nextLayers) config = overlay(config, layer);
		return { config, migratedFromLegacy: false };
	}
	if (legacyLayers.some((layer) => layer !== null)) {
		let config = cloneDefault();
		for (const layer of legacyLayers) config = overlay(config, layer);
		return { config, migratedFromLegacy: true };
	}
	return { config: cloneDefault(), migratedFromLegacy: false };
}

/** `g=好 b=差` 形态的提示串（notify / 日志共用）。 */
export function buildLabelHint(labels: readonly LabelEntry[]): string {
	return labels.map((l) => `${l.key}=${l.label}`).join(' ');
}
