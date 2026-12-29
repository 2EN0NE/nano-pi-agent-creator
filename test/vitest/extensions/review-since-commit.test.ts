/**
 * review — `sinceCommit` 审查目标（锚点提交之后的一切）的契约
 *
 * 保护价值：这一档的语义边界最容易写歪，而写歪了不报错、只是悄悄少审东西：
 *   - 锚点提交**自身**不该进范围（它是地基）；
 *   - 未跟踪文件必须显式覆盖（`git diff <sha>` 看不见它们，而修复产物恰恰常是 untracked）；
 *   - 该段**自包含**，不能再叠 `localChanges`，否则模型收到两组措辞冲突的指令；
 *   - 它必须可循环、且第二轮不降级（与单条提交档正好相反）。
 *
 * @see docs/adr/0121-review-since-commit-target.md
 */

import { describe, it, expect } from 'vitest';
import {
	buildReviewPrompt,
	degradeLoopTarget,
	isLoopCompatibleTarget,
	isTargetSupportedByProfile,
	ReviewTarget,
} from '../../../extensions/verification/review/targets.js';
import { buildSelectorItems } from '../../../extensions/verification/review/selectors.js';
import { loadProfiles, ReviewProfile } from '../../../extensions/verification/review/profiles.js';

const profiles = loadProfiles();
const codeReview = profiles.find((p) => p.id === 'code-review')!;
const testAnalysis = profiles.find((p) => p.id === 'test-analysis')!;
const adrReview = profiles.find((p) => p.id === 'adr-review')!;

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function sinceTarget(overrides: Partial<{ sha: string; title: string }> = {}): ReviewTarget {
	return {
		type: 'sinceCommit',
		sha: overrides.sha ?? SHA,
		title: overrides.title ?? 'feat: 某个改动',
	};
}

/** 造一个不依赖 shell 的假 pi：`sinceCommit` 分支不调用 git。 */
const fakePi = {} as Parameters<typeof buildReviewPrompt>[0];

describe('buildReviewPrompt — sinceCommit', () => {
	it('含锚点 sha 与标题，并明确锚点自身不在范围内', async () => {
		const prompt = await buildReviewPrompt(fakePi, codeReview, sinceTarget());
		expect(prompt).toContain(SHA);
		expect(prompt).toContain('feat: 某个改动');
		expect(prompt).toContain('该提交自身不在审查范围内');
	});

	it('要求覆盖未跟踪文件（git diff 看不见的那一类）', async () => {
		const prompt = await buildReviewPrompt(fakePi, codeReview, sinceTarget());
		// ADR-0121 D1 的判据是「以该 sha 为 diff 基准」，不是「提到了 git diff」——
		// 写成 `git diff HEAD` 也能满足弱断言，那就不再是错点了。
		expect(prompt).toContain(`git diff ${SHA}`);
		expect(prompt).not.toContain('..HEAD');
		expect(prompt).toContain('git status --porcelain');
		expect(prompt).toContain('git ls-files --others --exclude-standard');
	});

	it('传入 includeLocalChanges 也不追加 localChanges 段（段自包含）', async () => {
		const withFlag = await buildReviewPrompt(fakePi, codeReview, sinceTarget(), {
			includeLocalChanges: true,
		});
		const withoutFlag = await buildReviewPrompt(fakePi, codeReview, sinceTarget());
		expect(withFlag).toBe(withoutFlag);
		// 用 localChanges 段独有的措辞断言，而不是那一句话里的触发短语：
		// sinceCommit 段本身现在也含「同时包括本分支中的本地工作区变更」（否则 rubric 的空 diff
		// 例外不会生效），拿它当「没有拼接」的判据会变成恒假断言。
		expect(withFlag).not.toContain('以便本地修复也纳入本次审查循环');
	});

	it('带触发短语：锚点为 HEAD / diff 为空时 rubric 不得早退（ADR-0121 D2）', async () => {
		for (const target of [
			sinceTarget(),
			{ type: 'sinceCommit', sha: SHA } as const satisfies ReviewTarget,
		]) {
			const prompt = await buildReviewPrompt(fakePi, codeReview, target);
			// rubric 的空 diff 例外只认这个字面量短语；缺它 → 只有未跟踪文件时会判「无变更可审」
			expect(prompt).toContain('同时包括本分支中的本地工作区变更');
			expect(prompt).toContain('空 diff 不等于「无变更可审」');
		}
	});

	it('无标题时走 sinceCommit 段：不留下 {title} 模板，也不出现「无标题」字样', async () => {
		const prompt = await buildReviewPrompt(fakePi, codeReview, {
			type: 'sinceCommit',
			sha: SHA,
		});
		const withTitle = await buildReviewPrompt(fakePi, codeReview, sinceTarget());
		expect(prompt).not.toContain('{title}');
		expect(prompt).not.toContain('无标题');
		expect(prompt).not.toContain('feat: 某个改动');
		// 两段式的可检后果：有无标题必须是**不同的**段（ADR-0121 D2）
		expect(prompt).not.toBe(withTitle);
		expect(withTitle).toContain('feat: 某个改动');
		// 有标题的分支也必须真的替换掉占位符：`fillTemplate()` 只替换显式传入的变量，
		// 漏替换时字面量 `{title}` 会原样发给模型，这条断言是那条路径的唯一拦截。
		expect(withTitle).not.toContain('{title}');
	});

	it('测试分析方案也提供该段（分节白名单强制），且用它自己的动词', async () => {
		const prompt = await buildReviewPrompt(fakePi, testAnalysis, sinceTarget());
		expect(prompt).toContain(SHA);
		expect(prompt).toContain(testAnalysis.verb);
	});
});

