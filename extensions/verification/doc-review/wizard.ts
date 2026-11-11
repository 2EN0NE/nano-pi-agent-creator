/**
 * doc-review / wizard — 交互步骤机（纯逻辑，无 UI、无 IO）
 *
 * 两条交互约定（用户明确要求）：
 *  1. **ESC = 返回上一级**，全局一致；只有在第一屏按 ESC 才算取消整个命令。
 *  2. **上一屏确定的状态要带到下一屏并展示**（`contextLine`），用户看得见自己已经选了什么，
 *     才敢继续往下走。
 *
 * 这里只回答两个问题：**这一屏该不该出现**、**已经确定了哪些东西**。
 * 真正的面板调用在 index.ts。
 */

import { checkEqualParts } from './chunking.js';
import {
	binaryRejection,
	inspectDoc,
	oversizedLineRejection,
	type DocCapabilities,
} from './format.js';
import { HARD_MAX_BYTES, HARD_MAX_LINES, type ChunkStrategy, type DocType } from './types.js';

export type StepId = 'type' | 'target' | 'source' | 'strategy' | 'parts' | 'mode';

/** 固定顺序；后退时按"实际访问过的步骤"回退，跳过被 CLI 参数跳过的屏 */
export const STEP_ORDER: readonly StepId[] = [
	'type',
	'target',
	'source',
	'strategy',
	'parts',
	'mode',
];

export interface WizardState {
	type?: DocType;
	path?: string;
	sourcePath?: string;
	strategy?: ChunkStrategy;
	parts?: number;
	loop?: boolean;
	fresh?: boolean;
	/** 文稿字符数（决定是否要问分块策略） */
	chars?: number;
	/** 原始文件（PDF 经提取后 `path` 指向提取出的文本，这里留源文件用于提示与报告溯源） */
	originPath?: string;
	/** 文稿实际能力（有没有标题 / 是否二进制 / 能否在块数上限内切完） */
	caps?: DocCapabilities;
}

export interface WizardConstraints {
	/** 命令行已给 --type */
	typeGiven: boolean;
	/** 命令行已给 --path */
	pathGiven: boolean;
	/** 命令行已给 --source */
	sourceGiven: boolean;
	/** 命令行已给 --strategy */
	strategyGiven: boolean;
	/** 命令行已给 --parts */
	partsGiven: boolean;
	/** 命令行已给 --loop */
	loopGiven: boolean;
	/** 会话里已有消息数（0 → 不用问「新分支 / 当前会话」） */
	messageCount: number;
	/** 分块阈值（字符） */
	splitThresholdChars: number;
	/** 块数上限（判定「这篇文稿能不能切完」用） */
	maxChunks: number;
}

/**
 * 这一屏该不该出现。
 *
 * 判据是「**状态里现在有没有值**」+「命令行是否给过」两者取与：命令行给的只是初值，
 * 一旦被 `clearAfterStep` 清掉（回退越过它所在屏），那个屏必须重新出现——否则用户的
 * `--strategy` / `--parts` / `--source` / `--loop` 会在他看得见的情况下被静默换成默认值。
 */
export function shouldVisitStep(step: StepId, state: WizardState, c: WizardConstraints): boolean {
	switch (step) {
		case 'type':
			return !c.typeGiven;
		case 'target':
			// 命令行给了路径就不问；但它已被清掉（读不到 / 回退越过目标屏）时仍需重选，
			// 否则会带着 `path: undefined` 继续问后面的屏，最后报「状态不完整」。
			return !c.pathGiven || !state.path;
		case 'source':
			// 只有「可带参照源」的类型才问；已给 --source 且值还在，或类型不接受参照源 → 跳过
			return (
				state.type?.reference === 'optional' &&
				(!c.sourceGiven || state.sourcePath === undefined)
			);
		case 'strategy':
			// 已给 --strategy 且值还在 → 不问；低于阈值且没显式指定策略 → 单遍，不问
			if (c.strategyGiven && state.strategy !== undefined) return false;
			return (state.chars ?? 0) >= c.splitThresholdChars;
		case 'parts':
			return state.strategy === 'equal' && (!c.partsGiven || state.parts === undefined);
		case 'mode':
			return (!c.loopGiven || state.loop === undefined) && c.messageCount > 0;
	}
}

