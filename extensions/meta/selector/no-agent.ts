/**
 * Agent 免确认模式（`--no-agent-confirm`，ADR-0161）
 *
 * 单段生效：状态只有三态 `off`（未带 flag）/ `on`（带 flag 且未 suspended）/
 * `suspended`（人工临时关闭）。**没有任何插件能开启或关闭它**——`arm()` 与占用计数
 * 已退役（ADR-0161 D2），人工介入只有 `/no-agent off|on`。
 *
 * 「不挂起」这个不变量由 `installUiFunnel`（就地改写共享 `ctx.ui`）保证，
 * 本模块只负责状态、计数、日志与命令；放行语义由调用点声明的 `noAgentDefault` 决定。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { installUiFunnel, type FunnelKind } from './ui-funnel.js';

const log = createLogger('no-agent');

/** 启动 flag：授予「本机允许免确认」 */
export const NO_AGENT_FLAG = 'no-agent-confirm';
/** 状态栏 key（文本以 `|` 开头，见 TUI 设计约定） */
export const NO_AGENT_STATUS_KEY = 'no-agent';

export type NoAgentMode = 'off' | 'on' | 'suspended';

export interface NoAgentStatus {
	license: boolean;
	suspended: boolean;
	mode: NoAgentMode;
	/** 本会话收口降级次数（跳过的对话框） */
	skipped: number;
	/** 本会话「生效期仍有对话框真的弹出」次数（收口失效或漏挂的证据） */
	escapes: number;
	lastEscape?: { kind: string; title?: string };
}

interface NoAgentState {
	license: boolean;
	suspended: boolean;
	skipped: number;
	escapes: number;
	lastEscape?: { kind: string; title?: string };
	/** 最近一次 session_start 的 ctx，仅用于刷状态栏 */
	ctx?: ExtensionContext;
	/** 注册 flag 的 pi 实例：回读许可，消除 handler 加载顺序依赖 */
	pi?: ExtensionAPI;
	/** 回读许可已失败过（只留第一条 warn，避免每次 UI 调用刷日志） */
	licenseReadFailed?: boolean;
}

const STATE_KEY = '__piNoAgentConfirmState';

/**
 * 状态挂在 `globalThis` 而非模块闭包：部署形态可能让「扩展入口」与
 * `node_modules/@zenone/pi-selector` 解析到**不同 realpath**（复制而非软链，e2e 沙箱即如此），
 * 模块级状态会分裂成两份 → 命令改了状态但判据读不到，模式静默失效。
 */
function state(): NoAgentState {
	// SAFETY: 该 globalThis 槽位由本模块唯一读写，形状由 NoAgentState 约束
	const holder = globalThis as unknown as Record<string, NoAgentState | undefined>;
	holder[STATE_KEY] ??= {
		license: false,
		suspended: false,
		skipped: 0,
		escapes: 0,
	};
	return holder[STATE_KEY] as NoAgentState;
}

/**
 * 回读许可：`getFlag` 只有 argv 解析完才可靠，而 argv 解析发生在扩展**加载之后**——
 * 工厂期那次读取拿不到真值，因此任何使用点都必须回读。
 *
 * **这是收口热路径上的边界**：`isEnabled()` 每次 UI 调用与每次 `isAttended()` 都会进这里，
 * 而 pi 的 `getFlag` 第一行是 `assertActive()`——runner `invalidate()`（`/reload`、会话替换）
 * 之后会抛。让异常冒出去会把「降级为取消」变成「所有对话框与工具拦截一起抛错」。
 *
 * 因此失败时**不回退成猜测值**，而是沿用最后一次成功回读的结果：许可只由启动 flag 授予，
 * 运行期没有任何通道能改它（`/no-agent off|on` 改的是 `suspended`），所以沿用旧值是旧真值、
 * 不是新状态。失败不静默——首条 warn 留痕，并置位以避噪。
 */
function refreshLicense(s: NoAgentState): boolean {
	if (!s.pi) return s.license;
	try {
		s.license = s.pi.getFlag(NO_AGENT_FLAG) === true;
		s.licenseReadFailed = false;
	} catch (err) {
		if (!s.licenseReadFailed) {
			s.licenseReadFailed = true;
			log.warn(
				'getFlag 失败，沿用上次回读的许可值（license=%s）：%s',
				s.license,
				String(err),
			);
		}
	}
	return s.license;
}

function currentMode(s: NoAgentState): NoAgentMode {
	if (!refreshLicense(s)) return 'off';
	return s.suspended ? 'suspended' : 'on';
}

/** 模式是否生效（= 收口是否拦截）。所有判据都走这里，不要自己拼 flag && !suspended */
export function isEnabled(): boolean {
	return currentMode(state()) === 'on';
}

/**
 * 在场判定：「有没有人可能回答这个对话框」。
 *
 * `ctx.hasUI` 只表示「有 UI 对象」——TUI 与 RPC 模式都为 true，无法表达「无人应答」。
 * 形参刻意只要求 `{ hasUI }` 的结构类型：调用方传 `ExtensionContext` 即可，测试可传最小桩。
 */
