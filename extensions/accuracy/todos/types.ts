import { Type } from 'typebox';

export const TODO_ID_PREFIX = 'TODO-';
export const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
export const LOCK_TTL_MS = 30 * 60 * 1000;

/** 谁把待办标成已解决（ADR-0162 D4：沿用介入归类既有词表，不新造 classifier）。 */
export type TodoResolvedBy = 'human' | 'model' | 'policy';

/** JSON front matter stored at top of each todo file. */
export interface TodoFrontMatter {
	id: string;
	title: string;
	tags: string[];
	status: string;
	created_at: string;
	/** Session this todo is assigned to (auto-set on create). */
	assigned_to_session?: string;
	/** Which directory this todo lives in: "project" = .pi/todos/, "global" = ~/.pi/todos/. */
	project_id?: string;
	/** 标记人：手动 / 会话（大模型）/ 判定模型。 */
	resolved_by?: TodoResolvedBy;
	/** 完成时间（ISO）。GC 按它判删，缺失时回退 created_at。 */
	resolved_at?: string;
	/** 完成依据的自由文本，如 `typesafe/jev-latest p=0.93`。 */
	resolved_note?: string;
}

/** Full todo record: front matter + body. */
export interface TodoRecord extends TodoFrontMatter {
	body: string;
}

export interface LockInfo {
	id: string;
	pid: number;
	session?: string | null;
	created_at: string;
}

export interface TodoSettings {
	gc: boolean;
	gcDays: number;
}

/** Todo plugin persistent config (widget + UI settings). */
export interface TodoPluginConfig {
	/** Widget visibility. */
	widgetShow: boolean;
	/** Widget scope: session / project / global. */
	widgetScope: 'session' | 'project' | 'global';
	/** Widget display style. */
	widgetDisplay: 'summary' | 'details';
	/** Sort field for todo lists. */
	sortField: 'created-at' | 'title';
	/** Sort direction. */
	sortDirection: 'asc' | 'desc';
	/** Whether to show summary or detail in todos panel (default: summary = compact). */
	compactView: boolean;
	/**
	 * 完成判定模式（ADR-0162 D1）：
	 *   off    — 不判定也不提醒
	 *   remind — 关键词门控 + 提醒主模型自决（现状，默认）
	 *   judge  — 关键词前置过滤 + 判定模型判定，命中直接写完成
	 */
	completionJudge: CompletionJudgeMode;
	/** 判定概率门槛（ADR-0162 D3）；低于下界的值在读取时被夹回 `0.70`。 */
	completionJudgeThreshold: number;
	/** 显式指定的判定模型 provider；缺省时自动取唯一可用项 */
	completionJudgeProvider?: string;
	/** 显式指定的判定模型 id */
	completionJudgeId?: string;
}

export type CompletionJudgeMode = 'off' | 'remind' | 'judge';

export const COMPLETION_JUDGE_MODES: readonly CompletionJudgeMode[] = ['off', 'remind', 'judge'];

/** 阈值可调区间与默认值（下界 0.70 = ADR-0162 D3 的地板） */
export const JUDGE_THRESHOLD_MIN = 0.7;
export const JUDGE_THRESHOLD_MAX = 1;
export const JUDGE_THRESHOLD_STEP = 0.05;
export const JUDGE_THRESHOLD_DEFAULT = 0.9;

export const DEFAULT_PLUGIN_CONFIG: TodoPluginConfig = {
	widgetShow: true,
	widgetScope: 'session',
	widgetDisplay: 'summary',
	sortField: 'created-at',
	sortDirection: 'desc',
	compactView: true,
	completionJudge: 'remind',
	completionJudgeThreshold: JUDGE_THRESHOLD_DEFAULT,
};

export const PLUGIN_NAME = 'todos';

export const TodoParams = Type.Object({
	// 显式 `{ type: 'string' }` 是必需的：pi 1.5.0 起 `StringEnum` 改为返回 pi-schema `Schema`，
	// 嵌进 TypeBox 的 `Type.Object` 后 `Static<>` 退化为 `{}`（ADR-0075 决策 2 #1）。
	action: Type.Enum(
		[
			'list',
			'list-all',
			'get',
			'create',
			'update',
			'append',
			'delete',
			'claim',
			'release',
		] as const,
		{ type: 'string' },
	),
	id: Type.Optional(Type.String({ description: '待办 id（TODO-<hex> 或原始 hex 文件名）' })),
	title: Type.Optional(Type.String({ description: '列表显示的简短摘要' })),
	status: Type.Optional(Type.String({ description: '待办状态' })),
	tags: Type.Optional(Type.Array(Type.String({ description: '待办标签' }))),
	body: Type.Optional(
		Type.String({
			description: '长格式详情（markdown）。update 替换；append 追加。',
		}),
	),
	force: Type.Optional(Type.Boolean({ description: '覆盖其他会话的分配' })),
	scope: Type.Optional(
		Type.Enum(['session', 'project', 'global'] as const, {
			type: 'string',
			description: '列表作用域："session"（默认）、"project" 或 "global"',
		}),
	),
});

export type TodoAction =
	'list' | 'list-all' | 'get' | 'create' | 'update' | 'append' | 'delete' | 'claim' | 'release';

export type TodoMenuAction =
	| 'work'
	| 'refine'
	| 'close'
	| 'done'
	| 'reopen'
	| 'release'
	| 'delete'
	| 'copyPath'
	| 'copyText'
	| 'view';

export type TodoToolDetails =
	| {
			action: 'list' | 'list-all';
			todos: TodoFrontMatter[];
			currentSessionId?: string;
			error?: string;
	  }
	| {
			action: 'get' | 'create' | 'update' | 'append' | 'delete' | 'claim' | 'release';
			todo: TodoRecord;
			error?: string;
	  };

export type TodoScope = 'session' | 'project' | 'global';

export type TabId = 'session' | 'project' | 'global' | 'settings';

/** Sort configuration for todo lists. */
export type SortConfig = {
	field: 'created-at' | 'title';
	direction: 'asc' | 'desc';
};
