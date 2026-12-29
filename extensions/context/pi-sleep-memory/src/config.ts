import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveProjectAnchor } from './project.ts';
import type { ProjectGrant, SleepConfig } from './types.ts';

export const PLUGIN_NAME = 'pi-sleep-memory';

export function defaultConfig(): SleepConfig {
	return {
		capture: { maxEntries: 2000, maxChars: 8000, retentionDays: 7 },
		candidates: { retentionDays: 30 },
		llm: {
			endpoint: '',
			api: 'openai',
			model: '',
			apiKeyEnv: '',
			allowRemote: false,
			// 0 = 自动（按待整理项目数推导，见 limits.ts）
			callsPerNight: 0,
			// 0 = 自动（按模型上下文窗口推导，见 limits.ts）
			maxInputChars: 0,
			// 0 = 自动（OpenAI 省略 max_tokens；Anthropic 用安全回退值）
			maxOutputTokens: 0,
		},
		schedule: {
			enabled: false,
			start: '03:00',
			end: '06:00',
			label: 'com.zenone.pi-sleep-memory.nightly',
			migrated: false,
		},
		classifier: {
			conflictAdvice: false,
			nightQualityCheck: false,
			provider: '',
			model: '',
		},
		projects: {},
	};
}

function intInRange(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 与 intInRange 相同，但 0 代表「自动」而不是被夹到下限（缺省 / 非法回退 fallback）。 */
function autoOrIntInRange(value: unknown, fallback: number, min: number, max: number): number {
	if (value === undefined || value === null || value === '') return fallback;
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n)) return fallback;
	const truncated = Math.trunc(n);
	if (truncated === 0) return 0;
	return Math.min(max, Math.max(min, truncated));
}

function contextWindowLimit(value: unknown): number | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n) || n < 1000 || n > 10_000_000) return undefined;
	return Math.trunc(n);
}

function outputTokenLimit(value: unknown, fallback: number): number {
	if (value === undefined || value === null || value === '') return fallback;
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n)) return fallback;
	if (n <= 0) return 0;
	return Math.min(8192, Math.max(64, Math.trunc(n)));
}

function clock(value: unknown, fallback: string): string {
	if (typeof value !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(value.trim()))
		return fallback;
	const [h, m] = value.trim().split(':');
	return `${h!.padStart(2, '0')}:${m}`;
}

export function normalizeConfig(raw: unknown): SleepConfig {
	const base = defaultConfig();
	if (!raw || typeof raw !== 'object') return base;
	const r = raw as Record<string, Record<string, unknown> | undefined>;
	const capture = r.capture ?? {};
	const candidates = r.candidates ?? {};
	const llm = r.llm ?? {};
	const schedule = r.schedule ?? {};
	const classifier = r.classifier ?? {};
	const projects: Record<string, ProjectGrant> = {};
	if (r.projects && typeof r.projects === 'object') {
		for (const [path, value] of Object.entries(r.projects as Record<string, unknown>)) {
			if (!path) continue;
			const entry = (value ?? {}) as Record<string, unknown>;
			projects[path] = {
				capture: entry.capture === true,
				...(typeof entry.grantedAt === 'string' ? { grantedAt: entry.grantedAt } : {}),
			};
		}
	}
	return {
		capture: {
			maxEntries: intInRange(capture.maxEntries, base.capture.maxEntries, 1, 50000),
			maxChars: intInRange(capture.maxChars, base.capture.maxChars, 100, 20000),
			retentionDays: intInRange(capture.retentionDays, base.capture.retentionDays, 1, 365),
		},
		candidates: {
			retentionDays: intInRange(
				candidates.retentionDays,
				base.candidates.retentionDays,
				1,
				365,
			),
		},
		llm: {
			endpoint: typeof llm.endpoint === 'string' ? llm.endpoint.trim() : '',
			api: llm.api === 'anthropic' ? 'anthropic' : 'openai',
			model: typeof llm.model === 'string' ? llm.model.trim() : '',
			apiKeyEnv:
				typeof llm.apiKeyEnv === 'string' &&
				/^[A-Za-z_][A-Za-z0-9_]*$/.test(llm.apiKeyEnv.trim())
					? llm.apiKeyEnv.trim()
					: '',
			allowRemote: llm.allowRemote === true,
			callsPerNight: autoOrIntInRange(llm.callsPerNight, base.llm.callsPerNight, 1, 20),
			maxInputChars: autoOrIntInRange(llm.maxInputChars, base.llm.maxInputChars, 200, 100000),
			maxOutputTokens: outputTokenLimit(llm.maxOutputTokens, base.llm.maxOutputTokens),
			...(contextWindowLimit(llm.contextWindow)
				? { contextWindow: contextWindowLimit(llm.contextWindow) }
				: {}),
		},
		schedule: {
			enabled: schedule.enabled === true,
			start: clock(schedule.start, base.schedule.start),
			end: clock(schedule.end, base.schedule.end),
			label:
				typeof schedule.label === 'string' && /^[A-Za-z0-9._-]+$/.test(schedule.label)
					? schedule.label
					: base.schedule.label,
			migrated: schedule.migrated === true,
		},
		classifier: {
			conflictAdvice: classifier.conflictAdvice === true,
			nightQualityCheck: classifier.nightQualityCheck === true,
			provider: typeof classifier.provider === 'string' ? classifier.provider.trim() : '',
			model: typeof classifier.model === 'string' ? classifier.model.trim() : '',
		},
		projects,
	};
}

