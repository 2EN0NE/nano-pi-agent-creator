/**
 * 俏皮话文案池。契约见 ADR-0114（D2 对象收敛 / D6 负面中性化）。
 *
 * 三条不变量（单测强制，改动本文件前先读）：
 * 1. `PHASE_KEYS` 每个相都必须有 ≥4 句，池里不许有孤儿 key。
 * 2. 每句至少含一个占位符（`{obj}` / `{n}` / `{s}`）——「正在努力…」这类零信息句
 *    正是本次改造要消灭的东西。
 * 3. 渲染后（对象取最长值）`visibleWidth ≤ 16`：working 行由 pi 单行截断，
 *    超出部分被无声吃掉，所以信息必须前置、句子必须短。
 *
 * 语气：同事感、轻微自嘲、不卖萌。禁双宽 emoji（TUI 规范）。
 */

import type { PhaseKey } from './activity.js';

/**
 * 整句渲染后的最大显示宽度（spinner 与缩进由 pi 负责，不在其中）。
 *
 * 28 是实测下限而非拍脑袋：对象上限 12 个显示列，中文措辞（含「第 N 轮」）再占
 * 10~13 列。早期草案定的 16 在中文 + 对象下**无法成立**（最短的合规句也 17 列），
 * 已在 ADR-0114 修订记录里改成 28。
 */
export const MESSAGE_MAX_WIDTH = 28;

/**
 * 对象缺省时的兜底词——不能让文案里出现裸 `{obj}`。
 * 只登记真正用到 `{obj}` 的相；`digest` / `think` / `speak` 的模板不含该槽位。
 */
const OBJECT_FALLBACK: Partial<Record<PhaseKey, string>> = {
	ready: '工具',
	'tool.bash': '命令',
	'tool.read': '文件',
	'tool.edit': '文件',
	'tool.search': '检索',
	'tool.other': '工具',
	delegate: '帮手',
	failed: '工具',
	slow: '一会儿',
};

export const MESSAGES: Record<PhaseKey, readonly string[]> = {
	// 刚收到问题，还没开始想
	digest: [
		'第 {n} 轮开工，先看现场',
		'收到，第 {n} 轮摸个底',
		'第 {n} 轮，先探个路',
		'第 {n} 轮，读一遍再动',
	],

	// 正在推理
	think: [
		'第 {n} 轮，捋一捋',
		'想想第 {n} 轮怎么走',
		'第 {n} 轮，推演一下',
		'琢磨第 {n} 轮的路子',
	],

	// 正在输出正文
	speak: ['第 {n} 轮，组织语言', '写着呢，第 {n} 轮', '第 {n} 轮，边说边想', '第 {n} 轮，码字中'],

	// 工具调用已发出、尚未开始执行
	ready: ['准备动 {obj}', '要动手了：{obj}', '下一手是 {obj}', '{obj} 就位，动手'],

	// 执行期按工具族细分（ADR-0154 D1：对象是动词或动词 + 子命令词）
	'tool.bash': ['正在跑 {obj}', '{obj} 跑起来了', '跑了条 {obj}', '{obj}，等结果'],
	'tool.read': ['正在读 {obj}', '翻一翻 {obj}', '看下 {obj}', '{obj} 过一遍'],
	'tool.edit': ['正在改 {obj}', '动刀 {obj}', '{obj} 里补几行', '改改 {obj}'],
	'tool.search': ['正在搜 {obj}', '按 {obj} 翻一遍', '找找 {obj}', '{obj} 在哪'],
	'tool.other': ['正在调 {obj}', '{obj} 上场', '用一下 {obj}', '{obj} 干活中'],

	// 派活：workflow 子 agent 在独立 session 跑，只能说「派了」，说不到里面（D8）
	delegate: ['派活：{obj}', '放出去跑 {obj}', '{obj} 交给帮手了', '派了 {obj}，我等着'],

	// 工具失败：中性调侃，不染色（D6）
	failed: ['{obj} 这条没跑通', '{obj} 撞墙了', '{obj} 没成，换招', '{obj} 报错，接着看'],

	// 执行超长：带真实秒数，pi 界面本身不显示耗时（D6 / D7）
	slow: ['磨了 {obj}，还在跑', '跑了 {obj}，没停', '{obj} 过去，仍在跑', '真能磨：{obj}'],
};

export interface MessageArgs {
	/** 收敛过的对象；为 null 时按相取兜底词 */
	object: string | null;
	/** 1 起的轮次 */
	turn: number;
	/** slow 相的真实秒数 */
	seconds: number;
}

/** 渲染一条模板。未知占位符原样保留（由单测负责挡住）。 */
export function renderMessage(template: string, phase: PhaseKey, args: MessageArgs): string {
	return template
		.replaceAll('{obj}', args.object ?? OBJECT_FALLBACK[phase] ?? '这个')
		.replaceAll('{n}', String(args.turn))
		.replaceAll('{s}', String(args.seconds))
		.replaceAll('{n}s', `${args.seconds}s`);
}

/**
 * 从相池里挑一句并渲染。
 *
 * `previous` 用来排除上一句：纯随机会有 1/len 的概率连撞同一句，
 * 观感像卡住了（ADR-0114 D3）。
 */
export function pickMessage(
	phase: PhaseKey,
	args: MessageArgs,
	previous: string | null,
	random: () => number = Math.random,
): string {
	const pool = MESSAGES[phase];
	if (pool.length === 0) return '';

	let index = Math.floor(random() * pool.length) % pool.length;
	const candidate = renderMessage(pool[index] ?? '', phase, args);

	// 连撞同一句观感像卡住——换下一句（池 ≥4 由单测保证）
	if (pool.length > 1 && candidate === previous) index = (index + 1) % pool.length;

	return renderMessage(pool[index] ?? '', phase, args);
}
