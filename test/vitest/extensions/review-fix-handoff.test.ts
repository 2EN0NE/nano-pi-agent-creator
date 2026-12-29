/**
 * review — 循环修复的 fix 交接消息（ADR-0135）
 *
 * ## 为什么有这条契约
 *
 * 循环修复原先靠 `navigateTree(originId, { summarize: true })` 把审查分支总结成一段交接词。
 * 但 pi 的分支总结是**单次 LLM 调用**：输出上限 = 模型 `maxTokens`，且与**会话思考级别共享**
 * 同一预算。本仓 profile 的 `## summary` 段要求「不要遗漏任何发现」，在长分支上必然撞满上限
 * → `stopReason: "length"` → pi 报
 * 「Branch summarization failed: generation hit the token cap and the summary is incomplete」
 * → 整轮循环中止（用户实际遇到的就是 `Loop fixing pass 1` 之后立刻总结失败）。
 *
 * 现在循环改为**注入审查报告原文**：报告不截断、不改写，修复提示词跟在报告之后。
 *
 * ## 断言口径
 *
 *   - 报告原文逐字出现在消息里（截断 = 静默丢发现项）；
 *   - 报告被 `<review-report>` 包住（模型能区分「这是被审的产出」而非继续对话）；
 *   - 修复提示词在报告之后（先读清单，再执行）；
 *   - 消息里不再出现分支总结的前导语（出现即说明又走了总结路径）。
 *
 * @see extensions/verification/review/index.ts 的 buildFixHandoffMessage
 */

import { describe, it, expect } from 'vitest';
import { buildFixHandoffMessage } from '../../../extensions/verification/review/targets.js';

/** pi 分支总结的前导语（出现即代表走了 summarize 路径） */
const BRANCH_SUMMARY_PREAMBLE =
	'The user explored a different conversation branch before returning here.';

const REPORT = [
	'## 审查范围',
	'- `extensions/x.ts` 的未提交改动',
	'',
	'## 结论',
	'needs attention',
	'',
	'## 发现项',
	'- [P1] 未校验读取结果',
	'  - 位置: `extensions/x.ts:42`',
	'  - 为什么重要: 空文件会让解析器抛错',
	'  - 应该怎样修改: 读取后判空并提前返回',
	'',
	'## 修复队列',
	'1. 补空值校验',
].join('\n');

const FIX_PROMPT = '使用本次会话中最新的审查总结，立即实施审查发现项。';

describe('循环修复交接：报告原文逐字注入', () => {
	it('报告一字不改地出现在消息里', () => {
		const message = buildFixHandoffMessage('审查', REPORT, FIX_PROMPT);
		expect(message).toContain(REPORT);
	});

	it('超长报告不截断（发现项一条不少）', () => {
		const many = Array.from({ length: 120 }, (_, i) => `- [P2] 第 ${i} 条发现项`);
		const report = ['## 发现项', ...many].join('\n');
		const message = buildFixHandoffMessage('审查', report, FIX_PROMPT);
		for (const line of many) {
			expect(message).toContain(line);
		}
	});

	it('报告被 <review-report> 包住，且修复提示词在后面', () => {
		const message = buildFixHandoffMessage('审查', REPORT, FIX_PROMPT);
		const open = message.indexOf('<review-report>');
		const reportAt = message.indexOf(REPORT);
		const close = message.indexOf('</review-report>');
		const fixAt = message.indexOf(FIX_PROMPT);

		expect(open).toBeGreaterThanOrEqual(0);
		expect(reportAt).toBeGreaterThan(open);
		expect(close).toBeGreaterThan(reportAt);
		expect(fixAt).toBeGreaterThan(close);
	});

	it('不再出现分支总结的前导语（说明真的绕开了 summarize）', () => {
		const message = buildFixHandoffMessage('审查', REPORT, FIX_PROMPT);
		expect(message).not.toContain(BRANCH_SUMMARY_PREAMBLE);
	});

	it('首尾空白被清掉，不产生空段', () => {
		const message = buildFixHandoffMessage('审查', `\n\n${REPORT}\n\n`, `\n${FIX_PROMPT}\n`);
		expect(message).toContain(`<review-report>\n${REPORT}\n</review-report>`);
		expect(message.endsWith(FIX_PROMPT)).toBe(true);
	});

	it('动词来自 profile（adr-review 走「评审」）', () => {
		const message = buildFixHandoffMessage('评审', REPORT, FIX_PROMPT);
		expect(message).toContain('本轮评审的完整报告原文');
	});
});
