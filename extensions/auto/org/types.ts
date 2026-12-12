// org — 共享类型定义（目录绑定 agent 框架）
// 术语见 GLOSSARY.md「多 agent 框架」节；决策见 ADR-0038。

// ── Agent manifest ───────────────────────────────────────────────────────────

export type AgentRole = 'chief' | 'member';

/** agent 目录根的 pi.agent.json 内容（轻量元数据入口，正文仍用 AGENTS.md） */
export interface AgentManifest {
	/** 唯一名（org 内 registry key）；缺省 = 目录 basename */
	name?: string;
	/** 显示名（中文名等）；缺省 = name */
	label?: string;
	/** 角色：chief = 负责人（org 唯一通才），member = 子领域 agent；缺省 member */
	role?: AgentRole;
	/** 一句话职责描述（派发人据此决策派给谁） */
	description?: string;
	/** 工具白名单（声明性；实际强制由 sandbox 负责） */
	tools?: string[];
	/**
	 * 该成员**在用的外部路径**（产品仓等），与注册目录一起构成「领地」（ADR-0157 D1）。
	 *
	 * 只认绝对路径。注册目录是领地的主体，这里只补"他家之外的第二个工地"。
	 */
	territory?: string[];
	/** 沙箱 scope 预留 */
	sandbox?: Record<string, unknown>;
	/** 记忆载体路径预留（D4 暂缓） */
	memory?: string;
	/** 对 member 可选：本 agent 的负责人名 */
	chief?: string;
	/**
	 * 该条简介是**自动起草的草稿**（从 `AGENTS.md` 规则化提取，尚未经人类确认）。
	 *
	 * 只有 org 侧的起草器会写它；人类在 TUI 确认/改写后由 `writeMemberProfile` 清掉本字段。
	 * 它**不**参与 `/org health` 的「缺简介」判定（有 `description` 就算填好）——唯一用途是
	 * 让读到这句的人知道「还没人确认过」，所以简报与名册的简介后都会带标记。
	 */
	draft?: boolean;
}

// ── org 实体（具名多组织）────────────────────────────────────────────────────

/** org 成员（active） */
export interface OrgMember {
	/** agent 名（org 内唯一；曾同名回归走历史三选一） */
	name: string;
	/** agent 目录绝对路径 */
	dir: string;
	/** 角色：chief = 该 org 负责人（org.json.chiefName 也指向） */
	role: AgentRole;
	/** manifest 摘要快照 */
	manifest: { label?: string; description?: string; tools?: string[]; draft?: boolean };
	/**
	 * 擅长标签（引用 org 级受控词表的 id）——由**人类**在看板标记（ADR-0132 D3）。
	 * 不是成员自述：自述在 `manifest.description`；两者分开是为了「谁改的、为什么这么标」可追。
	 */
	tags?: string[];
	/** 登记时间 */
	joinedAt: string;
	/**
	 * 唤醒时追加到固定启动项之后的参数（ADR-0051 D1/D2）。
	 * join 时写入插件配置里的初值；**字段缺失 ⇒ 不带任何额外参数**（不做兜底、不回填）。
	 */
	launchArgs?: string;
	/** 启动参数最后修改时间（人类操作台留下的留痕；ADR-0051 D4） */
	launchArgsUpdatedAt?: string;
}

/** org 静态登记文件 ~/.pi/org/<org>/org.json */
export interface OrgFile {
	schemaVersion: 1;
	/** org 名（= 目录名） */
	name: string;
	/** 负责人 agent 名（有且只有一个 chief） */
	chiefName?: string;
	/** 负责人目录（登记时 realDir） */
	chiefDir?: string;
	createdAt: string;
	updatedAt: string;
	members: OrgMember[];
	/** org 级设置（按组织存储，见 ADR-0040 D8） */
	settings?: OrgSettings;
	/** org 背景（使命/业务与协作约定）；在岗简报的静态块会带上它 — 见 ADR-0042 D5 */
	background?: string;
}

/** 派活顾问的提醒档位（ADR-0132 D3）：两级各一档，默认都是 observe。存**插件配置**（本机偏好）。 */
export type ReminderMode = 'off' | 'observe' | 'remind';

/** 受控词表里的一项擅长领域（org 级；成员用 `id` 引用） */
export interface ExpertiseTag {
	/** 稳定标识（成员引用它；改名不改 id） */
	id: string;
	/** 人类可读名（同时也是判定模型的候选项文案） */
	label: string;
}

/**
 * 派活顾问的 **org 级**设置（存 `org.json.settings.dispatchAdvisor`）——ADR-0132 D3「存储位置」。
 *
 * 这里**只有受控词表**：档位 / 阈值 / 判定模型 provider+id 是**本机偏好**，一律存插件配置
 * （`extensions-data/org/config.json`），不进 `org.json`。理由：一次判定跨本进程全部所属 org，
 * 档位按 org 分裂会让同一条消息得出互相矛盾的结论；provider/id 还会让组织数据带上某人的资源身份。
 * 不要往这里加那些字段——`setAdvisorTags()` 是整块覆盖写入，加进来会被静默丢掉。
 */
