// org — 派活顾问（ADR-0132）：判定模型划标签、必要时按成员介绍路由，产出一条**提醒**
//
// 硬边界（D1）：只提醒，不拦截工具、不唤醒成员、不修改任何组织数据。本模块是**纯编排**：
// 依赖注入一个极窄的分类器端口（`ClassifierPort`），因此可以用假端口把每条分支都测到，
// 不需要真判定模型。真实端口在 index.ts 里由 `ctx.modelRegistry` 适配。
//
// 两级（D2）：
//   ① 标签划分：候选项 = 全部所属 org 的受控词表并集（以 `{org}:{tagId}` 去歧）+ 「无」；
//   ② 成员路由：**仅当**①为「无」（或命中的标签下没有任何成员被标记）才调用，候选 = 全部所属
//      org 的成员记录并集（以 `{org}/{member}` 去歧）。
// 两级开关彼此独立（D3），所以可能出现「①关 ②开」——那时直接从②起步。
//
// 一次判定 = **一次**（最多两次）模型调用，覆盖全部所属 org（D3「多 org 归属」）；命中的 org
// 各出一条提醒与一条审计，未命中时逐 org 各记一条 `no-match`（D8：每条人类消息都要能回答
// 「为什么没提醒」）。逐个 org 分别调用会在「B 的标签命中、但 A 也判一遍」时多花一倍调用，
// 还会在 A 的日志里写出与 A 无关的 `no-match`。

import type { JsonObject } from '@earendil-works/pi-ai';
import type { ModelTakeover } from '@zenone/pi-tui-helpers';
import { PRESENCE_WORDS, type PresenceState } from './presence.js';
import type { LevelRecord } from './advisor-audit.js';
import type { AgentRole, ExpertiseTag, ReminderMode } from './types.js';

export type AdvisorAction =
	'off' | 'gate-skip' | 'observe' | 'remind' | 'no-match' | 'degraded' | 'fail-open';

/** 判定记录（写进审计；字段全是可回放的事实，不含正文） */
export interface AdvisorEntryDraft {
	/** 这条记录属于哪个 org（多 org 归属时判定跨 org，但留痕必须逐 org 可查） */
	org: string;
	/** 判定者：我在**该 org** 里的成员名（多 org 时同一个进程可能在不同 org 叫不同名字） */
	member: string;
	gate: string;
	levels?: { tag?: LevelRecord; route?: LevelRecord };
	prompt?: { tags?: string[]; members?: string[] };
	action: AdvisorAction;
	reason?: string;
	tag?: string;
	candidates?: string[];
	latencyMs?: number;
	model?: { provider: string; id: string };
}

/**
 * 插件级设置（`extensions-data/org/config.json`）——ADR-0132 D3「存储位置」：
 * 档位 / 阈值 / 模型选择是**本机偏好**（一次判定跨全部所属 org），不进 `org.json`；
 * 只有词表（`tags`）与成员标签是 org 的领域数据。
 */
export interface ResolvedAdvisorSettings {
	tagClassify: ReminderMode;
	memberRoute: ReminderMode;
	provider?: string;
	id?: string;
	minConfidence: number;
}

/** 缺省档位：两级都只记录（先观察质量，再决定要不要被打扰） */
export const ADVISOR_DEFAULTS = {
	tagClassify: 'observe' as ReminderMode,
	memberRoute: 'observe' as ReminderMode,
	minConfidence: 0.6,
};

/** 插件配置里与本模块相关的切片（`OrgPluginConfig` 的 advisor 部分） */
export interface AdvisorConfigPatch {
	tagClassify?: ReminderMode;
	memberRoute?: ReminderMode;
	provider?: string;
	id?: string;
	minConfidence?: number;
}

export function resolveAdvisorSettings(
	config?: AdvisorConfigPatch | null,
): ResolvedAdvisorSettings {
	const s = config ?? {};
	return {
		tagClassify: s.tagClassify ?? ADVISOR_DEFAULTS.tagClassify,
		memberRoute: s.memberRoute ?? ADVISOR_DEFAULTS.memberRoute,
		provider: s.provider,
		id: s.id,
		minConfidence:
			typeof s.minConfidence === 'number' ? s.minConfidence : ADVISOR_DEFAULTS.minConfidence,
	};
}

