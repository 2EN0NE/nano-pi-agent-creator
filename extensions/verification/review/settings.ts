/**
 * review / settings — 设置的命令化入口与声明表（ADR-0146 D5）
 *
 * 为什么要有这一层：同一个「改上限」动作有两个入口（面板与命令），若各写一遍校验与写入，
 * 就会出现「命令改了、面板显示旧的」。所以**解析**与**写入**都在这里，面板只调同一个函数。
 *
 * 命令声明表同时是面板 `? 帮助` 的唯一来源——帮助不另写一份文案。
 */

import type { LoopFixingMode } from './state.js';
import {
	DEFAULT_BLOCKING_LEVELS,
	parseBlockingLevels,
	parseMaxPasses,
	type BlockingLevel,
} from './config.js';

export const OPEN_SETTINGS_VALUE = 'openReviewSettings';

export interface ReviewCommandDecl {
	name: string;
	args?: string;
	description: string;
}

/** 公开命令声明（面板内 `? 帮助` 的渲染源；新增命令必须进表） */
export const REVIEW_COMMANDS: readonly ReviewCommandDecl[] = [
	{
		name: '/review',
		args: '[目标]',
		description:
			'打开选择器；或直接指定目标（staged / uncommitted / branch / commit / since / folder / pr）',
	},
	{
		name: '/review resume',
		description: '恢复被打断的循环修复（重做审查轮或按当前工作区重审下一轮）',
	},
	{
		name: '/review-end',
		description: '结束评审（代码与文稿统一）：仅返回（不需要模型）/ 返回并修复 / 返回并总结',
	},
	{
		name: '/review setting',
		description: '显示当前循环策略（轮次上限、收敛判定等级与来源、模式）',
	},
	{
		name: '/review setting max-passes',
		args: '<1–50> [--scope user|project]',
		description: '设置循环轮次上限（缺省写用户级）',
	},
	{
		name: '/review setting blocking-levels',
		args: '<P0,P1,…> [--scope user|project]',
		description: '设置阻止收敛的优先级（默认 P0,P1）',
	},
	{
		name: '/review setting mode',
		args: '<off|branch|main>',
		description: '设置本会话的循环修复模式（不写盘，随会话结束）',
	},
	{
		name: '/review setting instructions',
		args: '<文本|--clear>',
		description: '设置/清除该方案的自定义审查指令（仅本会话）',
	},
];

export type SettingAction =
	| { kind: 'show' }
	| { kind: 'max-passes'; value: number; scope: 'user' | 'project' }
	| { kind: 'blocking-levels'; levels: BlockingLevel[]; scope: 'user' | 'project' }
	| { kind: 'mode'; mode: LoopFixingMode }
	/** `text` 缺省 = 清除该方案的自定义审查指令 */
	| { kind: 'instructions'; text?: string };

/**
 * 循环修复模式的三档（**唯一**声明处；`index.ts` 的 `LOOP_FIXING_MODES` 是它的再导出）。
 *
 * 顺序 = 面板 `Space` 的切换顺序：**分支修复先、主线修复后**（ADR-0153 D3）。
 * 理由是代价递增：分支修复改的是审查旁支，主线不受影响；主线修复会把修复过程的工具输出
 * 写进主线上下文。三档的审查行为完全相同（ADR-0136 D1），不因这个次序变化。
 */
export const LOOP_FIXING_MODES: readonly LoopFixingMode[] = ['off', 'branch', 'main'];

/**
 * 未记录模式时的默认值（ADR-0153 D4）。
 *
 * 只对「没有记录过模式」的方案生效；历史条目里的 `loopFixingEnabled: false` / 三态值一律按记录读
 * （ADR-0136 D6 的迁移矩阵不变）。注意「没记录过」包含大量既有用户——模式是会话级、从不落盘
 * （只有显式选过才写进 session entry），所以他们也会拿到这个默认值；「显式选过」与「只是默认值」
 * 的区别由 `isLoopModeExplicit()` 守住，用于单条提交档的拦截/降级判断（ADR-0153 D4 修订）。
 */
