/**
 * OS 后端封装：本仓唯一的内核封装路径（ADR-0163 D1）。
 *
 * 只在这里接触 `@anthropic-ai/sandbox-runtime`；其它模块拿到的都是普通字符串与布尔值，
 * 这样「有没有真在沙箱里」只有一处可查，也不会出现第二条内核封装路径。
 */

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
}

/** 探测依赖（`rg` 在 macOS/Linux 都是必需的）。不会初始化沙箱。 */
export function probeBackend(platform: string = process.platform): BackendStatus {
	let supported = false;
	try {
		supported = SandboxManager.isSupportedPlatform(toRuntimePlatform(platform));
	} catch {
		supported = false;
	}
	let dependenciesOk = false;
	try {
		dependenciesOk = supported && SandboxManager.checkDependencies();
	} catch {
		dependenciesOk = false;
	}
	return {
		name: backendName(platform),
		supported,
		dependenciesOk,
		initialized: SandboxManager.getConfig() !== undefined,
	};
}

/** 把解析后的策略喂给后端。抛错由调用方转成 `failed` 状态。 */
export async function initializeBackend(policy: ResolvedPolicy): Promise<void> {
	await SandboxManager.reset().catch(() => {
		/* 未初始化时 reset 可能抛错，忽略 */
	});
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
	});
	log.info('后端已初始化', {
		backend: backendName(process.platform),
		mode: policy.network.mode,
		allowedDomains: policy.network.allowedDomains.length,
		allowWrite: policy.filesystem.allowWrite.length,
	});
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
