/**
 * 装配运行期：解析 → 决策 → 装载 → 交接（ADR-0127 D2 / ADR-0128 D2 / ADR-0129 D4）。
 *
 * 三条硬约束：
 *   ① `pack` 解析必须是 `ctx.model` 的纯函数 —— 不依赖 `model_select` 缓存
 *      （preset 会 `setModel` 硬回滚；会话恢复根本不触发 `model_select`）；
 *   ② 交接按「本次请求」一次性消费：不得用上一请求的结果兜底；
 *   ③ 失败分等级：判不出来回落 default，内容坏了不装。
 */

import { statSync } from 'node:fs';
import { createLogger } from '@zenone/pi-logger';
import { readAssemblyConfig, type AssemblyConfig } from './config.js';
import { createChainRunner, parseDeciderSpec, type DeciderSpec } from './deciders/chain.js';
import { createRuleDecider } from './deciders/rule.js';
import { loadMapping, type Mapping, type MappingFinding, type MappingIO } from './mapping.js';
import { assemblePack } from './pack.js';
import { familyOf, mappingFile, repoRootFor } from './paths.js';
import {
	packMarker,
	type AssemblyInput,
	type AssemblyOutcome,
	type Decider,
	type GuidancePayload,
	type DeciderContext,
	type FailureClass,
} from './types.js';

const log = createLogger('smart-context:assembly');

export const DECISION_ENTRY = 'smart-context:decision';

/** 单环判定超时（外部决策器；rule 是纯计算，不受影响） */
export const DECIDER_DEADLINE_MS = 400;
/** 整体装配预算：超了就当「校验超时」，宁可这一轮不装也不拖慢请求 */
export const TOTAL_BUDGET_MS = 500;

/** 面板与自检共用的决策记录（可从会话历史重建） */
export interface AssemblyRecord {
	ts: string;
	model: { provider: string; id: string };
	family: string;
	source: 'auto' | 'pin';
	packId?: string;
	label?: string;
	chars?: number;
	files?: string[];
	deciderId: string;
	effectiveDeciderId?: string;
	confidence?: number;
	latencyMs: number;
	failure?: { kind: string; detail: string };
}

export interface AssemblerOptions {
	/** 外部注册的决策器（adapter） */
	adapters?: Map<string, Decider>;
	/** 附加决策器解析器（classifier 由 ticket 03 注入） */
	extraResolver?: (spec: DeciderSpec) => Decider | null;
	now?: () => number;
	/** 测试注入：固定仓库根（跳过 git 推导） */
	root?: string;
	/** 测试注入：mapping 的 IO（默认 node fs） */
	io?: MappingIO;
}

/** 只依赖 `appendEntry`：装配器不需要整个 ExtensionAPI，窄依赖也更好测 */
export interface DecisionSink {
	appendEntry(customType: string, data?: unknown): void;
}