export function isAttended(ctx: { hasUI: boolean }): boolean {
	return ctx.hasUI && !isEnabled();
}

/** 人工临时关闭（`/no-agent off`）。返回是否真的改了状态（未带 flag 时为 no-op） */
export function suspend(): boolean {
	const s = state();
	if (!refreshLicense(s)) return false;
	if (s.suspended) return false;
	s.suspended = true;
	log.warn('suspend：已临时关闭，恢复人工确认（/no-agent on 可恢复）');
	refreshStatus();
	return true;
}

/** 撤销临时关闭（`/no-agent on`） */
export function resume(): boolean {
	const s = state();
	if (!s.suspended) return false;
	s.suspended = false;
	log.info('resume：已重新生效');
	refreshStatus();
	return true;
}

/** 只累加计数（不留痕）：跳过事件的 warn 由各调用方按自己的格式打一条，避免同一事件两条日志 */
function countSkip(): void {
	state().skipped++;
}

/** 收口降级留痕（每次一条 warn：跳过人工确认属需事后回看的事件） */
export function noteSkip(kind: FunnelKind | string, title?: string): void {
	countSkip();
	log.warn('skip kind=%s title=%s', kind, title ?? '(none)');
}

/** 生效期仍有对话框真的弹出 = 收口失效或漏挂：这是唯一的运行期传感器（ADR-0161 D6） */
export function noteEscape(kind: string, title?: string): void {
	const s = state();
	s.escapes++;
	s.lastEscape = { kind, title };
	log.warn('escape kind=%s title=%s（收口未覆盖，已降级状态栏）', kind, title ?? '(none)');
	refreshStatus();
}

/** 跳过一个对话框时留痕：采用了声明式默认值（一条日志只描述这一个事件） */
export function logSkipWithDefault(kind: string, title: string, value: unknown): void {
	countSkip();
	log.warn('skip-with-default kind=%s title=%s default=%s', kind, title, String(value));
}

/** 跳过一个对话框时留痕：未声明默认值 → 按取消（fail-closed） */
export function logSkipNoDefault(kind: string, title: string): void {
	countSkip();
	log.warn('skip-no-default kind=%s title=%s (treated as cancel)', kind, title);
}

/** 状态快照（供命令与桥接展示） */
export function noAgentStatus(): NoAgentStatus {
	const s = state();
	return {
		license: refreshLicense(s),
		suspended: s.suspended,
		mode: currentMode(s),
		skipped: s.skipped,
		escapes: s.escapes,
		...(s.lastEscape ? { lastEscape: s.lastEscape } : {}),
	};
}

/**
 * 命令与状态文本共用的动作说明（文案单一来源，ADR-0068 D8 约束 3 的延续）。
 */
export interface NoAgentActionCopy {
	label: string;
	lines: string[];
}

export const NO_AGENT_ACTIONS = {
	suspend: {
		label: '临时关闭',
		lines: [
			'/no-agent off → 立即恢复人工确认，直到 /no-agent on 或重启。',
			'跨 /new、/reload 都不会自行恢复。',
			'已跳过的动作不会补弹（不可逆），只能查日志。',
		],
	},
	scope: {
		label: '影响与边界',
		lines: [
			'生效期任何扩展的询问类对话框都不弹：按声明默认值处置，未声明的按取消。',
			'硬拦截（protected-paths / secret-firewall / sandbox）不受影响，直接拒绝。',
			'日志见 .pi/logs/no-agent_*.log',
		],
	},
	usage: {
		label: '子命令',
		lines: ['子命令：off（临时恢复确认）| on（恢复生效）| status（状态，与本无参输出同形）'],
	},
} as const satisfies Record<string, NoAgentActionCopy>;

/** 非 TUI 输出首行 */
export function statusHeadline(s: NoAgentStatus): string {
	return `Agent 免确认模式：${s.mode}（flag=${s.license}，suspended=${s.suspended}）`;
}

/** 非 TUI 输出追加行：计数 + 影响面（与面板/命令同一份文案） */
export function statusDetailLines(s: NoAgentStatus): string[] {
	// 计数口径（ADR-0161 D6.3 的追加更正）：escapes = 收口失效；不用「兜底」——它在
	// ADR-0068 里指 fail-closed（未声明默认值 → 按取消），两者混在一起会被读成同一件事。
	const counts = `本会话已跳过 ${s.skipped} 次 / 收口失效 ${s.escapes} 次`;
	const lines = [counts, ...NO_AGENT_ACTIONS.scope.lines];
	if (s.escapes > 0) {
		lines.push(
			`注意：有 ${s.escapes} 个对话框在生效期真的弹出（最近：${s.lastEscape?.kind ?? '?'} ${s.lastEscape?.title ?? ''}）。`,
		);
	}
	if (s.mode === 'off') {
		lines.unshift(`未生效：启动命令需加 --${NO_AGENT_FLAG}（先同步扩展再改启动命令）。`);
	}
	return lines;
}

