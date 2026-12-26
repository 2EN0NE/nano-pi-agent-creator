/**
 * 启用判定：把「平台 / 配置 / flag / 目录 / 初始化结果」压成一个状态。
 *
 * 语义按 ADR-0163 D5 收窄：
 * - 平台不支持（Windows 等）→ `unsupported`：**不启用**，受控工具回到无沙箱并给可见提示；
 * - 平台支持但无法应用（初始化失败、启动目录过宽）→ `failed`：受控工具必须被**拒绝**。
 *
 * 该文件是纯函数，便于单测穷举矩阵；真正的副作用在后端与扩展入口。
 */

import { isTooWideCwd } from './defaults.js';

export type SandboxActivation =
	| { state: 'active' }
	| { state: 'disabled'; reason: string }
	| { state: 'unsupported'; reason: string }
	| { state: 'failed'; reason: string };

export interface ActivationInput {
	platform: string;
	configEnabled: boolean;
	flagDisabled: boolean;
	cwd: string;
	home?: string;
	/** 已尝试初始化并失败时的错误信息。 */
	initError?: string;
}

export function isSupportedPlatform(platform: string): boolean {
	return platform === 'darwin' || platform === 'linux';
}

/** 受控工具是否必须拒绝执行（fail-closed）。 */
export function mustBlockTools(activation: SandboxActivation): boolean {
	return activation.state === 'failed';
}

export function decideActivation(input: ActivationInput): SandboxActivation {
	const home = input.home ?? process.env.HOME ?? '';

	if (input.flagDisabled) {
		return { state: 'disabled', reason: '本次启动由 --no-sandbox 禁用' };
	}
	if (!input.configEnabled) {
		return { state: 'disabled', reason: '配置中 enabled=false' };
	}
	if (!isSupportedPlatform(input.platform)) {
		return {
			state: 'unsupported',
			reason: `平台 ${input.platform} 没有可用的内核后端（仅 macOS Seatbelt / Linux Bubblewrap）`,
		};
	}
	if (isTooWideCwd(input.cwd, home)) {
		return {
			state: 'failed',
			reason: `启动目录过宽（${input.cwd}），无法作为放权锚点；请在具体项目目录启动 pi`,
		};
	}
	if (input.initError) {
		return { state: 'failed', reason: `沙箱初始化失败：${input.initError}` };
	}
	return { state: 'active' };
}

/**
 * 状态栏文案：必须以半角 `|` 开头（仓内约定）。
 *
 * 第 3 参是本会话的拦截次数（`DenialCounter.count`）：为 0 时**不占位**
 *（没拦截就不该有噪声）；`active` 态追加 `拦:N`（策略拦截），`failed` 态追加 `拒:N`
 *（fail-closed 连带拒绝，避免把「沙箱未就绪拒了 N 次」误读为「沙箱拦住 N 次违规」）。
 */
export function statusText(activation: SandboxActivation, backend: string, blocked = 0): string {
	switch (activation.state) {
		case 'active':
			return `|沙箱:${backend}${blocked > 0 ? ` 拦:${blocked}` : ''}`;
		case 'failed':
			return `|沙箱:失败${blocked > 0 ? ` 拒:${blocked}` : ''}`;
		case 'unsupported':
			return '|沙箱:不支持';
		default:
			return '|沙箱:关';
	}
}