/** Config/data root. Extension resolves the standard path through pi-config; standalone CLI uses this. */
export function defaultConfigRoot(): string {
	const env = (process.env.PI_SLEEP_MEMORY_HOME || '').trim();
	if (env) return resolve(env);
	const base = process.env.HOME || homedir();
	// config-exempt: standalone TS entry runs under native Node without @zenone/* resolution
	const path = join(base, '.pi', 'agent', 'extensions-data', PLUGIN_NAME); // config-exempt
	return resolve(path);
}

export function configPath(root: string): string {
	return join(root, 'config.json');
}

export function dataDir(root: string): string {
	return join(root, 'data');
}

export function projectConfigPath(cwd: string): string {
	// config-exempt: project policy is a separate tightening layer, not a merged personal config
	return join(cwd, '.pi', 'extensions-data', PLUGIN_NAME, 'config.json'); // config-exempt
}

export function ensurePrivateDir(dir: string): void {
	// 已存在的目录不改权限：它可能是用户共享的目录（如 macOS 的 ~/Library/LaunchAgents），
	// 注册调度不应把系统目录从 0755 改成 0700。只收紧本函数新建的目录。
	const existed = existsSync(dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (existed) return;
	try {
		chmodSync(dir, 0o700);
	} catch {
		/* best effort on platforms without POSIX modes */
	}
}

export function writePrivateFile(path: string, content: string): void {
	ensurePrivateDir(dirname(path));
	const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600, encoding: 'utf8' });
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
	try {
		chmodSync(path, 0o600);
	} catch {
		/* ignore */
	}
}

function parseJsonRecord(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('config must be a JSON object');
	}
	return parsed as Record<string, unknown>;
}

export function loadUserConfig(root: string): SleepConfig {
	const file = configPath(root);
	if (!existsSync(file)) return defaultConfig();
	const text = readFileSync(file, 'utf8');
	try {
		return normalizeConfig(parseJsonRecord(text));
	} catch (error) {
		// 配置文件损坏必须大声失败：静默回退默认值会丢掉全部采集授权，并在下次保存时覆盖原配置。
		throw new Error(
			`配置文件无法解析 ${file}: ${error instanceof Error ? error.message : 'unknown'}`,
		);
	}
}

export function saveUserConfig(root: string, config: SleepConfig): SleepConfig {
	const normalized = normalizeConfig(config);
	writePrivateFile(configPath(root), `${JSON.stringify(normalized, null, 2)}\n`);
	return normalized;
}

export interface ProjectPolicy {
	denyCapture: boolean;
	reason: string;
}

export function readProjectPolicy(cwd: string): ProjectPolicy {
	const file = projectConfigPath(cwd);
	if (!existsSync(file)) return { denyCapture: false, reason: 'unset' };
	try {
		const raw = parseJsonRecord(readFileSync(file, 'utf8'));
		const captureRaw = raw.capture;
		const captureDeny =
			!!captureRaw &&
			typeof captureRaw === 'object' &&
			(captureRaw as Record<string, unknown>).deny === true;
		const deny: boolean = raw.denyCapture === true || captureDeny;
		return { denyCapture: deny, reason: deny ? 'project-deny' : 'unset' };
	} catch {
		return { denyCapture: true, reason: 'invalid-project-policy' };
	}
}

export function projectGrant(config: SleepConfig, cwd: string): ProjectGrant | undefined {
	const anchor = resolveProjectAnchor(cwd);
	const direct = config.projects[anchor];
	if (direct) return direct;
	// 兼容尚未迁移的旧路径键：按项目锚点归一后仍命中同一项目。
	for (const [key, grant] of Object.entries(config.projects)) {
		if (resolveProjectAnchor(key) === anchor) return grant;
	}
	return undefined;
}

export function readEffectiveProjectPolicy(cwd: string): ProjectPolicy {
	// 项目级 denyCapture 同时检查当前目录与项目锚点，任一收紧即取该结果（ADR-0182 D2 修订）。
	const anchor = resolveProjectAnchor(cwd);
	for (const dir of new Set([resolve(cwd), anchor])) {
		const policy = readProjectPolicy(dir);
		if (policy.denyCapture) return policy;
	}
	return { denyCapture: false, reason: 'unset' };
}

export function captureDecision(
	config: SleepConfig,
	cwd: string,
): { allowed: boolean; reason: string } {
	const policy = readEffectiveProjectPolicy(cwd);
	if (policy.denyCapture) return { allowed: false, reason: policy.reason };
	const grant = projectGrant(config, cwd);
	if (!grant?.capture) return { allowed: false, reason: 'no-user-grant' };
	return { allowed: true, reason: 'granted' };
}

export function grantProject(
	config: SleepConfig,
	cwd: string,
	capture: boolean,
	now = new Date().toISOString(),
): SleepConfig {
	const anchor = resolveProjectAnchor(cwd);
	const next = structuredClone(config);
	for (const key of Object.keys(next.projects)) {
		if (key === anchor || resolveProjectAnchor(key) === anchor) delete next.projects[key];
	}
	if (capture) next.projects[anchor] = { capture: true, grantedAt: now };
	return next;
}

export function fileMode(path: string): number | null {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return null;
	}
}
