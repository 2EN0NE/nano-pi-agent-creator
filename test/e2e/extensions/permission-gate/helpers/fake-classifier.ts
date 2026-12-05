/**
 * permission-gate e2e 辅助扩展 — 假分类器 provider
 *
 * **只 mock 外部模型服务商**（AGENTS「测试分层原则」允许的唯一 mock 对象）：
 * 通过 `registerProvider({ models: [{ type: 'classifier' … }], classifiers: { … } })`
 * 注册一个真的判定模型 provider，走 pi 的 classifier 传输路径，不触网、不需要 Key。
 *
 * 环境变量：
 *   FAKE_CLASSIFIER_SAFE   返回的「安全」概率（默认 0.95）
 *   FAKE_CLASSIFIER_MARK   每次被调用时追加一行到该文件（断言「有没有调用模型」）
 */
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type {
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
} from '@earendil-works/pi-ai';

const API = 'fake-classifier';
const PROVIDER = 'fake-judge';
const MODEL_ID = 'fake-1';

export default function (pi: ExtensionAPI) {
	const safe = Number(process.env.FAKE_CLASSIFIER_SAFE ?? '0.95');

	const classify = async (
		_model: ClassifierModel<ClassifierApi>,
		_context: ClassifierContext,
	): Promise<ClassifierResult> => {
		// 调用留痕：让 e2e 能断言「该调用时调了 / 不该调用时没调」（文件驱动，不靠屏幕文本）
		if (process.env.FAKE_CLASSIFIER_MARK) {
			appendFileSync(process.env.FAKE_CLASSIFIER_MARK, `${safe}\n`);
		}
		const release = process.env.FAKE_CLASSIFIER_RELEASE;
		for (let i = 0; release && i < 120 && !existsSync(release); i++) await setTimeout(20);
		const base = { api: API, provider: PROVIDER, model: MODEL_ID, timestamp: Date.now() };
		return {
			...base,
			answers: { safe: { type: 'bool', probability: safe } },
			stopReason: 'stop',
			usage: {
				input: 10,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
	};

	pi.registerProvider(PROVIDER, {
		name: 'Fake Judge',
		baseUrl: 'http://localhost:0',
		apiKey: 'fake-key',
		models: [
			{
				type: 'classifier',
				id: MODEL_ID,
				name: 'Fake Judge 1',
				api: API,
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 64000,
			},
		],
		classifiers: { [API]: { classify } },
	});
}