/** 成员在判定里的视图：介绍（路由候选）+ 标签（标签候选）+ 在岗状态（提醒文案） */
export interface AdvisorMemberView {
	name: string;
	role: AgentRole;
	description: string;
	tags: string[];
	presence: PresenceState;
}

/** 一个所属 org 的判定视图（归属可能与上一轮不同——ADR-0131 D2：每轮现算） */
export interface AdvisorOrgView {
	org: string;
	/** 我在该 org 里的成员名（多 org 时可能不同） */
	member: string;
	/** 本 org 的受控词表 */
	tags: ExpertiseTag[];
	members: AdvisorMemberView[];
	/** 本组织「自动唤醒」门禁（提醒里要说清睡眠成员派过去会不会动） */
	autoWake: boolean;
}

// ── 分类器端口（极窄：只用到这两个方法）──────────────────────────────────

export interface ClassifierChoiceAnswer {
	type: string;
	choice?: string;
	probabilities?: Record<string, number>;
}

export interface ClassifierResponse {
	stopReason: string;
	answers?: Record<string, ClassifierChoiceAnswer>;
	usage?: { totalTokens?: number };
	errorMessage?: string;
}

export interface ClassifierPort {
	/** 选一个可用判定模型；无可用时返回 `{ error }`（fail-open，不抛） */
	pick(): Promise<{ provider: string; id: string } | { error: string }>;
	classify(
		model: { provider: string; id: string },
		payload: {
			state: JsonObject;
			questions: Record<
				string,
				{ type: 'choice'; instructions: string; criteria: Record<string, string> }
			>;
		},
		opts: { signal?: AbortSignal; canRequest?: () => boolean },
	): Promise<ClassifierResponse>;
}

export interface AdvisorInput {
	/** 本轮人类消息正文（原样：判定看它，不写进审计） */
	text: string;
	onDuty: boolean;
	isChief: boolean;
	/** 本轮是人类消息的流式插话（`steer`）——不判，但要留 `skip:steer` 痕（见 `gateSkipReason`） */
	steer?: boolean;
	/** 本轮**活动集里缺失**的 org 工具（ADR-0131 D5 的检出结果，ADR-0132 D7 据此降级） */
	unavailableTools: readonly string[];
	/** 本进程全部所属 org（并集即候选池；空数组 = 不判） */
	orgs: readonly AdvisorOrgView[];
	settings: ResolvedAdvisorSettings;
	memberRouteToken?: () => string | null;
	port: ClassifierPort;
	/** 单次调用上限（毫秒，缺省 3s） */
	levelBudgetMs?: number;
	/** 两级共享的总预算（毫秒，缺省 4s） */
	totalBudgetMs?: number;
}

export interface AdvisorOutcome {
	/** 逐 org 的审计记录（至少一条：每条人类消息都要能回答「为什么没提醒」） */
	entries: AdvisorEntryDraft[];
	/** 提醒文案（命中几个 org 就有几条；`observe` / `degraded` / `fail-open` 下恒空） */
	reminders: string[];
	/** Present when the outcome depends on a completed member-route request. */
	memberRouteGeneration?: string;
}

export function finalizeAdvice(
	outcome: AdvisorOutcome,
	memberRouteToken: () => string | null,
): AdvisorOutcome {
	if (
		outcome.memberRouteGeneration === undefined ||
		outcome.memberRouteGeneration === memberRouteToken()
	)
		return outcome;
	return {
		entries: outcome.entries.map((entry) => ({
			...entry,
			candidates: [],
			action: 'off',
			reason: 'member-route-ui-decision-result-invalidated',
		})),
		reminders: [],
	};
}

/** D4：两级共享的总预算，单次调用上限 3s，兜底那级只能用剩余（通常约 1s） */
const DEFAULT_TOTAL_BUDGET_MS = 4_000;
const DEFAULT_LEVEL_BUDGET_MS = 3_000;

/**
 * D7：只有这三件在「派活链路」上——缺任一件，提醒就变成有害提示（派不出去 / 收不到交付 / 验收不了）。
 * 其余工具（含 `org_wake`）缺失**不降级**：它们影响的是负责人的感知与收尾，不改变「该派给谁」。
 */
export const DISPATCH_CHAIN_TOOLS: readonly string[] = [
	'dispatch_task',
	'org_report',
	'org_review',
];

