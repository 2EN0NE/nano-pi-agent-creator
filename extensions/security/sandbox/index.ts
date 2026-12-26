/**
 * Sandbox 扩展 — 以 cwd 为锚的 OS 级沙箱（内核边界）。
 *
 * 决策见 ADR-0163：
 * - D1 唯一后端 `@anthropic-ai/sandbox-runtime`（macOS Seatbelt / Linux Bubblewrap）
 * - D5 平台支持但无法应用时 fail-closed（拒绝受控工具），平台不支持时不启用并给可见提示
 * - D6 cwd 内放权、cwd 外默认只读、凭据路径读拒绝、缓存与临时目录可写
 * - D12 只拦调用，不改活动工具集
 *
 * 观测面（详见 README）：`~/.pi/logs/sandbox_<YYYYMMDD>.log`
 * - `策略已解析`：anchor / enabled / mode / allowWrite 条数 / 命中的配置文件
 * - `后端已初始化` / `启用判定`：实际后端名与失败原因
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import type {
	BashOperations,
	BashSpawnContext,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ToolCallEvent,
} from '@earendil-works/pi-coding-agent';
import { createBashTool, createEditTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { readJsonFile, resolveConfigPaths, writeJsonAtomic } from '@zenone/pi-config';
import { showSelect } from '@zenone/pi-selector';

import {
	backendName,
	initializeBackend,
	probeBackend,
	resetBackend,
	wrapCommand,
	type BackendStatus,
} from './backend/runtime.js';
import {
	decideActivation,
	mustBlockTools,
	statusText,
	type SandboxActivation,
} from './policy/activation.js';
import {
	applyReadGrants,
	domainPatternRejection,
	loadSandboxPolicy,
	readGrantRejection,
	wildcardShadowingRule,
} from './policy/config.js';
import { DenialCounter } from './policy/denials.js';
import { evaluateRead, evaluateWrite } from './policy/evaluate.js';
import {
	GRANT_LEVEL,
	grantWriteRejection,
	grantsFilePath,
	parseGrantsFile,
	withGrant,
	type GrantEntry,
	type GrantKind,
} from './policy/grants.js';
import { canonicalize, readPathSpellings, toAbsolute } from './policy/paths.js';
import { resolveProjectTrustLevel } from './policy/trust.js';
import { renderSandboxHelpText } from './commands.js';
import { showSandboxPanel, type SandboxPanelActions } from './ui/panel.js';
import {
	EDITABLE_KEY_LABEL,
	buildSandboxViewModel,
	viewModelToLines,
	type EditableKey,
} from './ui/view-model.js';
import {
	SANDBOX_WRITE_BRIDGE,
	assertWritable,
	createGuardedWriteOperations,
	createSandboxWriteBridge,
} from './tools/files.js';
import type { ResolvedPolicy } from './policy/types.js';

const log = createLogger('sandbox');

const BLOCKED_HINT = '可用 --no-sandbox 或配置 enabled=false 显式关闭沙箱';

/**
 * 带文件路径参数、且会读文件的工具。
 *
 * `read` 之外的这几个都在 Node 进程内直读文件（`grep` / `find` / `ls` 是 pi 内置，
 * `ffgrep` / `fffind` 来自检索类插件），内核策略在结构上罩不到它们。凭据读拒绝必须在这条
 * 应用层边界上补齐，否则一次 `grep -r ~/.ssh` 就把 ADR-0163 D6 读空了。
 *
 * `edit` 也在里面：pi-edit 的 `readText` 留在进程内（ADR-0163 D13），不拦的话「先读后改」
 * 会先把凭据内容送进上下文与报错文本；它的写本来就被锚点与 denyWrite 拦住，这里堵的是读。
 * `write` 不读文件，不必列。
 */
const PATH_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'edit', 'ffgrep', 'fffind']);

/**
 * pi-edit 的 patch 载荷里的路径标记。
 *
 * 格式以 `extensions/accuracy/edit/impl/row-script.ts` 的 `parsePatch` 为准（不是别的 codex 变体）：
 * 三种头部是 `*** Add File: <path>` / `*** Update File: <path>` / `*** Delete File: <path>`。
 */
const PATCH_PATH_LINE = /^\*\*\*\s+(?:Add|Update|Delete) File:\s*(.+)$/;

/**
 * 取一次工具调用会读到的**全部**路径。
 *
 * 不能只看 `input.path`：pi-edit 的 `edit` 还接受 `multi[].path`（`impl/classic.ts` 的
 * `item.path ?? path`）与 `patch` 载荷（路径在文本里），只查顶层 `path` 会让这两个入口
 * 整条避开凭据读守卫。`patch` 解析不出路径时不静默放行，留一条可查的 warn。
 */
function pathsInputOf(event: ToolCallEvent): string[] {
	if (!PATH_READ_TOOLS.has(event.toolName)) return [];
	const input = event.input as Record<string, unknown>;
	const out: string[] = [];
	const push = (value: unknown): void => {
		if (typeof value === 'string' && value.length > 0) out.push(value);
	};
	push(input.path);
	if (Array.isArray(input.multi)) {
		for (const item of input.multi) push((item as Record<string, unknown> | null)?.path);
	}
	if (typeof input.patch === 'string') {
		const patchPaths = input.patch
			.split('\n')
			.map((line) => PATCH_PATH_LINE.exec(line.trim()))
			.flatMap((match) => (match ? [match[1].trim()] : []));
		if (patchPaths.length === 0) {
			// 解析不出路径 = 这次调用罩不住（不是「无需罩」）。写侧仍由 assertWritable 与内核拦，
			// 但读侧这半条控制确实没跑，必须留痕而不是假装通过。
			log.warn('patch 载荷里没有可预检的路径标记，读守卫未覆盖本次调用', {
				tool: event.toolName,
			});
		}
		out.push(...patchPaths);
	}
	return out;
}

function createSandboxedBashOps(): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout }) {
			if (!existsSync(cwd)) {
				throw new Error(`工作目录不存在：${cwd}`);
			}

			const wrappedCommand = await wrapCommand(command);

			return new Promise((resolve, reject) => {
				const child = spawn('bash', ['-c', wrappedCommand], {
					cwd,
					detached: true,
					stdio: ['ignore', 'pipe', 'pipe'],
				});

				let timedOut = false;
				let timeoutHandle: NodeJS.Timeout | undefined;

				if (timeout !== undefined && timeout > 0) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						if (child.pid) {
							try {
								process.kill(-child.pid, 'SIGKILL');
							} catch {
								child.kill('SIGKILL');
							}
						}
					}, timeout * 1000);
				}

				child.stdout?.on('data', onData);
				child.stderr?.on('data', onData);

				child.on('error', (err) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					reject(err);
				});

				const onAbort = () => {
					if (child.pid) {
						try {
							process.kill(-child.pid, 'SIGKILL');
						} catch {
							child.kill('SIGKILL');
						}
					}
				};

				signal?.addEventListener('abort', onAbort, { once: true });

				child.on('close', (code) => {
					if (timeoutHandle) clearTimeout(timeoutHandle);
					signal?.removeEventListener('abort', onAbort);

					if (signal?.aborted) {
						reject(new Error('aborted'));
					} else if (timedOut) {
						reject(new Error(`timeout:${timeout}`));
					} else {
						resolve({ exitCode: code });
					}
				});
			});
		},
	};
}

