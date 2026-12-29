import { join } from 'node:path';
import { homedir } from 'node:os';
import {
	buildLaunchAgentPlist as buildPlist,
	canManageSchedule as canManage,
	checkScheduleGate,
	cleanupLegacyOsSchedule,
	clearTaskEnv,
	defaultOsLabel,
	defaultRoot,
	detectLegacyOsSchedule,
	effectiveTaskRule,
	getScheduleStatus as getStatus,
	launchAgentPath,
	loadTaskEnv,
	registerTask,
	taskEnvReadiness,
	triggers,
	unregisterTask,
	writeTaskEnv,
	type EnvLoadResult,
	type EnvWriteResult,
	type GateCheck,
	type ScheduleDeps as BaseScheduleDeps,
	type ScheduleStatus as BaseScheduleStatus,
	type TaskRecord,
	type TriggerSpec,
} from '@zenone/pi-schedule';
import type { SleepConfig } from './types.ts';

export { describeTaskEnv } from '@zenone/pi-schedule';

export const SLEEP_TASK_ID = 'pi-sleep-memory';
export const CRON_BEGIN = '# BEGIN pi-schedule:pi-sleep-memory';
export const CRON_END = '# END pi-schedule:pi-sleep-memory';
/** 0.1.0 旧版调度项的 cron 标记（升级后探测并在注册/注销时自动清理）。 */
export const LEGACY_CRON_BEGIN = '# BEGIN pi-sleep-memory-nightly';
export const LEGACY_CRON_END = '# END pi-sleep-memory-nightly';
/** 插件默认执行规则（执行规则真相源是 pi-schedule 控制态；这里是缺省值）。 */
export const SLEEP_ALLOWED_SPEC_KINDS = ['window'] as const;

export interface ExecResult {
	ok: boolean;
	status?: number;
	stdout: string;
	stderr: string;
}

export type ExecRunner = (command: string, args: string[], stdin?: string) => ExecResult;

export interface ScheduleDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
	uid?: number;
	exec?: ExecRunner;
	nodePath?: string;
	cliPath?: string;
}

export interface ScheduleStatus {
	platformSupported: boolean;
	localOnly: boolean;
	plistExists: boolean;
	loaded: boolean;
	state:
		| 'unsupported'
		| 'remote'
		| 'unregistered'
		| 'registered-paused'
		| 'registered-enabled'
		| 'unknown';
	label: string;
	path: string;
	detail: string;
	/** 系统里是否残留 0.1.0 旧 label / 旧 cron 标记（注册或注销时自动清理）。 */
	legacyPresent: boolean;
}

/** 插件默认执行规则（来自 config 的旧字段，仅作为 defaultSpec；不覆盖 pi-schedule 持久化规则）。 */
export function sleepScheduleSpec(config: SleepConfig): TriggerSpec {
	return {
		kind: 'window',
		start: config.schedule.start,
		end: config.schedule.end,
		intervalMinutes: 60,
	};
}

/** 生效执行规则：来自 pi-schedule 控制态（持久化规则优先），否则回退插件默认。 */
export function sleepEffectiveSpec(config: SleepConfig, deps: ScheduleDeps = {}): TriggerSpec {
	const effective = effectiveTaskRule(
		SLEEP_TASK_ID,
		{ defaultSpec: sleepScheduleSpec(config), allowedSpecKinds: [...SLEEP_ALLOWED_SPEC_KINDS] },
		sleepScheduleRoot(deps),
	);
	return effective.spec ?? sleepScheduleSpec(config);
}

/** sleep 数据根（与 defaultConfigRoot 同口径，但可注入 home/env 便于测试）。 */
function sleepDataRoot(deps: ScheduleDeps = {}): string {
	return defaultRoot({
		plugin: 'pi-sleep-memory',
		envVar: 'PI_SLEEP_MEMORY_HOME',
		home: deps.home,
		env: deps.env,
	});
}

/** pi-schedule 总控/登记表所在根（用户级唯一来源）。 */
export function sleepScheduleRoot(deps: ScheduleDeps = {}): string {
	return defaultRoot({ home: deps.home, env: deps.env });
}

