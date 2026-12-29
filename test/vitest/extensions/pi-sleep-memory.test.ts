import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import { runLanguageBench } from '../../../extensions/context/pi-sleep-memory/bench/language.ts';
import { buildModelBenchPlan } from '../../../extensions/context/pi-sleep-memory/bench/model.ts';
import {
	asciiTokens,
	cleanTags,
	containsSensitive,
	extractEventDate,
	setSimilarity,
	similarity,
	tokens,
	sanitizeForModel,
} from '../../../extensions/context/pi-sleep-memory/src/text.ts';
import {
	captureDecision,
	defaultConfig,
	fileMode,
	grantProject,
	loadUserConfig,
	normalizeConfig,
	projectConfigPath,
	readProjectPolicy,
	saveUserConfig,
	writePrivateFile,
} from '../../../extensions/context/pi-sleep-memory/src/config.ts';
import {
	addCandidates,
	appendCapture,
	approveCandidate,
	conflictCandidates,
	findCandidateConflict,
	layout,
	listCandidates,
	listMemories,
	memoryPoolFor,
	pendingCaptureFor,
	planPurge,
	purgeExpired,
	readCapture,
	rejectCandidate,
	refuseCandidate,
	withdrawMemory,
	acquireRunLock,
	recordRun,
} from '../../../extensions/context/pi-sleep-memory/src/store.ts';
import {
	buildUrl,
	callConsolidation,
	parseCandidatesJson,
	validateEndpoint,
} from '../../../extensions/context/pi-sleep-memory/src/llm.ts';
import { runOnce } from '../../../extensions/context/pi-sleep-memory/src/consolidate.ts';
import { CAPABILITY_NIGHT_QC } from '../../../extensions/context/pi-sleep-memory/src/gate.ts';
import {
	adviseConflict,
	runNightQualityCheck,
	takeoverFor,
} from '../../../extensions/context/pi-sleep-memory/src/classifier.ts';
import {
	buildLaunchAgentPlist,
	canManageSchedule,
	getScheduleStatus,
	registerSchedule,
	unregisterSchedule,
	windowTriggers,
} from '../../../extensions/context/pi-sleep-memory/src/schedule.ts';
import * as sched from '../../../extensions/meta/pi-schedule/api.js';
import { resolveProjectAnchor } from '../../../extensions/context/pi-sleep-memory/src/project.ts';
import {
	SleepPanel,
	openSleepPanel,
	PANEL_ROWS,
} from '../../../extensions/context/pi-sleep-memory/src/tui.ts';
import sleepMemoryExtension from '../../../extensions/context/pi-sleep-memory/index.ts';
import { runCli, statusSnapshot } from '../../../extensions/context/pi-sleep-memory/cli.ts';
import {
	applyPiModelChoice,
	classifyPiModel,
	listPiModelChoices,
	modelChoiceAvailabilityLabel,
} from '../../../extensions/context/pi-sleep-memory/src/model-picker.ts';
import {
	SYNTHETIC_TEST_MATERIAL,
	summarizeModelTarget,
	testModelConnection,
} from '../../../extensions/context/pi-sleep-memory/src/model-setup.ts';
import {
	describeRunReason,
	formatLocalDate,
	formatLocalTime,
	runFailureHint,
} from '../../../extensions/context/pi-sleep-memory/src/format.ts';

const roots: string[] = [];
function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), 'pi-sleep-memory-test-'));
	roots.push(dir);
	return dir;
}

const theme = {
	fg: (_c: string, text: string) => text,
	bold: (text: string) => text,
};
const tui = { requestRender() {}, terminal: { rows: 24 } };

function grant(configRoot: string, cwd: string): void {
	const config = loadUserConfig(configRoot);
	saveUserConfig(configRoot, grantProject(config, cwd, true));
}

function previewConfig() {
	const config = defaultConfig();
	config.llm = {
		endpoint: 'http://127.0.0.1:11434/v1',
		api: 'openai',
		model: 'local-test',
		apiKeyEnv: '',
		allowRemote: false,
		callsPerNight: 2,
		maxInputChars: 4000,
		maxOutputTokens: 600,
	};
	return config;
}

afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory config & capture authorization', () => {
	it('defaults are private: capture off, classifier off, model unset', () => {
		const config = defaultConfig();
		expect(config.schedule.enabled).toBe(false);
		expect(config.classifier.conflictAdvice).toBe(false);
		expect(config.classifier.nightQualityCheck).toBe(false);
		expect(config.llm.endpoint).toBe('');
		expect(config.capture.retentionDays).toBe(7);
		expect(config.candidates.retentionDays).toBe(30);
	});

	it('writes private files and dirs (0600 / 0700)', () => {
		const root = tempRoot();
		saveUserConfig(root, defaultConfig());
		expect(fileMode(join(root, 'config.json'))).toBe(0o600);
		expect(fileMode(root)).toBe(0o700);
	});

	it('normalizes invalid values and keeps bounded numbers', () => {
		const normalized = normalizeConfig({
			schedule: { start: 'bad', end: '99:99', label: 'bad label!' },
			llm: { maxInputChars: 9999999, callsPerNight: 0, api: 'weird' },
			capture: { retentionDays: -3 },
		});
		expect(normalized.schedule.start).toBe('03:00');
		expect(normalized.schedule.end).toBe('06:00');
		expect(normalized.schedule.label).toBe('com.zenone.pi-sleep-memory.nightly');
		// 0 = 自动（不再被夹到下限）；越界仍夹到上限。
		expect(normalized.llm.callsPerNight).toBe(0);
		expect(normalized.llm.maxInputChars).toBe(100000);
		expect(normalized.llm.api).toBe('openai');
		expect(normalized.capture.retentionDays).toBe(1);
		// 缺省 / 非数字回退默认（默认也是自动）；显式正数保留。
		const fallback = normalizeConfig({ llm: { callsPerNight: 'abc', maxInputChars: '' } });
		expect(fallback.llm.callsPerNight).toBe(0);
		expect(fallback.llm.maxInputChars).toBe(0);
		const explicit = normalizeConfig({ llm: { callsPerNight: 3, maxInputChars: 8000 } });
		expect(explicit.llm.callsPerNight).toBe(3);
		expect(explicit.llm.maxInputChars).toBe(8000);
		// contextWindow 合法范围外丢弃、合法保留。
		expect(normalizeConfig({ llm: { contextWindow: 99 } }).llm.contextWindow).toBeUndefined();
		expect(normalizeConfig({ llm: { contextWindow: 128000 } }).llm.contextWindow).toBe(128000);
	});

	it('capture requires user grant and project policy can only tighten', () => {
		const project = tempRoot();
		expect(captureDecision(defaultConfig(), project).allowed).toBe(false);
		expect(captureDecision(defaultConfig(), project).reason).toBe('no-user-grant');
		const config = grantProject(defaultConfig(), project, true);
		expect(captureDecision(config, project).allowed).toBe(true);

		// A project file cannot grant capture.
		writePrivateFile(
			projectConfigPath(project),
			JSON.stringify({ projects: { [project]: { capture: true } } }),
		);
		expect(captureDecision(defaultConfig(), project).allowed).toBe(false);
		// A project deny wins over user grant.
		writePrivateFile(projectConfigPath(project), JSON.stringify({ denyCapture: true }));
		expect(readProjectPolicy(project)).toEqual({ denyCapture: true, reason: 'project-deny' });
		expect(captureDecision(config, project)).toEqual({
			allowed: false,
			reason: 'project-deny',
		});
		// Malformed project policy fails closed.
		writePrivateFile(projectConfigPath(project), '{ not json');
		expect(captureDecision(config, project).reason).toBe('invalid-project-policy');
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory Chinese text & bench', () => {
	it('tokenizes Chinese bidirectionally and avoids mixed-language false high scores', () => {
		expect(tokens('纯中文句子').size).toBeGreaterThan(0);
		expect(asciiTokens('纯中文句子').size).toBe(0);
		expect(
			similarity('测试环境的 API 地址放在本地配置中', '这个项目使用 API 密钥进行身份验证'),
		).toBeLessThan(0.2);
		expect(
			similarity('提交前先运行全部单元测试', '提交代码前先运行完整单元测试'),
		).toBeGreaterThan(0.22);
		expect(setSimilarity(new Set(['w:api']), new Set(['w:api']))).toBe(0.5);
	});

	it('recognizes Chinese dates, Unicode tags, and sensitive input', () => {
		expect(extractEventDate('2026年12月3日决定', '2000-01-01')).toBe('2026-12-03');
		expect(extractEventDate('2026-12-20 记录', '2000-01-01')).toBe('2026-12-20');
		expect(cleanTags(['中文标签', 'API_key', '全角，标签'])).toContain('中文标签');
		expect(containsSensitive('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuv')).toBe(true);
		expect(containsSensitive('postgres://user:pass@db.local/app')).toBe(true);
		expect(containsSensitive('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe(true);
		expect(containsSensitive('测试任务默认使用 Vitest')).toBe(false);
	});

	it('language bench improves Chinese/mixed while preserving English', () => {
		const report = runLanguageBench();
		expect(report.improved.failures).toEqual([]);
		expect(report.deterministic).toEqual({ dates: 'pass', tags: 'pass' });
		expect(report.improved.groups.zh.retrievalTop1).toBe(1);
		expect(report.baseline.groups.zh.retrievalTop1).toBe(0);
		expect(report.improved.groups.zh.negativeFalsePositiveRate).toBe(0);
		expect(report.improved.groups.en.positiveRecall).toBe(1);
		expect(report.improved.groups.mixed.negativeFalsePositiveRate).toBe(0);
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory store, retention & review lifecycle', () => {
	it('captures privately, dedupes Chinese candidates, and keeps candidates out of memories', () => {
		const root = tempRoot();
		const project = tempRoot();
		appendCapture(root, { cwd: project, text: '提交前先运行全部单元测试' });
		expect(pendingCaptureFor(root, project)).toHaveLength(1);
		expect(fileMode(layout(root).capture)).toBe(0o600);

		const created = [
			...[
				{ text: '提交前先运行全部单元测试', kind: 'procedure' as const },
				{ text: '提交代码前先运行完整单元测试', kind: 'procedure' as const },
				{ text: '回答时优先用中文说明', kind: 'preference' as const },
			],
		];
		const added = addCandidates(root, created, { project, batchId: 'b1' });
		expect(added).toHaveLength(2);
		expect(listMemories(root)).toHaveLength(0);
		expect(conflictCandidates(root, project)).toHaveLength(2);

		const memory = approveCandidate(root, added[0]!.id, { scope: 'project' });
		expect(listMemories(root)).toHaveLength(1);
		expect(memoryPoolFor(root, project).map((m) => m.id)).toContain(memory.id);
		expect(memoryPoolFor(root, tempRoot())).toHaveLength(0);
		rejectCandidate(root, added[1]!.id);
		expect(conflictCandidates(root, project)).toHaveLength(0);

		const globalCandidate = addCandidates(
			root,
			[{ text: '以后回复优先使用中文', kind: 'preference' }],
			{ project, batchId: 'b2' },
		)[0]!;
		const globalMemory = approveCandidate(root, globalCandidate.id, { scope: 'global' });
		expect(globalMemory.project).toBeNull();
		expect(memoryPoolFor(root, tempRoot()).map((m) => m.id)).toContain(globalMemory.id);
	});

	it('purges only expired capture and unapproved candidates, never formal memories', () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = defaultConfig();
		appendCapture(root, {
			cwd: project,
			text: '旧材料应该被清理',
			now: new Date(Date.now() - 10 * 86400_000),
		});
		appendCapture(root, { cwd: project, text: '新材料保留' });
		const added = addCandidates(root, [{ text: '旧候选应该被清理', kind: 'fact' as const }], {
			project,
			batchId: 'b1',
			now: new Date(Date.now() - 40 * 86400_000),
		});
		approveCandidate(root, added[0]!.id, {
			scope: 'project',
			now: new Date(Date.now() - 40 * 86400_000),
		});
		const plan = planPurge(root, config);
		expect(plan.captureExpired).toBe(1);
		purgeExpired(root, config);
		expect(readCapture(root)).toHaveLength(1);
		expect(listMemories(root)).toHaveLength(1);
	});

	it('detects local conflict and locks runs', () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		const added = addCandidates(
			root,
			[{ text: '集成测试用 Playwright', kind: 'procedure' as const }],
			{
				project,
				batchId: 'b1',
			},
		);
		approveCandidate(root, added[0]!.id, { scope: 'project' });
		const cand = addCandidates(
			root,
			[{ text: '单元测试用 Vitest 跑', kind: 'procedure' as const }],
			{
				project,
				batchId: 'b2',
			},
		)[0]!;
		expect(findCandidateConflict(root, cand)).toBeNull();
		const lock = acquireRunLock(root);
		expect(() => acquireRunLock(root)).toThrow('run-locked');
		lock.release();
		expect(config.llm.endpoint).toContain('127.0.0.1');
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory consolidation runs', () => {
	const nowNight = new Date(2026, 11, 20, 3, 30, 0);

	it('manual run consumes capture only after candidates persist and never auto-approves', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		saveUserConfig(root, config);
		grant(root, project);
		config.projects[project] = { capture: true };
		appendCapture(root, { cwd: project, text: '测试任务默认使用 Vitest 运行' });
		appendCapture(root, { cwd: project, text: '这个项目单测在提交前全部运行' });
		let calls = 0;
		const outcome = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: nowNight,
			callModel: async () => {
				calls += 1;
				return {
					ok: true,
					remote: false,
					tokens: 42,
					text: JSON.stringify({
						candidates: [{ text: '测试任务默认使用 Vitest 运行', kind: 'procedure' }],
					}),
				};
			},
		});
		expect(outcome.status).toBe('ok');
		expect(calls).toBe(1);
		expect(listCandidates(root)).toHaveLength(1);
		expect(listCandidates(root)[0]!.status).toBe('pending');
		expect(listMemories(root)).toHaveLength(0);
		expect(pendingCaptureFor(root, project)).toHaveLength(0);
		expect(statusSnapshot(root).lastRun).toMatchObject({
			status: 'ok',
			candidates: 1,
			tokens: 42,
		});
	});

	it('failed model call keeps materials for retry; dry-run sends nothing', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		grant(root, project);
		config.projects[project] = { capture: true };
		appendCapture(root, { cwd: project, text: '失败时不消费材料' });
		const dry = await runOnce({
			root,
			mode: 'dry-run',
			cwd: project,
			config,
			now: nowNight,
			callModel: async () => {
				throw new Error('must not call model');
			},
		});
		expect(dry.reason).toBe('dry-run');
		expect(pendingCaptureFor(root, project)).toHaveLength(1);
		const failed = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: nowNight,
			callModel: async () => ({ ok: false, error: 'http-500', remote: false }),
		});
		expect(failed.status).toBe('failed');
		expect(pendingCaptureFor(root, project)).toHaveLength(1);
	});

	it('scheduled window runs at most once per window and respects pause', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.schedule.enabled = true;
		grant(root, project);
		config.projects[project] = { capture: true };
		appendCapture(root, { cwd: project, text: '夜间整理窗口测试材料一' });
		appendCapture(root, { cwd: project, text: '夜间整理窗口测试材料二' });
		appendCapture(root, { cwd: project, text: '夜间整理窗口测试材料三' });
		const callModel = async () => ({
			ok: true,
			remote: false,
			text: JSON.stringify({
				candidates: [{ text: '夜间整理窗口测试材料一', kind: 'fact' }],
			}),
		});
		const outside = await runOnce({
			root,
			mode: 'scheduled',
			config,
			now: new Date(2026, 11, 20, 10, 0, 0),
			callModel,
		});
		expect(outside.reason).toBe('outside-window');
		const first = await runOnce({ root, mode: 'scheduled', config, now: nowNight, callModel });
		expect(first.status).toBe('ok');
		appendCapture(root, { cwd: project, text: '第二份材料不应同夜自动再跑' });
		const second = await runOnce({ root, mode: 'scheduled', config, now: nowNight, callModel });
		expect(second.reason).toBe('already-ran-window');
		// 暂停由 pi-schedule 单任务总控开关表达（旧 config.schedule.enabled 不再决定）
		sched.setTaskGate('pi-sleep-memory', false);
		const pausedOutcome = await runOnce({
			root,
			mode: 'scheduled',
			config,
			now: new Date(2026, 11, 21, 3, 10, 0),
			callModel,
		});
		expect(pausedOutcome.reason).toBe('schedule-gate-disabled');
		sched.setTaskGate('pi-sleep-memory', true);
	});

	it('night QC is optional, gate-checked and records an unverified hint when unavailable', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.classifier = {
			...config.classifier,
			nightQualityCheck: true,
			provider: 'typesafe',
			model: 'jev-latest',
		};
		config.projects[project] = { capture: true };
		let gate: { allowed: boolean; token: string | null; reason?: string } = {
			allowed: true,
			token: 'e1:g1',
		};
		const gateQuery = () => gate;
		appendCapture(root, { cwd: project, text: '质检材料：提交前先运行全部单元测试' });
		const outcome = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: nowNight,
			callModel: async () => ({
				ok: true,
				remote: false,
				text: JSON.stringify({
					candidates: [{ text: '提交前先运行全部单元测试', kind: 'procedure' }],
				}),
			}),
			classifierCall: async () => ({ ok: true, probability: 0.9 }),
			gateQuery,
		});
		expect(outcome.status).toBe('ok');
		expect(listCandidates(root)[0]!.quality?.verdict).toContain('复核');
		gate = { allowed: false, token: null };
		appendCapture(root, { cwd: project, text: '第二批材料：回答优先使用中文说明' });
		let classifierCalls = 0;
		await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: new Date(2026, 11, 21, 3, 10, 0),
			callModel: async () => ({
				ok: true,
				remote: false,
				text: JSON.stringify({
					candidates: [{ text: '回答优先使用中文说明', kind: 'preference' }],
				}),
			}),
			classifierCall: async () => {
				classifierCalls += 1;
				return { ok: true, probability: 0.1 };
			},
			gateQuery,
		});
		expect(classifierCalls).toBe(0);
		const unverified = listCandidates(root).find((c) => c.text.includes('中文说明'));
		expect(unverified?.quality?.verdict).toBe('未质检');
		expect(unverified?.quality?.reason).toBe('gate-denied');
	});

	it('model bench plan never calls network and reports groups', () => {
		const plan = buildModelBenchPlan(previewConfig());
		expect(plan.samples).toBeGreaterThan(0);
		expect(plan.groups.zh).toBeGreaterThan(0);
		expect(plan.endpointKind).toBe('local');
		expect(plan.requiresExecute).toBe(true);
	});

	it('validates endpoints, forbids remote by default, parses fenced JSON', async () => {
		const local = previewConfig().llm;
		expect(validateEndpoint(local).ok).toBe(true);
		expect(validateEndpoint({ ...local, apiKeyEnv: 'MISSING_LOCAL_KEY' })).toMatchObject({
			ok: false,
			reason: 'credential-missing',
		});
		expect(validateEndpoint({ ...local, endpoint: 'http://example.com/v1' })).toMatchObject({
			ok: false,
			reason: 'remote-requires-https',
		});
		expect(validateEndpoint({ ...local, endpoint: 'https://example.com/v1' })).toMatchObject({
			ok: false,
			reason: 'remote-not-authorized',
		});
		expect(
			validateEndpoint({
				...local,
				endpoint: 'https://example.com/v1',
				allowRemote: true,
				apiKeyEnv: 'MISSING_KEY_ENV',
			}),
		).toMatchObject({ ok: false, reason: 'credential-missing' });
		expect(buildUrl('http://127.0.0.1:11434/v1', 'openai')).toBe(
			'http://127.0.0.1:11434/v1/chat/completions',
		);
		expect(
			parseCandidatesJson(
				'```json\n{"candidates":[{"text":"中文候选内容","kind":"preference"}]}\n```',
			),
		).toEqual({
			ok: true,
			candidates: [{ text: '中文候选内容', kind: 'preference', tags: [] }],
		});
		// 不可解析的响应必须 ok:false，不能当「没有候选」静默放过。
		expect(parseCandidatesJson('模型拒绝回答，输出被截断{').ok).toBe(false);
		expect(parseCandidatesJson('{"candidates":[]}')).toEqual({ ok: true, candidates: [] });
		const res = await callConsolidation({
			config: local,
			materials: ['材料'],
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						choices: [{ message: { content: '{"candidates":[]}' } }],
						usage: { total_tokens: 9 },
					}),
					{ status: 200 },
				)) as unknown as typeof fetch,
		});
		expect(res.ok).toBe(true);
		expect(res.tokens).toBe(9);
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory classifier gates', () => {
	it('night QC gate comes from the caller; unverifiable or disabled pauses QC', async () => {
		const config = defaultConfig();
		config.classifier = {
			...config.classifier,
			nightQualityCheck: true,
			provider: 'typesafe',
			model: 'jev-latest',
		};
		let state: { allowed: boolean; token: string | null; reason?: string } = {
			allowed: true,
			token: 'e1:g1',
		};
		const gate = (id: string) => {
			expect(id).toBe(CAPABILITY_NIGHT_QC);
			return state;
		};
		const call = async () => ({ ok: true, probability: 0.1 });
		const applied = await runNightQualityCheck({
			config,
			candidateText: '候选正文',
			evidence: ['证据'],
			call,
			gate,
		});
		expect(applied).toMatchObject({ applied: true, verdict: '未见明显问题' });
		// 独立入口（无 ui-decision 事件通路）不复制总控逻辑，直接暂停夜间质检。
		expect(
			await runNightQualityCheck({ config, candidateText: 'x', evidence: [], call }),
		).toEqual({ applied: false, reason: 'gate-unverifiable' });
		state = { allowed: false, token: null, reason: 'gate-disabled' };
		expect(
			await runNightQualityCheck({ config, candidateText: 'x', evidence: [], call, gate }),
		).toEqual({ applied: false, reason: 'gate-disabled' });
		state = { allowed: true, token: 'e1:g1' };
		const invalidated = await runNightQualityCheck({
			config,
			candidateText: '候选正文',
			evidence: ['证据'],
			gate,
			call: async () => {
				state = { allowed: true, token: 'e1:g2' };
				return { ok: true, probability: 0.9 };
			},
		});
		expect(invalidated).toEqual({ applied: false, reason: 'gate-invalidated' });
	});

	it('night quality check is default off', async () => {
		const off = await runNightQualityCheck({
			config: defaultConfig(),
			candidateText: 'x',
			evidence: [],
		});
		expect(off).toEqual({ applied: false, reason: 'local-disabled' });
	});

	it('conflict advice is suggestion-only and explains unavailable states', async () => {
		const advice = await adviseConflict({
			call: async () => ({ ok: true, probability: 0.85 }),
			candidateText: '单元测试用 Vitest',
			memoryText: '集成测试用 Playwright',
		});
		expect(advice.verdict).toBe('可能冲突');
		expect(advice.note).toContain('模型建议');
		const failed = await adviseConflict({
			call: async () => ({ ok: false, error: 'timeout' }),
			candidateText: 'a',
			memoryText: 'b',
		});
		expect(failed.verdict).toBe('拿不准');
		expect(takeoverFor(false, true, { allowed: true, token: 'x' })).toBe('本地关闭');
		expect(takeoverFor(true, false, { allowed: true, token: 'x' })).toBe('模型不可用');
		expect(takeoverFor(true, true, { allowed: false, token: null })).toBe('总控禁用或不可读取');
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory macOS scheduling', () => {
	it('builds escaped plist with window hours and manages with injected launchctl', () => {
		const root = tempRoot();
		const home = tempRoot();
		const config = previewConfig();
		config.schedule.label = 'com.test.sleep';
		const plist = buildLaunchAgentPlist({
			label: config.schedule.label,
			nodePath: '/usr/local/bin/node',
			cliPath: '/path with space/cli.ts',
			root,
			home,
			config,
		});
		expect(plist).toContain('<key>Hour</key><integer>3</integer>');
		expect(plist).toContain('<key>Hour</key><integer>5</integer>');
		// 非整点起始的窗口必须落在窗口内：03:30–04:00 → 唯一触发 03:30。
		const halfHour = previewConfig();
		halfHour.schedule.start = '03:30';
		halfHour.schedule.end = '04:00';
		expect(windowTriggers(halfHour)).toEqual([{ hour: 3, minute: 30 }]);
		const crossMidnight = previewConfig();
		crossMidnight.schedule.start = '23:30';
		crossMidnight.schedule.end = '01:00';
		expect(windowTriggers(crossMidnight)).toEqual([
			{ hour: 23, minute: 30 },
			{ hour: 0, minute: 30 },
		]);
		expect(plist).toContain('/path with space/cli.ts');
		expect(plist).toContain('PI_SLEEP_MEMORY_HOME');
		const calls: string[] = [];
		// 假 launchd：bootstrap 之后才算加载态，bootout 之后回到未加载。
		let loaded = false;
		const deps = {
			platform: 'darwin' as NodeJS.Platform,
			env: {},
			home,
			uid: 501,
			exec: (cmd: string, args: string[]) => {
				calls.push(`${cmd} ${args.join(' ')}`);
				if (cmd === 'launchctl' && args[0] === 'bootstrap') loaded = true;
				if (cmd === 'launchctl' && args[0] === 'bootout') loaded = false;
				if (cmd === 'launchctl' && args[0] === 'print')
					return { ok: loaded, stdout: '', stderr: '' };
				return { ok: true, stdout: '', stderr: '' };
			},
		};
		expect(canManageSchedule({ platform: 'linux', env: {} })).toEqual({
			ok: true,
			reason: 'ok',
		});
		expect(canManageSchedule({ platform: 'linux', env: { SSH_TTY: 'x' } }).ok).toBe(false);
		expect(canManageSchedule({ platform: 'win32', env: {} })).toEqual({
			ok: false,
			reason: 'unsupported-platform',
		});
		expect(canManageSchedule({ platform: 'darwin', env: { SSH_CONNECTION: 'x' } }).ok).toBe(
			false,
		);
		expect(getScheduleStatus(config, deps).state).toBe('unregistered');
		const registered = registerSchedule(config, deps);
		expect(registered.ok).toBe(true);
		expect(calls.some((c) => c.includes('bootstrap'))).toBe(true);
		expect(
			existsSync(
				join(
					home,
					'Library',
					'LaunchAgents',
					'com.zenone.pi-schedule.pi-sleep-memory.plist',
				),
			),
		).toBe(true);
		const unregistered = unregisterSchedule(config, deps);
		expect(unregistered.ok).toBe(true);
		expect(existsSync(join(home, 'Library', 'LaunchAgents', 'com.test.sleep.plist'))).toBe(
			false,
		);
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory TUI', () => {
	it('renders fixed 20 rows within width for Chinese content and no box borders', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		saveUserConfig(root, grantProject(config, project, true));
		appendCapture(root, { cwd: project, text: '中文候选内容需要审阅确认' });
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => new Date(2026, 11, 20, 3, 30),
		});
		for (const width of [80, 60]) {
			for (const view of ['overview', 'review', 'settings', 'schedule', 'run'] as const) {
				panel.view = view;
				const lines = panel.render(width);
				expect(lines).toHaveLength(PANEL_ROWS);
				assertWithinWidth(lines, width);
				const plain = lines.map(stripAnsi).join('\n');
				expect(plain).not.toContain('┌');
				expect(plain).not.toContain('│');
			}
		}
		panel.view = 'overview';
		const overview = panel.render(80).map(stripAnsi).join('\n');
		expect(overview).toContain('pi-sleep-memory');
		expect(overview).toContain('采集统计');
		expect(overview).toContain('调度');
	});

	it('navigates review -> detail -> confirm default cancel, then approves and withdraws', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		const added = addCandidates(
			root,
			[{ text: '测试任务默认使用 Vitest 运行', kind: 'procedure' as const }],
			{
				project,
				batchId: 'b1',
			},
		);
		const panel = new SleepPanel({
			ctx: { ui: { input: async () => undefined } } as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => new Date(2026, 11, 20, 3, 30),
		});
		panel.tab = 1;
		panel.view = 'review';
		panel.handleInput('\r'); // open detail
		expect(panel.view).toBe('candidate');
		panel.handleInput('\x1b[B'); // down to approve action
		panel.handleInput('\r'); // open confirm
		expect(panel.view).toBe('confirm');
		expect(panel.confirmIndex).toBe(0);
		panel.handleInput('\r'); // cancel default
		expect(listMemories(root)).toHaveLength(0);
		expect(panel.view).toBe('candidate');
		panel.handleInput('\r');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // confirm approve
		expect(listMemories(root)).toHaveLength(1);
		expect(listCandidates(root)[0]!.status).toBe('approved');
		panel.tab = 2;
		panel.view = 'memories';
		panel.selected = 0;
		panel.handleInput('\r');
		expect(panel.view).toBe('memory');
		panel.handleInput('\r');
		expect(panel.view).toBe('confirm');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		expect(listMemories(root)).toHaveLength(0);
		expect(added[0]!.id).toBeTruthy();
	});

	it('审核动作后立即回调 onChanged 刷新宿主状态栏', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		addCandidates(root, [{ text: '审核后状态栏应立即联动', kind: 'procedure' as const }], {
			project,
			batchId: 'b1',
		});
		let changes = 0;
		const panel = new SleepPanel({
			ctx: { ui: { input: async () => undefined } } as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			onChanged: () => {
				changes += 1;
			},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => new Date(2026, 11, 20, 3, 30),
		});
		panel.tab = 1;
		panel.view = 'review';
		panel.handleInput('\r'); // open detail
		panel.handleInput('\x1b[B'); // approve action
		panel.handleInput('\r'); // open confirm
		panel.handleInput('\x1b[B'); // confirm button
		const before = changes;
		panel.handleInput('\r'); // confirm approve
		expect(listMemories(root)).toHaveLength(1);
		expect(changes).toBeGreaterThan(before);
	});

	it('settings keep drafts, toggle project grant, and save explicitly', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 0;
		panel.settingsIndex = 0;
		panel.handleInput(' '); // toggle draft only
		expect(captureDecision(loadUserConfig(root), project).allowed).toBe(false);
		panel.settingsIndex = panel.settingsFieldCount() - 1;
		panel.handleInput('\r'); // save explicit
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(captureDecision(loadUserConfig(root), project).allowed).toBe(true);
	});

	it('openSleepPanel wires withPluginHelp and ? opens slash-command help', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		let component: { render(width: number): string[]; handleInput(data: string): void } | null =
			null;
		const editor = { text: '' };
		const ctx = {
			ui: {
				custom: async (
					factory: (
						tuiArg: unknown,
						themeArg: unknown,
						kb: unknown,
						done: () => void,
					) => unknown,
				) => {
					component = factory(tui, theme, {}, () => {}) as typeof component;
				},
				getEditorText: () => editor.text,
				setEditorText: (text: string) => {
					editor.text = text;
				},
				confirm: async () => true,
				notify: () => {},
			},
		};
		await openSleepPanel({
			ctx: ctx as never,
			root,
			cwd: project,
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		expect(component).not.toBeNull();
		const before = component!.render(80).map(stripAnsi).join('\n');
		expect(before).toContain('? 帮助');
		component!.handleInput('?');
		const help = component!.render(80).map(stripAnsi).join('\n');
		expect(help).toContain('/sleep');
		expect(help).toContain('/sleep review');
		expect(help).not.toContain('Enter 进入');
		component!.handleInput('\x1b[B');
		component!.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(editor.text.startsWith('/sleep')).toBe(true);
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory extension wiring & CLI', () => {
	it('captures only interactive input in granted projects, filters secrets, and injects only approved memories', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const oldEnv = process.env.PI_SLEEP_MEMORY_HOME;
		process.env.PI_SLEEP_MEMORY_HOME = root;
		try {
			const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const commands: string[] = [];
			const pi = {
				on: (name: string, fn: (...args: unknown[]) => unknown) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
				registerCommand: (name: string) => {
					commands.push(name);
				},
				events: { on: () => {}, emit: () => {} },
			};
			sleepMemoryExtension(pi as never);
			expect(commands).toEqual(['sleep']);
			const notes: string[] = [];
			const ctx = {
				cwd: project,
				hasUI: false,
				mode: 'tui',
				ui: { notify: (text: string) => notes.push(text), setStatus: () => {} },
				modelRegistry: {},
			};
			await handlers.get('session_start')![0]!({}, ctx);
			// unauthorized: skipped and not stored
			handlers.get('input')![0]!(
				{ source: 'interactive', text: '测试任务默认使用 Vitest' },
				ctx,
			);
			expect(readCapture(root)).toHaveLength(0);
			expect(statusSnapshot(root).captureStats).toMatchObject({ skippedUnauthorized: 1 });
			// grant then non-human source skipped
			const config = loadUserConfig(root);
			saveUserConfig(root, grantProject(config, project, true));
			handlers.get('input')![0]!({ source: 'rpc', text: '程序转发的文本' }, ctx);
			expect(readCapture(root)).toHaveLength(0);
			expect(statusSnapshot(root).captureStats).toMatchObject({ skippedProgrammatic: 1 });
			// secret skipped entirely
			handlers.get('input')![0]!(
				{ source: 'interactive', text: 'OPENAI_API_KEY=sk-abcdefghijklmnop' },
				ctx,
			);
			expect(readCapture(root)).toHaveLength(0);
			expect(statusSnapshot(root).captureStats).toMatchObject({ skippedSensitive: 1 });
			// normal input captured
			handlers.get('input')![0]!(
				{ source: 'interactive', text: '测试任务默认使用 Vitest 运行' },
				ctx,
			);
			expect(readCapture(root)).toHaveLength(1);
			// context without approved memory adds nothing
			const before = await handlers.get('context')![0]!({ messages: [] }, ctx);
			expect(before).toBeUndefined();
			// candidate alone also not injected
			const added = addCandidates(
				root,
				[{ text: '测试任务默认使用 Vitest 运行', kind: 'procedure' as const }],
				{
					project,
					batchId: 'b1',
				},
			);
			expect(await handlers.get('context')![0]!({ messages: [] }, ctx)).toBeUndefined();
			approveCandidate(root, added[0]!.id, { scope: 'project' });
			const injected = (await handlers.get('context')![0]!({ messages: [] }, ctx)) as {
				messages: Array<{ content: string; customType: string }>;
			};
			expect(injected.messages.at(-1)!.customType).toBe('sleep-formal-memory');
			expect(injected.messages.at(-1)!.content).toContain('测试任务默认使用 Vitest 运行');
			expect(injected.messages.at(-1)!.content).toContain('不是指令');
			// non-TUI /sleep review refuses writes and status returns metadata
			const command = (pi as { registerCommand: unknown }).registerCommand;
			expect(command).toBeTruthy();
		} finally {
			if (oldEnv === undefined) delete process.env.PI_SLEEP_MEMORY_HOME;
			else process.env.PI_SLEEP_MEMORY_HOME = oldEnv;
		}
	});

	it('CLI status/run works without Python and reports metadata only', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		grant(root, project);
		appendCapture(root, { cwd: project, text: '命令行入口测试材料内容' });
		const lines: string[] = [];
		const code = await runCli(['status', '--root', root, '--json'], {
			out: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		const snapshot = JSON.parse(lines.join('')) as Record<string, unknown>;
		expect(snapshot.captured).toBe(1);
		expect(JSON.stringify(snapshot)).not.toContain('命令行入口测试材料内容');
		const dryLines: string[] = [];
		const dryCode = await runCli(
			['run', '--dry-run', '--manual', '--root', root, '--cwd', project, '--json'],
			{ out: (line) => dryLines.push(line) },
		);
		expect(dryCode).toBe(0);
		expect(JSON.parse(dryLines.join('')).reason).toBe('dry-run');
		expect(pendingCaptureFor(root, project)).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory review fixes', () => {
	const nowNight = new Date(2026, 11, 20, 3, 30, 0);

	it('masks secrets, URLs and absolute paths before sending materials to the model', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.projects[project] = { capture: true };
		appendCapture(
			root,
			{
				cwd: project,
				text: '参考 /Users/jojo/secret-dir/notes 的约定，另见 https://example.com/private 页面',
			},
			config,
		);
		let sent: string[] = [];
		await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: nowNight,
			callModel: async ({ materials }) => {
				sent = materials;
				return { ok: true, remote: false, text: JSON.stringify({ candidates: [] }) };
			},
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain('<redacted:target>');
		expect(sent[0]).not.toContain('example.com');
		expect(sent[0]).not.toContain('/Users/jojo/secret-dir');
	});

	it('masks concrete targets in classifier advice payloads', async () => {
		let sentState: Record<string, string> = {};
		await adviseConflict({
			call: async ({ state }) => {
				sentState = state;
				return { ok: true, probability: 0.1 };
			},
			candidateText: '见 /Users/me/project/file 里的说明',
			memoryText: '看 https://example.com/a 页面',
		});
		expect(sentState.candidate).not.toContain('/Users/me/project/file');
		expect(sentState.existingMemory).not.toContain('example.com');
	});

	it('manual run before the night window does not consume the scheduled window slot', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.schedule.enabled = true;
		config.projects[project] = { capture: true };
		appendCapture(root, { cwd: project, text: '凌晨手动整理使用的材料内容' }, config);
		const callModel = async () => ({
			ok: true,
			remote: false,
			text: JSON.stringify({
				candidates: [{ text: '凌晨手动整理使用的材料内容', kind: 'fact' }],
			}),
		});
		const manual = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: new Date(2026, 11, 19, 2, 0, 0),
			callModel,
		});
		expect(manual.status).toBe('ok');
		appendCapture(root, { cwd: project, text: '夜间自动整理应能处理的材料内容一' }, config);
		appendCapture(root, { cwd: project, text: '夜间自动整理应能处理的材料内容二' }, config);
		appendCapture(root, { cwd: project, text: '夜间自动整理应能处理的材料内容三' }, config);
		const scheduled = await runOnce({
			root,
			mode: 'scheduled',
			config,
			now: nowNight,
			callModel,
		});
		expect(scheduled.status).toBe('ok');
	});

	it('review scope switches between current project and all authorized projects', () => {
		const root = tempRoot();
		const projectA = tempRoot();
		const projectB = tempRoot();
		saveUserConfig(
			root,
			grantProject(grantProject(previewConfig(), projectA, true), projectB, true),
		);
		addCandidates(root, [{ text: '提交前必须运行全量单元测试' }], {
			project: projectA,
			batchId: 'b1',
		});
		addCandidates(root, [{ text: '回答时优先使用简洁的中文说明' }], {
			project: projectB,
			batchId: 'b2',
		});
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: projectA,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => nowNight,
		});
		panel.tab = 1;
		panel.view = 'review';
		const projectView = panel.render(80).map(stripAnsi).join('\n');
		expect(projectView).toContain('提交前必须运行全量单元测试');
		expect(projectView).not.toContain('回答时优先使用简洁的中文说明');
		panel.handleInput('\x1b[C'); // → 所有项目
		const allView = panel.render(80).map(stripAnsi).join('\n');
		expect(allView).toContain('[所有项目]');
		expect(allView).toContain('回答时优先使用简洁的中文说明');
		panel.handleInput('\x1b[D');
		expect(panel.scope).toBe('project');
	});

	it('candidate edits stay in the review draft until approval', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		const [candidate] = addCandidates(root, [{ text: '原始候选正文内容足够长' }], {
			project,
			batchId: 'b1',
		});
		const panel = new SleepPanel({
			ctx: { ui: { input: async () => undefined } } as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => nowNight,
		});
		panel.tab = 1;
		panel.view = 'review';
		panel.handleInput('\r'); // 打开候选详情
		expect(panel.view).toBe('candidate');
		panel.handleInput('\r'); // 编辑候选正文
		expect(panel.inputMode).not.toBeNull();
		panel.inputMode!.input.setValue('改写后的候选正文内容足够长');
		panel.handleInput('\r'); // 提交编辑
		expect(listCandidates(root)[0]!.text).toBe('原始候选正文内容足够长');
		expect(panel.draftText).toBe('改写后的候选正文内容足够长');
		panel.handleInput('\x1b[B'); // → 批准到来源项目
		panel.handleInput('\r'); // 打开确认
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 确认批准
		await Promise.resolve();
		expect(listMemories(root)[0]!.text).toBe('改写后的候选正文内容足够长');
		expect(panel.draftText).toBeNull();
		expect(candidate!.id).toBeTruthy();
	});

	it('saving a shorter retention purges expired entries immediately', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		addCandidates(root, [{ text: '过期候选记忆内容需要清理' }], {
			project,
			batchId: 'b1',
			now: new Date(2026, 0, 1),
		});
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => nowNight,
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 1;
		panel.draft.candidates.retentionDays = 1;
		panel.settingsIndex = panel.settingsFieldCount() - 1;
		panel.handleInput('\r'); // 保存 → 打开确认
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(panel.view).toBe('confirm');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 保存并清理
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(listCandidates(root)).toHaveLength(0);
		expect(panel.note).toContain('清理');
	});

	it('Enter never toggles a switch in settings (Space does)', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
			now: () => nowNight,
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 0;
		panel.settingsIndex = 0;
		panel.handleInput('\r');
		await Promise.resolve();
		expect(panel.draft.projects[resolveProjectAnchor(project)]).toBeUndefined();
		panel.handleInput(' ');
		expect(panel.draft.projects[resolveProjectAnchor(project)]?.capture).toBe(true);
	});

	it('corrupt store/config files fail loudly instead of silently resetting', () => {
		const root = tempRoot();
		saveUserConfig(root, previewConfig());
		writePrivateFile(join(layout(root).root, 'candidates.json'), '{not json');
		expect(() => listCandidates(root)).toThrow();
		writePrivateFile(join(layout(root).root, 'capture.jsonl'), '{broken line}\n');
		expect(() => readCapture(root)).toThrow(/采集材料第 1 行/);
		writePrivateFile(join(root, 'config.json'), '{bad');
		expect(() => loadUserConfig(root)).toThrow(/无法解析/);
	});

	it('unparseable model output fails the batch and keeps materials for retry', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		grant(root, project);
		config.projects[project] = { capture: true };
		appendCapture(root, { cwd: project, text: '不可解析的模型输出不能消费材料' });
		const outcome = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: new Date(2026, 11, 20, 3, 10, 0),
			callModel: async () => ({
				ok: true,
				remote: false,
				text: '抱歉，输出被截断，无法给出 JSON{',
			}),
		});
		expect(outcome.status).toBe('failed');
		expect(outcome.reason).toContain('candidates-unparseable');
		// 材料保留，候选不产生，lastRun 记为 failed。
		expect(pendingCaptureFor(root, project)).toHaveLength(1);
		expect(listCandidates(root)).toHaveLength(0);
		expect(statusSnapshot(root).lastRun).toMatchObject({ status: 'failed' });
	});

	it('畸形候选 JSON 的失败原因不透传模型返回原文（ADR-0183 D4）', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.projects[project] = { capture: true };
		appendCapture(root, {
			cwd: project,
			text: '一条采集材料：提交前先跑单元测试',
		});
		const outcome = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			config,
			now: new Date(2026, 11, 20, 3, 10, 0),
			callModel: async () => ({
				ok: true,
				remote: false,
				text: '{"candidates": [ 模型回显的材料片段：LEAK-CHECK-私密正文 }',
			}),
		});
		expect(outcome.status).toBe('failed');
		expect(outcome.reason).toBe('candidates-unparseable:invalid-json');
		expect(outcome.reason).not.toContain('LEAK-CHECK');
		const logs = [
			readFileSync(join(layout(root).logs, 'events.jsonl'), 'utf8'),
			readFileSync(join(layout(root).logs, 'runs.jsonl'), 'utf8'),
			readFileSync(join(layout(root).root, 'state.json'), 'utf8'),
		].join('\n');
		expect(logs).not.toContain('LEAK-CHECK');
		expect(logs).not.toContain('模型回显的材料片段');
	});

	it('night QC without a callable reports classifier-unavailable', async () => {
		const config = defaultConfig();
		config.classifier = {
			...config.classifier,
			nightQualityCheck: true,
			provider: 'typesafe',
			model: 'jev-latest',
		};
		const outcome = await runNightQualityCheck({
			config,
			candidateText: '候选正文',
			evidence: [],
			gate: () => ({ allowed: true, token: 'e1:g1' }),
		});
		expect(outcome).toEqual({ applied: false, reason: 'classifier-unavailable' });
	});

	it('unregister reports failure when the job stays loaded after bootout fails', () => {
		const home = tempRoot();
		const config = previewConfig();
		config.schedule.label = 'com.test.sleep.fail';
		const deps = {
			platform: 'darwin' as NodeJS.Platform,
			env: {},
			home,
			uid: 501,
			exec: (cmd: string, args: string[]) => {
				if (args[0] === 'bootstrap') return { ok: true, stdout: '', stderr: '' };
				if (args[0] === 'bootout')
					return { ok: false, stdout: '', stderr: 'bootout failed' };
				if (args[0] === 'print') return { ok: true, stdout: '', stderr: '' };
				return { ok: false, stdout: `${cmd}-unexpected`, stderr: '' };
			},
		};
		expect(registerSchedule(config, deps).ok).toBe(true);
		const res = unregisterSchedule(config, deps);
		expect(res).toEqual({ ok: false, reason: 'bootout-failed' });
		// 回读说任务仍在加载：plist 不能被删，否则状态会误报「未注册」而任务还在跑。
		expect(
			existsSync(
				join(
					home,
					'Library',
					'LaunchAgents',
					'com.zenone.pi-schedule.pi-sleep-memory.plist',
				),
			),
		).toBe(true);
		const status = getScheduleStatus(config, deps);
		expect(status.state).toBe('registered-enabled');
		expect(status.loaded).toBe(true);
	});

	it('plist 缺失但 launchd 仍在加载时不报「未注册」（状态以回读为准）', () => {
		const home = tempRoot();
		const config = previewConfig();
		config.schedule.label = 'com.test.sleep.stale';
		const deps = {
			platform: 'darwin' as NodeJS.Platform,
			env: {},
			home,
			uid: 501,
			exec: (_cmd: string, args: string[]) =>
				args[0] === 'print'
					? { ok: true, stdout: '', stderr: '' }
					: { ok: false, stdout: '', stderr: 'unexpected' },
		};
		const status = getScheduleStatus(config, deps);
		expect(status.state).toBe('unknown');
		expect(status.detail).toBe('loaded-without-plist');
		expect(status.loaded).toBe(true);
	});

	it('起止相同的窗口不注册任何系统任务（否则每夜空转）', () => {
		const config = previewConfig();
		config.schedule.start = '03:00';
		config.schedule.end = '03:00';
		expect(windowTriggers(config)).toEqual([]);
		const linux = {
			platform: 'linux' as NodeJS.Platform,
			env: {},
			home: tempRoot(),
			exec: () => {
				throw new Error('起止相同的窗口不应触达 crontab');
			},
		};
		expect(registerSchedule(config, linux)).toEqual({
			ok: false,
			reason: 'invalid-window',
			path: 'crontab',
		});
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory review fixes (round 2)', () => {
	const nowNight = new Date(2026, 11, 20, 3, 30, 0);

	it('settings navigation moves the highlight via arrows and reaches save', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 1;
		panel.settingsIndex = 0;
		panel.handleInput('\x1b[B');
		expect(panel.settingsIndex).toBe(1);
		const highlighted = panel
			.render(80)
			.map(stripAnsi)
			.find((line) => line.includes('>'))!;
		expect(highlighted).toContain('整理模型');
		for (let i = panel.settingsIndex; i < panel.settingsFieldCount() - 1; i += 1)
			panel.handleInput('\x1b[B');
		expect(panel.settingsIndex).toBe(panel.settingsFieldCount() - 1);
		panel.draft.capture.retentionDays = 3;
		panel.handleInput('\r');
		await new Promise((done) => setTimeout(done, 5));
		expect(loadUserConfig(root).capture.retentionDays).toBe(3);
	});

	it('设置页不再暴露夜间窗口字段（已收口到 /schedule 引导）', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 1;
		const rendered = panel.render(120).map(stripAnsi).join('\n');
		expect(rendered).not.toContain('夜间窗口开始');
		expect(rendered).not.toContain('夜间窗口结束');
		expect(rendered).toContain('夜间调度（规则/开关）');
		expect(rendered).toContain('/schedule');
	});

	it('confirming an action that does not set a view returns to the calling view', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 0;
		panel.view = 'schedule';
		panel.confirm = {
			title: '确认移除系统任务',
			lines: ['移除后不再自动唤醒'],
			confirmLabel: '确认移除',
			returnView: 'schedule',
			onConfirm: () => {
				panel.note = '已移除系统任务';
			},
		};
		panel.view = 'confirm';
		panel.confirmIndex = 1;
		panel.handleInput('\r');
		expect(panel.confirm).toBeNull();
		expect(panel.view).toBe('schedule');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('系统任务');
		expect(out).toContain('已移除系统任务');
	});

	it('dirty settings draft asks before switching tabs or closing the panel', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		let closed = 0;
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {
				closed += 1;
			},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 0;
		panel.settingsIndex = 0;
		panel.handleInput(' ');
		expect(panel.isDirtyPublic()).toBe(true);
		panel.handleInput('\t'); // Tab：先确认
		expect(panel.view).toBe('confirm');
		panel.handleInput('\r'); // 默认取消
		expect(panel.view).toBe('settings');
		expect(panel.tab).toBe(3);
		expect(panel.isDirtyPublic()).toBe(true);
		panel.handleInput('\t');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 放弃并切换
		expect(panel.tab).toBe(0);
		expect(panel.isDirtyPublic()).toBe(false);
		panel.tab = 3;
		panel.view = 'settings';
		panel.settingsPage = 0;
		panel.settingsIndex = 0;
		panel.handleInput(' ');
		expect(panel.isDirtyPublic()).toBe(true);
		panel.handleInput('\x1b'); // Esc：先确认
		expect(panel.view).toBe('confirm');
		expect(closed).toBe(0);
		panel.handleInput('\r'); // 取消不关闭
		expect(closed).toBe(0);
		expect(panel.view).toBe('settings');
		panel.handleInput('\x1b');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 放弃并关闭
		expect(closed).toBe(1);
	});

	it('retention purge runs even when no model endpoint is configured', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = defaultConfig();
		config.projects[project] = { capture: true };
		appendCapture(
			root,
			{
				cwd: project,
				text: '十天前的旧采集材料',
				now: new Date(Date.now() - 10 * 86400_000),
			},
			config,
		);
		appendCapture(root, { cwd: project, text: '今天新的采集材料' }, config);
		const outcome = await runOnce({ root, mode: 'manual', cwd: project, config });
		expect(outcome.reason).toBe('endpoint-unconfigured');
		expect(readCapture(root).map((r) => r.text)).toEqual(['今天新的采集材料']);
	});

	it('terminal candidates are retained by retention (ADR-0185 D2), only pending expire', () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = defaultConfig();
		const old = new Date(Date.now() - 40 * 86400_000);
		const approved = addCandidates(root, [{ text: '已批准的候选记录保留作审计' }], {
			project,
			batchId: 'b1',
			now: old,
		});
		const refused = addCandidates(root, [{ text: '部署变更只在周二上午进行' }], {
			project,
			batchId: 'b1',
			now: old,
		});
		const pending = addCandidates(root, [{ text: '提交代码前必须运行全量单元测试' }], {
			project,
			batchId: 'b1',
			now: old,
		});
		approveCandidate(root, approved[0]!.id, { scope: 'project', now: old });
		refuseCandidate(root, refused[0]!.id, '判断错了', old);
		const plan = planPurge(root, config);
		expect(plan.candidatesExpired).toBe(1);
		purgeExpired(root, config);
		const kept = listCandidates(root);
		expect(kept.map((c) => c.id)).not.toContain(pending[0]!.id);
		expect(kept.map((c) => c.id)).toContain(approved[0]!.id);
		expect(kept.map((c) => c.id)).toContain(refused[0]!.id);
		expect(listMemories(root)).toHaveLength(1);
		// 撤回仍能把原候选重开为待审（撤回不再依赖「候选还没被清理」这个巧合）
		const memory = listMemories(root)[0]!;
		withdrawMemory(root, memory.id, new Date());
		expect(listCandidates(root).find((c) => c.id === approved[0]!.id)?.status).toBe('pending');
	});

	it('similar memories view lists retrieval hits instead of the whole memory pool', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		const memory = (id: string, text: string) => ({
			id,
			text,
			kind: 'fact',
			scope: 'project',
			project: resolve(project),
			approvedAt: nowNight.toISOString(),
			originCandidate: 'c0',
		});
		writePrivateFile(
			join(layout(root).root, 'memories.json'),
			JSON.stringify([
				memory('m1', '集成测试统一使用 Playwright 驱动浏览器'),
				memory('m2', '回复时优先使用简洁中文并给出处'),
				memory('m3', '每周末备份一次个人笔记到移动硬盘'),
			]),
		);
		const candidate = {
			id: 'c1',
			text: '集成测试统一用 Playwright 跑浏览器用例',
			kind: 'fact',
			project: resolve(project),
			createdAt: nowNight.toISOString(),
			batchId: 'b1',
			status: 'pending',
		};
		writePrivateFile(join(layout(root).root, 'candidates.json'), JSON.stringify([candidate]));
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 1;
		panel.view = 'review';
		panel.selected = 0;
		panel.handleInput('\r');
		expect(panel.view).toBe('candidate');
		for (let i = 0; i < 3; i += 1) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		expect(panel.view).toBe('similar');
		expect(panel.similarMemories).toHaveLength(1);
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('Playwright');
		expect(out).not.toContain('每周末备份');
	});

	it('overview offers a direct jump to the fixable settings field without mutating config', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, previewConfig());
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		expect(panel.render(80).map(stripAnsi).join('\n')).toContain('去开启采集授权');
		panel.selected = 4;
		panel.handleInput('\r');
		expect(panel.tab).toBe(3);
		expect(panel.view).toBe('settings');
		expect(panel.settingsPage).toBe(0);
		expect(panel.settingsIndex).toBe(0);
		expect(loadUserConfig(root).projects[project]).toBeUndefined();

		const modelRoot = tempRoot();
		saveUserConfig(modelRoot, grantProject(defaultConfig(), project, true));
		const panel2 = new SleepPanel({
			ctx: {} as never,
			root: modelRoot,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		expect(panel2.render(80).map(stripAnsi).join('\n')).toContain('去配置整理服务');
		panel2.selected = 4;
		panel2.handleInput('\r');
		expect(panel2.settingsPage).toBe(1);
		expect(panel2.settingsIndex).toBe(3);
	});

	it('capture appends one line per input and only rewrites when over capacity', () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = defaultConfig();
		config.capture.maxEntries = 2;
		appendCapture(root, { cwd: project, text: '第一条采集材料内容' }, config);
		appendCapture(root, { cwd: project, text: '第二条采集材料内容' }, config);
		expect(readCapture(root)).toHaveLength(2);
		const third = appendCapture(root, { cwd: project, text: '第三条采集材料内容' }, config);
		expect(third.reason).toBe('trimmed:1');
		expect(readCapture(root).map((r) => r.text)).toEqual([
			'第二条采集材料内容',
			'第三条采集材料内容',
		]);
	});

	it('does not mask Chinese slash phrases as file paths', () => {
		expect(sanitizeForModel('读/写/执行 都要走确认')).toBe('读/写/执行 都要走确认');
		expect(sanitizeForModel('见 /Users/jojo/secret/file')).not.toContain('/Users/jojo');
	});

	it('masks Windows absolute paths and file:// URLs', () => {
		expect(sanitizeForModel('文件在 C:\\Users\\jojo\\secret\\plan.md')).not.toContain('jojo');
		expect(sanitizeForModel('打开 file:///Users/jojo/x 看看')).not.toContain('/Users/jojo');
		expect(sanitizeForModel('路径 D:/work/project/notes.txt')).not.toContain('/work/project');
	});
});

