/**
 * 事件 → 相（phase）的纯函数层。契约见 ADR-0114。
 *
 * 一句话：working 行显示什么，只由「当下这一串原生事件」决定，
 * 不读任何磁盘历史、不看会话累计量、不算相对历史均值。
 *
 * 两个必须守住的边界（ADR-0114 D2 / D4）：
 * 1. 对象只允许四种收敛形式——命令对象（动词 + 子命令词）、文件 basename、
 *    workflow 模式名、秒数。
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
 * 命令对象的子命令词宽度上限（ADR-0154 D1 新增常量）。
 *
 * 与 `OBJECT_MAX_WIDTH` 分开：整对象上限管的是「工作线一共能放多少」，
 * 这个只管「第二个词值不值得占位」——`whimsical-probe` 这种长 token 宁可丢掉。
 */
export const SUBCOMMAND_MAX_WIDTH = 12;

/**
 * 段首命中即**整段跳过**的词（ADR-0154 D1 第 1 类）。
 *
 * 名字别读成「目录切换类」：`export` / `set` / `unset` 不改 cwd。它们的共同点是
 * **不决定这条命令做什么**——`cd /x` 这一整段对「在跑什么」零信息，连它的参数一起丢。
 */
const SKIP_SEGMENT = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'unset']);

/**
 * 包装器 → **带值短选项**登记表（ADR-0154「裁决注记」的登记表，逐字对应）。
 *
 * 为什么必须按包装器而不是按字母：同一个字母在不同包装器上含义不同——
 * `sudo -n`（non-interactive，无值）与 `nice -n 10`（有值）。一张全局表表达不了，
 * 这也是 D1 第 3 条当初被挂起待裁决的原因。未登记的字母一律**只跳自身**（保守：
 * 宁可让参数顶到动词位被形状规则挡掉，也不要吞掉真正的动词）。
 *
 * 登记表是对象字面量，**成员判定必须用 `Object.hasOwn`**：`WRAPPER_VALUE_SHORT[token]`
 * 会把原型链上的 `constructor` / `toString` / `valueOf` 读成「已登记的包装器」。
 */
const WRAPPER_VALUE_SHORT: Record<string, ReadonlySet<string>> = {
	sudo: new Set(['u', 'g', 'p', 'C', 'D', 'h', 'r', 't', 'U', 'a']),
	nice: new Set(['n']),
	timeout: new Set(['s', 'k']),
	xargs: new Set(['n', 'I', 'd', 'P', 'L', 's', 'E']),
	env: new Set(['u', 'C', 'P']),
	exec: new Set(['a']),
	nohup: new Set(),
	command: new Set(),
	time: new Set(),
};

/** `VAR=value` 前缀（不决定命令做什么，段内直接跳过）。 */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * 动词的禁用字符（ADR-0154 D1 判据「对象里永不出现」的那批）。
 *
 * 大写也算禁用：`RUN` / `Makefile` 这类 token 多半是参数或变量值顶到了动词位，
 * 与其猜，不如让对象为空只说相。
 *
 * `(` `)` `{` `}` 是**分组残符**（`(cd /x && npm test)` 的段首是 `(cd`）：它们不是命令，
 * 留着只会让对象比 `<cd` 更没有信息量，故一并 fail-closed（ADR-0154 修订记录 · 实施期勘误）。
 */
