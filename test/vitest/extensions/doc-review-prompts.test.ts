import { describe, it, expect } from 'vitest';
import {
	loadTypes,
	parsePromptSections,
} from '../../../extensions/verification/doc-review/prompt-loader.js';
import {
	BLOCKING_LEVELS,
	PROMPT_SECTIONS,
} from '../../../extensions/verification/doc-review/types.js';

/**
 * 判据（rubric 文字）与判定（阻塞级别常量）分居两处，靠这组测试绑死（ADR-0081 决策 4）：
 * 任一侧改动而另一侧没跟上，这里就红。
 */
describe('类型注册表与 prompt 分节', () => {
	const types = loadTypes();

	it('MVP 恰好两个类型：技术文章 + 全文提炼', () => {
		expect(types.map((type) => type.id)).toEqual(['technical-article', 'digest']);
		expect(types.find((t) => t.id === 'digest')?.reference).toBe('optional');
		expect(types.find((t) => t.id === 'technical-article')?.reference).toBe('none');
	});

	for (const type of types) {
		it(`${type.id}：所有分节齐全且非空`, () => {
			for (const section of PROMPT_SECTIONS) {
				const body = type.prompts.get(section) ?? '';
				expect(body.length, `分节 ${section} 为空`).toBeGreaterThan(20);
			}
		});

		it(`${type.id}：rubric 声明了 P0–P3 四级`, () => {
			const rubric = type.prompts.get('rubric') ?? '';
			for (const level of ['P0', 'P1', 'P2', 'P3']) {
				expect(rubric, `rubric 缺 ${level}`).toContain(level);
			}
		});

		it(`${type.id}：rubric 声称的阻塞级与代码常量一致`, () => {
			const rubric = type.prompts.get('rubric') ?? '';
			const blockingHeader = /### (P\d)[^\n]*阻塞/.exec(rubric);
			expect(blockingHeader?.[1]).toBe('P0');
			expect(rubric).toMatch(/### P1[^\n]*阻塞/);
			expect(rubric).toMatch(/### P2[^\n]*不阻塞/);
			expect(rubric).toMatch(/### P3[^\n]*不阻塞/);
			expect([...BLOCKING_LEVELS]).toEqual(['P0', 'P1']);
		});
	}

	it('digest 的 P0 明确以参照源为前提（无源时整级停用）', () => {
		const digest = types.find((t) => t.id === 'digest')!;
		const rubric = digest.prompts.get('rubric') ?? '';
		expect(rubric).toContain('无参照源时整级停用');
		expect(rubric).toContain('不得输出 P0');
	});

	it('技术文章不接受参照源，rubric 也不要求原文核对', () => {
		const article = types.find((t) => t.id === 'technical-article')!;
		expect(article.reference).toBe('none');
		expect(article.prompts.get('rubric')).toContain('不得臆造外部对比或引用');
	});

	it('分节解析不把正文里的 ## 标题当分节（白名单外忽略）', () => {
		const sections = parsePromptSections('## rubric\nA\n## 角色\nB\n## chunk\nC');
		expect([...sections.keys()]).toEqual(['rubric', 'chunk']);
		expect(sections.get('rubric')).toContain('角色');
	});
});
