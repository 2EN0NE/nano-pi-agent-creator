/**
 * review — code-review 方案提示词的「按目标组装」回归测试
 *
 * ## 背景
 *
 * 本仓决定吸收 `code-review` 技能的检查项（需求符合性、坏味道基线、前置校验），
 * 但**拒绝**其双轴/并行子代理/词数预算架构 —— 后者是进程隔离手段，不是检查项，
 * prompt-only 的 review 插件无法复现。
 *
 * 准则是**两级**的：
 *   - 通用准则 → 写进 `rubric` 段，所有审查目标共享
 *   - 快照准则 → 写进 `folder` 段，只有审查文件夹/文件时才出现
 *
 * 这层的保护价值：任何一次提示词改动若把快照准则漏进 diff 目标（或反之），
 * 或删掉了分级约束（一律 P3、possible 措辞），都会在这里红。
 *
 * @see extensions/verification/review/profiles/code-review/prompt.md
 */

import { describe, it, expect } from 'vitest';
import { loadProfiles, ReviewProfile } from '../../../extensions/verification/review/profiles.js';
import {
	buildReviewPrompt,
	ReviewTarget,
} from '../../../extensions/verification/review/targets.js';

const codeReview: ReviewProfile = loadProfiles().find((p) => p.id === 'code-review')!;

/**
 * 空桩件：staged / uncommitted / commit / folder 均不触发 git 调用。
 * （baseBranch / pullRequest 必须用下面的 exec 桩件）
 */
const piWithoutExec = {} as never;

/** 桩件：merge-base 解析失败 → 目标走 `*Fallback` 段（模型需自行找 merge-base） */
const piMergeBaseFails = {
	exec: async () => ({ stdout: '', stderr: '', code: 1 }),
} as never;

/** 桩件：merge-base 解析成功 → 目标走带 `{mergeBaseSha}` 的主段 */
const piMergeBaseOk = {
	exec: async (_command: string, args: string[]) => ({
		// rev-parse 取 upstream 名，merge-base 取 sha；两者都返回非空即视为成功
		stdout: args[0] === 'rev-parse' ? 'origin/main' : 'abc123def456',
		stderr: '',
		code: 0,
	}),
} as never;

/** 通用坏味道基线（Fowler ch.3 中 diff 内可判定的 6 条） */
const GENERAL_SMELLS = [
	'Mysterious Name',
	'Duplicated Code',
	'Speculative Generality',
	'Data Clumps',
	'Primitive Obsession',
	'Shotgun Surgery',
];

/** 快照独有（依赖全量视图，diff 模式无法判定）的 6 条 */
const SNAPSHOT_SMELLS = [
	'Feature Envy',
	'Repeated Switches',
	'Divergent Change',
	'Message Chains',
	'Middle Man',
	'Refused Bequest',
];

/**
 * 复刻插件 handler 的组装方式（rubric + 目标段），
 * 断言的是**模型真正看到的**文本，而不是单独的段。
 */
async function composedPrompt(
	target: ReviewTarget,
	pi: unknown = piWithoutExec,
	options?: { includeLocalChanges?: boolean },
): Promise<string> {
	const targetSection = await buildReviewPrompt(pi as never, codeReview, target, options);
	return `${codeReview.prompts.get('rubric')}\n\n---\n\n${targetSection}`;
}

/** 每一个 diff 类目标，桩件与选项按取段路径区分 */
const DIFF_CASES: Array<{
	name: string;
	target: ReviewTarget;
	pi?: unknown;
	options?: { includeLocalChanges?: boolean };
}> = [
	{ name: 'staged', target: { type: 'staged' } },
	{ name: 'uncommitted', target: { type: 'uncommitted' } },
	{ name: 'commit', target: { type: 'commit', sha: 'deadbee' } },
	{ name: 'sinceCommit', target: { type: 'sinceCommit', sha: 'deadbee' } },
	{
		name: 'baseBranch（merge-base 解析失败→Fallback）',
		target: { type: 'baseBranch', branch: 'main' },
		pi: piMergeBaseFails,
	},
	{
		name: 'baseBranch（merge-base 已解析）',
		target: { type: 'baseBranch', branch: 'main' },
		pi: piMergeBaseOk,
	},
	{
		name: 'baseBranch（叠加本地工作区变更）',
		target: { type: 'baseBranch', branch: 'main' },
		pi: piMergeBaseOk,
		options: { includeLocalChanges: true },
	},
	{
		name: 'pullRequest（merge-base 解析失败→Fallback）',
		target: { type: 'pullRequest', prNumber: 1, baseBranch: 'main', title: 'demo' },
		pi: piMergeBaseFails,
	},
	{
		name: 'pullRequest（merge-base 已解析）',
		target: { type: 'pullRequest', prNumber: 1, baseBranch: 'main', title: 'demo' },
		pi: piMergeBaseOk,
	},
	{
		name: 'pullRequest（叠加本地工作区变更）',
		target: { type: 'pullRequest', prNumber: 1, baseBranch: 'main', title: 'demo' },
		pi: piMergeBaseOk,
		options: { includeLocalChanges: true },
	},
];

