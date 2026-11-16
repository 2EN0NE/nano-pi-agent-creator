/**
 * 后代技能与 preset 的关系（ADR-0115 D4）：三态语义 + 「证明不出就不放行」。
 */
import { describe, expect, it, vi } from 'vitest';
import {
	evaluateSkillsPolicy,
	readSkillsApi,
	skillsAllowed,
} from '../../../../extensions/context/project-subpath-context/skills-policy';

describe('evaluateSkillsPolicy', () => {
	it('无策略源（未装 preset）→ 允许', () => {
		expect(evaluateSkillsPolicy(undefined)).toBe('allow-no-policy-source');
		expect(skillsAllowed('allow-no-policy-source')).toBe(true);
	});

	it('策略源在场且未就绪 → fail-closed', () => {
		const verdict = evaluateSkillsPolicy({
			isLoaded: () => false,
			hasSkillsPolicy: () => false,
		});
		expect(verdict).toBe('deny-not-ready');
		expect(skillsAllowed(verdict)).toBe(false);
	});

	it('就绪且声明过策略 → 整体禁止', () => {
		const verdict = evaluateSkillsPolicy({ isLoaded: () => true, hasSkillsPolicy: () => true });
		expect(verdict).toBe('deny-policy');
		expect(skillsAllowed(verdict)).toBe(false);
	});

	it('就绪且无策略 → 允许', () => {
		const verdict = evaluateSkillsPolicy({
			isLoaded: () => true,
			hasSkillsPolicy: () => false,
		});
		expect(verdict).toBe('allow-no-policy');
		expect(skillsAllowed(verdict)).toBe(true);
	});

	it('旧版 preset 无 hasSkillsPolicy 访问器 → 视为有策略（证明不出就不放行）', () => {
		expect(evaluateSkillsPolicy({ isLoaded: () => true })).toBe('deny-policy');
	});
});

describe('readSkillsApi', () => {
	it('未挂载时为 undefined', () => {
		const key = '__skillsApi' as keyof typeof globalThis;
		const saved = (globalThis as Record<string, unknown>)[key];
		delete (globalThis as Record<string, unknown>)[key];
		expect(readSkillsApi()).toBeUndefined();
		if (saved !== undefined) (globalThis as Record<string, unknown>)[key] = saved;
	});

	it('挂载后返回该对象', () => {
		const api = { isLoaded: vi.fn(() => true), hasSkillsPolicy: vi.fn(() => false) };
		(globalThis as Record<string, unknown>).__skillsApi = api;
		expect(readSkillsApi()).toBe(api);
		delete (globalThis as Record<string, unknown>).__skillsApi;
	});
});