/** 完整状态文本（TUI 与非 TUI 同形） */
function formatStatusText(): string {
	const s = noAgentStatus();
	return [statusHeadline(s), ...statusDetailLines(s)].join('\n');
}

function refreshStatus(): void {
	const s = state();
	try {
		const ctx = s.ctx;
		if (!ctx?.hasUI) return;
		const mode = currentMode(s);
		const badge =
			mode === 'on'
				? s.escapes > 0
					? '| no-agent!'
					: '| no-agent'
				: mode === 'suspended'
					? '| no-agent:off'
					: undefined;
		ctx.ui.setStatus(NO_AGENT_STATUS_KEY, badge);
	} catch (err) {
		// 会话替换后旧 ctx 立即失效（pi 1.4 起 `dispose()` 会 invalidate runner）。
		// 丢弃缓存等下个 session_start 重绑；留痕而不是只吞掉。
		log.warn('refreshStatus 失败，丢弃缓存的 ctx：%s', String(err));
		s.ctx = undefined;
	}
}

/** 在共享 ctx.ui 上装收口（幂等；`session_start` 每次都调，新会话是全新对象） */
function installFunnel(ctx: ExtensionContext): void {
	const installed = installUiFunnel(ctx, { isEnabled, onSkip: noteSkip });
	if (installed) log.info('收口已挂载（mode=%s）', noAgentStatus().mode);
}

// ─────────────────────────────────────────────────────────────
// 弱桥接（ADR-0161 D7）：只读，控制权整体留在 pi 侧
// ─────────────────────────────────────────────────────────────

/** 通道可用的只读接口：只能查询「本机会不会把我的操作挂住」 */
export interface NoAgentConfirmApi {
	isEnabled(): boolean;
}

/** 只读桥接：控制权留在 pi 侧（ADR-0161 D7，通道既开不了也关不掉本模式） */
function installBridge(): void {
	// SAFETY: 该 globalThis 槽位由本模块唯一写入，形状由 NoAgentConfirmApi 约束（消费方只读）
	const holder = globalThis as unknown as { __noAgentConfirmApi?: NoAgentConfirmApi };
	holder.__noAgentConfirmApi = { isEnabled };
}

/** 注册 flag / session 钩子 / 命令。由 selector 扩展入口调用一次。 */
export function initNoAgent(pi: ExtensionAPI): void {
	pi.registerFlag(NO_AGENT_FLAG, {
		description: 'Agent 免确认模式：任何扩展的询问类对话框都不弹（ADR-0161）',
		type: 'boolean',
		default: false,
	});

	// 记下 pi 实例供回读许可（见 refreshLicense）：这里是唯一能拿到 pi 的地方
	state().pi = pi;
	state().license = pi.getFlag(NO_AGENT_FLAG) === true;

	// 只读桥接在**工厂期**就挂上：消费方的 session_start 可能早于本扩展的（handler 按加载顺序
	// 执行、pi 不排序），若等 session_start 才装，消费方会读到 undefined（ADR-0161 D7）。
	installBridge();

	pi.on('session_start', (_event, ctx) => {
		const s = state();
		s.ctx = ctx;
		s.license = pi.getFlag(NO_AGENT_FLAG) === true;
		// 计数按会话口径（ADR-0161 D6）：新会话/`/reload` 都从零起，不残留旧会话读数
		s.skipped = 0;
		s.escapes = 0;
		s.lastEscape = undefined;
		installFunnel(ctx);
		refreshStatus();
		log.info(
			'no-agent session_start mode=%s license=%s suspended=%s',
			noAgentStatus().mode,
			s.license,
			s.suspended,
		);
	});

	// 生效期还真的有对话框弹出 → 收口失效或漏挂（ADR-0161 D6 的唯一运行期传感器）
	pi.on('ui_prompt_start', (event) => {
		if (!isEnabled()) return;
		noteEscape(event.kind, event.title);
	});

	pi.registerCommand('no-agent', {
		description: 'Agent 免确认模式：status | off（临时恢复确认）| on',
		handler: async (args, ctx) => {
			const sub = args.trim().split(/\s+/)[0] ?? '';
			if (sub === '' || sub === 'status') {
				// ADR-0161 D8：无参等价 status **并提示可用的子命令**（纯 status 不附提示，便于脚本取用）
				ctx.ui.notify(
					sub === ''
						? `${formatStatusText()}\n${NO_AGENT_ACTIONS.usage.lines[0]}`
						: formatStatusText(),
					'info',
				);
				return;
			}
			if (sub === 'off') {
				ctx.ui.notify(
					suspend()
						? `已临时关闭（恢复人工确认）· ${NO_AGENT_ACTIONS.suspend.lines[1]}`
						: `当前未生效，无需关闭（flag 未带或已关闭）`,
					'info',
				);
				return;
			}
			if (sub === 'on') {
				ctx.ui.notify(resume() ? '已重新生效' : '当前无需恢复（未被临时关闭）', 'info');
				return;
			}
			ctx.ui.notify(
				'用法：/no-agent（状态）| off（临时恢复确认）| on（恢复生效）',
				'warning',
			);
		},
	});
}
