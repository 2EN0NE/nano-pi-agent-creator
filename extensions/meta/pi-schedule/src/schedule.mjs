import { execFileSync } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	ENV_NAME,
	appendEvent,
	assertTaskId,
	defaultRoot,
	ensurePrivateDir,
	paths,
	writePrivateFile,
} from './util.mjs';
import { setOsRegistered, upsertTask } from './registry.mjs';

export const CRON_PREFIX = 'pi-schedule:';
/** window 触发点上限：超过则视为非法规格（fail-closed，不静默截断）。 */
export const MAX_WINDOW_TRIGGERS = 96;
/** OS 标签仅允许安全字符，防止 launchAgentPath / plist 路径越界（ADR-0187 D5）。 */
export const SAFE_OS_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function isValidOsLabel(label) {
	return typeof label === 'string' && SAFE_OS_LABEL.test(label) && !label.includes('..');
}

export function assertOsLabel(label) {
	if (!isValidOsLabel(label)) throw new Error(`unsafe os label: ${String(label)}`);
	return label;
}

export function defaultOsLabel(taskId) {
	return `com.zenone.pi-schedule.${assertTaskId(taskId)}`;
}

export function cronBeginMark(taskId) {
	return `# BEGIN ${CRON_PREFIX}${taskId}`;
}

export function cronEndMark(taskId) {
	return `# END ${CRON_PREFIX}${taskId}`;
}

function clockMinutes(clock) {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(clock ?? '').trim());
	if (!match) return null;
	return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 触发规格 → 触发时刻（ADR-0187 D5）。
 * 只支持 window（窗口内按间隔尝试，默认 60 分钟）与 calendar（每日/每周固定点）。
 */
export function triggers(spec) {
	if (!spec || typeof spec !== 'object') return [];
	if (spec.kind === 'window') {
		const start = clockMinutes(spec.start);
		const end = clockMinutes(spec.end);
		if (start === null || end === null || start === end) return [];
		const interval =
			spec.intervalMinutes === undefined
				? 60
				: Number.isInteger(spec.intervalMinutes) && spec.intervalMinutes > 0
					? spec.intervalMinutes
					: null;
		// 显式提供但非法的间隔按非法规格 fail-closed（不静默回退成 60 分钟）。
		if (interval === null) return [];
		const length = end > start ? end - start : 1440 - start + end;
		if (Math.ceil(length / interval) > MAX_WINDOW_TRIGGERS) return [];
		const out = [];
		for (let offset = 0; offset < length; offset += interval) {
			const total = (start + offset) % 1440;
			out.push({ hour: Math.floor(total / 60), minute: total % 60 });
		}
		return out;
	}
	if (spec.kind === 'calendar') {
		const hour = Number(spec.hour);
		const minute = Number(spec.minute);
		if (!Number.isInteger(hour) || hour < 0 || hour > 23) return [];
		if (!Number.isInteger(minute) || minute < 0 || minute > 59) return [];
		const trigger = { hour, minute };
		if (spec.weekday !== undefined) {
			const weekday = Number(spec.weekday);
			if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return [];
			trigger.weekday = weekday;
		}
		return [trigger];
	}
	return [];
}

export function validateSpec(spec) {
	return triggers(spec).length > 0;
}

export function defaultExec(command, args, stdin) {
	try {
		const stdout = execFileSync(command, args, {
			encoding: 'utf8',
			timeout: 8000,
			stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			...(stdin !== undefined ? { input: stdin } : {}),
		});
		return { ok: true, status: 0, stdout: String(stdout), stderr: '' };
	} catch (error) {
		return {
			ok: false,
			status: typeof error?.status === 'number' ? error.status : undefined,
			stdout: String(error?.stdout ?? ''),
			stderr: String(error?.stderr ?? error?.message ?? 'exec-failed'),
		};
	}
}

