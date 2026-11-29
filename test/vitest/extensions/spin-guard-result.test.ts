/**
 * spin-guard — 工具结果侧纯函数（seam：result.ts）
 *
 * 断言对象是「摘要是否相等」与「截断是否被识别」这两个判定输入，
 * 不重算实现里的哈希值。
 */
import { describe, it, expect } from 'vitest';
import {
	confirmedRead,
	digestOf,
	isTruncatedResult,
	resultText,
} from '../../../extensions/auto/spin-guard/result.js';

describe('resultText', () => {
	it('joins text blocks and ignores non-text blocks', () => {
		expect(
			resultText([
				{ type: 'text', text: 'line1' },
				{ type: 'image', data: 'x' },
				{ type: 'text', text: 'line2' },
			]),
		).toBe('line1\nline2');
	});

	it('returns empty for a non-string non-array payload', () => {
		expect(resultText(undefined)).toBe('');
		expect(resultText(42)).toBe('');
	});
});

describe('digestOf', () => {
	it('is stable for identical text and differs for changed text', () => {
		expect(digestOf('same')).toBe(digestOf([{ type: 'text', text: 'same' }]));
		expect(digestOf('a')).not.toBe(digestOf('b'));
	});

	it('returns empty for empty content (空结果不算「结果相同」)', () => {
		expect(digestOf('')).toBe('');
		expect(digestOf([])).toBe('');
	});
});

describe('confirmedRead', () => {
	it('counts only returned lines, not the pagination hint or the requested limit', () => {
		const range = { start: 5, end: 45 };
		expect(confirmedRead([{ type: 'text', text: 'one\ntwo' }], range)).toEqual({
			start: 5,
			end: 7,
		});
		expect(
			confirmedRead(
				[
					{
						type: 'text',
						text: 'one\ntwo\n\n[37 more lines in file. Use offset=7 to continue.]',
					},
				],
				range,
			),
		).toEqual({ start: 5, end: 7 });
	});

	it('does not treat images or empty content as file coverage', () => {
		const range = { start: 1, end: 10 };
		expect(
			confirmedRead(
				[
					{ type: 'text', text: 'image note' },
					{ type: 'image', data: 'x' },
				],
				range,
			),
		).toBeUndefined();
		expect(confirmedRead([{ type: 'text', text: '' }], range)).toBeUndefined();
		expect(digestOf([{ type: 'image', data: 'x' }])).not.toBe(
			digestOf([{ type: 'image', data: 'y' }]),
		);
	});
});

describe('isTruncatedResult', () => {
	it('reads the truncation flag pi puts on read/bash details', () => {
		expect(isTruncatedResult({ truncation: { truncated: true } })).toBe(true);
		expect(isTruncatedResult({ truncation: { truncated: false } })).toBe(false);
	});

	it('treats missing or malformed details as not truncated (保守：只认明确的 true)', () => {
		expect(isTruncatedResult(undefined)).toBe(false);
		expect(isTruncatedResult({})).toBe(false);
		expect(isTruncatedResult({ truncation: 'lines' })).toBe(false);
		expect(isTruncatedResult({ truncation: { truncated: 'yes' } })).toBe(false);
	});
});
