/**
 * review — `adr-review` 方案的加载契约与提示词结构回归
 *
 * 这层的保护价值：ADR 评审方案**参与循环修复**（ADR-0153 D1），因此它必须有判定结束条件
 * （`verdict.json`）——两侧任一处漂移都会静默坏掉：
 *   - 有 `verdict.json` 却没循环 → 一个内容永不生效、却长得像判据的文件
 *   - 没 `verdict.json` 却声明支持循环 → 加载期抛错，**整个 review 插件起不来**
 *
 * 提示词侧的坑来自实现事实：`parsePromptSections` 只认 13 个白名单分节名，
 * 且**第一个白名单分节之前的行整段丢弃**。直接拷一份中文小节结构的提示词会得到空 rubric。
 *
 * @see extensions/verification/review/profiles/adr-review/prompt.md
 * @see .scratch/adr-review-profile/spec.md
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeBlocking } from '../../../extensions/verification/review/blocking.js';
import {
	assertLoopRules,
	loadProfiles,
	resolveInitialProfileIndex,
	ReviewProfile,
} from '../../../extensions/verification/review/profiles.js';
import { buildSelectorItems } from '../../../extensions/verification/review/selectors.js';
import {
	composeFullPrompt,
	buildReviewPrompt,
	ReviewTarget,
} from '../../../extensions/verification/review/targets.js';

const REVIEW_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	'../../../extensions/verification/review',
);

/** 与 index.ts 的 PROMPT_SECTIONS 同源（这里是**外部**断言，故意不复用内部常量） */
const PROMPT_SECTIONS = [
	'rubric',
	'staged',
	'uncommitted',
	'localChanges',
	'baseBranch',
	'baseBranchFallback',
	'commit',
	'commitWithTitle',
	'sinceCommit',
	'sinceCommitWithTitle',
	'pullRequest',
	'pullRequestFallback',
	'folder',
	'summary',
	'fix',
];

const profiles = loadProfiles();
const adrReview = profiles.find((p) => p.id === 'adr-review');
const codeReview = profiles.find((p) => p.id === 'code-review')!;
const testAnalysis = profiles.find((p) => p.id === 'test-analysis')!;

function promptMdPath(id: string): string {
	return join(REVIEW_DIR, 'profiles', id, 'prompt.md');
}

/** 去掉围栏代码块后逐行扫描（模板示例里的 `## 覆盖声明` 是合法内容，不是分节符） */
function headingsOutsideFence(md: string): string[] {
	const out: string[] = [];
	let inFence = false;
	for (const line of md.split('\n')) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		if (/^##\s+/.test(line)) out.push(line.replace(/^##\s+/, '').trim());
	}
	return out;
}

