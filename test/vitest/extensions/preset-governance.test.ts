import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
	appendDriftEvents,
	applyUndoRecord,
	buildDisableExtensionPlan,
	buildPreferencePromotionPlan,
	commitConfigPlan,
	driftEventsFilePath,
	evidenceFilePath,
	ignorePreferenceCandidate,
	listDriftCandidates,
	listPreferenceCandidates,
	listUndoRecords,
	recordPreferenceEvidence,
	type DriftEventRecord,
	type PreferenceCandidate,
} from '../../../extensions/meta/preset/governance.js';
import { applyToolEntries, stripJsonComments } from '../../../extensions/meta/preset/chain.js';

const ORIGINAL_HOME = process.env.HOME;
let tmpHome = '';
let tmpCwd = '';

beforeEach(() => {
	tmpHome = resolve(tmpdir(), `preset-governance-${randomUUID()}`);
	tmpCwd = join(tmpHome, 'project');
	mkdirSync(tmpCwd, { recursive: true });
	process.env.HOME = tmpHome;
});

afterEach(() => {
	process.env.HOME = ORIGINAL_HOME;
	rmSync(tmpHome, { recursive: true, force: true });
});

function makeCandidate(overrides: Partial<PreferenceCandidate> = {}): PreferenceCandidate {
	const base = {
		project: tmpCwd,
		source: 'named-preset' as const,
		preset: 'plan',
		dimension: 'tools' as const,
		item: 'edit',
		direction: 'enable' as const,
		sessionId: 's1',
		key: 'k',
		sessions: ['s1', 's2', 's3'],
		firstAt: new Date().toISOString(),
		lastAt: new Date().toISOString(),
		count: 3,
		reverseCount: 0,
	};
	return { ...base, ...overrides };
}

describe('偏好证据存储（ADR-0181 D3）', () => {
	it('仅按独立会话计数，保留反向证据，可忽略', () => {
		const base = {
			project: tmpCwd,
			source: 'named-preset' as const,
			preset: 'plan',
			dimension: 'tools' as const,
			item: 'edit',
			direction: 'enable' as const,
		};
		recordPreferenceEvidence(tmpCwd, { ...base, sessionId: 's1' });
		recordPreferenceEvidence(tmpCwd, { ...base, sessionId: 's1' });
		expect(listPreferenceCandidates(tmpCwd)).toHaveLength(0);
		recordPreferenceEvidence(tmpCwd, { ...base, sessionId: 's2' });
		recordPreferenceEvidence(tmpCwd, { ...base, sessionId: 's3' });
		expect(listPreferenceCandidates(tmpCwd)[0]?.count).toBe(3);
		recordPreferenceEvidence(tmpCwd, {
			...base,
			direction: 'disable',
			sessionId: 's4',
		});
		const cand = listPreferenceCandidates(tmpCwd)[0]!;
		expect(cand.reverseCount).toBe(1);
		expect(cand.reverseLastAt).toBeTruthy();
		ignorePreferenceCandidate(tmpCwd, cand.key);
		expect(listPreferenceCandidates(tmpCwd)).toHaveLength(0);
		expect(evidenceFilePath(tmpCwd)).toContain('preference-evidence.json');
	});

	it('偏好候选按项目隔离，别的项目的证据不出现在本项目的候选里', () => {
		const otherProject = resolve(tmpHome, 'other-project');
		mkdirSync(otherProject, { recursive: true });
		const base = {
			source: 'named-preset' as const,
			preset: 'plan',
			dimension: 'tools' as const,
			item: 'edit',
			direction: 'enable' as const,
		};
		for (const sessionId of ['s1', 's2', 's3']) {
			recordPreferenceEvidence(otherProject, { ...base, project: otherProject, sessionId });
		}
		expect(listPreferenceCandidates(tmpCwd)).toHaveLength(0);
		expect(listPreferenceCandidates(otherProject)).toHaveLength(1);
	});
});