describe('循环语义', () => {
	it('sinceCommit 可循环，单条提交档仍不可循环', () => {
		expect(isLoopCompatibleTarget({ type: 'sinceCommit', sha: SHA })).toBe(true);
		expect(isLoopCompatibleTarget({ type: 'commit', sha: SHA })).toBe(false);
		expect(isLoopCompatibleTarget({ type: 'staged' })).toBe(true);
	});

	it('from 第二轮起不降级（工件本身就是工作区）', () => {
		const target = sinceTarget();
		expect(degradeLoopTarget(target, 1)).toEqual(target);
		expect(degradeLoopTarget(target, 2)).toEqual(target);
	});
});

describe('目标列表的可见性', () => {
	function values(profile: ReviewProfile): string[] {
		return buildSelectorItems(profile).map((i) => i.value);
	}

	it('提供循环修复的方案有该档，且排在单条提交之后、PR 之前', () => {
		const list = values(codeReview);
		expect(list).toContain('sinceCommit');
		expect(list.indexOf('sinceCommit')).toBe(list.indexOf('commit') + 1);
		expect(list.indexOf('sinceCommit')).toBeLessThan(list.indexOf('pullRequest'));
	});

	it('ADR 评审方案也出现该档（三个方案都提供循环修复，ADR-0153 D1）', () => {
		expect(adrReview.supportsLoopFixing).toBe(true);
		expect(values(adrReview)).toContain('sinceCommit');
	});

	it('闸门与列表同源：命令入口绕开列表时也必须被同一条谓词拦住', () => {
		// 列表只是 UI 层；`/review since <sha>` 直接构造目标，靠这条谓词兜住（ADR-0121 D6）。
		// 三个现有方案都提供循环修复（ADR-0153 D1），所以当下没有方案被拦——闸门是给
		// 将来新增的不循环方案用的，谓词本身必须仍然生效。
		const noLoop: ReviewProfile = {
			...codeReview,
			id: 'future-no-loop',
			supportsLoopFixing: false,
		};
		expect(isTargetSupportedByProfile(noLoop, sinceTarget())).toBe(false);
		expect(isTargetSupportedByProfile(adrReview, sinceTarget())).toBe(true);
		expect(isTargetSupportedByProfile(codeReview, sinceTarget())).toBe(true);
		expect(isTargetSupportedByProfile(testAnalysis, sinceTarget())).toBe(true);
		// 其余档位不受该闸门影响（不循环方案仍可审单条提交）
		expect(isTargetSupportedByProfile(noLoop, { type: 'commit', sha: SHA })).toBe(true);
		expect(isTargetSupportedByProfile(noLoop, { type: 'staged' })).toBe(true);
	});

	it('其余既有档位一个不少', () => {
		const list = values(codeReview);
		for (const value of [
			'staged',
			'uncommitted',
			'baseBranch',
			'commit',
			'pullRequest',
			'folder',
		]) {
			expect(list).toContain(value);
		}
	});

	it('目标档位按审查范围递增分组：工作区 → 历史锚点 → 分支对比 → 快照', () => {
		// 分组而非按单个档位微调：同一 git 概念族的档位相邻，用户才能沿「越来越宽」扫下来。
		expect(values(codeReview).slice(0, 7)).toEqual([
			'staged',
			'uncommitted',
			'commit',
			'sinceCommit',
			'baseBranch',
			'pullRequest',
			'folder',
		]);
	});
});
