import { execFileSync } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from './config.ts';
import type { SleepConfig } from './types.ts';

export interface ExecResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

export type ExecRunner = (command: string, args: string[], stdin?: string) => ExecResult;

export const defaultExec: ExecRunner = (command, args, stdin) => {
	try {
		const stdout = execFileSync(command, args, {
			encoding: 'utf8',
			timeout: 8000,
			stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			...(stdin !== undefined ? { input: stdin } : {}),
		});
		return { ok: true, stdout: String(stdout), stderr: '' };
	} catch (error) {
		const err = error as {
			status?: number;
			stdout?: string;
			stderr?: string;
			message?: string;
		};
		return {
			ok: false,
			stdout: String(err.stdout ?? ''),
			stderr: String(err.stderr ?? err.message ?? 'exec-failed'),
		};
	}
};

export interface ScheduleDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
	uid?: number;
	exec?: ExecRunner;
	nodePath?: string;
	cliPath?: string;
}

export function launchAgentPath(label: string, home = homedir()): string {
	return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

function clockMinutes(clock: string): number | null {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(clock.trim());
	if (!match) return null;
	return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * launchd 的触发时刻：从窗口起点每 60 分钟一次，全部落在窗口内（含起点的分钟数）。
 * 只按整点生成会漏掉非整点起始的窗口（如 03:30–04:00 唯一触发 03:00 将被
 * `outside-window` 跳过，该窗口整夜不跑）。
 */
export function windowTriggers(config: SleepConfig): Array<{ hour: number; minute: number }> {
	const start = clockMinutes(config.schedule.start);
	const end = clockMinutes(config.schedule.end);
	if (start === null || end === null) return [{ hour: 3, minute: 0 }];
	// 起止相同 = 永远不在窗口内（consolidate 的 inScheduleWindow 同样判为 false）：
	// 不生成任何触发点，否则任务每夜被唤醒、必定跳过并让连续跳过数逐夜累加。
	if (start === end) return [];
	const length = end > start ? end - start : 1440 - start + end;
	const out: Array<{ hour: number; minute: number }> = [];
	for (let offset = 0; offset < length && out.length < 12; offset += 60) {
		const total = (start + offset) % 1440;
		out.push({ hour: Math.floor(total / 60), minute: total % 60 });
	}
	return out.length ? out : [{ hour: 3, minute: 0 }];
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

export function buildLaunchAgentPlist(input: {
	label: string;
	nodePath: string;
	cliPath: string;
	root: string;
	home: string;
	config: SleepConfig;
}): string {
	const triggers = windowTriggers(input.config);
	const calendar = triggers
		.map(
			({ hour, minute }) =>
				`    <dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>`,
		)
		.join('\n');
	const logs = join(input.root, 'logs');
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(input.nodePath)}</string>
    <string>${escapeXml(input.cliPath)}</string>
    <string>run</string>
    <string>--scheduled</string>
    <string>--root</string>
    <string>${escapeXml(input.root)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_SLEEP_MEMORY_HOME</key><string>${escapeXml(input.root)}</string>
    <key>HOME</key><string>${escapeXml(input.home)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <array>
${calendar}
  </array>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${escapeXml(join(logs, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${escapeXml(join(logs, 'launchd.err.log'))}</string>
</dict>
</plist>
`;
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
}

export const CRON_BEGIN = '# BEGIN pi-sleep-memory-nightly';
export const CRON_END = '# END pi-sleep-memory-nightly';

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * crontab 会先把命令里的裸 `%` 解释成换行（shell 引号挡不住），所以路径里出现 `%` 时必须转义，
 * 否则写入的定时任务会被 cron 截断、夜间整理静默不跑。
 */
function cronQuote(value: string): string {
	return shellQuote(value).replace(/%/g, '\\%');
}

/** cron 标记块：只读写属于本插件自己的块，不触碰他人条目（ADR-0185 D7）。 */
export function buildCronBlock(input: {
	nodePath: string;
	cliPath: string;
	root: string;
	home: string;
	config: SleepConfig;
}): string {
	const lines = [CRON_BEGIN];
	for (const { hour, minute } of windowTriggers(input.config)) {
		lines.push(
			`${minute} ${hour} * * * PI_SLEEP_MEMORY_HOME=${cronQuote(input.root)} HOME=${cronQuote(input.home)} ${cronQuote(input.nodePath)} ${cronQuote(input.cliPath)} run --scheduled --root ${cronQuote(input.root)} >> ${cronQuote(join(input.root, 'logs', 'cron.log'))} 2>&1`,
		);
	}
	lines.push(CRON_END);
	return `${lines.join('\n')}\n`;
}

function stripCronBlock(crontab: string): string {
	const lines = crontab.split('\n');
	const out: string[] = [];
	let inside = false;
	for (const line of lines) {
		if (line.trim() === CRON_BEGIN) {
			inside = true;
			continue;
		}
		if (inside) {
			if (line.trim() === CRON_END) inside = false;
			continue;
		}
		out.push(line);
	}
	return out.join('\n').replace(/\n+$/, '\n');
}

export function hasCronBlock(crontab: string): boolean {
	return crontab.includes(CRON_BEGIN) && crontab.includes(CRON_END);
}

/**
 * 标记块不成对（BEGIN 缺 END、或多个 BEGIN）或次序颠倒（END 出现在 BEGIN 之前）：
 * 此时裁剪会把 BEGIN 之后**他人的**条目一并丢掉，必须拒绝改动并报错，而不是猜着裁剪。
 */
export function hasMalformedCronBlock(crontab: string): boolean {
	const lines = crontab.split('\n').map((line) => line.trim());
	const markers = lines.filter((line) => line === CRON_BEGIN || line === CRON_END);
	const begins = markers.filter((line) => line === CRON_BEGIN).length;
	const ends = markers.filter((line) => line === CRON_END).length;
	if (begins === 0 && ends === 0) return false;
	if (begins !== ends) return true;
	if (begins > 1) return true;
	// 孤立的 END 排在 BEGIN 之前时，stripCronBlock 会在遇到 BEGIN 后丢掉其后的用户条目。
	return markers[0] !== CRON_BEGIN;
}

function readCrontab(exec: ExecRunner): { ok: boolean; content: string } {
	const res = exec('crontab', ['-l']);
	// 没有 crontab 时 `crontab -l` 返回非零并报 "no crontab for <user>"：视为空表而不是失败。
	if (!res.ok) {
		if (/no crontab/i.test(res.stderr)) return { ok: true, content: '' };
		return { ok: false, content: '' };
	}
	return { ok: true, content: res.stdout };
}

function schedulePaths(deps: ScheduleDeps): { home: string; cliPath: string; nodePath: string } {
	return {
		home: deps.home ?? homedir(),
		cliPath: deps.cliPath ?? join(import.meta.dirname, '..', 'cli.ts'),
		nodePath: deps.nodePath ?? process.execPath,
	};
}

function rootForSchedule(home: string, env: NodeJS.ProcessEnv = process.env): string {
	const explicit = (env.PI_SLEEP_MEMORY_HOME || '').trim();
	if (explicit) return explicit;
	// config-exempt: 独立入口无法解析 @zenone 包
	return join(home, '.pi', 'agent', 'extensions-data', 'pi-sleep-memory'); // config-exempt
}

export function canManageSchedule(deps: ScheduleDeps = {}): { ok: boolean; reason: string } {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	if (platform !== 'darwin' && platform !== 'linux')
		return { ok: false, reason: 'unsupported-platform' };
	// WSL 的 process.platform 也是 linux，但平台边界文档（docs/platform-support.md）
	// 明确不纳入调度：按环境标记识别并拒绝，而不是落到 Linux crontab 分支。
	if (platform === 'linux' && (env.WSL_DISTRO_NAME || env.WSL_INTEROP))
		return { ok: false, reason: 'unsupported-platform' };
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT)
		return { ok: false, reason: 'remote-session' };
	return { ok: true, reason: 'ok' };
}

export function getScheduleStatus(config: SleepConfig, deps: ScheduleDeps = {}): ScheduleStatus {
	const label = config.schedule.label;
	const platform = deps.platform ?? process.platform;
	const home = deps.home ?? homedir();
	const can = canManageSchedule(deps);
	const exec = deps.exec ?? defaultExec;
	if (!can.ok) {
		return {
			label,
			path: platform === 'linux' ? 'crontab' : launchAgentPath(label, home),
			plistExists: false,
			platformSupported: can.reason !== 'unsupported-platform',
			localOnly: can.reason !== 'remote-session',
			loaded: false,
			state: can.reason === 'unsupported-platform' ? 'unsupported' : 'remote',
			detail: can.reason,
		};
	}
	if (platform === 'linux') {
		const tab = readCrontab(exec);
		const malformed = tab.ok && hasMalformedCronBlock(tab.content);
		const present = tab.ok && hasCronBlock(tab.content) && !malformed;
		if (!tab.ok || malformed) {
			return {
				label,
				path: 'crontab',
				plistExists: false,
				platformSupported: true,
				localOnly: true,
				loaded: false,
				state: 'unknown',
				detail: malformed ? 'cron-block-malformed' : 'crontab-unreadable',
			};
		}
		return {
			label,
			path: 'crontab',
			plistExists: present,
			platformSupported: true,
			localOnly: true,
			loaded: present,
			state: !present
				? 'unregistered'
				: config.schedule.enabled
					? 'registered-enabled'
					: 'registered-paused',
			detail: present ? 'cron-block-present' : 'not-registered',
		};
	}
	const path = launchAgentPath(label, home);
	const plistExists = existsSync(path);
	const base = { label, path, plistExists };
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	const loaded = exec('launchctl', ['print', `gui/${uid}/${label}`]).ok;
	if (!plistExists) {
		// 状态以系统回读为准：plist 不在但任务仍在加载态（例如上次注销中途失败）不能报「未注册」。
		if (loaded)
			return {
				...base,
				platformSupported: true,
				localOnly: true,
				loaded: true,
				state: 'unknown',
				detail: 'loaded-without-plist',
			};
		return {
			...base,
			platformSupported: true,
			localOnly: true,
			loaded: false,
			state: 'unregistered',
			detail: 'not-registered',
		};
	}
	if (loaded) {
		return {
			...base,
			platformSupported: true,
			localOnly: true,
			loaded: true,
			state: config.schedule.enabled ? 'registered-enabled' : 'registered-paused',
			detail: 'loaded',
		};
	}
	return {
		...base,
		platformSupported: true,
		localOnly: true,
		loaded: false,
		state: 'unknown',
		detail: 'plist-present-not-loaded',
	};
}

export function registerSchedule(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): { ok: boolean; reason: string; path: string } {
	const can = canManageSchedule(deps);
	if (!can.ok) return { ok: false, reason: can.reason, path: '' };
	const label = config.schedule.label;
	const platform = deps.platform ?? process.platform;
	const paths = schedulePaths(deps);
	const root = rootForSchedule(paths.home, deps.env ?? process.env);
	const cliPath = paths.cliPath;
	const nodePath = paths.nodePath;
	const exec = deps.exec ?? defaultExec;
	// 起止相同的窗口永远不会开（inScheduleWindow = false）：拒绝注册，而不是注册一个必定空转的任务。
	if (!windowTriggers(config).length)
		return {
			ok: false,
			reason: 'invalid-window',
			path: platform === 'linux' ? 'crontab' : launchAgentPath(label, paths.home),
		};
	if (platform === 'linux') {
		ensurePrivateDir(join(root, 'logs'));
		const tab = readCrontab(exec);
		if (!tab.ok) return { ok: false, reason: 'crontab-unreadable', path: 'crontab' };
		if (hasMalformedCronBlock(tab.content))
			return { ok: false, reason: 'cron-block-malformed', path: 'crontab' };
		const block = buildCronBlock({ nodePath, cliPath, root, home: paths.home, config });
		const existing = stripCronBlock(tab.content);
		const next = existing.trim() ? `${existing.replace(/\n+$/, '')}\n${block}` : block;
		const res = exec('crontab', ['-'], next);
		if (!res.ok) return { ok: false, reason: 'crontab-write-failed', path: 'crontab' };
		const readBack = readCrontab(exec);
		// 状态以系统回读为准：写回后必须真的能读回自己的标记块。
		if (!readBack.ok || !hasCronBlock(readBack.content))
			return { ok: false, reason: 'crontab-verify-failed', path: 'crontab' };
		return { ok: true, reason: 'registered', path: 'crontab' };
	}
	const path = launchAgentPath(label, paths.home);
	ensurePrivateDir(join(paths.home, 'Library', 'LaunchAgents'));
	ensurePrivateDir(join(root, 'logs'));
	const plist = buildLaunchAgentPlist({
		label,
		nodePath,
		cliPath,
		root,
		home: paths.home,
		config,
	});
	writePrivateFile(path, plist);
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
	const res = exec('launchctl', ['bootstrap', `gui/${uid}`, path]);
	if (!res.ok) return { ok: false, reason: 'bootstrap-failed', path };
	return { ok: true, reason: 'registered', path };
}

export function unregisterSchedule(
	config: SleepConfig,
	deps: ScheduleDeps = {},
): { ok: boolean; reason: string } {
	const can = canManageSchedule(deps);
	if (!can.ok) return { ok: false, reason: can.reason };
	const label = config.schedule.label;
	const platform = deps.platform ?? process.platform;
	const exec = deps.exec ?? defaultExec;
	if (platform === 'linux') {
		const tab = readCrontab(exec);
		if (!tab.ok) return { ok: false, reason: 'crontab-unreadable' };
		if (hasMalformedCronBlock(tab.content))
			return { ok: false, reason: 'cron-block-malformed' };
		if (!hasCronBlock(tab.content)) return { ok: true, reason: 'removed' };
		const next = stripCronBlock(tab.content);
		const res = exec('crontab', ['-'], next);
		if (!res.ok) return { ok: false, reason: 'crontab-write-failed' };
		const readBack = readCrontab(exec);
		if (!readBack.ok) return { ok: false, reason: 'crontab-unreadable' };
		if (hasCronBlock(readBack.content))
			return { ok: false, reason: 'crontab-block-still-present' };
		return { ok: true, reason: 'removed' };
	}
	const paths = schedulePaths(deps);
	const path = launchAgentPath(label, paths.home);
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	const res = exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
	// 先回读确认已卸载再删 plist：bootout 失败时任务仍处于加载态，删了 plist 会让后续状态回读
	// 报「未注册」而任务仍在跑（ADR-0185 D7「状态以系统回读为准」）。
	if (!res.ok && exec('launchctl', ['print', `gui/${uid}/${label}`]).ok)
		return { ok: false, reason: 'bootout-failed' };
	try {
		if (existsSync(path)) unlinkSync(path);
	} catch {
		return { ok: false, reason: 'remove-failed' };
	}
	return { ok: true, reason: 'removed' };
}
