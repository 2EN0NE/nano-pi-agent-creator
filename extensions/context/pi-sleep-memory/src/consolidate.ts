import { resolve } from 'node:path';
import { runNightQualityCheck, type ClassifierCaller } from './classifier.ts';
import { captureDecision, loadUserConfig, normalizeConfig, readProjectPolicy } from './config.ts';
import { runDoctor } from './doctor.ts';
import { localDay } from './format.ts';
import {
	CONSOLIDATION_WINDOW,
	DEFAULT_MIN_URGENCY,
	effectiveCallsPerNight,
	effectiveMaxInputChars,
	MIN_INTERVAL_HOURS,
	MIN_RECORDS,
	SUMMARY_WINDOW,
} from './limits.ts';
import {
	callConsolidation,
	effectiveMaxTokens,
	parseCandidatesJson,
	validateEndpoint,
	type LlmCallResult,
} from './llm.ts';
import {
	acquireRunLock,
	addCandidates,
	appendRunEvent,
	ensureStore,
	listCandidates,
	newId,
	pendingCaptureFor,
	planPurge,
	purgeExpired,
	readState,
	recordRun,
	removeCaptured,
	setCandidateQuality,
	writeState,
} from './store.ts';
import { containsSensitive, sanitizeForModel } from './text.ts';
import type { CaptureRecord, DecisionGate, RunRecord, SleepConfig } from './types.ts';

export type RunMode = 'manual' | 'scheduled' | 'dry-run';

export interface RunProgress {
	phase: 'calling-model' | 'quality-check';
	projectIndex: number;
	totalProjects: number;
	records: number;
	/** phase=quality-check 时的第几条/总条数候选质检。 */
	checkIndex?: number;
	checkTotal?: number;
}

export interface RunOptions {
	root: string;
	mode: RunMode;
	cwd?: string;
	now?: Date;
	config?: SleepConfig;
	fetchImpl?: typeof fetch;
	classifierCall?: ClassifierCaller;
	/** 运行时进度回调（仅计数与阶段，不含材料正文）。 */
	onProgress?: (progress: RunProgress) => void;
	/** 进程内总控查询（来自 ui-decision 的 `ui-decision:query` 事件）；独立入口无此路径则暂停夜间质检。 */
	gateQuery?: (capabilityId: string) => DecisionGate;
	callModel?: (input: {
		config: SleepConfig['llm'];
		materials: string[];
		existingSummaries?: string[];
	}) => Promise<LlmCallResult>;
	/** 紧急度豁免阈值（ADR-0185 D8）；0 关闭豁免。 */
	minUrgency?: number;
	/** 关闭体检打分（= 平坦策略）。 */
	doctorGate?: boolean;
}

export interface RunPreview {
	mode: RunMode;
	inWindow: boolean;
	windowKey: string;
	projects: Array<{ project: string; records: number }>;
	records: number;
	/** 超出本轮合并窗口、本次不会被读到的材料条数（ADR-0185 D5）。 */
	recordsOutsideWindow: number;
	model: string;
	endpointKind: 'local' | 'remote' | 'unset';
	endpointReason: string;
	callsRemaining: number;
	candidatesToExpire: number;
	captureToExpire: number;
}

export interface RunOutcome {
	status: 'ok' | 'skipped' | 'failed';
	reason: string;
	batchId?: string;
	projects: number;
	records: number;
	candidates: number;
	tokens?: number;
	detail?: string;
	preview?: RunPreview;
	/** 选择性归档报告（ADR-0185 D5）。 */
	pruned?: { moved: number; archived_records: number; remaining: number };
	/** 间隔被紧急度豁免时的分数与阈值（ADR-0185 D8）。 */
	intervalWaived?: boolean;
	urgency?: number;
}

function minutes(clock: string): number {
	const [h, m] = clock.split(':').map((part) => Number(part));
	return (h ?? 0) * 60 + (m ?? 0);
}

export { localDay };

