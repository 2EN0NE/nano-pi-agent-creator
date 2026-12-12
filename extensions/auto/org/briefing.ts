// org — 在岗简报（ADR-0042 → 重构于 ADR-0131）
//
// 在岗成员"使用 org 所需的知识"——**全部**拼成一块，由 `input` transform 追在**用户轮次尾部**：
// 随用户消息持久化进会话 ⇒ 下一轮前缀与上一轮逐字节一致 ⇒ 不破坏前缀缓存；
// 而 org **不往系统提示里写任何东西**（ADR-0131 D1），否则归属一变就整段失效。
//
// 块内分两半：**归属层**（我是谁 / 角色 / 职责 / 组织背景 / 技能指路与路径 / 来源约定 / 能力受限）
// 与**现状层**（谁在岗、名下任务与期限、收件箱）。两半都是**每轮现算**（ADR-0131 D2）。
//
// 技能只**指路 + 给路径**（ADR-0131 D3）：正文留在技能文件里按需 `read`，此处不复制第二份真相；
// 但技能可能整场没被加载（上岗晚于 `resources_discover`），所以路径必须给、且要说明是否已加载。

import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { ORG_TOOL_NAMES, ORG_TOOL_UNAVAILABLE_OPS } from './capability.js';
import { formatInboxContent, peekInbox } from './inbox.js';
import {
	effectiveDueAt,
	findMemberOpenWork,
	isOverdueMarked,
	listTasks,
	queueLengthFor,
} from './task.js';
import { readSlot } from './slot.js';
import { orgConfigStore, resolveMemberQueueCap } from './config.js';
import { orgDir, readOrg } from './orgstore.js';
import { inspectMembers, PRESENCE_WORDS, type MemberPresence } from './presence.js';
import { renderHealthLine, type HealthFinding } from './health.js';
import type { AgentRole, OrgMember, Task } from './types.js';

/** 技能指路（按角色，只给名字与适用时机；路径与是否已加载由调用方补齐） */
export const SKILL_HINT: Record<AgentRole, string> = {
	chief: '本 org 负责人协作准则（先感知在岗与名下任务，再派活 / 验收）',
	member: '子领域 agent 协作准则（领活 → 执行 → 交付 → 回报）',
};

/**
 * 技能指路（ADR-0131 D3）：名字 + 适用时机 + **绝对路径** + 本会话是否已加载。
 *
 * 为什么带 `path` 与 `loaded`：技能只在**在岗**时经 `resources_discover` 贡献，而该事件每会话只触发一次——
 * 上岗晚于启动时技能整场缺席（2026-11-25 实测）。不把路径给出去，agent 只能靠 grep 撞运气。
 *
 * 为什么没有「是否可见」：`input` 先于 `before_agent_start` 执行、org 又先于 `preset` 串行执行，
 * 拼尾部块时拿不到本 run 经 preset `skills` 白名单裁剪后的名单；抄裁剪前的快照会把被裁掉的技能
 * 报成「已加载且可见」，agent 就不去读路径（正是 D3 要消灭的失效）。因此只承诺「已加载」，
 * 并让 agent 自己核对 `<skills>`。
 */
export interface SkillPointer {
	name: string;
	/** 适用时机（一句话） */
	hint: string;
	/** SKILL.md 的绝对路径 */
	path: string;
	/** 本会话的**已加载**清单里是否已有它（`pi.getCommands()` 探活，零 I/O） */
	loaded: boolean;
}

function orUnfilled(text: string | undefined): string {
	const t = (text ?? '').trim();
	return t || '（未填写）';
}

/** 静态块单个字段的显示列上限：防止超长组织背景把**每轮**系统提示撑爆 */
const STATIC_FIELD_MAX_COLS = 1200;

/** 超限则截断并标注（截断标记本身也计入上限） */
function capField(text: string, max = STATIC_FIELD_MAX_COLS): string {
	if (visibleWidth(text) <= max) return text;
	const marker = '…（已截断）';
	const room = Math.max(8, max - visibleWidth(marker));
	return truncateToWidth(text, room, '') + marker;
}

