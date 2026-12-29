import type { ContextEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { renderHelpText } from '@zenone/pi-tui-helpers';
import { statusSnapshot } from './cli.ts';
import { sleepCommands } from './commands.ts';
import {
	nightClassifierConfigured,
	localClassifierEnabled,
	takeoverFor,
	type ClassifierCaller,
	type ClassifierCallResult,
} from './src/classifier.ts';
import { captureDecision, defaultConfigRoot, loadUserConfig } from './src/config.ts';
import { formatDoctorReport, runDoctor } from './src/doctor.ts';
import { describeAttempt, describeRunReason, formatLocalTime, statusLabel } from './src/format.ts';
import { CAPABILITY_CONFLICT, CAPABILITY_NIGHT_QC } from './src/gate.ts';
import { buildInjectionBlock } from './src/inject.ts';
import { migrateLegacyProjects, migrateLegacySchedule } from './src/migrate.ts';
import { setProjectAnchorWarner } from './src/project.ts';
import { sleepTaskDescriptor } from './src/schedule.ts';
import {
	appendCapture,
	appendQuarantine,
	bumpCaptureStat,
	pendingCandidateCount,
	recordServed,
} from './src/store.ts';
import {
	containsSensitive,
	detectHostileShape,
	explicitEventDate,
	maskConcreteTargets,
	redact,
} from './src/text.ts';
import { listPiModelChoices, type PiModelRegistryLike } from './src/model-picker.ts';
import { openSleepPanel, type DecisionToken, type View } from './src/tui.ts';

const log = createLogger('pi-sleep-memory');
// 项目锚点解析降级（旧 git / 非 git 目录）时留痕，便于排查 worktree 未归并。
setProjectAnchorWarner((message) => log.warn('%s', message));

function disabled(): boolean {
	return process.env.PI_SLEEP_MEMORY_DISABLE === '1';
}

function lastUserText(messages: readonly unknown[]): string {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i] as { role?: string; content?: unknown } | null;
		if (!message || message.role !== 'user') continue;
		if (typeof message.content === 'string') return message.content;
		if (Array.isArray(message.content)) {
			const text = message.content
				.map((part) =>
					part &&
					typeof part === 'object' &&
					typeof (part as { text?: unknown }).text === 'string'
						? (part as { text: string }).text
						: '',
				)
				.join(' ');
			if (text.trim()) return text;
		}
	}
	return '';
}

