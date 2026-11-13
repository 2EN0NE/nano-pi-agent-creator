/**
 * session-analytics — metric 轴按视图校验
 *
 * 「合法 metric 集合」由视图声明。切视图时 metric 必须夹回新视图的合法集合，
 * 否则渲染层会拿到一个该视图无法表达的档位（典型：tool 视图没有 token 口径，
 * 一条 assistant message 可含 N 个 toolCall，call 级归因不存在）。
 */
import { describe, it, expect } from 'vitest';

import {
	clampMeasurement,
	metricsForView,
	nextMeasurement,
	nextView,
} from '../../../extensions/observability/session-analytics/index.ts';

// 类型在源码里未导出，这里用字面量断言运行期行为
type View = 'model' | 'cwd' | 'dow' | 'tod' | 'tool' | 'skill';
type Metric = 'sessions' | 'messages' | 'tokens' | 'calls';

const VIEWS: View[] = ['model', 'cwd', 'dow', 'tod', 'tool', 'skill'];
const NARRATIVE_VIEWS: View[] = ['model', 'cwd', 'dow', 'tod'];

/**
 * 模拟一个「不属于任何视图」的档位。
 *
 * 类型系统本身不允许这种情况，但**表是数据**，而 `measurement` 是跨视图存活的可变状态。
 * 这里要钉住的是「表变更后夹取仍成立」这个不变量，所以故意绕过类型构造越界值。
 */
const OUT_OF_SET = 'bogus' as unknown as Metric;

describe('session-analytics — metric 轴按视图校验', () => {
	it('叙事类视图保留三档 metric', () => {
		for (const view of NARRATIVE_VIEWS) {
			expect(metricsForView(view)).toEqual(['sessions', 'messages', 'tokens']);
		}
	});

	it('能力视图只有 calls / sess 两档，且夹取回退档是 calls', () => {
		expect(metricsForView('tool')).toEqual(['calls', 'sessions']);
		expect(metricsForView('skill')).toEqual(['calls', 'sessions']);
	});

	it('clampMeasurement 对合法档位原样返回', () => {
		for (const view of VIEWS) {
			for (const metric of metricsForView(view)) {
				expect(clampMeasurement(view, metric)).toBe(metric);
			}
		}
	});

	it('clampMeasurement 对越界值回退到该视图的夹取回退档', () => {
		for (const view of VIEWS) {
			expect(clampMeasurement(view, OUT_OF_SET)).toBe(metricsForView(view)[0]);
		}
	});

	it('clampMeasurement 把不属于该视图的合法档夹回回退档（切视图的真实场景）', () => {
		// 从 model 视图带着 tokens 切到能力视图
		expect(clampMeasurement('tool', 'tokens')).toBe('calls');
		expect(clampMeasurement('tool', 'messages')).toBe('calls');
		expect(clampMeasurement('skill', 'tokens')).toBe('calls');
	});

	it('nextMeasurement 在能力视图内二档循环 calls ↔ sess', () => {
		expect(nextMeasurement('tool', 'calls', 1)).toBe('sessions');
		expect(nextMeasurement('tool', 'sessions', 1)).toBe('calls');
		expect(nextMeasurement('tool', 'calls', -1)).toBe('sessions');
	});

	it('nextMeasurement 在叙事视图内三档循环', () => {
		expect(nextMeasurement('model', 'sessions', 1)).toBe('messages');
		expect(nextMeasurement('model', 'messages', 1)).toBe('tokens');
		expect(nextMeasurement('model', 'tokens', 1)).toBe('sessions');
		expect(nextMeasurement('model', 'sessions', -1)).toBe('tokens');
	});

	it('nextMeasurement 遇到越界当前档时从夹取回退档起步，不产出非法结果', () => {
		const next = nextMeasurement('cwd', OUT_OF_SET, 1);
		expect(metricsForView('cwd')).toContain(next);
	});

	it('切视图后 metric 必然落在新视图的合法集合内（回退矩阵）', () => {
		for (const from of VIEWS) {
			for (const metric of ['tokens', 'calls', 'sessions', OUT_OF_SET] as Metric[]) {
				for (const direction of [1, -1] as const) {
					const result = nextView(from, direction, metric);
					expect(VIEWS).toContain(result.view);
					expect(metricsForView(result.view)).toContain(result.measurement);
				}
			}
			for (const metric of metricsForView(from)) {
				const result = nextView(from, 1, metric);
				expect(metricsForView(result.view)).toContain(result.measurement);
			}
		}
	});

	it('nextView 前向/反向循环覆盖全部视图且回到起点', () => {
		let view: View = 'model';
		const forward: View[] = [];
		for (let i = 0; i < VIEWS.length; i++) {
			view = nextView(view, 1, 'sessions').view as View;
			forward.push(view);
		}
		expect(forward).toEqual(['cwd', 'dow', 'tod', 'tool', 'skill', 'model']);

		view = 'model';
		const backward: View[] = [];
		for (let i = 0; i < VIEWS.length; i++) {
			view = nextView(view, -1, 'sessions').view as View;
			backward.push(view);
		}
		expect(backward).toEqual(['skill', 'tool', 'tod', 'dow', 'cwd', 'model']);
	});
});
