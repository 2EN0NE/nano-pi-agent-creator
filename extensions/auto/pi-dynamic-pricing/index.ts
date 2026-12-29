/**
 * 动态定价（`/pricing`）—— 按可编辑规则修正会话成本。
 *
 * 官方按量价里带时间维度（峰谷）的厂商目前只有 DeepSeek，但它只是一条**数据**：
 * 插件本身不认识任何厂商，只认规则表（`time-window` / `date-range` / `always`）。
 *
 * 做法：`models.json` 登记原价，命中规则时把这条消息的 `usage.cost` 各分项按 `factor`
 * 缩放、`total` 由分项之和重算并返回替换 —— pi 会把替换后的消息落盘，footer / `/session`
 * 与各分析插件都吃折后值（决策与边界见 ADR-0150）。
 *
 * 可观测：
 *   - 每次**改写**经 pi-logger 落一行，含 `rule=<id>` 与各分项前→后
 *   - 未命中（含 `time-window` 落在窗口内的高峰）不落盘，只在 `/pricing` 里计入「未命中」
 *     计数（高峰的可见性由面板的「当前判定」承担，ADR-0150 D9）
 *   - `/pricing` 面板显示当前判定、本会话计数与规则表，并可在面板内编辑
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { showConfirmDestructive } from '@zenone/pi-selector';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import {
	addRule,
	addRuleSpec,
	deleteRule,
	editRule,
	editRuleField,
	toggleRule,
	type DialogUI,
} from './actions.js';
import { PRICING_COMMAND_HELP, PRICING_HELP_COMMANDS, parsePricingArgs } from './command-args.js';
import { compileFromConfig, createPricingStore, disabledByEnv } from './config.js';
import { crossWindow, judge, localStamp, zoneStamp, type Verdict } from './judge.js';
import {
	PricingPanel,
	ruleStateLabel,
	type PricingCounters,
	type PricingView,
	type RuleRow,
	type Styler,
} from './panel.js';
import {
	BUILTIN_RULES,
	DEFAULT_TIME_ZONE,
	NO_ID,
	type CompiledRule,
	type CompileProblem,
	type RuleSpec,
} from './rules.js';
import { scaleCost } from './scale.js';

const logger = createLogger('pi-dynamic-pricing');

interface CostFields {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
	[key: string]: unknown;
}

interface AssistantLike {
	role: string;
	model?: string;
	provider?: string;
	responseId?: string;
	timestamp?: number;
	/** 请求从开始到结束的毫秒数；legacy / deferred 消息可能缺失（ADR-0150 D13 不据此猜测） */
	durationMs?: number;
	usage?: { totalTokens?: number; cost?: CostFields; [key: string]: unknown };
}

const PART_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

