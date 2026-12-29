/**
 * 装配器的钩子注册（ADR-0127 D2 / ADR-0129 D4 / ADR-0130）。
 *
 * 独立成模块：旧身份（路由 + 压缩）的流程不动，装配器只挂自己的钩子。
 * 所有副作用在这里，纯逻辑在 `mapping` / `pack` / `deciders` / `metrics` / `warmup`。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { resolveConfigPaths } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import { readAssemblyConfig, assemblyConfig } from './config.js';
import { createAssembler, DECISION_ENTRY, type AssemblyRecord } from './runtime.js';
import { createClassifierDecider } from './deciders/classifier.js';
import { validateAdapter } from './deciders/adapter.js';
import { failureNotice, shouldNotify, statusText } from './notify.js';
import { AssemblyPanel, PANEL_ROWS } from './panel.js';
import { ASSEMBLY_METRICS, buildTurnMetrics, isContinueOnly } from './metrics.js';
import {
	WARMUP_ENTRY,
	generateWarmup,
	readWarmup,
	rebuildWarmupSeen,
	warmupKey,
} from './warmup.js';
import type { AssemblyOutcome, Decider, GuidancePayload } from './types.js';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import { renderSmartContextHelpText, smartContextCommands } from './commands.js';

const log = createLogger('smart-context:assembly');

/** 装配器暴露给送达方（prompt-editor）与适配器开发者的桥接名 */
export const ASSEMBLER_API = '__contextAssemblerApi';

export interface AssemblerHandoffApi {
	/**
	 * 本次请求的指导（拉取式交接，ADR-0129 D4「不依赖 handler 顺序」）。
	 * 装配器先跑 → 取已挂好的那份；送达方先跑 → 本次拉取就地触发解析。
	 */
	getGuidance(request?: { provider: string; id: string }): Promise<GuidancePayload | null>;
	registerDecider(decider: Decider): void;
}

/** prompt-editor 是否在场：加载期探针，与 handler 顺序无关（ADR-0129 D4） */
export function hasPromptEditor(): boolean {
	return Boolean((globalThis as { __promptEditorApi?: unknown }).__promptEditorApi);
}

interface LabExperimentLike {
	select(ctx: unknown): Promise<string>;
	record(
		armId: string,
		outcome: { metrics: Record<string, number>; metadata?: Record<string, unknown> },
		context?: unknown,
	): Promise<void>;
}

interface TreeLike {
	detectDiverge(anchorId: string): boolean;
	detectRetry(fromId: string, toId: string): Promise<{ isRetry: boolean }>;
}

/** 面板上次的视图状态：跨「执行动作 → 重开面板」的循环保留（§3.7） */
let lastView: ReturnType<AssemblyPanel['getView']> | null = null;

