/**
 * 规则内核（ADR-0152 D2/D3）：有序规则、只支持 `*` 与 `**`、拒绝 `!`、先命中者胜。
 */
import { describe, expect, it } from 'vitest';
import {
	DEFAULT_DESCENDANT_RULES,
	hasWildcard,
	matches,
	normalizeRules,
	resolveCandidates,
} from '../../../../extensions/context/project-subpath-context/rules';

describe('normalizeRules', () => {
	it('保留有序字符串数组', () => {
		expect(normalizeRules(['AGENTS.md', 'README.md'])).toEqual(['AGENTS.md', 'README.md']);
	});

	it('非数组 fail-closed 到空数组并报告原因', () => {
		const rejected: string[] = [];
		expect(normalizeRules('AGENTS.md', (reason) => rejected.push(reason))).toEqual([]);
		expect(rejected).toEqual(['not-an-array']);
	});

	it('逐条拒绝非法规则，不影响合法规则', () => {
		const rejected: Array<[string, unknown]> = [];
		const rules = normalizeRules(
			['AGENTS.md', 42, '', '/abs/x.md', '../escape.md', '!README.md', 'docs/*.md'],
			(reason, value) => rejected.push([reason, value]),
		);
		expect(rules).toEqual(['AGENTS.md', 'docs/*.md']);
		expect(rejected.map(([reason]) => reason)).toEqual([
			'not-a-string',
			'empty',
			'absolute',
			'escapes-directory',
			'negation',
		]);
	});

	it('重复规则保留第一次出现', () => {
		expect(normalizeRules(['README.md', 'README.md'])).toEqual(['README.md']);
	});
});

describe('hasWildcard / matches', () => {
	it('识别通配符', () => {
		expect(hasWildcard('AGENTS.md')).toBe(false);
		expect(hasWildcard('docs/*.md')).toBe(true);
		expect(hasWildcard('docs/**/*.md')).toBe(true);
	});

	it('字面量只匹配同名路径', () => {
		expect(matches('AGENTS.md', 'AGENTS.md')).toBe(true);
		expect(matches('AGENTS.md', 'README.md')).toBe(false);
		expect(matches('docs/x.md', 'docs/x.md')).toBe(true);
	});

	it('`*` 不跨目录', () => {
		expect(matches('*.md', 'README.md')).toBe(true);
		expect(matches('*.md', 'docs/README.md')).toBe(false);
		expect(matches('docs/*.md', 'docs/a.md')).toBe(true);
		expect(matches('docs/*.md', 'docs/sub/a.md')).toBe(false);
	});

	it('`**` 跨目录，且可匹配零层', () => {
		expect(matches('docs/**/*.md', 'docs/a.md')).toBe(true);
		expect(matches('docs/**/*.md', 'docs/sub/a.md')).toBe(true);
		expect(matches('docs/**/*.md', 'src/a.md')).toBe(false);
		expect(matches('**/*.md', 'a.md')).toBe(true);
		expect(matches('**/*.md', 'docs/sub/a.md')).toBe(true);
	});

	it('正则元字符被转义，不当作模式', () => {
		expect(matches('a+b.md', 'a+b.md')).toBe(true);
		expect(matches('a+b.md', 'aab.md')).toBe(false);
	});
});

describe('resolveCandidates', () => {
	const walk = async (directory: string) =>
		directory === '/proj/app'
			? ['README.md', 'AGENTS.md', 'docs/a.md', 'docs/sub/b.md']
			: ['README.md'];

	it('字面量规则不触发目录遍历', async () => {
		let walked = false;
		const candidates = await resolveCandidates('/proj/app', ['AGENTS.md'], async (dir) => {
			walked = true;
			return walk(dir);
		});
		expect(candidates).toEqual([{ relPath: 'AGENTS.md', ruleIndex: 0 }]);
		expect(walked).toBe(false);
	});

	it('按规则顺序拼接，通配符展开后按字典序', async () => {
		const candidates = await resolveCandidates(
			'/proj/app',
			['AGENTS.md', 'docs/**/*.md'],
			walk,
		);
		expect(candidates).toEqual([
			{ relPath: 'AGENTS.md', ruleIndex: 0 },
			{ relPath: 'docs/a.md', ruleIndex: 1 },
			{ relPath: 'docs/sub/b.md', ruleIndex: 1 },
		]);
	});

	it('同一文件被多条规则命中时保留先命中者', async () => {
		const candidates = await resolveCandidates(
			'/proj/app',
			['docs/**/*.md', 'docs/a.md'],
			walk,
		);
		expect(candidates.filter((candidate) => candidate.relPath === 'docs/a.md')).toEqual([
			{ relPath: 'docs/a.md', ruleIndex: 0 },
		]);
	});

	it('默认规则只有 AGENTS.md', async () => {
		expect(DEFAULT_DESCENDANT_RULES).toEqual(['AGENTS.md']);
		const candidates = await resolveCandidates('/proj/app', DEFAULT_DESCENDANT_RULES, walk);
		expect(candidates).toEqual([{ relPath: 'AGENTS.md', ruleIndex: 0 }]);
	});
});