/**
 * 本次运行「策略是否由用户显式选定」：命令行给过且未被回退清掉，或向导里选过。
 *
 * 不能拿静态的 `constraints.strategyGiven` 当判据——`clearAfterStep` 可能已经把它清掉，
 * 此时按默认策略强制分块就会出现「没被问过策略却按策略切块」（见 `buildPlan`）。
 */
export function strategyWasChosen(state: WizardState): boolean {
	return state.strategy !== undefined;
}

/**
 * 当前已确定的状态摘要（渲染在每一屏上方）。
 * 空状态返回空串——第一屏不该出现"类型：—"这种噪声。
 */
export function contextLine(state: WizardState): string {
	const parts: string[] = [];
	if (state.type) parts.push(`类型：${state.type.label}`);
	// PDF 场景下 `path` 是提取稿，展示给用户的应是ta选的源文件
	if (state.path) parts.push(`文稿：${state.originPath ?? state.path}`);
	if (state.sourcePath) parts.push(`参照源：${state.sourcePath}`);
	if (state.strategy) {
		let label: string;
		if (state.strategy === 'headings') label = '按标题分';
		else if (state.strategy === 'agent') label = 'Agent 自主分';
		// 段数屏本身就是问段数的地方，此时还没定，不渲染半成品 `均分 ? 段`
		else if (state.parts === undefined) label = '均分（段数待定）';
		else label = `均分 ${state.parts} 段`;
		parts.push(`分块：${label}`);
	}
	if (state.loop === true) parts.push('循环修复');
	if (state.loop === false) parts.push('只审不改');
	return parts.join(' · ');
}

/** 每个步骤自己拥有的状态字段 */
const OWNED_FIELDS: Record<StepId, Array<keyof WizardState>> = {
	type: ['type'],
	target: ['path', 'chars', 'caps', 'originPath'],
	source: ['sourcePath'],
	strategy: ['strategy'],
	parts: ['parts'],
	mode: ['loop', 'fresh'],
};

/**
 * 回到某一步时，清掉**它之后**所有步骤的状态（它自己的值保留，用于预填/回显）。
 * 例：从「策略」回退到「目标」→ sourcePath/strategy/parts/mode 全清，**path/chars 保留**（target 自己的字段）；
 *     从「策略」回退到「参照源」→ 只清 strategy/parts/mode。
 */
export function clearAfterStep(state: WizardState, step: StepId): WizardState {
	const index = STEP_ORDER.indexOf(step);
	if (index < 0) return { ...state };
	const next: WizardState = { ...state };
	for (const later of STEP_ORDER.slice(index + 1)) {
		for (const field of OWNED_FIELDS[later]) {
			delete next[field];
		}
	}
	return next;
}

/** 回退目标：cursor 之前**实际访问过**的最近一屏（-1 = 已经到第一屏，按 Esc 即取消） */
export function previousVisitedStep(cursor: number, visited: ReadonlySet<StepId>): number {
	let prev = cursor - 1;
	while (prev >= 0 && !visited.has(STEP_ORDER[prev])) prev -= 1;
	return prev;
}

/** 读文稿的结果：失败时由实现方给出**用户可读的拒绝文案**（向导不猜原因） */
export type DocRead = { text: string } | { error: string };

/** 步骤机与 UI 的唯一接口（实现留在 index.ts；这里只做推进/回退，便于单测） */
export interface WizardHooks {
	/** 执行一屏；返回 true = 用户按 Esc 返回上一屏 */
	ask(step: StepId, state: WizardState, context: string): Promise<boolean>;
	/** 读文稿全文；不可用（读不到 / 超尺寸）时返回 `{ error }`，由调用方原样呈现 */
	readText(state: WizardState): Promise<DocRead>;
	/**
	 * 文稿不可用（读不到 / 是二进制 / 超出「块数 × 单块上限」包络）。
	 * 这里**不降级**：要么退回目标屏重选，要么整个命令失败——绝不带着不可用的文稿继续。
	 */
	onRejected(state: WizardState, message: string): void;
	/** 第一屏按 Esc（取消整个命令） */
	onCancel(): void;
}