export function launchAgentPath(label, home = homedir()) {
	return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

export function canManageSchedule(deps = {}) {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	if (platform !== 'darwin' && platform !== 'linux')
		return { ok: false, reason: 'unsupported-platform' };
	if (platform === 'linux' && (env.WSL_DISTRO_NAME || env.WSL_INTEROP))
		return { ok: false, reason: 'unsupported-platform' };
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT)
		return { ok: false, reason: 'remote-session' };
	return { ok: true, reason: 'ok' };
}

function escapeXml(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** crontab 会把命令里的裸 `%` 解释成换行，必须转义。 */
function cronQuote(value) {
	return shellQuote(value).replace(/%/g, '\\%');
}

function taskLabel(task) {
	return assertOsLabel(task.osLabel || defaultOsLabel(task.taskId));
}

function labelProblem(task) {
	return isValidOsLabel(task.osLabel || defaultOsLabel(task.taskId)) ? null : 'invalid-os-label';
}

export function buildLaunchAgentPlist(task, options = {}) {
	const triggersList = triggers(task.spec);
	const calendar = triggersList
		.map(({ hour, minute, weekday }) => {
			const weekdayXml =
				weekday !== undefined ? `<key>Weekday</key><integer>${weekday}</integer>` : '';
			return `    <dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer>${weekdayXml}</dict>`;
		})
		.join('\n');
	const home = options.home ?? homedir();
	const logsDir = options.logsDir ?? paths(defaultRoot()).logsDir;
	const outLog = join(logsDir, `${task.taskId}.launchd.out.log`);
	const errLog = join(logsDir, `${task.taskId}.launchd.err.log`);
	const command = task.entry?.command ?? [];
	const staticEnv = task.staticEnv ?? {};
	const envLines = [`    <key>HOME</key><string>${escapeXml(home)}</string>`];
	for (const [key, value] of Object.entries(staticEnv)) {
		envLines.push(`    <key>${escapeXml(key)}</key><string>${escapeXml(value)}</string>`);
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(taskLabel(task))}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((part) => `    <string>${escapeXml(part)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envLines.join('\n')}
  </dict>
  <key>StartCalendarInterval</key>
  <array>
${calendar}
  </array>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${escapeXml(outLog)}</string>
  <key>StandardErrorPath</key><string>${escapeXml(errLog)}</string>
</dict>
</plist>
`;
}

export function buildCronBlock(task, options = {}) {
	const home = options.home ?? homedir();
	const logsDir = options.logsDir ?? paths(defaultRoot()).logsDir;
	const logFile = join(logsDir, `${task.taskId}.cron.log`);
	const command = task.entry?.command ?? [];
	const staticEnv = task.staticEnv ?? {};
	const envAssignments = [`HOME=${cronQuote(home)}`];
	for (const [key, value] of Object.entries(staticEnv)) {
		envAssignments.push(`${key}=${cronQuote(value)}`);
	}
	const lines = [cronBeginMark(task.taskId)];
	for (const { hour, minute, weekday } of triggers(task.spec)) {
		const dow = weekday === undefined ? '*' : String(weekday);
		lines.push(
			`${minute} ${hour} * * ${dow} ${envAssignments.join(' ')} ${command.map(cronQuote).join(' ')} >> ${cronQuote(logFile)} 2>&1`,
		);
	}
	lines.push(cronEndMark(task.taskId));
	return `${lines.join('\n')}\n`;
}

function stripCronBlock(crontab, taskId) {
	return stripMarkedBlock(crontab, cronBeginMark(taskId), cronEndMark(taskId));
}

export function hasCronBlock(crontab, taskId) {
	return hasMarkedBlock(crontab, cronBeginMark(taskId), cronEndMark(taskId));
}

export function hasMalformedMarkedBlock(crontab, begin, end) {
	const marks = crontab
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line === begin || line === end);
	const begins = marks.filter((line) => line === begin).length;
	const ends = marks.filter((line) => line === end).length;
	if (begins === 0 && ends === 0) return false;
	if (begins !== ends) return true;
	if (begins > 1) return true;
	return marks[0] !== begin;
}

export function hasMalformedCronBlock(crontab, taskId) {
	return hasMalformedMarkedBlock(crontab, cronBeginMark(taskId), cronEndMark(taskId));
}

/** 通用标记块检查/裁剪：供旧版本迁移清理使用（按整行精确匹配）。 */
export function hasMarkedBlock(crontab, begin, end) {
	const lines = crontab.split('\n').map((line) => line.trim());
	return lines.includes(begin) && lines.includes(end);
}

export function stripMarkedBlock(crontab, begin, end) {
	const out = [];
	let inside = false;
	for (const line of crontab.split('\n')) {
		const trimmed = line.trim();
		if (trimmed === begin) {
			inside = true;
			continue;
		}
		if (inside) {
			if (trimmed === end) inside = false;
			continue;
		}
		out.push(line);
	}
	return out.join('\n').replace(/\n+$/, '\n');
}

export function readCrontab(exec) {
	const res = exec('crontab', ['-l']);
	if (res.ok) return { ok: true, content: res.stdout };
	// 仅当 stderr 明确是「该用户无 crontab」时才判为空表；其余退出码 1（权限/spool 异常等）
	// 必须 fail-closed，否则注册会以空表为基线回写，静默清掉用户其它 crontab 条目。
	if (res.status === 1 && /no crontab/i.test(res.stderr ?? '')) return { ok: true, content: '' };
	return { ok: false, content: '' };
}

function logDirFor(root, task) {
	return task.logDir || paths(root).logsDir;
}

function guardStaticEnv(task) {
	const envNames = new Set(task.envNames ?? []);
	for (const [key, value] of Object.entries(task.staticEnv ?? {})) {
		// 键会原样拼进 crontab 行（plist 只做 XML 转义）：非法键名必须拒绝注册，
		// 否则产出损坏条目或额外注入一行。
		if (!ENV_NAME.test(key) || typeof value !== 'string') return 'invalid-static-env';
		if (envNames.has(key)) return 'secret-in-static-env';
	}
	return null;
}

function validateEntry(task) {
	if (!Array.isArray(task.entry?.command) || task.entry.command.length === 0)
		return 'invalid-entry';
	if (!task.entry.command.every((part) => typeof part === 'string' && part.length > 0))
		return 'invalid-entry';
	return null;
}

export function getScheduleStatus(task, deps = {}) {
	const problem = labelProblem(task);
	if (problem) {
		return {
			label: '',
			path: '',
			platformSupported: true,
			localOnly: true,
			registered: null,
			state: 'unknown',
			detail: problem,
		};
	}
	const label = taskLabel(task);
	const platform = deps.platform ?? process.platform;
	const home = deps.home ?? homedir();
	const can = canManageSchedule(deps);
	const exec = deps.exec ?? defaultExec;
	if (!can.ok) {
		return {
			label,
			path: platform === 'linux' ? 'crontab' : launchAgentPath(label, home),
			platformSupported: can.reason !== 'unsupported-platform',
			localOnly: can.reason !== 'remote-session',
			registered: null,
			state: can.reason === 'unsupported-platform' ? 'unsupported' : 'remote',
			detail: can.reason,
		};
	}
	if (platform === 'linux') {
		// `deps.crontab` 允许调用方一次回读后复用（批量查询 N 个任务不必 spawn N 次 crontab -l）。
		const tab = deps.crontab ?? readCrontab(exec);
		const malformed = tab.ok && hasMalformedCronBlock(tab.content, task.taskId);
		const present = tab.ok && hasCronBlock(tab.content, task.taskId) && !malformed;
		if (!tab.ok || malformed) {
			return {
				label,
				path: 'crontab',
				platformSupported: true,
				localOnly: true,
				registered: null,
				state: 'unknown',
				detail: malformed ? 'cron-block-malformed' : 'crontab-unreadable',
			};
		}
		return {
			label,
			path: 'crontab',
			platformSupported: true,
			localOnly: true,
			registered: present,
			state: present ? 'registered' : 'unregistered',
			detail: present ? 'cron-block-present' : 'not-registered',
		};
	}
	const path = launchAgentPath(label, home);
	const plistExists = existsSync(path);
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	const loaded = exec('launchctl', ['print', `gui/${uid}/${label}`]).ok;
	if (!plistExists) {
		if (loaded) {
			return {
				label,
				path,
				platformSupported: true,
				localOnly: true,
				registered: null,
				state: 'unknown',
				detail: 'loaded-without-plist',
			};
		}
		return {
			label,
			path,
			platformSupported: true,
			localOnly: true,
			registered: false,
			state: 'unregistered',
			detail: 'not-registered',
		};
	}
	if (loaded)
		return {
			label,
			path,
			platformSupported: true,
			localOnly: true,
			registered: true,
			state: 'registered',
			detail: 'loaded',
		};
	return {
		label,
		path,
		platformSupported: true,
		localOnly: true,
		registered: null,
		state: 'unknown',
		detail: 'plist-present-not-loaded',
	};
}

export function registerTask(task, root = defaultRoot(), deps = {}) {
	const can = canManageSchedule(deps);
	if (!can.ok) return { ok: false, reason: can.reason, path: '' };
	assertTaskId(task.taskId);
	const problem = labelProblem(task);
	if (problem) return { ok: false, reason: problem, path: '' };
	const label = taskLabel(task);
	const platform = deps.platform ?? process.platform;
	const home = deps.home ?? homedir();
	const exec = deps.exec ?? defaultExec;
	const path = platform === 'linux' ? 'crontab' : launchAgentPath(label, home);
	if (!validateSpec(task.spec)) return { ok: false, reason: 'invalid-spec', path };
	const entryProblem = validateEntry(task);
	if (entryProblem) return { ok: false, reason: entryProblem, path };
	const secretProblem = guardStaticEnv(task);
	if (secretProblem) return { ok: false, reason: secretProblem, path };

	const normalized = { ...task, osLabel: label, plugin: task.plugin ?? '' };
	const logsDir = logDirFor(root, normalized);
	ensurePrivateDir(logsDir);

	if (platform === 'linux') {
		const tab = readCrontab(exec);
		if (!tab.ok) return { ok: false, reason: 'crontab-unreadable', path };
		if (hasMalformedCronBlock(tab.content, task.taskId))
			return { ok: false, reason: 'cron-block-malformed', path };
		const block = buildCronBlock(normalized, { home, logsDir });
		const existing = stripCronBlock(tab.content, task.taskId);
		const next = existing.trim() ? `${existing.replace(/\n+$/, '')}\n${block}` : block;
		const res = exec('crontab', ['-'], next);
		if (!res.ok) return { ok: false, reason: 'crontab-write-failed', path };
		const readBack = readCrontab(exec);
		if (!readBack.ok || !hasCronBlock(readBack.content, task.taskId))
			return { ok: false, reason: 'crontab-verify-failed', path };
		const recorded = upsertTask({ ...normalized, osRegistered: true }, root);
		if (!recorded.ok) {
			appendEvent(root, {
				event: 'schedule-registry-save-failed',
				taskId: task.taskId,
				platform,
				reason: recorded.reason,
			});
			return { ok: false, reason: recorded.reason || 'registry-unreadable', path };
		}
		appendEvent(root, { event: 'schedule-registered', taskId: task.taskId, platform });
		return { ok: true, reason: 'registered', path };
	}

	const plistPath = launchAgentPath(label, home);
	ensurePrivateDir(join(home, 'Library', 'LaunchAgents'));
	const plist = buildLaunchAgentPlist(normalized, { home, logsDir });
	writePrivateFile(plistPath, plist);
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
	const res = exec('launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
	if (!res.ok) return { ok: false, reason: 'bootstrap-failed', path: plistPath };
	const recorded = upsertTask({ ...normalized, osRegistered: true }, root);
	if (!recorded.ok) {
		appendEvent(root, {
			event: 'schedule-registry-save-failed',
			taskId: task.taskId,
			platform,
			reason: recorded.reason,
		});
		return { ok: false, reason: recorded.reason || 'registry-unreadable', path: plistPath };
	}
	appendEvent(root, { event: 'schedule-registered', taskId: task.taskId, platform });
	return { ok: true, reason: 'registered', path: plistPath };
}

export function unregisterTask(task, root = defaultRoot(), deps = {}) {
	const can = canManageSchedule(deps);
	if (!can.ok) return { ok: false, reason: can.reason };
	const descriptor = typeof task === 'string' ? { taskId: task } : task;
	assertTaskId(descriptor.taskId);
	const problem = labelProblem(descriptor);
	if (problem) return { ok: false, reason: problem };
	const label = taskLabel(descriptor);
	const platform = deps.platform ?? process.platform;
	const exec = deps.exec ?? defaultExec;

	if (platform === 'linux') {
		const tab = readCrontab(exec);
		if (!tab.ok) return { ok: false, reason: 'crontab-unreadable' };
		if (hasMalformedCronBlock(tab.content, descriptor.taskId))
			return { ok: false, reason: 'cron-block-malformed' };
		if (!hasCronBlock(tab.content, descriptor.taskId)) {
			const marked = setOsRegistered(descriptor.taskId, false, root);
			if (!marked.ok)
				appendEvent(root, {
					event: 'schedule-registry-save-failed',
					taskId: descriptor.taskId,
					platform,
					reason: marked.reason,
				});
			return { ok: true, reason: 'removed' };
		}
		const next = stripCronBlock(tab.content, descriptor.taskId);
		const res = exec('crontab', ['-'], next);
		if (!res.ok) return { ok: false, reason: 'crontab-write-failed' };
		const readBack = readCrontab(exec);
		if (!readBack.ok) return { ok: false, reason: 'crontab-unreadable' };
		if (hasCronBlock(readBack.content, descriptor.taskId))
			return { ok: false, reason: 'cron-block-still-present' };
		const marked = setOsRegistered(descriptor.taskId, false, root);
		if (!marked.ok)
			appendEvent(root, {
				event: 'schedule-registry-save-failed',
				taskId: descriptor.taskId,
				platform,
				reason: marked.reason,
			});
		appendEvent(root, { event: 'schedule-unregistered', taskId: descriptor.taskId, platform });
		return { ok: true, reason: 'removed' };
	}

	const home = deps.home ?? homedir();
	const path = launchAgentPath(label, home);
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	const res = exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
	if (!res.ok && exec('launchctl', ['print', `gui/${uid}/${label}`]).ok)
		return { ok: false, reason: 'bootout-failed' };
	try {
		if (existsSync(path)) unlinkSync(path);
	} catch {
		return { ok: false, reason: 'remove-failed' };
	}
	const marked = setOsRegistered(descriptor.taskId, false, root);
	if (!marked.ok)
		appendEvent(root, {
			event: 'schedule-registry-save-failed',
			taskId: descriptor.taskId,
			platform,
			reason: marked.reason,
		});
	appendEvent(root, { event: 'schedule-unregistered', taskId: descriptor.taskId, platform });
	return { ok: true, reason: 'removed' };
}

/**
 * 旧版 OS 调度项清理原语（ADR-0187 D5）：登录项旧 label 的 plist 与旧 cron 标记块。
 * 消费方不再自行调用 launchctl/crontab，统一走本函数。
 * `legacy` 形如 `{ labels?: string[], cronBlocks?: Array<{ begin: string, end: string }> }`。
 */
export function cleanupLegacyOsSchedule(legacy, deps = {}) {
	const can = canManageSchedule(deps);
	if (!can.ok) return { ok: true, reason: can.reason, removed: [] };
	const platform = deps.platform ?? process.platform;
	const exec = deps.exec ?? defaultExec;
	const labels = (legacy?.labels ?? []).filter(
		(label) => typeof label === 'string' && isValidOsLabel(label),
	);
	const blocks = Array.isArray(legacy?.cronBlocks) ? legacy.cronBlocks : [];
	const removed = [];
	if (platform === 'linux') {
		const tab = readCrontab(exec);
		if (!tab.ok) return { ok: false, reason: 'crontab-unreadable', removed: [] };
		let content = tab.content;
		let changed = false;
		for (const block of blocks) {
			if (!block?.begin || !block?.end) continue;
			if (hasMalformedMarkedBlock(content, block.begin, block.end))
				return { ok: false, reason: 'legacy-cron-block-malformed', removed: [] };
			if (!hasMarkedBlock(content, block.begin, block.end)) continue;
			content = stripMarkedBlock(content, block.begin, block.end);
			removed.push(`legacy-cron-block:${block.begin}`);
			changed = true;
		}
		if (changed) {
			const res = exec('crontab', ['-'], content);
			if (!res.ok) return { ok: false, reason: 'crontab-write-failed', removed: [] };
			const readBack = readCrontab(exec);
			if (!readBack.ok) return { ok: false, reason: 'crontab-unreadable', removed: [] };
			for (const block of blocks) {
				if (!block?.begin || !block?.end) continue;
				if (hasMarkedBlock(readBack.content, block.begin, block.end))
					return { ok: false, reason: 'crontab-verify-failed', removed: [] };
			}
		}
		return { ok: true, reason: removed.length ? 'removed' : 'absent', removed };
	}
	const home = deps.home ?? homedir();
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	for (const label of labels) {
		const plistPath = launchAgentPath(label, home);
		if (!existsSync(plistPath)) continue;
		// 旧任务可能仍在 launchd 加载：先 bootout，确认卸载后再删 plist
		exec('launchctl', ['bootout', `gui/${uid}/${label}`]);
		if (exec('launchctl', ['print', `gui/${uid}/${label}`]).ok)
			return { ok: false, reason: 'legacy-bootout-failed', removed: [] };
		try {
			unlinkSync(plistPath);
		} catch {
			return { ok: false, reason: 'legacy-remove-failed', removed: [] };
		}
		removed.push(`legacy-label:${label}`);
	}
	return { ok: true, reason: removed.length ? 'removed' : 'absent', removed };
}

/**
 * 只读探测旧版 OS 调度项是否存在（不修改任何系统状态）。
 * 与 cleanupLegacyOsSchedule 共用同一 legacy 描述，供消费方状态展示使用。
 */
export function detectLegacyOsSchedule(legacy, deps = {}) {
	const can = canManageSchedule(deps);
	if (!can.ok) return { present: false, reason: can.reason, found: [] };
	const platform = deps.platform ?? process.platform;
	const exec = deps.exec ?? defaultExec;
	const labels = (legacy?.labels ?? []).filter(
		(label) => typeof label === 'string' && isValidOsLabel(label),
	);
	const blocks = Array.isArray(legacy?.cronBlocks) ? legacy.cronBlocks : [];
	const found = [];
	if (platform === 'linux') {
		const tab = readCrontab(exec);
		if (!tab.ok) return { present: false, reason: 'crontab-unreadable', found: [] };
		for (const block of blocks) {
			if (!block?.begin || !block?.end) continue;
			if (hasMalformedMarkedBlock(tab.content, block.begin, block.end))
				return {
					present: true,
					reason: 'legacy-cron-block-malformed',
					found: [block.begin],
				};
			if (hasMarkedBlock(tab.content, block.begin, block.end)) found.push(block.begin);
		}
		return { present: found.length > 0, reason: found.length ? 'present' : 'absent', found };
	}
	const home = deps.home ?? homedir();
	for (const label of labels) {
		if (existsSync(launchAgentPath(label, home))) found.push(`legacy-label:${label}`);
	}
	return { present: found.length > 0, reason: found.length ? 'present' : 'absent', found };
}