/** 隔离区只存脱敏与遮蔽具体目标后的限长摘录，原报文不落盘（ADR-0185 D6）。 */
function quarantineExcerpt(text: string): string {
	return redact(maskConcreteTargets(text)).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** 会话级注入记账去重（ADR-0185 D3）：同会话对同记忆只记一次。 */
const servedThisSession = new Set<string>();
/** 会话标识缺失时首次留痕（每会话一次），不伪造 sessionId 写进 served.jsonl。 */
let warnedMissingSessionId = false;

function formatStatus(root: string): string {
	const snapshot = statusSnapshot(root);
	const schedule = snapshot.schedule as { state: string };
	const last = snapshot.lastRun as {
		at: string;
		status: 'ok' | 'failed' | 'skipped';
		reason: string;
	} | null;
	const lastAttempt = snapshot.lastAttempt as { at: string; reason: string } | null;
	const doctor = snapshot.doctor as { findings: number; urgency: number };
	const stats = snapshot.captureStats as {
		accepted?: number;
		skippedSensitive?: number;
		skippedTooLong?: number;
		skippedUnauthorized?: number;
		skippedProgrammatic?: number;
	} | null;
	return [
		`数据目录：${root}`,
		`采集材料：${snapshot.captured} · 待审候选：${snapshot.pendingCandidates} · 正式记忆：${snapshot.formalMemories}`,
		`采集统计：接受 ${stats?.accepted ?? 0} · 敏感跳过 ${stats?.skippedSensitive ?? 0} · 过长跳过 ${stats?.skippedTooLong ?? 0} · 未授权跳过 ${stats?.skippedUnauthorized ?? 0} · 隔离 ${(stats as { quarantined?: number } | null)?.quarantined ?? 0}`,
		`调度状态：${schedule.state} · 运行状态：${snapshot.nightlyEnabled ? '已启用' : '未启用'} · 规则：${(snapshot.schedule as { rule?: string }).rule ?? '未知'}`,
		`整理模型：${snapshot.modelConfigured ? '已配置' : '未配置'}`,
		`上次运行：${last ? `${formatLocalTime(last.at, { seconds: false })} ${statusLabel(last.status)} · ${describeRunReason(last.reason)}（${last.reason}）` : '尚无记录'}`,
		`最后尝试：${lastAttempt ? describeAttempt(lastAttempt, Number(snapshot.skipCount) || 0) : '尚无记录'}`,
		`体检：${doctor.findings} 条发现${doctor.findings ? `（紧急度 ${doctor.urgency}，用 /sleep doctor 查看）` : ''}`,
	].join('\n');
}

export default function sleepMemoryExtension(pi: ExtensionAPI) {
	const root = defaultConfigRoot();
	let sessionCtx: ExtensionContext | null = null;

	const NO_CONTROLLER = 'no-controller';
	const queryDecision = (capabilityId: string): DecisionToken => {
		let value: string | null = NO_CONTROLLER;
		let received = false;
		pi.events?.emit('ui-decision:query', {
			id: capabilityId,
			begin: () => {
				value = null;
				received = true;
			},
			reply: (next: string | null) => {
				value = next;
				received = true;
			},
		});
		if (!received) return { allowed: true, token: NO_CONTROLLER };
		if (value) return { allowed: true, token: value };
		return { allowed: false, token: null, reason: '总控禁用或不可读取' };
	};

	const classifierModel = () => loadUserConfig(root).classifier;

	const classifierAvailable = async (ctx: ExtensionContext | null): Promise<boolean> => {
		if (!ctx) return false;
		const cfg = classifierModel();
		if (!cfg.provider || !cfg.model) return false;
		try {
			const available = await ctx.modelRegistry.getAvailableOfType(
				'classifier',
				cfg.provider,
			);
			return available.some((model) => model.id === cfg.model);
		} catch {
			return false;
		}
	};

	const makeClassifierCall = (ctx: ExtensionContext | null): ClassifierCaller | undefined => {
		if (!ctx) return undefined;
		const cfg = classifierModel();
		if (!cfg.provider || !cfg.model) return undefined;
		return async ({ question, state }): Promise<ClassifierCallResult> => {
			try {
				const model = ctx.modelRegistry.findOfType('classifier', cfg.provider, cfg.model);
				if (!model) return { ok: false, error: 'classifier-unavailable' };
				const available = await ctx.modelRegistry.getAvailableOfType(
					'classifier',
					cfg.provider,
				);
				if (!available.some((m) => m.id === cfg.model)) {
					return { ok: false, error: 'classifier-credential-missing' };
				}
				const result = await ctx.modelRegistry.classify(
					model,
					{
						state,
						questions: {
							advice: {
								type: 'bool',
								instructions: question,
								criteria: { true: '是', false: '否' },
							},
						},
					},
					{ signal: ctx.signal },
				);
				if (result.stopReason !== 'stop') {
					return { ok: false, error: result.errorMessage || 'classifier-failed' };
				}
				const answer = result.answers?.advice;
				if (!answer || answer.type !== 'bool') return { ok: false, error: 'no-answer' };
				return { ok: true, probability: answer.probability };
			} catch {
				return { ok: false, error: 'classifier-failed' };
			}
		};
	};

	pi.events?.on('ui-decision:discover', (reply) => {
		(
			reply as (item: {
				plugin: string;
				id: string;
				label: string;
				description: string;
				takeover: (ctx: ExtensionContext) => Promise<string>;
			}) => void
		)({
			plugin: 'pi-sleep-memory',
			id: CAPABILITY_CONFLICT,
			label: '人工冲突比对',
			description: '仅给出冲突建议；不改变批准流程',
			takeover: async (ctx) => {
				const config = loadUserConfig(root);
				const available = await classifierAvailable(ctx);
				return takeoverFor(
					localClassifierEnabled(config),
					available,
					queryDecision(CAPABILITY_CONFLICT),
				);
			},
		});
		(
			reply as (item: {
				plugin: string;
				id: string;
				label: string;
				description: string;
				takeover: (ctx: ExtensionContext) => Promise<string>;
			}) => void
		)({
			plugin: 'pi-sleep-memory',
			id: CAPABILITY_NIGHT_QC,
			label: '夜间候选质检',
			description: '仅给质检提示；不隐藏候选，不替代批准',
			takeover: async (ctx) =>
				takeoverFor(
					nightClassifierConfigured(loadUserConfig(root)),
					await classifierAvailable(ctx),
					queryDecision(CAPABILITY_NIGHT_QC),
				),
		});
	});

	// 定时任务总控发现协议（ADR-0187 D6）：让 /schedule 管到本插件的夜间任务。
	pi.events?.on('pi-schedule:discover', (reply) => {
		try {
			const descriptor = sleepTaskDescriptor(loadUserConfig(root), { root });
			(
				reply as (task: {
					taskId: string;
					plugin: string;
					label: string;
					description: string;
					spec: unknown;
					envNames: string[];
					osLabel: string;
					entry: { command: string[] };
					staticEnv?: Record<string, string>;
					logDir?: string;
				}) => void
			)(descriptor);
		} catch (error) {
			log.warn(
				'pi-schedule discovery failed: %s',
				error instanceof Error ? error.message : 'unknown',
			);
		}
	});

	const updateStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || typeof ctx.ui?.setStatus !== 'function') return;
		try {
			const pending = pendingCandidateCount(root, ctx.cwd);
			ctx.ui.setStatus('pi-sleep-memory', `|sleep: 待审 ${pending}`);
		} catch {
			/* status text never breaks a session */
		}
	};

	pi.on('session_start', async (_event, ctx) => {
		sessionCtx = ctx;
		servedThisSession.clear();
		warnedMissingSessionId = false;
		log.info('session_start root=%s cwd=%s', root, ctx.cwd);
		try {
			migrateLegacyProjects(root);
		} catch (error) {
			log.warn(
				'projects migration failed: %s',
				error instanceof Error ? error.message : 'unknown',
			);
		}
		try {
			const migrated = migrateLegacySchedule(root);
			if (migrated.migrated)
				log.info(
					'schedule legacy config migrated to pi-schedule reason=%s backups=%d',
					migrated.reason,
					migrated.backups.length,
				);
			else if (migrated.reason !== 'already-migrated')
				log.warn('schedule legacy migration skipped reason=%s', migrated.reason);
		} catch (error) {
			log.warn(
				'schedule migration failed: %s',
				error instanceof Error ? error.message : 'unknown',
			);
		}
		updateStatus(ctx);
	});

	// Capture only direct human input in an explicitly granted project.
	pi.on('input', (event, ctx) => {
		sessionCtx = ctx;
		if (disabled()) return;
		const source = typeof event?.source === 'string' ? event.source : '';
		if (source !== 'interactive') {
			if (source === 'rpc' || source === 'extension')
				bumpCaptureStat(root, 'skippedProgrammatic');
			return;
		}
		const text = typeof event?.text === 'string' ? event.text.trim() : '';
		if (!text) return;
		const config = loadUserConfig(root);
		const decision = captureDecision(config, ctx.cwd);
		if (!decision.allowed) {
			bumpCaptureStat(root, 'skippedUnauthorized');
			log.info('capture skipped reason=%s', decision.reason);
			return;
		}
		if (text.length > config.capture.maxChars) {
			bumpCaptureStat(root, 'skippedTooLong');
			log.info('capture skipped reason=too-long');
			return;
		}
		// ADR-0185 D6：含疑似敏感内容的材料仍整条跳过（不放宽），优先于隔离判定。
		if (containsSensitive(text)) {
			bumpCaptureStat(root, 'skippedSensitive');
			log.warn('capture skipped reason=sensitive');
			return;
		}
		// ADR-0185 D6：提示注入/外泄形状进隔离区（只留存脱敏摘录，原报文不落盘）。
		const shape = detectHostileShape(text);
		if (shape) {
			appendQuarantine(root, {
				project: ctx.cwd,
				shape,
				excerpt: quarantineExcerpt(text),
			});
			bumpCaptureStat(root, 'quarantined');
			log.warn('capture quarantined shape=%s', shape);
			return;
		}
		const at = new Date();
		// ADR-0185 D5：材料明确写出日期就记「所述时刻」；未写出才留空，不把「等于采集当日」当未写出。
		const eventAt = explicitEventDate(text) ?? undefined;
		const sessionId = (() => {
			try {
				return ctx.sessionManager?.getSessionId?.() || undefined;
			} catch {
				return undefined;
			}
		})();
		const result = appendCapture(
			root,
			{
				cwd: ctx.cwd,
				text,
				now: at,
				...(sessionId ? { sessionId } : {}),
				...(eventAt ? { eventAt } : {}),
			},
			config,
		);
		if (result.added) {
			bumpCaptureStat(root, 'accepted');
			if (result.reason.startsWith('trimmed:')) bumpCaptureStat(root, 'trimmedByCapacity');
			log.info('capture accepted chars=%d', text.length);
		}
		updateStatus(ctx);
	});

	// Only human-approved formal memories enter the model request; candidates never do.
	pi.on('context', (event: ContextEvent) => {
		if (disabled()) return;
		const messages = event?.messages;
		if (!Array.isArray(messages) || !sessionCtx) return;
		// ADR-0185 D4：按当前请求排序、开篇 + 指针截短、年龄标注；候选仍不进入任何请求。
		const query = lastUserText(messages);
		const injection = buildInjectionBlock(root, sessionCtx.cwd, {
			...(query ? { query } : {}),
		});
		if (!injection) return;
		const sessionId = (() => {
			try {
				return sessionCtx?.sessionManager?.getSessionId?.() || undefined;
			} catch {
				return undefined;
			}
		})();
		// ADR-0185 D3：拿不到稳定会话标识时退回「不可计数」，不拿假 id 合并所有会话。
		if (!sessionId) {
			if (!warnedMissingSessionId) {
				warnedMissingSessionId = true;
				log.warn('served accounting skipped reason=no-session-id');
			}
		} else {
			for (const memory of injection.memories) {
				const key = `${sessionId}:${memory.id}`;
				if (servedThisSession.has(key)) continue;
				servedThisSession.add(key);
				// 注入路径的边界：记账失败（拿不到 store.lock / 写入失败）不得中断注入，但必须留痕。
				let recorded: { ok: boolean; reason?: string };
				try {
					recorded = recordServed(root, memory.id, sessionId);
				} catch (error) {
					recorded = {
						ok: false,
						reason: error instanceof Error ? error.message : 'served-failed',
					};
				}
				if (!recorded.ok)
					log.warn(
						'served log write/trim failed reason=%s',
						recorded.reason ?? 'unknown',
					);
			}
		}
		return {
			messages: [
				...messages,
				{
					role: 'custom',
					customType: 'sleep-formal-memory',
					content: injection.content,
					display: false,
					details: { count: injection.memories.length },
					timestamp: Date.now(),
				},
			],
		};
	});
	pi.on('session_shutdown', async (_event, ctx) => {
		try {
			if (ctx?.hasUI && typeof ctx.ui?.setStatus === 'function') {
				ctx.ui.setStatus('pi-sleep-memory', undefined);
			}
		} catch {
			/* ignore */
		}
		sessionCtx = null;
	});

	const openPanel = async (
		ctx: ExtensionContext,
		options: { initial?: { tab?: number; view?: View }; autoManual?: boolean } = {},
	) => {
		try {
			migrateLegacyProjects(root);
		} catch (error) {
			log.warn(
				'projects migration failed: %s',
				error instanceof Error ? error.message : 'unknown',
			);
		}
		try {
			const migrated = migrateLegacySchedule(root);
			if (migrated.migrated)
				log.info(
					'schedule legacy config migrated to pi-schedule reason=%s backups=%d',
					migrated.reason,
					migrated.backups.length,
				);
			else if (migrated.reason !== 'already-migrated')
				log.warn('schedule legacy migration skipped reason=%s', migrated.reason);
		} catch (error) {
			log.warn(
				'schedule migration failed: %s',
				error instanceof Error ? error.message : 'unknown',
			);
		}
		await openSleepPanel({
			ctx,
			root,
			cwd: ctx.cwd,
			queryDecision,
			classifierCall: makeClassifierCall(sessionCtx ?? ctx),
			classifierAvailable: () => classifierAvailable(sessionCtx ?? ctx),
			modelChoices: () =>
				listPiModelChoices(
					// SAFETY: Pi's ModelRegistry facade implements the four read-only methods; the cast only narrows its wider Model<T> signatures.
					(sessionCtx ?? ctx).modelRegistry as unknown as PiModelRegistryLike,
				),
			onChanged: () => updateStatus(ctx),
			...options,
		});
		// 面板关闭后再兜底刷新一次，覆盖不经数据变更的路径（帮助回填等）。
		updateStatus(ctx);
	};

	pi.registerCommand('sleep', {
		description:
			'Nightly memory review: /sleep [status|doctor|review|memories|settings|schedule|run|help]',
		handler: async (args, ctx) => {
			const parts = String(args || '')
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const verb = parts[0] || 'overview';
			if (verb === 'help') {
				ctx.ui?.notify?.(
					renderHelpText(
						'pi-sleep-memory',
						sleepCommands,
						'面板内 Enter 回填命令，Esc 返回；实际执行由你确认。',
					),
					'info',
				);
				return;
			}
			if (verb === 'status') {
				ctx.ui?.notify?.(formatStatus(root), 'info');
				return;
			}
			if (verb === 'doctor') {
				ctx.ui?.notify?.(formatDoctorReport(runDoctor(root)), 'info');
				return;
			}
			const isTui = ctx.mode === 'tui' && typeof ctx.ui?.custom === 'function';
			if (!isTui) {
				ctx.ui?.notify?.(
					'该操作需要在 TUI 中打开面板；可用 /sleep status 查看状态',
					'warning',
				);
				return;
			}
			try {
				if (verb === 'overview') await openPanel(ctx);
				else if (verb === 'review')
					await openPanel(ctx, { initial: { tab: 1, view: 'review' } });
				else if (verb === 'memories')
					await openPanel(ctx, { initial: { tab: 2, view: 'memories' } });
				else if (verb === 'settings')
					await openPanel(ctx, { initial: { tab: 3, view: 'settings' } });
				else if (verb === 'schedule')
					await openPanel(ctx, { initial: { tab: 0, view: 'schedule' } });
				else if (verb === 'run') await openPanel(ctx, { autoManual: true });
				else {
					ctx.ui?.notify?.(`未知子命令：${verb}；可用 /sleep help 查看用法`, 'error');
				}
			} catch (error) {
				log.warn('panel failed: %s', error instanceof Error ? error.message : 'unknown');
				ctx.ui?.notify?.('打开面板失败，请查看日志', 'error');
			}
		},
	});
}