/** D7：只缺 `org_wake` 时提醒照常出，但必须如实说清「派过去也不会动」 */
const WAKE_UNAVAILABLE_NOTE =
	'（本次无法自动唤醒：睡眠成员只会进收件箱，需人工开自动唤醒或等它自己上线）';

/**
 * 能力位（`/ui-decision`）要显示的接管状态 —— 纯判定，便于把每条原因都测到。
 *
 * ADR-0140 D4：按**生效档位**判定，不直接采用配置档位；状态未知/禁用/模型不可用/仅记录
 * 都要用文字区分原因。SPEC-0003 C7 要求「派活链路不完整降级为 observe 时不得显示接管」，
 * 所以 `missingTools` 里出现 {@link DISPATCH_CHAIN_TOOLS} 任一件即视为降级（ADR-0132 D7）。
 *
 * 顺序有意如此：用户自己的选择（关/只记录）与「顾问根本不在本机跑」（非负责人）**先于**
 * 环境降级——它们不是"本该接管却被挡住"，说成降级会让人去查工具白名单。
 */
export function takeoverStatus(input: {
	onDuty: boolean;
	memberRoute: ReminderMode;
	missingTools: readonly string[];
	isChief: boolean;
	/** 本机是否选了判定模型（未选是本机配置缺口，不是「模型不可用」） */
	modelConfigured: boolean;
	/** 已选模型是否真的可用（凭证/目录都在） */
	modelAvailable: boolean;
}): ModelTakeover {
	return CAUSE_TO_TAKEOVER[takeoverCause(input)];
}

/**
 * 「没生效」的原因分解 —— **判序唯一来源**。
 *
 * `takeoverStatus` 要给 `/ui-decision` 一个共享联合类型里的值（`ModelTakeover` 是跨插件契约，
 * 不为 org 加变体），那里的「本地关闭」把未上岗 / 档位关 / 非负责人压成了一个词。
 * 看板运行态要回答「为什么没生效」，所以原因在这一层拆开，`takeoverStatus` 由它映射得出，
 * 两处不会长出两套判序。
 */
export type TakeoverCause =
	| 'off-duty'
	| 'route-off'
	| 'not-chief'
	| 'observe'
	| 'route-disabled'
	| 'missing-tools'
	| 'no-model'
	| 'model-unavailable'
	| 'takeover';

/**
 * 原因的中文说法（看板运行态用；只说事实，不对别的 org/进程下结论）。
 *
 * `route-disabled` 不由 {@link takeoverCause} 返回：总控门是 `/ui-decision` 的事实，
 * 由调用方在判定前短路（`routeToken() === null`）。它仍列在这里，好让文案与映射唯一。
 */
export const TAKEOVER_CAUSE_WORDS: Record<TakeoverCause, string> = {
	'off-duty': '本会话未上岗（/org on 后生效）',
	'route-off': '档位=关（本机偏好）',
	'not-chief': '本目录非该组织负责人',
	observe: '档位=仅记录（不提醒）',
	'route-disabled': '总控 /ui-decision 禁用或不可读取',
	'missing-tools': '降级：派活链路缺工具',
	'no-model': '未选择判定模型',
	'model-unavailable': '模型不可用',
	takeover: '模型参与判定（仅本会话生效）',
};

const CAUSE_TO_TAKEOVER: Record<TakeoverCause, ModelTakeover> = {
	'off-duty': '本地关闭',
	'route-off': '本地关闭',
	'not-chief': '本地关闭',
	observe: '仅记录',
	'route-disabled': '总控禁用或不可读取',
	'missing-tools': '降级：派活链路缺工具',
	'no-model': '未选择判定模型',
	'model-unavailable': '模型不可用',
	takeover: '模型接管',
};

export function takeoverCause(input: {
	onDuty: boolean;
	memberRoute: ReminderMode;
	missingTools: readonly string[];
	isChief: boolean;
	modelConfigured: boolean;
	modelAvailable: boolean;
}): TakeoverCause {
	if (!input.onDuty) return 'off-duty';
	if (input.memberRoute === 'off') return 'route-off';
	// 非负责人**先于**档位：非负责人会话根本不跑顾问，此时报「仅记录」会把人引去改本机档位
	if (!input.isChief) return 'not-chief';
	if (input.memberRoute === 'observe') return 'observe';
	if (DISPATCH_CHAIN_TOOLS.some((tool) => input.missingTools.includes(tool)))
		return 'missing-tools';
	if (!input.modelConfigured) return 'no-model';
	return input.modelAvailable ? 'takeover' : 'model-unavailable';
}

