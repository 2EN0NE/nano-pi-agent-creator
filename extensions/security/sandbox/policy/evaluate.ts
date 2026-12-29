/**
 * 判定器：把解析后的策略算成「这次读/写能不能做」。
 *
 * 两条硬语义（ADR-0163 D7/D8）：
 * 1. **deny 恒优先**：同时命中 allow 与 deny 时拒绝；
 * 2. **内置硬 deny 不可绕过**：它先于任何 allow 判断，且不在可配置层里。
 *
 * 应用层守卫（`read`/`write`/`edit` 的 tool_call 预检）与 `/sandbox` 的解释都走这里，
 * 保证「视图说的」与「实际判的」是同一份逻辑。
 */

import { canonicalize, isWithin } from './paths.js';
import type { ResolvedPolicy } from './types.js';

export type DenyKind = 'hard-deny' | 'deny-write' | 'deny-read' | 'out-of-anchor';

export type Decision =
	{ allowed: true } | { allowed: false; kind: DenyKind; reason: string; rule?: string };

/** 规则里允许 `*` 通配（运行时只支持简单通配，这里保持同等表达力）。 */
function matchesRule(target: string, rule: string): boolean {
	if (!rule.includes('*')) return isWithin(target, rule);
	const pattern = `^${rule
		.split('*')
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
		.join('.*')}$`;
	return new RegExp(pattern).test(target);
}

function firstMatch(target: string, rules: string[]): string | undefined {
	return rules.find((rule) => matchesRule(target, rule));
}

export function evaluateWrite(target: string, policy: ResolvedPolicy): Decision {
	const absolute = canonicalize(target);

	// 1. denyWrite（内置硬 deny 与配置层条目同表，这里只判命中，不断言来源）
	const hard = firstMatch(absolute, policy.filesystem.denyWrite);
	if (hard) {
		return {
			allowed: false,
			kind: 'deny-write',
			rule: hard,
			// 不能写「内置规则不可配置」：配置层的 denyWrite 条目用户可在面板 `d` 删。
			reason: `目标 ${absolute} 命中写拒绝规则 ${hard}（deny 恒优先于 allow）`,
		};
	}

	// 2. 写白名单
	const allow = firstMatch(absolute, policy.filesystem.allowWrite);
	if (allow) return { allowed: true };

	return {
		allowed: false,
		kind: 'out-of-anchor',
		reason: `目标 ${absolute} 不在 cwd 锚点 ${policy.anchor}、缓存白名单或用户授权（grants）之内（越界写）`,
	};
}

export function evaluateRead(target: string, policy: ResolvedPolicy): Decision {
	const absolute = canonicalize(target);
	// 只看 `denyRead`，**不再**先判 `allowRead`：读放行生效的方式是解析期把被它**完整覆盖**的
	// 规则移出 `denyRead`（`loadSandboxPolicy` / `applyReadGrants`），所以「已放行」在判定侧
	// 就表现为「没有匹配的 deny」。若这里再先判一次 allowRead，一条**没被移出**的通配 deny
	// （如 `denyRead: ["~/.ssh/*"]` 配 `allowRead: ["~/.ssh"]`）会在应用层失效、内核仍拒，
	// 正好制造 ADR-0163 D11 要避免的「视图放行、内核仍拒」分叉。
	const denied = firstMatch(absolute, policy.filesystem.denyRead);
	if (denied) {
		return {
			allowed: false,
			kind: 'deny-read',
			rule: denied,
			reason: `目标 ${absolute} 命中读拒绝规则 ${denied}（凭据路径读即泄露）`,
		};
	}
	// 递归读取的第二种形态：目标本身不是凭据路径，但是某条 denyRead 的**祖先**。
	// `grep` / `find` 这类工具从 `/` 或 `~` 出发会递归读到子目录里的凭据（pi 的 grep 带
	// `--hidden`，`~` 下没有 .gitignore 挡着），只判「目标落在 deny 内」等于把 D7 读侧留空。
	//
	// 锚点内是例外：cwd 是放权区（D6），用户完全可能把某条 denyRead 写在自己的项目里；
	// 那样一来 `grep <锚点>` 会被这条规则整片挡掉，等于「读自己的项目」都要先删配置。
	// 这条残留缺口（锚点内的 denyRead 挡不住递归工具）是既有限制，不由本条引入。
	const enclosing = policy.filesystem.denyRead.find((rule) => isWithin(rule, absolute));
	if (enclosing && !isWithin(absolute, policy.anchor)) {
		return {
			allowed: false,
			kind: 'deny-read',
			rule: enclosing,
			reason: `目标 ${absolute} 是读拒绝规则 ${enclosing} 的祖先（递归读取会读到它）`,
		};
	}
	return { allowed: true };
}