/**
 * 跑一遍向导，返回最终状态；`null` = 取消（或命令行给的路径读不到，已由 `onRejected` 报错）。
 *
 * 三个容易写错的地方在这里一次性处理掉：
 *  1. 文稿读不到时，只有**目标屏没被访问过**（命令行 `--path` 一路跳过）才直接失败；
 *     目标屏访问过就退回它重选，不要带着 `path: undefined` 继续走完流程。
 *  2. 回退只退到**访问过**的屏（被 CLI 参数跳过的屏不进 visited）。
 *  3. 回退越过目标屏会清掉 `path`；这时 `pathGiven` 不能继续压制目标屏（见 shouldVisitStep）。
 *  4. 命令行 / 回退带进来的 `--parts` 必须先过验算：不可行就清掉，让段数屏出现并报出最小可行 N，
 *     不能一路跳过到 `buildPlan` 才降级成「整篇单块」（那块可能超过一次 read 的上限，ADR-0077 决策 5）。
 */
export async function runWizard(
	initial: WizardState,
	constraints: WizardConstraints,
	hooks: WizardHooks,
): Promise<WizardState | null> {
	let state: WizardState = { ...initial };
	const visited = new Set<StepId>();
	let cursor = 0;

	/**
	 * 文稿读不到：目标屏访问过就退回它重选，否则失败。返回 false = 没有可退回的屏，调用方应取消。
	 * 判据是「目标屏有没有被访问过」，不是静态的 pathGiven：回退会清掉 path 并重新走目标屏，
	 * 此时 pathGiven 仍为 true，但已经有屏可退了。
	 */
	const recoverFromUnreadable = (message: string): boolean => {
		hooks.onRejected(state, message);
		if (!visited.has('target')) return false;
		state = clearAfterStep(state, 'type');
		cursor = STEP_ORDER.indexOf('target');
		visited.delete('target');
		return true;
	};

	while (cursor < STEP_ORDER.length) {
		const step = STEP_ORDER[cursor];

		if (step === 'strategy' && state.path && state.chars === undefined) {
			const read = await hooks.readText(state);
			if ('error' in read) {
				if (!recoverFromUnreadable(read.error)) return null;
				continue;
			}
			state.chars = read.text.length;
			// 能力探测：二进制与「切不完」的文稿在这里就拦住（实测：14.5MB PDF 被当文本切成 297 块）
			const caps = inspectDoc(read.text);
			state.caps = caps;
			if (caps.format === 'binary') {
				if (!recoverFromUnreadable(binaryRejection(state.path))) return null;
				continue;
			}
			// 只有「单行超单块上限」是不可解的硬伤，退回目标屏换文件；
			// 「块数超默认上限」不再是错误——runReview 会问一次并把本次上限提上去。
			if (caps.oversizedLine !== undefined) {
				if (!recoverFromUnreadable(oversizedLineRejection(caps))) return null;
				continue;
			}
		}

		// 段数屏前先验算命令行 / 回退带来的值：不可行就清掉 → shouldVisitStep 让段数屏重新出现，
		// 由 askParts 报出最小可行 N。否则它会被 `partsGiven` 一路压制到 buildPlan，最终降级成整篇单块。
		if (step === 'parts' && state.strategy === 'equal' && state.parts !== undefined) {
			const givenParts = state.parts;
			const read = await hooks.readText(state);
			if ('error' in read) {
				if (!recoverFromUnreadable(read.error)) return null;
				continue;
			}
			// 用「本次实际可用上限」验算：runReview 会在用户确认后把上限提到 caps.minChunks，
			// 这里若按配置值判，大文稿的段数会被判不可行而反复回到段数屏。
			const limits = {
				maxLines: HARD_MAX_LINES,
				maxBytes: HARD_MAX_BYTES,
				maxChunks: Math.max(constraints.maxChunks, state.caps?.minChunks ?? 0),
			};
			if (!checkEqualParts(read.text, givenParts, limits).ok) state.parts = undefined;
		}

		if (!shouldVisitStep(step, state, constraints)) {
			cursor += 1;
			continue;
		}

		const wentBack = await hooks.ask(step, state, contextLine(state));
		if (wentBack) {
			const prev = previousVisitedStep(cursor, visited);
			if (prev < 0) {
				hooks.onCancel();
				return null;
			}
			const prevStep = STEP_ORDER[prev];
			state = clearAfterStep(state, prevStep);
			visited.delete(prevStep);
			cursor = prev;
			continue;
		}

		visited.add(step);
		cursor += 1;
	}

	return state;
}