/** 门槛：返回 null = 该判；否则返回跳过原因（写进审计，便于回答"为什么没有记录/提醒"） */
export function gateSkipReason(input: {
	onDuty: boolean;
	isChief: boolean;
	text: string;
	/**
	 * 流式期间的插话（`streamingBehavior: 'steer'`）。
	 *
	 * 不判它是因为判定必须在 `input` handler 内 `await` 完成（D4，代价至多 4s），而插话的语义正是
	 * 「别挡当前这一轮」；但它仍是**人类消息**，所以必须留下一条 `skip:steer`——否则「为什么这条
	 * 没提醒」在这类消息上永远无记录可查（D8）。
	 */
	steer?: boolean;
}): string | null {
	const text = input.text ?? '';
	if (!input.onDuty) return 'skip:off-duty';
	if (!input.isChief) return 'skip:not-chief';
	if (input.steer) return 'skip:steer';
	// 成员消息（ADR-0044 D4 的来源约定）：agent 之间的往来不是"该派给谁"的问题
	if (text.trimStart().startsWith('<sender_info>')) return 'skip:member-message';
	if (text.trimStart().startsWith('/')) return 'skip:slash';
	if (!text.trim()) return 'skip:empty';
	return null;
}

/** 某标签下被标记的成员（候选：按在岗优先、再按名字稳定排序） */
export function membersForTag(
	members: readonly AdvisorMemberView[],
	tagId: string,
): AdvisorMemberView[] {
	const hit = members.filter((m) => m.tags.includes(tagId));
	return sortCandidates(hit);
}

/** 候选排序：在岗（空闲/工作中/待验收）优先 → 名字（结果稳定，便于断言与复盘） */
export function sortCandidates(list: AdvisorMemberView[]): AdvisorMemberView[] {
	const online = (m: AdvisorMemberView): number => (m.presence === 'sleeping' ? 1 : 0);
	return [...list].sort((a, b) => online(a) - online(b) || a.name.localeCompare(b.name));
}

function presenceNote(m: AdvisorMemberView, autoWake: boolean): string {
	if (m.presence !== 'sleeping') return PRESENCE_WORDS[m.presence];
	// 睡眠成员：派活会不会让 Ta 动起来，取决于「自动唤醒」门禁——不说清就是静默降级
	return autoWake
		? `${PRESENCE_WORDS.sleeping}｜派活会自动唤醒`
		: `${PRESENCE_WORDS.sleeping}｜自动唤醒门禁关：派过去只进收件箱，要 Ta 现在干得先开自动唤醒或看板按 w`;
}

/** 提醒文案（ADR-0132 D5）：依据层级 + 置信度 + 全部候选 + 在岗状态 + 「你决定」 */
export function buildReminder(input: {
	level: 'tag' | 'route';
	org: string;
	tagLabel?: string;
	p?: number;
	candidates: AdvisorMemberView[];
	autoWake: boolean;
}): string {
	const where = input.org ? `（${input.org}）` : '';
	const head =
		input.level === 'tag'
			? `[org:派活建议]${where}这轮请求命中标签「${input.tagLabel ?? ''}」`
			: `[org:派活建议]${where}标签无匹配 → 按成员介绍判断`;
	const list = input.candidates.map((m) => `${m.name}（${presenceNote(m, input.autoWake)}）`);
	const basis =
		input.level === 'tag'
			? `依据：标签划分 ①${input.p === undefined ? '' : `；置信度 ${input.p.toFixed(2)}`}`
			: `依据：成员路由 ②${input.p === undefined ? '' : `；置信度 ${input.p.toFixed(2)}`}`;
	return [
		`${head} → 候选：${list.join('、')}`,
		`（${basis}）——派给谁由你决定；未标标签的成员同样可以派。`,
	].join('\n');
}

