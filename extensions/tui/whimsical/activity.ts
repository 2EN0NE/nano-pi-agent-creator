/**
 * 事件 → 相（phase）的纯函数层。契约见 ADR-0114。
 *
 * 一句话：working 行显示什么，只由「当下这一串原生事件」决定，
 * 不读任何磁盘历史、不看会话累计量、不算相对历史均值。
 *
 * 两个必须守住的边界（ADR-0114 D2 / D4）：
 * 1. 对象只允许四种收敛形式——命令首 token、文件 basename、workflow 模式名、秒数。
 *    绝不整条命令（参数里可能有凭证）、绝不绝对路径（working 行尾部会被裁掉，
 *    信息必须前置）。
 * 2. 不为「说不了」的状态编相：compaction / 自动重试期间 pi 自己的 indicator
 *    占线，写入会被静默忽略；abort 时 indicator 已消失。这三态不在此模块出现。
 */

import { visibleWidth } from '@earendil-works/pi-tui';

/** 相集合。新增相必须同时补齐文案池（单测会拦）。 */
export const PHASE_KEYS = [
	'digest',
	'think',
	'speak',
	'ready',
	'tool.bash',
	'tool.read',
	'tool.edit',
	'tool.search',
	'tool.other',
	'delegate',
	'failed',
	'slow',
] as const;

export type PhaseKey = (typeof PHASE_KEYS)[number];

/** 当下状态：哪一相 + 一个收敛过的对象（无对象的相为 null）。 */
export interface Activity {
	phase: PhaseKey;
	object: string | null;
}

/**
 * 对象的最大显示宽度。整句上限 16，对象留 12 给具体信息，
 * 剩下的宽度给措辞与 spinner 前缀。
 */
export const OBJECT_MAX_WIDTH = 12;

const READ_TOOLS = new Set(['read', 'view', 'open']);
const EDIT_TOOLS = new Set(['edit', 'write', 'multi_edit', 'notebook_edit']);
const SEARCH_TOOLS = new Set([
	'grep',
	'rg',
	'ffgrep',
	'find',
	'fffind',
	'glob',
	'ls',
	'ast_grep_search',
	'ast_grep_outline',
	'ast_grep_replace',
]);

function asNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 取 basename：绝对路径、多级目录、Windows 分隔符、尾随斜杠都只留最后一段。 */
export function baseName(path: string): string {
	const trimmed = path.trim().replace(/[\\/]+$/, '');
	const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
	return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

/**
 * 取命令第一个 token。跳过 `VAR=value` 前缀——本仓常见 `CI=true bash ...`，
 * 若不过滤会把 `CI=true` 当成"在跑什么"。
 */
export function firstCommandToken(command: string): string | null {
	const tokens = command
		.trim()
		.split(/\s+/)
		.filter((t) => t !== '');
	for (const token of tokens) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
		return token;
	}
	return tokens[0] ?? null;
}

/**
 * 按显示宽度裁剪对象。
 *
 * 不用 `truncateToWidth`：它会补一个 `\x1b[0m` 重置序列（用空 ellipsis 也一样），
 * 而这段文本要塞进 pi 的 loader 再被 `truncateToWidth` 处理一次，
 * 带上裸 ANSI 只会让宽度算术和可读日志都变脏。
 */
export function clipObject(raw: string | null): string | null {
	if (raw === null) return null;
	let out = '';
	for (const char of raw) {
		if (visibleWidth(out + char) > OBJECT_MAX_WIDTH) break;
		out += char;
	}
	return out;
}

function bashObject(args: unknown): string | null {
	const record = (args ?? {}) as Record<string, unknown>;
	const command = asNonEmptyString(record['command']);
	return command ? clipObject(firstCommandToken(command)) : null;
}

function pathObject(args: unknown): string | null {
	const record = (args ?? {}) as Record<string, unknown>;
	const path = asNonEmptyString(record['path']);
	return path ? clipObject(baseName(path)) : null;
}

function searchObject(args: unknown): string | null {
	const record = (args ?? {}) as Record<string, unknown>;
	const path = asNonEmptyString(record['path']);
	if (path) return clipObject(baseName(path));
	const pattern = asNonEmptyString(record['pattern']);
	return pattern ? clipObject(pattern) : null;
}

/**
 * 工具调用 → 相 + 对象。
 *
 * `args` 的类型是 `any`：真实事件里它可能是 null、数字、嵌套对象，
 * 任何非字符串都退回族级文案，不抛异常（throw 会打断事件派发）。
 */
export function describeTool(toolName: string, args: unknown): Activity {
	const name = toolName.toLowerCase();

	if (name === 'bash') return { phase: 'tool.bash', object: bashObject(args) };
	if (name === 'workflow') {
		const record = (args ?? {}) as Record<string, unknown>;
		return { phase: 'delegate', object: clipObject(asNonEmptyString(record['name'])) };
	}
	if (READ_TOOLS.has(name)) return { phase: 'tool.read', object: pathObject(args) };
	if (EDIT_TOOLS.has(name)) return { phase: 'tool.edit', object: pathObject(args) };
	if (SEARCH_TOOLS.has(name)) return { phase: 'tool.search', object: searchObject(args) };

	return { phase: 'tool.other', object: clipObject(toolName) };
}

/**
 * 流式增量 → 相。只认三种前缀，其余返回 null（不切相）。
 *
 * 调用方必须只在 `type` **变化**时调用本函数——`message_update` 每 token 触发，
 * 逐帧切相会把 TUI 刷成故障现场。
 */
export function phaseForDelta(type: string): PhaseKey | null {
	if (type.startsWith('thinking')) return 'think';
	if (type.startsWith('text')) return 'speak';
	if (type.startsWith('toolcall')) return 'ready';
	return null;
}

/** 刷新键就是相本身——同一工具族内连续调用不换句（ADR-0114 D3）。 */
export function isSamePhase(a: Activity | null, b: Activity): boolean {
	return a !== null && a.phase === b.phase;
}