export default function (pi: ExtensionAPI) {
	const store = createPricingStore();
	const counters: PricingCounters = { rewritten: 0, missed: 0, crossed: 0 };
	let lastCross: string | null = null;
	const handled = new Set<string>();
	const warned = new Set<string>();
	let lastSubject: { model: string; provider?: string } | null = null;

	const enabled = (): boolean => store.get().enabled !== false && !disabledByEnv();

	/** 编译规则表；坏规则每次运行只 warn 一次（D8 fail-open，不刷屏） */
	function compiledRules(): { rules: CompiledRule[]; problems: CompileProblem[] } {
		const { rules, problems } = compileFromConfig(store.get());
		for (const problem of problems) {
			const key = `${problem.id}:${problem.message}`;
			if (warned.has(key)) continue;
			warned.add(key);
			logger.warn(`规则被跳过 id=${problem.id} 原因=${problem.message}`);
		}
		return { rules, problems };
	}

	function rowsOf(
		config: ReturnType<typeof store.get>,
		problems: readonly CompileProblem[],
	): RuleRow[] {
		const disabled = new Set(config.disabled ?? []);
		const specs: Array<{ spec: unknown; builtin: boolean; listIndex: number }> = [
			...BUILTIN_RULES.map((spec, listIndex) => ({ spec, builtin: true, listIndex })),
			...(Array.isArray(config.rules) ? config.rules : []).map((spec, listIndex) => ({
				spec,
				builtin: false,
				listIndex,
			})),
		];
		// 按「哪一份清单的第几行」定位，而不是按 id：同一 id 出现两次时，id 集合会把
		// 真正生效的第一条也标成「配置有误」
		const broken = new Set(
			problems.map((problem) => `${problem.builtin ? 'b' : 'c'}:${problem.listIndex}`),
		);
		return specs.map(({ spec, builtin, listIndex }) => {
			// 配置是手写 JSON：`spec` / `spec.match` 可能整个缺失。这里必须自带兜底，
			// 否则首屏渲染就抛错——而「配置有误」恰恰是最需要显示出来的那种行（D8）
			const rule = (spec ?? {}) as Partial<RuleSpec> & { match?: unknown };
			const match = (rule.match ?? {}) as { model?: unknown; provider?: unknown };
			const id = typeof rule.id === 'string' && rule.id.trim() !== '' ? rule.id : NO_ID;
			const model = typeof match.model === 'string' ? match.model : '(缺失)';
			const provider = typeof match.provider === 'string' ? match.provider : '';
			return {
				id,
				builtin,
				factor: typeof rule.factor === 'number' ? rule.factor : 0,
				match: `/${model}/${provider ? ` @${provider}` : ''}`,
				disabled: disabled.has(id),
				// 编译失败的规则配了也不会生效——列出来但必须标清楚，别让「已启用」说谎
				broken: broken.has(`${builtin ? 'b' : 'c'}:${listIndex}`),
			};
		});
	}

	function verdictLabel(verdict: Verdict): { label: string; detail: string } {
		if (!verdict.matched) return { label: '未命中任何规则', detail: '' };
		if (verdict.factor === 1)
			return { label: '原价 ×1', detail: `${verdict.ruleId} · ${verdict.reason}` };
		return {
			label: `折后 ×${verdict.factor}`,
			detail: `${verdict.ruleId} · ${verdict.reason}`,
		};
	}

	function view(nowMs = Date.now()): PricingView {
		const config = store.get();
		const { rules, problems } = compiledRules();
		// 没有会话消息时不造假主体：用首条规则的正则源码算判定会显示一个与任何真实模型无关的结论
		const verdict = lastSubject ? judge(nowMs, lastSubject, rules) : null;
		let label = '尚无消息';
		let detail = '收到第一条消息后才有判定';
		if (verdict) {
			const resolved = verdictLabel(verdict);
			label = resolved.label;
			detail = resolved.detail;
		}
		return {
			// 表头时钟跟判定走：规则写了 `timeZone: 'UTC'` 时不能一边显示上海时间、一边按 UTC 判
			local: verdict?.matched
				? verdict.local
				: localStamp(zoneStamp(nowMs, DEFAULT_TIME_ZONE), DEFAULT_TIME_ZONE),
			verdict: label,
			detail,
			counters: { ...counters },
			lastCross: lastCross ?? undefined,
			rules: rowsOf(config, problems),
			configPath: store.getPaths().userFile,
		};
	}

	function textReport(): string {
		const current = view();
		const lines = [
			`开关: ${enabled() ? '启用' : disabledByEnv() ? '已关闭 (PI_DYNAMIC_PRICING)' : '已关闭 (配置 enabled=false)'}`,
			`当前: ${current.local}`,
			`判定: ${current.verdict}${current.detail ? ` — ${current.detail}` : ''}`,
			`计数: 改写 ${current.counters.rewritten} / 未命中 ${current.counters.missed} / 跨时段 ${current.counters.crossed}${current.lastCross ? ` · 跨时段 ${current.lastCross}（按开始时刻计）` : ''}`,
			'',
			'规则:',
			...(current.rules.length === 0
				? ['  （没有规则）']
				: current.rules.map(
						(row) =>
							`  ${row.builtin ? '[内置]' : '[自定义]'} ${row.id}  ${row.match}  ×${row.factor}  ${ruleStateLabel(row)}`,
					)),
			'',
			`配置: ${current.configPath}`,
			`日志: pi-logger 的 pi-dynamic-pricing_<YYYYMMDD>.log（默认 <cwd>/.pi/logs/）`,
		];
		return lines.join('\n');
	}

	pi.on('message_end', async (event, ctx) => {
		if (!enabled()) return;
		// SAFETY: pi 的 AssistantMessage 在类型层把 model/usage 声明为可选的具体类型；
		// 这里只读 `role/model/provider/responseId/timestamp/usage.cost`，缺失时各分支自行返回。
		const message = event.message as unknown as AssistantLike;
		if (message.role !== 'assistant') return;

		const model = String(message.model ?? '');
		const provider = message.provider;
		const usage = message.usage;
		const cost = usage?.cost;
		if (!cost || typeof cost.total !== 'number') {
			// D8：cost 缺失同样按「不干预 + 一次 warn」；否则用户只会看到「插件没生效」
			if (!warned.has('usage.cost')) {
				warned.add('usage.cost');
				logger.warn(
					`消息缺 usage.cost，未参与折算 model=${model || '-'} provider=${provider ?? '-'}`,
				);
			}
			return;
		}

		// 重试 / attempt 恢复可能对同一响应重复触发 message_end，折两次就错
		const signature = `${provider ?? ''}|${model}|${message.responseId ?? ''}|${message.timestamp ?? ''}|${usage?.totalTokens ?? ''}`;
		if (handled.has(signature)) return;
		// FIFO 保留最近 500 条：满了淘汰最旧一条（`clear()` 会把刚处理过的签名也忘掉，ADR-0150 D7）
		if (handled.size >= 500) {
			const oldest = handled.values().next().value;
			if (oldest !== undefined) handled.delete(oldest);
		}
		handled.add(signature);

		lastSubject = { model, provider };

		// 判定时点 = 请求发出时刻（message.timestamp）；缺失才回落到当前时刻
		const startedAt = typeof message.timestamp === 'number' ? message.timestamp : Date.now();
		const rules = compiledRules().rules;
		const verdict = judge(startedAt, { model, provider }, rules);

		// 跨时段（ADR-0150 D13）：同一条规则表在起止两端各判一次，两端 factor 不同才提醒。
		// 状态行不累积：跨时段就写，其余消息一律清掉。「不判定」（durationMs 缺失）≠「不清除」——
		// 清除不需要判定，留着上一条的摘要把别人的计价解释挂在最新一条消息上。
		const cross = crossWindow(startedAt, message.durationMs, { model, provider }, rules);
		if (cross) {
			counters.crossed += 1;
			lastCross = cross.summary;
			ctx.ui?.setStatus('pi-dynamic-pricing', `| 跨时段 ${cross.summary}（按开始时刻计）`);
		} else {
			ctx.ui?.setStatus('pi-dynamic-pricing', undefined);
		}

		// 高峰（factor=1）按 D3/D9 属**未命中**：不落盘，只计内存（否则每一条高峰消息都刷一行）。
		// 零价目（目录里没有价格的模型、faux provider）×factor 前后都是 0：那不是改写，
		// 落一行 `input=0->0` 只会刷屏并把「改写 M」计数撑成假的。
		const zeroCost = cost.total === 0;
		if (!verdict.matched || verdict.factor === 1 || zeroCost) {
			counters.missed += 1;
			return;
		}

		const scaled = scaleCost(cost, verdict.factor);
		counters.rewritten += 1;
		const parts = PART_KEYS.map(
			(key) => `${key}=${String(cost[key])}->${String(scaled[key])}`,
		).join(' ');
		logger.info(
			`rule=${verdict.ruleId} kind=${verdict.kind} factor=${verdict.factor} reason=${verdict.reason} at=${verdict.local} model=${model} provider=${provider ?? '-'}${cross ? ' cross=1' : ''} ${parts} total=${cost.total}->${String(scaled.total)}`,
		);

		return { message: { ...message, usage: { ...usage, cost: scaled } } as never };
	});

	pi.registerCommand('pricing', {
		description: '查看动态定价规则与当前判定（/pricing help 查看带参命令）',
		handler: async (rawArgs, ctx) => {
			// SAFETY: ExtensionUIContext 与 DialogUI 同形（input/select/notify），确认框另接
			// `showConfirmDestructive`；收窄成 DialogUI 只让 actions.ts 不依赖 pi 的类型。
			const ui: DialogUI = {
				input: (title, placeholder) => ctx.ui.input(title, placeholder),
				select: (title, options) => ctx.ui.select(title, options),
				notify: (message, type) => ctx.ui.notify(message, type),
				// 不可逆动作必须走 selector 的闸门：无人值守/未表态一律取消（ADR-0150 D10）
				confirmDestructive: (title, message) => {
					if (!ctx.hasUI) {
						// 无 UI（headless/rpc）弹不出确认框：明确告知已取消，不能静默什么都不做
						ctx.ui.notify('非交互环境无法弹出确认框，已取消本次删除', 'warning');
						return Promise.resolve(false);
					}
					return showConfirmDestructive(ctx, title, message, { noAgentDefault: false });
				},
			};
			const deps = { ui, store };

			const args = rawArgs.trim();
			if (args !== '') {
				const parsed = parsePricingArgs(args);
				if (parsed.kind === 'help') {
					ctx.ui.notify(PRICING_COMMAND_HELP, 'info');
					return;
				}
				if (parsed.kind === 'error') {
					ctx.ui.notify(`操作失败：${parsed.message}`, 'error');
					return;
				}
				// 命令边界：与面板 onError 同口径（落日志 + 可见错误），不让坏配置的异常只进 pi 通用错误通道
				try {
					if (parsed.kind === 'add') {
						await addRuleSpec(deps, parsed.rule);
						return;
					}
					const row = view().rules.find((candidate) => candidate.id === parsed.id);
					if (!row) {
						ctx.ui.notify(`找不到规则 ${parsed.id}`, 'error');
						return;
					}
					if (parsed.kind === 'toggle') {
						await toggleRule(deps, row);
					} else if (parsed.kind === 'delete') {
						await deleteRule(deps, row);
					} else if (parsed.kind === 'edit') {
						await editRuleField(deps, row, parsed.field, parsed.value);
					}
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					logger.error(`命令执行失败：${reason}`);
					ctx.ui.notify(`操作失败：${reason}`, 'error');
				}
				return;
			}

			if (ctx.mode !== 'tui' || !ctx.hasUI) {
				ctx.ui.notify(textReport(), 'info');
				return;
			}

			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				const styler: Styler = {
					accent: (text) => theme.fg('accent', text),
					dim: (text) => theme.fg('dim', text),
					muted: (text) => theme.fg('muted', text),
					bold: (text: string) => theme.bold(text),
				};
				const panel = new PricingPanel({
					view: () => view(),
					onEdit: (row) => editRule(deps, row),
					onToggle: (row) => toggleRule(deps, row),
					onDelete: (row) => deleteRule(deps, row),
					onAdd: () => addRule(deps),
					onClose: () => done(),
					// 行数上限让面板把规则收成可视窗口，而不是把表头顶出屏幕
					maxRows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					// 面板动作失败的唯一出口：落一行日志 + 弹一条可见错误，不让异常冒到事件循环
					onError: (error) => {
						const reason = error instanceof Error ? error.message : String(error);
						logger.error(`面板动作失败：${reason}`);
						deps.ui.notify(`操作失败：${reason}`, 'error');
					},
					styler,
				});
				// `?` 帮助的接线交给 helper（ADR-0150 D10：不自造），命令表就是面板的全部编辑动作
				return withPluginHelp(panel, {
					commands: PRICING_HELP_COMMANDS,
					title: 'pi-dynamic-pricing',
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (text) => theme.fg('accent', text),
					hintStyle: (text) => theme.fg('muted', text),
					// 帮助层要读写主输入草稿并确认回填，直接给 ctx.ui
					ui: ctx.ui,
					close: () => done(),
				});
			});
		},
	});
}