/** 两级都落空时的文案（不静默，ADR-0132 D5） */
export function buildNoMatchNote(hasVocabulary: boolean): string {
	return hasVocabulary
		? '[org:派活建议] 无匹配：这次既没命中任何标签，成员介绍也没给出对口的人。要么你自己处理，要么先在看板给成员标标签。'
		: '[org:派活建议] 无匹配：本组织还没有标签词表。先在 /org 看板「派活顾问」里加几个标签并给成员标上，之后这类活就能被识别。';
}

async function runLevel(
	port: ClassifierPort,
	model: { provider: string; id: string },
	instructions: string,
	criteria: Record<string, string>,
	state: JsonObject,
	budgetMs: number,
	canRequest?: () => boolean,
): Promise<{ picked?: string; p?: number; record: LevelRecord }> {
	const started = Date.now();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve('timeout');
		}, budgetMs);
	});
	try {
		// 分类端口的同步异常与异步拒绝都在这里转换成明确的失败记录。
		let raced: ClassifierResponse | 'timeout';
		try {
			const running = port.classify(
				model,
				{ state, questions: { scope: { type: 'choice', instructions, criteria } } },
				{ signal: controller.signal, ...(canRequest && { canRequest }) },
			);
			raced = await Promise.race([running, deadline]);
		} catch (e) {
			return {
				record: {
					latencyMs: Date.now() - started,
					error: `端口异常：${e instanceof Error ? e.message : String(e)}`,
				},
			};
		}
		const latencyMs = Date.now() - started;
		if (raced === 'timeout') {
			return { record: { latencyMs, error: 'timeout' } };
		}
		if (raced.stopReason !== 'stop') {
			return {
				record: {
					latencyMs,
					stopReason: raced.stopReason,
					error: raced.errorMessage ?? '判定失败',
				},
			};
		}
		const answer = raced.answers?.scope;
		if (!answer || answer.type !== 'choice' || !answer.choice) {
			return { record: { latencyMs, stopReason: raced.stopReason, error: '答案类型不符' } };
		}
		const p = answer.probabilities?.[answer.choice];
		return {
			picked: answer.choice,
			p,
			record: {
				picked: answer.choice,
				p,
				probabilities: answer.probabilities,
				latencyMs,
				stopReason: raced.stopReason,
			},
		};
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 标签候选键：`{org}:{tagId}`（多 org 时同名词表不串） */
export function tagKey(org: string, tagId: string): string {
	return `${org}:${tagId}`;
}

/** 成员候选键：`{org}/{member}`（同一目录被多个 org 收录时是**两个**候选，不按简介去重） */
export function memberKey(org: string, member: string): string {
	return `${org}/${member}`;
}

/**
 * 把模型选中的键解回「哪个 org 的哪个标签」。
 *
 * 不能用 `indexOf(':')` 切：org 名的合法性判据（`assertSafeName`）只禁路径分隔符，**不禁冒号**，
 * `team:b` 这类 org 名会把键切错、静默判成「无命中」。改成对已知 org 逐个前缀匹配——
 * 有歧义时（同一 tagId 出现在多家）取先匹配到的那家，且必须该 org 真有这个标签。
 */
function resolveTagKey(
	picked: string,
	orgs: readonly AdvisorOrgView[],
): { org: AdvisorOrgView; tag: ExpertiseTag } | undefined {
	for (const o of orgs) {
		const prefix = `${tagKey(o.org, '')}`;
		if (!picked.startsWith(prefix)) continue;
		const tagId = picked.slice(prefix.length);
		const tag = o.tags.find((t) => t.id === tagId);
		if (tag) return { org: o, tag };
	}
	return undefined;
}

/** 同上：把模型选中的成员键解回「哪个 org 的哪个成员」 */
function resolveMemberKey(
	picked: string,
	orgs: readonly AdvisorOrgView[],
): { org: AdvisorOrgView; member: AdvisorMemberView } | undefined {
	for (const o of orgs) {
		const prefix = `${memberKey(o.org, '')}`;
		if (!picked.startsWith(prefix)) continue;
		const name = picked.slice(prefix.length);
		const member = o.members.find((m) => m.name === name);
		if (member) return { org: o, member };
	}
	return undefined;
}

/** 判定模型的候选集：标签并集 → criteria（label 就是模型读到的选项描述） */
export function tagCriteria(orgs: readonly AdvisorOrgView[]): Record<string, string> {
	const criteria: Record<string, string> = {};
	const multi = orgs.length > 1;
	for (const o of orgs) {
		for (const t of o.tags)
			criteria[tagKey(o.org, t.id)] = multi ? `${t.label}（${o.org}）` : t.label;
	}
	criteria.none = '这条请求不属于以上任何一类（含闲聊、通用问答、本组织没人对口的领域）';
	return criteria;
}

/** 成员路由的候选集：成员并集 → criteria */
export function memberCriteria(orgs: readonly AdvisorOrgView[]): Record<string, string> {
	const criteria: Record<string, string> = {};
	const multi = orgs.length > 1;
	for (const o of orgs) {
		for (const m of o.members) {
			const desc = m.description.trim() || '（未填写职责）';
			const who = `${m.role === 'chief' ? '负责人' : '成员'}：${desc}`;
			criteria[memberKey(o.org, m.name)] = multi ? `${who}（${o.org}）` : who;
		}
	}
	criteria.none = '没有成员对口（或都属于负责人的通用事务）';
	return criteria;
}

/** 该次判定的终态（不命中）：逐 org 各记一条，内容一致（D8 要求逐 org 可查） */
function terminalOutcome(
	input: AdvisorInput,
	action: AdvisorAction,
	extra: Omit<AdvisorEntryDraft, 'gate' | 'action' | 'member' | 'org'> = {},
): AdvisorOutcome {
	const gate = extra.reason?.startsWith('skip:') ? (extra.reason as string) : 'pass';
	return {
		entries: input.orgs.map((o) => ({
			org: o.org,
			member: o.member,
			gate,
			action,
			...extra,
		})),
		reminders: [],
	};
}

/**
 * 一次判定：门槛 → ① 标签（并集）→ 需要时 ② 成员路由（并集）→ 动作与文案。
 *
 * 任何失败都 fail-open（`action: 'fail-open'`，本轮不提醒），并把原因留在 entry 里。
 */
export async function decideAdvice(input: AdvisorInput): Promise<AdvisorOutcome> {
	const started = Date.now();
	const totalBudget = input.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
	const maxLevel = input.levelBudgetMs ?? DEFAULT_LEVEL_BUDGET_MS;
	const deadlineAt = started + totalBudget;
	const remaining = (): number => deadlineAt - Date.now();

	const skip = gateSkipReason(input);
	// 被门槛挡下：只写真值部分（时间/org/门槛结论），不写题面与置信度
	if (skip) return terminalOutcome(input, 'gate-skip', { reason: skip });

	if (input.orgs.length === 0) return { entries: [], reminders: [] };

	// 能力受限（D7）：**只有派活链路断了**才降级——缺 org_wake 等不影响「该派给谁」。
	const chainMissing = DISPATCH_CHAIN_TOOLS.filter((t) => input.unavailableTools.includes(t));
	if (chainMissing.length > 0) {
		return terminalOutcome(input, 'degraded', {
			reason: `degraded: tools-masked（缺 ${chainMissing.join('、')}）`,
		});
	}
	// 只缺唤醒：提醒照常出，但如实说清「派过去也不会动」
	const wakeMissing = input.unavailableTools.includes('org_wake') ? WAKE_UNAVAILABLE_NOTE : '';
	const withWakeNote = (text: string): string => (wakeMissing ? `${text}\n${wakeMissing}` : text);

	const { settings } = input;
	if (settings.tagClassify === 'off') {
		if (settings.memberRoute === 'off') {
			return terminalOutcome(input, 'off', { reason: 'both-levels-off' });
		}
		if (input.memberRouteToken?.() === null) {
			return terminalOutcome(input, 'off', { reason: 'member-route-disabled-or-unreadable' });
		}
	}

	const picked = await input.port.pick();
	if ('error' in picked) {
		return terminalOutcome(input, 'fail-open', {
			reason: `no-classifier: ${picked.error}`,
		});
	}
	const model = { provider: picked.provider, id: picked.id };
	// 判定模型的题面必须带上**请求正文**：只送 `requestChars` 等于让模型盲判
	// （它能看到的只有长度、org 名、成员数）。正文只进这一次调用，**不进审计**（D8 只记摘要）。
	const state: JsonObject = {
		request: input.text,
		orgs: input.orgs.map((o) => o.org),
		members: input.orgs.reduce((n, o) => n + o.members.length, 0),
	};
	const levels: { tag?: LevelRecord; route?: LevelRecord } = {};
	const prompt: { tags?: string[]; members?: string[] } = {};

	// ── ① 标签划分（并集）──────────────────────────────────────────────
	let hit: { org: AdvisorOrgView; tag: ExpertiseTag } | undefined;
	let tagP: number | undefined;
	if (settings.tagClassify !== 'off') {
		const criteria = tagCriteria(input.orgs);
		const hasVocab = Object.keys(criteria).length > 1; // 除 none 之外还有真标签
		if (!hasVocab) {
			prompt.tags = [];
		} else {
			prompt.tags = Object.keys(criteria);
			const r = await runLevel(
				input.port,
				model,
				'先把这条人类请求归到某个擅长领域标签；都不属于就选 none。',
				criteria,
				state,
				Math.max(1, Math.min(maxLevel, remaining())),
			);
			levels.tag = r.record;
			if (r.record.error) {
				return terminalOutcome(input, 'fail-open', {
					levels,
					prompt,
					model,
					reason: `tag-level: ${r.record.error}`,
					latencyMs: Date.now() - started,
				});
			}
			if (r.picked && r.picked !== 'none') {
				const found = resolveTagKey(r.picked, input.orgs);
				if (found) {
					hit = found;
					tagP = r.p;
				}
			}
		}
	}

	// ── ①命中：直接按标签 → 该 org 的成员 ──────────────────────────────
	if (hit) {
		const candidates = membersForTag(hit.org.members, hit.tag.id);
		if (candidates.length > 0) {
			const mode = settings.tagClassify;
			const below = (tagP ?? 0) < settings.minConfidence;
			// below 阈值 / 非 remind 档 → 只记录（`off` 到不了这里：走不到本分支就不会有 tag）
			const action: AdvisorAction = below || mode !== 'remind' ? 'observe' : 'remind';
			const entry: AdvisorEntryDraft = {
				org: hit.org.org,
				member: hit.org.member,
				gate: 'pass',
				levels,
				prompt,
				model,
				tag: hit.tag.id,
				candidates: candidates.map((m) => m.name),
				action,
				reason: below
					? 'below-min-confidence'
					: mode === 'observe'
						? 'mode-observe'
						: undefined,
				latencyMs: Date.now() - started,
			};
			return {
				entries: [entry],
				reminders:
					action === 'remind'
						? [
								withWakeNote(
									buildReminder({
										level: 'tag',
										org: hit.org.org,
										tagLabel: hit.tag.label,
										p: tagP,
										candidates,
										autoWake: hit.org.autoWake,
									}),
								),
							]
						: [],
			};
		}
		// 标签命中了但没人被标记 → 视为「无」，落到 ②
	}

	// ── ② 成员路由兜底（并集）──────────────────────────────────────────
	let memberRouteGeneration: string | undefined;
	if (settings.memberRoute !== 'off') {
		const token = input.memberRouteToken?.();
		if (token === null) {
			return terminalOutcome(input, 'off', {
				levels,
				reason: 'member-route-disabled-or-unreadable',
			});
		}
		const criteria = memberCriteria(input.orgs);
		if (Object.keys(criteria).length > 1) {
			prompt.members = Object.keys(criteria);
			const left = remaining();
			if (left <= 0) {
				return terminalOutcome(input, 'fail-open', {
					levels,
					prompt,
					model,
					reason: 'route-level: timeout（总预算已用尽）',
					latencyMs: Date.now() - started,
				});
			}
			const r = await runLevel(
				input.port,
				model,
				'按成员介绍判断这条人类请求该交给谁；没有对口的就选 none。',
				criteria,
				state,
				Math.min(maxLevel, left),
				input.memberRouteToken && (() => input.memberRouteToken?.() === token),
			);
			levels.route = r.record;
			if (input.memberRouteToken?.() !== token) {
				return terminalOutcome(input, 'off', {
					levels,
					reason: 'member-route-ui-decision-result-invalidated',
				});
			}
			if (r.record.error) {
				return terminalOutcome(input, 'fail-open', {
					levels,
					prompt,
					model,
					reason: `route-level: ${r.record.error}`,
					latencyMs: Date.now() - started,
				});
			}
			memberRouteGeneration = token;
			if (r.picked && r.picked !== 'none') {
				const found = resolveMemberKey(r.picked, input.orgs);
				if (found) {
					const o = found.org;
					const who = found.member;
					const mode = settings.memberRoute;
					const below = (r.p ?? 0) < settings.minConfidence;
					// 与标签级同口径：低于阈值 / 非 remind 档 → 只记录（`off` 档走不到这里）
					const action: AdvisorAction = below || mode !== 'remind' ? 'observe' : 'remind';
					const entry: AdvisorEntryDraft = {
						org: o.org,
						member: o.member,
						gate: 'pass',
						levels,
						prompt,
						model,
						candidates: [who.name],
						action,
						reason: below
							? 'below-min-confidence'
							: mode === 'observe'
								? 'mode-observe'
								: undefined,
						latencyMs: Date.now() - started,
					};
					return {
						entries: [entry],
						memberRouteGeneration,
						reminders:
							action === 'remind'
								? [
										withWakeNote(
											buildReminder({
												level: 'route',
												org: o.org,
												p: r.p,
												candidates: [who],
												autoWake: o.autoWake,
											}),
										),
									]
								: [],
					};
				}
			}
		}
	}

	// ── 两级都落空：remind 档下不得沉默（D5），observe 档只留痕 ──────────
	const anyRemind = settings.tagClassify === 'remind' || settings.memberRoute === 'remind';
	const hasVocabulary = input.orgs.some((o) => o.tags.length > 0);
	const outcome = terminalOutcome(input, 'no-match', {
		levels,
		prompt,
		model,
		reason: hasVocabulary ? undefined : 'empty-vocabulary',
		latencyMs: Date.now() - started,
	});
	return {
		...outcome,
		memberRouteGeneration,
		reminders: anyRemind ? [withWakeNote(buildNoMatchNote(hasVocabulary))] : [],
	};
}

/**
 * 开启 `remind` 前的**真实冲烟**（ADR-0132 D3）：必须真的打一次 `classify`，失败则保持 `observe`
 * 并明示原因——否则就是一个「开了但永远 401」的假开关，而本模块的失败是静默的。
 *
 * 两个细节不能省：
 * ① 用**合成**词表/成员，不用真实组织：新装组织的词表默认是空的，而空词表下①级压根不发起调用，
 *    冲烟会一次 `classify` 都不打就「通过」——那是把假开关的判定做成了永远为真。
 * ② `memberRoute` 强制 `off`：冲烟只回答「判定模型通不通」，不掺二级路由的编排。
 *
 * 纯编排、零副作用：不写审计（调用方不记录），不改任何 org 数据。
 */
export async function smokeAdvisor(
	port: ClassifierPort,
	settings: ResolvedAdvisorSettings,
	totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
	isCurrent = () => true,
): Promise<{ ok: boolean; reason?: string }> {
	const outcome = await decideAdvice({
		text: '冒烟：判断这条请求该不该派人（不产生任何副作用）',
		onDuty: true,
		isChief: true,
		unavailableTools: [],
		orgs: [
			{
				org: 'smoke',
				member: 'smoke',
				tags: [{ id: 'smoke-tag', label: '冒烟标签' }],
				members: [
					{
						name: 'smoke-member',
						role: 'member',
						description: '冒烟：判定模型连通性',
						tags: ['smoke-tag'],
						presence: 'idle',
					},
				],
				autoWake: false,
			},
		],
		settings: { ...settings, tagClassify: 'remind', memberRoute: 'off' },
		port: {
			...port,
			classify: (model, payload, options) => {
				if (!isCurrent()) throw new Error('ui-decision state changed');
				return port.classify(model, payload, { ...options, canRequest: isCurrent });
			},
		},
		totalBudgetMs,
	});
	if (!isCurrent()) return { ok: false, reason: '总控状态已变化；恢复允许后手动重试' };
	const entry = outcome.entries[0];
	if (entry?.action === 'fail-open') return { ok: false, reason: entry.reason ?? '判定失败' };
	// 没有 `levels.tag` = 一次都没发起调用（例如判定模型未配置）：这不是「通过」
	if (!entry?.levels?.tag) return { ok: false, reason: '未发生判定调用（判定模型未配置）' };
	return { ok: true };
}