export function createAssembler(pi: DecisionSink, options: AssemblerOptions = {}) {
	const now = options.now ?? Date.now;
	const adapters = options.adapters ?? new Map<string, Decider>();
	const rule = createRuleDecider();

	const runChain = createChainRunner({
		now,
		resolve: (spec) => {
			if (spec.kind === 'rule') return rule;
			if (spec.kind === 'adapter') return adapters.get(spec.id) ?? null;
			return options.extraResolver?.(spec) ?? null;
		},
	});

	let repoRoot = '';
	let mapping: Mapping | null = null;
	let findings: MappingFinding[] = [];
	let stamp = '';
	const records: AssemblyRecord[] = [];
	/** 成功但回落到 default 的次数（ADR-0128 D4：不通知，但要计数） */
	let fallbacks = 0;
	/** 配置里指向了未注册/非法决策器的次数（配置故障，不是判定失败） */
	const unregistered: Record<string, number> = {};
	/** 本请求待交接的载荷（一次性） */
	let handoff: { provider: string; id: string; payload: GuidancePayload } | null = null;
	/** 最近一次解析结果（自检与面板用） */
	let last: AssemblyOutcome | null = null;
	const notified = new Set<string>();

	/** 仓库根按 cwd 缓存：`repoRootFor` 会 spawn 一次 `git rev-parse`，不能每轮都付 */
	let rootCwd = '';
	let rootResolved: string | null = null;
	let loadedOnce = false;

	function ensureLoaded(cwd: string): void {
		if (options.root) {
			rootResolved = options.root;
		} else if (rootCwd !== cwd || !rootResolved) {
			rootCwd = cwd;
			rootResolved = repoRootFor(cwd);
		}
		const root = rootResolved;
		repoRoot = root;

		// 缓存键 = mapping.json 的 mtime+size：文件没变就不重读（避免每轮遍历目录 + 读全部引用文件）。
		// 注意它只覆盖「声明」；指导正文/引用文件由 `assemblePack` 在装载时现读，仍然即时生效。
		// 只有「新增/删除被引用的文件」这类纯声明外变更要等 mapping.json 变动才被重新校验——
		// 那种情况 `assemblePack` 自己会以 `dangling-ref` 失败，不会静默装上半个包。
		let fileStamp = 'absent';
		try {
			const st = statSync(mappingFile(root));
			fileStamp = `${st.mtimeMs}:${st.size}`;
		} catch {
			fileStamp = 'absent';
		}
		const nextStamp = `${root}:${fileStamp}`;
		if (nextStamp === stamp && loadedOnce) return;
		stamp = nextStamp;
		loadedOnce = true;
		const loaded = loadMapping(root, options.io);
		mapping = loaded.mapping;
		findings = loaded.findings;
		if (findings.length > 0) {
			log.warn(
				'mapping 校验未通过 | %s',
				findings.map((f) => `${f.kind}:${f.detail}`).join('; '),
			);
		}
	}

	function buildInput(
		model: { provider: string; id: string },
		task?: string | null,
	): AssemblyInput {
		return { model, family: familyOf(model.id), task: task ?? null };
	}

	/**
	 * 解析当前请求该装哪个包。纯函数 + 一次性交接副作用：
	 * 成功时把载荷挂到 handoff 上，由送达方 `takeGuidance()` 消费。
	 */
	async function resolve(
		ctx: {
			cwd: string;
			model?: { provider: string; id: string };
		},
		opts: { config?: AssemblyConfig; task?: string | null } = {},
	): Promise<AssemblyOutcome> {
		ensureLoaded(ctx.cwd);
		const config = opts.config ?? readAssemblyConfig(repoRoot || ctx.cwd);
		const model = ctx.model ?? { provider: 'unknown', id: 'unknown' };
		const input = buildInput(model, opts.task);
		const started = now();

		handoff = null;

		if (!config.enabled) {
			const outcome: AssemblyOutcome = {
				ok: false,
				failure: { kind: 'no-mapping', detail: '装配已关闭' },
				latencyMs: 0,
				failedOver: [],
			};
			last = outcome;
			return outcome;
		}

		// `orphan` 只是「仓库里有没被引用的 md」，属 lint 层（ADR-0129 D3 三检之一），
		// 不该让一个草稿文件把所有人的装配打断 —— 只留痕，不阻断。
		for (const f of findings.filter((x) => x.kind === 'orphan')) {
			if (!notified.has(`orphan:${f.detail}`)) {
				notified.add(`orphan:${f.detail}`);
				log.warn('指导文件未被引用（不阻断装配）| %s', f.detail);
			}
		}

		// 没有 mapping（文件不存在 / 解析失败）→ `no-mapping`（ADR-0129 D1）。
		// 必须与「内容坏了」分开：前者是「没有声明」，后者是「声明坏了」。
		if (!mapping) {
			const outcome: AssemblyOutcome = {
				ok: false,
				failure: {
					kind: 'no-mapping',
					detail: findings.map((f) => f.detail).join('; ') || '缺少 mapping.json',
				},
				latencyMs: now() - started,
				failedOver: [],
			};
			last = outcome;
			record(outcome, input, 'auto');
			return outcome;
		}

		// 内容坏了：mapping 本身不可用 → 不装配（不回落 default，避免掩盖坏配置）
		const contentFindings = findings.filter(
			(f) => f.kind !== 'no-mapping' && f.kind !== 'orphan',
		);
		if (contentFindings.length > 0) {
			// contentFindings 已排除 'orphan'（lint 层），此处只剩真正的 FailureClass
			const kind = contentFindings[0].kind as FailureClass;
			const outcome: AssemblyOutcome = {
				ok: false,
				failure: { kind, detail: findings.map((f) => f.detail).join('; ') },
				latencyMs: now() - started,
				failedOver: [],
			};
			last = outcome;
			record(outcome, input, 'auto');
			return outcome;
		}

		const deciderCtx: DeciderContext = {
			families: Object.keys(mapping.models),
			deadlineMs: DECIDER_DEADLINE_MS,
			// registry 是判定模型的唯一来源（ADR-0128 背景：四条原生通道 + 自定义 api）
			modelRegistry: (ctx as { modelRegistry?: unknown }).modelRegistry,
			tasks: config.experiment?.taskLayer ? Object.keys(mapping.tasks) : [],
		};

		// 配置里点了不存在的决策器：计数 + 一次性告警（否则它会静默从链上消失）
		for (const spec of config.deciders) {
			const parsed = parseDeciderSpec(spec);
			const known =
				parsed.kind === 'rule' ||
				parsed.kind === 'classifier' ||
				(parsed.kind === 'adapter' && adapters.has(parsed.id));
			if (known) continue;
			unregistered[spec] = (unregistered[spec] ?? 0) + 1;
			if (!notified.has(`unregistered:${spec}`)) {
				notified.add(`unregistered:${spec}`);
				log.warn('配置里的决策器未注册，已被跳过 | %s', spec);
			}
		}

		// pin 绕过决策器（ADR-0130 D3：pin 轮次只记诊断）
		if (config.pin) {
			const pinned = assemblePack({
				repoRoot,
				mapping,
				decision: { packId: config.pin, reason: '手动 pin' },
				task: opts.task,
			});
			// pin 指向的包已不存在：`assemblePack` 会回落 default，但「用户钉的那份没了」
			// 属「引用的指导包已失效」，必须显式失败而不是静默换成 default
			const pinnedGone =
				config.pin !== 'default' &&
				(!pinned.ok || pinned.pack.packId === 'default') &&
				!mapping.models[config.pin.replace(/^model\//, '')];
			if (pinnedGone) {
				const stale: AssemblyOutcome = {
					ok: false,
					failure: { kind: 'stale-ref', detail: `pin 指向的包已不存在：${config.pin}` },
					deciderId: 'pin',
					latencyMs: now() - started,
					failedOver: [],
				};
				last = stale;
				record(stale, input, 'pin');
				return stale;
			}
			const outcome: AssemblyOutcome = pinned.ok
				? {
						ok: true,
						pack: pinned.pack,
						decision: { packId: pinned.pack.packId, reason: '手动 pin' },
						deciderId: 'pin',
						effectiveDeciderId: 'pin',
						latencyMs: now() - started,
						failedOver: [],
					}
				: {
						ok: false,
						failure: pinned.failure,
						deciderId: 'pin',
						latencyMs: now() - started,
						failedOver: [],
					};
			last = outcome;
			record(outcome, input, 'pin');
			armHandoff(outcome, model);
			return outcome;
		}

		// 链尾必须是纯本地 `rule`（ADR-0128 D2）：不合法时点名告警，生效链回退内置单环 rule。
		// 不 fail-fast（ADR-0069 D6），但也不能静默换链——面板「配置」会显示这条降级。
		// 配置被手写成 `deciders: null` 时也不能让整轮崩掉（ADR-0069 D6）
		const deciders = Array.isArray(config.deciders) ? config.deciders : [];
		const tail = deciders.at(-1);
		const chainValid =
			deciders.length > 0 && Boolean(tail) && parseDeciderSpec(tail!).kind === 'rule';
		chainFallback = !chainValid;
		if (!chainValid && !notified.has('chain-invalid')) {
			notified.add('chain-invalid');
			log.warn(
				'降级链非法（链尾必须是 rule）：%s → 已回退内置单环 rule',
				deciders.join(' → ') || '<空>',
			);
		}

		const chain = await runChain({
			specs: chainValid ? deciders : ['rule'],
			input,
			ctx: deciderCtx,
		});
		if (!chain.decision) {
			const outcome: AssemblyOutcome = {
				ok: false,
				failure: {
					kind: chain.timedOut ? 'validation-timeout' : 'decider-unavailable',
					detail: chain.timedOut ? '判定超时且无兜底产出' : '降级链无决策器产出',
				},
				deciderId: chain.deciderId,
				latencyMs: now() - started,
				failedOver: chain.failedOver,
			};
			last = outcome;
			record(outcome, input, 'auto');
			return outcome;
		}

		// 整体预算（ADR-0128 D2）：判完了但已超出预算 → 宁可这一轮不装，也不拖慢请求
		if (now() - started > TOTAL_BUDGET_MS) {
			const outcome: AssemblyOutcome = {
				ok: false,
				failure: {
					kind: 'validation-timeout',
					detail: `装配耗时 ${now() - started}ms 超出预算 ${TOTAL_BUDGET_MS}ms`,
				},
				deciderId: chain.deciderId,
				effectiveDeciderId: chain.effectiveDeciderId,
				latencyMs: now() - started,
				failedOver: chain.failedOver,
			};
			last = outcome;
			record(outcome, input, 'auto');
			return outcome;
		}

		const assembled = assemblePack({
			repoRoot,
			mapping,
			decision: chain.decision,
			task: chain.decision.task ?? opts.task,
		});

		const outcome: AssemblyOutcome = assembled.ok
			? {
					ok: true,
					pack: assembled.pack,
					decision: chain.decision,
					deciderId: chain.deciderId,
					effectiveDeciderId: chain.effectiveDeciderId ?? chain.deciderId,
					latencyMs: now() - started,
					failedOver: chain.failedOver,
				}
			: {
					ok: false,
					failure: assembled.failure,
					deciderId: chain.deciderId,
					effectiveDeciderId: chain.effectiveDeciderId,
					latencyMs: now() - started,
					failedOver: chain.failedOver,
				};

		last = outcome;
		record(outcome, input, 'auto');
		armHandoff(outcome, model);
		return outcome;
	}

	function armHandoff(outcome: AssemblyOutcome, model: { provider: string; id: string }): void {
		if (!outcome.ok) return;
		handoff = {
			provider: model.provider,
			id: model.id,
			payload: {
				packId: outcome.pack.packId,
				label: outcome.pack.label,
				content: outcome.pack.content,
			},
		};
	}

	function record(outcome: AssemblyOutcome, input: AssemblyInput, source: 'auto' | 'pin'): void {
		const rec: AssemblyRecord = {
			ts: new Date(now()).toISOString(),
			model: input.model,
			family: input.family,
			source,
			deciderId: outcome.deciderId ?? 'rule',
			effectiveDeciderId: outcome.effectiveDeciderId,
			latencyMs: outcome.latencyMs,
			...(outcome.ok
				? {
						packId: outcome.pack.packId,
						label: outcome.pack.label,
						chars: outcome.pack.chars,
						files: outcome.pack.files,
						confidence: outcome.decision.confidence,
					}
				: { failure: { kind: outcome.failure.kind, detail: outcome.failure.detail } }),
		};
		// 可观测：每次决策留一行（e2e 与排障都靠它分辨「装了什么、谁决定的」）
		if (rec.failure) {
			log.info(
				'决策 | source=%s decider=%s effective=%s failure=%s',
				rec.source,
				rec.deciderId,
				rec.effectiveDeciderId ?? '-',
				rec.failure.kind,
			);
		} else {
			log.info(
				'决策 | source=%s decider=%s effective=%s pack=%s chars=%s files=%s',
				rec.source,
				rec.deciderId,
				rec.effectiveDeciderId ?? '-',
				rec.packId,
				rec.chars,
				(rec.files ?? []).join('+'),
			);
		}
		if (!rec.failure && rec.packId === 'default' && rec.source === 'auto') fallbacks += 1;
		records.push(rec);
		if (records.length > 50) records.splice(0, records.length - 50);
		try {
			pi.appendEntry(DECISION_ENTRY, rec);
		} catch (err) {
			log.warn('决策记录落盘失败 | %s', String(err));
		}
	}

	/**
	 * 送达方（prompt-editor 或装配器自己）按本次请求取载荷。
	 * 一次性消费：第二次调用返回 null —— 这就是「不得用上一请求结果兜底」。
	 */
	/** 链尾不是 rule 而被回退成内置单环 rule（面板「配置」条目显示） */
	let chainFallback = false;
	/** 本请求是否已由送达方拉取触发过解析（避免同一请求解析两次） */
	let pulledThisRequest = false;

	/**
	 * 送达方拉取本次请求的指导（ADR-0129 D4「不依赖 handler 注册顺序」的落脚点）。
	 *
	 * 两种顺序都正确：装配器先跑 → 交接已挂好，这里一次性取走；
	 * prompt-editor 先跑 → 这里就地触发本请求的解析，再取走（只解析一次）。
	 */
	async function pullGuidance(request: {
		provider: string;
		id: string;
	}): Promise<GuidancePayload | null> {
		const ready = takeGuidance(request);
		if (ready) return ready;
		pulledThisRequest = true;
		try {
			await resolve({ cwd: repoRoot || process.cwd(), model: request });
		} catch (err) {
			// 解析崩了：撤销「已算过」的标记，让装配器自己的 handler 正常再跑一次
			pulledThisRequest = false;
			log.warn('拉取式装配失败 | %s', String(err));
			return null;
		}
		return takeGuidance(request);
	}

	/** 本请求的解析是否已由拉取方完成；是则返回那次结果，调用方不必重复解析 */
	function claimPulled(): AssemblyOutcome | null {
		if (!pulledThisRequest) return null;
		pulledThisRequest = false;
		return last;
	}

	function takeGuidance(request?: { provider: string; id: string }): GuidancePayload | null {
		if (!handoff) return null;
		if (request && (handoff.provider !== request.provider || handoff.id !== request.id))
			return null;
		const payload = handoff.payload;
		handoff = null;
		return payload;
	}

	/** 模型变化时显式作废上一请求的交接（不得用旧结果兜底） */
	function clearHandoff(): void {
		handoff = null;
	}

	/** 自检口径：本请求是否应送达、以及 system prompt 里是否有标记（ADR-0129 D4） */
	function selfCheck(prompt: string): { ok: true } | { ok: false; packId: string } {
		if (!last || !last.ok) return { ok: true };
		const packId = last.pack.packId;
		return prompt.includes(packMarker(packId)) ? { ok: true } : { ok: false, packId };
	}

	return {
		get repoRoot() {
			return repoRoot;
		},
		get mapping() {
			return mapping;
		},
		get findings() {
			return findings;
		},
		get last() {
			return last;
		},
		/** 链尾非法 → 已回退内置单环 rule */
		get chainFallback() {
			return chainFallback;
		},
		records: () => records.slice(),
		/** `session_start` 用会话历史重建记录（`/reload` 后内存清空，ADR-0127 坑 #8） */
		hydrate(restored: readonly AssemblyRecord[]): void {
			if (restored.length === 0) return;
			records.splice(0, records.length, ...restored.slice(-50));
		},
		notified,
		ensureLoaded,
		resolve,
		pullGuidance,
		claimPulled,
		takeGuidance,
		clearHandoff,
		selfCheck,
		/** 错误类别计数（面板与 notify 用） */
		failureCounts(): Record<string, number> {
			const counts: Record<string, number> = {};
			for (const r of records) {
				if (r.failure) counts[r.failure.kind] = (counts[r.failure.kind] ?? 0) + 1;
			}
			const unregisteredTotal = Object.values(unregistered).reduce((a, b) => a + b, 0);
			if (unregisteredTotal > 0) {
				counts['decider-unavailable'] =
					(counts['decider-unavailable'] ?? 0) + unregisteredTotal;
			}
			return counts;
		},
		/** 成功但回落 default 的次数（护栏指标 assembly_fallback 的一半口径） */
		fallbackCount: () => fallbacks,
	};
}

export type Assembler = ReturnType<typeof createAssembler>;