/** 自动起草的简介必须自己声明是草稿，否则没人知道该去确认它（ticket 01） */
export const DRAFT_MARK = '（草稿，未确认）';

function draftMark(isDraft: boolean | undefined): string {
	return isDraft === true ? ` ${DRAFT_MARK}` : '';
}

/** 在岗行里同级成员的简介展示列上限：一行一个成员，不能把简报撑成一段散文 */
const PEER_DESC_MAX_COLS = 24;

/**
 * 在岗行的成员后缀：` · <简介截断>`；无简介则空串（不伪造占位）。
 *
 * 草稿同样带 `DRAFT_MARK`：只给「我的职责」标草稿、同级不标的话，负责人看到的就是
 * 「别人的简介是定论、自己的还得去确认」，而标记的存在理由恰恰是「没人知道该去确认它」。
 */
function peerBrief(m: OrgMember): string {
	const desc = (m.manifest?.description ?? '').trim();
	if (!desc) return '';
	return ` · ${truncateToWidth(desc, PEER_DESC_MAX_COLS, '…')}${draftMark(m.manifest?.draft)}`;
}

/**
 * 成员消息的来源约定（ADR-0044 D4）。
 *
 * 成员消息在模型层与人类输入同形（`custom → role:user`），只能靠正文里的 `<sender_info>` 头区分。
 * 原先它住在系统提示的静态块里（ADR-0042 D2）；ADR-0131 D1 撤掉静态块后改由尾部块**每轮**携带——
 * 一行常量文本，换掉的是"归属一变就整段提示失效"。
 */
const SENDER_CONVENTION =
	'来源约定：正文以 <sender_info> 开头的消息来自 org 成员 agent（不是人类操作者）；' +
	'不带该头的才是人类在你终端里的输入。要回复成员请派活或用 org 消息。';

// ── 在岗探测缓存（ADR-0131 D6）──────────────────────────────────────────────
//
// 尾部块每轮都要知道"谁在岗"，而一次探测是逐个 unix socket 探活（超时秒级）。
// 在不影响正确性的前提下，允许**同一组织**的探测结果在短 TTL 内复用：
//   · 命中缓存 → 不探活，块里标状态时间戳；
//   · 超过 TTL → 重探；
//   · 探测异常 → 用上次结果并标「可能过期」（宁标注，不丢信息）。
//
// 缓存**只给简报用**：派活投递判定必须看真相（dispatch.ts 自己探）。

/** 探活缓存 TTL（毫秒）：频率取在“人发消息的间隔”以下，又不至于让状态陈旧到误导 */
export const PRESENCE_TTL_MS = 5_000;

interface PresenceSnapshot {
	at: number;
	presences: Map<string, MemberPresence>;
	/** 本次结果是失败降级而来（探测异常） */
	stale: boolean;
}

/** key 用 orgDir 而不是 org 名：不同测试/不同用户的同名 org 不能串缓存 */
const presenceCache = new Map<string, PresenceSnapshot>();

/** 测试专用：清空探活缓存（隔离每个用例的时钟与文件系统状态） */
export function resetPresenceCache(): void {
	presenceCache.clear();
}

interface PresenceReading {
	presences: Map<string, MemberPresence>;
	/** 该结果的采集时刻 */
	asOf: number;
	/** 是否降级自上次结果 */
	stale: boolean;
}

/**
 * 在岗探测（带短 TTL 缓存）。
 *
 * 导出是为了让同一轮里的**其他消费者**（派活顾问的候选在岗状态）复用同一份结果，
 * 而不是再探一次；缓存语义只在简报层，派活投递判定依旧自己探真相。
 */
export async function readPresenceCached(
	orgName: string,
	names: string[],
	tasks: Task[],
	now: number = Date.now(),
): Promise<PresenceReading> {
	const key = `${orgDir(orgName)}|${names.join(',')}`;
	const cached = presenceCache.get(key);
	if (cached && now - cached.at < PRESENCE_TTL_MS) {
		return { presences: cached.presences, asOf: cached.at, stale: cached.stale };
	}
	try {
		const presences = await inspectMembers(orgName, names, tasks);
		presenceCache.set(key, { at: now, presences, stale: false });
		return { presences, asOf: now, stale: false };
	} catch (e) {
		if (!cached) throw e;
		// 探测异常不丢信息：用上次结果，并标 stale（块里的「可能过期」就是它）
		presenceCache.set(key, { at: cached.at, presences: cached.presences, stale: true });
		return { presences: cached.presences, asOf: cached.at, stale: true };
	}
}

