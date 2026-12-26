/**
 * OS 后端封装：本仓唯一的内核封装路径（ADR-0163 D1）。
 *
 * 只在这里接触 `@anthropic-ai/sandbox-runtime`；其它模块拿到的都是普通字符串与布尔值，
 * 这样「有没有真在沙箱里」只有一处可查，也不会出现第二条内核封装路径。
 */

import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { createLogger } from '@zenone/pi-logger';
import type { ResolvedPolicy } from '../policy/types.js';

const log = createLogger('sandbox:backend');

/**
 * 把 Node 的 `process.platform` 映射成 runtime 自己的 `Platform` 词表。
 *
 * 注意 runtime 用的是 `'macos' | 'linux' | 'windows' | 'unknown'`，而 Node 给的是
 * `'darwin' | 'linux' | 'win32'`——直接透传会让 `isSupportedPlatform` 恒为 false，
 * 于是沙箱在 macOS 上"没有可用后端"。这是踩过的坑，映射只此一处。
 */
export function toRuntimePlatform(platform: string): 'macos' | 'linux' | 'windows' | 'unknown' {
	if (platform === 'darwin') return 'macos';
	if (platform === 'linux') return 'linux';
	if (platform === 'win32') return 'windows';
	return 'unknown';
}

/** 后端名：来自平台，而不是配置值（ADR-0163 D5 判据）。 */
export function backendName(platform: string): string {
	if (platform === 'darwin') return 'macos-seatbelt';
	if (platform === 'linux') return 'linux-bubblewrap';
	return 'none';
}

export interface BackendStatus {
	name: string;
	supported: boolean;
	dependenciesOk: boolean;
	initialized: boolean;
	/** 探测到的 `rg` 路径（未找到时 undefined）。 */
	ripgrepPath?: string;
}

const MISSING_OR_UNEXECUTABLE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP']);

/**
 * 判一个路径是否为「常规且可执行的文件」。
 *
 * 相比 `spawnSync('which', ['rg'])`：
 * - 不依赖外部 `which`（极简 `PATH` 只有 `rg` 目录而无 `/usr/bin` 时也能命中）；
 * - 用 `statSync().isFile()` 排除同名可执行目录（`accessSync(dir, X_OK)` 对目录会通过）；
 * - 仅把预期的缺失/权限类 errno（ENOENT/ENOTDIR/EACCES/ELOOP）判为 false，
 *   未知 IO 错误（如 EIO）记录 warn 后上抛，不静默伪装成「缺 rg」。
 */
function isExecutableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
		if (code && MISSING_OR_UNEXECUTABLE_CODES.has(code)) return false;
		log.warn(
			'探测可执行文件遇到非预期 IO 错误（path=%s code=%s）',
			candidate,
			code ?? 'unknown',
		);
		throw error;
	}
}

/**
 * 解析 `rg`（ripgrep）可执行路径。
 *
 * `@anthropic-ai/sandbox-runtime` 默认只做 `spawnSync('which', ['rg'])`（查进程 `PATH`）。
 * 但 pi 自己会把内置下载的 `rg` 放在 `<agentDir>/bin/rg`（默认 `~/.pi/agent/bin/rg`），
 * 仅在 `bash` 工具的 `getShellEnv()` 里追加进子进程 `PATH`，**pi 主进程的 `process.env.PATH`
 * 本身并没有它**。宿主未额外装系统 `rg` 时，`initialize()` 就会报缺 `rg` 而进入 fail-closed。
 *
 * 解析顺序：进程 `PATH` 上的常规可执行 `rg` → pi 管理的 `<PI_CODING_AGENT_DIR|~/.pi/agent>/bin/rg`。
 */
export function resolveRipgrepCommand(
	env: NodeJS.ProcessEnv = process.env,
	home: string = env.HOME ?? homedir(),
): string | undefined {
	const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
	for (const dir of pathEntries) {
		const candidate = join(dir, 'rg');
		if (isExecutableFile(candidate)) return candidate;
	}
	const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent');
	const managed = join(agentDir, 'bin', 'rg');
	return isExecutableFile(managed) ? managed : undefined;
}

