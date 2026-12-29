export const PLUGIN_NAME: string;
export const SAFE_TASK_ID: RegExp;
export const ENV_NAME: RegExp;
export interface GateState {
	readable: boolean;
	global: boolean;
	tasks: Record<string, boolean>;
	skipUntil: Record<string, string>;
	rules: Record<string, TriggerSpec>;
}
export interface GateCheck {
	allowed: boolean;
	reason: string;
	/** reason 为 schedule-skipped-once 时的单次跳过截止时刻（UTC ISO）。 */
	until?: string;
}
export interface GateSaveResult {
	ok: boolean;
	reason: string;
	clearedSkip?: boolean;
}
export interface EffectiveTaskRule {
	spec: TriggerSpec;
	source: 'persisted' | 'default';
	allowedSpecKinds: string[];
}
export interface LegacyOsSchedule {
	labels?: string[];
	cronBlocks?: Array<{ begin: string; end: string }>;
}
export interface ExecResult {
	ok: boolean;
	status?: number;
	stdout: string;
	stderr: string;
}
export type ExecRunner = (command: string, args: string[], stdin?: string) => ExecResult;
export interface ScheduleDeps {
	platform?: string;
	env?: Record<string, string | undefined>;
	home?: string;
	uid?: number;
	exec?: ExecRunner;
	/** 允许调用方一次回读 `crontab -l` 后复用（Linux 批量查询不重复 spawn）。 */
	crontab?: { ok: boolean; content: string };
}
export interface TriggerSpecWindow {
	kind: 'window';
	start: string;
	end: string;
	intervalMinutes?: number;
}
export interface TriggerSpecCalendar {
	kind: 'calendar';
	hour: number;
	minute: number;
	weekday?: number;
}
export type TriggerSpec = TriggerSpecWindow | TriggerSpecCalendar;
export interface TaskRecord {
	taskId: string;
	plugin: string;
	label: string;
	description: string;
	spec: TriggerSpec;
	envNames: string[];
	osLabel: string;
	entry: { command: string[] };
	staticEnv?: Record<string, string>;
	logDir?: string;
	osRegistered?: boolean;
	allowedSpecKinds?: string[];
	lastRun?: { at: string; status: string; reason: string; durationMs?: number };
}
export interface Registry {
	readable: boolean;
	version: number;
	tasks: Record<string, TaskRecord>;
}
export interface EnvWriteResult {
	ok: boolean;
	reason: string;
	written: string[];
	missing: string[];
	/** 当前环境缺失但保留了已保存旧值的变量名。 */
	preserved?: string[];
	path?: string;
}
export interface EnvLoadResult {
	ok: boolean;
	loaded: string[];
	reason: string;
}
export interface ScheduleStatus {
	label: string;
	path: string;
	platformSupported: boolean;
	localOnly: boolean;
	registered: boolean | null;
	state: 'registered' | 'unregistered' | 'unknown' | 'unsupported' | 'remote';
	detail: string;
}
export function assertTaskId(taskId: string): string;
export function defaultRoot(options?: {
	home?: string;
	env?: Record<string, string | undefined>;
	plugin?: string;
	envVar?: string;
}): string;
export function paths(root?: string): {
	root: string;
	config: string;
	registry: string;
	envDir: string;
	logsDir: string;
	events: string;
};
export function ensurePrivateDir(dir: string): string;
export function writePrivateFile(path: string, content: string): void;
export function withFileLock<T>(file: string, fn: () => T): T;
export function readPrivateText(path: string): string | undefined;
export function fileMode(path: string): number | null;
export function appendEvent(root: string, event: Record<string, unknown>): void;
export function readGate(root?: string): GateState;
export function checkScheduleGate(
	taskId: string,
	root?: string,
	options?: { now?: Date | string | number },
): GateCheck;
export function setGlobalGate(allowed: boolean, root?: string): GateSaveResult;
export function setTaskGate(taskId: string, allowed: boolean, root?: string): GateSaveResult;
export function setTaskSkipUntil(
	taskId: string,
	until: string | null,
	root?: string,
): GateSaveResult;
export function clearTaskSkip(taskId: string, root?: string): GateSaveResult;
export function readTaskRule(taskId: string, root?: string): TriggerSpec | undefined;
export function effectiveTaskRule(
	taskId: string,
	registration: { defaultSpec?: TriggerSpec; allowedSpecKinds?: string[] },
	root?: string,
): EffectiveTaskRule;
export function setTaskRule(taskId: string, spec: TriggerSpec, root?: string): GateSaveResult;
export function clearTaskRule(taskId: string, root?: string): GateSaveResult;
export function localDay(date: Date): string;
export function windowBounds(
	spec: TriggerSpec,
	now?: Date,
): { inWindow: boolean; start: Date; end: Date } | null;
export function isInWindow(spec: TriggerSpec, now?: Date): boolean;
export function windowKeyFor(spec: TriggerSpec, now?: Date): string;
export function nextTriggerDate(spec: TriggerSpec, now?: Date): Date | null;
export function computeSkipUntil(spec: TriggerSpec, now?: Date): string | null;
export function describeTriggerSpec(spec: TriggerSpec | undefined): string;
export function specEquals(a: TriggerSpec | undefined, b: TriggerSpec | undefined): boolean;
export function describeScheduleReason(reason: string, reasonText?: string): string;
export const HISTORY_LIMIT: number;
export const SUMMARY_MAX: number;
export function historyDir(root?: string): string;
export function historyPath(taskId: string, root?: string): string;
export function sanitizeSummary(summary: unknown): string | undefined;
export interface TaskRunEntry {
	at: string;
	trigger: 'scheduled' | 'manual';
	status: string;
	reason: string;
	reasonText?: string;
	durationMs?: number;
	summary?: string;
}
export function readTaskHistory(
	taskId: string,
	root?: string,
): { readable: boolean; entries: TaskRunEntry[] };
export function appendTaskHistory(
	taskId: string,
	entry: Partial<TaskRunEntry> & { status: string; reason?: string },
	root?: string,
): { ok: boolean; reason: string };
export function isFailureStatus(status: string): boolean;
export function countConsecutiveFailures(entries?: TaskRunEntry[]): number;
export function computeGateState(
	gate: GateState,
	taskId: string,
	now?: Date,
): 'gate-unreadable' | 'gate-disabled' | 'task-disabled' | 'skipped-once' | 'enabled';
export interface TaskHealth {
	anomalies: Array<{ code: string; label: string }>;
	anomalyCount: number;
	consecutiveFailures: number;
	ruleSynced: boolean;
	gateState: ReturnType<typeof computeGateState>;
	skipUntil?: string;
	logDir?: string;
}
export function evaluateTaskHealth(params: Record<string, unknown>): TaskHealth;
export function collectTaskHealth(
	taskId: string,
	registration?: {
		defaultSpec?: TriggerSpec;
		allowedSpecKinds?: string[];
		envNames?: string[];
	},
	options?: {
		root?: string;
		env?: Record<string, string | undefined>;
		osState?: string;
		now?: Date;
	},
): TaskHealth;
export function summarizeAnomalies(healths?: TaskHealth[]): number;
export function taskEnvPath(taskId: string, root?: string): string;
export function writeTaskEnv(
	taskId: string,
	envNames: string[],
	sourceEnv?: Record<string, string | undefined>,
	root?: string,
): EnvWriteResult;
export function readTaskEnvState(
	taskId: string,
	root?: string,
): {
	exists: boolean;
	secure: boolean;
	invalid?: boolean;
	names: string[];
	values: Record<string, string>;
	mode?: number;
};
export function loadTaskEnv(
	taskId: string,
	options?: { root?: string; env?: Record<string, string | undefined> },
): EnvLoadResult;
export function clearTaskEnv(taskId: string, root?: string): { ok: boolean; reason: string };
export function taskEnvReadiness(
	taskId: string,
	envNames: string[],
	options?: { root?: string; env?: Record<string, string | undefined> },
): {
	ready: boolean;
	names: Array<{ name: string; source: string }>;
	problem?: string;
	exists: boolean;
};
export function describeTaskEnv(
	envNames: string[],
	readiness:
		| {
				ready: boolean;
				names: Array<{ name: string; source: string }>;
				problem?: string;
				exists: boolean;
		  }
		| undefined,
): string;
export function readRegistry(root?: string): Registry;
export function upsertTask(
	task: Partial<TaskRecord> & { taskId: string },
	root?: string,
): GateSaveResult;
export function removeTask(taskId: string, root?: string): GateSaveResult;
export function setOsRegistered(taskId: string, registered: boolean, root?: string): GateSaveResult;
export function recordTaskRun(
	taskId: string,
	summary: {
		at?: string;
		trigger?: 'scheduled' | 'manual';
		status: string;
		reason?: string;
		reasonText?: string;
		durationMs?: number;
		summary?: string;
	},
	root?: string,
): GateSaveResult;
export const CRON_PREFIX: string;
export const MAX_WINDOW_TRIGGERS: number;
export const SAFE_OS_LABEL: RegExp;
export function isValidOsLabel(label: string): boolean;
export function assertOsLabel(label: string): string;
export function defaultOsLabel(taskId: string): string;
export function cronBeginMark(taskId: string): string;
export function cronEndMark(taskId: string): string;
export function triggers(
	spec: TriggerSpec,
): Array<{ hour: number; minute: number; weekday?: number }>;
export function validateSpec(spec: TriggerSpec): boolean;
export function defaultExec(command: string, args: string[], stdin?: string): ExecResult;
export function launchAgentPath(label: string, home?: string): string;
export function canManageSchedule(deps?: ScheduleDeps): { ok: boolean; reason: string };
export function buildLaunchAgentPlist(
	task: TaskRecord,
	options?: { home?: string; logsDir?: string },
): string;
export function buildCronBlock(
	task: TaskRecord,
	options?: { home?: string; logsDir?: string },
): string;
export function hasCronBlock(crontab: string, taskId: string): boolean;
export function hasMalformedCronBlock(crontab: string, taskId: string): boolean;
export function hasMarkedBlock(crontab: string, begin: string, end: string): boolean;
export function stripMarkedBlock(crontab: string, begin: string, end: string): string;
export function hasMalformedMarkedBlock(crontab: string, begin: string, end: string): boolean;
export function readCrontab(exec: ExecRunner): { ok: boolean; content: string };
export function getScheduleStatus(task: TaskRecord, deps?: ScheduleDeps): ScheduleStatus;
export function registerTask(
	task: TaskRecord,
	root?: string,
	deps?: ScheduleDeps,
): { ok: boolean; reason: string; path: string };
export function unregisterTask(
	task: TaskRecord | string,
	root?: string,
	deps?: ScheduleDeps,
): { ok: boolean; reason: string };
export function cleanupLegacyOsSchedule(
	legacy: LegacyOsSchedule,
	deps?: ScheduleDeps,
): { ok: boolean; reason: string; removed: string[] };
export function detectLegacyOsSchedule(
	legacy: LegacyOsSchedule,
	deps?: ScheduleDeps,
): { present: boolean; reason: string; found: string[] };
export interface AuditFinding {
	level: 'ERROR' | 'WARN';
	rule: string;
	file: string;
	line: number;
	message: string;
	snippet: string;
}
export interface AuditResult {
	root: string;
	scannedFiles: number;
	findings: AuditFinding[];
	errorCount: number;
	warnCount: number;
}
export function auditSourceText(filePath: string, text: string): Array<Omit<AuditFinding, 'file'>>;
export function runAudit(targetDir?: string, options?: { silent?: boolean }): AuditResult;
export function formatAuditReport(result: AuditResult): string;
export const AUDIT_SKIP_DIRS: Set<string>;
export const THIRD_PARTY_CRON_LIBS: string[];
