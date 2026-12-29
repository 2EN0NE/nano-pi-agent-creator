/**
 * label-marker — e2e 测试辅助：给当前分支的叶子节点打一个**会话标签**
 * （等价于用户在 `/tree` 里标注，或 `pi-session-tree` 的 `/label` / 快捷键）。
 *
 * 仅用于验证「分支会话标签 → whimsical 状态栏」（ADR-0151），不做其它事。
 * 标签由环境变量 `E2E_SESSION_LABEL` 显式给出：缺省即记 error，**不设回落值**——
 * 回落值会让「env 没传到 pi」的用例照样 PASS，掩盖链路断裂。
 *
 * 为什么在 `turn_start` 打标而不是 `session_start`：新建会话在 `session_start` 时还没有
 * 任何 entry（没有可标的 targetId）。`turn_start` 时用户消息已落盘，叶子就是它。
 * 只打一次（`done` 守卫）：每轮重复 appendLabelChange 会往会话里灌无用条目。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('label-marker');

export default function (pi: ExtensionAPI): void {
	let done = false;

	pi.on('turn_start', (_event, ctx) => {
		if (done) return;
		const label = process.env.E2E_SESSION_LABEL;
		if (!label) {
			// 不设回落值：回落值会让「env 没传到 pi」的用例照样 PASS
			log.error('label-marker: 缺少 E2E_SESSION_LABEL，本会话不打标');
			return;
		}
		const leaf = ctx.sessionManager.getLeafId();
		if (!leaf) {
			log.error('label-marker: 当前没有叶子节点，无法打标');
			return;
		}
		pi.setLabel(leaf, label);
		done = true;
		log.info('label-marker: 已打标 target=%s label=%s', leaf, label);
	});
}