export const DEFAULT_LOOP_FIXING_MODE: LoopFixingMode = 'branch';

/** 解析 `/review setting …` 的参数；错误必须给出可读原因与用法 */
export function parseSettingArgs(
	args: string[],
): { ok: true; action: SettingAction } | { ok: false; error: string } {
	if (args.length === 0) return { ok: true, action: { kind: 'show' } };

	const sub = args[0].toLowerCase();
	const rest = args.slice(1);

	if (sub === 'mode') return parseModeArgs(rest);
	if (sub === 'instructions') return parseInstructionsArgs(rest);
	if (sub === 'max-passes') return parseMaxPassesArgs(rest);
	if (sub === 'blocking-levels') return parseBlockingLevelsArgs(rest);

	return {
		ok: false,
		error: `未知设置项「${sub}」：可选 max-passes / blocking-levels / mode / instructions`,
	};
}

function parseModeArgs(
	rest: string[],
): { ok: true; action: SettingAction } | { ok: false; error: string } {
	const mode = rest[0]?.toLowerCase();
	if (!mode) return { ok: false, error: '缺少模式：off / branch / main' };
	if (!(LOOP_FIXING_MODES as readonly string[]).includes(mode)) {
		return { ok: false, error: `未知模式「${mode}」：可选 off / branch / main` };
	}
	return { ok: true, action: { kind: 'mode', mode: mode as LoopFixingMode } };
}

function parseInstructionsArgs(
	rest: string[],
): { ok: true; action: SettingAction } | { ok: false; error: string } {
	const text = rest.join(' ').trim();
	if (!text) {
		return {
			ok: false,
			error: '缺少内容：/review setting instructions <文本>（清除用 --clear）',
		};
	}
	if (text === '--clear') return { ok: true, action: { kind: 'instructions' } };
	return { ok: true, action: { kind: 'instructions', text } };
}

/**
 * 解析设置项**值之后**的 `--scope user|project`（`tokens[0]` 应是 `--scope`）。
 *
 * 只认 `--scope user|project` 这一种写法：把 `--scope=project` 当未知参数会静默
 * 写到用户级，而用户以为自己改的是项目级——所以未知 token 一律拒绝，不忽略。
 */
function parseScopeArgs(
	tokens: string[],
): { ok: true; scope: 'user' | 'project' } | { ok: false; error: string } {
	let scope: 'user' | 'project' = 'user';
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] !== '--scope') {
			return { ok: false, error: `未知参数「${tokens[i]}」：只支持 --scope user|project` };
		}
		const value = tokens[i + 1]?.toLowerCase();
		if (value !== 'user' && value !== 'project') {
			return { ok: false, error: '--scope 只接受 user 或 project' };
		}
		scope = value;
		i += 1;
	}
	return { ok: true, scope };
}

function parseMaxPassesArgs(
	rest: string[],
): { ok: true; action: SettingAction } | { ok: false; error: string } {
	const raw = rest[0];
	if (!raw) return { ok: false, error: '缺少数值：/review setting max-passes <1–50>' };
	// 复用配置层的校验，避免命令与面板两套规则
	const check = parseMaxPasses(raw);
	if (!check.ok) return { ok: false, error: check.reason };

	// 上限只吃一个值：值之后只允许 `--scope user|project`，其余 token 一律拒绝
	// （`--scope=project` 当未知参数处理，否则会静默写到用户级而用户以为改了项目级）
	const scopeAt = rest.indexOf('--scope');
	if (scopeAt === -1 && rest.length > 1) {
		return { ok: false, error: `未知参数「${rest[1]}」：只支持 --scope user|project` };
	}
	const scopeResult = parseScopeArgs(scopeAt === -1 ? [] : rest.slice(scopeAt));
	if (!scopeResult.ok) return { ok: false, error: scopeResult.error };
	return {
		ok: true,
		action: { kind: 'max-passes', value: check.value, scope: scopeResult.scope },
	};
}

