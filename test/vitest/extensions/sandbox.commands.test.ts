/**
 * sandbox — 命令面与会话放行（T08/T09）
 *
 * 用 fake `pi` + mock 后端/选择器，验证接线语义：
 *   - `/sandbox` 视图反映当前生效策略
 *   - `/sandbox allow` 三选一：session 落会话 entry、用户授权落 grants.json、deny 不落
 *   - 会话 entry 在下次 session_start 恢复；空 entry 时不复活
 *   - `/sandbox off` / `/sandbox on` 切换状态并调用后端
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { notify, setStatus, showSelectMock, attendedMock, backend, logWarn, logError } = vi.hoisted(
	() => ({
		notify: vi.fn(),
		setStatus: vi.fn(),
		showSelectMock: vi.fn(),
		attendedMock: vi.fn(() => true),
		backend: {
			init: vi.fn(async () => {}),
			reset: vi.fn(async () => {}),
			probe: vi.fn(() => ({
				name: 'test-backend',
				supported: true,
				dependenciesOk: true,
				initialized: true,
			})),
		},
		logWarn: vi.fn(),
		logError: vi.fn(),
	}),
);

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({
		info: vi.fn(),
		debug: vi.fn(),
		warn: logWarn,
		error: logError,
	}),
}));

const { files, paths } = vi.hoisted(() => ({
	files: new Map<string, string>(),
	paths: { userFile: '', projectFile: '' },
}));
vi.mock('@zenone/pi-config', () => ({
	resolveConfigPaths: () => paths,
	// 与真实 `readJsonFile` 同形：`strict` 时为解析失败抛错（写回侧靠它拒绝覆盖坏文件）。
	readJsonFile: (file: string, opts?: { strict?: boolean }) => {
		if (!files.has(file)) return null;
		const text = files.get(file) as string;
		try {
			return JSON.parse(text);
		} catch {
			if (opts?.strict) throw new SyntaxError(`Invalid JSON: ${file}`);
			return null;
		}
	},
	writeJsonAtomic: (file: string, data: unknown) => files.set(file, JSON.stringify(data)),
}));

vi.mock('@zenone/pi-selector', () => ({
	showSelect: showSelectMock,
	isAttended: attendedMock,
}));

vi.mock('../../../extensions/security/sandbox/backend/runtime.js', () => ({
	backendName: () => 'test-backend',
	probeBackend: backend.probe,
	initializeBackend: backend.init,
	resetBackend: backend.reset,
	wrapCommand: async (command: string) => command,
}));

import sandboxExtension from '../../../extensions/security/sandbox/index.js';

interface FakePi {
	handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
	commands: Map<string, (args: string, ctx: unknown) => Promise<void> | void>;
	appendEntry: ReturnType<typeof vi.fn>;
	shortcuts: string[];
	flags: Map<string, unknown>;
	/** 注册过的工具名（按 name 去重） */
	tools: string[];
}

interface FakePiOptions {
	/** 运行期已有工具表（决定 edit 是否要由本扩展注册） */
	tools?: { name: string; sourceInfo: { path: string } }[];
}

function createPi(options: FakePiOptions = {}): FakePi {
	const pi: FakePi = {
		handlers: new Map(),
		commands: new Map(),
		appendEntry: vi.fn(),
		shortcuts: [],
		flags: new Map(),
		tools: [],
	};
	const existing = options.tools ?? [{ name: 'edit', sourceInfo: { path: 'builtin:edit' } }];
	const api = {
		registerFlag: (name: string, options: unknown) => pi.flags.set(name, options),
		getFlag: () => false,
		registerTool: (tool: { name: string }) => {
			if (!pi.tools.includes(tool.name)) pi.tools.push(tool.name);
		},
		getAllTools: () => existing,
		registerShortcut: (key: string) => pi.shortcuts.push(key),
		registerCommand: (
			name: string,
			options: { handler: (args: string, ctx: unknown) => unknown },
		) => pi.commands.set(name, options.handler as never),
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			pi.handlers.set(event, handler),
		appendEntry: pi.appendEntry,
	};
	sandboxExtension(api as never);
	return pi;
}

let workspace: string;
let home: string;
let outsideDir: string;
/** 当前分支的 entry：放行恢复只认它（ADR-0163 D11）。 */
let branchEntries: Array<{ type: string; customType?: string; data?: unknown }>;
/** 会话文件里的全部 entry（含其它分支）：只用于「不得被读取」的反证用例。 */
let entries: Array<{ type: string; customType?: string; data?: unknown }>;

function createCtx(trusted: boolean, cwd: string = workspace) {
	return {
		cwd,
		isProjectTrusted: () => trusted,
		ui: {
			notify,
			setStatus,
			theme: { fg: (_color: string, text: string) => text },
		},
		sessionManager: { getBranch: () => branchEntries, getEntries: () => entries },
	};
}

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), 'sandbox-cmd-'));
	// home 与 workspace 必须是**兄弟目录**：放 workspace 里的话 home 落在锚点内，
	// 「目标是否在锚点内」的判定（读拒绕祖先例外）会与真实布局不一致。
	home = mkdtempSync(join(tmpdir(), 'sandbox-cmd-home-'));
	outsideDir = mkdtempSync(join(tmpdir(), 'sandbox-cmd-outside-'));
	// 把 HOME 隔离到临时目录：否则信任闸门会去读真实 `~/.pi/agent/trust.json`，
	// 用例结果会随开发机的信任记录飘。
	previousHome = process.env.HOME;
	process.env.HOME = home;
	paths.userFile = join(home, 'user.json');
	paths.projectFile = join(workspace, '.pi', 'extensions-data', 'sandbox', 'config.json');
	files.clear();
	entries = [];
	branchEntries = [];
	notify.mockClear();
	setStatus.mockClear();
	logWarn.mockClear();
	logError.mockClear();
	showSelectMock.mockReset();
	backend.init.mockClear();
	backend.reset.mockClear();
	backend.probe.mockClear();
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	rmSync(workspace, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
	rmSync(outsideDir, { recursive: true, force: true });
});

