import { fileURLToPath } from 'node:url';
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { factDetails, makeFact } from '@zenone/pi-eventlog';

const log = createLogger('continue');

/**
 * 隐形续跑的 customType。
 *
 * `content: []` + `display: false` 使它成为「隐形 marker」：pi-eventlog 的中央过滤
 * 按这个结构判据把它从每次模型请求里摘掉，模型看不到任何新增文本。
 */
const CONTINUE_MARKER = 'continue';

/** 隐藏 custom 消息的正文提取（status 子命令用）。 */
function lastAssistantText(entries: readonly unknown[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as {
			type?: string;
			message?: { role?: string; content?: unknown };
		};
		if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
		const content = entry.message.content;
		if (typeof content === 'string') return content;
		if (Array.isArray(content)) {
			const texts = content
				.filter(
					(block): block is { type: string; text: string } =>
						!!block &&
						typeof block === 'object' &&
						(block as { type?: unknown }).type === 'text' &&
						typeof (block as { text?: unknown }).text === 'string',
				)
				.map((block) => block.text);
			return texts.length > 0 ? texts.join('\n') : undefined;
		}
	}
	return undefined;
}

/**
 * `/continue` 与其他扩展撞名时给出明确提示。
 *
 * 实测（pi 1.5.2）：同名命令不会互相覆盖，pi 会编号成 `continue:1` / `continue:2`，
 * **先注册者占用裸名 `/continue`**。第三方 `pi-invisible-continue` 与我们同名时，
 * 早期局的排查成本很高（命令存在但行为不是这套：没有事件条目、没有 status/help），
 * 所以撞名必须**当场说出来**，并点名让对方卸载。
 */
function warnIfShadowed(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const ownPath = fileURLToPath(import.meta.url);
	let commands: { name: string; sourceInfo?: { path?: string } }[];
	try {
		commands = pi.getCommands?.() ?? [];
	} catch {
		return;
	}
	const sameName = commands.filter((c) => /^continue(:\d+)?$/.test(c.name));
	if (sameName.length === 0) {
		log.warn(`未在命令表里找到 continue 命令（own=${ownPath}）`);
		return;
	}
	const others = sameName.filter((c) => c.sourceInfo?.path && c.sourceInfo.path !== ownPath);
	if (others.length === 0) return;
	const plainOwner = sameName[0]?.sourceInfo?.path;
	const message =
		`/continue 撞名：${others.map((c) => c.sourceInfo?.path).join(', ')}\n` +
		`裸名 /continue 由 ${plainOwner === ownPath ? '本插件' : (plainOwner ?? '(未知)')} 占用。` +
		'请卸载同名扩展（如 pi remove npm:pi-invisible-continue）后 /reload。';
	log.warn(message);
	ctx.ui.notify(message, 'warning');
}

function clip(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

export default function (pi: ExtensionAPI) {
	log.info('Extension loaded — /continue 隐形续跑已注册');

	/**
	 * 发起一次隐形续跑。
	 *
	 * 语义（与 pi-invisible-continue 对齐）：空闲时立即开始，忙时经 native follow-up
	 * 排队到轮末 —— 而不是静默丢弃。丢弃会让「人敲了命令但什么都没发生」变成
	 * 不可观测的黑洞，而排队留得下 `deliverAs` 这个事实。
	 */
	async function resume(ctx: ExtensionContext, channel: 'command' | 'shortcut'): Promise<void> {
		const fact = makeFact({
			kind: 'resume',
			writer: 'continue',
			channel,
			mode: ctx.mode,
			detail: { deliveredAs: 'followUp' },
		});
		try {
			await pi.sendMessage(
				{
					customType: CONTINUE_MARKER,
					content: [],
					display: false,
					details: factDetails(fact),
				},
				{ triggerTurn: true, deliverAs: 'followUp' },
			);
			log.info(`隐形续跑已发出（channel=${channel}, idle=${ctx.isIdle()}）`);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.error(`隐形续跑失败：${message}`);
			ctx.ui.notify(`续跑失败：${message}`, 'error');
		}
	}

	function helpText(): string {
		return [
			'/continue         隐形续跑（模型看不到任何新增文本）',
			'/continue status  显示空闲状态与最后一条助手回复',
			'/continue help    显示本说明',
		].join('\n');
	}

	pi.registerCommand('continue', {
		description: '隐形续跑：不向模型注入任何文本',
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const sub = args.trim().toLowerCase();

			if (sub === 'help') {
				ctx.ui.notify(helpText(), 'info');
				return;
			}

			if (sub === 'status') {
				let last: string | undefined;
				try {
					last = lastAssistantText(ctx.sessionManager.getEntries());
				} catch (err) {
					log.warn(
						'读取会话条目失败：',
						err instanceof Error ? err.message : String(err),
					);
				}
				ctx.ui.notify(
					[
						'[continue] 状态',
						`  空闲：${ctx.isIdle() ? 'yes' : 'no'}`,
						`  最后一条助手回复：${last ? clip(last) : '(none)'}`,
					].join('\n'),
					'info',
				);
				return;
			}

			if (sub) {
				ctx.ui.notify(`未知子命令：${sub}\n\n${helpText()}`, 'warning');
				return;
			}

			await resume(ctx, 'command');
		},
	});

	// session_start 时注册（消除加载顺序竞险：hub 在所有扩展工厂函数执行后才挂载）
	pi.on('session_start', (_event, ctx) => {
		warnIfShadowed(pi, ctx);
		const shortcutHub = (
			globalThis as { __shortcutsApi?: { register?: (opts: unknown) => void } }
		).__shortcutsApi;
		const handler = (ctx: ExtensionContext): void => {
			void resume(ctx, 'shortcut');
		};
		if (shortcutHub?.register) {
			shortcutHub.register({
				name: 'continue',
				keys: ['c'],
				description: 'agent 停止时继续（隐形续跑）',
				handler,
			});
		} else {
			pi.registerShortcut('shift+alt+enter', {
				description: 'agent 停止时继续（隐形续跑）',
				handler,
			});
		}
	});
}