/**
 * 探测依赖（`rg` 在 macOS/Linux 都是必需的）。不会初始化沙箱。
 *
 * 注意：`SandboxManager.checkDependencies()` 内部读取本机 `process.platform`、不接受平台参数。
 * 当调用方传入与当前宿主机不同的 `platform` 时（如跨平台单测），不能把本机的检查结果张冠李戴，
 * 只在 `platform === process.platform` 时做真实依赖探测。
 */
export function probeBackend(platform: string = process.platform): BackendStatus {
	const supported = SandboxManager.isSupportedPlatform(toRuntimePlatform(platform));
	if (!supported || platform !== process.platform) {
		return {
			name: backendName(platform),
			supported,
			dependenciesOk: false,
			initialized: platform === process.platform && SandboxManager.getConfig() !== undefined,
		};
	}
	let ripgrepPath: string | undefined;
	try {
		ripgrepPath = resolveRipgrepCommand();
	} catch (error) {
		// 边界转换：probeBackend 是只读状态快照，非预期 IO 错误记 warn 后按未就绪返回，不中断面板/日志。
		log.warn('探测 rg 路径失败：%s', error instanceof Error ? error.message : String(error));
	}
	const dependenciesOk =
		Boolean(ripgrepPath) &&
		SandboxManager.checkDependencies(ripgrepPath ? { command: ripgrepPath } : undefined);
	return {
		name: backendName(platform),
		supported,
		dependenciesOk,
		initialized: SandboxManager.getConfig() !== undefined,
		ripgrepPath,
	};
}

/** 把解析后的策略喂给后端。抛错由调用方转成 `failed` 状态。 */
export async function initializeBackend(policy: ResolvedPolicy): Promise<void> {
	await SandboxManager.reset().catch(() => {
		/* 未初始化时 reset 可能抛错，忽略 */
	});
	const ripgrepPath = resolveRipgrepCommand();
	await SandboxManager.initialize({
		network: {
			allowedDomains: policy.network.allowedDomains,
			deniedDomains: policy.network.deniedDomains,
		},
		filesystem: {
			denyRead: policy.filesystem.denyRead,
			allowWrite: policy.filesystem.allowWrite,
			denyWrite: policy.filesystem.denyWrite,
		},
		...(ripgrepPath ? { ripgrep: { command: ripgrepPath } } : {}),
	});
	log.info(
		'后端已初始化（backend=%s mode=%s allowedDomains=%d allowWrite=%d rg=%s）',
		backendName(process.platform),
		policy.network.mode,
		policy.network.allowedDomains.length,
		policy.filesystem.allowWrite.length,
		ripgrepPath ?? 'default',
		{
			backend: backendName(process.platform),
			mode: policy.network.mode,
			allowedDomains: policy.network.allowedDomains.length,
			allowWrite: policy.filesystem.allowWrite.length,
			ripgrepPath,
		},
	);
}

/** 用内核策略包裹一条 shell 命令。 */
export async function wrapCommand(command: string): Promise<string> {
	return SandboxManager.wrapWithSandbox(command);
}

/*
 * 进程型交接**在这里没有实现**（ADR-0163 D13 的补充已按此更正）：
 * 长驻 agent 进程（org 唤醒的成员 pi）要调模型 API，provider 域名不可预知；而
 * `@anthropic-ai/sandbox-runtime` 0.0.26 表达不了「网络不按域名收窄」——
 *   - 配置 schema 要求 `network.allowedDomains` 必填，空数组即全禁、省略则整份校验失败；
 *   - 通配 `*` 被 `domainPatternSchema` 拒绝，且代理的 `matchesDomainPattern` 只认 `*.example.com`。
 * 包进沙箱的成员会「起得来但每一次模型请求都被拒」，比不包更糟；成员按自己的 cwd 自建策略。
 */

export async function resetBackend(): Promise<void> {
	try {
		await SandboxManager.reset();
	} catch (error) {
		log.warn('后端清理失败：%s', error instanceof Error ? error.message : String(error));
	}
}