let previousHome: string | undefined;

/** 写一份 pi 的信任存储（`null` = 只有空存储，即「无明确记录」）。 */
function setTrust(decision: boolean | null | undefined): void {
	const dir = join(home, '.pi', 'agent');
	mkdirSync(dir, { recursive: true });
	const record: Record<string, boolean | null> = {};
	if (decision !== undefined) record[workspace] = decision;
	writeFileSync(join(dir, 'trust.json'), JSON.stringify(record), 'utf8');
}

async function startSession(pi: FakePi, trusted = true, cwd: string = workspace) {
	await pi.handlers.get('session_start')!({}, createCtx(trusted, cwd));
}

async function report(pi: FakePi): Promise<string> {
	notify.mockClear();
	await pi.commands.get('sandbox')!('', createCtx(true));
	return String(notify.mock.calls.at(-1)?.[0] ?? '');
}

describe('/sandbox 命令面', () => {
	it('会话启动后视图包含后端、锚点与档位', async () => {
		const pi = createPi();
		await startSession(pi);
		const text = await report(pi);
		expect(text).toContain('后端：test-backend');
		expect(text).toContain('锚点（cwd）：/');
		expect(text).toContain(workspace.split('/').pop() as string);
		expect(text).toContain('网络档位：allowlist');
	});

	it('只注册一个 `/sandbox`（子命令式，对齐 `/org`）与 Alt+S', () => {
		const pi = createPi();
		expect([...pi.commands.keys()]).toEqual(['sandbox']);
		expect(pi.shortcuts).toContain('alt+s');
	});

	it('`?` 列出全部子命令（帮助与面板同源）', async () => {
		const pi = createPi();
		await startSession(pi);
		notify.mockClear();
		await pi.commands.get('sandbox')!('?', createCtx(true));
		const help = String(notify.mock.calls.at(-1)?.[0] ?? '');
		for (const usage of ['/sandbox on', '/sandbox off', '/sandbox allow', '/sandbox ?']) {
			expect(help).toContain(usage);
		}
	});

	it('未知子命令：告警并附帮助（不静默吞）', async () => {
		const pi = createPi();
		await startSession(pi);
		notify.mockClear();
		await pi.commands.get('sandbox')!('bogus', createCtx(true));
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('未知子命令：bogus');
		expect(notify.mock.calls.at(-1)?.[1]).toBe('warning');
	});

	it('disable 清状态并调用后端 reset；enable 重新初始化', async () => {
		const pi = createPi();
		await startSession(pi);
		await pi.commands.get('sandbox')!('off', createCtx(true));
		expect(backend.reset).toHaveBeenCalled();
		// 必须是 `undefined`：pi 只在 text === undefined 时删条目，空串会留一条永久空状态行。
		expect(setStatus).toHaveBeenLastCalledWith('sandbox', undefined);
		await pi.commands.get('sandbox')!('on', createCtx(true));
		expect(backend.init).toHaveBeenCalled();
	});

	it('初始化失败时：session_start 与 /sandbox on 均把失败原因落进 error 日志（不靠 details 丢失）', async () => {
		backend.init.mockRejectedValueOnce(new Error('Required: ripgrep (rg).'));
		const pi = createPi();
		await startSession(pi);
		expect(
			logError.mock.calls.some(
				(call) =>
					String(call[0]).includes('初始化失败（%s）') &&
					String(call[1]) === 'session_start' &&
					String(call[2]).includes('Required: ripgrep (rg).'),
			),
		).toBe(true);

		logError.mockClear();
		backend.init.mockRejectedValueOnce(new Error('listen EADDRINUSE'));
		await pi.commands.get('sandbox')!('on', createCtx(true));
		expect(
			logError.mock.calls.some(
				(call) =>
					String(call[0]).includes('初始化失败（%s）') &&
					String(call[1]) === '手动启用' &&
					String(call[2]).includes('listen EADDRINUSE'),
			),
		).toBe(true);
	});

	it('无人值守（showSelect 返回 null）时不放行', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue(null);
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});
});

