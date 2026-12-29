import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	const endpoint = process.env.BENCH_ROUTER_MOCK_URL;
	if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint)) {
		throw new Error('Router bench mock requires a loopback endpoint');
	}
	const cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
	pi.registerProvider('router-fixture', {
		baseUrl: endpoint,
		apiKey: 'bench-mock-only', // nosemgrep: security.no-hardcoded-secrets
		api: 'openai-completions',
		models: (process.env.BENCH_ROUTER_MOCK_MODELS ?? 'a,b,c').split(',').map((id) => ({
			id,
			name: id,
			reasoning: false,
			input: ['text'],
			cost,
			contextWindow: 128_000,
			maxTokens: 512,
		})),
	});
	pi.registerProvider('router-judge-fixture', {
		baseUrl: endpoint,
		apiKey: 'bench-mock-only', // nosemgrep: security.no-hardcoded-secrets
		models: [
			{
				type: 'classifier',
				id: 'jev',
				name: 'Mock Jev',
				api: 'typesafe-system-one',
				input: ['text'],
				cost,
				contextWindow: 128_000,
			},
		],
		classifiers: { 'typesafe-system-one': { classify } },
	});
}