export function inScheduleWindow(
	now: Date,
	config: SleepConfig,
): { inWindow: boolean; windowKey: string } {
	const start = minutes(config.schedule.start);
	const end = minutes(config.schedule.end);
	const cur = now.getHours() * 60 + now.getMinutes();
	if (start === end)
		return {
			inWindow: false,
			windowKey: `${localDay(now)}:${config.schedule.start}-${config.schedule.end}`,
		};
	if (start < end) {
		return {
			inWindow: cur >= start && cur < end,
			windowKey: `${localDay(now)}:${config.schedule.start}-${config.schedule.end}`,
		};
	}
	const inWindow = cur >= start || cur < end;
	const anchor = cur >= start ? now : new Date(now.getTime() - 86400_000);
	return {
		inWindow,
		windowKey: `${localDay(anchor)}:${config.schedule.start}-${config.schedule.end}`,
	};
}

function authorizedProjects(root: string, config: SleepConfig): string[] {
	const out: string[] = [];
	for (const [project, grant] of Object.entries(config.projects)) {
		if (!grant.capture) continue;
		const policy = readProjectPolicy(project);
		if (policy.denyCapture) continue;
		if (pendingCaptureFor(root, project).length) out.push(resolve(project));
	}
	return out;
}

function nightCallsUsed(root: string, windowKey: string): number {
	const night = readState(root).night;
	if (!night || night.windowKey !== windowKey) return 0;
	return night.count || 0;
}

/**
 * 单独的保留期清理入口：拿不到运行锁说明已有进程在整理（它自己会清），跳过不报错；
 * 其他错误（权限、IO）照原样抛出。
 */
function purgeWithLock(root: string, config: SleepConfig, now: Date): void {
	let lock: ReturnType<typeof acquireRunLock>;
	try {
		lock = acquireRunLock(root);
	} catch (error) {
		if (error instanceof Error && error.message === 'run-locked') return;
		throw error;
	}
	try {
		purgeExpired(root, config, now);
	} finally {
		lock.release();
	}
}

interface SelectedMaterial {
	record: CaptureRecord;
	/** 已脱敏、可直接外发的正文（ADR-0183 D3）。 */
	text: string;
}

function buildSelection(records: CaptureRecord[], maxChars: number): SelectedMaterial[] {
	const selected: SelectedMaterial[] = [];
	let used = 0;
	for (const record of records) {
		// 外发前统一脱敏：抹掉密钥样式并遮住 URL/绝对路径，限额按脱敏后的长度计算。
		const text = sanitizeForModel(record.text);
		if (!selected.length && text.length > maxChars) {
			// A single oversized record is left for retention cleanup; never send a partial sentence.
			continue;
		}
		if (used + text.length > maxChars) continue;
		selected.push({ record, text });
		used += text.length;
	}
	return selected;
}

/** 合并窗口（ADR-0185 D5）：只给模型看最新的 CONSOLIDATION_WINDOW 条，窗口外留在缓冲里等下一轮。 */
function windowRecords(records: CaptureRecord[]): {
	windowed: CaptureRecord[];
	overflow: number;
} {
	const sorted = records.slice().sort((a, b) => a.at.localeCompare(b.at));
	const windowed = sorted.slice(-CONSOLIDATION_WINDOW);
	return { windowed, overflow: records.length - windowed.length };
}

interface SkipMeta {
	gate?: { records: number; minRecords: number; intervalHours: number };
	urgency?: number;
	intervalWaived?: boolean;
}

// 仅表示「本窗口的自动名额已用掉」的重触发，不是一次真正的跳过：不计入 skipCount，
// 也不覆盖 lastAttempt（否则每晚固定在窗口内的后续触发点都会把计数写成 2、把最后尝试写成它）。
const RE_TRIGGER_REASONS = new Set(['already-ran-window']);

function recordSkip(root: string, mode: RunMode, reason: string, meta: SkipMeta = {}): RunOutcome {
	const at = new Date().toISOString();
	const rec: RunRecord = {
		batchId: newId('b'),
		at,
		mode: mode === 'scheduled' ? 'scheduled' : 'manual',
		status: 'skipped',
		reason,
		projects: 0,
		records: 0,
		candidates: 0,
	};
	appendRunEvent(root, {
		event: 'run-skip',
		mode: rec.mode,
		reason,
		batchId: rec.batchId,
		...(meta.gate ? { gate: meta.gate } : {}),
		...(meta.urgency !== undefined ? { urgency: meta.urgency } : {}),
	});
	if (mode !== 'dry-run' && !RE_TRIGGER_REASONS.has(reason)) {
		// ADR-0185 D8：真实跳过才留痕（最后尝试 + 连续跳过数）；「上次整理」不因跳过改变。
		const state = readState(root);
		writeState(root, {
			lastAttempt: {
				at,
				mode: rec.mode,
				reason,
				...(meta.gate ? { gate: meta.gate } : {}),
				...(meta.urgency !== undefined ? { urgency: meta.urgency } : {}),
				...(meta.intervalWaived ? { intervalWaived: true } : {}),
			},
			skipCount: (state.skipCount ?? 0) + 1,
		});
	}
	return {
		status: 'skipped',
		reason,
		projects: 0,
		records: 0,
		candidates: 0,
		...(meta.intervalWaived ? { intervalWaived: true } : {}),
		...(meta.urgency !== undefined ? { urgency: meta.urgency } : {}),
	};
}

