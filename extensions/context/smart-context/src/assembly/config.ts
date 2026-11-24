/**
 * 装配配置（ADR-0127 D1 / ADR-0129 D4）。
 *
 * 锚点：**仓库根**。它描述的是「这个仓库的模型该怎么被指导」，不是「当前目录的策略」
 * —— 锚会话 cwd 会让每个 worktree 各持一份声明（ADR-0113 D9 同类教训）。
 * `npm run lint:config:anchor` 依赖调用点可见的 `cwd:` 实参，别把它抽成变量。
 */

import { createConfigStore } from '@zenone/pi-config';
import type { ConfigStore } from '@zenone/pi-config';

export interface AssemblyConfig {
	/** 总开关：关掉后不影响压缩（两者独立） */
	enabled: boolean;
	/** 降级链，链尾会被补成 `rule` */
	deciders: string[];
	/** 判定模型的置信度门槛（低于它按 decider-unavailable 降级） */
	minConfidence: number;
	warmup: { enabled: boolean; mode: 'static' | 'generative' };
	notify: { perClassOnce: boolean };
	compression: { enabled: boolean };
	/** 实验臂（默认关）：任务层叠加；预热生成式由 warmup.mode 控制 */
	experiment: { taskLayer: boolean };
	/** 手动 pin 的包（覆盖决策器）；`null`/缺失 = auto */
	pin?: string | null;
}

export const ASSEMBLY_DEFAULTS: AssemblyConfig = {
	enabled: true,
	deciders: ['rule'],
	minConfidence: 0.6,
	warmup: { enabled: false, mode: 'static' },
	notify: { perClassOnce: true },
	compression: { enabled: false },
	experiment: { taskLayer: false },
	pin: null,
};

/** 只读视图：调用方只需要 get()，也避免在类型注解里出现 createConfigStore（门禁会当成解析调用点） */
type AssemblyStore = Pick<ConfigStore<AssemblyConfig>, 'get' | 'save' | 'reload'>;

let store: AssemblyStore | null = null;
let storeRoot: string | null = null;

/** 取（并缓存）装配配置；`root` 必须是仓库根 */
export function assemblyConfig(root: string): AssemblyStore {
	// 键定到仓库根：同一个进程里换 cwd（子目录 / 另一个 worktree）不能复用别人的配置
	if (!store || storeRoot !== root) {
		storeRoot = root;
		// 仓库级配置：worktree 各自 .pi 不可见，必须锚共享仓库根（推导见 paths.ts 的 repoRootFor）
		store = createConfigStore<AssemblyConfig>({
			pluginName: 'smart-context',
			defaults: ASSEMBLY_DEFAULTS,
			cwd: root,
		});
	}
	return store;
}

export function readAssemblyConfig(root: string): AssemblyConfig {
	return assemblyConfig(root).get();
}

/** 测试用：重置缓存（配置可能被外部改动） */
export function resetAssemblyConfigCache(): void {
	store = null;
	storeRoot = null;
}