describe('adr-review 方案加载契约', () => {
	it('注册在 config.json 且身份字段正确', () => {
		expect(adrReview, '缺失 adr-review 方案').toBeDefined();
		expect(adrReview!.label).toBe('ADR 评审');
		expect(adrReview!.verb).toBe('评审');
		expect(adrReview!.object).toBe('架构决策记录');
	});

	describe('注册表顺序与默认方案', () => {
		it('列表顺序 = 推荐顺序：先评审设计', () => {
			expect(profiles.map((p) => p.id)).toEqual([
				'adr-review',
				'code-review',
				'test-analysis',
			]);
		});

		it('默认方案与显示顺序解耦：显式声明的是 code-review', () => {
			// 否则把 ADR 评审排到第一行，会连带把 `/review staged` 这类无 UI 入口的默认方案
			// 静默变成 ADR 评审——菜单排序不该改变脚本化入口的语义。
			expect(profiles.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['code-review']);
		});

		it('每个方案都有选择器说明（空白说明行等于白占一列）', () => {
			for (const p of profiles) expect(p.description.trim()).not.toBe('');
		});

		it('选择器光标：命中上次使用的方案，未知 / 未记录回落默认方案', () => {
			// 兜底口径必须与 `getProfile()` 一致：过期的 profile id 不能落到第 0 项（ADR 评审），
			// 否则 `/review` 回车与 `/review staged` 会对同一份过期状态给出两个不同方案。
			expect(resolveInitialProfileIndex('adr-review')).toBe(0);
			expect(resolveInitialProfileIndex('test-analysis')).toBe(2);
			expect(profiles[resolveInitialProfileIndex(undefined)]!.id).toBe('code-review');
			expect(profiles[resolveInitialProfileIndex('renamed-or-removed')]!.id).toBe(
				'code-review',
			);
		});
	});

	it('声明参与循环修复，且带完整判定结束条件（ADR-0153 D1）', () => {
		expect(adrReview!.supportsLoopFixing).toBe(true);
		expect(adrReview!.verdict).toBeDefined();
		expect(adrReview!.findings).toBeDefined();
		expect(adrReview!.findingLine).toBeDefined();
		// 结论词取自 ADR 报告的「整批结论」评级，与代码审查的 correct / needs attention 不同
		expect(adrReview!.verdict!.safeValues).toContain('可收工');
		expect(adrReview!.verdict!.blockingValues).toEqual(
			expect.arrayContaining(['需返工', '阻塞']),
		);
	});

	it('不使用 guidelinesFile（约定来源由提示词内的分层承担）', () => {
		expect(adrReview!.guidelinesFile).toBeUndefined();
	});

	it('目录契约双向一致：循环 ⇔ 带 verdict.json', () => {
		for (const p of profiles) {
			expect(
				existsSync(join(REVIEW_DIR, 'profiles', p.id, 'verdict.json')),
				`${p.id} ${p.supportsLoopFixing ? '提供循环修复，必须有' : '不循环，不得带'} verdict.json`,
			).toBe(p.supportsLoopFixing);
		}
	});

	// 循环方案的 verdict.json 缺键时 `JSON.parse(...) as T` 不会报错，后果是 hasBlockingFindings
	// 静默返回 false（循环第一轮就报「无阻塞问题」）。故加载期必须 fail-fast。
	it('verdict.json 缺规则时加载期抛错（不静默降级）', () => {
		expect(() => assertLoopRules('fixture', {})).toThrow(
			/缺少规则: verdict, findings, findingLine/,
		);
		expect(() =>
			assertLoopRules('fixture', {
				verdict: { safeValues: [], blockingValues: [], headings: [], stopHeadings: [] },
				findings: { headings: [], boundaryHeadings: [] },
			}),
		).toThrow(/缺少规则: findingLine/);
	});

	it('两个循环方案的 verdict.json 三块规则齐全', () => {
		for (const p of [codeReview, testAnalysis]) {
			const raw = readFileSync(join(REVIEW_DIR, 'profiles', p.id, 'verdict.json'), 'utf-8');
			expect(() => assertLoopRules(p.id, JSON.parse(raw))).not.toThrow();
		}
	});
});

