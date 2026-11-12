/**
 * rule-shape — 「一条规则覆盖多大范围」的内核（ADR-0078，TDD 先行）
 *
 * 四档宽度，放行（grant）与确定性否决（veto）共用同一套词：
 *   exact        整段文本逐字（= 现存 cmd:hash，老规则零迁移）
 *   prefix       前 2 个 token（"python3 - 开头就放行"）
 *   verb-target  动词 + 目标父目录族（= 现存否决键 rm|tmp|lit）
 *   verb         仅动词
 */
import { describe, it, expect } from 'vitest';
import {
	RULE_WIDTHS,
	WIDTH_CN,
	defaultWidth,
	describeMatches,
	ruleKeyFor,
	ruleMatches,
	widthAllowed,
} from '../../../extensions/security/permission-gate/rule-shape';
import { makeCommandKey } from '../../../extensions/security/permission-gate/config';

const cwd = '/repo';

describe('ruleKeyFor：四档的匹配键', () => {
	it('exact 与现存 makeCommandKey 完全一致（老规则零迁移）', () => {
		const cmd = 'rm -rf ./tmp/build';
		expect(ruleKeyFor('exact', cmd, cwd)).toBe(makeCommandKey(cmd));
	});

	it('四档键互不相同，且同档同命令稳定', () => {
		const cmd = 'rm -rf ./tmp/build';
		const keys = RULE_WIDTHS.map((w) => ruleKeyFor(w, cmd, cwd));
		expect(new Set(keys).size).toBe(RULE_WIDTHS.length);
		expect(ruleKeyFor('verb', cmd, cwd)).toBe(ruleKeyFor('verb', cmd, cwd));
	});

	it('verb-target 的键就是形状键（与确定性否决同一套词）', () => {
		expect(ruleKeyFor('verb-target', 'rm -rf ./tmp/a', cwd)).toBe('rm|tmp|lit');
	});

	it('prefix 只看前两个词：多带的参数不改变键', () => {
		expect(ruleKeyFor('prefix', 'npm run typecheck', cwd)).toBe(
			ruleKeyFor('prefix', 'npm run typecheck --watch', cwd),
		);
		expect(ruleKeyFor('prefix', 'npm test', cwd)).not.toBe(
			ruleKeyFor('prefix', 'npm run test', cwd),
		);
	});
});

describe('ruleMatches：命中语义', () => {
	it('exact 只认逐字（空白折叠），改参数即失配', () => {
		const rule = { width: 'exact' as const, command: 'rm -rf tmp/a' };
		expect(ruleMatches(rule, 'rm  -rf   tmp/a', cwd)).toBe(true);
		expect(ruleMatches(rule, 'rm -rf tmp/b', cwd)).toBe(false);
	});

	it('prefix 命中同前缀，不命中同工具的其他子命令', () => {
		const rule = { width: 'prefix' as const, command: 'npm run typecheck' };
		expect(ruleMatches(rule, 'npm run typecheck --watch', cwd)).toBe(true);
		expect(ruleMatches(rule, 'npm test', cwd)).toBe(false);
	});

	it('verb-target 命中同动词同目录族，跨目录/跨动词失配', () => {
		const rule = { width: 'verb-target' as const, command: 'rm -rf tmp/a' };
		// 带前导 cd 的另一条命令仍命中（形状只取本段动词 + 父目录）
		// 注意：形状取的是**目标父目录**，所以 tmp/b/c 的父目录是 tmp/b，与 tmp/a 不同族
		expect(ruleMatches(rule, 'cd /repo && rm -rf tmp/b', cwd)).toBe(true);
		expect(ruleMatches(rule, 'rm -rf src/a', cwd)).toBe(false);
		expect(ruleMatches(rule, 'mv tmp/a tmp/b', cwd)).toBe(false);
	});

	it('verb 命中同动词的所有命令（跨目标、跨参数）', () => {
		const rule = { width: 'verb' as const, command: 'git status' };
		expect(ruleMatches(rule, 'git push --force origin main', cwd)).toBe(true);
		expect(ruleMatches(rule, 'npm test', cwd)).toBe(false);
	});
});

describe('widthAllowed：tier 白名单（veto 无上限，grant 有上限）', () => {
	it('critical 禁止 verb，允许其余三档', () => {
		expect(widthAllowed('critical', 'exact').ok).toBe(true);
		expect(widthAllowed('critical', 'prefix').ok).toBe(true);
		expect(widthAllowed('critical', 'verb-target').ok).toBe(true);
		const denied = widthAllowed('critical', 'verb');
		expect(denied.ok).toBe(false);
		// 越级必须能解释（结果页原样展示），不能静默返回 false
		expect(denied.ok === false && denied.reason.length).toBeGreaterThan(8);
	});

	it('warning / info / 无风险 允许全部四档', () => {
		for (const tier of ['warning', 'info', null] as const) {
			for (const w of RULE_WIDTHS) expect(widthAllowed(tier, w).ok).toBe(true);
		}
	});
});

describe('defaultWidth：默认宽度按 tier 反向（越危险越窄）', () => {
	it('critical → exact；warning/info/无风险 → verb-target', () => {
		expect(defaultWidth('critical')).toBe('exact');
		expect(defaultWidth('warning')).toBe('verb-target');
		expect(defaultWidth('info')).toBe('verb-target');
		expect(defaultWidth(null)).toBe('verb-target');
	});
});

describe('describeMatches：结果页/详情页的「会命中 / 不受影响」预览', () => {
	it('每档都给出非空的两组预览，且带上关键标识', () => {
		for (const w of RULE_WIDTHS) {
			const { hit, miss } = describeMatches(w, 'rm -rf ./tmp/build', cwd);
			expect(hit.length).toBeGreaterThan(0);
			expect(miss.length).toBeGreaterThan(0);
			expect(hit.join('\n')).toMatch(/tmp|rm/);
		}
		const vt = describeMatches('verb-target', 'rm -rf ./tmp/build', cwd);
		expect(vt.hit.join('\n')).toContain('rm');
		expect(vt.miss.join('\n')).toMatch(/~|src|mv/);
	});

	it('中文名覆盖四档（确认框与面板共用同一套词）', () => {
		for (const w of RULE_WIDTHS) expect(WIDTH_CN[w].length).toBeGreaterThan(2);
	});
});
