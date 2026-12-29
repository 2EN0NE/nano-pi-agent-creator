import { describe, it, expect } from 'vitest';
import { parseArgs } from '../../../extensions/verification/review/doc/pipeline.js';

describe('parseArgs', () => {
	it('无参数 → 全空（走交互）', () => {
		expect(parseArgs(undefined)).toEqual({});
		expect(parseArgs('   ')).toEqual({});
	});

	it('完整参数', () => {
		const parsed = parseArgs(
			'--type digest --path out.md --source raw.md --strategy equal --parts 4 --loop',
		);
		expect(parsed).toEqual({
			type: 'digest',
			path: 'out.md',
			source: 'raw.md',
			strategy: 'equal',
			parts: 4,
			loop: true,
		});
	});

	it('未知参数报错（不静默忽略）', () => {
		expect(parseArgs('--paths x.md').error).toContain('未知参数');
	});

	it('缺值报错', () => {
		expect(parseArgs('--path').error).toContain('--path 缺少取值');
		expect(parseArgs('--path --loop').error).toContain('--path 缺少取值');
	});

	it('非法策略与非法 parts 报错', () => {
		expect(parseArgs('--strategy magic').error).toContain('--strategy 只能是');
		expect(parseArgs('--parts 0').error).toContain('--parts 必须是正整数');
	});

	it('--parts 只能与 equal 搭配', () => {
		expect(parseArgs('--parts 3 --strategy headings').error).toContain(
			'只能与 --strategy equal',
		);
	});
});
