/**
 * 摘要器「不可用」的显式暴露 — ADR-0103 D5
 *
 * 事故里分类器配错（provider 不存在）是**静默**的：只有每个长消息一条 WARN 日志
 * （`.pi/logs/smart-context_summarize_<日期>.log`），TUI 上什么都没发生，
 * 用户只看到「会话莫名停止」。
 *
 * 契约：同一会话内第一次失败就 notify 一次（带原因），之后静默；
 * 新的 session_start 重置，下一个会话能再提示一次。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	complete: null as null | ((...args: any[]) => Promise<any>),
	config: { classifier: { provider: 'missing-provider', model: 'missing-model' } },
}));

vi.mock('../../../extensions/context/smart-context/src/host-ai.js', () => ({
	getComplete: async () => h.complete,
}));

vi.mock('../../../extensions/context/smart-context/src/config.js', () => ({
	loadConfig: () => h.config,
}));

import { createSummarizer } from '../../../extensions/context/smart-context/src/compression/haiku-summarize.js';

function makeCtx(opts: { hasModel?: boolean; authOk?: boolean } = {}) {
	const notify = vi.fn();
	const model = { provider: 'missing-provider', id: 'missing-model' };
	const ctx = {
		cwd: '/tmp/x',
		signal: undefined,
		ui: { notify },
		modelRegistry: {
			find: () => (opts.hasModel === false ? undefined : model),
			getAll: () => [
				{ provider: 'cli-proxy-api', id: 'deepseek-v4-flash' },
				{ provider: 'cli-proxy-api', id: 'deepseek-v4.1-flash' },
			],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
		},
	} as any;
	return { ctx, notify };
}

beforeEach(() => {
	h.complete = null;
	h.config = { classifier: { provider: 'missing-provider', model: 'missing-model' } };
});

describe('D5 摘要不可用 → 每会话提示一次', () => {
	it('分类器模型不存在：第一次失败 notify 一次并记下原因', async () => {
		const { ctx, notify } = makeCtx({ hasModel: false });
		const s = createSummarizer();

		expect(await s.summarize('x'.repeat(500), ctx)).toBeNull();
		expect(await s.summarize('y'.repeat(500), ctx)).toBeNull();

		expect(notify).toHaveBeenCalledTimes(1);
		const [msg, level] = notify.mock.calls[0];
		expect(level).toBe('warning');
		expect(msg).toContain('missing-provider/missing-model');
		expect(msg).toContain('压缩'); // 说明后果，而不只是「模型不存在」
		expect(s.getUnavailable()).toContain('missing-provider/missing-model');
	});

	it('新的会话（resetSession）→ 允许再提示一次', async () => {
		const { ctx, notify } = makeCtx({ hasModel: false });
		const s = createSummarizer();

		await s.summarize('x'.repeat(500), ctx);
		s.resetSession();
		await s.summarize('y'.repeat(500), ctx);

		expect(notify).toHaveBeenCalledTimes(2);
	});

	it('成功一次后不再报不可用', async () => {
		h.complete = async () => ({ content: [{ type: 'text', text: 'SUMMARY' }] });
		const { ctx, notify } = makeCtx();

		const s = createSummarizer();
		expect(await s.summarize('x'.repeat(500), ctx)).toBe('SUMMARY');
		expect(notify).not.toHaveBeenCalled();
		expect(s.getUnavailable()).toBeNull();
	});

	it('调用抛错也算不可用（带错误摘要）', async () => {
		h.complete = async () => {
			throw new Error('boom-500');
		};
		const { ctx, notify } = makeCtx();

		const s = createSummarizer();
		expect(await s.summarize('x'.repeat(500), ctx)).toBeNull();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(s.getUnavailable()).toContain('boom-500');
	});
});
