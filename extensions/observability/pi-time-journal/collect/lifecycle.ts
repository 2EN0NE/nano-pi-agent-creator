/**
 * 从 pi 生命周期事件提炼点事件（ADR-0113 D1）。
 *
 * 只记机械事实：**不落 prompt 文本、不落工具参数、不落屏幕内容**。
 * 不订阅 `message_update`（token 级高频）——生成跨度只用 `message_end` 的
 * `AssistantMessage.timestamp + durationMs`（后者是 monotonic 响应总时长）。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import type {
	ApprovalRecord,
	GenRecord,
	PromptRecord,
	RawRecord,
	ToolRecord,
	LabelRecord,
	TurnRecord,
} from './types.ts';

const log = createLogger('pi-time-journal');

export interface LifecycleSink {
	/** 接收点事件（内存队列，由 flush 落盘）。 */
	push(record: RawRecord): void;
}

export interface LifecycleOptions {
	/** 当前 cwd 的读取器（会话可能被切换，所以每次事件现取）。 */
	cwdOf: (ctx: ExtensionContext) => string;
	sink: LifecycleSink;
	/** 生成跨度缺失时的回调（ADR-0113 D7：契约违反必须可见）。 */
	onGenMissing?: (info: { model: string; cwd: string; ts: number }) => void;
	/** 当前会话 id（`label` 记录据此可回溯到会话；取不到返回空串）。 */
	sessionId?: (ctx: ExtensionContext) => string;
}

/** 注册生命周期订阅；返回取消函数。 */
export function wireLifecycle(pi: ExtensionAPI, opts: LifecycleOptions): () => void {
	const offs: Array<() => void> = [];

	offs.push(
		pi.on('input', (event, ctx) => {
			const rec: PromptRecord = {
				t: 'prompt',
				ts: Date.now(),
				src: event.source,
				len: event.text.length,
				cwd: opts.cwdOf(ctx),
			};
			opts.sink.push(rec);
		}),
	);

	const appr = (ph: ApprovalRecord['ph']) => (event: { kind: string }, ctx: ExtensionContext) => {
		const rec: ApprovalRecord = {
			t: 'appr',
			ts: Date.now(),
			ph,
			kind: event.kind,
			cwd: opts.cwdOf(ctx),
		};
		opts.sink.push(rec);
	};
	offs.push(pi.on('ui_prompt_start', appr('start')));
	offs.push(pi.on('ui_prompt_end', appr('end')));

	offs.push(
		pi.on('tool_execution_end', (event, ctx) => {
			const ms = typeof event.durationMs === 'number' ? event.durationMs : 0;
			const rec: ToolRecord = {
				t: 'tool',
				ts: Date.now() - ms,
				name: event.toolName,
				ms,
				err: event.isError,
				cwd: opts.cwdOf(ctx),
			};
			opts.sink.push(rec);
		}),
	);

	offs.push(
		pi.on('session_info_changed', (event, ctx) => {
			const name = typeof event.name === 'string' ? event.name : '';
			if (!name) return;
			const rec: LabelRecord = {
				t: 'label',
				ts: Date.now(),
				sid: opts.sessionId?.(ctx) ?? '',
				name,
				cwd: opts.cwdOf(ctx),
			};
			opts.sink.push(rec);
		}),
	);

	offs.push(
		pi.on('turn_end', (event, ctx) => {
			const rec: TurnRecord = {
				t: 'turn',
				ts: Date.now(),
				idx: event.turnIndex,
				cwd: opts.cwdOf(ctx),
			};
			opts.sink.push(rec);
		}),
	);

	offs.push(
		pi.on('message_end', (event, ctx) => {
			const msg = event.message;
			if (msg.role !== 'assistant') return;
			const startedAt = typeof msg.timestamp === 'number' ? msg.timestamp : undefined;
			const durationMs = typeof msg.durationMs === 'number' ? msg.durationMs : undefined;
			if (startedAt === undefined || durationMs === undefined) {
				// 老会话没有该字段就是没有（ADR-0113 D7）；仅新会话缺失才需可见告警，
				// 由调用方按 session 起始时间判定。
				opts.onGenMissing?.({
					model: `${msg.provider}/${msg.model}`,
					cwd: opts.cwdOf(ctx),
					ts: Date.now(),
				});
				return;
			}
			const usage = (msg as { usage?: { totalTokens?: number; cost?: { total?: number } } })
				.usage;
			const tokens = typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined;
			const cost = typeof usage?.cost?.total === 'number' ? usage.cost.total : undefined;
			const rec: GenRecord = {
				t: 'gen',
				ts: startedAt,
				ms: durationMs,
				model: `${msg.provider}/${msg.model}`,
				stop: String(msg.stopReason ?? 'unknown'),
				cwd: opts.cwdOf(ctx),
				...(tokens === undefined ? {} : { tokens }),
				...(cost === undefined ? {} : { cost }),
			};
			opts.sink.push(rec);
		}),
	);

	return () => {
		for (const off of offs) {
			try {
				off();
			} catch (err) {
				// 卸载是幂等收尾：单个订阅取消失败不应影响其余订阅，但必须留痕
				log.debug('unsubscribe failed: %s', String(err));
			}
		}
	};
}
