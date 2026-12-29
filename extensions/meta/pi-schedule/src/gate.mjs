import { existsSync } from 'node:fs';
import {
	paths,
	defaultRoot,
	fileMode,
	readPrivateText,
	withFileLock,
	writePrivateFile,
	appendEvent,
} from './util.mjs';
import { validateSpec } from './schedule.mjs';

/**
 * 控制态（ADR-0187 D3）：用户级唯一来源，全局总闸 + 单任务三态（已启用/单次跳过/持续停用）
 * + 每任务持久化执行规则。文件缺失 = 未设限制（允许）；损坏/权限异常/不可读 = fail-closed（禁止）。
 *
 * 结构版本：
 * - v1：{ version: 1, global, tasks: { id: boolean } }（旧版，读取兼容）
 * - v2：在 v1 基础上追加 skipUntil: { id: ISO } 与 rules: { id: TriggerSpec }
 */

function validIso(value) {
	if (typeof value !== 'string') return false;
	return Number.isFinite(Date.parse(value));
}

function validate(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	if (raw.version !== undefined && raw.version !== 1 && raw.version !== 2) return null;
	const globalValue = raw.global;
	if (globalValue !== undefined && typeof globalValue !== 'boolean') return null;
	const tasksRaw = raw.tasks;
	if (
		tasksRaw !== undefined &&
		(typeof tasksRaw !== 'object' || tasksRaw === null || Array.isArray(tasksRaw))
	)
		return null;
	const tasks = {};
	if (tasksRaw) {
		for (const [key, value] of Object.entries(tasksRaw)) {
			if (typeof key !== 'string' || !key) return null;
			if (typeof value !== 'boolean') return null;
			tasks[key] = value;
		}
	}
	const skipRaw = raw.skipUntil;
	if (
		skipRaw !== undefined &&
		(typeof skipRaw !== 'object' || skipRaw === null || Array.isArray(skipRaw))
	)
		return null;
	const skipUntil = {};
	if (skipRaw) {
		for (const [key, value] of Object.entries(skipRaw)) {
			if (typeof key !== 'string' || !key) return null;
			if (!validIso(value)) return null;
			skipUntil[key] = value;
		}
	}
	const rulesRaw = raw.rules;
	if (
		rulesRaw !== undefined &&
		(typeof rulesRaw !== 'object' || rulesRaw === null || Array.isArray(rulesRaw))
	)
		return null;
	const rules = {};
	if (rulesRaw) {
		for (const [key, value] of Object.entries(rulesRaw)) {
			if (typeof key !== 'string' || !key) return null;
			if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
			if (typeof value.kind !== 'string') return null;
			rules[key] = value;
		}
	}
	return { global: globalValue ?? true, tasks, skipUntil, rules };
}

export function readGate(root = defaultRoot()) {
	const file = paths(root).config;
	// 权限异常（放宽或读不到权限）按禁止处理，不信任其中的值（ADR-0187 D3）。
	if (existsSync(file)) {
		const mode = fileMode(file);
		if (mode === null || (mode & 0o077) !== 0)
			return { readable: false, global: false, tasks: {}, skipUntil: {}, rules: {} };
	}
	let text;
	try {
		text = readPrivateText(file);
	} catch {
		return { readable: false, global: false, tasks: {}, skipUntil: {}, rules: {} };
	}
	if (text === undefined)
		return { readable: true, global: true, tasks: {}, skipUntil: {}, rules: {} };
	try {
		const parsed = validate(JSON.parse(text));
		if (!parsed) return { readable: false, global: false, tasks: {}, skipUntil: {}, rules: {} };
		return { readable: true, ...parsed };
	} catch {
		return { readable: false, global: false, tasks: {}, skipUntil: {}, rules: {} };
	}
}

