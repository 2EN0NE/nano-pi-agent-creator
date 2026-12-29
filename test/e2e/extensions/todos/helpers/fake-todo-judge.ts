/**
 * todos e2e 辅助扩展 — 假判定模型 provider（只替换外部模型服务商）
 *
 * 位置遵循 AGENTS.md「测试辅助扩展放在 test/e2e/extensions/<target>/helpers/」：
 * 运行器的依赖拷贝按 `extensions` 递归 → 按插件的 `helpers` 子目录 → 共享 `test/e2e/helpers`
 * 的顺序解析（见 run-e2e.sh 的依赖拷贝段），三处都能被 `--extensions "...fake-todo-judge"` 命中。
 *
 * 走 pi 真实 classifier 传输路径（`registerProvider({ classifiers })`），不触网、无需 Key。
 *
 * 环境变量：
 *   FAKE_JUDGE_PROBABILITY  所有 bool 题统一返回的概率（默认 0.95）
 *   FAKE_JUDGE_MARK         每次被调用追加一行到该文件（断言「有没有调用模型」）
 */
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type {
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
} from '@earendil-works/pi-ai';

const API = 'fake-todo-judge-api';
const PROVIDER = 'fake-judge';
const MODEL_ID = 'fake-1';

export default function (pi: ExtensionAPI) {
	const probability = Number(process.env.FAKE_JUDGE_PROBABILITY ?? '0.95');

	const classify = async (
		_model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
	): Promise<ClassifierResult> => {
		if (process.env.FAKE_JUDGE_MARK) {
			appendFileSync(process.env.FAKE_JUDGE_MARK, `${probability}\n`);
		}
		// 按题目键回包：完成判定是「每个候选一道 done:<id> 题」
		const answers: Record<string, { type: 'bool'; value: boolean; probability: number }> = {};
		for (const key of Object.keys(
			(context as { questions?: Record<string, unknown> }).questions ?? {},
		)) {
			answers[key] = { type: 'bool', value: probability >= 0.5, probability };
		}
		return {
			api: API,
			provider: PROVIDER,
			model: MODEL_ID,
			timestamp: Date.now(),
			answers: answers as never,
			stopReason: 'stop',
			usage: {
				input: 10,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as ClassifierResult;
	};

	pi.registerProvider(PROVIDER, {
		name: 'Fake Todo Judge',
		baseUrl: 'http://localhost:0',
		apiKey: 'fake-key',
		models: [
			{
				type: 'classifier',
				id: MODEL_ID,
				name: 'Fake Todo Judge 1',
				api: API,
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 64000,
			},
		],
		classifiers: { [API]: { classify } },
	});
}