export interface TrustInfo {
	trusted: boolean;
	source: string;
	/** 自动信任判定的时间戳（仅 `自动信任` 来源有；审计用）。 */
	decidedAt?: number;
	/** 项目层放宽（关闭沙箱 / 档位 / 白名单 / 读放行）是否获准（= 有明确信任记录或自动信任）。 */
	explicit?: boolean;
}

const TRUST_AUTO_BRIDGE = '__trustGithubRepos';

/** 生产方（`trust-github-repos`）暴露的面：按 cwd 拉取，只读不消费。 */
interface TrustAutoApi {
	decisionFor: (cwd: string) => { trusted: boolean; origins: string[]; at: number } | undefined;
}

/**
 * 信任来源：可观测的那一段。
 *
 * 「自动信任」靠弱依赖桥**拉取**（`trust-github-repos` 按 cwd 留判定，这里需要时去问）；
 * 桥缺席或没有该目录的判定时只报「已信任」，不猜来源——猜来源会让审计变成讲故事
 * （ADR-0163 D10 判据）。刻意不写成「生产方事件里写一份、这里读一份」：`project_trust` 要
 * await `git remote get-url`，读方先跑时推送式桥会静默丢标注（AGENTS.md 第 18 条）。
 *
 * `explicit` 只区分信任来源（trust 记录 / 自动信任 vs pi 默认受信）；2026-12-19 修订后它不再授权放宽
 * （放宽只在用户级配置与 grants.json 生效，见 ADR-0163 修订）。
 */
export function resolveTrustInfo(cwd: string, trusted: boolean, explicit = true): TrustInfo {
	if (!trusted) {
		return {
			trusted: false,
			explicit: false,
			source: '未信任：项目级与祖先链策略整份不加载',
		};
	}
	const api = (globalThis as Record<string, unknown>)[TRUST_AUTO_BRIDGE] as
		TrustAutoApi | undefined;
	const decision = typeof api?.decisionFor === 'function' ? api.decisionFor(cwd) : undefined;
	if (decision?.trusted) {
		return {
			trusted: true,
			explicit: true,
			decidedAt: decision.at,
			source: `自动信任：trust-github-repos（${decision.origins.join(', ') || '白名单 owner'}）`,
		};
	}
	if (!explicit) {
		return {
			trusted: true,
			explicit: false,
			source: '仅 pi 默认受信（无 trust 记录）：项目层可收紧、不能放宽（ADR-0163 修订 2026-12-19）',
		};
	}
	return { trusted: true, explicit: true, source: '已信任（trust.json 记录或本会话确认）' };
}

interface SessionTrust {
	info: TrustInfo;
	/** 是否加载项目级与祖先链策略（无法放宽——放宽只在用户级，ADR-0163 修订 2026-12-19）。 */
	projectTrusted: boolean;
	warning?: string;
}

/**
 * 自建信任闸门（ADR-0163 D10）：pi 的 `isProjectTrusted()` 在没有 trust-requiring 资源的目录上
 * 默认返回 true，不能直接当「可放宽」用；另读 trust.json 判定有无明确记录（见 `policy/trust.ts`）。
 */
function resolveSessionTrust(cwd: string, piTrusted: boolean, home: string): SessionTrust {
	const resolution = resolveProjectTrustLevel({ cwd, piTrusted, home });
	const info = resolveTrustInfo(
		cwd,
		resolution.level !== 'untrusted',
		resolution.level === 'explicit',
	);
	return {
		info,
		projectTrusted: resolution.level !== 'untrusted',
		// 放宽只在用户级生效（ADR-0163 修订 2026-12-19）：信任只决定项目层收紧是否加载。
		warning: resolution.warning,
	};
}

