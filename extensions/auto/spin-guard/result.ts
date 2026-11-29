/**
 * spin-guard — 工具结果的纯函数helpers（摘要 / 截断判定）。
 *
 * 独立成模块的原因与 render.ts 相同：判定要用，但要能被 vitest 直接驱动，
 * 不必伪造 ExtensionAPI 或 pi 的 ToolResultMessage。
 */
import { createHash } from 'node:crypto';
import type { ReadInterval } from './types.js';

/** 从工具结果里抽纯文本（content 是 string 或 block 数组）。 */
export function resultText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === 'object' &&
			(block as { type?: unknown }).type === 'text' &&
			typeof (block as { text?: unknown }).text === 'string'
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join('\n');
}

/** 结果摘要：只用于判断「同一调用的结果有没有变」，不参与展示。 */
export function digestOf(content: unknown): string {
	if (typeof content === 'string' && content.length === 0) return '';
	if (typeof content !== 'string' && (!Array.isArray(content) || content.length === 0)) return '';
	if (
		Array.isArray(content) &&
		!content.some((block) => block?.type === 'image') &&
		!resultText(content)
	)
		return '';
	const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
	return createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
}

/**
 * 结果是否被截断。
 *
 * 截断 = 信号不足（ADR-0138 D7）→ 拿它判「结果有没有变」「这段读没读过」都会误判。
 * pi 的 read / bash 都把截断事实放在 `details.truncation.truncated`；别的工具没有这个
 * 字段就算未截断（保守：只认明确为 true 的标记）。
 */
export function isTruncatedResult(details: unknown): boolean {
	if (!details || typeof details !== 'object') return false;
	const truncation = (details as { truncation?: unknown }).truncation;
	if (!truncation || typeof truncation !== 'object') return false;
	return (truncation as { truncated?: unknown }).truncated === true;
}

/** Pi's successful text read may append a pagination notice after the actual lines. */
export function confirmedRead(content: unknown, requested: ReadInterval): ReadInterval | undefined {
	if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return;
	const text = resultText(content).replace(
		/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/,
		'',
	);
	if (!text) return;
	return {
		start: requested.start,
		end: Math.min(requested.end, requested.start + text.split('\n').length),
	};
}
