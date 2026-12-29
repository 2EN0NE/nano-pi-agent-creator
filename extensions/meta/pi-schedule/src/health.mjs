import { defaultRoot } from './util.mjs';
import { effectiveTaskRule, readGate } from './gate.mjs';
import { readRegistry } from './registry.mjs';
import { taskEnvReadiness } from './env.mjs';
import { readTaskHistory } from './history.mjs';
import { specEquals } from './period.mjs';

/** 失败状态判定（用于连续失败计数）。 */
export function isFailureStatus(status) {
	return status === 'failed' || status === 'error';
}

/** 倒序历史（最新在前）里从最新起的连续失败次数。 */
export function countConsecutiveFailures(entries = []) {
	let count = 0;
	for (const entry of entries) {
		if (isFailureStatus(entry?.status)) count += 1;
		else break;
	}
	return count;
}

/** 闹钟式三态 + 总闸 的门状态判定。 */
export function computeGateState(gate, taskId, now = new Date()) {
	if (!gate?.readable) return 'gate-unreadable';
	if (!gate.global) return 'gate-disabled';
	if (Object.hasOwn(gate.tasks ?? {}, taskId) && gate.tasks[taskId] === false)
		return 'task-disabled';
	const until = gate.skipUntil?.[taskId];
	if (until && now.getTime() < Date.parse(until)) return 'skipped-once';
	return 'enabled';
}

/**
 * 纯函数：由各探测结果计算任务级健康诊断与异常项。
 * 面板、消费方与测试共用同一份判据，避免两处同形分支漂移。
 */
export function evaluateTaskHealth(params) {
	const {
		taskId,
		effectiveSpec,
		registeredSpec,
		osRegistered = false,
		osState,
		gate,
		envReadiness,
		envNames = [],
		history = [],
		logDir,
		now = new Date(),
	} = params ?? {};
	const anomalies = [];
	const gateState = computeGateState(gate, taskId, now);
	const consecutiveFailures = countConsecutiveFailures(history);
	const ruleSynced = !osRegistered || specEquals(effectiveSpec, registeredSpec);
	if (osRegistered && !ruleSynced)
		anomalies.push({ code: 'rule-out-of-sync', label: '执行规则已修改但系统调度未同步' });
	if (osRegistered && osState === 'unknown')
		anomalies.push({ code: 'os-status-unknown', label: '系统任务状态未知' });
	if (osRegistered && osState && osState !== 'registered' && osState !== 'unknown')
		anomalies.push({ code: 'os-not-registered', label: `系统任务状态异常（${osState}）` });
	if (envReadiness?.problem)
		anomalies.push({
			code: envReadiness.problem,
			label: `私有凭证异常（${envReadiness.problem}）`,
		});
	else if (envNames.length && envReadiness && !envReadiness.ready)
		anomalies.push({ code: 'env-not-ready', label: '私有凭证未就绪' });
	if (consecutiveFailures > 0)
		anomalies.push({
			code: 'last-run-failed',
			label: `最近连续失败 ${consecutiveFailures} 次`,
		});
	return {
		anomalies,
		anomalyCount: anomalies.length,
		consecutiveFailures,
		ruleSynced,
		gateState,
		skipUntil: gateState === 'skipped-once' ? gate.skipUntil?.[taskId] : undefined,
		logDir,
	};
}

/** 采集一次任务级健康诊断（读取控制态/登记表/凭证/历史）。 */
export function collectTaskHealth(taskId, registration = {}, options = {}) {
	const root = options.root ?? defaultRoot();
	const gate = readGate(root);
	const registry = readRegistry(root);
	const record = registry.tasks?.[taskId];
	const effective = effectiveTaskRule(taskId, registration, root);
	const envNames = registration.envNames ?? record?.envNames ?? [];
	const readiness = taskEnvReadiness(taskId, envNames, {
		root,
		env: options.env ?? process.env,
	});
	const history = readTaskHistory(taskId, root).entries;
	return evaluateTaskHealth({
		taskId,
		effectiveSpec: effective.spec,
		registeredSpec: record?.spec,
		osRegistered: record?.osRegistered === true,
		osState: options.osState,
		gate,
		envReadiness: readiness,
		envNames,
		history,
		logDir: record?.logDir,
		now: options.now,
	});
}

/** 汇总一组任务健康诊断的异常项总数（用于面板顶栏「异常 N 项」）。 */
export function summarizeAnomalies(healths = []) {
	let total = 0;
	for (const health of healths) total += health?.anomalyCount ?? 0;
	return total;
}