describe('提升计划与事务写入（ADR-0181 D4/D5）', () => {
	it('项目级具名 preset 最小改动、保留其它条目，可撤销', () => {
		const projectConfig = resolve(tmpCwd, '.pi/extensions-data/preset/config.json');
		mkdirSync(resolve(projectConfig, '..'), { recursive: true });
		writeFileSync(
			projectConfig,
			JSON.stringify({
				other: { tools: ['read'] },
				plan: { tools: ['read', 'grep', 'edit'], skills: ['a'] },
			}),
		);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(true);
		const written = JSON.parse(readFileSync(projectConfig, 'utf8'));
		expect(written.other).toEqual({ tools: ['read'] });
		expect(written.plan.tools).toEqual(['read', 'grep']);
		expect(written.plan.skills).toEqual(['a']);
		expect(listUndoRecords(tmpCwd)).toHaveLength(1);

		// 预览后配置被外部修改 → 拒绝覆盖
		const stale = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		writeFileSync(projectConfig, JSON.stringify({ plan: { tools: ['read'] } }));
		expect(commitConfigPlan(tmpCwd, stale).ok).toBe(false);

		// 撤销检测当前内容等于写入内容
		const undo = listUndoRecords(tmpCwd)[0]!;
		writeFileSync(projectConfig, undo.afterContent);
		expect(applyUndoRecord(tmpCwd, undo.id).ok).toBe(true);
		expect(JSON.parse(readFileSync(projectConfig, 'utf8')).plan.tools).toEqual([
			'read',
			'grep',
			'edit',
		]);
	});

	it('撤销保留无关后续编辑；目标规则变化则拒绝；撤销后不立即重提候选', () => {
		const projectConfig = resolve(tmpCwd, '.pi/extensions-data/preset/config.json');
		mkdirSync(resolve(projectConfig, '..'), { recursive: true });
		writeFileSync(
			projectConfig,
			JSON.stringify(
				{
					other: { tools: ['read'] },
					plan: { tools: ['read', 'grep', 'edit'], skills: ['a'] },
				},
				null,
				2,
			),
		);
		const evidence = {
			project: tmpCwd,
			source: 'named-preset' as const,
			preset: 'plan',
			dimension: 'tools' as const,
			item: 'edit',
			direction: 'disable' as const,
		};
		for (const sessionId of ['s1', 's2', 's3']) {
			recordPreferenceEvidence(tmpCwd, { ...evidence, sessionId });
		}
		expect(listPreferenceCandidates(tmpCwd)).toHaveLength(1);
		const cand = listPreferenceCandidates(tmpCwd)[0]!;
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: cand,
			scope: 'project',
		});
		expect(commitConfigPlan(tmpCwd, plan).ok).toBe(true);
		// 目标配置在提升后被改了两处：一处无关字段，一处同文件其它 preset
		const edited = JSON.parse(readFileSync(projectConfig, 'utf8'));
		edited.plan.skills = ['a', 'b'];
		edited.other = { tools: ['read', 'bash'] };
		writeFileSync(projectConfig, JSON.stringify(edited, null, 2));
		const undo = listUndoRecords(tmpCwd)[0]!;
		expect(applyUndoRecord(tmpCwd, undo.id).ok).toBe(true);
		const restored = JSON.parse(readFileSync(projectConfig, 'utf8'));
		expect(restored.plan.tools).toEqual(['read', 'grep', 'edit']);
		expect(restored.plan.skills).toEqual(['a', 'b']);
		expect(restored.other).toEqual({ tools: ['read', 'bash'] });
		// 撤销后同一证据的候选不立即重新出现
		expect(listPreferenceCandidates(tmpCwd)).toHaveLength(0);

		// 目标维度被后续改动：撤销拒绝且不覆盖当前配置
		const plan2 = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: cand,
			scope: 'project',
		});
		expect(commitConfigPlan(tmpCwd, plan2).ok).toBe(true);
		const changed = JSON.parse(readFileSync(projectConfig, 'utf8'));
		changed.plan.tools = ['read', 'grep', 'bash'];
		writeFileSync(projectConfig, JSON.stringify(changed, null, 2));
		const undo2 = listUndoRecords(tmpCwd).at(-1)!;
		const res = applyUndoRecord(tmpCwd, undo2.id);
		expect(res.ok).toBe(false);
		expect(res.reason).toContain('已变化');
		expect(JSON.parse(readFileSync(projectConfig, 'utf8')).plan.tools).toEqual([
			'read',
			'grep',
			'bash',
		]);
	});

	it('撤销后不立即重提；出现更晚的人工确认（新会话）后候选重新出现', () => {
		const t0 = new Date('2026-12-20T00:00:00Z');
		const t1 = new Date('2026-12-20T01:00:00Z');
		const t2 = new Date('2026-12-21T00:00:00Z');
		const projectConfig = resolve(tmpCwd, '.pi/extensions-data/preset/config.json');
		mkdirSync(resolve(projectConfig, '..'), { recursive: true });
		writeFileSync(
			projectConfig,
			JSON.stringify({ plan: { tools: ['read', 'edit'] } }, null, 2),
		);
		const evidence = {
			project: tmpCwd,
			source: 'named-preset' as const,
			preset: 'plan',
			dimension: 'tools' as const,
			item: 'edit',
			direction: 'disable' as const,
		};
		for (const sessionId of ['s1', 's2', 's3']) {
			recordPreferenceEvidence(tmpCwd, { ...evidence, sessionId }, t0);
		}
		const cand = listPreferenceCandidates(tmpCwd, t0)[0]!;
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: cand,
			scope: 'project',
		});
		expect(commitConfigPlan(tmpCwd, plan, t0).ok).toBe(true);
		const undo = listUndoRecords(tmpCwd, t0)[0]!;
		expect(applyUndoRecord(tmpCwd, undo.id, t1).ok).toBe(true);
		// 撤销不算反向反馈，也不立即重提原建议
		expect(listPreferenceCandidates(tmpCwd, t1)).toHaveLength(0);
		// 同一会话内再次确认不累加，lastAt 不变 → 仍然抑制
		recordPreferenceEvidence(tmpCwd, { ...evidence, sessionId: 's3' }, t1);
		expect(listPreferenceCandidates(tmpCwd, t1)).toHaveLength(0);
		// 新会话再次确认同一偏好（lastAt 晚于撤销时刻）→ 候选重新出现
		recordPreferenceEvidence(tmpCwd, { ...evidence, sessionId: 's4' }, t2);
		const back = listPreferenceCandidates(tmpCwd, t2);
		expect(back).toHaveLength(1);
		expect(back[0]!.key).toBe(cand.key);
	});

	it('目录策略链撤销保留后续编辑，并移除本次新增的键', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, '{\n  // 手写说明\n  "thinkingLevel": "low"\n}\n');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(commitConfigPlan(tmpCwd, plan).ok).toBe(true);
		expect(readFileSync(layer, 'utf8')).toContain('"tools"');
		// 提后用户又改了无关字段
		const later = readFileSync(layer, 'utf8').replace('"low"', '"high"');
		writeFileSync(layer, later);
		const undo = listUndoRecords(tmpCwd)[0]!;
		expect(applyUndoRecord(tmpCwd, undo.id).ok).toBe(true);
		const finalText = readFileSync(layer, 'utf8');
		expect(finalText).toContain('// 手写说明');
		expect(finalText).toContain('"thinkingLevel": "high"');
		expect(JSON.parse(stripJsonComments(finalText))).toEqual({ thinkingLevel: 'high' });
	});

	it('把不受约束维度改成封闭白名单时完整展示排除项', () => {
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'bash' }),
			scope: 'project',
			basePreset: { tools: undefined, skills: ['a'] },
			allItems: ['read', 'bash', 'edit'],
		});
		expect(plan.canApply).toBe(true);
		expect(plan.details.join('\n')).toContain('封闭白名单');
		expect(plan.details.join('\n')).toContain('bash');
		expect(JSON.parse(plan.afterContent).plan.tools).toEqual(['read', 'edit']);
	});

	it('目录策略链写当前 cwd 近层，不写祖先；用户级目标单独落盘', () => {
		const ancestor = resolve(tmpHome, '.agents/preset.jsonc');
		mkdirSync(resolve(ancestor, '..'), { recursive: true });
		writeFileSync(ancestor, '{ "tools": ["-write"] }\n');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan.targetPath).toBe(resolve(tmpCwd, '.agents/preset.jsonc'));
		expect(plan.canApply).toBe(true);
		expect(JSON.parse(plan.afterContent).tools).toEqual(['+edit']);
		expect(readFileSync(ancestor, 'utf8')).toContain('-write');

		const userPlan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate(),
			scope: 'user',
			basePreset: { tools: ['read'] },
		});
		expect(userPlan.targetPath).toBe(
			resolve(tmpHome, '.pi/agent/extensions-data/preset/config.json'),
		);
		expect(userPlan.details.join('\n')).toContain('遮蔽');
	});

	it('目录策略链提升保留手写注释，只改目标维度的值', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		const original = `{
  // 手写注释：为什么锁这两个工具
  "tools": ["read", "bash"],
  /* 块注释也留着 */
  "thinkingLevel": "low",
  "instructions": "看 https://example.com 与 } 号"
}
`;
		writeFileSync(layer, original);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'disable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.afterContent).toContain('// 手写注释：为什么锁这两个工具');
		expect(plan.afterContent).toContain('/* 块注释也留着 */');
		expect(plan.afterContent).toContain('"thinkingLevel": "low"');
		expect(plan.afterContent).toContain('看 https://example.com 与 } 号');
		expect(JSON.parse(stripJsonComments(plan.afterContent)).tools).toEqual(['read']);
		expect(commitConfigPlan(tmpCwd, plan).ok).toBe(true);
		const written = readFileSync(layer, 'utf8');
		expect(written).toContain('// 手写注释：为什么锁这两个工具');
		expect(written).toContain('/* 块注释也留着 */');
	});

	it('目标维度未声明时新增键，其余注释与键原样保留', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, `{\n  // 只有 thinking\n  "thinkingLevel": "low"\n}\n`);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.afterContent).toContain('// 只有 thinking');
		expect(JSON.parse(stripJsonComments(plan.afterContent))).toEqual({
			thinkingLevel: 'low',
			tools: ['+edit'],
		});
	});

	it('空对象链文件新增键仍占单独一行（不把新键拼在 `{` 后面）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, '{}\n');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.afterContent).toBe('{\n  "tools": ["+edit"]\n}\n');
	});

	it('文件以 // 尾注收尾时新增键仍能保留尾注（逗号不拼进注释）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, `{\n  "thinkingLevel": "low"\n  // 手写尾注：为什么这么配\n}\n`);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.afterContent).toContain('// 手写尾注：为什么这么配');
		expect(JSON.parse(stripJsonComments(plan.afterContent))).toEqual({
			thinkingLevel: 'low',
			tools: ['+edit'],
		});
		const inline = `{\n  "thinkingLevel": "low" // 行内尾注\n}\n`;
		writeFileSync(layer, inline);
		const plan2 = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'edit' }),
			scope: 'project',
		});
		expect(plan2.canApply).toBe(true);
		expect(plan2.afterContent).toContain('// 行内尾注');
		expect(JSON.parse(stripJsonComments(plan2.afterContent))).toEqual({
			thinkingLevel: 'low',
			tools: ['+edit'],
		});
	});

	it('目标配置没有同名 preset 时，确认页披露整份复制与基底来源', () => {
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'grep' }),
			scope: 'project',
			basePreset: { tools: ['read', 'grep'], skills: ['a'], thinkingLevel: 'high' },
			basePresetOrigin: '用户级 preset',
		});
		expect(plan.canApply).toBe(true);
		const details = plan.details.join('\n');
		expect(details).toContain('基底：目标配置里没有同名 preset');
		expect(details).toContain('将整份写入用户级 preset 的定义');
		expect(details).toContain('skills, thinkingLevel');
		expect(details).toContain('遮蔽同名用户级 preset');
	});

	it('用户级提升在不存在的配置文件上保留其余内置默认 preset', () => {
		const userFile = resolve(tmpHome, '.pi/agent/extensions-data/preset/config.json');
		expect(existsSync(userFile)).toBe(false);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'grep' }),
			scope: 'user',
			absentRoot: {
				plan: { tools: ['read', 'grep'] },
				implement: { thinkingLevel: 'medium' },
				raw: { tools: ['read', 'bash'], skills: [] },
			},
			allItems: ['read', 'grep', 'bash'],
		});
		expect(plan.canApply).toBe(true);
		const written = JSON.parse(plan.afterContent) as Record<string, unknown>;
		expect(Object.keys(written).sort()).toEqual(['implement', 'plan', 'raw']);
		expect(written.implement).toEqual({ thinkingLevel: 'medium' });
		expect(plan.details.join('\n')).toContain('本层改动：tools 从');
	});

	it('用户级提升起手于不存在的配置文件时，撤销删除该文件（不把内置默认 preset 落盘）', () => {
		const userFile = resolve(tmpHome, '.pi/agent/extensions-data/preset/config.json');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'grep' }),
			scope: 'user',
			absentRoot: {
				plan: { tools: ['read', 'grep'] },
				implement: { thinkingLevel: 'medium' },
				raw: { tools: ['read', 'bash'], skills: [] },
			},
			allItems: ['read', 'grep', 'bash'],
		});
		expect(commitConfigPlan(tmpCwd, plan).ok).toBe(true);
		expect(existsSync(userFile)).toBe(true);
		const undo = listUndoRecords(tmpCwd).at(-1);
		if (undo === undefined) throw new Error('缺少撤销记录');
		const res = applyUndoRecord(tmpCwd, undo.id);
		expect(res.ok).toBe(true);
		// 写入前文件缺席 → 撤销后仍缺席（否则内置默认 preset 会被固化进文件，此后不再随内置默认演进）
		expect(existsSync(userFile)).toBe(false);
	});

	it('链文件由本次提升创建、之后被手写追加内容时，撤销只移除本次键而不删文件', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'disable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(commitConfigPlan(tmpCwd, plan).ok).toBe(true);
		// 之后用户往同一个链文件里手写了另一个维度
		const manual = readFileSync(layer, 'utf8')
			.trim()
			.replace(/]\s*}\s*$/, '],\n  "thinkingLevel": "low"\n}\n');
		writeFileSync(layer, manual);
		const undo = listUndoRecords(tmpCwd).at(-1);
		if (undo === undefined) throw new Error('缺少撤销记录');
		expect(applyUndoRecord(tmpCwd, undo.id).ok).toBe(true);
		expect(existsSync(layer)).toBe(true);
		const finalText = readFileSync(layer, 'utf8');
		expect(finalText).toContain('"thinkingLevel": "low"');
		expect(JSON.parse(stripJsonComments(finalText))).toEqual({ thinkingLevel: 'low' });
	});

	it('用户级配置由第一次提升创建、第二次提升写了另一套 preset 时，撤销第一条不删整份文件', () => {
		const userFile = resolve(tmpHome, '.pi/agent/extensions-data/preset/config.json');
		const absentRoot = {
			plan: { tools: ['read', 'grep'] },
			implement: { thinkingLevel: 'medium' as const },
			raw: { tools: ['read', 'bash'], skills: [] },
		};
		const planA = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'grep' }),
			scope: 'user',
			absentRoot,
			allItems: ['read', 'grep', 'bash'],
		});
		expect(commitConfigPlan(tmpCwd, planA).ok).toBe(true);
		const planB = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ preset: 'mine', direction: 'disable', item: 'bash' }),
			scope: 'user',
			basePreset: { tools: ['read', 'bash'] },
		});
		expect(planB.canApply).toBe(true);
		expect(commitConfigPlan(tmpCwd, planB).ok).toBe(true);
		const undoA = listUndoRecords(tmpCwd).find((u) => u.afterContent === planA.afterContent);
		if (undoA === undefined) throw new Error('缺少第一条提升的撤销记录');
		expect(applyUndoRecord(tmpCwd, undoA.id).ok).toBe(true);
		expect(existsSync(userFile)).toBe(true);
		const restored = JSON.parse(readFileSync(userFile, 'utf8')) as Record<
			string,
			{ tools?: string[] }
		>;
		expect(restored.plan?.tools).toEqual(['read', 'grep']);
		// 第二次提升写入的 preset 必须还在
		expect(restored.mine?.tools).toEqual(['read']);
	});

	it('值区间内含手写注释时拒绝改写链文件（不删注释）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, `{\n  "tools": [\n    "read", // 读\n    "bash"\n  ]\n}\n`);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'disable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(false);
		expect(readFileSync(layer, 'utf8')).toContain('// 读');
	});

	it('多行数组值改写保留原排版（不压成一行）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(
			layer,
			`{\n  "tools": [\n    "read",\n    "bash"\n  ],\n  "thinkingLevel": "low"\n}\n`,
		);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'disable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.afterContent).toContain('"tools": [\n    "read"\n  ]');
		expect(JSON.parse(stripJsonComments(plan.afterContent)).tools).toEqual(['read']);
	});

	it('链层偏好已满足时不产出伪改动（不重排数组、不改写文件）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		const original = '{ "tools": ["read", "bash"] }\n';
		writeFileSync(layer, original);
		const enableExisting = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'read' }),
			scope: 'project',
		});
		expect(enableExisting.canApply).toBe(false);
		expect(enableExisting.reason).toContain('已满足');
		const disableMissing = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'disable', item: 'grep' }),
			scope: 'project',
		});
		expect(disableMissing.canApply).toBe(false);
		// 用户手写的文件内容原样未动
		expect(readFileSync(layer, 'utf8')).toBe(original);
	});

	it('链层是空集（[]）时 enable 写成纯名白名单，不落成放宽整层的 +item', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, '{ "tools": [] }\n');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		const written = JSON.parse(plan.afterContent) as { tools: string[] };
		// 必须是纯名白名单（只允许 bash），不能是修饰项（会叠加上一层的全部工具）
		expect(written.tools).toEqual(['bash']);
		expect(applyToolEntries(['read', 'edit'], written.tools)).toEqual(['bash']);
		// 撤销恢复成空集
		const undo = plan.undoChange;
		expect(undo?.beforeValue).toEqual([]);
		expect(undo?.afterValue).toEqual(['bash']);
	});

	it('用户级提升没有用户级同名定义时拒绝（不把项目级定义拷进用户配置）', () => {
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate(),
			scope: 'user',
			allItems: ['read', 'edit'],
		});
		expect(plan.canApply).toBe(false);
		expect(plan.reason).toContain('找不到目标 preset 定义');
	});

	it('用户级目录策略在 cwd 不在 $HOME 下时拒绝写入（无效写入按钮）', () => {
		const offHome = resolve(tmpdir(), `preset-off-home-${randomUUID()}`);
		mkdirSync(offHome, { recursive: true });
		try {
			const plan = buildPreferencePromotionPlan({
				cwd: offHome,
				candidate: makeCandidate({
					source: 'cwd-chain',
					direction: 'enable',
					item: 'edit',
				}),
				scope: 'user',
			});
			expect(plan.canApply).toBe(false);
			expect(plan.reason).toContain('不是');
			expect(plan.reason).toContain('祖先层');
		} finally {
			rmSync(offHome, { recursive: true, force: true });
		}
	});

	it('链层混写「纯名 + 同项修饰项」时提升结果不再反转（enable 真的启用）', () => {
		const layer = resolve(tmpCwd, '.agents/preset.jsonc');
		mkdirSync(resolve(layer, '..'), { recursive: true });
		writeFileSync(layer, '{ "tools": ["read", "-bash"] }\n');
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ source: 'cwd-chain', direction: 'enable', item: 'bash' }),
			scope: 'project',
		});
		expect(plan.canApply).toBe(true);
		const parsed = JSON.parse(stripJsonComments(plan.afterContent)) as { tools: string[] };
		expect(parsed.tools).toEqual(['read', 'bash']);
		expect(parsed.tools).not.toContain('-bash');
	});

	it('技能清单为空时拒绝把禁用技能写成封闭白名单（避免落成 []）', () => {
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({
				dimension: 'skills',
				item: 'some-skill',
				direction: 'disable',
			}),
			scope: 'project',
			basePreset: { instructions: 'x' },
			allItems: [],
		});
		expect(plan.canApply).toBe(false);
		expect(plan.reason).toContain('技能清单尚未收集');
		expect(plan.afterContent).not.toContain('"skills"');
	});

	it('无 preset 状态必须明确选择或新建项目级具名 preset', () => {
		const noTarget = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({
				source: 'no-preset',
				preset: '',
				item: 'bash',
				direction: 'disable',
			}),
			scope: 'project',
			allItems: ['read', 'bash', 'edit'],
		});
		expect(noTarget.canApply).toBe(false);
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({
				source: 'no-preset',
				preset: '',
				item: 'bash',
				direction: 'disable',
			}),
			scope: 'project',
			allItems: ['read', 'bash', 'edit'],
			targetPresetName: 'custom',
		});
		expect(plan.canApply).toBe(true);
		expect(plan.targetPath).toBe(resolve(tmpCwd, '.pi/extensions-data/preset/config.json'));
		expect(JSON.parse(plan.afterContent).custom.tools).toEqual(['read', 'edit']);
		expect(plan.details.join('\n')).toContain('白名单纳入项');
	});
});