describe('review 提示词组装：通用准则（所有目标）', () => {
	it('rubric 含 6 条通用坏味道', () => {
		const rubric = codeReview.prompts.get('rubric')!;
		for (const smell of GENERAL_SMELLS) {
			expect(rubric, `rubric 缺少坏味道: ${smell}`).toContain(smell);
		}
	});

	it('rubric 含坏味道的三条约束：项目文档优先 / 一律判断题 / 工具已强制的跳过', () => {
		const rubric = codeReview.prompts.get('rubric')!;
		expect(rubric).toMatch(/项目文档优先|以文档为准/);
		expect(rubric).toMatch(/possible/i);
		expect(rubric).toMatch(/工具已强制的跳过|工具已能拦下/);
	});

	it('坏味道一律封顶 P3（不阻塞、不驱动循环修复）', () => {
		const rubric = codeReview.prompts.get('rubric')!;
		expect(rubric).toMatch(/封顶\s*\*\*?P3|一律\s*P3|优先级封顶[^\n]*P3/);
		expect(rubric).toMatch(/不驱动循环修复|不阻塞/);
	});
});

describe('review 提示词组装：需求符合性检查', () => {
	it('含三个检查维度', async () => {
		const prompt = await composedPrompt({ type: 'staged' });
		expect(prompt).toMatch(/只做一半|未实现或只做一半/);
		expect(prompt).toMatch(/scope creep/);
		expect(prompt).toMatch(/实现了但实现错/);
	});

	it('含四档需求来源阶梯，且找不到时显式跳过而非反推', async () => {
		const prompt = await composedPrompt({ type: 'staged' });
		expect(prompt).toMatch(/提交信息|commit message/i);
		expect(prompt).toMatch(/用户[^\n]*给出的需求文档路径/);
		expect(prompt).toMatch(/docs\/|specs\//);
		expect(prompt).toMatch(/未找到需求文档[^\n]*跳过|跳过本检查/);
	});
});

describe('review 提示词组装：前置校验', () => {
	it('含空变更与 ref 解析失败的前置校验', async () => {
		const prompt = await composedPrompt({ type: 'staged' });
		expect(prompt).toMatch(/无变更可审/);
		expect(prompt).toMatch(/解析失败/);
	});

	it('空变更提前停止不得压过「同时纳入本地工作区变更」的明确要求', async () => {
		const rubric = codeReview.prompts.get('rubric')!;
		expect(rubric).toMatch(/例外[^\n]*本地工作区变更|本地工作区变更[^\n]*例外/);
	});

	it('声明前置校验在快照模式不适用', () => {
		expect(codeReview.prompts.get('rubric')!).toMatch(/快照[^\n]*不适用|不适用[^\n]*快照/);
	});

	it('文档规则扫描清单含 CODING_STANDARDS.md 与 CONTRIBUTING.md', () => {
		const rubric = codeReview.prompts.get('rubric')!;
		expect(rubric).toContain('CODING_STANDARDS.md');
		expect(rubric).toContain('CONTRIBUTING.md');
	});
});

describe('review 提示词组装：快照两级的边界', () => {
	it('folder 目标含 6 条快照独有坏味道', async () => {
		const prompt = await composedPrompt({ type: 'folder', paths: ['extensions/verification'] });
		for (const smell of SNAPSHOT_SMELLS) {
			expect(prompt, `folder 缺少快照坏味道: ${smell}`).toContain(smell);
		}
	});

	it('folder 含快照豁免：不要求「本次变更引入」、位置引用改「文件:行」', async () => {
		const prompt = await composedPrompt({ type: 'folder', paths: ['src'] });
		expect(prompt).toMatch(/快照模式下豁免|在快照模式下豁免/);
		expect(prompt).toMatch(/文件:行/);
	});

	it('folder 声明的快照坏味道同样受 P3 约束', () => {
		const folder = codeReview.prompts.get('folder')!;
		expect(folder).toMatch(/possible/i);
		expect(folder).toMatch(/P3/);
	});

	for (const c of DIFF_CASES) {
		it(`${c.name} 目标不含快照独有坏味道`, async () => {
			const prompt = await composedPrompt(c.target, c.pi, c.options);
			for (const smell of SNAPSHOT_SMELLS) {
				expect(prompt, `${c.name} 不应出现快照坏味道: ${smell}`).not.toContain(smell);
			}
		});
	}

	for (const c of DIFF_CASES) {
		it(`${c.name} 目标仍含通用坏味道`, async () => {
			const prompt = await composedPrompt(c.target, c.pi, c.options);
			for (const smell of GENERAL_SMELLS) {
				expect(prompt, `${c.name} 缺少通用坏味道: ${smell}`).toContain(smell);
			}
		});
	}

	// 防假绿：上面两个桩件必须真的走到不同的段，否则那批「不含快照坏味道」的断言只是重复测同一条路径
	it('baseBranch / pullRequest 的 Fallback 与已解析两条取段路径都被真正走到', async () => {
		const fallback = await composedPrompt(
			{ type: 'baseBranch', branch: 'main' },
			piMergeBaseFails,
		);
		expect(fallback).toContain('merge-base HEAD');
		expect(fallback).not.toContain('abc123def456');

		const resolved = await composedPrompt(
			{ type: 'baseBranch', branch: 'main' },
			piMergeBaseOk,
		);
		expect(resolved).toContain('abc123def456');

		const prResolved = await composedPrompt(
			{ type: 'pullRequest', prNumber: 1, baseBranch: 'main', title: 'demo' },
			piMergeBaseOk,
		);
		expect(prResolved).toContain('abc123def456');
	});

	// 正向标记必须选 rubric 里不存在的串：`git status --porcelain` 现在也出现在前置校验的例外条款里，
	// 用它（或「本地工作区变更」）断言会变成恒真——删掉 buildReviewPrompt 里追加 localChanges 段那两行也照样绿。
	it('叠加本地工作区变更时确实带上了 localChanges 段（正向用唯一标记串）', async () => {
		const branchWithIt = await composedPrompt(
			{ type: 'baseBranch', branch: 'main' },
			piMergeBaseOk,
			{ includeLocalChanges: true },
		);
		expect(branchWithIt).toContain('git ls-files --others --exclude-standard');

		const prWithIt = await composedPrompt(
			{ type: 'pullRequest', prNumber: 1, baseBranch: 'main', title: 'demo' },
			piMergeBaseOk,
			{ includeLocalChanges: true },
		);
		expect(prWithIt).toContain('git ls-files --others --exclude-standard');
	});

	it('未请求时不得追加 localChanges 段', async () => {
		const withoutIt = await composedPrompt(
			{ type: 'baseBranch', branch: 'main' },
			piMergeBaseOk,
		);
		expect(withoutIt).not.toContain('git ls-files --others --exclude-standard');
	});

	// 刻意的不对称：只有 baseBranch / pullRequest 拼接该段。循环修复对所有非 commit 目标都传
	// includeLocalChanges: true（isLoopCompatibleTarget），所以 staged / uncommitted / commit / folder
	// 收到的是 no-op。这里钉住现状：staged 段本身要求「不得包含未暂存或未跟踪的文件」，
	// 不得因为循环修复传了 true 就给 staged 接上该段。
	it('staged / uncommitted / commit / folder 传 includeLocalChanges 是 no-op', async () => {
		const noOpTargets: ReviewTarget[] = [
			{ type: 'staged' },
			{ type: 'uncommitted' },
			{ type: 'commit', sha: 'deadbee' },
			{ type: 'folder', paths: ['src'] },
		];
		for (const target of noOpTargets) {
			const prompt = await composedPrompt(target, piWithoutExec, {
				includeLocalChanges: true,
			});
			expect(prompt, `${target.type} 不应收到 localChanges 段`).not.toContain(
				'git ls-files --others --exclude-standard',
			);
		}
	});
});
