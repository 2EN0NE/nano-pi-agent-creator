import { readFileSync, writeFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { ClassifierContext, ClassifierResult } from '@earendil-works/pi-ai';
import type { PiClassifierRegistry } from '../extensions/auto/pi-model-router/upstream/classifier-pi-native.ts';
import type { ModelProfiles } from '../extensions/auto/pi-model-router/upstream/model-profiles.ts';
import {
	poolCandidateCriteria,
	poolJudgmentInstructions,
	type PoolJudgmentVersion,
} from '../extensions/auto/pi-model-router/upstream/pool-judgment.ts';
import { summarizeRepository } from '../extensions/auto/pi-model-router/upstream/repository-summary.ts';
import type { RoutingModelBase } from '../extensions/auto/pi-model-router/upstream/routing.ts';
import {
	defaultCandidateKey,
	selectWeightedModel,
} from '../extensions/auto/pi-model-router/upstream/modules/strategies/weighted.ts';

type Job = {
	caseId: string;
	version: PoolJudgmentVersion;
	judgeModel: string;
	prompt: string;
	tier: string;
	candidateKeys: string[];
	profiles: ModelProfiles;
	timeoutMs?: number;
};

function classifyDecision(
	result: ClassifierResult,
	criteria: Record<string, string>,
): Pick<ClassifierResult, 'stopReason'> & {
	proposed: string | null;
	confidence: number | null;
	reason: string | null;
	accepted: boolean;
	costUsd: number | null;
} {
	const answer = result.answers?.model;
	const proposed =
		answer?.type === 'choice' &&
		typeof answer.choice === 'string' &&
		Object.hasOwn(criteria, answer.choice)
			? answer.choice
			: null;
	const rawConfidence = answer?.type === 'choice' ? answer.confidence : undefined;
	const confidence =
		rawConfidence !== undefined &&
		Number.isFinite(rawConfidence) &&
		rawConfidence >= 0 &&
		rawConfidence <= 1
			? rawConfidence
			: null;
	const rawCost = result.usage?.cost?.total;
	const costUsd =
		rawCost !== undefined && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
	if (result.stopReason !== 'stop')
		return {
			stopReason: result.stopReason,
			proposed: null,
			confidence,
			reason: 'provider-error',
			accepted: false,
			costUsd,
		};
	if (proposed === null || confidence === null)
		return {
			stopReason: result.stopReason,
			proposed: null,
			confidence,
			reason: 'invalid-answer',
			accepted: false,
			costUsd,
		};
	if (confidence < 0.8)
		return {
			stopReason: result.stopReason,
			proposed,
			confidence,
			reason: 'low-confidence',
			accepted: false,
			costUsd,
		};
	return {
		stopReason: result.stopReason,
		proposed,
		confidence,
		reason: null,
		accepted: true,
		costUsd,
	};
}

export default function (pi: ExtensionAPI): void {
	const jobPath = process.env.BENCH_PROMPT_JOB;
	const outPath = process.env.BENCH_PROMPT_OUT;
	if (!jobPath || !outPath) return;
	pi.on('session_start', async (_event, ctx) => {
		try {
			const job = JSON.parse(readFileSync(jobPath, 'utf8')) as Job;
			const registry = ctx.modelRegistry;
			const candidates: RoutingModelBase[] = job.candidateKeys.map((key) => {
				const slash = key.indexOf('/');
				const provider = key.slice(0, slash);
				const id = key.slice(slash + 1);
				const model = registry.find(provider, id);
				return {
					provider,
					id,
					contextWindow:
						typeof model?.contextWindow === 'number' ? model.contextWindow : 128_000,
					cost: model?.cost ?? { input: 0, output: 0 },
				};
			});
			const weightedSelection = selectWeightedModel(candidates, {
				tier: job.tier,
				prompt: job.prompt,
				profiles: job.profiles,
			});
			const weighted = {
				model: weightedSelection.selected
					? defaultCandidateKey(weightedSelection.selected)
					: null,
				selection: weightedSelection.selection,
				skipped: weightedSelection.skipped,
			};
			const slash = job.judgeModel.indexOf('/');
			// SAFETY: Pi's ModelRegistry exposes the classifier API consumed by the router adapter.
			const classifierRegistry = registry as unknown as PiClassifierRegistry;
			const classifier = classifierRegistry.getModelOfType(
				'classifier',
				job.judgeModel.slice(0, slash),
				job.judgeModel.slice(slash + 1),
			);
			const repositorySummary = await summarizeRepository(
				process.cwd(),
				AbortSignal.timeout(1000),
			);
			const started = Date.now();
			if (!classifier) {
				writeFileSync(
					outPath,
					JSON.stringify({
						caseId: job.caseId,
						version: job.version,
						judgeModel: job.judgeModel,
						candidatePool: job.candidateKeys,
						repositorySummary,
						weighted,
						recommended: null,
						confidence: null,
						reason: 'unavailable',
						accepted: false,
						finalDispatch: weighted.model,
						costUsd: null,
						latencyMs: Date.now() - started,
					}),
				);
			} else {
				const criteria = poolCandidateCriteria(candidates, job.profiles);
				const state: ClassifierContext['state'] = {
					prompt: job.prompt.slice(0, 16_000),
					tier: job.tier,
					...(job.version === 'v3' ? { repositorySummary } : {}),
				};
				const context: ClassifierContext = {
					state,
					questions: {
						model: {
							type: 'choice',
							instructions: poolJudgmentInstructions(job.version),
							criteria,
						},
					},
				};
				const result = await classifierRegistry.classify(classifier, context, {
					signal: AbortSignal.timeout(job.timeoutMs ?? 5000),
				});
				const decision = classifyDecision(result, criteria);
				writeFileSync(
					outPath,
					JSON.stringify(
						{
							caseId: job.caseId,
							version: job.version,
							judgeModel: job.judgeModel,
							candidatePool: job.candidateKeys,
							repositorySummary,
							weighted,
							recommended: decision.proposed,
							confidence: decision.confidence,
							reason: decision.reason,
							accepted: decision.accepted,
							finalDispatch: decision.accepted ? decision.proposed : weighted.model,
							costUsd: decision.costUsd,
							latencyMs: Date.now() - started,
						},
						null,
						2,
					) + '\n',
				);
			}
		} catch (error) {
			writeFileSync(outPath, JSON.stringify({ error: String(error) }, null, 2) + '\n');
		}
		process.exit(0);
	});
}