describe('策略漂移归因与宿主停用（ADR-0181 D6/D7）', () => {
	function event(overrides: Partial<DriftEventRecord> = {}): DriftEventRecord {
		return {
			time: new Date().toISOString(),
			sessionId: 's1',
			project: tmpCwd,
			presetSource: 'manual',
			preset: 'plan',
			dimension: 'tools',
			item: 'edit',
			direction: 'added',
			writerCategory: 'unattributed',
			expected: ['read'],
			actual: ['read', 'edit'],
			...overrides,
		};
	}

	it('归因不明只报告，不提供停用建议', () => {
		appendDriftEvents(tmpCwd, [event(), event({ sessionId: 's2' })]);
		const cand = listDriftCandidates(tmpCwd)[0]!;
		expect(cand.count).toBe(2);
		expect(cand.sessions).toBe(2);
		expect(cand.disableEligible).toBe(false);
		expect(cand.disabledReason).toContain('归因不足');
		expect(listDriftCandidates(tmpCwd)).toHaveLength(1);
		expect(driftEventsFilePath(tmpCwd)).toContain('drift-events.jsonl');
	});

	it('可归因且项目级可控的扩展可生成宿主停用计划并撤销', () => {
		const ext = resolve(tmpCwd, '.pi/extensions/add-edit.ts');
		appendDriftEvents(tmpCwd, [
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: ext,
				extensionScope: 'project',
				extensionOrigin: 'top-level',
				sessionId: 's1',
			}),
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: ext,
				extensionScope: 'project',
				extensionOrigin: 'top-level',
				sessionId: 's2',
			}),
		]);
		const cand = listDriftCandidates(tmpCwd)[0]!;
		expect(cand.disableEligible).toBe(true);
		expect(cand.disableScopes).toEqual(['project']);
		const plan = buildDisableExtensionPlan({
			cwd: tmpCwd,
			extensionPath: ext,
			extensionName: 'add-edit',
			scope: 'project',
			observedCount: cand.count,
			affectedItems: [cand.item],
			sourceScope: cand.extensionScope,
			sourceOrigin: cand.extensionOrigin,
		});
		expect(plan.canApply).toBe(true);
		expect(plan.targetPath).toBe(resolve(tmpCwd, '.pi/settings.json'));
		expect(plan.details.join('\n')).toContain('下次启动或 /reload');
		// 连带影响不得把单个偏离项说成全部资源清单
		expect(plan.details.join('\n')).toContain('全部工具、命令、技能与资源');
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(true);
		const written = JSON.parse(readFileSync(plan.targetPath, 'utf8'));
		expect(written.extensions).toContain(`-${ext}`);
		writeFileSync(plan.targetPath, plan.afterContent);
		expect(applyUndoRecord(tmpCwd, res.undo!.id).ok).toBe(true);
	});

	it('加载来源不受目标作用域配置控制的扩展不给停用按钮', () => {
		const pkgExt = resolve(tmpHome, 'packages/some-pkg/extensions/add-edit.ts');
		appendDriftEvents(tmpCwd, [
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: pkgExt,
				extensionScope: 'user',
				extensionOrigin: 'package',
				sessionId: 's1',
			}),
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: pkgExt,
				extensionScope: 'user',
				extensionOrigin: 'package',
				sessionId: 's2',
			}),
		]);
		const cand = listDriftCandidates(tmpCwd)[0]!;
		expect(cand.disableEligible).toBe(false);
		expect(cand.disableScopes).toEqual([]);
		expect(cand.disabledReason).toContain('包提供');
		const plan = buildDisableExtensionPlan({
			cwd: tmpCwd,
			extensionPath: pkgExt,
			scope: 'project',
			sourceScope: 'user',
			sourceOrigin: 'package',
		});
		expect(plan.canApply).toBe(false);
		expect(plan.reason).toContain('不受所选作用域');
		expect(existsSync(plan.targetPath)).toBe(false);
	});

	it('用户级目录加载的扩展只提供用户级停用（项目级配置控制不了它）', () => {
		const userExt = resolve(tmpHome, '.pi/agent/extensions/add-edit.ts');
		appendDriftEvents(tmpCwd, [
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: userExt,
				extensionScope: 'user',
				extensionOrigin: 'top-level',
				sessionId: 's1',
			}),
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: userExt,
				extensionScope: 'user',
				extensionOrigin: 'top-level',
				sessionId: 's2',
			}),
		]);
		const cand = listDriftCandidates(tmpCwd)[0]!;
		expect(cand.disableScopes).toEqual(['user']);
		expect(
			buildDisableExtensionPlan({ cwd: tmpCwd, extensionPath: userExt, scope: 'project' })
				.canApply,
		).toBe(false);
		expect(
			buildDisableExtensionPlan({
				cwd: tmpCwd,
				extensionPath: userExt,
				scope: 'user',
				sourceScope: 'user',
				sourceOrigin: 'top-level',
			}).canApply,
		).toBe(true);
	});

	it('漂移候选按项目隔离，别的项目的事件不出现在本项目的候选里', () => {
		const otherProject = resolve(tmpHome, 'other-project');
		mkdirSync(otherProject, { recursive: true });
		appendDriftEvents(tmpCwd, [
			event({ project: otherProject, sessionId: 's1' }),
			event({ project: otherProject, sessionId: 's2' }),
		]);
		expect(listDriftCandidates(tmpCwd)).toHaveLength(0);
		expect(listDriftCandidates(otherProject)).toHaveLength(1);
	});

	it('同一项目的不同路径写法归入同一漂移候选（分组键按 resolve 归一）', () => {
		appendDriftEvents(tmpCwd, [
			event({ project: tmpCwd, sessionId: 's1' }),
			event({ project: `${tmpCwd}/`, sessionId: 's2' }),
		]);
		const cands = listDriftCandidates(tmpCwd);
		expect(cands).toHaveLength(1);
		expect(cands[0]!.sessions).toBe(2);
	});

	it('停用扩展落盘后该漂移候选消失，撤销后重新出现', () => {
		const ext = resolve(tmpCwd, '.pi/extensions/add-edit.ts');
		appendDriftEvents(tmpCwd, [
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: ext,
				extensionScope: 'project',
				extensionOrigin: 'top-level',
				sessionId: 's1',
			}),
			event({
				writerCategory: 'extension-tool-provider',
				extensionId: ext,
				extensionScope: 'project',
				extensionOrigin: 'top-level',
				sessionId: 's2',
			}),
		]);
		const cand = listDriftCandidates(tmpCwd)[0]!;
		const plan = buildDisableExtensionPlan({
			cwd: tmpCwd,
			extensionPath: ext,
			extensionName: 'add-edit',
			scope: 'project',
			observedCount: cand.count,
			affectedItems: [cand.item],
			sourceScope: cand.extensionScope,
			sourceOrigin: cand.extensionOrigin,
			candidateKey: cand.key,
		});
		expect(plan.canApply).toBe(true);
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(true);
		expect(listDriftCandidates(tmpCwd)).toHaveLength(0);
		expect(applyUndoRecord(tmpCwd, res.undo!.id).ok).toBe(true);
		expect(listDriftCandidates(tmpCwd)).toHaveLength(1);
	});
});