export interface DispatchAdvisorSettings {
	/** 受控词表（org 级，成员的 `tags` 引用其 `id`） */
	tags?: ExpertiseTag[];
}

/** 在岗意愿（持久层）——ADR-0156 D1/D2 */
export type DutyIntent = 'on' | 'off';

/**
 * 某成员在某 org 的**持久**在岗意愿（`org.json.settings.duty[成员名]`）。
 *
 * 为什么持久：`/new` 会重绑扩展、清空全部内存态（pi 文档「会话替换」一节），
 * 而人的心智是"这个目录的员工上班了"——那是目录/org 属性，不是会话属性。
 * `on` 与 `off` **对称落盘**：只持久 on 会让"持久离岗"无法表达。
 */
export interface OrgDutyIntent {
	desired: DutyIntent;
	/** 最后变更时刻（ISO） */
	updatedAt: string;
	/** 谁改的（= 写入路径的 `by`：命令面 `command`、看板 `board`；只留痕，不参与判定） */
	updatedBy: string;
}

/** org 级设置（作用域 = 该组织；区别于插件配置里的界面偏好）— 见 ADR-0040 D8 */
export interface OrgSettings {
	/** 负责人派活时是否允许唤醒睡眠成员（缺省 = 关，即维持现状：落 inbox 兜底） */
	autoWake?: boolean;
	/** 派活顾问（ADR-0132）；缺省 = 两级都按 observe 跑，不打扰 */
	dispatchAdvisor?: DispatchAdvisorSettings;
	/**
	 * 在岗意愿（按键 = 成员名）。缺省 = 无意愿（回到"只看启动 flag"的老规则）。ADR-0156 D2。
	 */
	duty?: Record<string, OrgDutyIntent>;
	/**
	 * 组织策略（派活判据）——**自由文本**，由人类写、org 只渲染不解释（ADR-0158 D1）。
	 *
	 * 不要把策略拆成结构化字段、也不要写任何解析/校验：一旦 org 开始“理解”策略，
	 * 它就又变成策略声明者了（只是换了个载体）。org 只判非空。
	 */
	chiefPolicy?: string;
}

/** 离开档案 ~/.pi/org/<org>/history/<name>.json：离开的成员记录不删除（可指认 + 回归继承依据） */
export interface OrgHistoryRecord {
	schemaVersion: 1;
	org: string;
	/** agent 名（join 时若同名记录存在 → 人类三选一） */
	name: string;
	dir: string;
	/** 历次加入/离开时间线 */
	events: { at: string; type: 'joined' | 'left'; note?: string }[];
	/** 该成员在此 org 期间参与的未结任务编号快照（可选留痕） */
	openTaskIds?: string[];
	leftAt: string;
}

/** join 回归时人类三选一 */
export type JoinDisposition = 'inherit' | 'fresh' | 'exit';

// ── runtime 在岗状态（按 org 各一份）────────────────────────────────────────

export interface RuntimeState {
	schemaVersion: 1;
	/** agent 名 */
	name: string;
	/** agent 目录 */
	dir: string;
	/** 本 pi 进程 pid */
	pid: number;
	/** control socket 路径 */
	socketPath: string;
	/** pi 会话 id */
	sessionId: string;
	/** busy = 正在处理 turn */
	busy: boolean;
	startedAt: string;
	updatedAt: string;
}

// ── 任务（task）—— 任务 → 子任务[] → 参与者[] ──────────────────────────────