export async function previewRun(
	options: Omit<RunOptions, 'mode'> & { mode?: RunMode },
): Promise<RunPreview> {
	const now = options.now ?? new Date();
	const config = options.config ?? loadUserConfig(options.root);
	const win = inScheduleWindow(now, config);
	const endpoint = validateEndpoint(config.llm);
	const projects: Array<{ project: string; records: number }> = [];
	let recordsOutsideWindow = 0;
	const account = (project: string) => {
		const records = pendingCaptureFor(options.root, project);
		projects.push({ project, records: records.length });
		recordsOutsideWindow += windowRecords(records).overflow;
	};
	if (options.cwd) {
		const decision = captureDecision(config, options.cwd);
		if (decision.allowed) account(resolve(options.cwd));
	} else {
		for (const project of authorizedProjects(options.root, config)) account(project);
	}
	const used = nightCallsUsed(options.root, win.windowKey);
	const plan = planPurge(options.root, config, now);
	const pendingProjects = projects.filter((entry) => entry.records > 0).length;
	return {
		mode: options.mode ?? 'dry-run',
		inWindow: win.inWindow,
		windowKey: win.windowKey,
		projects,
		records: projects.reduce((sum, p) => sum + p.records, 0),
		recordsOutsideWindow,
		model: config.llm.model,
		endpointKind: endpoint.kind,
		endpointReason: endpoint.reason,
		callsRemaining: Math.max(0, effectiveCallsPerNight(config.llm, pendingProjects) - used),
		candidatesToExpire: plan.candidatesExpired,
		captureToExpire: plan.captureExpired,
	};
}