export default function sandboxExtension(pi: ExtensionAPI) {
	pi.registerFlag('no-sandbox', {
		description: '本次启动禁用 OS 级沙箱（调试用）',
		type: 'boolean',
		default: false,
	});

	const localCwd = process.cwd();
	/**
	 * 内置 bash 的选项（`source ~/.profile` 钩子）。
	 *
	 * 单独提出来是因为工具必须按**会话 cwd**（`sessionCwd`）建，不能用加载时的 `process.cwd()`：
	 * 策略锚点来自 `ctx.cwd`，两者不一致时工具会在锚点外跑（命令里的写全被判越界）。
	 */
	const bashSpawnHook = ({ command, cwd, env }: BashSpawnContext) => ({
		command: `source ~/.profile\n${command}`,
		cwd,
		env: { ...env, PI_SPAWN_HOOK: '1' },
	});
	/** 仅作为工具**定义**（schema / 描述）的来源；执行一律按 `sessionCwd` 重建。 */
	const localBash = createBashTool(localCwd, { spawnHook: bashSpawnHook });

	let activation: SandboxActivation = { state: 'disabled', reason: '会话尚未启动' };
	let policy: ResolvedPolicy | undefined;
	let trust: TrustInfo | undefined;
	/** 会话 cwd：工具替换必须按它建，不能用加载时的 process.cwd()。 */
	let sessionCwd = localCwd;

	/** 会话临时放行（ADR-0163 D11）：只在本会话内追加，落会话分支 entry，不写长期配置。 */
	const grants: { domains: string[]; writePaths: string[]; readPaths: string[] } = {
		domains: [],
		writePaths: [],
		readPaths: [],
	};

	/** 本会话拦截计数（`/sandbox` 与状态栏的 `拦:N` 来源）。 */
	const denials = new DenialCounter();

	/** 最近一次拿到的 UI 上下文（工具 execute 里没有 ctx，但 `拦:N` 要实时刷新）。 */
	let uiCtx: Pick<ExtensionContext, 'ui'> | undefined;

	/** 统一写状态栏：只有这一处决定颜色与文案（避免 5 处手写漂移）。 */
	function applyStatus(target?: typeof uiCtx): void {
		const ctx = target ?? uiCtx;
		if (!ctx) return;
		const color =
			activation.state === 'active'
				? 'accent'
				: activation.state === 'failed'
					? 'error'
					: 'dim';
		ctx.ui.setStatus(
			'sandbox',
			ctx.ui.theme.fg(
				color,
				statusText(activation, backendName(process.platform), denials.count),
			),
		);
	}

	/** 记一次拦截（并立刻刷新状态栏，让 `拦:N` / `拒:N` 当场可见）。 */
	function recordDenial(
		kind: 'read' | 'write' | 'exec',
		detail: string,
		failClosed = false,
	): void {
		denials.record(kind, detail, { failClosed });
		log.warn(
			'拦截计数：kind=%s total=%d failClosed=%s detail=%s',
			kind,
			denials.count,
			failClosed,
			detail,
			{
				kind,
				total: denials.count,
				failClosed,
				detail,
			},
		);
		applyStatus();
	}

	function withGrants(base: ResolvedPolicy): ResolvedPolicy {
		// `off` 是内核级全禁（ADR-0163 D2）：域名放行不得在它之下扩充白名单，否则「off 档下
		// 域名放行不生效」的提示与面板文案都会变成假话（sandbox-runtime 拿到非空白名单就会
		// 注入代理、只放行这些域名）。
		const domainGrants = base.network.mode === 'off' ? [] : grants.domains;
		if (
			domainGrants.length === 0 &&
			grants.writePaths.length === 0 &&
			grants.readPaths.length === 0
		)
			return base;
		const merged: ResolvedPolicy = {
			...base,
			network: {
				...base.network,
				allowedDomains: Array.from(
					new Set([...base.network.allowedDomains, ...domainGrants]),
				),
			},
			filesystem: {
				...base.filesystem,
				allowWrite: Array.from(
					new Set([...base.filesystem.allowWrite, ...grants.writePaths]),
				),
			},
		};
		// 读放行需要同时收缩 denyRead（运行期只懂 denyRead），不能只追加 allowRead
		return applyReadGrants(merged, grants.readPaths);
	}

	/**
	 * 从**当前分支**重建会话临时放行（ADR-0163 D11）。
	 *
	 * 必须用 `getBranch()` 而不是 `getEntries()`：后者返回会话文件里的全部 entry（含其它分支），
	 * 用它会把人已经切走的那条分支上的放行重放到当前分支——放行是放宽，泄漏方向最坏。
	 */
	function restoreGrants(ctx: Pick<ExtensionContext, 'sessionManager'>): void {
		grants.domains.length = 0;
		grants.writePaths.length = 0;
		grants.readPaths.length = 0;
		for (const entry of ctx.sessionManager.getBranch()) {
			const custom = entry as {
				type?: string;
				customType?: string;
				data?: { kind?: string; value?: string };
			};
			if (custom.type !== 'custom' || custom.customType !== 'sandbox-grant') continue;
			if (!custom.data?.value) continue;
			if (custom.data.kind === 'domain') grants.domains.push(custom.data.value);
			else if (custom.data.kind === 'write') grants.writePaths.push(custom.data.value);
			else if (custom.data.kind === 'read') grants.readPaths.push(custom.data.value);
		}
	}

	/**
	 * 读一份待回写的配置文件。
	 *
	 * `strict: true` ：非 strict 时一个逗号写错会被读成 `null`，接下来的写回就成了「整份覆盖」，
	 * 用户的其它配置静默丢失。这里宁可大声失败——抛错由面板/命令边界转成可见错误。
	 */
	function readConfigObject(file: string): Record<string, unknown> {
		try {
			return (readJsonFile(file, { strict: true }) as Record<string, unknown> | null) ?? {};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`配置文件不是合法 JSON，已拒绝写回（避免整份覆盖）：${file}（${message}）`,
			);
		}
	}

	/** 授权表文件路径（与用户级 config.json 同目录）。 */
	function grantsFile(): string {
		const paths = resolveConfigPaths('sandbox', {
			cwd: sessionCwd,
			homeDir: process.env.HOME ?? homedir(),
		});
		return grantsFilePath(paths.userFile);
	}

	/**
	 * 落盘一条**用户授权**到 grants.json（ADR-0163 修订 2026-12-19）。
	 * 授权绑定当前 cwd（anchor），只在同一目录启动的会话生效；只追加不删。
	 */
	function persistGrant(kind: GrantKind, value: string): void {
		const file = grantsFile();
		const current = readConfigObject(file);
		const existing = parseGrantsFile(file, []);
		const entry: GrantEntry = {
			kind,
			target: value,
			cwd: canonicalize(sessionCwd),
			grantedAt: new Date().toISOString(),
		};
		const merged = withGrant(existing, entry);
		if (!merged.added) {
			log.info('授权已存在，未重复写入', { kind, value, file });
			return;
		}
		current.grants = merged.grants;
		writeJsonAtomic(file, current);
		log.warn('用户授权已写入', {
			command: '/sandbox allow',
			kind,
			value,
			cwd: entry.cwd,
			file,
		});
	}

	async function reinitialize(ctx: {
		cwd: string;
		isProjectTrusted: () => boolean;
	}): Promise<void> {
		if (!policy) return;
		const home = process.env.HOME ?? homedir();
		const projectTrust = resolveSessionTrust(ctx.cwd, ctx.isProjectTrusted(), home);
		trust = projectTrust.info;
		if (projectTrust.warning) log.warn('项目信任解析告警：%s', projectTrust.warning);
		policy = withGrants(
			loadSandboxPolicy({
				cwd: ctx.cwd,
				home,
				projectTrusted: projectTrust.projectTrusted,
			}),
		);
		if (activation.state !== 'active') return;
		try {
			await initializeBackend(policy);
		} catch (error) {
			activation = {
				state: 'failed',
				reason: `重载策略失败：${error instanceof Error ? error.message : error}`,
			};
			log.error('重载策略失败：%s', activation.reason);
		}
	}

	function blockedMessage(): string {
		const reason = activation.state === 'failed' ? activation.reason : '沙箱未启用';
		return `沙箱拒绝执行：${reason}（${BLOCKED_HINT}）`;
	}

	pi.registerTool({
		...localBash,
		name: 'bash',
		label: 'bash（沙箱）',
		async execute(id, params, signal, onUpdate) {
			// fail-closed：平台支持但后端不可用时不允许退回无沙箱执行（ADR-0163 D5）。
			if (mustBlockTools(activation)) {
				recordDenial('exec', blockedMessage(), true);
				throw new Error(blockedMessage());
			}
			if (activation.state !== 'active') {
				return createBashTool(sessionCwd, { spawnHook: bashSpawnHook }).execute(
					id,
					params,
					signal,
					onUpdate,
				);
			}
			const sandboxedBash = createBashTool(sessionCwd, {
				operations: createSandboxedBashOps(),
			});
			return sandboxedBash.execute(id, params, signal, onUpdate);
		},
	});

	const localWrite = createWriteTool(localCwd);
	pi.registerTool({
		...localWrite,
		name: 'write',
		label: 'write（沙箱）',
		async execute(id, params, signal, onUpdate) {
			if (mustBlockTools(activation)) {
				recordDenial('write', blockedMessage(), true);
				throw new Error(blockedMessage());
			}
			if (activation.state !== 'active' || !policy) {
				return createWriteTool(sessionCwd).execute(id, params, signal, onUpdate);
			}
			// 应用层先给可读原因；真正的落盘在内核策略下由 worker 执行。
			const target = toAbsolute(params.path, sessionCwd, process.env.HOME ?? homedir());
			assertWritable(target, policy, recordDenial);
			const tool = createWriteTool(sessionCwd, {
				operations: createGuardedWriteOperations(
					() => policy as ResolvedPolicy,
					recordDenial,
				),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	// 进程型交接**不做**：长驻 agent 进程（org 唤醒的成员 pi）需要调模型 API，域名不可预知；
	// 而 `@anthropic-ai/sandbox-runtime` 0.0.26 在配置层表达不了「网络不按域名收窄」
	// （schema 要求 `network.allowedDomains` 必填，空数组即全禁，通配 `*` 被拒又被匹配器无视）。
	// 包进沙箱的成员会「起得来但每一次模型请求都被拒」——那比不包更糟，故成员按自己的 cwd 自建策略。

	// 受控写入口：`@zenone/pi-edit` 若在，它在落盘时拉取这里（沙箱缺席则自己落盘）。
	// `failed` 态必须继续「在场」——报缺席会让 pi-edit 退回裸写（ADR-0163 D5/D13）。
	(globalThis as Record<string, unknown>)[SANDBOX_WRITE_BRIDGE] = createSandboxWriteBridge(() => {
		if (activation.state === 'active' && policy) return { state: 'active', policy };
		if (activation.state === 'failed') return { state: 'blocked', reason: blockedMessage() };
		return { state: 'off' };
	}, recordDenial);

	// `edit`：**不在加载期注册**——pi 的 `detectExtensionConflicts` 会对同名工具直接报错
	// （“Tool "edit" conflicts with …/edit/index.ts”）；而 pi-edit 存在时它本来就走
	// `__sandboxWrite` 桥落盘（内核级，ADR-0163 D13）。所以：到 `session_start` 看运行期工具表，
	// `edit` 是内置的 → 注册这份替换；已有扩展版 → 不动。
	let editRegistered = false;

	function registerConfinedEdit(): void {
		const localEdit = createEditTool(localCwd);
		pi.registerTool({
			...localEdit,
			name: 'edit',
			label: 'edit（沙箱）',
			async execute(id, params, signal, onUpdate) {
				if (mustBlockTools(activation)) {
					recordDenial('write', blockedMessage(), true);
					throw new Error(blockedMessage());
				}
				if (activation.state !== 'active' || !policy) {
					return createEditTool(sessionCwd).execute(id, params, signal, onUpdate);
				}
				const tool = createEditTool(sessionCwd, {
					operations: {
						async readFile(absolutePath) {
							const decision = evaluateRead(absolutePath, policy as ResolvedPolicy);
							if (!decision.allowed) {
								recordDenial('read', decision.reason);
								throw new Error(decision.reason);
							}
							const { readFile } = await import('node:fs/promises');
							return readFile(absolutePath);
						},
						// 与 `write` 工具同一条落盘路径（应用层判定 + worker 内核执行），不另写一份：
						// 两份实现会让「哪些失败算拦截」这类语义漂移。
						writeFile: createGuardedWriteOperations(
							() => policy as ResolvedPolicy,
							recordDenial,
						).writeFile,
						async access(absolutePath) {
							const { access } = await import('node:fs/promises');
							await access(absolutePath);
						},
					},
				});
				return tool.execute(id, params, signal, onUpdate);
			},
		});
	}

	// 读拒绝必须在**所有**能读文件的工具上生效，不能只护 `read`：`grep` / `find` / `ls`（pi 内置）
	// 与 `ffgrep` / `fffind`（检索类插件）都在 Node 进程内直读文件，内核策略招不住它们，
	// 一次 `grep -r ~/.ssh` 就能把 D6 的「凭据读也 deny」读空。
	pi.on('tool_call', (event, ctx) => {
		// `failed`（后端不可用 / 启动目录过宽）同样要判：D5 的 fail-closed 不能只覆盖
		// bash/write/edit——读守卫若在这一态静默失效，`read ~/.ssh/id_rsa` 反而比启用态更容易成功。
		if (!policy) return undefined;
		const activePolicy = policy;
		if (activation.state !== 'active' && !mustBlockTools(activation)) return undefined;
		const paths = pathsInputOf(event);
		if (paths.length === 0) return undefined;
		const home = process.env.HOME ?? homedir();
		const cwd = ctx?.cwd ?? sessionCwd;
		// 逐个判：patch / multi 可能一次碰多个文件，只检查第一个等于没检查。
		// 同一路径还要判 pi 读工具可能回退的拼写变体（Unicode 空格 / macOS 变体），
		// 否则变体拼写会绕过 denyRead 后被 pi 规范化打开真实文件。
		for (const path of paths) {
			const spellings = readPathSpellings(path);
			// 空列表 = 路径解不出拼写（畸形 `file://` URL）：兜不住的调用不放行，按 fail-closed 拒绝。
			if (spellings.length === 0) {
				const reason = `无法解析 file:// URL 路径，读守卫按拒绝处理：${path}`;
				log.warn('读取被拒绝', { tool: event.toolName, path, kind: 'undecodable-url' });
				recordDenial('read', reason);
				return { block: true, reason };
			}
			for (const spelling of spellings) {
				const target = toAbsolute(spelling, cwd, home);
				const decision = evaluateRead(target, activePolicy);
				if (decision.allowed) continue;
				log.warn('读取被拒绝', {
					tool: event.toolName,
					path: target,
					kind: decision.kind,
					rule: decision.rule,
				});
				recordDenial('read', decision.reason);
				return { block: true, reason: decision.reason };
			}
		}
		return undefined;
	});

	pi.on('user_bash', () => {
		if (mustBlockTools(activation)) {
			// 不能靠抛错告知：pi 的 TUI 在 `emitUserBash` 外包了 `catch{return}`（命令与提示一起消失）。
			// 边界处把拒绝转成带原因的失败结果，才让「为什么没跑」进 pane（ADR-0163 D5）。
			const reason = blockedMessage();
			recordDenial('exec', reason, true);
			return {
				result: { output: reason, exitCode: 1, cancelled: false, truncated: false },
			};
		}
		if (activation.state !== 'active') return;
		return { operations: createSandboxedBashOps() };
	});

	/**
	 * 初始化失败的统一收口（`session_start` 与 `/sandbox on` 共用）：
	 * - 失败态走同一个 `decideActivation`（`initError` 分支），状态只有一处来源；
	 * - 探测依赖一次并把失败原因 + 依赖快照直接拼进 error message 落盘；
	 * - 返回本次探测结果，供调用方（如面板 toggle）复用，避免紧接着再探测一次。
	 */
	function handleInitFailure(
		phase: 'session_start' | '手动启用',
		error: unknown,
		ctx: Pick<ExtensionContext, 'ui'>,
		opts: { configEnabled: boolean; flagDisabled: boolean; cwd: string; home: string },
	): BackendStatus {
		const message = error instanceof Error ? error.message : String(error);
		const backend = backendName(process.platform);
		const failed = decideActivation({
			platform: process.platform,
			configEnabled: opts.configEnabled,
			flagDisabled: opts.flagDisabled,
			cwd: opts.cwd,
			home: opts.home,
			initError: message,
		});
		activation = failed;
		const probe = probeBackend();
		const reason = failed.state === 'active' ? '' : failed.reason;
		log.error(
			'初始化失败（%s）：%s（backend=%s cwd=%s dependenciesOk=%s rg=%s）',
			phase,
			message,
			backend,
			opts.cwd,
			probe.dependenciesOk,
			probe.ripgrepPath ?? 'none',
			{
				state: activation.state,
				reason,
				initError: message,
				backend,
				cwd: opts.cwd,
				dependencies: probe.dependenciesOk,
				ripgrepPath: probe.ripgrepPath,
			},
		);
		if (failed.state !== 'active') ctx.ui.notify(failed.reason, 'error');
		applyStatus(ctx);
		return probe;
	}

	pi.on('session_start', async (_event, ctx) => {
		const home = process.env.HOME ?? homedir();
		const flagDisabled = pi.getFlag('no-sandbox') as boolean;
		sessionCwd = ctx.cwd;
		uiCtx = ctx;
		denials.reset();

		// `edit` 工具：运行期工具表里 `edit` 还是内置的 → 注册我们的封装（内核级落盘）；
		// 已有扩展版（pi-edit）→ 不动，它的落盘走 `__sandboxWrite` 桥。
		if (!editRegistered && typeof pi.getAllTools === 'function') {
			const existingEdit = pi.getAllTools().find((tool) => tool.name === 'edit');
			if (existingEdit && !existingEdit.sourceInfo.path.startsWith('builtin:')) {
				log.info('edit 由其它扩展提供，落盘经 __sandboxWrite 桥', {
					source: existingEdit.sourceInfo.path,
				});
			} else {
				registerConfinedEdit();
				editRegistered = true;
				log.info('注册受控 edit 工具（内置 edit 的替换）');
			}
		}
		// 三种放行同源同生命周期：漏清 read 会让凭据目录的读放行漂到下一个会话（ADR-0163 D11）。
		restoreGrants(ctx);
		const projectTrust = resolveSessionTrust(ctx.cwd, ctx.isProjectTrusted(), home);
		trust = projectTrust.info;
		if (projectTrust.warning) log.warn('项目信任解析告警：%s', projectTrust.warning);
		policy = withGrants(
			loadSandboxPolicy({
				cwd: ctx.cwd,
				home,
				projectTrusted: projectTrust.projectTrusted,
			}),
		);
		log.info(
			'信任状态：trusted=%s explicit=%s source=%s',
			projectTrust.info.trusted,
			projectTrust.info.explicit,
			projectTrust.info.source,
			{
				trusted: projectTrust.info.trusted,
				explicit: projectTrust.info.explicit,
				source: projectTrust.info.source,
				decidedAt: projectTrust.info.decidedAt,
			},
		);
		const backend = backendName(process.platform);

		const early = decideActivation({
			platform: process.platform,
			configEnabled: policy.enabled,
			flagDisabled,
			cwd: policy.anchor,
			home,
		});

		if (early.state === 'unsupported') {
			activation = early;
			ctx.ui.notify(`沙箱未启用：${early.reason}`, 'warning');
			applyStatus(ctx);
			log.warn(
				'启用判定：state=%s backend=%s cwd=%s reason=%s',
				early.state,
				backend,
				policy.anchor,
				early.reason,
				{
					state: early.state,
					reason: early.reason,
					backend,
					cwd: policy.anchor,
				},
			);
			return;
		}
		if (early.state === 'disabled' || early.state === 'failed') {
			activation = early;
			ctx.ui.notify(
				`沙箱未启用：${early.reason}`,
				early.state === 'failed' ? 'error' : 'info',
			);
			applyStatus(ctx);
			log.warn(
				'启用判定：state=%s backend=%s cwd=%s reason=%s',
				early.state,
				backend,
				policy.anchor,
				early.reason,
				{
					state: early.state,
					reason: early.reason,
					backend,
					cwd: policy.anchor,
				},
			);
			return;
		}

		try {
			await initializeBackend(policy);
			activation = { state: 'active' };
			ctx.ui.notify('沙箱已启用', 'info');
			applyStatus(ctx);
			const probe = probeBackend();
			log.info(
				'启用判定：state=%s backend=%s cwd=%s dependenciesOk=%s rg=%s',
				activation.state,
				backend,
				policy.anchor,
				probe.dependenciesOk,
				probe.ripgrepPath ?? 'none',
				{
					state: activation.state,
					backend,
					cwd: policy.anchor,
					dependencies: probe.dependenciesOk,
					ripgrepPath: probe.ripgrepPath,
				},
			);
		} catch (error) {
			handleInitFailure('session_start', error, ctx, {
				configEnabled: policy.enabled,
				flagDisabled,
				cwd: policy.anchor,
				home,
			});
		}
	});

	// 分支切换（`/tree`、rewind）只发 `session_tree`，不发 `session_start`：不在这里重算，
	// 被切走那条分支上的会话放行会在内存里继续生效（ADR-0163 D11 的「不泄漏到新分支」）。
	pi.on('session_tree', async (_event, ctx) => {
		restoreGrants(ctx);
		await reinitialize(ctx);
		applyStatus(ctx);
		log.info('分支切换：会话放行按新分支重建', {
			domains: grants.domains.length,
			writePaths: grants.writePaths.length,
			readPaths: grants.readPaths.length,
		});
	});

	pi.on('session_shutdown', async () => {
		await resetBackend();
		activation = { state: 'disabled', reason: '会话已结束' };
	});

	// 命令与快捷键拿到的 ctx 类型不同（ExtensionCommandContext / ExtensionContext），
	// 这里只依赖三者都用得到的最小面：ui、cwd、isProjectTrusted。
	type SandboxCtx = Pick<ExtensionContext, 'ui'> & {
		cwd: string;
		isProjectTrusted: () => boolean;
	};

	// ── 命令面：只有一个 `/sandbox` + 子命令（对齐 `/org`：功能增，命令数不增） ──
	// 子命令表在 commands.ts（面板内 `?` 与 `/sandbox ?` 同源，ADR-0139 D6）。

	async function enableSandbox(ctx: SandboxCtx): Promise<BackendStatus | undefined> {
		if (activation.state === 'active') {
			ctx.ui.notify('沙箱已是启用状态', 'info');
			return undefined;
		}
		const home = process.env.HOME ?? homedir();
		const projectTrust = resolveSessionTrust(ctx.cwd, ctx.isProjectTrusted(), home);
		trust = projectTrust.info;
		if (projectTrust.warning) log.warn('项目信任解析告警：%s', projectTrust.warning);
		policy = withGrants(
			loadSandboxPolicy({
				cwd: ctx.cwd,
				home,
				projectTrusted: projectTrust.projectTrusted,
			}),
		);
		const flagDisabled = pi.getFlag('no-sandbox') as boolean;
		// 手动启用同样要过 D5 的前置门禁：不过的话「平台不支持 / 目录过宽」会变成 `failed`，
		// 而 `failed` 会把受控工具全部拒掉——比「不启用」更糟，且只有 /sandbox off 能退出。
		// `configEnabled` 传 true：配置里的 enabled=false 是「不自动启用」，不否决人的显式开启。
		const early = decideActivation({
			platform: process.platform,
			configEnabled: true,
			flagDisabled,
			cwd: policy.anchor,
			home,
		});
		if (early.state !== 'active') {
			activation = early;
			applyStatus(ctx);
			ctx.ui.notify(
				`沙箱未启用：${early.reason}`,
				early.state === 'failed' ? 'error' : 'warning',
			);
			log.warn('手动启用被拒：state=%s reason=%s', early.state, early.reason, {
				state: early.state,
				reason: early.reason,
			});
			return undefined;
		}
		try {
			await initializeBackend(policy);
			activation = { state: 'active' };
			applyStatus(ctx);
			ctx.ui.notify('沙箱已启用（对之后启动的操作生效）', 'info');
			log.info('手动启用：state=%s cwd=%s', activation.state, policy.anchor, {
				state: activation.state,
				cwd: policy.anchor,
			});
			return undefined;
		} catch (error) {
			return handleInitFailure('手动启用', error, ctx, {
				configEnabled: true,
				flagDisabled,
				cwd: policy.anchor,
				home,
			});
		}
	}

	async function disableSandbox(ctx: SandboxCtx): Promise<void> {
		await resetBackend();
		activation = { state: 'disabled', reason: '本次会话手动禁用' };
		// 必须传 `undefined`：pi 只在 text === undefined 时 delete 条目，空串会留下一条
		// 永久空状态行（`dist/core/footer-data-provider.js` 的 setExtensionStatus）。
		ctx.ui.setStatus('sandbox', undefined);
		ctx.ui.notify('沙箱已禁用（对之后启动的操作生效）', 'warning');
		log.warn('手动禁用');
	}

	/**
	 * 写放行（含跨锚点）的目标校验：目标是 `/` 或包含主目录 → 拒绝（等于关掉沙箱）；
	 * 其余放行由 deny 恒优先兜底（`evaluateWrite`，ADR-0163 修订 2026-12-19）。
	 *
	 * 锚点不再是唯一授权来源：放宽的合法性来自**用户显式签发**（会话弹框 / grants.json），
	 * 所以跨锚点写（如写另一个目录）可以经弹框或用户授权表放行。
	 */
	function writeGrantRejection(absolute: string): string | undefined {
		return grantWriteRejection(absolute, process.env.HOME ?? homedir());
	}

	async function allowGrant(
		kind: 'domain' | 'write' | 'read',
		value: string,
		ctx: ExtensionCommandContext,
	): Promise<void> {
		if (!value) {
			ctx.ui.notify(`缺少要放行的值\n\n${renderSandboxHelpText()}`, 'warning');
			return;
		}
		// 与 `/sandbox` 面板同样按需解析：状态页能拿到的策略这里也必须能拿到。
		if (!policy)
			policy = loadSandboxPolicy({ cwd: ctx.cwd, home: process.env.HOME ?? homedir() });

		// 规范化只做一次，三个分支共用：提示里写的 `~/some/dir` 不能落成 `<cwd>/~/some/dir`。
		const normalized =
			kind === 'domain'
				? value.trim().toLowerCase()
				: canonicalize(toAbsolute(value, sessionCwd, process.env.HOME ?? homedir()));
		if (kind === 'domain') {
			// 与配置层同一个 `domainPatternRejection`：写错形态的域名在库侧静默永不命中，
			// 放它过去会让回执说「已放行」而实际一次都连不上（也挡住 `/sandbox allow domain *`）。
			const rejection = domainPatternRejection(normalized);
			if (rejection) {
				log.warn('域名放行被拒：形态不合法', { value, normalized });
				ctx.ui.notify(`未放行：${rejection}`, 'warning');
				return;
			}
		}
		if (kind === 'write') {
			const rejection = writeGrantRejection(normalized);
			if (rejection) {
				log.warn('写放行被拒：目标越界', { value, normalized });
				ctx.ui.notify(`未放行：${rejection}`, 'warning');
				return;
			}
		}
		// 读放行与配置层同一套语义（同一个 `readGrantRejection`）：完整覆盖某条 denyRead 才会
		// 生效；部分放行内核表达不了，放它过去会变成「视图放行、内核仍拒」（ADR-0163 D11）。
		if (kind === 'read') {
			const rejection = readGrantRejection(policy.filesystem.denyRead, normalized);
			if (rejection) {
				log.warn('读放行被拒：放行值不会生效', { value, normalized });
				ctx.ui.notify(`未放行：${rejection}`, 'warning');
				return;
			}
		}

		const options = [
			{ value: 'session', label: '会话（本会话有效）' },
			{ value: 'grant', label: '用户授权（绑定当前目录 → grants.json）' },
			{ value: 'deny', label: '拒绝' },
		];

		const choice = await showSelect(ctx, `放行 ${kind}：${value}`, options, {
			noAgentDefault: 'deny',
			detail: '放宽只在用户级生效（ADR-0163 修订 2026-12-19）：项目级配置不能放宽。用户授权绑定当前 cwd，只在本目录启动的会话生效。',
		});
		if (!choice || choice.value === 'deny') {
			ctx.ui.notify('未放行（已拒绝）', 'info');
			return;
		}
		if (choice.value === 'session') {
			if (kind === 'domain') grants.domains.push(normalized);
			else if (kind === 'write') grants.writePaths.push(normalized);
			else grants.readPaths.push(normalized);
			pi.appendEntry('sandbox-grant', { kind, value: normalized });
		} else {
			// 写回的是原文（解析时会再规范化一次），所以这里用 `value` 而不是 `normalized`。
			try {
				persistGrant(kind, value);
			} catch (error) {
				// 边界转换：授权表不是合法 JSON 时 `persistGrant` 会拒绝写回（避免整份覆盖）。
				// 这里必须把原因喊出来，不能继续走「已放行」的回执。
				const message = error instanceof Error ? error.message : String(error);
				log.error('放行未写入：%s', message);
				ctx.ui.notify(`未放行：${message}`, 'error');
				return;
			}
		}
		await reinitialize(ctx);
		// `off` 档下追加域名不会生效（内核拿到的仍是空名单），别让人误以为已放行。
		if (kind === 'domain' && policy.network.mode === 'off') {
			ctx.ui.notify(
				`已写入 ${value}（${choice.label}），但网络档位为 off：域名放行不生效，需把 network.mode 改成 allowlist`,
				'warning',
			);
			return;
		}
		// 命中 denyWrite（含三条内置硬 deny）时放行永远不会生效——`deny` 恒优先于 `allow`。
		// 不说明的话回执会变成「已放行 .git/hooks」，而实际上 write/edit 仍然被拒（ADR-0163 D7/D8）。
		if (kind === 'write') {
			const decision = evaluateWrite(normalized, policy);
			if (!decision.allowed) {
				ctx.ui.notify(
					`已记录写放行 ${value}（${choice.label}），但它不会生效：${decision.reason}`,
					'warning',
				);
				return;
			}
		}
		// 放行子树里还压着通配 deny：那条规则内核移不掉，放行只对未被它罩住的部分有效。
		if (kind === 'read' && policy) {
			const shadowing = wildcardShadowingRule(policy.filesystem.denyRead, normalized);
			if (shadowing) {
				ctx.ui.notify(
					`已放行 ${kind}：${value}（${choice.label}），但通配读拒绝规则 ${shadowing} 仍罩住其中一部分（内核移不掉它）`,
					'warning',
				);
				return;
			}
		}
		ctx.ui.notify(`已放行 ${kind}：${value}（${choice.label}）`, 'info');
	}

	function currentModel(probe: BackendStatus = probeBackend()) {
		return buildSandboxViewModel({
			activation,
			policy,
			backend: backendName(process.platform),
			dependencies: { ok: probe.dependenciesOk, ripgrepPath: probe.ripgrepPath },
			trust,
			denials,
		});
	}

	/** 一条策略键落在配置文件的哪个段（network / filesystem）。 */
	function sectionOf(key: EditableKey): 'network' | 'filesystem' {
		return key === 'allowedDomains' || key === 'deniedDomains' ? 'network' : 'filesystem';
	}

	/** 放宽键 → 授权 kind（这些键在面板 `a` 里写入用户授权表，不写项目配置）。 */
	const KEY_GRANT_KIND: Partial<Record<EditableKey, GrantKind>> = {
		allowedDomains: 'domain',
		allowWrite: 'write',
		allowRead: 'read',
	};

	function readArray(file: string, key: EditableKey): string[] {
		const current = readConfigObject(file);
		const section = current[sectionOf(key)] as Record<string, unknown> | undefined;
		const list = section?.[key];
		return Array.isArray(list) ? (list as string[]) : [];
	}

	function writeArray(file: string, key: EditableKey, values: string[]): void {
		const current = readConfigObject(file);
		const section = (current[sectionOf(key)] as Record<string, unknown> | undefined) ?? {};
		section[key] = values;
		current[sectionOf(key)] = section;
		writeJsonAtomic(file, current);
	}

	function configFile(scope: 'user' | 'project'): string {
		const paths = resolveConfigPaths('sandbox', {
			cwd: sessionCwd,
			homeDir: process.env.HOME ?? homedir(),
		});
		return scope === 'project' ? paths.projectFile : paths.userFile;
	}

	/** 面板里的编辑动作：追加 / 删除都**回写配置文件或授权表**，再重新解析并重装内核。 */
	function buildEditActions(ctx: ExtensionCommandContext): SandboxPanelActions {
		return {
			async add(key) {
				const label = EDITABLE_KEY_LABEL[key];
				const grantKind = KEY_GRANT_KIND[key];
				const scope = await showSelect(
					ctx,
					grantKind
						? `追加${label}（用户授权，绑定当前目录）`
						: `追加${label}到哪个配置？`,
					grantKind
						? [
								{ value: 'grant', label: '用户授权（绑定当前目录 → grants.json）' },
								{ value: 'deny', label: '取消' },
							]
						: [
								{ value: 'user', label: '用户级（~/.pi/agent，所有项目）' },
								...(trust?.trusted
									? [{ value: 'project', label: '项目级（<cwd>/.pi，只能收紧）' }]
									: []),
								{ value: 'deny', label: '取消' },
							],
					{
						noAgentDefault: 'deny',
						// 未受信时「项目级」不出现，必须把原因写进正文（ADR-0163 D11）。
						detail: grantKind
							? '放宽只在用户级生效（ADR-0163 修订 2026-12-19）：项目级配置不能放宽；授权绑定当前 cwd。'
							: trust?.trusted
								? undefined
								: '「项目级」不可用：当前目录未被信任（项目策略整份不加载）。',
					},
				);
				if (!scope || scope.value === 'deny') return null;

				const hint = sectionOf(key) === 'network' ? 'example.com' : '~/some/dir 或 .';
				const value = (await ctx.ui.input(`追加${label}`, hint))?.trim();
				if (!value) return null;

				// 三个入口（配置文件 / `/sandbox allow` / 面板 `a`）必须同一套校验：否则配置写进去后
				// 在解析时被丢弃（只留一条告警），面板回执却成了「已追加」（ADR-0163 D8/D11）。
				const target = canonicalize(
					toAbsolute(value, sessionCwd, process.env.HOME ?? homedir()),
				);
				const rejection =
					key === 'allowedDomains' || key === 'deniedDomains'
						? domainPatternRejection(value.trim().toLowerCase())
						: key === 'allowWrite'
							? writeGrantRejection(target)
							: key === 'allowRead'
								? readGrantRejection(policy?.filesystem.denyRead ?? [], target)
								: undefined;
				if (rejection) {
					log.warn('面板追加条目被拒：不会生效', { key, value, reason: rejection });
					return { model: currentModel(), notice: `未追加：${rejection}` };
				}

				if (grantKind) {
					const file = grantsFile();
					const existing = parseGrantsFile(file, []);
					const merged = withGrant(existing, {
						kind: grantKind,
						target: value,
						cwd: canonicalize(sessionCwd),
						grantedAt: new Date().toISOString(),
					});
					if (!merged.added) {
						return {
							model: currentModel(),
							notice: `${label}里已有 ${value}（未重复写入）`,
						};
					}
					const current = readConfigObject(file);
					current.grants = merged.grants;
					writeJsonAtomic(file, current);
					await reinitialize(ctx);
					log.warn('面板追加用户授权', { key, value, file });
					return {
						model: currentModel(),
						notice: `已追加${label} ${value} → ${file}（${GRANT_LEVEL}，绑定 ${canonicalize(sessionCwd)}）`,
					};
				}

				const file = configFile(scope.value === 'project' ? 'project' : 'user');
				const values = readArray(file, key);
				if (values.includes(value)) {
					return {
						model: currentModel(),
						notice: `${label}里已有 ${value}（未重复写入）`,
					};
				}
				writeArray(file, key, [...values, value]);
				await reinitialize(ctx);
				log.warn('面板追加条目', { key, value, file });
				return { model: currentModel(), notice: `已追加${label} ${value} → ${file}` };
			},
			async remove(edit) {
				if (edit.file === 'default') {
					return {
						model: currentModel(),
						notice: '内置规则不可删（凭据 deny / 硬 deny）',
					};
				}
				// 用户授权（grants.json）按 kind + 规范化目标从授权表里删。
				if (edit.level === GRANT_LEVEL) {
					const kind = KEY_GRANT_KIND[edit.key];
					if (!kind) {
						return { model: currentModel(), notice: '未知授权类型，未删除' };
					}
					const file = grantsFile();
					const home = process.env.HOME ?? homedir();
					const target = canonicalize(toAbsolute(edit.value, sessionCwd, home));
					const existing = parseGrantsFile(file, []);
					const same = (grant: GrantEntry): boolean => {
						if (grant.kind !== kind) return false;
						if (grant.kind === 'domain') {
							return (
								grant.target.trim().toLowerCase() ===
								edit.value.trim().toLowerCase()
							);
						}
						return canonicalize(toAbsolute(grant.target, sessionCwd, home)) === target;
					};
					const next = existing.filter((grant) => !same(grant));
					if (next.length === existing.length) {
						return {
							model: currentModel(),
							notice: `授权表里没找到 ${edit.value}（可能已被手动改过）`,
						};
					}
					const current = readConfigObject(file);
					current.grants = next;
					writeJsonAtomic(file, current);
					await reinitialize(ctx);
					log.warn('面板删除用户授权', { key: edit.key, value: edit.value, file });
					return { model: currentModel(), notice: `已从 ${file} 删除授权 ${edit.value}` };
				}
				const values = readArray(edit.file, edit.key);
				const next = values.filter((entry) => entry !== edit.value);
				if (next.length === values.length) {
					return {
						model: currentModel(),
						notice: `文件里没找到 ${edit.value}（可能已被手动改过）`,
					};
				}
				writeArray(edit.file, edit.key, next);
				await reinitialize(ctx);
				log.warn('面板删除条目', { key: edit.key, value: edit.value, file: edit.file });
				return { model: currentModel(), notice: `已从 ${edit.file} 删除 ${edit.value}` };
			},
			async toggle() {
				let probe: BackendStatus | undefined;
				if (activation.state === 'active') await disableSandbox(ctx);
				else probe = await enableSandbox(ctx);
				const notice =
					activation.state === 'active'
						? '已开启沙箱（本次会话）'
						: activation.state === 'disabled'
							? `已关闭沙箱（本次会话）：${activation.reason}`
							: `未启用沙箱：${activation.reason}`;
				return {
					model: currentModel(probe),
					notice,
				};
			},
		};
	}

	async function showStatus(ctx: ExtensionCommandContext): Promise<void> {
		if (!policy)
			policy = loadSandboxPolicy({ cwd: ctx.cwd, home: process.env.HOME ?? homedir() });
		// 信任来源按需重取：`project_trust` 要 await `git remote get-url`，可能在本会话
		// `session_start` 之后才落定；只在启动时取一次会让「自动信任」标注一直缺一条。
		// 拉取式桥的读方必须自己决定「什么时候问」，这正是它比推送式强的地方。
		trust = resolveSessionTrust(
			ctx.cwd,
			ctx.isProjectTrusted(),
			process.env.HOME ?? homedir(),
		).info;
		const model = currentModel();
		await showSandboxPanel(ctx, {
			model,
			fallbackLines: viewModelToLines(model),
			actions: buildEditActions(ctx),
		});
	}

	pi.registerCommand('sandbox', {
		description: '沙箱：状态面板 / on / off / allow（`?` 看全部子命令）',
		handler: async (args, ctx) => {
			const argv = (args ?? '').trim().split(/\s+/).filter(Boolean);
			const [sub = '', ...rest] = argv;
			switch (sub) {
				case '':
					await showStatus(ctx);
					return;
				case 'on':
					await enableSandbox(ctx);
					return;
				case 'off':
					await disableSandbox(ctx);
					return;
				case 'allow': {
					const [kind, ...values] = rest;
					if (kind !== 'domain' && kind !== 'write' && kind !== 'read') {
						ctx.ui.notify(
							`用法：/sandbox allow <domain|write|read> <值>\n\n${renderSandboxHelpText()}`,
							'warning',
						);
						return;
					}
					await allowGrant(kind, values.join(' ').trim(), ctx);
					return;
				}
				case '?':
				case 'help':
					ctx.ui.notify(renderSandboxHelpText(), 'info');
					return;
				default:
					ctx.ui.notify(`未知子命令：${sub}\n\n${renderSandboxHelpText()}`, 'warning');
			}
		},
	});

	pi.registerShortcut('alt+s', {
		description: '沙箱：启用态下按一次禁用（启用请走 /sandbox on）',
		handler: async (ctx) => {
			if (activation.state === 'active') {
				await disableSandbox(ctx);
				return;
			}
			ctx.ui.notify('提示：用 /sandbox on 启用沙箱', 'info');
		},
	});
}
