export type MemoryKind = 'fact' | 'preference' | 'procedure' | 'warning';

export interface ProjectGrant {
	capture: boolean;
	grantedAt?: string;
}

export interface SleepConfig {
	capture: {
		maxEntries: number;
		maxChars: number;
		retentionDays: number;
	};
	candidates: {
		retentionDays: number;
	};
	llm: {
		endpoint: string;
		api: 'openai' | 'anthropic';
		model: string;
		apiKeyEnv: string;
		allowRemote: boolean;
		/** 0 = 自动（按待整理项目数推导，见 limits.ts）；>0 为显式上限。 */
		callsPerNight: number;
		/** 0 = 自动（按所选模型上下文窗口推导，见 limits.ts）；>0 为显式上限。 */
		maxInputChars: number;
		maxOutputTokens: number;
		/** 从 Pi 模型目录选模型时记录的上下文窗口 token 数；手填模型或未知时缺省。 */
		contextWindow?: number;
	};
	schedule: {
		enabled: boolean;
		start: string;
		end: string;
		label: string;
		/** 旧版本地定时配置已迁移到 pi-schedule 控制态（幂等标记，ADR-0187 D3）。 */
		migrated?: boolean;
	};
	classifier: {
		conflictAdvice: boolean;
		nightQualityCheck: boolean;
		provider: string;
		model: string;
	};
	projects: Record<string, ProjectGrant>;
}

export interface CaptureRecord {
	id: string;
	at: string;
	project: string;
	text: string;
	source: 'user';
	kind: 'input';
	/** 采集来自哪个会话（ADR-0185 D9）；历史记录没有该字段，不参与跨会话判定。 */
	sessionId?: string;
	/** 材料明确写出的日期（ADR-0185 D5）；未写明则缺省，绝不从采集时间猜。 */
	eventAt?: string;
}

export interface Candidate {
	id: string;
	text: string;
	kind: MemoryKind;
	project: string;
	createdAt: string;
	batchId: string;
	status: 'pending' | 'approved' | 'rejected';
	approvedMemoryId?: string;
	quality?: { verdict: string; reason?: string; at: string } | null;
	/** 拒绝判定（ADR-0185 D2）：判定理由与被判时刻；判定未解除前不可再次批准。 */
	note?: string;
	refusedAt?: string;
	/** 暂缓（ADR-0185 D2）：窗口内队列类提醒不提名，状态与正文不变。 */
	keepUntil?: string;
	tags?: string[];
	/** 所述时刻（ADR-0185 D5）：候选来源材料里明确写出的日期。 */
	eventAt?: string;
	/** 取代指针（ADR-0185 D2）：由谁取代 / 取代了谁，供体检发现悬空指针。 */
	supersededBy?: string;
	supersedes?: string;
	validFrom?: string;
	validUntil?: string;
}

export interface FormalMemory {
	id: string;
	text: string;
	kind: MemoryKind;
	scope: 'project' | 'global';
	project: string | null;
	approvedAt: string;
	originCandidate: string;
	/** 撤回时刻（ADR-0185 D2）：记录保留但不再进入上下文或列表。 */
	retractedAt?: string;
	tags?: string[];
	eventAt?: string;
	supersededBy?: string;
	supersedes?: string;
	validFrom?: string;
	validUntil?: string;
}

export interface UncoveredCapture {
	mode: 'manual' | 'scheduled';
	reason: string;
	at: string;
	/** 门数快照（记录下限与间隔小时），供「为什么跳过」回答。 */
	gate?: { records: number; minRecords: number; intervalHours: number };
	urgency?: number;
	intervalWaived?: boolean;
}

export interface ReplayConclusion {
	memoryId: string;
	verdict: 'helps' | 'hurts' | 'tie';
	note?: string;
	at: string;
}

export interface RunRecord {
	batchId: string;
	at: string;
	mode: 'manual' | 'scheduled';
	status: 'ok' | 'skipped' | 'failed';
	reason: string;
	/** 仅响应元数据（如 finish reason / reasoning token 计数），不含材料、提示词或模型正文。 */
	detail?: string;
	projects: number;
	records: number;
	candidates: number;
	tokens?: number;
	/** 本轮整理后该批项目仍留存在采集缓冲里的材料条数（ADR-0185 D5 选择性归档）。 */
	remaining?: number;
}

export interface NightState {
	windowKey: string;
	startedAt: string;
	count: number;
	/** 本窗口是否已由**自动**（scheduled）整理启动过；手动整理只计入 count 共享限额，不置此位。 */
	autoStarted?: boolean;
	status: 'running' | 'ok' | 'failed' | 'skipped';
	reason?: string;
	detail?: string;
}

export interface CaptureStats {
	accepted: number;
	skippedSensitive: number;
	skippedTooLong: number;
	skippedUnauthorized: number;
	skippedProgrammatic: number;
	trimmedByCapacity: number;
	/** 命中外泄/注入形状、被隔离（只留存脱敏摘录）的条数（ADR-0185 D6）。 */
	quarantined?: number;
}

export interface StoreState {
	lastRun?: RunRecord;
	night?: NightState;
	captureStats?: CaptureStats;
	/** 最后一次夜间尝试（ADR-0185 D8）：跳过也记；与 lastRun（何时改过记忆）分开。 */
	lastAttempt?: UncoveredCapture;
	/** 连续跳过次数（ADR-0185 D8）。 */
	skipCount?: number;
	/** 已归档的采集材料累计数（ADR-0185 D5 选择性归档报告）。 */
	archivedRecords?: number;
	/** 弱化评测的最后一次人判结论与历史（ADR-0185 D9）。 */
	lastReplay?: ReplayConclusion;
	replayResults?: ReplayConclusion[];
	/** 采集材料当前条数（交互式 input 路径的容量判据，避免每次全量扫描 capture.jsonl）。 */
	captureCount?: number;
}

export interface DecisionGate {
	allowed: boolean;
	token: string | null;
	reason?: string;
}