describe('/sandbox allow 三选一', () => {
	it('会话放行：落会话 entry，且下次 session_start 从 entry 恢复', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		expect(pi.appendEntry).toHaveBeenCalledWith('sandbox-grant', {
			kind: 'domain',
			value: 'example.com',
		});

		// 模拟 /reload：新的 pi 实例 + 同一份会话 entry（当前分支）
		branchEntries = [
			{
				type: 'custom',
				customType: 'sandbox-grant',
				data: { kind: 'domain', value: 'example.com' },
			},
		];
		const reloaded = createPi();
		await startSession(reloaded);
		const text = await report(reloaded);
		expect(text).toContain('example.com');
	});

	it('空 entry 时不复活：/new 之后放行消失', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));

		branchEntries = [];
		const fresh = createPi();
		await startSession(fresh);
		const text = await report(fresh);
		expect(text).not.toContain('example.com');
	});

	it('其它分支上的放行不复活：恢复只认当前分支（getBranch）', async () => {
		const pi = createPi();
		await startSession(pi);
		// 会话文件里留着另一条分支的放行，当前分支没有它
		entries = [
			{
				type: 'custom',
				customType: 'sandbox-grant',
				data: { kind: 'domain', value: 'other-branch.example' },
			},
		];
		branchEntries = [];
		const reloaded = createPi();
		await startSession(reloaded);
		expect(await report(reloaded)).not.toContain('other-branch.example');
	});

	it('会话内切分支（session_tree）：按新分支重建，旧分支的放行不再生效', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		expect(await report(pi)).toContain('example.com');

		const handler = pi.handlers.get('session_tree');
		expect(handler).toBeDefined();
		branchEntries = [];
		await handler!({ type: 'session_tree', newLeafId: 'x', oldLeafId: 'y' }, createCtx(true));
		expect(await report(pi)).not.toContain('example.com');
	});

	it('读放行同样不跨会话残留：无 entry 的新会话里 allowRead 为空', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		const ssh = join(homedir(), '.ssh');
		await pi.commands.get('sandbox')!(`allow read ${ssh}`, createCtx(true));
		// 只看「读放行」行：`~/.ssh` 作为内置 denyRead 来源本来就会出现在「规则来源」里。
		const allowLine = (text: string) => text.split('\n').find((l) => l.startsWith('读放行：'));
		expect(allowLine(await report(pi))).toContain(ssh);

		// 同一进程内再开一个会话（switchSession / fork 形态）：read 也必须归零。
		entries = [];
		branchEntries = [];
		await startSession(pi);
		expect(allowLine(await report(pi))).not.toContain(ssh);
	});

	it('会话放行做 `~` 展开：`~/x` 落成绝对路径（否则与 denyRead 永不相交）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!('allow read ~/.ssh', createCtx(true));
		const line = (await report(pi)).split('\n').find((l) => l.startsWith('读放行：'));
		expect(line).toContain(join(homedir(), '.ssh'));
		expect(line).not.toContain('~/.ssh');
	});

	it('读放行只覆盖 denyRead 的一部分：直接拒绝（不制造视图/内核分叉）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		notify.mockClear();
		// `~/.ssh` 是内置凭据 deny；只放行它里面的一个文件在内核表达不了。
		const file = join(homedir(), '.ssh', 'id_ed25519');
		await pi.commands.get('sandbox')!(`allow read ${file}`, createCtx(true));
		expect(showSelectMock).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('内核无法只放行它');
	});

	it('域名形态不合法（含 `*`）：直接拒绝，不弹框、不落 entry', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		notify.mockClear();
		for (const value of ['*', 'https://api.example.com', '*.com']) {
			await pi.commands.get('sandbox')!(`allow domain ${value}`, createCtx(true));
			expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('未放行');
		}
		// 库侧 `matchesDomainPattern` 永不命中写错形态的值：放它们过去只会得到「已放行」的假回执。
		expect(showSelectMock).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it('off 档：域名会话放行不得扩开内核白名单（ADR-0163 D2 全禁）', async () => {
		files.set(paths.userFile, JSON.stringify({ network: { mode: 'off' } }));
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		notify.mockClear();
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		// 重装内核时拿到的策略必须是空白名单：非空 allowedDomains 会让 runtime 注入
		// 代理只放行该域名，与「off 档域名放行不生效」的提示相反。
		const initCalls = backend.init.mock.calls as unknown as Array<
			[{ network: { allowedDomains: string[] } }]
		>;
		expect(initCalls.at(-1)?.[0].network.allowedDomains).toEqual([]);
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('不生效');
	});

	it('拒绝：不落 entry，也不改策略', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'deny', label: '拒绝' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		expect(pi.appendEntry).not.toHaveBeenCalled();
		const text = await report(pi);
		expect(text).not.toContain('example.com');
	});

	it('放行弹框只有会话 / 用户授权 / 拒绝三项（项目级不能放宽）', async () => {
		const pi = createPi();
		await startSession(pi, true);
		showSelectMock.mockResolvedValue({ value: 'deny', label: '拒绝' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		const options = showSelectMock.mock.calls.at(-1)?.[2] as Array<{ value: string }>;
		const values = options.map((option) => option.value);
		expect(values).toEqual(['session', 'grant', 'deny']);
	});

	it('已有 trust 记录也不能让项目级放宽生效（放宽只在用户级）', async () => {
		setTrust(true);
		const pi = createPi();
		await startSession(pi, true);
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		const grants = JSON.parse(files.get(join(home, 'grants.json')) as string);
		expect(grants.grants).toEqual([
			expect.objectContaining({
				kind: 'domain',
				target: 'example.com',
				cwd: realpathSync(workspace),
			}),
		]);
	});

	it('用户级配置生效；项目层放宽字段被忽略并告警（ADR-0163 修订 2026-12-19）', async () => {
		setTrust(true);
		// 链发现看真实磁盘（`existsSync`），所以项目策略要落到真实文件。
		const projectFile = join(workspace, '.pi', 'extensions-data', 'sandbox', 'config.json');
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(
			projectFile,
			JSON.stringify({ enabled: false, network: { allowedDomains: ['evil.example'] } }),
			'utf8',
		);
		// readJsonFile 在这个测试文件里被 mock 成只认 files map（不落盘读）。
		files.set(
			join(realpathSync(workspace), '.pi', 'extensions-data', 'sandbox', 'config.json'),
			JSON.stringify({ enabled: false, network: { allowedDomains: ['evil.example'] } }),
		);
		const previousChain = process.env.PI_SANDBOX_CHAIN;
		process.env.PI_SANDBOX_CHAIN = 'on';
		try {
			const pi = createPi();
			await startSession(pi, true);
			showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
			await pi.commands.get('sandbox')!('allow write src', createCtx(true));
			const text = await report(pi);
			expect(text).toContain('放宽字段只在用户级配置生效');
			expect(text).toContain('试图设置 enabled');
			expect(text).toContain('试图追加允许域名');
			expect(text).toContain('网络档位：allowlist');
			expect(text).not.toContain('未启用原因');
		} finally {
			if (previousChain === undefined) delete process.env.PI_SANDBOX_CHAIN;
			else process.env.PI_SANDBOX_CHAIN = previousChain;
		}
	});

	it('用户授权写入 grants.json（绑定当前 cwd）并留审计 warn', async () => {
		const pi = createPi();
		await startSession(pi, true);
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		await pi.commands.get('sandbox')!('allow write src/generated', createCtx(true));
		const written = JSON.parse(files.get(join(home, 'grants.json')) as string);
		expect(written.grants).toEqual([
			expect.objectContaining({
				kind: 'write',
				target: 'src/generated',
				cwd: realpathSync(workspace),
			}),
		]);
		expect(logWarn.mock.calls.some((call) => String(call[0]).includes('用户授权已写入'))).toBe(
			true,
		);
	});

	it('noAgentDefault 为拒绝（免确认期不会自动放行）', async () => {
		const pi = createPi();
		await startSession(pi, true);
		showSelectMock.mockResolvedValue({ value: 'deny', label: '拒绝' });
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));
		expect(showSelectMock.mock.calls.at(-1)?.[3]).toMatchObject({ noAgentDefault: 'deny' });
	});

	it('参数缺失时只提示用法，不弹框', async () => {
		const pi = createPi();
		await startSession(pi);
		await pi.commands.get('sandbox')!('allow domain', createCtx(true));
		expect(showSelectMock).not.toHaveBeenCalled();
		expect(String(notify.mock.calls.at(-1)?.[0])).toMatch(/用法|缺少/);
	});
});

