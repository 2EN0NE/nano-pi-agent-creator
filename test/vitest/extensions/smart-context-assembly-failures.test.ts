/**
 * 装配失败可见性（issues/02）：文案、状态栏条件、通知去重。
 *
 * 契约来自 ADR-0130 D6（任何降级都必须 UI 可见、文案固定单行含出口）与
 * ADR-0127 D4（状态栏条件显示：非默认包 / pin / 有失败）。
 */
import { describe, expect, it } from 'vitest';
import {
	failureNotice,
	shouldNotify,
	statusText,
} from '../../../extensions/context/smart-context/src/assembly/notify.js';
import {
	isContentFailure,
	type AssemblyOutcome,
	type FailureClass,
} from '../../../extensions/context/smart-context/src/assembly/types.js';

const KINDS: FailureClass[] = [
	'no-mapping',
	'dangling-ref',
	'over-budget',
	'stale-ref',
	'decider-unavailable',
	'validation-timeout',
];

function ok(packId: string): AssemblyOutcome {
	return {
		ok: true,
		pack: {
			packId,
			label: packId,
			content: `<!-- smart-context:pack=${packId} -->\nx`,
			chars: 10,
			files: [],
		},
		decision: { packId, reason: 't' },
		deciderId: 'rule',
		effectiveDeciderId: 'rule',
		latencyMs: 1,
		failedOver: [],
	};
}

describe('失败分级', () => {
	it('判不出来 → 回落 default；内容坏了 → 不装', () => {
		expect(isContentFailure('no-mapping')).toBe(false);
		expect(isContentFailure('decider-unavailable')).toBe(false);
		expect(isContentFailure('validation-timeout')).toBe(false);
		expect(isContentFailure('dangling-ref')).toBe(true);
		expect(isContentFailure('over-budget')).toBe(true);
		expect(isContentFailure('stale-ref')).toBe(true);
	});

	it('六类失败各有固定单行文案，且都给出出口', () => {
		for (const kind of KINDS) {
			const text = failureNotice(kind);
			expect(text.startsWith('smart-context: ')).toBe(true);
			expect(text).toContain('→');
			expect(text).toContain('/smart-context');
			expect(text.includes('\n')).toBe(false);
		}
	});
});

describe('状态栏条件显示', () => {
	it('有失败时优先暴露失败，并带计数', () => {
		expect(
			statusText({
				outcome: ok('model/claude'),
				failures: { 'dangling-ref': 2, 'over-budget': 1 },
			}),
		).toBe('| ctx:!dangling-ref:3');
	});

	it('pin 覆盖判定时显示 pin；非默认包显示包名；默认包不占状态栏', () => {
		expect(
			statusText({ outcome: ok('model/claude'), failures: {}, pinned: 'models/deepseek.md' }),
		).toBe('| ctx:pin/models/deepseek.md');
		expect(statusText({ outcome: ok('model/claude'), failures: {} })).toBe('| ctx:claude');
		expect(statusText({ outcome: ok('default'), failures: {} })).toBeNull();
	});

	it('所有文本都以 `|` 开头（widget-wrangler 约定）', () => {
		const texts = [
			statusText({ outcome: ok('model/claude'), failures: {} }),
			statusText({ outcome: ok('model/gpt'), failures: {}, pinned: 'x' }),
			statusText({ outcome: ok('default'), failures: { 'over-budget': 1 } }),
		];
		for (const t of texts) expect(t === null || t.startsWith('|')).toBe(true);
	});
});

describe('通知去重', () => {
	it('每类一次：同类第二次不再弹，异类照弹', () => {
		const seen = new Set<string>();
		expect(shouldNotify(seen, 'dangling-ref', true)).toBe(true);
		expect(shouldNotify(seen, 'dangling-ref', true)).toBe(false);
		expect(shouldNotify(seen, 'over-budget', true)).toBe(true);
	});

	it('perClassOnce=false 时每次都报', () => {
		const seen = new Set<string>();
		expect(shouldNotify(seen, 'over-budget', false)).toBe(true);
		expect(shouldNotify(seen, 'over-budget', false)).toBe(true);
	});
});
