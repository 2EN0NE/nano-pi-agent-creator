import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	loadPolicy,
	normalizePolicy,
	policyPaths,
	reloadPolicy,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	buildRulePromotionPlan,
	buildRulePromotionPreview,
	commitRulePromotionPlan,
	listRuleCandidates,
	recordRuleFeedback,
} from '../../../extensions/context/custom-compaction/rule-promotion.js';

/**
 * ADR-0112 D7：策略层路径锚仓库根，不锚会话 cwd。
 * 提升预览/提交必须与读路径（`loadPolicy` → `policyPaths()`）同源——否则会话 cwd 是
 * 仓库子目录时会把仓库级项目策略整份抄进用户级配置（跨项目扩散）。
 */
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_CWD = process.cwd();
let tmpHome = '';
let tmpRepo = '';
let subCwd = '';
let projectFile = '';

beforeEach(() => {
	__setPolicyPathsForTest(null);
	reloadPolicy();
	tmpHome = mkdtempSync(join(tmpdir(), 'cc-rule-anchor-home-'));
	tmpRepo = mkdtempSync(join(tmpdir(), 'cc-rule-anchor-repo-'));
	execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
	subCwd = join(tmpRepo, 'pkg', 'sub');
	mkdirSync(subCwd, { recursive: true });
	process.env.HOME = tmpHome;
	process.chdir(subCwd);

	const dataDir = join(tmpRepo, '.pi', 'extensions-data', 'custom-compaction');
	mkdirSync(dataDir, { recursive: true });
	projectFile = join(dataDir, 'config.json');
	const base = createDefaultPolicyConfig();
	writeFileSync(
		projectFile,
		JSON.stringify(
			normalizePolicy({
				...base,
				policy: {
					...base.policy,
					rows: [
						{ when: { minPercent: 40 }, use: 'default' },
						{ when: { minPercent: 70 }, use: 'passthrough' },
					],
				},
			}),
			null,
			2,
		),
	);
});

afterEach(() => {
	process.chdir(ORIGINAL_CWD);
	process.env.HOME = ORIGINAL_HOME;
	__setPolicyPathsForTest(null);
	reloadPolicy();
	rmSync(tmpHome, { recursive: true, force: true });
	rmSync(tmpRepo, { recursive: true, force: true });
});

function feedbackSessions(policy: ReturnType<typeof loadPolicy>): void {
	const row = policy.policy.rows[0];
	if (row === undefined) throw new Error('缺少默认规则行');
	for (let i = 1; i <= 3; i++) {
		recordRuleFeedback(subCwd, { row, toMethod: 'passthrough', sessionId: `s${i}` });
	}
}

describe('规则提升的策略层锚点（ADR-0112 D7）', () => {
	it('会话 cwd 是仓库子目录时仍锚仓库根：预览 scope/target 与读路径一致', () => {
		const policy = loadPolicy(() => {
			throw new Error('不应走 legacy 迁移分支');
		});
		feedbackSessions(policy);
		const cands = listRuleCandidates(subCwd, policy);
		expect(cands).toHaveLength(1);
		const candidate = cands[0];
		if (candidate === undefined) throw new Error('缺少候选');

		const preview = buildRulePromotionPreview(subCwd, policy, candidate);
		expect(preview.canApply).toBe(true);
		// 读到的层是仓库级项目策略 → 预览也必须指向它，而不是 cwd 下的（不存在的）项目层
		expect(preview.scope).toBe('project');
		expect(preview.targetPath).toBe(policyPaths().projectFile);
		expect(preview.targetPath).not.toBe(policyPaths({ cwd: subCwd }).projectFile);

		const plan = buildRulePromotionPlan(subCwd, policy, candidate);
		const committed = commitRulePromotionPlan(subCwd, plan);
		expect(committed.ok).toBe(true);
		const written = JSON.parse(readFileSync(projectFile, 'utf8')) as {
			policy: { rows: Array<{ use: string }> };
		};
		expect(written.policy.rows[0]?.use).toBe('passthrough');
		// 用户级配置不得被这次项目内提升创建/覆盖（跨项目污染）
		expect(
			existsSync(resolve(tmpHome, '.pi/agent/extensions-data/custom-compaction/config.json')),
		).toBe(false);
	});
});
