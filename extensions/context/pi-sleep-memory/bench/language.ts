#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
	asciiTokens,
	cleanTags,
	extractEventDate,
	setSimilarity,
	SIMILARITY_THRESHOLD,
	tokens,
} from '../src/text.ts';
import {
	dateSamples,
	pairSamples,
	retrievalSamples,
	tagSamples,
	type BenchGroup,
} from './fixtures.ts';

const THRESHOLD = SIMILARITY_THRESHOLD;
const FIXTURE_VERSION = '2026-12-20.1';

export interface GroupMetrics {
	samples: number;
	positiveRecall: number | null;
	negativeFalsePositiveRate: number | null;
	retrievalTop1: number | null;
}

export interface MethodReport {
	groups: Record<BenchGroup, GroupMetrics>;
	failures: string[];
}

export interface LanguageBenchReport {
	fixtureVersion: string;
	threshold: number;
	baseline: MethodReport;
	improved: MethodReport;
	deterministic: { dates: string; tags: string };
}

function emptyGroup(): GroupMetrics {
	return {
		samples: 0,
		positiveRecall: null,
		negativeFalsePositiveRate: null,
		retrievalTop1: null,
	};
}

function rankTop1(
	query: string,
	docs: string[],
	target: string,
	score: (a: string, b: string) => number,
): boolean {
	const scored = docs.map((text, index) => ({ text, index, score: score(query, text) }));
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return scored[0]?.text === target;
}

function evaluate(score: (a: string, b: string) => number): MethodReport {
	const groups: Record<BenchGroup, GroupMetrics> = {
		zh: emptyGroup(),
		en: emptyGroup(),
		mixed: emptyGroup(),
	};
	const failures: string[] = [];
	for (const group of Object.keys(groups) as BenchGroup[]) {
		const pairs = pairSamples.filter((sample) => sample.group === group);
		const positives = pairs.filter((sample) => sample.same);
		const negatives = pairs.filter((sample) => !sample.same);
		const posHit = positives.filter((sample) => score(sample.a, sample.b) >= THRESHOLD).length;
		const negHit = negatives.filter((sample) => score(sample.a, sample.b) >= THRESHOLD).length;
		for (const sample of pairs) {
			const hit = score(sample.a, sample.b) >= THRESHOLD;
			if (hit !== sample.same)
				failures.push(`${sample.id}:${hit ? 'false-positive' : 'false-negative'}`);
		}
		const retrieval = retrievalSamples.filter((sample) => sample.group === group);
		const top1 = retrieval.filter((sample) =>
			rankTop1(sample.query, [...sample.distractors, sample.target], sample.target, score),
		).length;
		for (const sample of retrieval) {
			if (
				!rankTop1(
					sample.query,
					[...sample.distractors, sample.target],
					sample.target,
					score,
				)
			) {
				failures.push(`${sample.id}:retrieval-miss`);
			}
		}
		groups[group] = {
			samples: pairs.length + retrieval.length,
			positiveRecall: positives.length ? posHit / positives.length : null,
			negativeFalsePositiveRate: negatives.length ? negHit / negatives.length : null,
			retrievalTop1: retrieval.length ? top1 / retrieval.length : null,
		};
	}
	return { groups, failures };
}

export function runLanguageBench(): LanguageBenchReport {
	const baseline = evaluate((a, b) => setSimilarity(asciiTokens(a), asciiTokens(b)));
	const improved = evaluate((a, b) => setSimilarity(tokens(a), tokens(b)));
	const dates = dateSamples.every(
		(sample) => extractEventDate(sample.text, '2000-01-01') === sample.expect,
	);
	const tagsOk = tagSamples.every((sample) => {
		const tags = cleanTags(sample.input);
		return tags.includes(sample.expectInclude);
	});
	return {
		fixtureVersion: FIXTURE_VERSION,
		threshold: THRESHOLD,
		baseline,
		improved,
		deterministic: { dates: dates ? 'pass' : 'fail', tags: tagsOk ? 'pass' : 'fail' },
	};
}

function percent(value: number | null): string {
	return value === null ? 'n/a' : `${(value * 100).toFixed(0)}%`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const report = runLanguageBench();
	const out = (line: string) => process.stdout.write(`${line}\n`);
	if (process.argv.includes('--json')) out(JSON.stringify(report, null, 2));
	else {
		out(`pi-sleep-memory 语言 bench (fixtures ${report.fixtureVersion})`);
		for (const group of ['zh', 'en', 'mixed'] as BenchGroup[]) {
			const b = report.baseline.groups[group];
			const i = report.improved.groups[group];
			out(
				`${group.padEnd(5)} 召回 ${percent(b.positiveRecall)} → ${percent(i.positiveRecall)} · 误报 ${percent(b.negativeFalsePositiveRate)} → ${percent(i.negativeFalsePositiveRate)} · 检索 ${percent(b.retrievalTop1)} → ${percent(i.retrievalTop1)}`,
			);
		}
		out(`日期 ${report.deterministic.dates} · 标签 ${report.deterministic.tags}`);
		out(`改进策略失败样例：${report.improved.failures.join(', ') || '无'}`);
	}
}
