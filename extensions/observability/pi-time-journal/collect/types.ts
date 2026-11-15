/**
 * raw 日志的记录类型（封闭集，ADR-0113 D1）。
 *
 * 加类型必须升 `RAW_SCHEMA_VERSION`；读取侧遇到未知 `t` 只 warn 跳过，
 * 不做兜底解析（封闭集的意义就是让"没人认识的行"显式暴露）。
 */

export const RAW_SCHEMA_VERSION = 1;

/**
 * 数据来源精度。
 *
 * 采集期（live）有按键/焦点；从 journal 回填的（backfill）没有这些信号，
 * 所以同一段时长在两种来源下精度不同——派生层必须能标出来，不能混为一谈。
 */
export type Origin = 'live' | 'backfill';

/** 分钟桶：高频信号只存计数，不合成"在场"布尔。 */
export interface BucketRecord {
	t: 'b';
	/** 分钟对齐的 epoch ms。 */
	m: number;
	cwd: string;
	w: string;
	keys: number;
	scroll: number;
	output: number;
	origin?: Origin;
}

/** 人类提交输入（不落文本）。 */
export interface PromptRecord {
	t: 'prompt';
	ts: number;
	/**
	 * `unknown` 只出现在回填数据里：journal 里人手打字与插件注入同形，
	 * 判不出来就记 unknown，不猜（与 pi-eventlog 的同一纪律）。
	 */
	src: 'interactive' | 'rpc' | 'extension' | 'unknown';
	len: number;
	cwd: string;
	origin?: Origin;
}

/** 阻塞式人工确认窗。 */
export interface ApprovalRecord {
	t: 'appr';
	ts: number;
	ph: 'start' | 'end';
	kind: string;
	cwd: string;
	origin?: Origin;
}

/** 工具执行（不落参数）。 */
export interface ToolRecord {
	t: 'tool';
	ts: number;
	name: string;
	ms: number;
	err: boolean;
	cwd: string;
	origin?: Origin;
}

/** 一次 LLM 生成（timestamp + durationMs）。 */
export interface GenRecord {
	t: 'gen';
	ts: number;
	ms: number;
	model: string;
	stop: string;
	cwd: string;
	/** provider 报告的总 token（不含时缺省，不猜）。 */
	tokens?: number;
	/** provider/目录推导的成本（USD）。 */
	cost?: number;
	origin?: Origin;
}

/** Agent 运行时边沿（herdr 可用时；票 04 开始写入）。 */
export interface FocusRecord {
	t: 'focus';
	ts: number;
	pane: string;
	on: boolean;
	/** 该 pane 里 pi 的工作目录（焦点归因到项目要用它）。 */
	cwd: string;
	origin?: Origin;
}

/** 本 pane 的 agent 生命周期边沿（herdr 可用时；只作校准与诊断）。 */
export interface AgentStatusRecord {
	t: 'agent_status';
	ts: number;
	pane: string;
	st: string;
	cwd: string;
	origin?: Origin;
}

/** 一轮 agent turn（journal 原生 `turn_end`；用于 `agent_turns` 计数）。 */
export interface TurnRecord {
	t: 'turn';
	ts: number;
	idx: number;
	cwd: string;
	origin?: Origin;
}

/** 技能激活（`/skill:<name>` 显式标记；回填期从 journal 抽取，采集期不落正文故无此信号）。 */
export interface SkillRecord {
	t: 'skill';
	ts: number;
	name: string;
	cwd: string;
	origin?: Origin;
}

/**
 * 生成跨度缺失（老会话没有 `durationMs`）。
 *
 * 只是**可见性**记录：派生层不据此编造时长（ADR-0113 D7），消费方用它解释"这段为什么空"。
 * 与 `gen` 的区别是前者描述"缺失"这件事，后者描述一次真实生成。
 */
export interface GenMissingRecord {
	t: 'gen_missing';
	ts: number;
	model: string;
	cwd: string;
	origin?: Origin;
}

/** 会话标题（journal `session_info.name`；用于给介入段加可读标签）。 */
export interface LabelRecord {
	t: 'label';
	ts: number;
	sid: string;
	name: string;
	cwd: string;
	origin?: Origin;
}

export type RawRecord =
	| BucketRecord
	| PromptRecord
	| ApprovalRecord
	| ToolRecord
	| GenRecord
	| FocusRecord
	| AgentStatusRecord
	| TurnRecord
	| SkillRecord
	| LabelRecord
	| GenMissingRecord;

export type RawRecordType = RawRecord['t'];

/** 已知记录类型（读取侧据此判未知）。 */
export const KNOWN_TYPES: ReadonlySet<string> = new Set<RawRecordType>([
	'b',
	'prompt',
	'appr',
	'tool',
	'gen',
	'focus',
	'agent_status',
	'turn',
	'skill',
	'label',
	'gen_missing',
]);
