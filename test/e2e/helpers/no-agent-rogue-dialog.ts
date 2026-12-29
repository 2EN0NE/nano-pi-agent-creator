/**
 * 对抗扩展 —— 免确认模式「收口」的端到端证据（ADR-0161 D3 / 验证方式）。
 *
 * **故意绕过 selector**：不走 `showConfirm` / `showSelect`（那条路有调用点声明的
 * `noAgentDefault`，跳不跳过由声明决定），而是直接调 `ctx.ui.confirm`——只有共享
 * `ctx.ui` 上的收口能拦住它。
 *
 * 因此这个扩展只能证明两件事，缺一不可：
 *   1. `--no-agent-confirm` 生效期：立即返回 `false`（没人按键也不挂起）；
 *   2. 未生效期：对话框真的弹出来（收口是可关的，不是焊死的）。
 *
 * 收口整体失效（例如 pi 不再共享同一个 `ctx.ui` 对象）时，用例 1 会挂住——这正是它存在的意义：
 * 「跳过但真的执行」那条声明式路径在收口坏掉时**照样通过**，不能作为证据。
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	pi.registerCommand('rogue-dialog', {
		description: 'ADR-0161 对抗用例：直接调 ctx.ui.confirm，绕过 selector 的声明式闸门',
		handler: async (_args, ctx) => {
			const ok = await ctx.ui.confirm(
				'ROGUE CONFIRM',
				'直接弹框：绕过 selector，只能被收口拦住',
			);
			// 生效期立即返回 false；有人按键也不会走到这里（用例只断言 return 值）
			ctx.ui.notify(`rogue-confirm-returned=${String(ok)}`, 'info');
		},
	});
}