export function registerAssembly(pi: ExtensionAPI): void {
	const adapters = new Map<string, Decider>();
	const classifiers = new Map<string, Decider>();

	const assembler = createAssembler(pi, {
		adapters,
		extraResolver: (spec) => {
			if (spec.kind !== 'classifier') return null;
			const config = readAssemblyConfig(assembler.repoRoot || process.cwd());
			const key = `${spec.provider}/${spec.id}@${config.minConfidence}`;
			let decider = classifiers.get(key);
			if (!decider) {
				decider = createClassifierDecider({
					provider: spec.provider,
					id: spec.id,
					minConfidence: config.minConfidence,
				});
				classifiers.set(key, decider);
			}
			return decider;
		},
	});

	const notifiedFailures = new Set<string>();
	const warmupSeen = new Set<string>();
	let apiInstalled = false;
	let labExp: LabExperimentLike | null = null;
	let tree: TreeLike | null = null;
	let forkCount = 0;
	let rolledBack = false;
	let spinStreak = 0;
	let toolsTotal = 0;
	let toolsFailed = 0;
	let lastPackId: string | null = null;
	/** 本请求的用户消息条目 id（`bad_retry` 需要前后两条比 BM25） */
	let turnUserEntryId: string | null = null;
	let prevUserEntryId: string | null = null;

	/** pi-journal 缺失时返回空对象（弱依赖，不阻断面板/送达） */
	async function journalDetails(fact: Record<string, unknown>): Promise<Record<string, unknown>> {
		try {
			const journal = await import('@zenone/pi-journal');
			return journal.factDetails(journal.makeFact(fact as never));
		} catch (err) {
			log.warn('触发型埋点不可用 | %s', String(err));
			return {};
		}
	}

	/**
	 * 降级/失败是状态转移 → 一条隐形事实（ADR-0130 D5）。
	 * 只在「本轮失败类别与上一轮不同」时落，避免同一故障每轮刷一条。
	 */
	let lastFailureKind: string | null = null;
	async function recordFallbackFact(outcome: AssemblyOutcome): Promise<void> {
		if (outcome.ok) {
			lastFailureKind = null;
			return;
		}
		if (outcome.failure.kind === lastFailureKind) return;
		lastFailureKind = outcome.failure.kind;
		try {
			const journal = await import('@zenone/pi-journal');
			journal.appendFact(
				pi,
				journal.makeFact({
					// 内容坏了 → 明确不注入（hold）；判不出来 → 仍注入了 default 包（inject）
					kind: outcome.failure.kind === 'decider-unavailable' ? 'inject' : 'hold',
					writer: 'smart-context',
					channel: 'event:before_agent_start',
					detail: {
						failure: outcome.failure.kind,
						fallback:
							outcome.failure.kind === 'decider-unavailable' ? 'default' : 'none',
					},
				}),
			);
		} catch (err) {
			log.warn('降级埋点不可用 | %s', String(err));
		}
	}

	const installApi = (): void => {
		if (apiInstalled) return;
		apiInstalled = true;
		(globalThis as Record<string, unknown>)[ASSEMBLER_API] = {
			// 带请求身份：只交出「本次请求」那一份（切模型后旧载荷不会被误送达）
			getGuidance: async (req?: { provider: string; id: string }) =>
				req ? assembler.pullGuidance(req) : assembler.takeGuidance(),
			registerDecider: (d: Decider) => {
				const check = validateAdapter(d);
				if (!check.ok) {
					log.warn('注册决策器被拒 | %s', check.reason);
					return;
				}
				adapters.set(d.id, d);
			},
		} satisfies AssemblerHandoffApi;
	};

	const saveConfig = (patch: Record<string, unknown>): void => {
		const root = assembler.repoRoot || process.cwd();
		const store = assemblyConfig(root);
		store.save({ ...store.get(), ...patch } as never, 'project');
	};

	function statusLine(ctx: { cwd: string }): string {
		const config = readAssemblyConfig(assembler.repoRoot || ctx.cwd);
		const outcome = assembler.last ?? {
			ok: false as const,
			failure: { kind: 'no-mapping' as const, detail: '尚未解析' },
			latencyMs: 0,
			failedOver: [],
		};
		const text = statusText({
			outcome,
			failures: assembler.failureCounts(),
			pinned: config.pin ?? null,
		});
		const lastRec = assembler.records().at(-1);
		return [
			`[${config.enabled ? 'on' : 'off'}] 决策器 ${config.deciders.join(' → ')}${
				assembler.chainFallback ? '（链尾非法 → 已回退内置 rule）' : ''
			}`,
			`最近：${
				lastRec
					? `${lastRec.packId ?? `失败:${lastRec.failure?.kind}`}（${lastRec.deciderId}${
							lastRec.effectiveDeciderId &&
							lastRec.effectiveDeciderId !== lastRec.deciderId
								? ` → ${lastRec.effectiveDeciderId}`
								: ''
						}）${lastRec.latencyMs}ms`
					: '无'
			}`,
			`pin：${config.pin ?? '<无>'}｜装配：${config.enabled ? '开' : '关'}｜预热：${
				config.warmup.enabled ? '开' : '关'
			}｜压缩：${config.compression.enabled ? '开' : '关'}`,
			text ? `状态栏：${text}` : '状态栏：<隐藏>',
			`映射：${assembler.repoRoot}/docs/model-guidance/mapping.json`,
		].join('\n');
	}

	// ── 命令面：一个命令 + 子命令（issues/04）────────────────────────────
	pi.registerCommand('smart-context', {
		description: '打开装配面板（非 TUI 时打印状态）；子命令 pin/auto/on/off/compression/status',
		handler: async (args, ctx) => {
			const raw = typeof args === 'string' ? args.trim() : '';
			const [sub, ...rest] = raw.split(/\s+/);
			const config = readAssemblyConfig(assembler.repoRoot || ctx.cwd);

			if (sub === 'help') {
				// 与面板 `?` 同源（ADR-0139 D6）
				ctx.ui.notify(renderSmartContextHelpText(), 'info');
				return;
			}
			if (sub === 'status') {
				ctx.ui.notify(statusLine(ctx), 'info');
				return;
			}
			if (sub === 'pin') {
				const pack = rest.join(' ').trim();
				if (!pack) {
					ctx.ui.notify(
						'用法：/smart-context pin <packId>（如 model/claude 或 default）',
						'warning',
					);
					return;
				}
				saveConfig({ pin: pack });
				ctx.ui.notify(`smart-context: 已钉住 ${pack}（/smart-context auto 解除）`, 'info');
				return;
			}
			if (sub === 'auto') {
				saveConfig({ pin: null });
				ctx.ui.notify('smart-context: 已解除 pin，回到自动决策', 'info');
				return;
			}
			if (sub === 'on' || sub === 'off') {
				saveConfig({ enabled: sub === 'on' });
				ctx.ui.notify(`smart-context 装配 ${sub === 'on' ? '已启用' : '已禁用'}`, 'info');
				return;
			}
			if (sub === 'compression') {
				// 压缩是独立子能力（ADR-0127 D2）：`on|off` 只控制消息与工具结果压缩
				const value = rest[0];
				if (value !== 'on' && value !== 'off') {
					ctx.ui.notify('用法：/smart-context compression on|off', 'warning');
					return;
				}
				saveConfig({ compression: { ...config.compression, enabled: value === 'on' } });
				ctx.ui.notify(`smart-context 压缩 ${value === 'on' ? '已开启' : '已关闭'}`, 'info');
				return;
			}
			if (sub) {
				ctx.ui.notify(
					`未知子命令 "${sub}"；可用：pin <pack> / auto / on / off / compression on|off / status`,
					'warning',
				);
				return;
			}
			if (ctx.mode !== 'tui') {
				ctx.ui.notify(statusLine(ctx), 'info');
				return;
			}

			const paths = resolveConfigPaths('smart-context', {
				cwd: assembler.repoRoot || ctx.cwd,
			});
			let lines = 0;
			try {
				lines = readFileSync(paths.projectFile, 'utf8').split('\n').length;
			} catch {
				lines = 0;
			}

			// dialog-source: human 命令入口：/smart-context 面板，仅人类主动调用（ADR-0161 B 类）
			await ctx.ui.custom<void>(
				(_tui, theme, _kb, done) => {
					let current = config;
					const snapshot = () => ({
						path: paths.projectFile,
						lines,
						enabled: current.enabled,
						warmupEnabled: current.warmup.enabled,
						compressionEnabled: current.compression.enabled,
						pin: current.pin ?? null,
						deciders: current.deciders,
						minConfidence: current.minConfidence,
						chainFallback: assembler.chainFallback,
					});
					// 重开面板要带回上次的位置（§3.7）：否则按一下 Space 就跳回第一屏
					let panel: AssemblyPanel;
					panel = new AssemblyPanel({
						records: assembler.records(),
						// SAFETY: pi-tui 的 Theme.fg 收 ThemeColor 枚举，面板只需要「任意 color key 可用」的子集
						theme: theme as unknown as {
							fg?: (color: string, text: string) => string;
							dim?: (text: string) => string;
						},
						config: snapshot(),
						actions: {
							toggleAssembly: () => {
								current = { ...current, enabled: !current.enabled };
								saveConfig({ enabled: current.enabled });
								panel.refresh({ records: assembler.records(), config: snapshot() });
							},
							toggleWarmup: () => {
								current = {
									...current,
									warmup: { ...current.warmup, enabled: !current.warmup.enabled },
								};
								saveConfig({ warmup: current.warmup });
								panel.refresh({ records: assembler.records(), config: snapshot() });
							},
							pin: (packId: string) => {
								current = { ...current, pin: packId };
								saveConfig({ pin: packId });
								panel.refresh({ records: assembler.records(), config: snapshot() });
							},
							toggleCompression: () => {
								current = {
									...current,
									compression: {
										...current.compression,
										enabled: !current.compression.enabled,
									},
								};
								saveConfig({ compression: current.compression });
								panel.refresh({ records: assembler.records(), config: snapshot() });
							},
							unpin: () => {
								current = { ...current, pin: null };
								saveConfig({ pin: null });
								panel.refresh({ records: assembler.records(), config: snapshot() });
							},
							// `r` 重新判定：必须等解析完成再刷新，否则面板显示的还是旧记录
							reresolve: () => {
								void assembler
									.resolve({ cwd: ctx.cwd, model: ctx.model as never }, {})
									.then(() =>
										panel.refresh({
											records: assembler.records(),
											config: snapshot(),
										}),
									);
							},
							// 出口：报出该判定装的文件绝对路径（ADR-0112「可执行出口」）
							openPackFile: (rec: AssemblyRecord) => {
								const files = (rec.files ?? []).map((f) =>
									join(assembler.repoRoot, 'docs', 'model-guidance', f),
								);
								ctx.ui.notify(
									files.length > 0
										? `模型指导包文件：\n${files.join('\n')}`
										: '该判定没有装配文件（失败或无包），按 Enter 看失败原因',
									'info',
								);
							},
						},
						done: () => {
							// 关闭时才记视图：创建后立刻记，等于永远只恢复「上次打开时的位置」
							lastView = panel.getView();
							done();
						},
					});
					panel.restoreView(lastView ?? undefined);
					return withPluginHelp(panel, {
						commands: smartContextCommands,
						title: 'smart-context',
						rows: () => _tui.terminal.rows,
						refresh: () => _tui.requestRender(),
						accent: (text) => theme.fg('accent', text),
						hintStyle: (text) => theme.fg('dim', text),
						ui: ctx.ui,
						close: () => done(),
						// 面板固定 18 行（末尾可能有补白）：提示固定注入键位行
						footer: () => PANEL_ROWS - 1,
					});
				},
				// 主视图：不传 overlay（ADR-0129 D4）
			);
		},
	});

	// ── 生命周期 ────────────────────────────────────────────────
	pi.on('session_start', async (_event, ctx) => {
		assembler.ensureLoaded(ctx.cwd);
		installApi();
		forkCount = 0;
		rolledBack = false;
		spinStreak = 0;
		toolsTotal = 0;
		toolsFailed = 0;

		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		for (const key of rebuildWarmupSeen(branch)) warmupSeen.add(key);
		// /reload 后内存记录清空：从会话历史重建，面板历史才不会「一刷新就没了」
		assembler.hydrate(readDecisionRecords(branch));

		try {
			const mod = await import('@zenone/pi-session-tree');
			// SAFETY: pi 的 SessionManager 结构上满足 createSessionTreeWithPi 的入参；树只用到两个方法
			tree = mod.createSessionTreeWithPi(ctx.sessionManager as never) as unknown as TreeLike;
		} catch {
			tree = null; // 回退信号不可用 → metrics 走 assembly_degraded
		}

		const mgr = (
			globalThis as {
				__labApi?: {
					getExperimentManager?: () => {
						registerWeakExperiment: (def: unknown) => LabExperimentLike | undefined;
					};
				};
			}
		).__labApi?.getExperimentManager?.();
		if (mgr) {
			const config = readAssemblyConfig(assembler.repoRoot || ctx.cwd);
			try {
				labExp =
					mgr.registerWeakExperiment({
						owner: 'smart-context',
						name: 'assembly-decider',
						contextKey: (c: { model?: { provider?: string; id?: string } }) =>
							`${c.model?.provider ?? 'unknown'}:${c.model?.id ?? 'unknown'}`,
						assignKey: (c: { sessionManager?: { getSessionId?: () => string } }) =>
							c.sessionManager?.getSessionId?.() ?? 'unknown-session',
						arms: config.deciders.map((d) => ({ id: d, label: d })),
						metrics: ASSEMBLY_METRICS,
						strategy: 'stable-hash',
					}) ?? null;
			} catch (err) {
				log.warn('装配实验注册失败 | %s', String(err));
				labExp = null;
			}
		}

		log.info(
			'装配器就绪 | repoRoot=%s models=%s findings=%s promptEditor=%s lab=%s tree=%s',
			assembler.repoRoot,
			assembler.mapping
				? Object.keys(assembler.mapping.models).join(',') || '<none>'
				: '<none>',
			assembler.findings.length,
			hasPromptEditor() ? 'present' : 'absent',
			labExp ? 'on' : 'off',
			tree ? 'on' : 'off',
		);
	});

	pi.on('model_select', async () => {
		assembler.clearHandoff();
	});

	pi.on('input', async (event) => {
		spinStreak = isContinueOnly(event.text) ? spinStreak + 1 : 0;
	});

	pi.on('tool_execution_end', async (event) => {
		toolsTotal += 1;
		if (event.isError) toolsFailed += 1;
	});

	pi.on('session_before_fork', async () => {
		forkCount += 1;
	});

	pi.on('session_tree', async (event) => {
		// 锚点 = 跳转前的 leaf：新 leaf 不在它的祖先链上 ⇒ 用户回退/分叉（pi-session-tree 原语）
		const anchor = (event as { oldLeafId?: string | null }).oldLeafId;
		if (!tree || !anchor) return;
		try {
			rolledBack = tree.detectDiverge(anchor);
		} catch (err) {
			rolledBack = false;
			log.warn('回退检测失败，按「未回退」处理 | %s', String(err));
		}
	});

	pi.on('before_agent_start', async (event, ctx) => {
		const config = readAssemblyConfig(assembler.repoRoot || ctx.cwd);
		if (!config.enabled) return;

		// 任务层只有判定模型能推断（rule 看不到 prompt）；否则这个臂退化成与 rule 完全相同的 A/A
		if (
			config.experiment?.taskLayer &&
			!config.deciders.some((d) => d.startsWith('classifier:')) &&
			!assembler.notified.has('tasklayer-needs-classifier')
		) {
			assembler.notified.add('tasklayer-needs-classifier');
			log.warn(
				'任务层实验臂已开启，但决策器链里没有 classifier —— rule 无法推断任务类型，本臂等同 rule（A/A）',
			);
		}

		// 送达方（prompt-editor）可能已先跑并拉取了本请求的指导 → 复用那次解析，不重复决策
		// （ADR-0129 D4：交接不依赖 handler 注册顺序，也不给同一请求留两条决策记录）
		const pulled = assembler.claimPulled();
		const outcome = pulled ?? (await assembler.resolve(ctx, { config }));
		turnUserEntryId = ctx.sessionManager?.getLeafId?.() ?? null;
		report(ctx, outcome, config);
		await recordFallbackFact(outcome);

		// 交付：prompt-editor 在场时由它拉取；不在场由装配器写 section
		if (outcome.ok && !hasPromptEditor()) {
			const options = event.systemPromptOptions;
			if (options) {
				options.sections = {
					...(options.sections ?? {}),
					model_guidance: outcome.pack.content,
				};
			}
		}

		// 预热：仅在包已确认（handoff 已 armed）且开关打开时，且去重键未命中
		if (!outcome.ok || !config.warmup.enabled) return;
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? 'unknown-session';
		const model = ctx.model ?? { provider: 'unknown', id: 'unknown' };
		const key = warmupKey({
			sessionId,
			provider: model.provider,
			id: model.id,
			packId: outcome.pack.packId,
		});
		if (warmupSeen.has(key)) return;
		let warm = readWarmup({ repoRoot: assembler.repoRoot, mapping: assembler.mapping! });
		if (config.warmup.mode === 'generative') {
			// 生成式是实验臂：失败一律回落静态预热，不阻塞轮次
			try {
				const { getComplete } = await import('../host-ai.js');
				const complete = await getComplete();
				const auth = ctx.model
					? await ctx.modelRegistry?.getApiKeyAndHeaders?.(ctx.model)
					: undefined;
				if (complete && auth?.ok) {
					const branch = ctx.sessionManager?.getBranch?.() ?? [];
					const transcript = branch
						.slice(-12)
						.map((e) => {
							const m = (e as { message?: { role?: string; content?: unknown } })
								.message;
							const text = Array.isArray(m?.content)
								? (m.content as { type?: string; text?: string }[])
										.filter((c) => c.type === 'text' && c.text)
										.map((c) => c.text as string)
										.join('\n')
								: '';
							return text ? `${m?.role ?? '?'}: ${text}` : '';
						})
						.filter(Boolean)
						.join('\n');
					const generated = await generateWarmup({
						complete,
						model: ctx.model,
						apiKey: auth.apiKey,
						// ProviderHeaders 允许 null 值（表示删除该头），complete() 只吃 string
						headers: auth.headers
							? Object.fromEntries(
									Object.entries(auth.headers).filter(
										(e): e is [string, string] => typeof e[1] === 'string',
									),
								)
							: undefined,
						transcript,
						// 生成式预热的用量不进会话消息，但钱是真花的：交给 pi 记入 footer 成本与会话统计
						// （未记账时这段成本只在 provider 账单上看得见，见 ADR-0104 的口径一致性要求）
						onUsage: (u) => {
							try {
								pi.appendUsage({
									kind: 'warmup',
									provider: u.provider ?? model.provider,
									model: u.model ?? model.id,
									usage: u.usage,
									note: 'smart-context generative warmup',
								});
								log.info(
									'生成式预热用量已记账 | %s/%s in=%d out=%d cost=%s',
									u.provider ?? model.provider,
									u.model ?? model.id,
									u.usage.input,
									u.usage.output,
									u.usage.cost?.total,
								);
							} catch (err) {
								log.warn('生成式预热用量记账失败（不影响预热） | %s', String(err));
							}
						},
					});
					if (generated.ok) warm = generated;
				}
			} catch (err) {
				log.warn('生成式预热不可用，回落静态 | %s', String(err));
			}
		}
		if (!warm.ok) {
			log.warn('预热不可用 | %s: %s', warm.failure.kind, warm.failure.detail);
			return;
		}
		return {
			message: {
				customType: WARMUP_ENTRY,
				content: warm.content,
				display: false,
				details: {
					key,
					packId: outcome.pack.packId,
					file: warm.file,
					// 触发型事实挂在自定义消息的 details 上（ADR-0130 D5 / ADR-0107）
					...(await journalDetails({
						kind: 'inject',
						writer: 'smart-context',
						channel: 'event:before_agent_start',
						detail: { packId: outcome.pack.packId, file: warm.file, warmup: true },
					})),
				},
			},
		};
	});

	// 预热去重条目：pi 把返回的 message 落进会话后再记（同一 key 只可能一次）
	pi.on('message_end', async (event, ctx) => {
		const msg = event.message as { customType?: string; details?: { key?: string } };
		if (msg?.customType !== WARMUP_ENTRY || !msg.details?.key) return;
		if (warmupSeen.has(msg.details.key)) return;
		warmupSeen.add(msg.details.key);
		try {
			pi.appendEntry(WARMUP_ENTRY, { key: msg.details.key });
		} catch (err) {
			log.warn('预热去重落盘失败 | %s', String(err));
		}
		void ctx;
	});

	// 采集与上报（ADR-0130 D1：样本单位 = 轮次）
	pi.on('turn_end', async (_event, ctx) => {
		const config = readAssemblyConfig(assembler.repoRoot || ctx.cwd);
		if (!config.enabled) return;
		const last = assembler.last;
		const rec = assembler.records().at(-1);
		// bad_retry：前后两条用户消息比 BM25（一期只采集，不进主指标，ADR-0130 D2）
		let retried: boolean | undefined;
		if (tree && prevUserEntryId && turnUserEntryId && prevUserEntryId !== turnUserEntryId) {
			try {
				retried = (await tree.detectRetry(prevUserEntryId, turnUserEntryId)).isRetry;
			} catch (err) {
				log.warn('重试检测失败，本轮不报 bad_retry | %s', String(err));
			}
		}
		prevUserEntryId = turnUserEntryId;
		turnUserEntryId = null;
		const turn = buildTurnMetrics({
			tools: { total: toolsTotal, failed: toolsFailed },
			spinStreak,
			rollbackAvailable: Boolean(tree),
			rolledBack,
			forkCount,
			guidanceChars: last?.ok ? last.pack.chars : 0,
			fallbackCount:
				Object.values(assembler.failureCounts()).reduce((a, b) => a + b, 0) +
				assembler.fallbackCount(),
			deciderLatencyMs: rec?.latencyMs ?? 0,
			retried,
			applied: Boolean(last?.ok && last.pack.packId !== 'default'),
		});
		toolsTotal = 0;
		toolsFailed = 0;
		rolledBack = false;

		if (labExp && rec && rec.source !== 'pin') {
			try {
				await labExp.record(rec.deciderId, {
					metrics: turn.metrics,
					metadata: {
						effectiveDeciderId: rec.effectiveDeciderId,
						packId: rec.packId,
						complete: turn.complete,
					},
				});
			} catch (err) {
				log.warn('装配指标上报失败 | %s', String(err));
			}
		}

		// 埋点：包变化时一条 inject 事实（非触发型 → appendFact）
		if (rec?.packId && rec.packId !== lastPackId) {
			lastPackId = rec.packId;
			try {
				const journal = await import('@zenone/pi-journal');
				journal.appendFact(
					pi as never,
					journal.makeFact({
						kind: 'inject',
						writer: 'smart-context',
						channel: 'event:before_agent_start',
						detail: {
							packId: rec.packId,
							deciderId: rec.deciderId,
							model: `${rec.model.provider}:${rec.model.id}`,
						},
					}),
				);
			} catch {
				// pi-journal 缺失时静默降级（弱依赖）
			}
		}
	});

	pi.on('turn_start', async (_event, ctx) => {
		if (assembler.notified.has('selfcheck')) return;
		const check = assembler.selfCheck(ctx.getSystemPrompt());
		if (check.ok) return;
		assembler.notified.add('selfcheck');
		ctx.ui.notify(
			`smart-context: 模型指导未送达（pack=${check.packId}）→ 检查 prompt-editor 槽位 · 详情 /smart-context`,
			'warning',
		);
	});

	/** 失败可见 + 状态栏（ADR-0130 D6 / ADR-0127 D4） */
	function report(
		ctx: {
			ui: {
				notify: (m: string, t: 'warning') => void;
				setStatus: (k: string, v?: string) => void;
			};
		},
		outcome: AssemblyOutcome,
		config: { notify: { perClassOnce: boolean }; pin?: string | null },
	): void {
		const failures = assembler.failureCounts();
		if (!outcome.ok) {
			const kind = outcome.failure.kind;
			if (shouldNotify(notifiedFailures, kind, config.notify.perClassOnce)) {
				ctx.ui.notify(failureNotice(kind), 'warning');
			}
		}
		const text = statusText({ outcome, failures, pinned: config.pin ?? null });
		ctx.ui.setStatus('smart-context', text ?? undefined);
	}
}

/** 供面板/命令使用的决策记录读取（从会话历史重建，跨 /reload 有效） */
export function readDecisionRecords(branch: readonly unknown[]): AssemblyRecord[] {
	const out: AssemblyRecord[] = [];
	for (const raw of branch) {
		const entry = raw as { type?: string; customType?: string; data?: unknown };
		if (entry?.type === 'custom' && entry.customType === DECISION_ENTRY && entry.data) {
			out.push(entry.data as AssemblyRecord);
		}
	}
	return out;
}