export async function runOnce(options: RunOptions): Promise<RunOutcome> {
	const root = options.root;
	ensureStore(root);
	const now = options.now ?? new Date();
	const mode = options.mode;
	const config = normalizeConfig(options.config ?? loadUserConfig(root));
	const win = inScheduleWindow(now, config);
	const endpoint = validateEndpoint(config.llm);

	// Dry-run never requests a model, consumes materials, or mutates state.
	if (mode === 'dry-run') {
		const preview = await previewRun({ ...options, mode, config });
		return {
			status: 'ok',
			reason: 'dry-run',
			projects: preview.projects.length,
			records: preview.records,
			candidates: 0,
			preview,
		};
	}

	// 保留期清理不依赖本批能不能跑成：未配置模型、窗口外、无授权项目时材料与候选
	// 也必须按保留期过期（ADR-0183 D4）。清理自己拿锁；另一个进程在跑时它自己会清。
	purgeWithLock(root, config, now);

	if (!endpoint.ok) return recordSkip(root, mode, endpoint.reason);

	// 体检只读打分（ADR-0185 D8）：只有可恶化的问题（积压、被服务无回应）分数够才豁免最小间隔。
	const doctorReport = options.doctorGate === false ? null : runDoctor(root, now);
	const minUrgency = options.minUrgency ?? DEFAULT_MIN_URGENCY;
	const urgency = doctorReport?.urgency ?? 0;
	let intervalWaived = false;

	if (mode === 'scheduled') {
		if (!config.schedule.enabled) return recordSkip(root, mode, 'schedule-paused');
		if (!win.inWindow) return recordSkip(root, mode, 'outside-window');
		const night = readState(root).night;
		// 只在「本窗口已由自动整理启动过」时跳过；手动整理只占共享限额，不占自动窗口名额。
		if (night?.windowKey === win.windowKey && night.autoStarted === true) {
			return recordSkip(root, mode, 'already-ran-window');
		}
		const pendingTargets = options.cwd
			? captureDecision(config, options.cwd).allowed
				? [resolve(options.cwd)]
				: []
			: authorizedProjects(root, config);
		const pendingTotal = pendingTargets.reduce(
			(sum, project) => sum + pendingCaptureFor(root, project).length,
			0,
		);
		const gate = {
			records: pendingTotal,
			minRecords: MIN_RECORDS,
			intervalHours: MIN_INTERVAL_HOURS,
		};
		// 记录下限永远不豁免；紧急度只豁免最小间隔。
		if (pendingTotal < MIN_RECORDS)
			return recordSkip(root, mode, 'below-record-floor', { gate, urgency });
		const lastAt = (() => {
			const at = readState(root).lastRun?.at;
			const parsed = at ? Date.parse(at) : NaN;
			return Number.isNaN(parsed) ? null : parsed;
		})();
		const sinceHours =
			lastAt === null ? Number.POSITIVE_INFINITY : (now.getTime() - lastAt) / 3600_000;
		if (sinceHours < MIN_INTERVAL_HOURS) {
			const waive = doctorReport !== null && minUrgency > 0 && urgency >= minUrgency;
			if (!waive) return recordSkip(root, mode, 'too-soon', { gate, urgency });
			intervalWaived = true;
			appendRunEvent(root, {
				event: 'interval-waived',
				mode,
				urgency,
				minUrgency,
				gate,
			});
		}
	}

	let targets: string[] = [];
	if (options.cwd) {
		const decision = captureDecision(config, options.cwd);
		if (!decision.allowed) return recordSkip(root, mode, `capture-${decision.reason}`);
		targets = [resolve(options.cwd)];
	} else {
		targets = authorizedProjects(root, config);
	}
	if (!targets.length) return recordSkip(root, mode, 'no-authorized-projects');

	// 自动上限（配置为 0）在此一次性解析成生效值，运行期只认这两个数。
	const maxInputChars = effectiveMaxInputChars(config.llm);
	const pendingProjects = targets.filter(
		(project) => pendingCaptureFor(root, project).length > 0,
	).length;
	const maxCallsPerNight = effectiveCallsPerNight(config.llm, pendingProjects);

	appendRunEvent(root, {
		event: 'run-start',
		mode,
		endpointKind: endpoint.kind,
		endpointReason: endpoint.reason,
		model: config.llm.model,
		api: config.llm.api,
		maxOutputTokens: config.llm.maxOutputTokens,
		maxTokensSent: effectiveMaxTokens(config.llm.api, config.llm.maxOutputTokens) ?? null,
		maxInputChars,
		maxInputCharsAuto: config.llm.maxInputChars === 0,
		callsPerNight: maxCallsPerNight,
		callsPerNightAuto: config.llm.callsPerNight === 0,
		windowKey: win.windowKey,
		inWindow: win.inWindow,
		projects: targets.length,
	});

	let lock: ReturnType<typeof acquireRunLock>;
	try {
		lock = acquireRunLock(root);
	} catch (error) {
		if (error instanceof Error && error.message === 'run-locked')
			return recordSkip(root, mode, 'run-locked');
		throw error;
	}

	try {
		const used = nightCallsUsed(root, win.windowKey);
		const prevNight = readState(root).night;
		const autoStarted =
			mode === 'scheduled' ||
			(prevNight?.windowKey === win.windowKey && prevNight.autoStarted === true);
		let callsLeft = Math.max(0, maxCallsPerNight - used);
		if (callsLeft <= 0) return recordSkip(root, mode, 'call-limit-reached');

		let totalProjects = 0;
		let totalRecords = 0;
		let totalCandidates = 0;
		let totalTokens = 0;
		let movedRecords = 0;
		const batchId = newId('b');
		let lastReason = 'no-materials';
		const call =
			options.callModel ??
			((input) => callConsolidation({ ...input, fetchImpl: options.fetchImpl }));
		// 模型调用或响应不可用时：保留采集材料（不 removeCaptured），记 failed 并结束本批。
		const fail = (reason: string, callCount: number, detail?: string): RunOutcome => {
			const failed: RunRecord = {
				batchId,
				at: now.toISOString(),
				mode: mode === 'scheduled' ? 'scheduled' : 'manual',
				status: 'failed',
				reason,
				...(detail ? { detail } : {}),
				projects: totalProjects,
				records: totalRecords,
				candidates: totalCandidates,
			};
			recordRun(root, failed);
			writeState(root, {
				night: {
					windowKey: win.windowKey,
					startedAt: now.toISOString(),
					count: Math.max(1, Math.min(maxCallsPerNight, callCount)),
					autoStarted,
					status: 'failed',
					reason,
					...(detail ? { detail } : {}),
				},
				lastAttempt: {
					at: now.toISOString(),
					mode: failed.mode,
					reason,
					urgency,
				},
				skipCount: 0,
			});
			appendRunEvent(root, {
				event: 'run-end',
				mode: failed.mode,
				status: 'failed',
				reason,
				detail: detail ?? null,
				batchId,
				projects: totalProjects,
				records: totalRecords,
				candidates: totalCandidates,
				tokens: 0,
			});
			return {
				status: 'failed',
				reason,
				...(detail ? { detail } : {}),
				batchId,
				projects: totalProjects,
				records: totalRecords,
				candidates: totalCandidates,
			};
		};

		for (const project of targets) {
			if (callsLeft <= 0) break;
			const records = pendingCaptureFor(root, project);
			if (!records.length) continue;
			const { windowed, overflow } = windowRecords(records);
			if (overflow > 0) {
				appendRunEvent(root, {
					event: 'window-overflow',
					batchId,
					project,
					total: records.length,
					window: windowed.length,
					overflow,
				});
			}
			const selected = buildSelection(windowed, maxInputChars);
			if (!selected.length) {
				lastReason = 'records-exceed-input-limit';
				continue;
			}
			// ADR-0185 D5：已有候选摘要回喂（上限 SUMMARY_WINDOW 条）用于合并去重。
			const existingSummaries = listCandidates(root)
				.filter(
					(candidate) =>
						resolve(candidate.project) === project && candidate.status !== 'rejected',
				)
				.slice(-SUMMARY_WINDOW)
				// 候选正文可能来自用户编辑或模型回显：与材料同样先脱敏再外发（ADR-0183 D3）。
				.map((candidate) =>
					sanitizeForModel(candidate.text).replace(/\s+/g, ' ').slice(0, 120),
				);
			// 本次是第 totalProjects+1 次调用：旧公式在项目达到 3 个及以上时恒等于 used+2，
			// 会把 night.count 记小，下一次同窗口运行据此多算出可调用次数（ADR-0183 D3）。
			const nextCount = used + totalProjects + 1;
			writeState(root, {
				night: {
					windowKey: win.windowKey,
					startedAt: now.toISOString(),
					count: Math.min(maxCallsPerNight, nextCount),
					autoStarted,
					status: 'running',
				},
			});
			const projectIndex = totalProjects + 1;
			options.onProgress?.({
				phase: 'calling-model',
				projectIndex,
				totalProjects: targets.length,
				records: selected.length,
			});
			appendRunEvent(root, {
				event: 'model-request',
				batchId,
				projectIndex,
				totalProjects: targets.length,
				records: selected.length,
				materialChars: selected.reduce((sum, material) => sum + material.text.length, 0),
				model: config.llm.model,
				api: config.llm.api,
				maxOutputTokens: config.llm.maxOutputTokens,
				maxTokensSent:
					effectiveMaxTokens(config.llm.api, config.llm.maxOutputTokens) ?? null,
				timeoutMs: 60_000,
			});
			const result = await call({
				config: config.llm,
				materials: selected.map((material) => material.text),
				existingSummaries,
			});
			callsLeft -= 1;
			appendRunEvent(root, {
				event: 'model-response',
				batchId,
				projectIndex,
				ok: result.ok,
				error: result.error ?? null,
				detail: result.detail ?? null,
				tokens: result.tokens ?? null,
				diagnostics: result.diagnostics ?? null,
			});
			if (!result.ok) return fail(result.error || 'llm-failed', nextCount, result.detail);
			const parsed = parseCandidatesJson(result.text ?? '');
			appendRunEvent(root, {
				event: 'candidates-parse',
				batchId,
				ok: parsed.ok,
				error: parsed.error ?? null,
				candidates: parsed.candidates.length,
				textLength: (result.text ?? '').length,
			});
			if (!parsed.ok) {
				// 模型没给出可解析的候选：保留材料，绝不能默默消费掉（ADR-0183 D2）。
				return fail(`candidates-unparseable:${parsed.error ?? 'unknown'}`, nextCount);
			}
			const accepted = parsed.candidates.filter((item) => !containsSensitive(item.text));
			// 所述时刻按条归属（ADR-0185 D5）：只从该条候选自己指明的来源材料取，未指明或该材料
			// 未明确写出日期就留空，绝不把整批里别的材料的日期盖过来。
			const created = addCandidates(
				root,
				accepted.map((item) => {
					const source = item.source === undefined ? undefined : selected[item.source];
					const eventAt = source?.record.eventAt;
					return {
						text: item.text,
						kind: item.kind,
						tags: item.tags,
						...(eventAt ? { eventAt } : {}),
					};
				}),
				{ project, batchId, now },
			);
			if (config.classifier.nightQualityCheck) {
				let checkIndex = 0;
				for (const candidate of created) {
					checkIndex += 1;
					options.onProgress?.({
						phase: 'quality-check',
						projectIndex,
						totalProjects: targets.length,
						records: selected.length,
						checkIndex,
						checkTotal: created.length,
					});
					const qc = await runNightQualityCheck({
						config,
						candidateText: candidate.text,
						evidence: selected
							.slice(0, 3)
							.map((material) => material.text.slice(0, 300)),
						call: options.classifierCall,
						gate: options.gateQuery,
					});
					setCandidateQuality(
						root,
						candidate.id,
						qc.applied
							? { verdict: qc.verdict || '未见明显问题', at: now.toISOString() }
							: { verdict: '未质检', reason: qc.reason, at: now.toISOString() },
					);
				}
			}
			// Candidate file is durably written before capture is consumed.
			removeCaptured(
				root,
				selected.map((material) => material.record.id),
			);
			movedRecords += selected.length;
			appendRunEvent(root, {
				event: 'candidates-written',
				batchId,
				projectIndex,
				accepted: accepted.length,
				droppedSensitive: parsed.candidates.length - accepted.length,
				created: created.length,
				removedRecords: selected.length,
				tokens: result.tokens ?? null,
			});
			totalProjects += 1;
			totalRecords += selected.length;
			totalCandidates += created.length;
			totalTokens += result.tokens ?? 0;
			lastReason = created.length ? 'ok' : 'no-candidates';
		}

		if (!totalProjects) {
			// Nothing actually reached the model; do not pretend this window ran.
			return recordSkip(root, mode, lastReason);
		}
		// 选择性归档报告（ADR-0185 D5）：只归档模型真正消费的记录，剩余仍在缓冲。
		const remaining = targets.reduce(
			(sum, project) => sum + pendingCaptureFor(root, project).length,
			0,
		);
		const archivedTotal = (readState(root).archivedRecords ?? 0) + movedRecords;
		const pruned = { moved: movedRecords, archived_records: archivedTotal, remaining };
		const ok: RunRecord = {
			batchId,
			at: now.toISOString(),
			mode: mode === 'scheduled' ? 'scheduled' : 'manual',
			status: 'ok',
			reason: lastReason,
			projects: totalProjects,
			records: totalRecords,
			candidates: totalCandidates,
			...(totalTokens ? { tokens: totalTokens } : {}),
			...(remaining > 0 ? { remaining } : {}),
		};
		recordRun(root, ok);
		writeState(root, {
			night: {
				windowKey: win.windowKey,
				startedAt: now.toISOString(),
				count: Math.min(maxCallsPerNight, used + totalProjects),
				autoStarted,
				status: 'ok',
				reason: lastReason,
			},
			archivedRecords: archivedTotal,
			lastAttempt: {
				at: now.toISOString(),
				mode: ok.mode,
				reason: lastReason,
				...(intervalWaived ? { intervalWaived: true, urgency } : { urgency }),
			},
			skipCount: 0,
		});
		appendRunEvent(root, {
			event: 'run-end',
			mode: ok.mode,
			status: 'ok',
			reason: lastReason,
			batchId,
			projects: totalProjects,
			records: totalRecords,
			candidates: totalCandidates,
			tokens: totalTokens,
			pruned,
			...(intervalWaived ? { intervalWaived: true, urgency } : {}),
		});
		return {
			status: 'ok',
			reason: lastReason,
			batchId,
			projects: totalProjects,
			records: totalRecords,
			candidates: totalCandidates,
			tokens: totalTokens,
			pruned,
			...(intervalWaived ? { intervalWaived: true } : {}),
			urgency,
		};
	} finally {
		lock.release();
	}
}
