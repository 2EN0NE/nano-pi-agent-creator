// org — 能力收 / 放（ADR-0043 D4，细化 ADR-0041 D2）
//
// 在岗状态可以在会话中热切换（control 的 `/control on|off`），所以"未在岗就不注册工具"
// 只覆盖了启动那一刻。离岗时必须有**收回**路径，否则 LLM 会继续看到并调用 org 工具。
//
// 手段：`pi.setActiveTools()`。它内部（`setActiveToolsByName`）会同时更新
// `agent.state.tools` **并重建系统提示**，因此工具列表与提示里的一段说明一起收放。
//
// 与「放」的关系：pi 的 `registerTool` 内部会调 `runtime.refreshTools()`，
// **新注册的工具会自动进入活动集**，所以首次在岗注册完就已可见，无需再 setActiveTools。

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** org 向 LLM 暴露的工具（在岗门控的对象；与 index.ts 注册的名字一一对应） */
export const ORG_TOOL_NAMES = [
	'dispatch_task',
	'org_fleet',
	'org_wake',
	'org_my_tasks',
	'org_accept',
	'org_reject',
	'org_claim',
	'org_report',
	'org_review',
	'org_abort',
	'org_urgent',
] as const;

const ORG_TOOL_SET: ReadonlySet<string> = new Set<string>(ORG_TOOL_NAMES);

/**
 * 每个 org 工具缺失后「唯一带不动的操作」（ADR-0131 D5）。
 *
 * 口径 = 「这个工具没了，哪件**具体**的事就做不成」，不是工具能力的复述：**全部**缺失时才说
 * 「本会话不能派活 / 验收 / 唤醒」，**部分**缺失不得升级为全面失能（ADR-0131 D5）。
 * 与 {@link ORG_TOOL_NAMES} 一一对应，缺项由 `org.capability.test.ts` 钉住。
 */
export const ORG_TOOL_UNAVAILABLE_OPS: Record<string, string> = {
	dispatch_task: '派不了活，只能自己干',
	org_fleet: '看不到成员在岗状态，只能从简报里推',
	org_wake: '叫不醒睡眠成员，只能请人类开自动唤醒',
	org_abort: '中断不了跑偏的成员，只能请人类在看板处理',
	org_urgent: '紧急事项插不进正在干活的成员，只能等它这一轮结束',
	org_my_tasks: '看不到名下任务与待我验收的单子',
	org_accept: '握手任务接不下来，只能请派发人改派',
	org_reject: '拒绝不了非负责人派来的任务',
	org_claim: '领不了指派给我的子任务',
	org_report: '交付回传不出去，派发人收不到产出',
	org_review: '验收不了，交付只能烂在「等待验收」',
};

/** 是否是 org 的工具 */
export function isOrgTool(name: string): boolean {
	return ORG_TOOL_SET.has(name);
}

/** 只依赖这两个方法，便于用 fake pi 测试 */
export type CapabilityApi = Pick<ExtensionAPI, 'getActiveTools' | 'setActiveTools'>;

/**
 * 活动集里缺失的 org 工具（保持 {@link ORG_TOOL_NAMES} 顺序）；空数组 = 全部可用。
 *
 * 为什么需要：`registerTool` 只保证「注册」，不保证「模型能调」。preset 的封闭集 overlay
 * （ADR-0049 / ADR-0071）会在 `before_agent_start` 把白名单外的工具从活动集剔除——org 工具
 * 于是可能**注册成功却不可见**。2026-11-25 wechatbot 实测：chief 在岗、简报照常报
 * 「obsidian 空闲」，但 11 个 org 工具被 cwd 策略链白名单遮掉，模型以为"没有派活工具"，
 * 静默降级成自己用 bash 读文件。
 *
 * 判据只能用 `getActiveTools()`：`getAllTools()` 含被遮蔽的工具，答的是「注册了没」。
 */
export function missingOrgTools(pi: Pick<ExtensionAPI, 'getActiveTools'>): string[] {
	const active = new Set(pi.getActiveTools());
	return ORG_TOOL_NAMES.filter((n) => !active.has(n));
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((n, i) => n === b[i]);
}

/**
 * 按在岗状态收 / 放 org 工具。
 *
 * - `onDuty=true`：把全部 org 工具并回活动集（保序：原有在前，缺失的在末尾）；
 * - `onDuty=false`：把它们移出活动集。
 *
 * 幂等：活动集已经正确时**不调用** `setActiveTools`——它会重建系统提示，
 * 无谓调用会白白打破 prompt cache。
 *
 * @returns 是否真的改动了活动集
 */
export function applyOrgCapability(pi: CapabilityApi, onDuty: boolean): boolean {
	const current = pi.getActiveTools();
	const withoutOrg = current.filter((n) => !isOrgTool(n));
	const next = onDuty
		? [...withoutOrg, ...ORG_TOOL_NAMES.filter((n) => !withoutOrg.includes(n))]
		: withoutOrg;
	if (sameOrder(current, next)) return false;
	pi.setActiveTools(next);
	return true;
}
