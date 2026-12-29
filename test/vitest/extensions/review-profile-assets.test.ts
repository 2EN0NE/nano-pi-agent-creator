/**
 * review — 方案静态资产完整性（替代启动期 fail-fast）
 *
 * 懒加载把 prompt.md / verdict.json 的读取从「模块加载期」后移到「首次执行该方案时」，
 * 因此原本靠启动即抛错守住的完整性必须有测试在 CI 期红灯：
 *   1. 每个已注册方案的 prompt.md 含全部 PROMPT_SECTIONS（非空）；
 *   2. supportsLoopFixing 方案的 verdict.json 三块规则齐全（assertLoopRules 通过），
 *      且词表 / 发现章节 / 发现行规则字段形状合法；
 *   3. config.json 的 default 约束：全表至多一个 default，且必须恰好有一个（默认方案可解析）。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	PLUGIN_DIR,
	PROMPT_SECTIONS,
	assertLoopRules,
	loadProfileMetas,
	loadProfiles,
} from '../../../extensions/verification/review/profiles.js';

describe('review 方案静态资产完整性', () => {
	const profiles = loadProfiles();

	it('注册表至少包含三个现有方案（ADR / 代码 / 测试）', () => {
		expect(profiles.length).toBeGreaterThanOrEqual(3);
		expect(profiles.map((p) => p.id)).toEqual(
			expect.arrayContaining(['adr-review', 'code-review', 'test-analysis']),
		);
	});

	it('每个方案的 prompt.md 含全部必填分节且非空', () => {
		for (const profile of profiles) {
			for (const section of PROMPT_SECTIONS) {
				const body = profile.prompts.get(section);
				expect(body, `${profile.id} 缺少 ${section}`).toBeTypeOf('string');
				expect(body!.trim().length, `${profile.id} 的 ${section} 为空`).toBeGreaterThan(0);
			}
		}
	});

	it('支持循环修复的方案都具备齐全的 verdict.json 三块规则', () => {
		for (const profile of profiles.filter((p) => p.supportsLoopFixing)) {
			const raw = readFileSync(
				join(PLUGIN_DIR, 'profiles', profile.id, 'verdict.json'),
				'utf8',
			);
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			expect(() => assertLoopRules(profile.id, parsed as never)).not.toThrow();

			expect(profile.verdict?.safeValues.length).toBeGreaterThan(0);
			expect(profile.verdict?.blockingValues.length).toBeGreaterThan(0);
			expect(profile.verdict?.headings.length).toBeGreaterThan(0);
			expect(profile.verdict?.stopHeadings.length).toBeGreaterThan(0);
			expect(profile.findings?.headings.length).toBeGreaterThan(0);
			expect(profile.findings?.boundaryHeadings.length).toBeGreaterThan(0);
			expect(profile.findingLine?.priorityTag).toBeTruthy();
			expect(Array.isArray(profile.findingLine?.excludeDefinitionPatterns)).toBe(true);
			expect(Array.isArray(profile.findingLine?.excludePlaceholderPatterns)).toBe(true);
		}
	});

	it('不提供循环修复的方案不读取 verdict 规则（字段留空）', () => {
		for (const profile of profiles.filter((p) => !p.supportsLoopFixing)) {
			expect(profile.verdict).toBeUndefined();
			expect(profile.findings).toBeUndefined();
			expect(profile.findingLine).toBeUndefined();
		}
	});

	it('config.json 的 default 约束：至多一个且恰好一个', () => {
		const config = JSON.parse(readFileSync(join(PLUGIN_DIR, 'config.json'), 'utf8')) as {
			profiles: Array<{ id: string; default?: boolean }>;
		};
		const defaults = config.profiles.filter((p) => p.default === true);
		expect(defaults.length).toBe(1);
		expect(defaults[0]!.id).toBe('code-review');
	});

	it('元数据加载不读取任何 prompt.md / verdict.json', () => {
		const before = loadProfileMetas();
		expect(before.length).toBe(profiles.length);
		for (const meta of before) {
			// 元数据态：prompts 为空 Map，verdict 未加载（实际读取由 hydrateProfile 触发）
			expect(meta.prompts.size).toBe(0);
			expect(meta.verdict).toBeUndefined();
		}
	});
});