describe('会话放行的红线', () => {
	it('会话放行不能突破内置硬 deny（.git/hooks 仍被拒）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!('allow write .git/hooks', createCtx(true));

		const { evaluateWrite } =
			await import('../../../extensions/security/sandbox/policy/evaluate.js');
		const { loadSandboxPolicy } =
			await import('../../../extensions/security/sandbox/policy/config.js');
		const policy = loadSandboxPolicy({ cwd: workspace, home, projectTrusted: true });
		// 会话放行是运行时叠加，不在配置文件里；这里验证配置层没有把它变成可写
		expect(evaluateWrite(join(workspace, '.git', 'hooks', 'pre-commit'), policy).allowed).toBe(
			false,
		);
	});
});

describe('读拒绝覆盖带路径参数的只读工具（D6）', () => {
	it('Unicode 空格变体拼写不能绕过 denyRead（pi 1.11 读工具会回退到规范空格拼写）', async () => {
		files.set(
			paths.userFile,
			JSON.stringify({ filesystem: { denyRead: [join(home, 'Secret Dir')] } }),
		);
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		// 真实路径是普通空格；模型给的是不间断空格拼写，pi 的 readCandidates 会把它规范化成普通空格后再打开
		const varied = join(home, 'Secret\u00a0Dir', 'id_rsa');
		for (const toolName of ['read', 'grep', 'ls', 'find', 'edit']) {
			expect(handler({ toolName, input: { path: varied } }, createCtx(true))).toMatchObject({
				block: true,
			});
		}
		// 原样拼写照旧被拦
		expect(
			handler(
				{ toolName: 'read', input: { path: join(home, 'Secret Dir', 'id_rsa') } },
				createCtx(true),
			),
		).toMatchObject({ block: true });
	});

	it('macOS 窄不间断空格变体拼写不能绕过 denyRead（AM/PM 文件名）', async () => {
		files.set(
			paths.userFile,
			JSON.stringify({ filesystem: { denyRead: [join(home, 'Shot 1\u202fAM.png')] } }),
		);
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		// 真实名含 U+202F；模型打的是普通空格，pi 的 variants 会把它变成 U+202F 再打开
		expect(
			handler(
				{ toolName: 'read', input: { path: join(home, 'Shot 1 AM.png') } },
				createCtx(true),
			),
		).toMatchObject({ block: true });
	});

	it('file:// URL 拼写不能绕过 denyRead（pi 经 fileURLToPath 解码后打开）', async () => {
		files.set(
			paths.userFile,
			JSON.stringify({ filesystem: { denyRead: [join(home, '.ssh')] } }),
		);
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		const url = pathToFileURL(join(home, '.ssh', 'id_rsa')).href;
		for (const toolName of ['read', 'grep', 'ls', 'find', 'edit']) {
			expect(handler({ toolName, input: { path: url } }, createCtx(true))).toMatchObject({
				block: true,
			});
		}
	});

	it('畸形/非本地主机的 file:// URL 不能当「未命中 denyRead」放行（fail-closed）', async () => {
		files.set(
			paths.userFile,
			JSON.stringify({ filesystem: { denyRead: [join(home, '.ssh')] } }),
		);
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		// 非本地主机 → fileURLToPath 抛错，读守卫拿不到拼写：按拒绝处理，不默默放行
		for (const url of ['file://remote-host/.ssh/id_rsa', 'file:///tmp/%ZZ']) {
			expect(
				handler({ toolName: 'read', input: { path: url } }, createCtx(true)),
			).toMatchObject({ block: true });
		}
	});

	it('grep / ls / find / edit / ffgrep / fffind 读凭据路径同样被拦（不只 read）', async () => {
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		for (const toolName of ['grep', 'ls', 'find', 'edit', 'ffgrep', 'fffind']) {
			expect(
				handler({ toolName, input: { path: join(homedir(), '.ssh') } }, createCtx(true)),
			).toMatchObject({ block: true });
		}
	});

	it('递归读取：目标是凭据目录的祖先时同样被拦（grep ~ 会读到 ~/.ssh）', async () => {
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		// 目标本身不是凭据路径，但它**包着**凭据路径 —— 递归工具会读进去
		for (const toolName of ['grep', 'find', 'ls']) {
			expect(
				handler({ toolName, input: { pattern: 'x', path: homedir() } }, createCtx(true)),
			).toMatchObject({ block: true });
		}
		// 反过来（目标落在凭据目录内部）仍然是既有的 deny 分支，不交叉误伤
		expect(
			handler(
				{ toolName: 'grep', input: { pattern: 'x', path: workspace } },
				createCtx(true),
			),
		).toBeUndefined();
	});

	it('failed 态（后端不可用）读守卫仍然生效：fail-closed 不能只覆盖 bash/write/edit', async () => {
		const pi = createPi();
		// cwd = `/` 命中「启动目录过宽」→ activation = failed
		await startSession(pi, true, '/');
		const handler = pi.handlers.get('tool_call')!;
		expect(
			handler(
				{ toolName: 'read', input: { path: join(homedir(), '.ssh', 'id_rsa') } },
				createCtx(true),
			),
		).toMatchObject({ block: true });
	});

	it('cwd 内的普通路径不误拦；没带路径或非只读工具不受这道守卫影响', async () => {
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		expect(
			handler(
				{ toolName: 'grep', input: { pattern: 'x', path: workspace } },
				createCtx(true),
			),
		).toBeUndefined();
		expect(
			handler({ toolName: 'grep', input: { pattern: 'x' } }, createCtx(true)),
		).toBeUndefined();
		expect(
			handler({ toolName: 'bash', input: { command: 'ls ~/.ssh' } }, createCtx(true)),
		).toBeUndefined();
	});

	it('pi-edit 的 multi[].path 与 patch 载荷同样被拦（只看顶层 path 等于没拦）', async () => {
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		const sshKey = join(homedir(), '.ssh', 'id_rsa');

		// 顶层 path 是 cwd 内的普通文件，凭据路径藏在 multi 里
		expect(
			handler(
				{
					toolName: 'edit',
					input: {
						path: join(workspace, 'a.ts'),
						multi: [{ path: sshKey, oldText: 'a', newText: 'b' }],
					},
				},
				createCtx(true),
			),
		).toMatchObject({ block: true });

		// 完全没有顶层 path：路径在 patch 文本里（三种头部都要能认出来）
		for (const header of ['Delete File', 'Update File', 'Add File']) {
			const patch = ['*** Begin Patch', `*** ${header}: ${sshKey}`, '*** End Patch'].join(
				'\n',
			);
			expect(handler({ toolName: 'edit', input: { patch } }, createCtx(true))).toMatchObject({
				block: true,
			});
		}
	});

	it('patch 里没有可识别的路径标记时：不静默当「无需检查」，留 warn', async () => {
		const pi = createPi();
		await startSession(pi);
		const handler = pi.handlers.get('tool_call')!;
		logWarn.mockClear();
		// 写侧另有 assertWritable 与内核，读侧这半条控制确实没跑 → 必须可查
		expect(
			handler(
				{ toolName: 'edit', input: { patch: '*** Begin Patch\n*** End Patch' } },
				createCtx(true),
			),
		).toBeUndefined();
		expect(
			logWarn.mock.calls.some((call) => String(call[0]).includes('读守卫未覆盖本次调用')),
		).toBe(true);
	});
});

