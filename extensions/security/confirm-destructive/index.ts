/**
 * Confirm Destructive Actions Extension
 *
 * Prompts for confirmation before destructive session actions (clear, switch, branch).
 * Demonstrates how to cancel session events using the before_* events.
 */

import type {
	ExtensionAPI,
	SessionBeforeSwitchEvent,
	SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import { showConfirmDestructive, showSelect } from '@zenone/pi-selector';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('confirm-destructive');

export default function (pi: ExtensionAPI) {
	pi.on('session_before_switch', async (event: SessionBeforeSwitchEvent, ctx) => {
		log.debug('session_before_switch: reason=%s, hasUI=%s', event.reason, ctx.hasUI);
		if (!ctx.hasUI) return;

		if (event.reason === 'new') {
			log.info('Prompting user to confirm new session (clear)');
			const confirmed = await showConfirmDestructive(
				ctx,
				'Clear session?',
				'This will delete all messages in the current session.',
				// 放行理由：/new 是显式意图，会话内容可经 pi-rewind 找回；阻塞它等于远端永远换不了会话
				{ noAgentDefault: true },
			);

			if (!confirmed) {
				ctx.ui.notify('已取消清除', 'info');
				log.info('User cancelled clear session');
				return { cancel: true };
			}
			log.info('User confirmed clear session');
			return;
		}

		// reason === "resume" - check if there are unsaved changes (messages since last assistant response)
		const entries = ctx.sessionManager.getEntries();
		const hasUnsavedWork = entries.some(
			(e): e is SessionMessageEntry => e.type === 'message' && e.message.role === 'user',
		);
		log.debug('reason=resume, hasUnsavedWork=%s', hasUnsavedWork);

		if (hasUnsavedWork) {
			log.info('Unsaved work detected, prompting user for switch confirmation');
			const confirmed = await showConfirmDestructive(
				ctx,
				'Switch session?',
				'You have messages in the current session. Switch anyway?',
				// 放行理由：切换是可恢复操作（原会话仍在磁盘），阻塞会让远端卡死
				{ noAgentDefault: true },
			);

			if (!confirmed) {
				ctx.ui.notify('已取消切换', 'info');
				log.info('User cancelled session switch due to unsaved work');
				return { cancel: true };
			}
			log.info('User confirmed session switch with unsaved work');
		}
	});

	pi.on('session_before_fork', async (event, ctx) => {
		log.debug(
			'session_before_fork: entryId=%s, hasUI=%s',
			event.entryId?.slice(0, 8),
			ctx.hasUI,
		);
		if (!ctx.hasUI) return;

		const choice = await showSelect(
			ctx,
			`从条目 ${event.entryId.slice(0, 8)} 分叉？`,
			[
				{ value: 'yes', label: '是，创建分叉' },
				{ value: 'no', label: '否，留在当前会话' },
			],
			{
				mode: 'danger',
				// 放行理由：分叉不改写任何既有会话，只是新建分支；阻塞则远端无法派生任务
				noAgentDefault: 'yes',
			},
		);

		if (choice?.value !== 'yes') {
			ctx.ui.notify('已取消分叉', 'info');
			log.info('User cancelled fork from entry %s', event.entryId.slice(0, 8));
			return { cancel: true };
		}
		log.info('User confirmed fork from entry %s', event.entryId.slice(0, 8));
	});
}
