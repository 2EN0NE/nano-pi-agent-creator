#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { loadUserConfig, defaultConfigRoot } from '../src/config.ts';
import { callConsolidation, parseCandidatesJson, validateEndpoint } from '../src/llm.ts';
import type { SleepConfig } from '../src/types.ts';
import { modelSamples } from './fixtures.ts';

export interface ModelBenchPlan {
	samples: number;
	groups: Record<string, number>;
	endpointKind: string;
	endpointReason: string;
	requiresExecute: boolean;
}

export function buildModelBenchPlan(config: SleepConfig): ModelBenchPlan {
	const endpoint = validateEndpoint(config.llm);
	const groups: Record<string, number> = { zh: 0, en: 0, mixed: 0 };
	for (const sample of modelSamples) groups[sample.group] = (groups[sample.group] ?? 0) + 1;
	return {
		samples: modelSamples.length,
		groups,
		endpointKind: endpoint.kind,
		endpointReason: endpoint.reason,
		requiresExecute: true,
	};
}

export async function runModelBench(config: SleepConfig): Promise<Record<string, unknown>> {
	const endpoint = validateEndpoint(config.llm);
	if (!endpoint.ok) return { ok: false, error: endpoint.reason, samples: 0, groups: {} };
	const groups: Record<string, { samples: number; hits: number; tokens: number }> = {};
	for (const sample of modelSamples) {
		groups[sample.group] ??= { samples: 0, hits: 0, tokens: 0 };
		const group = groups[sample.group]!;
		group.samples += 1;
		const res = await callConsolidation({
			config: config.llm,
			materials: [sample.material],
		});
		if (!res.ok) continue;
		group.tokens += res.tokens ?? 0;
		const parsed = parseCandidatesJson(res.text ?? '');
		if (!parsed.ok) continue;
		if (
			parsed.candidates.some((c) =>
				sample.expectAny.some((keyword) => c.text.includes(keyword)),
			)
		) {
			group.hits += 1;
		}
	}
	return { ok: true, endpointKind: endpoint.kind, groups, samples: modelSamples.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const rootIndex = process.argv.indexOf('--root');
	const root = rootIndex >= 0 ? process.argv[rootIndex + 1]! : defaultConfigRoot();
	const config = loadUserConfig(root);
	const out = (line: string) => process.stdout.write(`${line}\n`);
	const execute = process.argv.includes('--execute');
	if (!execute) {
		const plan = buildModelBenchPlan(config);
		const payload = {
			planned: true,
			...plan,
			note: '未调用模型；确认后加 --execute 运行模型层 bench',
		};
		if (process.argv.includes('--json')) out(JSON.stringify(payload, null, 2));
		else {
			out(`模型层 bench 计划：${plan.samples} 条样例`);
			out(`端点：${plan.endpointKind} (${plan.endpointReason})`);
			out('未调用模型；加 --execute 显式运行。远端服务还需要配置中允许远端。');
		}
	} else {
		const report = await runModelBench(config);
		if (process.argv.includes('--json')) out(JSON.stringify(report, null, 2));
		else out(`模型层 bench：${JSON.stringify(report)}`);
	}
}