function pickDeps(deps: ScheduleDeps): BaseScheduleDeps {
	return {
		platform: deps.platform,
		env: deps.env,
		home: deps.home,
		uid: deps.uid,
		exec: deps.exec,
	};
}

export function sleepTaskDescriptor(
	config: SleepConfig,
	options: { root: string; nodePath?: string; cliPath?: string; deps?: ScheduleDeps },
): TaskRecord {
	const nodePath = options.nodePath ?? process.execPath;
	const cliPath = options.cliPath ?? join(import.meta.dirname, '..', 'cli.ts');
	const envNames = config.llm.apiKeyEnv ? [config.llm.apiKeyEnv] : [];
	return {
		taskId: SLEEP_TASK_ID,
		plugin: 'pi-sleep-memory',
		label: '夜间记忆整理',
		description: '按夜间窗口整理已授权项目的采集材料为候选记忆',
		spec: sleepEffectiveSpec(config, options.deps ?? {}),
		allowedSpecKinds: [...SLEEP_ALLOWED_SPEC_KINDS],
		envNames,
		osLabel: defaultOsLabel(SLEEP_TASK_ID),
		entry: { command: [nodePath, cliPath, 'run', '--scheduled', '--root', options.root] },
		staticEnv: { PI_SLEEP_MEMORY_HOME: options.root },
		logDir: join(options.root, 'logs'),
	};
}

function descriptorFor(config: SleepConfig, deps: ScheduleDeps): TaskRecord {
	return sleepTaskDescriptor(config, {
		root: sleepDataRoot(deps),
		nodePath: deps.nodePath,
		cliPath: deps.cliPath,
		deps,
	});
}

export function windowTriggers(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): Array<{ hour: number; minute: number }> {
	return triggers(sleepEffectiveSpec(config, deps)).map(({ hour, minute }) => ({ hour, minute }));
}

export function canManageSchedule(deps: ScheduleDeps = {}): { ok: boolean; reason: string } {
	return canManage(pickDeps(deps));
}

export function buildLaunchAgentPlist(input: {
	label: string;
	nodePath: string;
	cliPath: string;
	root: string;
	home: string;
	config: SleepConfig;
}): string {
	// label 由 pi-schedule 统一为 com.zenone.pi-schedule.<taskId>（Q17 B：不沿用旧 label）。
	const descriptor = sleepTaskDescriptor(input.config, {
		root: input.root,
		nodePath: input.nodePath,
		cliPath: input.cliPath,
		deps: { home: input.home },
	});
	return buildPlist(descriptor, { home: input.home, logsDir: join(input.root, 'logs') });
}

function mapStatus(
	status: BaseScheduleStatus,
	descriptor: TaskRecord,
	deps: ScheduleDeps,
): ScheduleStatus {
	const registered = status.state === 'registered';
	const loaded = registered || status.detail === 'loaded-without-plist';
	const plistExists = registered || status.detail === 'plist-present-not-loaded';
	const gate = checkScheduleGate(SLEEP_TASK_ID, sleepScheduleRoot(deps));
	const state: ScheduleStatus['state'] = registered
		? gate.allowed
			? 'registered-enabled'
			: 'registered-paused'
		: (status.state as ScheduleStatus['state']);
	return {
		label: descriptor.osLabel,
		path: status.path,
		platformSupported: status.platformSupported,
		localOnly: status.localOnly,
		plistExists,
		loaded,
		state,
		detail: status.detail,
		legacyPresent: false,
	};
}

/** 0.1.0 旧调度项描述：旧 label（默认 com.zenone.pi-sleep-memory.nightly 或用户自定义 label）与旧 cron 标记块。 */
function sleepLegacyDescriptor(config: SleepConfig): {
	labels: string[];
	cronBlocks: Array<{ begin: string; end: string }>;
} {
	const label = config.schedule.label;
	const labels = label && label !== defaultOsLabel(SLEEP_TASK_ID) ? [label] : [];
	return { labels, cronBlocks: [{ begin: LEGACY_CRON_BEGIN, end: LEGACY_CRON_END }] };
}

