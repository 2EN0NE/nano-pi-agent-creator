/**
 * pi-rate-limiter — 432 自动继续的准入判定（ADR-0147 无关；由 pi 1.8.0 的
 * `after_provider_response` 语义变化引出）。
 *
 * 背景：pi 1.8.0 起该事件对 4xx/5xx **以及每一次重试**都触发，同一请求的多次 432 会连续进来。
 * 判定拆成纯函数后，这里钉住四件事：
 *   ① 开关关 → 不排程（旧行为不变）；
 *   ② 非 432 文案 → 不排程（不能把普通报错当限流）；
 *   ③ 已在 deep cooldown → 不排程（否则续跑与冷却互相打架）；
 *   ④ 本窗口已排过渡跑定时器 → 不重复排程（新加的：防重试放大成重复通知/重排）。
 */
import { describe, expect, it } from 'vitest';
import { decideAutoResumeOn432 } from '../../../extensions/auto/pi-rate-limiter/utils.js';

const base = {
	enabled: true,
	errorMessage: '432 rate limit exceeded',
	inDeepCooldown: false,
	resumeScheduled: false,
};

describe('decideAutoResumeOn432', () => {
	it('开关关闭时不排程（优先级最高，连文案都不看）', () => {
		expect(decideAutoResumeOn432({ ...base, enabled: false, errorMessage: 'boom' })).toEqual({
			schedule: false,
			reason: 'disabled',
		});
	});

	it('非 432 文案不排程', () => {
		expect(decideAutoResumeOn432({ ...base, errorMessage: 'context length exceeded' })).toEqual(
			{
				schedule: false,
				reason: 'not-432',
			},
		);
		expect(decideAutoResumeOn432({ ...base, errorMessage: undefined })).toEqual({
			schedule: false,
			reason: 'not-432',
		});
	});

	it('deep cooldown 中不排程（续跑会与冷却冲突）', () => {
		expect(decideAutoResumeOn432({ ...base, inDeepCooldown: true })).toEqual({
			schedule: false,
			reason: 'deep-cooldown',
		});
	});

	it('本窗口已排过渡跑定时器时，重试带来的重复 432 只跳过', () => {
		expect(decideAutoResumeOn432({ ...base, resumeScheduled: true })).toEqual({
			schedule: false,
			reason: 'already-scheduled',
		});
	});

	it('正常 432 且无阻塞时排程', () => {
		expect(decideAutoResumeOn432(base)).toEqual({ schedule: true });
		// 中文限流文案同样命中
		expect(decideAutoResumeOn432({ ...base, errorMessage: 'token数已达每分钟上限' })).toEqual({
			schedule: true,
		});
	});
});