describe('证据库按项目隔离与快速失败', () => {
	function seedProjectConfig(): string {
		const projectConfig = resolve(tmpCwd, '.pi/extensions-data/preset/config.json');
		mkdirSync(resolve(projectConfig, '..'), { recursive: true });
		writeFileSync(projectConfig, JSON.stringify({ plan: { tools: ['read', 'edit'] } }));
		return projectConfig;
	}

	it('撤销记录按项目隔离：别的项目看不到、也无法执行', () => {
		seedProjectConfig();
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'edit' }),
			scope: 'project',
		});
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(true);
		const otherProject = resolve(tmpHome, 'other-project-undo');
		mkdirSync(otherProject, { recursive: true });
		expect(listUndoRecords(tmpCwd)).toHaveLength(1);
		expect(listUndoRecords(otherProject)).toHaveLength(0);
		expect(applyUndoRecord(otherProject, res.undo!.id).ok).toBe(false);
		expect(applyUndoRecord(tmpCwd, res.undo!.id).ok).toBe(true);
		expect(listUndoRecords(tmpCwd)).toHaveLength(0);
	});

	it('证据库损坏时快速失败，不静默降级为空库后覆写', () => {
		const projectConfig = seedProjectConfig();
		const before = readFileSync(projectConfig, 'utf8');
		const storePath = evidenceFilePath(tmpCwd);
		mkdirSync(resolve(storePath, '..'), { recursive: true });
		writeFileSync(storePath, '{ 损坏的 JSON');
		expect(() => listUndoRecords(tmpCwd)).toThrow();
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'edit' }),
			scope: 'project',
		});
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(false);
		expect(res.reason).toContain('偏好证据库读取失败');
		// 配置文件与损坏的证据库都保持原样（没有被半途写入或被空库覆盖）
		expect(readFileSync(projectConfig, 'utf8')).toBe(before);
		expect(readFileSync(storePath, 'utf8')).toBe('{ 损坏的 JSON');
	});

	it('证据库结构畸形（字段类型不符）同样快速失败，不静默降级为空库', () => {
		const projectConfig = seedProjectConfig();
		const before = readFileSync(projectConfig, 'utf8');
		const storePath = evidenceFilePath(tmpCwd);
		mkdirSync(resolve(storePath, '..'), { recursive: true });
		const broken = JSON.stringify({
			version: 1,
			records: { 不是: '数组' },
			ignored: [],
			undos: [],
		});
		writeFileSync(storePath, broken);
		expect(() => listUndoRecords(tmpCwd)).toThrow();
		const plan = buildPreferencePromotionPlan({
			cwd: tmpCwd,
			candidate: makeCandidate({ direction: 'disable', item: 'edit' }),
			scope: 'project',
		});
		const res = commitConfigPlan(tmpCwd, plan);
		expect(res.ok).toBe(false);
		expect(res.reason).toContain('偏好证据库读取失败');
		expect(readFileSync(projectConfig, 'utf8')).toBe(before);
		expect(readFileSync(storePath, 'utf8')).toBe(broken);

		// records 条目字段缺失同样拒绝，不静默丢弃后会下次覆写
		writeFileSync(
			storePath,
			JSON.stringify({ version: 1, records: [{ key: 'k' }], ignored: [], undos: [] }),
		);
		expect(() => listUndoRecords(tmpCwd)).toThrow();

		// ignored 元素非字符串同样拒绝（否则「忽略标记失效」会静默表现为候选反复出现）
		writeFileSync(
			storePath,
			JSON.stringify({ version: 1, records: [], ignored: [1, null], undos: [] }),
		);
		expect(() => listUndoRecords(tmpCwd)).toThrow(/ignored 必须是字符串数组/);
	});
});

