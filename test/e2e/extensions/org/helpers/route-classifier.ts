import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	const api = 'org-route-fixture';
	const provider = 'org-route-fixture';
	const model = 'route';
	pi.registerProvider(provider, {
		apiKey: 'fixture',
		baseUrl: 'http://localhost:0',
		models: [
			{
				type: 'classifier',
				id: model,
				name: 'Route fixture',
				api,
				input: ['text'],
				contextWindow: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		classifiers: {
			[api]: {
				async classify(_model, context) {
					const marker = process.env.ORG_ROUTE_FIXTURE_CALLS!;
					appendFileSync(marker, 'called\n');
					for (let i = 0; i < 100 && !existsSync(`${marker}.continue`); i++)
						await setTimeout(20);
					const scope = context.questions.scope;
					const choice =
						scope?.type === 'choice'
							? (Object.keys(scope.criteria).find(
									(key) => key.endsWith('/worker') || key === 'smoke:smoke-tag',
								) ?? 'none')
							: 'none';
					return {
						api,
						provider,
						model,
						timestamp: Date.now(),
						stopReason: 'stop',
						answers: {
							scope: {
								type: 'choice',
								choice,
								confidence: 0.95,
								probabilities: { [choice]: 0.95 },
							},
						},
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
			},
		},
	});
}
