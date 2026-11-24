/**
 * 装配契约（ADR-0127 D1 / ADR-0128 D1 / ADR-0129 D1）
 *
 * 装配 = 「当前模型（可选叠加任务类型）→ 该带哪些指导内容」的决策 + 装载。
 * 本文件只放类型，不放实现：装载器、决策器、送达方各自 import 这里。
 */

/** 六类最终失败（ADR-0128 D4）。`race` 不计入 —— 它只是「本次作废，下轮重算」。 */
export type FailureClass =
	| 'no-mapping'
	| 'dangling-ref'
	| 'over-budget'
	| 'stale-ref'
	| 'decider-unavailable'
	| 'validation-timeout';

/** 「判不出来」→ 回落 default；「内容坏了」→ 不装（ADR-0128 D4 的分级）。 */
export const DECIDER_FAILURES: readonly FailureClass[] = [
	'no-mapping',
	'decider-unavailable',
	'validation-timeout',
];

export function isContentFailure(kind: FailureClass): boolean {
	return !DECIDER_FAILURES.includes(kind);
}

/** 决策输入：只放可机械得到的结构化事实，不放大段正文。 */
export interface AssemblyInput {
	model: { provider: string; id: string };
	/** 由模型 id 推导的家族键（`claude-opus-4-8-v4-pro` → `claude`） */
	family: string;
	/** 可选任务类型（仅 `rule+task` 实验臂会填） */
	task?: string | null;
}

export interface AssemblyDecision {
	/** 包标识：`model/<family>` 或 `default` */
	packId: string;
	/** 有概率就填，没有就留空（不得用 0.5 之类占位值伪造） */
	confidence?: number;
	reason: string;
	/** 任务层（仅 `rule+task` 实验臂）：叠加到模型层之后 */
	task?: string;
}

export interface DeciderProfile {
	cost: 'free' | 'cheap' | 'expensive';
	latency: 'instant' | 'fast' | 'slow';
}

/**
 * 决策器契约（ADR-0128 D1）：返回 null = 本次不作决定，交给降级链下一环。
 *
 * 需要**说明为什么**不作决定时，抛 `DeciderDecline`（`deciders/classifier.ts` 导出）：
 * 链会把它记进 `failedOver.reason` 并顺延，绝不因此中断本轮。
 */
export interface Decider {
	id: string;
	label: string;
	profile: DeciderProfile;
	choose(input: AssemblyInput, ctx: DeciderContext): Promise<AssemblyDecision | null>;
}

/** 决策器可见的上下文（刻意很窄：决策器不该拿到会话全文） */
export interface DeciderContext {
	/** 读取 mapping 里的家族键（rule 用） */
	families: readonly string[];
	/** registry 查询（classifier 用） */
	modelRegistry?: unknown;
	/** 判定超时上限 */
	deadlineMs?: number;
	/** 可用的任务层候选（实验臂开启时才非空） */
	tasks?: readonly string[];
}

/** 装载成功的结果 */
export interface ResolvedPack {
	packId: string;
	label: string;
	/** 已带标记行的最终文本（`<!-- smart-context:pack=<packId> -->` 前置） */
	content: string;
	chars: number;
	/** 参与拼接的文件（相对 repoRoot），用于面板展示与排障 */
	files: string[];
}

/** 一次装配的完整结果：要么成功，要么明确失败（不允许「装了一半」） */
export type AssemblyOutcome =
	| {
			ok: true;
			pack: ResolvedPack;
			decision: AssemblyDecision;
			/** 分配到的决策器 */
			deciderId: string;
			/** 实际产出结果的决策器（降级时与 deciderId 不同） */
			effectiveDeciderId: string;
			latencyMs: number;
			failedOver: { deciderId: string; reason: string }[];
	  }
	| {
			ok: false;
			failure: { kind: FailureClass; detail: string };
			deciderId?: string;
			effectiveDeciderId?: string;
			latencyMs: number;
			failedOver: { deciderId: string; reason: string }[];
	  };

/** 送达方从装配器取到的载荷（ADR-0129 D4 的交接形状） */
export interface GuidancePayload {
	packId: string;
	label: string;
	content: string;
}

/** 包体积预算（ADR-0129 D2） */
export const BUDGET = {
	modelLayer: 4096,
	taskLayer: 2048,
	total: 6144,
	warmup: 2048,
} as const;

/** 标记串前缀：label 与 section 标签都不含 packId，所以标记必须进文本本体 */
export const MARKER_PREFIX = '<!-- smart-context:pack=';
export const MARKER_SUFFIX = ' -->';

export function packMarker(packId: string): string {
	return `${MARKER_PREFIX}${packId}${MARKER_SUFFIX}`;
}