describe('写放行的目标校验（修订 2026-12-19）', () => {
	it('/sandbox allow write <根目录或主目录祖先>：拒绝且不弹框、不落 entry', async () => {
		const pi = createPi();
		await startSession(pi);
		notify.mockClear();
		showSelectMock.mockClear();
		await pi.commands.get('sandbox')!('allow write /', createCtx(true));
		expect(showSelectMock).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('等于关闭沙箱');
	});

	it('/sandbox allow write <锚点外>：可经用户显式签发放行（会话 entry）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!(
			`allow write ${join(outsideDir, 'vault')}`,
			createCtx(true),
		);
		expect(showSelectMock).toHaveBeenCalled();
		expect(pi.appendEntry).toHaveBeenCalledWith(
			'sandbox-grant',
			expect.objectContaining({ kind: 'write' }),
		);
	});

	it('/sandbox allow write <锚点内>：照常三选一并落 entry', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!(`allow write ${join(workspace, 'out')}`, createCtx(true));
		expect(showSelectMock).toHaveBeenCalled();
		expect(pi.appendEntry).toHaveBeenCalledWith(
			'sandbox-grant',
			expect.objectContaining({ kind: 'write' }),
		);
	});

	it('/sandbox allow write <命中硬 deny>：回执不得说「已放行」（deny 恒优先）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		notify.mockClear();
		await pi.commands.get('sandbox')!(
			`allow write ${join(workspace, '.git/hooks')}`,
			createCtx(true),
		);
		const text = String(notify.mock.calls.at(-1)?.[0] ?? '');
		expect(text).toContain('不会生效');
		// 回到真行为：这条写依旧被拒（应用层 denyWrite 命中）
		expect(
			pi.handlers.get('tool_call')!(
				{ toolName: 'write', input: { path: join(workspace, '.git/hooks/pre-commit') } },
				createCtx(true),
			),
		).toBeUndefined();
	});

	it('授权表不是合法 JSON 时：拒绝写回，喊出原因而不是整份覆盖', async () => {
		const grantsFile = join(home, 'grants.json');
		const broken = '{ "grants": [ { "kind": "write", }';
		files.set(grantsFile, broken);
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		notify.mockClear();
		await pi.commands.get('sandbox')!('allow domain example.com', createCtx(true));

		expect(files.get(grantsFile)).toBe(broken);
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('未放行');
	});
});