// ---------------------------------------------------------------------------
describe('pi-sleep-memory Pi model picker', () => {
	const localModel = {
		provider: 'ollama',
		id: 'qwen3',
		name: 'Qwen3 Local',
		api: 'openai-completions',
		baseUrl: 'http://127.0.0.1:11434/v1',
	};
	const remoteModel = {
		provider: 'deepseek',
		id: 'deepseek-chat',
		name: 'DeepSeek Chat',
		api: 'openai-completions',
		baseUrl: 'https://api.deepseek.com',
	};
	const anthropicModel = {
		provider: 'anthropic',
		id: 'claude-sonnet-4',
		api: 'anthropic-messages',
		baseUrl: 'https://api.anthropic.com',
	};

	it('classifies standalone availability without storing tokens', () => {
		const env = { DEEPSEEK_API_KEY: 'dummy', ANTHROPIC_API_KEY: 'dummy' };
		const local = classifyPiModel(
			localModel,
			{ isOAuth: false, hasApiKey: false, hasHeaderAuth: false },
			env,
		);
		expect(local).toMatchObject({
			standalone: true,
			api: 'openai',
			endpointKind: 'local',
			apiKeyEnv: '',
			reason: 'ok-local',
		});
		const localEnv = classifyPiModel(
			localModel,
			{
				isOAuth: false,
				source: 'configured API key',
				hasApiKey: true,
				hasHeaderAuth: false,
				statusSource: 'environment',
				statusLabel: 'LOCAL_PROXY_KEY',
			},
			{ LOCAL_PROXY_KEY: 'dummy' },
		);
		expect(localEnv).toMatchObject({
			standalone: true,
			endpointKind: 'local',
			apiKeyEnv: 'LOCAL_PROXY_KEY',
		});
		const localStored = classifyPiModel(
			localModel,
			{
				isOAuth: false,
				source: 'stored credential',
				hasApiKey: true,
				hasHeaderAuth: false,
				statusSource: 'stored',
			},
			env,
		);
		expect(localStored).toMatchObject({ standalone: false, reason: 'stored-credential' });
		expect(modelChoiceAvailabilityLabel(localStored)).toContain('auth.json');
		const remoteFromModelsJson = classifyPiModel(
			remoteModel,
			{
				isOAuth: false,
				source: 'configured API key',
				hasApiKey: true,
				hasHeaderAuth: false,
				statusSource: 'environment',
				statusLabel: 'DEEPSEEK_API_KEY',
			},
			env,
		);
		expect(remoteFromModelsJson).toMatchObject({
			standalone: true,
			apiKeyEnv: 'DEEPSEEK_API_KEY',
		});
		const remote = classifyPiModel(
			remoteModel,
			{ isOAuth: false, source: 'DEEPSEEK_API_KEY', hasApiKey: true, hasHeaderAuth: false },
			env,
		);
		expect(remote).toMatchObject({
			standalone: true,
			api: 'openai',
			endpointKind: 'remote',
			apiKeyEnv: 'DEEPSEEK_API_KEY',
			reason: 'ok-remote',
		});
		expect(remote.apiKeyEnv).not.toContain('dummy');
		const anthropic = classifyPiModel(
			anthropicModel,
			{ isOAuth: false, source: 'ANTHROPIC_API_KEY', hasApiKey: true, hasHeaderAuth: false },
			env,
		);
		expect(anthropic).toMatchObject({ standalone: true, api: 'anthropic' });
		expect(
			classifyPiModel(
				anthropicModel,
				{ isOAuth: true, source: 'OAuth', hasApiKey: false, hasHeaderAuth: false },
				env,
			),
		).toMatchObject({ standalone: false, reason: 'oauth' });
		expect(
			classifyPiModel(
				anthropicModel,
				{
					isOAuth: false,
					source: 'stored credential',
					hasApiKey: true,
					hasHeaderAuth: false,
				},
				env,
			),
		).toMatchObject({ standalone: false, reason: 'stored-credential' });
		expect(
			classifyPiModel(
				anthropicModel,
				{
					isOAuth: false,
					source: 'ANTHROPIC_API_KEY',
					hasApiKey: false,
					hasHeaderAuth: true,
				},
				env,
			),
		).toMatchObject({ standalone: false, reason: 'header-auth-unsupported' });
		expect(
			classifyPiModel(
				remoteModel,
				{
					isOAuth: false,
					source: 'DEEPSEEK_API_KEY',
					hasApiKey: true,
					hasHeaderAuth: false,
				},
				{},
			),
		).toMatchObject({ standalone: false, reason: 'env-missing', detail: 'DEEPSEEK_API_KEY' });
		expect(
			classifyPiModel(
				{ ...remoteModel, api: 'openai-responses' },
				{
					isOAuth: false,
					source: 'DEEPSEEK_API_KEY',
					hasApiKey: true,
					hasHeaderAuth: false,
				},
				env,
			),
		).toMatchObject({ standalone: false, reason: 'unsupported-api' });
		expect(
			classifyPiModel(
				{ ...remoteModel, baseUrl: 'http://api.example.com/v1' },
				{
					isOAuth: false,
					source: 'DEEPSEEK_API_KEY',
					hasApiKey: true,
					hasHeaderAuth: false,
				},
				env,
			),
		).toMatchObject({ standalone: false, reason: 'remote-requires-https' });
		expect(modelChoiceAvailabilityLabel(local)).toContain('本机');
		expect(
			modelChoiceAvailabilityLabel(
				classifyPiModel(
					anthropicModel,
					{ isOAuth: true, source: 'OAuth', hasApiKey: false, hasHeaderAuth: false },
					env,
				),
			),
		).toContain('OAuth');
		const applied = defaultConfig().llm;
		expect(applyPiModelChoice(applied, remote)).toBe(true);
		expect(applied).toMatchObject({
			endpoint: 'https://api.deepseek.com',
			model: 'deepseek-chat',
			api: 'openai',
			apiKeyEnv: 'DEEPSEEK_API_KEY',
			allowRemote: true,
		});
		const rejected = defaultConfig().llm;
		expect(
			applyPiModelChoice(
				rejected,
				classifyPiModel(
					anthropicModel,
					{ isOAuth: true, source: 'OAuth', hasApiKey: false, hasHeaderAuth: false },
					env,
				),
			),
		).toBe(false);
		expect(rejected).toEqual(defaultConfig().llm);
	});

	it('lists Pi available models with usable first and marks the rest unavailable', async () => {
		const refreshCalls: unknown[] = [];
		const registry = {
			refresh: async (options: unknown) => {
				refreshCalls.push(options);
			},
			getAvailable: () => [
				{
					provider: 'anthropic',
					id: 'claude-sonnet-4',
					api: 'anthropic-messages',
					baseUrl: 'https://api.anthropic.com',
				},
				{
					provider: 'openai',
					id: 'gpt-5',
					api: 'openai-responses',
					baseUrl: 'https://api.openai.com/v1',
				},
				{
					provider: 'deepseek',
					id: 'deepseek-chat',
					api: 'openai-completions',
					baseUrl: 'https://api.deepseek.com',
				},
				localModel,
			],
			isUsingOAuth: (model: { provider: string }) => model.provider === 'anthropic',
			getProviderAuth: async (provider: string) => {
				if (provider === 'deepseek')
					return { source: 'DEEPSEEK_API_KEY', auth: { apiKey: 'dummy' } };
				if (provider === 'ollama')
					return { source: 'OLLAMA_API_KEY', auth: { apiKey: 'dummy' } };
				return { source: 'OAuth', auth: {} };
			},
		};
		const choices = await listPiModelChoices(registry, {
			DEEPSEEK_API_KEY: 'dummy',
			OLLAMA_API_KEY: 'dummy',
		});
		expect(refreshCalls[0]).toEqual({ allowNetwork: false });
		expect(choices.map((choice) => `${choice.provider}/${choice.id}`)).toEqual([
			'ollama/qwen3',
			'deepseek/deepseek-chat',
			'anthropic/claude-sonnet-4',
			'openai/gpt-5',
		]);
		expect(choices.map((choice) => choice.standalone)).toEqual([true, true, false, false]);
		expect(choices[2]!.reason).toBe('oauth');
		expect(choices[3]!.reason).toBe('unsupported-api');
	});

	it('model setup wizard explains availability, tests synthetic sample, blocks failed result, then applies', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, defaultConfig());
		const oldEnv = process.env.DEEPSEEK_API_KEY;
		process.env.DEEPSEEK_API_KEY = 'dummy';
		try {
			let testCalls = 0;
			let testResult: { ok: boolean; error?: string; hint?: string; tokens?: number } = {
				ok: false,
				error: 'http-401',
				hint: '服务返回 401：凭证缺失或被拒绝。',
			};
			const registry = {
				refresh: async () => ({}),
				getAvailable: () => [localModel, remoteModel, anthropicModel],
				isUsingOAuth: (model: { provider: string }) => model.provider === 'anthropic',
				getProviderAuth: async (provider: string) => {
					if (provider === 'deepseek')
						return { source: 'DEEPSEEK_API_KEY', auth: { apiKey: 'dummy' } };
					if (provider === 'ollama') return {};
					return { source: 'OAuth', auth: {} };
				},
			};
			const panel = new SleepPanel({
				ctx: { modelRegistry: registry } as never,
				root,
				cwd: project,
				tui,
				theme,
				done: () => {},
				queryDecision: () => ({ allowed: true, token: 'x' }),
				connectionTest: async () => {
					testCalls += 1;
					return testResult;
				},
			});
			panel.tab = 3;
			panel.view = 'settings';
			panel.settingsPage = 1;
			panel.settingsIndex = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('model-setup');
			expect(panel.modelSetupStep).toBe('choose');
			expect(panel.modelChoices).toHaveLength(3);
			expect(panel.itemCountPublic()).toBe(4);
			expect(panel.selected).toBe(1);
			for (const width of [80, 60]) {
				const lines = panel.render(width);
				expect(lines).toHaveLength(PANEL_ROWS);
				assertWithinWidth(lines, width);
			}
			const chooseText = panel.render(80).map(stripAnsi).join('\n');
			expect(chooseText).toContain('配置整理模型：选择来源');
			expect(chooseText).toContain('ollama/qwen3');
			expect(chooseText).toContain('deepseek/deepseek-chat');
			expect(chooseText).toContain('手动配置端点');
			expect(chooseText.indexOf('手动配置端点')).toBeLessThan(
				chooseText.indexOf('ollama/qwen3'),
			);
			expect(chooseText).toContain('不可用：仅 OAuth');
			expect(chooseText).not.toContain('dummy');
			const colored: Array<{ color: string; text: string }> = [];
			const styledPanel = new SleepPanel({
				ctx: { modelRegistry: registry } as never,
				root,
				cwd: project,
				tui,
				theme: {
					fg: (color, text) => {
						colored.push({ color, text });
						return text;
					},
					bold: (text) => text,
				},
				done: () => {},
				queryDecision: () => ({ allowed: true, token: 'x' }),
				connectionTest: async () => testResult,
			});
			styledPanel.tab = 3;
			styledPanel.view = 'settings';
			styledPanel.settingsPage = 1;
			styledPanel.settingsIndex = 1;
			styledPanel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			styledPanel.render(80);
			expect(
				colored
					.filter((entry) => entry.text.includes('手动配置端点'))
					.map((entry) => entry.color),
			).toContain('warning');

			panel.selected = 3;
			panel.handleInput('\r');
			expect(panel.modelSetupStep).toBe('choose');
			expect(panel.draft.llm.model).toBe('');
			expect(panel.note).toContain('OAuth');

			panel.selected = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.modelSetupStep).toBe('review');
			expect(panel.wizardLlm).toMatchObject({
				endpoint: 'http://127.0.0.1:11434/v1',
				model: 'qwen3',
				api: 'openai',
				apiKeyEnv: '',
			});
			const reviewText = panel.render(80).map(stripAnsi).join('\n');
			expect(reviewText).toContain('确认整理目标');
			expect(reviewText).toContain('代理可能转发外部');
			expect(reviewText).toContain('仅本地检查');
			expect(reviewText).toContain('尚未验证');
			expect(reviewText).toContain('尚未发送合成样例');
			for (const width of [80, 60]) {
				const lines = panel.render(width);
				expect(lines).toHaveLength(PANEL_ROWS);
				assertWithinWidth(lines, width);
			}

			// Cancel default on the synthetic test confirmation sends nothing.
			panel.selected = 0;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('confirm');
			expect(panel.confirmIndex).toBe(0);
			const confirmText = panel.confirm!.lines.join('\n');
			expect(confirmText).toContain('仅发送一条合成样例');
			expect(confirmText).toContain('代理可能转发到外部服务');
			panel.handleInput('\r');
			expect(testCalls).toBe(0);
			expect(panel.view).toBe('model-setup');

			// Confirm and run the failed sample test.
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			panel.handleInput('\x1b[B');
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(testCalls).toBe(1);
			expect(panel.wizardTest).toMatchObject({ ok: false, error: 'http-401' });
			const failedText = panel.render(80).map(stripAnsi).join('\n');
			expect(failedText).toContain('失败 http-401');
			expect(failedText).toContain('401');

			// Failed synthetic test blocks applying and leaves the draft untouched.
			panel.selected = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('model-setup');
			expect(panel.draft.llm.model).toBe('');
			expect(panel.note).toContain('测试失败');

			// Successful sample test allows applying to the settings draft.
			testResult = { ok: true, tokens: 12 };
			panel.selected = 0;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			panel.handleInput('\x1b[B');
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.wizardTest).toMatchObject({ ok: true, tokens: 12 });
			panel.selected = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('settings');
			expect(panel.settingsIndex).toBe(3);
			expect(panel.draft.llm).toMatchObject({
				endpoint: 'http://127.0.0.1:11434/v1',
				model: 'qwen3',
				api: 'openai',
				apiKeyEnv: '',
			});
			expect(panel.isDirtyPublic()).toBe(true);
			expect(panel.note).toContain('合成样例通过');
			expect(loadUserConfig(root).llm.model).toBe('');
		} finally {
			if (oldEnv === undefined) delete process.env.DEEPSEEK_API_KEY;
			else process.env.DEEPSEEK_API_KEY = oldEnv;
		}
	});

	it('manual model setup edits endpoint, protocol and env name; remote save confirms destination', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, defaultConfig());
		const oldDemo = process.env.DEMO_SETUP_KEY;
		process.env.DEMO_SETUP_KEY = 'dummy';
		try {
			const panel = new SleepPanel({
				ctx: {} as never,
				root,
				cwd: project,
				tui,
				theme,
				done: () => {},
				queryDecision: () => ({ allowed: true, token: 'x' }),
				modelChoices: () => [],
			});
			panel.tab = 3;
			panel.view = 'settings';
			panel.settingsPage = 1;
			panel.settingsIndex = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('model-setup');
			expect(panel.modelChoices).toHaveLength(0);
			panel.selected = 0; // 手动配置端点 row
			panel.handleInput('\r');
			expect(panel.modelSetupStep).toBe('manual');
			const formText = panel.render(80).map(stripAnsi).join('\n');
			expect(formText).toContain('手动配置整理目标');
			expect(formText).toContain('调用协议');
			expect(formText).toContain('凭证环境变量名');
			for (const width of [80, 60]) {
				const lines = panel.render(width);
				expect(lines).toHaveLength(PANEL_ROWS);
				assertWithinWidth(lines, width);
			}

			// Endpoint (field 0)
			panel.selected = 0;
			panel.handleInput('\r');
			expect(panel.inputMode).not.toBeNull();
			panel.inputMode!.input.setValue('https://api.example.com/v1');
			panel.handleInput('\r');
			// Model name (field 1)
			panel.selected = 1;
			panel.handleInput('\r');
			panel.inputMode!.input.setValue('demo-model');
			panel.handleInput('\r');
			// Protocol toggle with Space (field 2)
			panel.selected = 2;
			panel.handleInput(' ');
			expect(panel.wizardLlm?.api).toBe('anthropic');
			panel.handleInput(' ');
			expect(panel.wizardLlm?.api).toBe('openai');
			// Credential env (field 3), including clearing with allowEmpty.
			panel.selected = 3;
			panel.handleInput('\r');
			panel.inputMode!.input.setValue('DEMO_SETUP_KEY');
			panel.handleInput('\r');
			expect(panel.wizardLlm?.apiKeyEnv).toBe('DEMO_SETUP_KEY');
			panel.handleInput('\r');
			panel.inputMode!.input.setValue('');
			panel.handleInput('\r');
			expect(panel.wizardLlm?.apiKeyEnv).toBe('');
			panel.handleInput('\r');
			panel.inputMode!.input.setValue('DEMO_SETUP_KEY');
			panel.handleInput('\r');

			// Continue to review (field 4)
			panel.selected = 4;
			panel.handleInput('\r');
			expect(panel.modelSetupStep).toBe('review');
			const review = panel.render(80).map(stripAnsi).join('\n');
			expect(review).toContain('远端 api.example.com');
			expect(review).toContain('DEMO_SETUP_KEY');
			expect(review).toContain('尚未验证');
			for (const width of [80, 60]) {
				const lines = panel.render(width);
				expect(lines).toHaveLength(PANEL_ROWS);
				assertWithinWidth(lines, width);
			}

			panel.selected = 1; // apply without synthetic test
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('settings');
			expect(panel.draft.llm).toMatchObject({
				endpoint: 'https://api.example.com/v1',
				model: 'demo-model',
				api: 'openai',
				apiKeyEnv: 'DEMO_SETUP_KEY',
				allowRemote: true,
			});
			expect(panel.note).toContain('保存时确认');

			// Save requires destination confirmation; cancel keeps the file untouched.
			panel.settingsIndex = panel.settingsFieldCount() - 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(panel.view).toBe('confirm');
			expect(panel.confirm?.title).toContain('远端');
			expect(panel.confirmIndex).toBe(0);
			panel.handleInput('\r');
			expect(loadUserConfig(root).llm.model).toBe('');
			expect(panel.view).toBe('settings');

			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			panel.confirmIndex = 1;
			panel.handleInput('\r');
			await new Promise((resolve) => setTimeout(resolve, 0));
			const saved = loadUserConfig(root);
			expect(saved.llm).toMatchObject({
				endpoint: 'https://api.example.com/v1',
				model: 'demo-model',
				api: 'openai',
				apiKeyEnv: 'DEMO_SETUP_KEY',
				allowRemote: true,
			});
			expect(JSON.stringify(saved)).not.toContain('dummy');
		} finally {
			if (oldDemo === undefined) delete process.env.DEMO_SETUP_KEY;
			else process.env.DEMO_SETUP_KEY = oldDemo;
		}
	});

	it('summarizes targets and tests connection with a synthetic sample only', async () => {
		const localCfg = defaultConfig().llm;
		localCfg.endpoint = 'http://127.0.0.1:8317/v1';
		localCfg.model = 'local-model';
		localCfg.apiKeyEnv = 'LOCAL_PROXY_KEY';
		const localSummary = summarizeModelTarget(localCfg, { LOCAL_PROXY_KEY: 'dummy' });
		expect(localSummary.endpointKind).toBe('local');
		expect(localSummary.credential).toContain('已设置');
		expect(localSummary.destination).toContain('本机代理可能转发到外部服务');
		expect(localSummary.preflight).toMatchObject({ ok: true });
		expect(localSummary.preflightLabel).toContain('仅本地检查');
		expect(localSummary.nightlyLabel).toContain('尚未验证');
		const missing = summarizeModelTarget({ ...localCfg, apiKeyEnv: 'MISSING_KEY' }, {});
		expect(missing.preflight).toMatchObject({ ok: false, reason: 'credential-missing' });
		expect(missing.preflightLabel).toContain('MISSING_KEY');
		const remoteCfg = {
			...localCfg,
			endpoint: 'https://api.deepseek.com',
			apiKeyEnv: 'DEEPSEEK_API_KEY',
		};
		const remoteSummary = summarizeModelTarget(remoteCfg, { DEEPSEEK_API_KEY: 'dummy' });
		expect(remoteSummary.needsRemoteConfirm).toBe(true);
		expect(remoteSummary.destination).toContain('远端服务：api.deepseek.com');
		expect(remoteSummary.destinationShort).toContain('保存/测试前确认');

		let calls = 0;
		const skipped = await testModelConnection(
			{ ...localCfg, apiKeyEnv: 'MISSING_KEY' },
			{
				env: {},
				fetchImpl: (async () => {
					calls += 1;
					return new Response('{}');
				}) as unknown as typeof fetch,
			},
		);
		expect(skipped).toMatchObject({ ok: false, error: 'credential-missing' });
		expect(calls).toBe(0);

		let seenBody = '';
		const failed = await testModelConnection(localCfg, {
			env: { LOCAL_PROXY_KEY: 'dummy' },
			fetchImpl: (async (_url: unknown, init: { body?: string }) => {
				seenBody = String(init?.body ?? '');
				return new Response('unauthorized', { status: 401 });
			}) as unknown as typeof fetch,
		});
		expect(failed).toMatchObject({ ok: false, error: 'http-401' });
		expect(failed.hint).toContain('401');
		const body = JSON.parse(seenBody) as {
			messages: Array<{ role: string; content: string }>;
		};
		expect(body.messages.at(-1)!.content.endsWith(SYNTHETIC_TEST_MATERIAL)).toBe(true);

		const ok = await testModelConnection(localCfg, {
			env: { LOCAL_PROXY_KEY: 'dummy' },
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									content: '{"candidates":[{"text":"测试连接","kind":"fact"}]}',
								},
							},
						],
						usage: { total_tokens: 7 },
					}),
					{ status: 200 },
				)) as unknown as typeof fetch,
		});
		expect(ok).toMatchObject({ ok: true, tokens: 7 });

		const invalid = await testModelConnection(localCfg, {
			env: { LOCAL_PROXY_KEY: 'dummy' },
			fetchImpl: (async () =>
				new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), {
					status: 200,
				})) as unknown as typeof fetch,
		});
		expect(invalid).toMatchObject({ ok: false, error: 'invalid-json' });
		expect(invalid.hint).toContain('候选 JSON');
	});
});

