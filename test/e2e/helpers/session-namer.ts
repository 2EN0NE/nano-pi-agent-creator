/**
 * session-namer — e2e 测试辅助：为当前会话设置显示名（等价于用户在会话选择器里按
 * `app.session.rename` 重命名）。
 *
 * 仅用于验证「重命名后退出卡片是否显示会话名」（quit 模块），不做其它事。
 * 名字必须由环境变量 `E2E_SESSION_NAME` 显式给出：缺省即不设置会话名并记 error，
 * 不设回落值——回落值会让「env 没传到 pi」的用例照样 PASS，掩盖链路断裂。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('session-namer');

export default function (pi: ExtensionAPI): void {
	pi.on('session_start', async (_event, ctx) => {
		const name = process.env.E2E_SESSION_NAME;
		if (!name) {
			// 不设回落值：回落值会让「env 没传到 pi」的用例照样 PASS，掩盖链路断裂
			log.error('session-namer: 缺少 E2E_SESSION_NAME，本会话不设置名称');
			return;
		}
		pi.setSessionName(name);
		log.info(
			'session-namer: 已设置会话名 name=%s now=%s',
			name,
			ctx.sessionManager.getSessionName(),
		);
	});
}
