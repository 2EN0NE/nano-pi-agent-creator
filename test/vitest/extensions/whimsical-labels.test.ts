/**
 * whimsical 分支标签状态栏的纯函数层（ADR-0155）。
 *
 * 这层单独测，是因为它要守住三条**门禁看不见**的边界（源码里没有 emoji、没有运行时
 * 用户输入，`check-tui-compliance.ts` 恒绿）：
 *   1. 规则标签（`#` 前缀）不得混进常驻状态栏；
 *   2. 双宽 emoji 按 ADR-0084 §1 剥除（2026-12-12 裁决走选项 ①），不靠宽度裁剪兜；
 *   3. 无标签时返回 `undefined`（= 删除条目），绝不写空串。
 */

import { describe, it, expect } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';

import {
	LABEL_PREFIX,
	LABEL_STATUS_KEY,
	LABEL_STATUS_MAX_WIDTH,
	MAX_SHOWN_LABELS,
	cleanLabel,
	collectBranchLabels,
	planLabelStatus,
	splitLabelParts,
} from '../../../extensions/tui/whimsical/labels.js';

describe('cleanLabel：先剥后裁', () => {
	it('剥 ANSI 与颜色码', () => {
		expect(cleanLabel('\u001b[31mred\u001b[0m')).toBe('red');
	});

	it('剥控制字符与换行（状态栏是单行）', () => {
		expect(cleanLabel('a\u0007b\nc\td')).toBe('abcd');
	});

	it('剥 C1 控制字符（8-bit CSI/OSC）与方向覆写符', () => {
		// 标签是运行时数据：C1 区不被前一行 C0 正则覆盖，且方向覆写符能颠倒视觉顺序
		expect(cleanLabel('a\u009b31mb')).toBe('a31mb');
		expect(cleanLabel('a\u009d0;t\u009cb')).toBe('a0;tb');
		expect(cleanLabel('a\u202eb')).toBe('ab');
		expect(cleanLabel('a\u2066b\u2069c')).toBe('abc');
	});

	it('剥双宽 emoji 及其伴生码点（ADR-0084 §1 / ADR-0155 裁决注记）', () => {
		expect(cleanLabel('🚀阶段')).toBe('阶段');
		expect(cleanLabel('✅ 完成')).toBe('完成');
		expect(cleanLabel('⭐')).toBe('');
		// 变体选择符与 ZWJ 不能残留（残留会让宽度算不准）
		expect(cleanLabel('⚠\ufe0f 注意')).toBe('注意');
		expect(cleanLabel('👨\u200d👩\u200d👧家')).toBe('家');
	});

	it('剥 `Extended_Pictographic` 覆盖不到的双宽形态（旗帜 / 肤色 / 键帽 / 子区旗）', () => {
		// 四种形态都不带 Extended_Pictographic：只按该属性剥会整体漏过，
		// 或只剥一半留下孤立的修饰符（🏽 在终端里就是个色块，比原 emoji 更难读）
		expect(cleanLabel('🇨🇳中文')).toBe('中文'); // 区域指示符（国旗）
		expect(cleanLabel('👍🏽好')).toBe('好'); // 肤色修饰符
		expect(cleanLabel('1\ufe0f\u20e3二')).toBe('1二'); // 键帽：只剩基字符
		expect(cleanLabel('🏴\u{E0067}\u{E0062}\u{E007F}x')).toBe('x'); // 子区旗的 tag 字符
	});

	it('压掉多余空白但保留中文标签原样', () => {
		expect(cleanLabel('  重构   阶段  ')).toBe('重构 阶段');
	});
});