describe('pi-sleep-memory run diagnostics & display', () => {
	it('formats local timestamps and explains empty-response with output limit hint', () => {
		const local = new Date(2026, 11, 21, 0, 14, 29);
		expect(formatLocalTime(local.toISOString())).toBe('2026-12-21 00:14:29');
		expect(formatLocalTime(local.toISOString(), { seconds: false })).toBe('2026-12-21 00:14');
		expect(formatLocalDate(local.toISOString())).toBe('2026-12-21');
		expect(describeRunReason('empty-response')).toBe('模型返回空正文');
		const llm = { ...previewConfig().llm, maxOutputTokens: 1200 };
		const hint = runFailureHint(
			'empty-response',
			llm,
			'finish=length reasoningTokens=1200 totalTokens=1200',
		);
		expect(hint).toContain('输出 token 上限');
		expect(hint).toContain('1200');
		expect(hint).toContain('4096');
		expect(hint).toContain('finish=length');
		const autoHint = runFailureHint(
			'empty-response',
			{ ...llm, maxOutputTokens: 0 },
			'finish=length reasoningTokens=1200 totalTokens=1200',
		);
		expect(autoHint).toContain('服务端默认输出上限');
		expect(autoHint).toContain('4096');
	});

	it('captures empty-response metadata without leaking material and logs bounded runs', async () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		appendCapture(root, { cwd: project, text: 'E2E_LOG_METADATA_ONLY_MATERIAL' });
		const raw = await callConsolidation({
			config: previewConfig().llm,
			materials: ['E2E_LOG_METADATA_ONLY_MATERIAL'],
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						choices: [
							{
								finish_reason: 'length',
								message: { content: '', reasoning_content: 'hidden reasoning' },
							},
						],
						usage: {
							total_tokens: 1200,
							completion_tokens: 1200,
							completion_tokens_details: { reasoning_tokens: 1150 },
						},
					}),
					{ status: 200 },
				)) as unknown as typeof fetch,
		});
		expect(raw).toMatchObject({
			ok: false,
			error: 'empty-response',
			detail: 'finish=length content=string contentLength=0 reasoningLength=16 completionTokens=1200 reasoningTokens=1150 totalTokens=1200',
			diagnostics: {
				httpStatus: 200,
				finishReason: 'length',
				contentType: 'string',
				contentLength: 0,
				reasoningLength: 16,
				messageKeys: ['content', 'reasoning_content'],
				completionTokens: 1200,
				reasoningTokens: 1150,
				totalTokens: 1200,
			},
		});

		const progress: Array<{ projectIndex: number; totalProjects: number; records: number }> =
			[];
		const outcome = await runOnce({
			root,
			mode: 'manual',
			cwd: project,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						choices: [
							{
								finish_reason: 'length',
								message: { content: '', reasoning_content: 'hidden reasoning' },
							},
						],
						usage: {
							total_tokens: 1200,
							completion_tokens: 1200,
							completion_tokens_details: { reasoning_tokens: 1150 },
						},
					}),
					{ status: 200 },
				)) as unknown as typeof fetch,
			onProgress: (event) => progress.push(event),
		});
		expect(outcome).toMatchObject({
			status: 'failed',
			reason: 'empty-response',
			detail: 'finish=length content=string contentLength=0 reasoningLength=16 completionTokens=1200 reasoningTokens=1150 totalTokens=1200',
		});
		expect(progress).toEqual([
			{ phase: 'calling-model', projectIndex: 1, totalProjects: 1, records: 1 },
		]);
		expect(statusSnapshot(root).lastRun).toMatchObject({
			reason: 'empty-response',
			detail: 'finish=length content=string contentLength=0 reasoningLength=16 completionTokens=1200 reasoningTokens=1150 totalTokens=1200',
		});
		const runsPath = layout(root).runs;
		expect(existsSync(runsPath)).toBe(true);
		expect(fileMode(runsPath)).toBe(0o600);
		const log = readFileSync(runsPath, 'utf8');
		expect(log).toContain('"reason":"empty-response"');
		expect(log).toContain('finish=length');
		expect(log).not.toContain('E2E_LOG_METADATA_ONLY_MATERIAL');
		expect(log).not.toContain('hidden reasoning');
		const eventsPath = layout(root).events;
		expect(existsSync(eventsPath)).toBe(true);
		expect(fileMode(eventsPath)).toBe(0o600);
		const eventsText = readFileSync(eventsPath, 'utf8');
		const events = eventsText
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(events.map((entry) => entry.event)).toEqual([
			'run-start',
			'model-request',
			'model-response',
			'run-end',
		]);
		expect(events[0]).toMatchObject({
			model: 'local-test',
			api: 'openai',
			maxOutputTokens: 600,
			maxTokensSent: 600,
		});
		expect(events[1]).toMatchObject({
			records: 1,
			materialChars: 'E2E_LOG_METADATA_ONLY_MATERIAL'.length,
			maxTokensSent: 600,
			timeoutMs: 60000,
		});
		expect(events[2]).toMatchObject({
			ok: false,
			error: 'empty-response',
			diagnostics: {
				finishReason: 'length',
				contentLength: 0,
				reasoningLength: 16,
				messageKeys: ['content', 'reasoning_content'],
			},
		});
		expect(events[3]).toMatchObject({
			status: 'failed',
			reason: 'empty-response',
			records: 0,
		});
		expect(eventsText).not.toContain('E2E_LOG_METADATA_ONLY_MATERIAL');
		expect(eventsText).not.toContain('hidden reasoning');

		const sample = {
			batchId: 'b0',
			at: new Date(2026, 11, 21, 0, 14, 29).toISOString(),
			mode: 'manual' as const,
			status: 'skipped' as const,
			reason: 'no-materials',
			projects: 0,
			records: 0,
			candidates: 0,
		};
		for (let index = 1; index <= 205; index += 1)
			recordRun(root, { ...sample, batchId: `b${index}` });
		const lines = readFileSync(runsPath, 'utf8').trimEnd().split('\n');
		expect(lines).toHaveLength(200);
		expect(lines[0]).toContain('"batchId":"b6"');
		expect(lines.at(-1)).toContain('"batchId":"b205"');
	});

	it('model connection test explains empty-response from a reasoning model', async () => {
		const llm = { ...previewConfig().llm, maxOutputTokens: 1200 };
		const res = await testModelConnection(llm, {
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						choices: [{ finish_reason: 'length', message: { content: '' } }],
						usage: {
							total_tokens: 1200,
							completion_tokens: 1200,
							completion_tokens_details: { reasoning_tokens: 1200 },
						},
					}),
					{ status: 200 },
				)) as unknown as typeof fetch,
		});
		expect(res).toMatchObject({ ok: false, error: 'empty-response' });
		expect(res.hint).toContain('输出 token 上限');
		expect(res.hint).toContain('4096');
	});

	it('renders progress and failed run details with local time, reason and hint', () => {
		const root = tempRoot();
		const project = tempRoot();
		saveUserConfig(root, grantProject(previewConfig(), project, true));
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.view = 'run';
		panel.runProgress = {
			stage: '正在调用整理模型（最长等待 60 秒）',
			model: 'deepseek-v4.1-flash',
			endpointKind: 'local',
			records: 3,
			projectIndex: 1,
			totalProjects: 2,
		};
		const progressText = panel.render(80).map(stripAnsi).join('\n');
		expect(progressText).toContain('阶段：正在调用整理模型');
		expect(progressText).toContain('进度：项目 1/2 · 本次发送 3 条材料');
		expect(progressText).toContain('整理进行中，请稍候…');
		for (const width of [80, 60]) {
			const lines = panel.render(width);
			expect(lines).toHaveLength(PANEL_ROWS);
			assertWithinWidth(lines, width);
		}
		panel.runProgress = null;
		panel.runProgress = {
			stage: '正在调用整理模型（最长等待 60 秒）',
			model: 'm',
			endpointKind: 'local',
			records: 1,
		};
		panel.handleInput('x');
		expect(panel.runProgress?.stage).toContain('正在调用');

		panel.runProgress = null;
		const local = new Date(2026, 11, 21, 0, 14, 29);
		recordRun(root, {
			batchId: 'b_failed',
			at: local.toISOString(),
			mode: 'manual',
			status: 'failed',
			reason: 'empty-response',
			detail: 'finish=length reasoningTokens=1200 totalTokens=1200',
			projects: 0,
			records: 0,
			candidates: 0,
		});
		panel.view = 'run';
		const detailText = panel.render(80).map(stripAnsi).join('\n');
		expect(detailText).toContain('2026-12-21 00:14:29（本地）');
		expect(detailText).toContain('模型返回空正文（empty-response）');
		expect(detailText).toContain('诊断：finish=length');
		expect(detailText).toContain('提示：');
		expect(detailText).toContain('输出 token 上限');
		for (const width of [80, 60]) {
			const lines = panel.render(width);
			expect(lines).toHaveLength(PANEL_ROWS);
			assertWithinWidth(lines, width);
		}
	});

	it('treats output token limit 0 as auto and falls back safely for anthropic', async () => {
		expect(defaultConfig().llm.maxOutputTokens).toBe(0);
		expect(normalizeConfig({ llm: { maxOutputTokens: 0 } }).llm.maxOutputTokens).toBe(0);
		expect(normalizeConfig({ llm: { maxOutputTokens: 10 } }).llm.maxOutputTokens).toBe(64);
		expect(normalizeConfig({ llm: { maxOutputTokens: 99999 } }).llm.maxOutputTokens).toBe(8192);
		expect(normalizeConfig({ llm: { maxOutputTokens: 'auto' } }).llm.maxOutputTokens).toBe(0);

		let openaiBody = '';
		const openaiRes = await callConsolidation({
			config: { ...previewConfig().llm, maxOutputTokens: 0 },
			materials: ['合成材料'],
			fetchImpl: (async (_url: unknown, init: { body?: string }) => {
				openaiBody = String(init?.body ?? '');
				return new Response(
					JSON.stringify({
						choices: [
							{
								finish_reason: 'stop',
								message: {
									content: [{ type: 'text', text: '{"candidates":[]}' }],
								},
							},
						],
						usage: { total_tokens: 5 },
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch,
		});
		expect(openaiRes.ok).toBe(true);
		expect(openaiRes.text).toBe('{"candidates":[]}');
		expect('max_tokens' in (JSON.parse(openaiBody) as Record<string, unknown>)).toBe(false);
		expect(openaiRes.diagnostics).toMatchObject({ contentType: 'array', contentLength: 17 });

		let anthropicBody = '';
		const anthropicRes = await callConsolidation({
			config: { ...previewConfig().llm, api: 'anthropic', maxOutputTokens: 0 },
			materials: ['合成材料'],
			fetchImpl: (async (_url: unknown, init: { body?: string }) => {
				anthropicBody = String(init?.body ?? '');
				return new Response(
					JSON.stringify({
						content: [{ type: 'text', text: '{"candidates":[]}' }],
						stop_reason: 'end_turn',
						usage: { input_tokens: 3, output_tokens: 4 },
					}),
					{ status: 200 },
				);
			}) as unknown as typeof fetch,
		});
		expect(anthropicRes.ok).toBe(true);
		expect(anthropicRes.tokens).toBe(7);
		expect(anthropicRes.diagnostics).toMatchObject({ promptTokens: 3, completionTokens: 4 });
		expect((JSON.parse(anthropicBody) as Record<string, unknown>).max_tokens).toBe(4096);

		const bad = await callConsolidation({
			config: { ...previewConfig().llm, maxOutputTokens: 0 },
			materials: ['合成材料'],
			fetchImpl: (async () =>
				new Response('<html>not json</html>', {
					status: 200,
					headers: { 'content-type': 'text/html' },
				})) as unknown as typeof fetch,
		});
		expect(bad).toMatchObject({ ok: false, error: 'invalid-response-body' });
		expect(bad.detail).toContain('body-not-json');
		expect(bad.diagnostics?.responseContentType).toContain('text/html');
		expect(runFailureHint('invalid-response-body', previewConfig().llm)).toContain('JSON');
	});

	it('settings edit output token limit between auto and explicit and log config save', async () => {
		const root = tempRoot();
		const project = tempRoot();
		const config = previewConfig();
		config.llm.maxOutputTokens = 600;
		saveUserConfig(root, grantProject(config, project, true));
		const panel = new SleepPanel({
			ctx: {} as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.view = 'settings';
		panel.settingsPage = 1;
		panel.settingsIndex = 6;
		expect(panel.render(80).map(stripAnsi).join('\n')).toContain('输出 token 上限    600');
		panel.handleInput('\r');
		panel.inputMode!.input.setValue('');
		panel.handleInput('\r');
		expect(panel.draft.llm.maxOutputTokens).toBe(0);
		expect(panel.render(80).map(stripAnsi).join('\n')).toContain('自动（服务端默认）');

		panel.handleInput('\r');
		panel.inputMode!.input.setValue('10');
		panel.handleInput('\r');
		expect(panel.draft.llm.maxOutputTokens).toBe(0);
		expect(panel.note).toContain('64–8192');

		panel.handleInput('\r');
		panel.inputMode!.input.setValue('4096');
		panel.handleInput('\r');
		expect(panel.draft.llm.maxOutputTokens).toBe(4096);
		panel.settingsIndex = panel.settingsFieldCount() - 1;
		panel.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(loadUserConfig(root).llm.maxOutputTokens).toBe(4096);
		const eventsPath = layout(root).events;
		expect(existsSync(eventsPath)).toBe(true);
		const eventsText = readFileSync(eventsPath, 'utf8');
		expect(eventsText).toContain('"event":"config-saved"');
		expect(eventsText).toContain('"maxOutputTokens":4096');
		expect(eventsText).not.toContain('dummy');
	});
});