/** 本地时间 HH:MM:SS（块里的状态时间戳；不引入时区缩写，避免占宽） */
function clockText(ts: number): string {
	const d = new Date(ts);
	const p = (n: number): string => String(n).padStart(2, '0');
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export interface BriefingCounts {
	/** 我派发且未关闭 */
	dispatched: number;
	/** 我名下待办（invited/claimed/returned）且未关闭 */
	received: number;
	/** 派给我、我已交付、等我验收的 */
	awaitingMe: number;
}

/** 一行计数的前三个数字（纯函数，便于单测） */
export function countWork(tasks: Task[], member: string): BriefingCounts {
	const open = tasks.filter((t) => t.status !== 'closed');
	return {
		dispatched: open.filter((t) => t.dispatcher === member).length,
		received: open.filter((t) => findMemberOpenWork(t, member)).length,
		awaitingMe: open.filter(
			(t) =>
				t.dispatcher === member &&
				t.subTasks.some((s) =>
					s.assignees.some((a) => a.status === 'delivered' && !a.stopped),
				),
		).length,
	};
}

/** 剩余/逾期时长的人话（简报与看板共用口径） */
export function remainingText(dueAt: string, now: number = Date.now()): string {
	const due = Date.parse(dueAt);
	if (!Number.isFinite(due)) return '';
	const diff = due - now;
	const abs = Math.abs(diff);
	const h = Math.floor(abs / 3_600_000);
	const m = Math.floor((abs % 3_600_000) / 60_000);
	const span = h >= 1 ? `${h}h${m > 0 ? `${m}m` : ''}` : `${Math.max(1, m)}m`;
	return diff >= 0 ? `剩 ${span}` : `已逾期 ${span}`;
}

/**
 * 动态块（ADR-0042 D3/D7，扩展于 ADR-0054 `D5` / ADR-0055 `D3`/`D4`/`D5`）。
 *
 * 在原「在岗 + 一行计数」基础上补齐**成员自己需要看见的事实**：
 *   · 能力受限：org 工具被预设/工具白名单从活动集遮掉时的**如实告知**（D1）；
 *   · 手上正在执行的任务（执行槽，`D2`）；
 *   · 待办队列长度 / 上限（`D4`，满了派活会被拒）；
 *   · 期限：剩余或**已逾期**（`D3`，逾期需主动向派发人说明）；
 *   · 收件箱**内容清单**（`D5`：不再只有一个计数）。
 *
 * 只读，不产生任何写副作用（**peek 不删**——消化由 `flushInbox` 负责）。
 */
export interface DynamicBriefingOptions {
	/**
	 * 活动集里缺失的 org 工具（由 `capability.missingOrgTools(pi)` 算，见 index.ts 的
	 * `checkOrgToolAvailability`）。缺省/空数组 = 全部可用，不渲染「能力受限」行。
	 */
	unavailableTools?: readonly string[];
	/**
	 * 本角色技能的指路指针（名/时机/绝对路径/是否已加载；ADR-0131 D3）。
	 * 缺省 = 不渲染技能行（例如技能目录不存在）。
	 */
	skill?: SkillPointer | null;
	/**
	 * 我自己的**实时**简介（`resolveSelf()` 现读本目录 `pi.agent.json`，只读不写回）。
	 *
	 * ADR-0042 `D6`③ 要求渲染在岗简报时实时重读、不能只看 `org.json` 的快照；快照只在
	 * ①在岗注册 ②看板 `r` 时回写，会话中途改简介时两者会短暂不同。缺省 = 回落到快照。
	 */
	selfDescription?: string;
	/**
	 * 我的实时简介是否仍是**自动起草的草稿**（`pi.agent.json` 的 `draft: true`）。
	 * 缺省 = 回落到 `org.json` 快照里的 `manifest.draft`。
	 */
	selfDraft?: boolean;
	/**
	 * 配置自愈的告知项（ADR-0158 D2）：非空时**多一行**「配置不足：…」。
	 * 空数组/缺省 = 不渲染——「补全后同一行必须消失」是本机制的验收判据。
	 *
	 * 传的是**原始 findings**，不是预先拼好的文案：`listOnly` 项的通道规则（ADR-0158 D2 ⑦
	 * 只进 `/org health`）由 `health.renderHealthLine` 独家收口，调用方不得自己拼字符串。
	 */
	health?: readonly HealthFinding[];
	/**
	 * 独立成行的事实（不属于「配置缺失」）：目前只有领地越界（ADR-0157 D2 事实层）。
	 * 每条单独一行——把越界塞进「配置不足」那一行等于把两件事说成一件。
	 */
	extraLines?: readonly string[];
	/** 现在时刻（测试注入用；缺省 `Date.now()`） */
	now?: number;
}

/** 「能力受限」行（D1）：让模型自己知道别假装派活 —— 之前这条信息完全不存在 */
export function capabilityLine(unavailable: readonly string[]): string | null {
	if (unavailable.length === 0) return null;
	if (unavailable.length >= ORG_TOOL_NAMES.length) {
		return (
			`能力受限：org 工具被全部移出活动集（${unavailable.length}/${ORG_TOOL_NAMES.length}，被预设/工具白名单禁用）` +
			'——本会话无法派活、验收或唤醒。需要派活时**如实告知人类**并请其把 org 工具加回白名单（或清除预设），不要假装已派人。'
		);
	}
	// 部分缺失：逐项点名「哪个工具缺 → 哪件具体的事做不成」，不设展示上限、不做「等」收口、
	// 不升级为全面失能（ADR-0131 D5）——「缺 org_wake」与「缺 dispatch_task」对模型是不同的处境。
	const items = unavailable.map(
		(n) => `${n} 缺 → ${ORG_TOOL_UNAVAILABLE_OPS[n] ?? '对应操作不可用'}`,
	);
	return (
		`能力受限：${unavailable.length}/${ORG_TOOL_NAMES.length} 个 org 工具不在活动集（被预设/工具白名单禁用）——` +
		`${items.join('；')}。把工具加回白名单或清除预设即可恢复；**不要假装已做过这些事**。`
	);
}

export async function buildDynamicBriefing(
	orgName: string,
	memberName: string,
	opts: DynamicBriefingOptions = {},
): Promise<string> {
	const now = opts.now ?? Date.now();
	const org = await readOrg(orgName);
	const tasks = await listTasks(orgName);
	const { presences, asOf, stale } = await readPresenceCached(
		orgName,
		org.members.map((m) => m.name),
		tasks,
		now,
	);
	const onDuty: string[] = [];
	let uncertain = false;
	for (const m of org.members) {
		const p = presences.get(m.name);
		// runtime 在、socket 不通 → 可能是真死了，也可能是探测失败；同一个块里必须说清
		if (p?.runtime && p.state === 'sleeping') uncertain = true;
		if (!p || p.state === 'sleeping') continue;
		// 同级成员的简介：派活前要知道「谁管什么」，否则只能凭记忆猜（ticket 01）
		onDuty.push(
			`${m.name} ${PRESENCE_WORDS[p.state]}${m.name === memberName ? '（我）' : ''}${peerBrief(m)}`,
		);
	}
	const me = org.members.find((m) => m.name === memberName);
	const roleWord = me?.role === 'chief' ? '负责人' : '成员';
	const counts = countWork(tasks, memberName);
	const queued = await peekInbox(orgName, memberName);

	// ── 归属层（ADR-0131 D1/D2/D3）：每轮现算，不存快照 ────────────────
	const lines = [
		`[org] ${orgName} · 我：${roleWord} ${memberName}`,
		`职责：${capField(orUnfilled(opts.selfDescription ?? me?.manifest.description))}${draftMark(
			opts.selfDraft ?? me?.manifest.draft,
		)}`,
	];
	const background = (org.background ?? '').trim();
	if (background) lines.push(`组织背景：${capField(background)}`);
	// 组织策略（自由文本，org 只渲染不解释；ADR-0158 D1）
	const policy = (org.settings?.chiefPolicy ?? '').trim();
	if (policy) lines.push(`派活策略：${capField(policy)}`);
	if (opts.skill) {
		// 两态（ADR-0131 D3）：「已加载」是零 I/O 可判的；「可见」在本时机判不了（见 `SkillPointer`
		// 的注释），所以只报告已加载并请 agent 自己核对 `<skills>`——绝不声称「已在本会话技能列表里」。
		const state = opts.skill.loaded
			? '已加载（若 <skills> 里看不到就先 read 该路径）'
			: '**本会话未加载**：开工前先 read 这个路径';
		lines.push(`技能：${opts.skill.name}（${opts.skill.hint}）· ${opts.skill.path} · ${state}`);
	}
	lines.push(SENDER_CONVENTION);

	// ── 现状层：在岗 / 能力 / 计数 / 期限 / 收件箱 ────────────────────
	const asOfNote = stale
		? '（探测异常，状态可能过期）'
		: uncertain
			? '（含探活失败成员，可能过期）'
			: '';
	lines.push(
		`在岗（${onDuty.length}/${org.members.length}）：${onDuty.join(' · ') || '（暂时无人在岗）'} · 状态截至 ${clockText(asOf)}${asOfNote}`,
	);
	// 能力受限紧跟在岗行：它解释了「明明有人可派却派不了」，位置靠前才不会被忽略（D1）
	const limited = capabilityLine(opts.unavailableTools ?? []);
	if (limited) lines.push(limited);
	// 配置自愈（ADR-0158 D2）：紧跟在「能力受限」之后，同属"你现在的处境不如你以为的"这一类事实
	// 通道规则（含 `listOnly` 的排除）由 `renderHealthLine` 收口
	const healthLine = renderHealthLine(opts.health ?? []);
	if (healthLine) lines.push(healthLine);
	// 独立事实行（ADR-0157 D2 的领地越界）：**单独一行**，不并入上面那条「配置不足」
	for (const extra of opts.extraLines ?? []) lines.push(extra);
	lines.push(
		`未结：我派 ${counts.dispatched} · 我接 ${counts.received} · 待我验收 ${counts.awaitingMe} · inbox ${queued.length}`,
	);

	// 手上在跑的任务（执行槽；ADR-0055 `D2`）
	const slot = await readSlot(orgName, memberName);
	if (slot && slot.taskId) {
		lines.push(`我手上：正在执行 ${slot.taskId}${slot.subTaskId ? `/${slot.subTaskId}` : ''}`);
	}

	// 待办队列 / 上限（ADR-0055 `D4`）
	const cap = resolveMemberQueueCap(orgConfigStore.get().memberQueueCap);
	const queue = queueLengthFor(tasks, memberName);
	if (queue > 0 || cap !== undefined) {
		lines.push(`待办队列：${queue}${cap === undefined ? '（未设上限）' : `/${cap}（上限）`}`);
	}

	// 期限（ADR-0055 `D3`）：名下未结参与者的剩余 / 逾期
	const deadlines: string[] = [];
	for (const task of tasks) {
		if (task.status === 'closed') continue;
		for (const sub of task.subTasks) {
			for (const a of sub.assignees) {
				if (a.agent !== memberName || a.stopped) continue;
				if (a.status !== 'invited' && a.status !== 'claimed' && a.status !== 'returned')
					continue;
				const dueAt = effectiveDueAt(task, sub);
				if (!dueAt) continue;
				const overdue = isOverdueMarked(task, sub, memberName) ? '（逾期）' : '';
				deadlines.push(`${sub.id} ${remainingText(dueAt, now)}${overdue}`);
			}
		}
	}
	if (deadlines.length > 0) lines.push(`期限：${deadlines.slice(0, 4).join(' · ')}`);

	// 收件箱内容（ADR-0054 `D5`）：看得见才可能被处理；条数与长度都有上限
	if (queued.length > 0) {
		lines.push('收件箱内容（未处理）：');
		lines.push(formatInboxContent(queued, { maxItems: 3, maxChars: 200 }));
	}

	return lines.join('\n');
}
