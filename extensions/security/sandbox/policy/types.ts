/**
 * 沙箱策略的类型定义。
 *
 * 形状对应配置文件 `~/.pi/agent/extensions-data/sandbox/config.json` 与
 * `<cwd>/.pi/extensions-data/sandbox/config.json`（ADR-0163 D6/D7）。
 */

/** 网络档位。`off` 全禁；`allowlist` 默认拒绝 + 白名单；`open` 在本后端表达不了通配放行，解析期降级为 `allowlist` 并告警（保留键名以兼容旧配置）。 */
export type NetworkMode = 'off' | 'allowlist' | 'open';

export interface RawNetworkConfig {
	mode?: NetworkMode;
	allowedDomains?: string[];
	deniedDomains?: string[];
}

export interface RawFilesystemConfig {
	denyRead?: string[];
	/** 显式读放行：凭据路径默认可拒绝，这里逐条开洞（如给 SSH git 开 `~/.ssh`）。 */
	allowRead?: string[];
	allowWrite?: string[];
	denyWrite?: string[];
}

export interface SandboxRawConfig {
	enabled?: boolean;
	network?: RawNetworkConfig;
	filesystem?: RawFilesystemConfig;
	/** 用户级配置：按 cwd 精确匹配的开关覆盖（只在用户级生效，项目层出现即忽略）。 */
	cwdOverrides?: unknown;
}

/** 一条生效规则带上它的来源，供 `/sandbox` 展示（ADR-0163 D9 判据）。 */
export interface RuleSource {
	/** 规则所属维度，如 `filesystem.allowWrite`。 */
	key: string;
	/** 命中的配置文件绝对路径；内置默认值记为 `default`。 */
	file: string;
	/** 该规则来自哪一层（用户级 / 祖先目录 / cwd 项目级 / 内置默认），供 `/sandbox` 展示。 */
	level: string;
	/** 该文件提供的最终值（已规范化，喂给内核的就是它）。 */
	value: string;
	/**
	 * 配置文件里写的**原文**（如 `.` / `~/x`）。
	 *
	 * 只在规范化后与 `value` 不同的键上出现（`allowWrite` / `allowRead`）：面板删条目要按原文
	 * 回写配置文件，拿绝对路径去比永远对不上（ADR-0163 D8 的面板编辑）。
	 */
	raw?: string;
}

/** 解析后的、可直接喂给 `@anthropic-ai/sandbox-runtime` 的策略。 */
export interface ResolvedPolicy {
	enabled: boolean;
	/** 启用判定来自哪里（默认 / 用户级 enabled / 用户级 cwdOverrides），供 `/sandbox` 点名来源。 */
	enabledSource?: string;
	/** 放权锚点：cwd。所有写白名单条目必须落在它之内或内置缓存白名单里（ADR-0163 D8），
	 * 跨锚点写只能来自用户侧授权表（grants.json）。 */
	anchor: string;
	network: {
		mode: NetworkMode;
		allowedDomains: string[];
		deniedDomains: string[];
	};
	filesystem: {
		/** 生效的读拒绝（已扣除 `allowRead` 完整覆盖的条目：运行期只懂 denyRead）。 */
		denyRead: string[];
		/** 显式读放行（命中的路径先于凭据 deny 生效）。 */
		allowRead: string[];
		allowWrite: string[];
		denyWrite: string[];
	};
	/** 解析过程中发现的问题（未知键、无效路径等），必须可见。 */
	warnings: string[];
	/** 每条规则的来源（内置默认值 + 命中文件）。 */
	sources: RuleSource[];
}
