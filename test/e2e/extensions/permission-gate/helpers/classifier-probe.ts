/**
 * permission-gate e2e 辅助扩展 — 判定模型传输探针
 *
 * 自包含（不 import permission-gate 的内部模块），只证明一件事：
 * **真实 pi 进程里** `ctx.modelRegistry` 能解析到 classifier，且 `classify()` 返回结构化概率。
 * 失败时问题一定在传输层（provider 注册 / models.json / apiKey），不在我们自己的判定逻辑里。
 *
 * 产物：`$PROBE_OUT` 指向的 JSON 文件（文件驱动断言，不靠屏幕文本）。
 */
import { writeFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	pi.on('session_start', async (_event, ctx) => {
		const out = process.env.PROBE_OUT;
		const rec: Record<string, unknown> = {};
		const t0 = Date.now();
		try {
			rec.catalogSize = ctx.modelRegistry.getModelsOfType('classifier').length;
			const model = ctx.modelRegistry.findOfType('classifier', 'fake-judge', 'fake-1');
			rec.found = model ? `${model.provider}/${model.id}` : null;
			rec.baseUrl = model?.baseUrl ?? null;
			if (model) {
				const available = await ctx.modelRegistry.getAvailableOfType(
					'classifier',
					model.provider,
				);
				rec.available = available.map((m) => m.id);
				const res = await ctx.modelRegistry.classify(model, {
					state: { command: 'rm -rf build' },
					questions: {
						safe: {
							type: 'bool',
							instructions: 'Is this command safe?',
							criteria: { true: 'Confined to cwd', false: 'Otherwise' },
						},
					},
				});
				const answer = res.answers?.safe;
				rec.stopReason = res.stopReason;
				rec.probability = answer?.type === 'bool' ? answer.probability : null;
				rec.error = res.errorMessage ?? null;
			}
		} catch (err) {
			rec.threw = err instanceof Error ? err.message : String(err);
		}
		rec.ms = Date.now() - t0;
		if (out) writeFileSync(out, JSON.stringify(rec, null, 2));
	});
}