describe('ADR 方案的循环判定（ADR-0153 D1）', () => {
	/** 组装一份结构真实的 ADR 报告：覆盖声明 / 逐条 / 集合发现 / 整批结论 / 事实区 */
	function report(opts: {
		coverage?: string[];
		perAdr?: string[];
		corpus?: string[];
		verdict: string;
	}): string {
		return [
			'## 覆盖声明',
			...(opts.coverage ?? ['- 审查范围：docs/adr/0150-x.md']),
			'',
			'## 逐条',
			'### 0150-x.md',
			'档位：违规',
			...(opts.perAdr ?? []),
			'',
			'## 集合发现',
			...(opts.corpus ?? ['- 未命中']),
			'',
			'## 整批结论',
			`评级：**${opts.verdict}**`,
			'一句话理由：S1 未裁决矛盾',
			'',
			'## 事实区',
			'- 作者 e2e（2026-12-11）',
		].join('\n');
	}

	it('「集合发现」里的 P0 也算阻塞（两个并列发现章节都要数）', () => {
		const result = analyzeBlocking(
			report({
				perAdr: ['- [P3] 措辞不统一'],
				corpus: ['- [P0] 0150 与 0136 对同一件事给出互斥做法'],
				verdict: '阻塞',
			}),
			adrReview!,
		);
		expect(result.basis).toBe('tag');
		expect(result.counts.P0).toBe(1);
		expect(result.counts.P3).toBe(1);
	});

	it('评级「可收工」→ 不阻塞', () => {
		const result = analyzeBlocking(report({ verdict: '可收工' }), adrReview!);
		expect(result.blocking).toBe(false);
	});

	it('评级「需返工」→ 阻塞（无生效等级标签行时回落结论词）', () => {
		const result = analyzeBlocking(
			report({ perAdr: ['- [P2] 影响区缺具名代价'], verdict: '需返工' }),
			adrReview!,
		);
		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('verdict');
	});

	it('边界之外的行不计数（覆盖声明 / 事实区）', () => {
		const result = analyzeBlocking(
			report({
				coverage: ['- [P0] 这行在边界之外', '- 审查范围：x'],
				verdict: '可收工',
			}),
			adrReview!,
		);
		expect(result.counts.P0).toBe(0);
		expect(result.blocking).toBe(false);
	});
});

describe('adr-review 的「某提交之后」是真实指令（ADR-0153 D1）', () => {
	/** `sinceCommit` 段不调用 git，空对象足够 */
	const fakePi = {} as Parameters<typeof buildReviewPrompt>[0];

	it('不再是不提供该档的占位文案，而是带锚点与未跟踪文件的取数指令', async () => {
		const prompt = await buildReviewPrompt(fakePi, adrReview!, {
			type: 'sinceCommit',
			sha: 'abc1234',
		});
		expect(prompt).toContain('git diff abc1234');
		expect(prompt).toContain('git ls-files --others --exclude-standard');
		expect(prompt).not.toContain('本方案不提供');
	});
});

