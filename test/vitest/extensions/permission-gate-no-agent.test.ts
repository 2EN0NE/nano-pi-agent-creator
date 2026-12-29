/**
 * permission-gate — 免确认模式（ADR-0068 D1/D2/D3，术语见 ADR-0161 D9）走**真实 handler** 的集成用例。
 *
 * 覆盖的是 `index.ts` 里免确认分支本身（判定函数由 `no-agent-exempt.test.ts` 表驱动覆盖）：
 *   - 放行：审计写 `decision: 'allowed-unattended'` 且保留 tier / reasons / originalCommand
 *   - 拒绝：审计写 `decision: 'deny'` + `denyCause: 'unattended'`，`block.reason` 同时含
 *     「为什么」（note）与「怎样合理操作」（remedy）
 *   - 未带 flag（off）：行为不变，仍走 no-UI 拦截（豁免不会被误开）
 *
 * HOME / cwd 全部隔离到临时目录，审计从磁盘读回（断言真实落盘，而不是内存快照）。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 模拟「模型背书 await 期间模式翻转」：决定本次调用是否在判定中途切到免确认生效。
 * ADR-0161 D2 之后没有任何通道能翻转它（无 `arm()`），这里靠 `suspend()` → `resume()` 复现
 * 那个窗口，以锁住 `index.ts` 里背书后的**防御性复查**分支。用变量中转是因为 vi.mock 的工厂
 * 会提升到文件顶部。
 */
let enableDuringEndorsement: (() => void) | undefined;

vi.mock(
	'../../../extensions/security/permission-gate/model-endorsement',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../extensions/security/permission-gate/model-endorsement')
			>();
		return {
			...actual,
			decideEndorsement: async (opts: { cfg: { threshold: number } }) => {
				enableDuringEndorsement?.();
				return {
					outcome: 'fallback' as const,
					record: {
						provider: 'fake-judge',
						id: 'fake-1',
						probability: 0.5,
						threshold: opts.cfg.threshold,
						passed: false,
						latencyMs: 1,
						stopReason: 'stop',
					},
					note: 'mock',
				};
			},
		};
	},
);

type AnyFn = (...args: unknown[]) => unknown;

interface AuditRow {
	decision: string;
	denyCause?: string;
	tier: string | null;
	reasons: string[];
	originalCommand?: string;
}

const ORIGINAL_HOME = process.env.HOME;

let root = '';
let home = '';
let cwd = '';

function auditDir(): string {
	return join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
}

/** 从磁盘读回审计（审计是本次特性的可观测落点，必须断言真实文件内容） */
function readAuditRows(): AuditRow[] {
	const dir = auditDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith('.jsonl'))
		.flatMap((f) =>
			readFileSync(join(dir, f), 'utf8')
				.split('\n')
				.filter((line) => line.trim().length > 0)
				.map((line) => JSON.parse(line) as AuditRow),
		);
}

/** 加载 selector 闸门 + permission-gate，并按需要 arm；返回真实的 tool_call handler */
async function boot(opts: {
	enabled: boolean;
	suspended?: boolean;
	hasUI?: boolean;
	/** 传入可断言的原实现：收口会把 ctx.ui.custom 换成包装，断言必须对着原 spy */
	customSpy?: ReturnType<typeof vi.fn>;
}) {
	vi.resetModules();
	// 闸门状态挂 globalThis（跨模块实例共享），resetModules 清不掉，需显式清
	delete (globalThis as Record<string, unknown>).__piNoAgentConfirmState;

	const handlers = new Map<string, AnyFn[]>();
	const flags: Record<string, unknown> = {
		'no-agent-confirm': opts.enabled,
		'no-permission-gate': false,
	};
	const fakePi = {
		registerFlag(name: string, o: { default?: unknown }) {
			flags[name] ??= o.default;
		},
		getFlag(name: string) {
			return flags[name];
		},
		registerCommand() {},
		registerTool() {},
		on(event: string, handler: AnyFn) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};

	// selector 先初始化：状态机持有 pi 实例，判据靠 getFlag 回读（ADR-0161）
	const selector = await import('@zenone/pi-selector');
	selector.initNoAgent(fakePi as never);

	const pg = await import('../../../extensions/security/permission-gate/index');
	// 三层状态（放行计数 / 手动策略 / 审计）全部锚到临时目录：否则会读到本仓库自己的
	// `.pi/extensions-data/permission-gate/state.json`，让 tool:bash 计数达到阈值 →
	// 命令被动态策略直接 auto 放行，绕开本次要验证的 armed 分支。
	(await import('../../../extensions/security/permission-gate/approval-store')).resetRulesStore({
		homeDir: home,
		cwd,
	});
	(
		await import('../../../extensions/security/permission-gate/manual-strategies')
	).resetManualStrategiesStore({ homeDir: home, cwd });
	(await import('../../../extensions/security/permission-gate/audit-log')).resetAuditStore(home);
	(pg.default as (pi: unknown) => void)(fakePi);

	const ctx = {
		hasUI: opts.hasUI ?? false, // 默认 print/no-UI 场景：armed 分支先于 no-UI 拦截，正好覆盖新代码
		cwd,
		mode: 'print',
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
			custom: opts.customSpy ?? vi.fn(),
			// hasUI: true 时状态栏会着色（updateWidgetStatus → theme.fg）
			theme: { fg: (_c: string, t: string) => t, bold: (s: string) => s },
		},
		sessionManager: {
			getSessionId: () => 'no-agent-int-test',
			getSessionName: () => 'no-agent-int-test',
			getEntries: () => [],
		},
	};

	for (const handler of handlers.get('before_agent_start') ?? []) {
		await handler({ type: 'before_agent_start' }, ctx);
	}
	for (const handler of handlers.get('session_start') ?? []) {
		await handler({ type: 'session_start', reason: 'startup' }, ctx);
	}
	// 单段生效：flag 即生效；suspended 用来复现「生效期被人工关闭后又恢复」的 TOCTOU
	if (opts.suspended) selector.suspend();

	const toolCall = handlers.get('tool_call')?.[0];
	expect(toolCall).toBeTypeOf('function');
	return {
		toolCall: toolCall as AnyFn,
		ctx,
		custom: ctx.ui.custom as unknown as ReturnType<typeof vi.fn>,
	};
}