export const TASK_STATUSES = ['todo', 'in_progress', 'waiting_accept', 'closed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 参与者（assignee）在子任务上的状态机：
 * invited(待确认/待领取) → claimed(领取=进行中) → delivered(交付)
 * → (打回) returned(返工，重新可领) → claimed … → delivered …
 * 非负责人派发（握手）：invited 需 accept/reject 才生效；reject = 拒绝剔除（带原因）。
 * chief 单方派发：invited 不可拒，处理人自行 claim 开干。
 */
export const ASSIGNEE_STATUSES = [
	'invited',
	'claimed',
	'delivered',
	'returned',
	'rejected',
	'cancelled',
] as const;
export type AssigneeStatus = (typeof ASSIGNEE_STATUSES)[number];

/** 一次交付：参与者把完成结果交回（结果摘要 + 产出文件可指到具体行） */
export interface Delivery {
	at: string;
	by: string;
	/** 结果摘要 */
	summary: string;
	/** 产出文件（路径 + 可选具体行说明） */
	files: { path: string; lines?: string }[];
	/** 备注/补充说明 */
	note?: string;
}

export interface Assignee {
	/** agent 名 */
	agent: string;
	/** agent 目录（join 时快照） */
	dir?: string;
	status: AssigneeStatus;
	/** 拒绝原因（status=rejected 时必须带，数据格式） */
	rejectedReason?: string;
	/** 返工轮次（打回一次 +1） */
	round: number;
	/** 交付记录（可能多轮；采纳标记在任务验收记录里） */
	deliveries: Delivery[];
	/** 该参与者视角是否被告知"无需继续"（情形 B 叫停） */
	stopped?: boolean;
}

/** 子任务：一个工作单元，可指派 1 或多个参与者（多人=同一份内容，情形 B 知情隔离） */
export interface SubTask {
	id: string;
	/** 子任务描述（参与者看到的具体内容；多人同做同一份时可相同） */
	description: string;
	/** 期望完成时间：子任务级可设，未设继承任务级 */
	dueAt?: string | null;
	/** 参与人（多人负责同一子任务时多个） */
	assignees: Assignee[];
}

/** 验收记录（任务级：派发人整体验收；打回可点明返工哪些子任务） */
export interface Acceptance {
	by: string;
	result: 'accepted' | 'rejected';
	at: string;
	/** 验收说明 / 打回原因（点明返工哪些点） */
	note?: string;
	/** 任务级返工计数（打回一次 +1；子任务级轮次在 Assignee.round） */
	round: number;
}

export interface TaskHistoryEntry {
	at: string;
	event: string;
	by: string;
	note?: string;
}

/** org 官方任务记录（~/.pi/org/<org>/tasks/<id>.json） */
export interface Task {
	schemaVersion: 1;
	/** 随机字母数字编号（org 内唯一、删除不复用） */
	id: string;
	org: string;
	/** 标题 */
	title: string;
	/** 概要背景（派发参照 handoff 结构） */
	background: string;
	/** 逐点任务清单 */
	items: string[];
	/** 派发人（只有派发人能验收与关闭任务） */
	dispatcher: string;
	/** 派发人角色（派发时判定：chief 单方 / member 握手） */
	dispatcherRole: AgentRole;
	/** 任务级期望完成时间（可空；子任务未设继承此值） */
	dueAt?: string | null;
	createdAt: string;
	updatedAt: string;
	/**
	 * 乐观写保护的单调修订号（saveTask 每次写入 +1）。缺省视为 0（兼容旧账本）。
	 * 相比毫秒精度的 `updatedAt`，能发现「同一毫秒内的先后写」这一盲区。
	 */
	revision?: number;
	/** 任务聚合状态 */
	status: TaskStatus;
	/** 子任务数组 */
	subTasks: SubTask[];
	/** 验收记录（closed 时必有 accepted） */
	acceptance?: Acceptance;
	/** 是否曾未在岗投递（inbox） */
	inboxed?: boolean;
	/** 状态机历史（可指认） */
	history: TaskHistoryEntry[];
	/** 新任务引用旧任务（关闭即终态，重开只能新任务并引用） */
	reopensRef?: string;
	/** 被本任务关闭引用的旧任务记录该 id（反向指针，可选） */
	reopenedBy?: string;
}

/** 员工工作台 任务↔待办 映射（org 侧持有，不写进待办文件） */
export interface TodoMapEntry {
	taskId: string;
	org: string;
	/** 子任务 id（一个任务每个子任务/参与者可各自映射到其待办） */
	subTaskId: string;
	/** agent（工作台主人） */
	agent: string;
	/** 待办文件 id（裸 hex8；todos 插件文件名 = `<hex8>.md`，TODO- 为展示前缀） */
	todoId: string;
	/** 方向：in = 收到（处理人），out = 派出（派发人自己待办） */
	direction: 'in' | 'out';
}

// ── socket RPC（control 协议子集）───────────────────────────────────────

export interface RpcCommand {
	/**
	 * 我们**会发出**的命令子集（control 协议）：
	 * - `send` / `ping`：既有；
	 * - `get_message`：取最后一条 assistant 文本；
	 * - `get_history`：取最近若干条事件（只读观测，ADR-0052）；
	 * - `abort`：中断当前轮次（ADR-0053）。
	 */
	type: 'send' | 'ping' | 'get_message' | 'get_history' | 'abort';
	id?: string;
	message?: string;
	mode?: 'steer' | 'follow_up';
	/** `get_history` 专用：要几条（control 侧会夹到 1..50） */
	limit?: number;
}

export interface RpcResponse {
	type: 'response';
	command: string;
	success: boolean;
	error?: string;
	data?: unknown;
	id?: string;
}

export interface RpcEvent {
	type: 'event';
	event: string;
	data?: unknown;
}

/** 待办文件正文里的交付节标记（员工把结果写在此节后标 done = 交付声明） */
export const DELIVERY_SECTION = '## 交付';