function resolveNow(now) {
	if (now === undefined) return new Date();
	if (now instanceof Date) return now;
	const parsed = new Date(now);
	return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export function checkScheduleGate(taskId, root = defaultRoot(), options = {}) {
	const gate = readGate(root);
	if (!gate.readable) return { allowed: false, reason: 'schedule-gate-unreadable' };
	if (!gate.global) return { allowed: false, reason: 'schedule-gate-disabled' };
	if (Object.hasOwn(gate.tasks, taskId) && gate.tasks[taskId] === false)
		return { allowed: false, reason: 'schedule-gate-disabled' };
	const until = gate.skipUntil[taskId];
	if (until) {
		// 闹钟式单次跳过：只读比对，不修改控制态文件；到期后自动恢复为允许。
		if (resolveNow(options.now).getTime() < Date.parse(until))
			return { allowed: false, reason: 'schedule-skipped-once', until };
	}
	return { allowed: true, reason: 'ok' };
}

function updateConfig(root, mutate) {
	const file = paths(root).config;
	try {
		return withFileLock(file, () => {
			const current = readGate(root);
			if (!current.readable) return { ok: false, reason: 'unreadable' };
			const next = mutate({
				global: current.global,
				tasks: { ...current.tasks },
				skipUntil: { ...current.skipUntil },
				rules: { ...current.rules },
			});
			writePrivateFile(
				file,
				`${JSON.stringify(
					{
						version: 2,
						global: next.global,
						tasks: next.tasks,
						skipUntil: next.skipUntil,
						rules: next.rules,
					},
					null,
					2,
				)}\n`,
			);
			appendEvent(root, {
				event: 'gate-saved',
				global: next.global,
				tasks: Object.keys(next.tasks).length,
			});
			return { ok: true, reason: 'saved', gate: next };
		});
	} catch (error) {
		const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
		const message = error instanceof Error ? error.message : String(error);
		try {
			appendEvent(root, {
				event: 'gate-save-failed',
				reason: code === 'ELOCKED' ? 'locked' : 'write-failed',
				message,
			});
		} catch {
			/* 记录失败不掩盖原始保存失败 */
		}
		if (code === 'ELOCKED') return { ok: false, reason: 'locked' };
		return { ok: false, reason: 'write-failed' };
	}
}

export function setGlobalGate(allowed, root = defaultRoot()) {
	if (typeof allowed !== 'boolean') throw new Error('allowed must be boolean');
	return updateConfig(root, (gate) => ({ ...gate, global: allowed }));
}

export function setTaskGate(taskId, allowed, root = defaultRoot()) {
	if (typeof taskId !== 'string' || !taskId) throw new Error('taskId required');
	if (typeof allowed !== 'boolean') throw new Error('allowed must be boolean');
	return updateConfig(root, (gate) => ({ ...gate, tasks: { ...gate.tasks, [taskId]: allowed } }));
}

/** 设置单次跳过截止时刻（UTC ISO）。传 null 等价于清除。 */
export function setTaskSkipUntil(taskId, until, root = defaultRoot()) {
	if (typeof taskId !== 'string' || !taskId) throw new Error('taskId required');
	if (until !== null && !validIso(until)) throw new Error('until must be ISO string or null');
	return updateConfig(root, (gate) => {
		const skipUntil = { ...gate.skipUntil };
		if (until === null) delete skipUntil[taskId];
		else skipUntil[taskId] = until;
		return { ...gate, skipUntil };
	});
}

/** 清除未到期的单次跳过。 */
export function clearTaskSkip(taskId, root = defaultRoot()) {
	if (typeof taskId !== 'string' || !taskId) throw new Error('taskId required');
	return updateConfig(root, (gate) => {
		if (!Object.hasOwn(gate.skipUntil, taskId)) return gate;
		const skipUntil = { ...gate.skipUntil };
		delete skipUntil[taskId];
		return { ...gate, skipUntil };
	});
}

/** 读取持久化执行规则（未设置时返回 undefined）。 */
export function readTaskRule(taskId, root = defaultRoot()) {
	const gate = readGate(root);
	if (!gate.readable) return undefined;
	return gate.rules[taskId];
}

/**
 * 生效规则：优先持久化规则（需通过合法性校验且属于该任务允许的形态），
 * 否则回退插件声明的默认规则。allowedSpecKinds 默认仅允许 defaultSpec.kind。
 */
export function effectiveTaskRule(taskId, registration, root = defaultRoot()) {
	const defaultSpec = registration?.defaultSpec;
	const hasAllowed =
		Array.isArray(registration?.allowedSpecKinds) && registration.allowedSpecKinds.length > 0;
	let allowedSpecKinds = [];
	if (hasAllowed) allowedSpecKinds = [...registration.allowedSpecKinds];
	else if (defaultSpec?.kind) allowedSpecKinds = [defaultSpec.kind];
	const persisted = readTaskRule(taskId, root);
	if (persisted) {
		const kindAllowed = allowedSpecKinds.includes(persisted.kind);
		if (kindAllowed && validateSpec(persisted))
			return { spec: persisted, source: 'persisted', allowedSpecKinds };
	}
	return { spec: defaultSpec, source: 'default', allowedSpecKinds };
}

/** 保存执行规则：校验非法直接拒绝；修改规则时自动清除未到期的单次跳过。 */
export function setTaskRule(taskId, spec, root = defaultRoot()) {
	if (typeof taskId !== 'string' || !taskId) throw new Error('taskId required');
	if (!validateSpec(spec)) return { ok: false, reason: 'invalid-spec' };
	let clearedSkip = false;
	const result = updateConfig(root, (gate) => {
		const skipUntil = { ...gate.skipUntil };
		if (Object.hasOwn(skipUntil, taskId)) {
			clearedSkip = true;
			delete skipUntil[taskId];
		}
		return { ...gate, skipUntil, rules: { ...gate.rules, [taskId]: spec } };
	});
	if (!result.ok) return result;
	appendEvent(root, { event: 'task-rule-saved', taskId, kind: spec.kind, clearedSkip });
	return { ...result, clearedSkip };
}

/** 恢复插件默认规则：删除持久化规则，并清除未到期的单次跳过。 */
export function clearTaskRule(taskId, root = defaultRoot()) {
	if (typeof taskId !== 'string' || !taskId) throw new Error('taskId required');
	let clearedSkip = false;
	const result = updateConfig(root, (gate) => {
		const rules = { ...gate.rules };
		delete rules[taskId];
		const skipUntil = { ...gate.skipUntil };
		if (Object.hasOwn(skipUntil, taskId)) {
			clearedSkip = true;
			delete skipUntil[taskId];
		}
		return { ...gate, rules, skipUntil };
	});
	if (!result.ok) return result;
	appendEvent(root, { event: 'task-rule-cleared', taskId, clearedSkip });
	return { ...result, clearedSkip };
}