/** 0.1.0 旧调度项探测（只读，委托 pi-schedule 统一原语，不直接调用 launchctl/crontab）。 */
export function legacySchedulePresent(config: SleepConfig, deps: ScheduleDeps = {}): boolean {
	return detectLegacyOsSchedule(sleepLegacyDescriptor(config), pickDeps(deps)).present;
}

/** 清理 0.1.0 旧调度项（委托 pi-schedule 统一原语）；不存在时返回 absent。 */
export function cleanupLegacySchedule(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): { ok: boolean; reason: string; removed: string[] } {
	return cleanupLegacyOsSchedule(sleepLegacyDescriptor(config), pickDeps(deps));
}

export function getScheduleStatus(config: SleepConfig, deps: ScheduleDeps = {}): ScheduleStatus {
	const descriptor = descriptorFor(config, deps);
	const base = mapStatus(getStatus(descriptor, pickDeps(deps)), descriptor, deps);
	return { ...base, legacyPresent: legacySchedulePresent(config, deps) };
}

export function registerSchedule(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): { ok: boolean; reason: string; path: string } {
	const platform = deps.platform ?? process.platform;
	const descriptor = descriptorFor(config, deps);
	const osPath =
		platform === 'linux'
			? 'crontab'
			: launchAgentPath(descriptor.osLabel, deps.home ?? homedir());
	// 非法窗口直接拒绝（不触碰 crontab / plist，也不做旧项清理）
	if (triggers(sleepEffectiveSpec(config, deps)).length === 0)
		return { ok: false, reason: 'invalid-window', path: osPath };
	const cleanup = cleanupLegacySchedule(config, deps);
	if (!cleanup.ok) return { ok: false, reason: cleanup.reason, path: osPath };
	const res = registerTask(descriptor, sleepScheduleRoot(deps), pickDeps(deps));
	return {
		ok: res.ok,
		reason: res.reason === 'invalid-spec' ? 'invalid-window' : res.reason,
		path: res.path,
	};
}

export function unregisterSchedule(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): { ok: boolean; reason: string } {
	const cleanup = cleanupLegacySchedule(config, deps);
	if (!cleanup.ok) return { ok: false, reason: cleanup.reason };
	return unregisterTask(descriptorFor(config, deps), sleepScheduleRoot(deps), pickDeps(deps));
}

// ---------------------------------------------------------------- 总控与凭证 --

export function sleepGateStatus(deps: ScheduleDeps = {}): GateCheck {
	return checkScheduleGate(SLEEP_TASK_ID, sleepScheduleRoot(deps));
}

export function loadSleepTaskEnv(deps: ScheduleDeps = {}): EnvLoadResult {
	return loadTaskEnv(SLEEP_TASK_ID, {
		root: sleepScheduleRoot(deps),
		env: deps.env ?? process.env,
	});
}

export function sleepEnvReadiness(config: SleepConfig, deps: ScheduleDeps = {}) {
	const envNames = config.llm.apiKeyEnv ? [config.llm.apiKeyEnv] : [];
	return taskEnvReadiness(SLEEP_TASK_ID, envNames, {
		root: sleepScheduleRoot(deps),
		env: deps.env ?? process.env,
	});
}

export function syncSleepTaskEnv(
	config: SleepConfig,
	sourceEnv: Record<string, string | undefined> = process.env,
	deps: ScheduleDeps = {},
): EnvWriteResult {
	const envNames = config.llm.apiKeyEnv ? [config.llm.apiKeyEnv] : [];
	return writeTaskEnv(SLEEP_TASK_ID, envNames, sourceEnv, sleepScheduleRoot(deps));
}

export function clearSleepTaskEnv(deps: ScheduleDeps = {}): { ok: boolean; reason: string } {
	return clearTaskEnv(SLEEP_TASK_ID, sleepScheduleRoot(deps));
}