describe('用户级根跟随 PI_CODING_AGENT_DIR（--agent-dir / 多 profile）', () => {
	it('设置时证据、漂移事件与用户级目标同落 agentDir；未设置时回落 HOME', () => {
		const prev = process.env.PI_CODING_AGENT_DIR;
		const agent = join(tmpHome, 'agent-dir');
		try {
			delete process.env.PI_CODING_AGENT_DIR;
			expect(evidenceFilePath(tmpCwd)).toBe(
				join(
					tmpHome,
					'.pi',
					'agent',
					'extensions-data',
					'preset',
					'preference-evidence.json',
				),
			);

			process.env.PI_CODING_AGENT_DIR = agent;
			expect(evidenceFilePath(tmpCwd)).toBe(
				join(agent, 'extensions-data', 'preset', 'preference-evidence.json'),
			);
			expect(driftEventsFilePath(tmpCwd)).toBe(
				join(agent, 'extensions-data', 'preset', 'drift-events.jsonl'),
			);
			const plan = buildPreferencePromotionPlan({
				cwd: tmpCwd,
				candidate: makeCandidate({ direction: 'disable', item: 'edit' }),
				scope: 'user',
				basePreset: { tools: ['read', 'edit'] },
			});
			expect(plan.targetPath).toBe(join(agent, 'extensions-data', 'preset', 'config.json'));

			// `~` 展开与 pi 的 getAgentDir() 同口径
			process.env.PI_CODING_AGENT_DIR = '~/custom-agent';
			expect(evidenceFilePath(tmpCwd)).toBe(
				join(
					tmpHome,
					'custom-agent',
					'extensions-data',
					'preset',
					'preference-evidence.json',
				),
			);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
		}
	});
});