describe('splitLabelParts：逗号拆分 + 丢弃规则标签', () => {
	it('一个 label 值里的多个标签按逗号拆开', () => {
		expect(splitLabelParts('a,b')).toEqual(['a', 'b']);
	});

	it('`#` 开头的是 pi-session-tree 的规则标签，必须丢弃且不占位', () => {
		expect(splitLabelParts('a,#rule,b')).toEqual(['a', 'b']);
		expect(splitLabelParts('#rule')).toEqual([]);
		expect(splitLabelParts('#rule-a,#rule-b')).toEqual([]);
	});

	it('清洗与拆分可以同时发生（emoji 在拆分前后都剥干净）', () => {
		expect(splitLabelParts('🚀阶段,#规则, ✅ ')).toEqual(['阶段']);
	});
});

describe('collectBranchLabels：当前分支上离叶子最近的在前', () => {
	it('从叶子往回读，label 顺序与分支顺序相反', () => {
		const labels: Record<string, string> = { a: '阶段一', c: '阶段三' };
		expect(collectBranchLabels(['a', 'b', 'c'], (id) => labels[id])).toEqual([
			'阶段三',
			'阶段一',
		]);
	});

	it('一个 entry 上的多段标签保持声明顺序', () => {
		const labels: Record<string, string> = { b: 'x,y' };
		expect(collectBranchLabels(['a', 'b'], (id) => labels[id])).toEqual(['x', 'y']);
	});

	it('分支为空 / 全无标签时返回空数组', () => {
		expect(collectBranchLabels([], () => undefined)).toEqual([]);
		expect(collectBranchLabels(['a', 'b'], () => undefined)).toEqual([]);
	});
});

describe('planLabelStatus：0 / 1 / 2 / 3 个标签与宽度收敛', () => {
	it('无标签返回 undefined（= 删除 key，不是写空串）', () => {
		expect(planLabelStatus([])).toEqual({ text: undefined, total: 0, shown: 0 });
	});

	it('1 个标签：不加 +N', () => {
		expect(planLabelStatus(['重构阶段'])).toEqual({
			text: '|label:重构阶段',
			total: 1,
			shown: 1,
		});
	});

	it('恰好 2 个标签：两个都显示、不出现 +N', () => {
		const plan = planLabelStatus(['GOOD', '阶段二']);
		expect(plan).toEqual({ text: '|label:GOOD 阶段二', total: 2, shown: 2 });
		expect(plan.text).not.toContain('+');
	});

	it('3 个及以上：折叠成 +N，N 与未显示数量一致', () => {
		expect(planLabelStatus(['a', 'b', 'c'])).toEqual({
			text: '|label:a b +1',
			total: 3,
			shown: 2,
		});
		expect(planLabelStatus(['a', 'b', 'c', 'd'])).toEqual({
			text: '|label:a b +2',
			total: 4,
			shown: 2,
		});
	});

	it('超宽时先减少显示个数（保住 +N），而不是把两者一起截断', () => {
		const plan = planLabelStatus(['abcdefghij', 'klmnopqrst', 'x']);
		expect(plan.shown).toBe(1);
		expect(plan.text).toContain('+2');
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
	});

	it('单个标签仍超宽：裁标签本体，保留前缀', () => {
		const plan = planLabelStatus(['abcdefghijklmnopqrstuvwxyz']);
		expect(plan.shown).toBe(1);
		expect(plan.text!.startsWith(LABEL_PREFIX)).toBe(true);
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
	});

	it('emoji 标签在排版前就被剥掉（裁决走 ADR-0084 §1 的剥除，不是宽度兜底）', () => {
		expect(planLabelStatus(['🚀阶段'])).toEqual({
			text: '|label:阶段',
			total: 1,
			shown: 1,
		});
	});
});

describe('常量（契约里的字面量）', () => {
	it('状态栏 key 是 `whimsical`，词根是 `label`（与 pi-session-tree-tag 区分）', () => {
		expect(LABEL_STATUS_KEY).toBe('whimsical');
		expect(LABEL_PREFIX).toBe('|label:');
	});

	it('最多显示两个', () => {
		expect(MAX_SHOWN_LABELS).toBe(2);
	});
});
