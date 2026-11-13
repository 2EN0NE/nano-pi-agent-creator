/**
 * custom-compaction continue — 隐形 continue 纯函数测试
 *
 * Covers:
 *   - INVISIBLE_CONTINUE_CUSTOM_TYPE：隐形 marker 的 customType（结构判据由
 *     @zenone/pi-eventlog 的中央过滤统一覆盖，见 pi-eventlog.test.ts）
 *   - resolveContinueDecision：三态 continue 决策（none / invisible / message）
 */
import { describe, it, expect } from 'vitest';
import {
	resolveContinueDecision,
	type ContinueDecision,
} from '../../../extensions/context/custom-compaction/continue.js';
import {
	DEFAULT_AUTO_CONTINUE_MESSAGE,
	type CompactionProfile,
} from '../../../extensions/context/custom-compaction/types.js';

// ── Helper ──────────────────────────────────────────────────────

function makeProfile(overrides: Partial<CompactionProfile> = {}): CompactionProfile {
	return {
		id: 'default',
		name: 'Default',
		model: 'current',
		trigger: { type: 'context_percent', threshold: 20 },
		mechanism: { type: 'summarize' },
		prompt: '',
		autoContinue: true,
		injectContinueText: false,
		autoContinueMessage: '',
		...overrides,
	};
}

// ── resolveContinueDecision ─────────────────────────────────────

describe('resolveContinueDecision', () => {
	it('returns none when autoContinue is false (regardless of inject flag)', () => {
		expect(resolveContinueDecision(makeProfile({ autoContinue: false }))).toEqual({
			kind: 'none',
		} satisfies ContinueDecision);
		expect(
			resolveContinueDecision(makeProfile({ autoContinue: false, injectContinueText: true })),
		).toEqual({ kind: 'none' } satisfies ContinueDecision);
	});

	it('returns invisible when autoContinue is true and injectContinueText is false', () => {
		expect(resolveContinueDecision(makeProfile({ autoContinue: true }))).toEqual({
			kind: 'invisible',
		} satisfies ContinueDecision);
	});

	it('returns message with text when injectContinueText is true', () => {
		expect(
			resolveContinueDecision(
				makeProfile({
					autoContinue: true,
					injectContinueText: true,
					autoContinueMessage: '请继续完成剩余任务',
				}),
			),
		).toEqual({ kind: 'message', text: '请继续完成剩余任务' } satisfies ContinueDecision);
	});

	it('falls back to DEFAULT_AUTO_CONTINUE_MESSAGE when injectContinueText is true but message is empty', () => {
		expect(
			resolveContinueDecision(
				makeProfile({
					autoContinue: true,
					injectContinueText: true,
					autoContinueMessage: '',
				}),
			),
		).toEqual({
			kind: 'message',
			text: DEFAULT_AUTO_CONTINUE_MESSAGE,
		} satisfies ContinueDecision);
	});
});