const VERB_BANNED = /[A-Z=/:?@"'`\\$(){}\s]/;

/** 子命令词形状：小写短标识符。带 `/` `=` 或大写的 token 一律不合格。 */
const SUBCOMMAND_SHAPE = /^[a-z][a-z0-9-]*$/;

/** 按命令分隔符分段（`&&` / `||` / `;` / 管道 / 换行），保留顺序。 */
function splitSegments(command: string): string[] {
	return command
		.split(/\n|&&|\|\||;|(?<!\|)\|(?!\|)/)
		.map((segment) => segment.trim())
		.filter((segment) => segment !== '');
}

function tokenizeSegment(segment: string): string[] {
	return segment.split(/\s+/).filter((token) => token !== '');
}

/**
 * 包装器自己的参数区：跳过「值」直到遇到真正的命令词。
 *
 * 三条规则见 ADR-0154「裁决注记」：长选项只跳自身；短选项按登记表决定是否连带跳一个取值；
 * 纯数字直接跳过（`timeout 30` / `xargs -n 3` 的取值口径不同，但都不该顶到动词位）。
 *
 * 取值**粘在同一个 token** 里（`-n10` / `-uroot` / `-n3`）时只跳自身：那种写法没有
 * 「紧随的取值」，把下一个 token 当取值会吞掉真动词（`nice -n10 npm test` → `test`）。
 */
function skipWrapperArgs(tokens: string[], start: number, valueShort: ReadonlySet<string>): number {
	let i = start;
	while (i < tokens.length) {
		const token = tokens[i]!;
		if (/^\d+$/.test(token)) {
			i++;
			continue;
		}
		if (token === '--') return i + 1; // 选项结束，下一个就是命令
		if (token.startsWith('--')) {
			i++;
			continue;
		}
		if (token.startsWith('-') && token.length > 1) {
			// length === 2 才是「选项 + 独立取值」形态；更长说明取值已粘连在本 token 内
			const attached = token.length > 2;
			const takesValue = !attached && valueShort.has(token[1]!);
			i++;
			if (takesValue && i < tokens.length) i++;
			continue;
		}
		break;
	}
	return i;
}

/** 子命令词：形状与宽度都合格才拼上，否则只有动词。 */
function subcommandOf(token: string | undefined): string | null {
	if (!token) return null;
	if (!SUBCOMMAND_SHAPE.test(token)) return null;
	if (token.length > SUBCOMMAND_MAX_WIDTH) return null;
	return token;
}

/** 单段的动词（跳过赋值前缀、整段跳过的词、包装器及其参数）。 */
function segmentVerb(tokens: string[]): { verb: string; sub: string | null } | null {
	let i = 0;
	while (i < tokens.length && ASSIGNMENT.test(tokens[i]!)) i++;
	if (i >= tokens.length) return null;
	if (SKIP_SEGMENT.has(baseName(tokens[i]!))) return null;

	while (i < tokens.length) {
		const token = tokens[i]!;
		if (ASSIGNMENT.test(token)) {
			i++;
			continue;
		}
		// 判定用 `baseName`——与上面的整段跳过同口径：`/usr/bin/env npm test` 若按原文
		// 查表就不算包装器，`/usr/bin/env` 会顶到动词位、命中 `VERB_BANNED` 里的 `/`
		// 进而把整个对象作废（`null`），真命令 `npm test` 完全不参与。
		const name = baseName(token);
		// `Object.hasOwn` 而不是 `WRAPPER_VALUE_SHORT[name] !== undefined`：后者会顺着
		// 原型链把 `constructor` / `toString` / `valueOf` 读成「已登记的包装器」，
		// 紧随的短选项再让 `valueShort.has()` 抛 TypeError（命令名恰好是原型成员时）。
		if (!Object.hasOwn(WRAPPER_VALUE_SHORT, name)) break;
		i = skipWrapperArgs(tokens, i + 1, WRAPPER_VALUE_SHORT[name]!);
	}

	if (i >= tokens.length) return null;
	return { verb: tokens[i]!, sub: subcommandOf(tokens[i + 1]) };
}

/**
 * 命令文本 → 命令对象（ADR-0154 D1）。
 *
 * 逐段推进：整段跳过的词（`cd` 等）看下一段；遇到第一个有动词的段就定案。
 * 动词形状不合格时**返回 null 而不是回退**到下一个 token——回退等于把参数摆上信息位，
 * 那正是本次修订要消灭的现象。
 *
 * 两词对象超 `OBJECT_MAX_WIDTH` 时**退回单词**，不做跨词裁剪：`SUBCOMMAND_MAX_WIDTH`
 * 与 `OBJECT_MAX_WIDTH` 同为 12，跨词裁剪会把 `docker compose` 切成 `docker compo`
 * ——词中切断比少一个词更没信息量（ADR-0154 修订记录 · 实施期勘误）。
 */
export function commandObject(command: string): string | null {
	for (const segment of splitSegments(command)) {
		const found = segmentVerb(tokenizeSegment(segment));
		if (!found) continue;
		if (found.verb.startsWith('-') || VERB_BANNED.test(found.verb)) return null;
		if (!found.sub) return clipObject(found.verb);
		const pair = `${found.verb} ${found.sub}`;
		return visibleWidth(pair) > OBJECT_MAX_WIDTH ? clipObject(found.verb) : pair;
	}
	return null;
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
	return command ? commandObject(command) : null;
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