function toolCallEvent(command: string) {
	return { type: 'tool_call', toolName: 'bash', input: { command } };
}

beforeEach(() => {
	// 每个用例独立 HOME + cwd：隔离用户级配置与审计目录
	root = mkdtempSync(join(tmpdir(), 'pg-no-agent-'));
	home = join(root, 'home');
	cwd = join(root, 'project');
	mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.HOME = home;
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
	if (ORIGINAL_HOME === undefined) delete process.env.HOME;
	else process.env.HOME = ORIGINAL_HOME;
});

describe('permission-gate — 生效期自动放行（cwd 内）', () => {
	it('放行并写 decision=allowed-unattended（保留 tier/reasons/originalCommand）', async () => {
		mkdirSync(join(cwd, '.scratch', 'tmp'), { recursive: true });
		const command = 'rm -rf .scratch/tmp';
		const { toolCall, ctx } = await boot({ enabled: true });

		const result = await toolCall(toolCallEvent(command), ctx);
		expect(result).toBeUndefined(); // 放行 = 不 block

		const row = readAuditRows().find((r) => r.originalCommand === command);
		expect(row).toBeDefined();
		expect(row?.decision).toBe('allowed-unattended');
		expect(row?.tier).toBe('critical');
		expect(row?.reasons.length).toBeGreaterThan(0);
	});
});

describe('permission-gate — 生效期但无法证明在 cwd 内', () => {
	it('拒绝并写 deny+denyCause=unattended，block.reason 含为什么与怎样合理操作', async () => {
		const command = 'rm -rf /tmp/pg-no-agent-outside-probe';
		const { toolCall, ctx } = await boot({ enabled: true });

		const result = (await toolCall(toolCallEvent(command), ctx)) as {
			block?: boolean;
			reason?: string;
		};
		expect(result.block).toBe(true);
		// note（为什么）+ remedy（怎样合理操作）都必须回给模型，且指向本次的 cwd
		expect(result.reason).toContain('为什么：');
		expect(result.reason).toContain('怎样合理操作：');
		expect(result.reason).toContain(ctx.cwd);

		const row = readAuditRows().find((r) => r.originalCommand === command);
		expect(row).toMatchObject({ decision: 'deny', denyCause: 'unattended' });
	});
});

describe('permission-gate — 背书 await 期间恢复生效（TOCTOU）', () => {
	it('await 后落回免确认处置：不弹确认树，审计 deny+denyCause=unattended', async () => {
		// 打开背书（否则走不到 await）；模型本身被上面的 vi.mock 接管，不需要真 provider
		const dataDir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate');
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(
			join(dataDir, 'config.json'),
			JSON.stringify({ modelEndorsement: { enabled: true, threshold: 0.8 } }),
			'utf8',
		);
		// 起始「已临时关闭」：此时会进入模型背书（有 await 窗口），窗口内再 `/no-agent on` 恢复
		const customSpy = vi.fn();
		const { toolCall, ctx } = await boot({
			enabled: true,
			suspended: true,
			hasUI: true,
			customSpy,
		});

		const selector = await import('@zenone/pi-selector');
		enableDuringEndorsement = () => {
			selector.resume();
		};

		const command = 'rm -rf /tmp/pg-endorse-toctou-probe';
		const result = (await toolCall(toolCallEvent(command), ctx)) as {
			block?: boolean;
			reason?: string;
		};

		// 关键断言：没有弹确认树（免确认期弹框 = 白等/挂起）
		expect(customSpy).not.toHaveBeenCalled();
		expect(result.block).toBe(true);

		const rows = readAuditRows();
		expect(rows.some((r) => r.decision === 'ask')).toBe(false);
		expect(rows.find((r) => r.originalCommand === command)).toMatchObject({
			decision: 'deny',
			denyCause: 'unattended',
		});

		enableDuringEndorsement = undefined;
	});
});

describe('permission-gate — 免确认未生效（未带 flag）', () => {
	it('行为不变：同一命令仍走 no-UI 拦截，不写 allowed-unattended', async () => {
		const command = 'rm -rf .scratch/tmp';
		const { toolCall, ctx } = await boot({ enabled: false });

		const result = (await toolCall(toolCallEvent(command), ctx)) as {
			block?: boolean;
			reason?: string;
		};
		expect(result.block).toBe(true);
		expect(result.reason).toContain('no UI');

		const rows = readAuditRows();
		const row = rows.find((r) => r.originalCommand === command);
		expect(row?.decision).toBe('blocked-no-ui');
		expect(rows.some((r) => r.decision === 'allowed-unattended')).toBe(false);
	});
});