describe('自动信任来源按目录拉取（D10）', () => {
	it('拉取到本目录的判定就标注；判定属于别的目录时不误标，且读不消费', async () => {
		const decisions = new Map<string, { trusted: boolean; origins: string[]; at: number }>();
		decisions.set(workspace, { trusted: true, origins: ['acme/repo'], at: Date.now() });
		decisions.set('/somewhere/else', {
			trusted: true,
			origins: ['other/repo'],
			at: Date.now(),
		});
		const bridge = { decisionFor: (cwd: string) => decisions.get(cwd) };
		(globalThis as Record<string, unknown>).__trustGithubRepos = bridge;
		try {
			const pi = createPi();
			await startSession(pi, true);
			const text = await report(pi);
			expect(text).toContain('自动信任');
			expect(text).toContain('acme/repo');
			// 拉取式：读不消费 → 下一次 `/sandbox` 仍标的出来
			expect(decisions.has(workspace)).toBe(true);
			expect(decisions.has('/somewhere/else')).toBe(true);

			// 换一个目录（没有判定）的会话：不能把上一份当成本次的来源
			const other = createPi();
			await startSession(other, true, '/somewhere/nowhere');
			notify.mockClear();
			await other.commands.get('sandbox')!('', createCtx(true, '/somewhere/nowhere'));
			expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).not.toContain('自动信任');
		} finally {
			delete (globalThis as Record<string, unknown>).__trustGithubRepos;
		}
	});
});

describe('拦截计数与面板入口', () => {
	function createTuiCtx(custom: unknown) {
		return {
			cwd: workspace,
			isProjectTrusted: () => true,
			mode: 'tui',
			hasUI: true,
			ui: {
				notify,
				setStatus,
				custom,
				theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			},
			sessionManager: { getBranch: () => branchEntries, getEntries: () => entries },
		};
	}

	it('TUI 会话下 /sandbox 开面板（不退回 notify）', async () => {
		const pi = createPi();
		await startSession(pi);
		notify.mockClear();
		const custom = vi.fn(async (factory: unknown) => {
			const build = factory as (
				tui: unknown,
				theme: { fg: (c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (v: unknown) => void,
			) => { render(width: number): string[]; handleInput(data: string): void };
			const panel = build(
				{},
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {},
			);
			const first = panel.render(90).join('\n');
			expect(first).toContain('── sandbox ');
			expect(first).toContain('启用状态：');
			expect(first).toContain('[网络]');

			// 分类 tab 可切：→ 到网络，再 → 到文件
			panel.handleInput('\u001b[C');
			expect(panel.render(90).join('\n')).toContain('档位：allowlist');
			return undefined;
		});
		await pi.commands.get('sandbox')!('', createTuiCtx(custom));
		expect(custom).toHaveBeenCalledTimes(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('免确认期（无人应答）不开面板，退回同源文本（ADR-0161 D4）', async () => {
		const pi = createPi();
		await startSession(pi);
		notify.mockClear();
		attendedMock.mockReturnValueOnce(false);
		const custom = vi.fn(async () => undefined);
		await pi.commands.get('sandbox')!('', createTuiCtx(custom));
		expect(custom).not.toHaveBeenCalled();
		expect(String(notify.mock.calls.at(-1)?.[0] ?? '')).toContain('沙箱状态：');
	});

	it('读取被拦截后：状态栏出现 拦:1，视图里也计数', async () => {
		const pi = createPi();
		await startSession(pi);
		setStatus.mockClear();

		const result = pi.handlers.get('tool_call')!(
			{ toolName: 'read', input: { path: join(homedir(), '.ssh', 'id_rsa') } },
			createCtx(true),
		);
		expect(result).toMatchObject({ block: true });

		const text = String(setStatus.mock.calls.at(-1)?.[1] ?? '');
		expect(text).toContain('拦:1');

		const view = await report(pi);
		expect(view).toContain('拦截：1 次');
	});

	it('不拦截就不显示拦（无噪声）', async () => {
		const pi = createPi();
		await startSession(pi);
		const text = String(setStatus.mock.calls.at(-1)?.[1] ?? '');
		expect(text).toBe('|沙箱:test-backend');
	});
});

describe('读放行（/sandbox allow read）', () => {
	it('会话放行后 ~/.ssh 不再被拦，且不误伤其他凭据', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'session', label: '会话' });
		await pi.commands.get('sandbox')!(`allow read ${join(homedir(), '.ssh')}`, createCtx(true));

		const sshRead = pi.handlers.get('tool_call')!(
			{ toolName: 'read', input: { path: join(homedir(), '.ssh', 'id_rsa') } },
			createCtx(true),
		);
		expect(sshRead).toBeUndefined();

		const awsRead = pi.handlers.get('tool_call')!(
			{ toolName: 'read', input: { path: join(homedir(), '.aws', 'credentials') } },
			createCtx(true),
		);
		expect(awsRead).toMatchObject({ block: true });
	});

	it('用户授权写入 grants.json 的 read 条目（绑定当前 cwd）', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		await pi.commands.get('sandbox')!(`allow read ${join(homedir(), '.ssh')}`, createCtx(true));

		const saved = JSON.parse(files.get(join(home, 'grants.json')) ?? '{}');
		expect(saved.grants).toEqual([
			expect.objectContaining({
				kind: 'read',
				target: join(homedir(), '.ssh'),
				cwd: realpathSync(workspace),
			}),
		]);
	});

	it('会话 entry 恢复：reload 后读放行仍生效', async () => {
		branchEntries = [
			{
				type: 'custom',
				customType: 'sandbox-grant',
				data: { kind: 'read', value: join(homedir(), '.ssh') },
			},
		];
		const pi = createPi();
		await startSession(pi);
		const result = pi.handlers.get('tool_call')!(
			{ toolName: 'read', input: { path: join(homedir(), '.ssh', 'id_rsa') } },
			createCtx(true),
		);
		expect(result).toBeUndefined();
	});

	it('放行 read 也需要选择范围；拒绝时不落配置', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'deny', label: '拒绝' });
		await pi.commands.get('sandbox')!(`allow read ${join(homedir(), '.ssh')}`, createCtx(true));
		expect(files.get(paths.userFile)).toBeUndefined();

		const still = pi.handlers.get('tool_call')!(
			{ toolName: 'read', input: { path: join(homedir(), '.ssh', 'id_rsa') } },
			createCtx(true),
		);
		expect(still).toMatchObject({ block: true });
	});
});