function parseBlockingLevelsArgs(
	rest: string[],
): { ok: true; action: SettingAction } | { ok: false; error: string } {
	// 等级可以用逗号/顿号分隔，也可以**空格分隔**（`P0 P1`）：后者在命令层被 tokenize
	// 拆成多个 token，故把 `--scope` 之前的所有 token 拼回去再交给配置层同一份校验。
	const scopeAt = rest.indexOf('--scope');
	const valueTokens = scopeAt === -1 ? rest : rest.slice(0, scopeAt);
	if (valueTokens.length === 0) {
		return {
			ok: false,
			error: `缺少数值：/review setting blocking-levels ${DEFAULT_BLOCKING_LEVELS.join(',')}`,
		};
	}
	// `--scope=project` 这类写法不能被当成等级（否则报「未知等级」会把人引向错方向）
	const stray = valueTokens.find((token) => token.startsWith('--'));
	if (stray) return { ok: false, error: `未知参数「${stray}」：只支持 --scope user|project` };
	// 与 max-passes 同一套校验（复用 config 层，面板与命令不分叉）
	const check = parseBlockingLevels(valueTokens.join(','));
	if (!check.ok) return { ok: false, error: check.reason };

	const scopeResult = parseScopeArgs(scopeAt === -1 ? [] : rest.slice(scopeAt));
	if (!scopeResult.ok) return { ok: false, error: scopeResult.error };
	return {
		ok: true,
		action: { kind: 'blocking-levels', levels: check.value, scope: scopeResult.scope },
	};
}

/** 上限的预设档：面板 Space 循环切换（任意值走命令） */
export const MAX_PASSES_PRESETS: readonly number[] = [3, 5, 10, 20, 50];

/** 下一个预设：当前值不在表内时取第一个更大的，否则回到最小 */
export function nextMaxPasses(current: number): number {
	const next = MAX_PASSES_PRESETS.find((value) => value > current);
	return next ?? MAX_PASSES_PRESETS[0];
}

/** 阻塞等级的预设阶梯：越往后越严（P0 → P0/P1 → +P2 → +P3） */
export const BLOCKING_LEVEL_PRESETS: readonly (readonly BlockingLevel[])[] = [
	['P0'],
	['P0', 'P1'],
	['P0', 'P1', 'P2'],
	['P0', 'P1', 'P2', 'P3'],
];

/** 下一个阻塞等级预设；当前值不在阶梯上时回到「与它最接近的下一档」，找不到则回第一档 */
export function nextBlockingLevels(current: readonly string[]): BlockingLevel[] {
	const index = BLOCKING_LEVEL_PRESETS.findIndex(
		(preset) => preset.join(',') === current.join(','),
	);
	if (index >= 0) return [...BLOCKING_LEVEL_PRESETS[(index + 1) % BLOCKING_LEVEL_PRESETS.length]];
	// 自定义组合（如只用 P2）：按「比当前更严的最近一档」继续，避免切一下就回到最宽
	const widened = BLOCKING_LEVEL_PRESETS.find((preset) =>
		current.every((level) => preset.includes(level as BlockingLevel)),
	);
	return [...(widened ?? BLOCKING_LEVEL_PRESETS[0])];
}

/** 循环修复模式的下一个档（Space 切换） */
export function nextLoopMode(current: LoopFixingMode): LoopFixingMode {
	const index = LOOP_FIXING_MODES.indexOf(current);
	return LOOP_FIXING_MODES[(index + 1) % LOOP_FIXING_MODES.length];
}

/**
 * 配置来源的中文标签（面板与 `/review setting` 的显示用）。
 *
 * 面板是给人看的：`来源 project` 这类内部枚举按
 * `docs/ui/template-ui/tui-interaction-patterns.md`「术语中文化」不外露，
 * 措辞与 ADR-0146 D5 的「项目级/用户级/默认」一致。未知值原样返回（不吞掉新层）。
 */
const CONFIG_SOURCE_LABELS: Record<string, string> = {
	default: '默认',
	user: '用户级',
	project: '项目级',
	session: '会话级',
};

export function configSourceLabel(source: string): string {
	return CONFIG_SOURCE_LABELS[source] ?? source;
}