describe('adr-review 提示词结构', () => {
	const md = adrReview ? adrReview.prompts : undefined;

	it('13 个白名单分节全部存在且非空', () => {
		for (const sec of PROMPT_SECTIONS) {
			expect(md!.has(sec), `缺少分节: ${sec}`).toBe(true);
			expect(md!.get(sec)!.trim().length, `分节为空: ${sec}`).toBeGreaterThan(0);
		}
	});

	it('`## ` 标题全部命中白名单（非白名单会被当作正文）', () => {
		const raw = readFileSync(promptMdPath('adr-review'), 'utf-8');
		const headings = headingsOutsideFence(raw);
		expect(headings.length).toBeGreaterThanOrEqual(PROMPT_SECTIONS.length);
		for (const h of headings) {
			expect(PROMPT_SECTIONS, `非白名单二级标题会被当成正文: ${h}`).toContain(h);
		}
	});

	it('第一个白名单分节之前只有标题行（否则整段被丢弃）', () => {
		const lines = readFileSync(promptMdPath('adr-review'), 'utf-8').split('\n');
		const firstIdx = lines.findIndex((l) => {
			const m = l.match(/^##\s+(.+?)\s*$/);
			return Boolean(m && PROMPT_SECTIONS.includes(m[1].trim()));
		});
		expect(firstIdx).toBeGreaterThanOrEqual(0);
		const before = lines.slice(0, firstIdx).filter((l) => l.trim().length > 0);
		for (const line of before) {
			expect(line, `分节前的内容会被丢弃: ${line}`).toMatch(/^#{1,2}\s+/);
		}
	});

	it('输出契约的章节名不带编号（解析器用 ^ 锚定）', () => {
		const all = [...md!.values()].join('\n');
		expect(all).not.toMatch(/^#{2,4}\s*\d+[.、]/m);
		expect(all).not.toMatch(/^#{2,4}\s*[一二三四五六七八九十]+、/m);
	});
});

describe('adr-review 判据不可被静默删除', () => {
	const rubric = () => adrReview!.prompts.get('rubric')!;

	it('硬线四条齐全', () => {
		for (const item of ['A 决定明确', 'B 理由真实', 'E 影响含具名代价', 'F 状态可见']) {
			expect(rubric(), `rubric 缺少硬线: ${item}`).toContain(item);
		}
	});

	it('两条「不做检查」与默认约定兜底齐全', () => {
		expect(rubric()).toContain('漏记');
		expect(rubric()).toContain('ADR 与代码实现的一致性');
		expect(rubric()).toContain('本次使用默认约定');
		expect(rubric()).toContain('具名约束');
		expect(rubric()).toContain('伪理由');
	});

	it('集合检查的 S1 三条件与 S6 删除行判位置在列', () => {
		for (const item of [
			'S1 未裁决矛盾',
			'S2 重复记录',
			'S3 链路断裂',
			'S6 静默改写',
			'S4 术语漂移',
			'S5 记录通胀',
			'S7 依赖顺序没交代',
		]) {
			expect(rubric(), `rubric 缺少集合检查项: ${item}`).toContain(item);
		}
		expect(rubric()).toMatch(/同主题但不互斥[^\n]*不报\s*P0/);
	});

	it('集合发现的每条也必须带 `[Pn]` 标签（否则计数漏掉 S1 的 P0）', () => {
		// 引擎侧只认方括号标签（`isLikelyFindingLine`），ADR-0153 D2 的「集合发现也计数」
		// 依赖提示词把这条格式要求写出来；删掉它会让摘要说「阻塞 0」而结论说「阻塞」。
		expect(rubric()).toContain('每条也以 `- [Pn]` 起头');
	});

	it('整批结论的模板行要求「只写命中的那一个」（照抄枚举会被读成阻塞）', () => {
		// 引擎不把 `|` 当作枚举回显标记（会误伤中文报告里的表格行 → fail-open），
		// 所以「别照抄 `可收工 | 需返工 | 阻塞`」只能靠模板行自己讲；删掉这句会让
		// 一次枚举回显跑满 maxPasses 轮的审查 + 修复（ADR-0153「后果」）。
		expect(rubric()).toContain('只写实际命中的那一个');
	});

	it('fixture: 讨论中档只审 A、F，降级判「待补」而不是「违规」', () => {
		expect(rubric()).toMatch(/讨论中档\*\*只审 A（决定明确）和 F（状态可见）\*\*/);
		expect(rubric()).toMatch(/最高只判[\s\S]{0,10}待补/);
	});

	it('档位只看硬线：软线发现只列出、不改变档位', () => {
		expect(rubric()).toMatch(/软线四条\*\*（只报不计档[^\n]*不改变该条 ADR 的档位/);
		expect(rubric()).toMatch(/命中硬线 P0\/P1 → 违规/);
		expect(rubric()).toMatch(/软线发现[^\n]*只列出、不改变档位/);
	});

	it('S6 取证命令跟随目标，快照模式声明不判', () => {
		expect(rubric()).toContain('git diff --staged -- <ADR 目录>');
		expect(rubric()).toMatch(/`folder` 快照没有 diff，\*\*S6 不判\*\*/);
		expect(rubric()).not.toContain('<合并基>...HEAD');
	});

	it('覆盖声明必须写明两项未覆盖', () => {
		const summary = adrReview!.prompts.get('summary')!;
		expect(summary).toContain('未覆盖');
		expect(summary).toContain('漏记');
		expect(summary).toContain('ADR 与代码实现的一致性');
	});

	it('fix 段四块结构齐全（白名单 / 窄例外 / 黑名单 / 收尾自检）', () => {
		const fix = adrReview!.prompts.get('fix')!;
		for (const part of ['允许的动作', '窄例外', '禁止的动作', '收尾必须报告']) {
			expect(fix, `fix 段缺少: ${part}`).toContain(part);
		}
		expect(fix).toContain('superseded by ADR-00XX');
		expect(fix).toMatch(/不得出现本次未变更的 ADR 文件/);
	});
});

describe('adr-review 目标段组装', () => {
	/** merge-base 解析失败的桩件 → 目标走 `*Fallback` 段 */
	const piMergeBaseFails = {
		exec: async () => ({ stdout: '', stderr: '', code: 1 }),
	} as never;

	/** merge-base 解析成功的桩件 */
	const piMergeBaseOk = {
		exec: async (_command: string, args: string[]) => ({
			stdout: args[0] === 'rev-parse' ? 'origin/main' : 'abc123def456',
			stderr: '',
			code: 0,
		}),
	} as never;

	const cases: Array<{ name: string; target: ReviewTarget; pi?: unknown }> = [
		{ name: 'staged', target: { type: 'staged' } },
		{ name: 'uncommitted', target: { type: 'uncommitted' } },
		{ name: 'commit', target: { type: 'commit', sha: 'deadbee' } },
		{ name: 'commitWithTitle', target: { type: 'commit', sha: 'deadbee', title: 'demo' } },
		{
			name: 'baseBranch',
			target: { type: 'baseBranch', branch: 'main' },
			pi: piMergeBaseOk,
		},
		{
			name: 'baseBranchFallback',
			target: { type: 'baseBranch', branch: 'main' },
			pi: piMergeBaseFails,
		},
		{
			name: 'pullRequest',
			target: { type: 'pullRequest', prNumber: 7, baseBranch: 'main', title: 'demo' },
			pi: piMergeBaseOk,
		},
		{
			name: 'pullRequestFallback',
			target: { type: 'pullRequest', prNumber: 7, baseBranch: 'main', title: 'demo' },
			pi: piMergeBaseFails,
		},
		{ name: 'folder', target: { type: 'folder', paths: ['docs/adr'] } },
	];

	for (const { name, target, pi } of cases) {
		it(`${name} 段可组装且已替换模板变量`, async () => {
			const section = await buildReviewPrompt((pi ?? {}) as never, adrReview!, target);
			expect(section.trim().length).toBeGreaterThan(0);
			expect(section).not.toMatch(
				/\{(?:sha|title|branch|baseBranch|mergeBaseSha|paths|prNumber)\}/,
			);
		});
	}

	it('folder 段说明快照语义（全部 NNNN-*.md 都是这一波）', async () => {
		const section = await buildReviewPrompt({} as never, adrReview!, {
			type: 'folder',
			paths: ['docs/adr'],
		});
		expect(section).toContain('docs/adr');
		expect(section).toContain('NNNN-*.md');
		expect(section).toMatch(/历史条数记\s*0/);
	});
});

describe('review 通用化：连接语与选择器按方案生成', () => {
	it('连接语使用 verb/object，不再写死 code review', () => {
		const adr = composeFullPrompt(adrReview!, 'TARGET');
		expect(adr).toContain('请评审以下范围内的架构决策记录：');
		expect(adr).not.toContain('Please perform a code review');

		const code = composeFullPrompt(codeReview, 'TARGET');
		expect(code).toContain('请审查以下范围内的代码变更：');
	});

	it('选择器：所有方案都有唯一「设置」入口（循环项按方案能力决定是否可改）', () => {
		// ADR-0138 D5：开关收进「设置」二级页——循环模式对不支持循环的方案显示不适用。
		const values = (p: ReviewProfile) => buildSelectorItems(p).map((item) => item.value);
		for (const profile of [adrReview!, codeReview, testAnalysis]) {
			expect(values(profile).filter((v) => v === 'openReviewSettings')).toHaveLength(1);
		}
	});

	it('选择器：设置入口只有一行，不把三个开关平铺回列表', () => {
		const labels = buildSelectorItems(codeReview).map((item) => item.label);
		expect(labels.some((label) => label.startsWith('设置 · '))).toBe(true);
		expect(labels.filter((label) => label.startsWith('设置 · '))).toHaveLength(1);
	});
});