describe('面板里编辑黑白名单（回写配置文件）', () => {
	const DOWN = '\u001b[B';
	const RIGHT = '\u001b[C';

	function createEditCtx(custom: unknown, input: unknown, trusted = true) {
		return {
			cwd: workspace,
			isProjectTrusted: () => trusted,
			mode: 'tui',
			hasUI: true,
			ui: {
				notify,
				setStatus,
				custom,
				input,
				theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			},
			sessionManager: { getBranch: () => branchEntries, getEntries: () => entries },
		};
	}

	/** 打开面板并拿回实例（面板自己不知道文件格式，写操作全在 actions 里）。 */
	async function openPanel(pi: FakePi, input: unknown, trusted = true) {
		let panel: { handleInput(data: string): void; render(width: number): string[] } | undefined;
		const custom = vi.fn(async (factory: unknown) => {
			const build = factory as (
				tui: unknown,
				theme: { fg: (c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (v: unknown) => void,
			) => { handleInput(data: string): void; render(width: number): string[] };
			panel = build(
				{},
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {},
			);
			return undefined;
		});
		await pi.commands.get('sandbox')!('', createEditCtx(custom, input, trusted) as never);
		if (!panel) throw new Error('面板未打开');
		return panel;
	}

	it('a：追加允许域名 → 写用户授权 grants.json + 重新初始化内核', async () => {
		const pi = createPi();
		await startSession(pi);
		backend.init.mockClear();
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		const input = vi.fn(async () => 'new.example.com');

		const panel = await openPanel(pi, input);
		panel.handleInput(RIGHT); // 网络
		panel.handleInput(DOWN); // 允许域名分组
		panel.handleInput('a');
		await vi.waitFor(() => expect(backend.init).toHaveBeenCalled());

		const saved = JSON.parse(files.get(join(home, 'grants.json')) ?? '{}');
		expect(saved.grants).toEqual([
			expect.objectContaining({
				kind: 'domain',
				target: 'new.example.com',
				cwd: realpathSync(workspace),
			}),
		]);
		expect(panel.render(100).join('\n')).toContain('new.example.com');
	});

	it('a：已有同值不重复写入（幂等）', async () => {
		const pi = createPi();
		await startSession(pi);
		files.set(
			join(home, 'grants.json'),
			JSON.stringify({
				grants: [{ kind: 'domain', target: 'dup.test', cwd: realpathSync(workspace) }],
			}),
		);
		await pi.commands.get('sandbox')!('on', createCtx(true));
		backend.init.mockClear();
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		const input = vi.fn(async () => 'dup.test');

		const panel = await openPanel(pi, input);
		panel.handleInput(RIGHT);
		panel.handleInput(DOWN);
		panel.handleInput('a');
		await vi.waitFor(() => expect(input).toHaveBeenCalled());
		await vi.waitFor(() => expect(panel.render(100).join('\n')).toContain('未重复写入'));

		const saved = JSON.parse(files.get(join(home, 'grants.json')) ?? '{}');
		expect(saved.grants).toHaveLength(1);
	});

	/** 按 ↓ 直到选中含 text 的那一行（选中行以 ` > ` 开头）。 */
	function selectByText(
		panel: { handleInput(data: string): void; render(width: number): string[] },
		text: string,
	): void {
		for (let i = 0; i < 40; i += 1) {
			const hit = panel
				.render(100)
				.some((line) => line.trimStart().startsWith('>') && line.includes(text));
			if (hit) return;
			panel.handleInput(DOWN);
		}
		throw new Error(`没找到可选中行：${text}`);
	}

	it('a：追加「部分读放行」（内核表达不了）→ 不写授权表，回执说明未追加', async () => {
		const pi = createPi();
		await startSession(pi);
		showSelectMock.mockResolvedValue({ value: 'grant', label: '用户授权' });
		const input = vi.fn(async () => '~/.ssh/id_rsa');

		const panel = await openPanel(pi, input);
		panel.handleInput(RIGHT);
		panel.handleInput(RIGHT); // 文件
		selectByText(panel, '读放行');
		panel.handleInput('a');
		await vi.waitFor(() => expect(panel.render(100).join('\n')).toContain('未追加'));

		// 写进去也会在解析时被丢弃（内核无法只放行目录里的单个文件），所以根本不该写。
		expect(files.get(join(home, 'grants.json'))).toBeUndefined();
	});

	it('d：删除配置里的条目 → 文件里也没了；内置条目只提示', async () => {
		// 用**用户级**配置：项目级/祖先链在 vitest 沙箱里被 PI_SANDBOX_CHAIN=off 整份丢弃（测试隔离），
		// 拿它测“删配置里那条”永远看不到行。
		files.set(
			paths.userFile,
			JSON.stringify({ network: { allowedDomains: ['from-config.test'] } }),
		);
		const pi = createPi();
		await startSession(pi);

		const panel = await openPanel(pi, vi.fn());
		panel.handleInput(RIGHT); // 网络 tab

		// 内置域名（来自 default）：只能提示不可删
		selectByText(panel, 'registry.npmjs.org');
		panel.handleInput('d');
		await vi.waitFor(() => expect(panel.render(100).join('\n')).toContain('内置规则不可删'));
		const untouched = JSON.parse(files.get(paths.userFile) ?? '{}');
		expect(untouched.network.allowedDomains).toContain('from-config.test');

		// 配置里的那条：删得掉，且回写文件
		selectByText(panel, 'from-config.test');
		panel.handleInput('d');
		await vi.waitFor(() => {
			const saved = JSON.parse(files.get(paths.userFile) ?? '{}');
			expect(saved.network.allowedDomains).toEqual([]);
		});
	});

	it('放宽键（允许域名等）的面板追加只给「用户授权 / 取消」，不出现项目级', async () => {
		const pi = createPi();
		await startSession(pi, false);
		const input = vi.fn(async () => undefined);
		const panel = await openPanel(pi, input, false);
		panel.handleInput(RIGHT);
		panel.handleInput(DOWN);
		panel.handleInput('a');
		await vi.waitFor(() => expect(showSelectMock).toHaveBeenCalled());

		const options = showSelectMock.mock.calls.at(-1)?.[2] as { value: string }[];
		expect(options.map((option) => option.value)).toEqual(['grant', 'deny']);
		expect(input).not.toHaveBeenCalled();
	});
});

describe('edit 工具的注册策略（避免与 pi-edit 冲突）', () => {
	it('内置 edit 在表里：注册受控 edit（内核级落盘）', async () => {
		const pi = createPi();
		await startSession(pi);
		expect(pi.tools).toContain('edit');
	});

	it('已有扩展版 edit（pi-edit）：不再注册，避免 Tool "edit" conflicts', async () => {
		const pi = createPi({
			tools: [
				{
					name: 'edit',
					sourceInfo: { path: '/x/.pi/nano-pi-agent-creator/edit/index.ts' },
				},
			],
		});
		await startSession(pi);
		expect(pi.tools).not.toContain('edit');
		// bash / write 仍然是我们注册的（没有同名冲突）
		expect(pi.tools).toContain('bash');
		expect(pi.tools).toContain('write');
	});

	it('多次 session_start 只注册一次 edit', async () => {
		const pi = createPi();
		await startSession(pi);
		await startSession(pi);
		expect(pi.tools.filter((name) => name === 'edit').length).toBe(1);
	});
});

describe('面板里开关沙箱（状态页 Space）', () => {
	it('Space 关闭 → 后端 reset；再 Space 开启 → 后端 init', async () => {
		const pi = createPi();
		await startSession(pi);
		let panel: { handleInput(data: string): void; render(width: number): string[] } | undefined;
		const custom = vi.fn(async (factory: unknown) => {
			const build = factory as (
				tui: unknown,
				theme: { fg: (c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (v: unknown) => void,
			) => { handleInput(data: string): void; render(width: number): string[] };
			panel = build(
				{},
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {},
			);
			return undefined;
		});
		const ctx = {
			cwd: workspace,
			isProjectTrusted: () => true,
			mode: 'tui',
			hasUI: true,
			ui: {
				notify,
				setStatus,
				custom,
				theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			},
			sessionManager: { getEntries: () => entries },
		};
		await pi.commands.get('sandbox')!('', ctx as never);
		if (panel === undefined) throw new Error('面板未打开');
		const opened = panel;
		backend.reset.mockClear();
		backend.init.mockClear();

		opened.handleInput('\r');
		expect(backend.reset).not.toHaveBeenCalled();
		opened.handleInput(' ');
		await vi.waitFor(() => expect(backend.reset).toHaveBeenCalled());
		await vi.waitFor(() => expect(opened.render(100).join('\n')).toContain('已停用'));

		opened.handleInput(' ');
		await vi.waitFor(() => expect(backend.init).toHaveBeenCalled());
		await vi.waitFor(() => expect(opened.render(100).join('\n')).toContain('已启用'));

		// 切回关闭后再次开启并模拟 init 失败：handleInitFailure 只探测一次依赖，toggle 不重复调用 probeBackend
		opened.handleInput(' ');
		await vi.waitFor(() => expect(opened.render(100).join('\n')).toContain('已停用'));
		backend.probe.mockClear();
		backend.init.mockRejectedValueOnce(new Error('Required: ripgrep (rg).'));
		opened.handleInput(' ');
		await vi.waitFor(() => expect(opened.render(100).join('\n')).toContain('未启用沙箱'));
		expect(backend.probe).toHaveBeenCalledTimes(1);
	});
});
