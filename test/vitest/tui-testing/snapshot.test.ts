/**
 * tui-testing — renderToSnapshot 与 pi-tui 1.6 缓存契约的回归测试（ADR-0126 D3）
 *
 * 背景：pi-tui 1.6 起 `Container.render()` 返回**内部缓存数组**（子组件与其输出未变时是同一个
 * 数组实例），而 `applyLineResets()` 是**就地改写**。快照助手若把 `tui.render()` 的结果直接交给
 * applyLineResets，就会改写 TUI 的渲染缓存：
 *   - 第二次快照在已加 reset 的行上再叠一次 reset → 内容漂移（幂等性破裂）
 *   - 缓存被污染后 1.6 的差分比较（`sameLines`）失真 → 屏幕停在旧内容
 *
 * 覆盖：
 *   - 同一 TUI 实例连续两次快照逐字节一致（幂等）
 *   - 快照**不修改** TUI 自己的 render 输出（无 SEGMENT_RESET 写回缓存）
 *   - 组件内容真的变了之后，快照能跟上（避免"为了不变而变错"）
 */
import { describe, it, expect } from 'vitest';
import type { Component } from '@earendil-works/pi-tui';
import {
	MockTerminal,
	TuiMainScreen,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';

/**
 * SEGMENT_RESET：pi-tui 给每行补的 reset 序列（只应出现在快照里，不应出现在缓存里）。
 *
 * 与 pi-tui 内部私有常量 `SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07"` 保持一致——写错常量会让
 * 反向断言（"缓存里不该有"）恒真。下方用例用「快照里必须有」做正向控制，常量漂移会先撞上它。
 */
const SEGMENT_RESET = '\x1b[0m\x1b]8;;\x07';

class Panel implements Component {
	constructor(public lines: string[]) {}

	render(): string[] {
		return [...this.lines];
	}

	invalidate(): void {
		/* 无缓存，无可失效 */
	}
}

function makeTui(lines: string[] = ['A', 'B', 'C']) {
	const term = new MockTerminal(80, 24);
	const tui = new TuiMainScreen(term);
	const panel = new Panel(lines);
	tui.addChild(panel);
	return { tui, panel };
}

describe('renderToSnapshot × pi-tui 1.6 缓存契约', () => {
	it('同一实例连续两次快照逐字节一致（缓存未被改写）', () => {
		const { tui } = makeTui();

		// 必须立刻拷一份：若助手没有复制缓存数组，snap1/snap2 会是**同一个被就地改写的数组**，
		// 直接比较等于自比恒真（旧版本这条用例因此抓不到回归）。
		const snap1 = [...renderToSnapshot(tui, 80, 24)];
		const snap2 = renderToSnapshot(tui, 80, 24);

		expect(snap2).toEqual(snap1);
	});

	it('快照不往 TUI 的 render 缓存里写 reset 序列', () => {
		const { tui } = makeTui();

		// 先拷一份基线：1.6 下缓存命中时 `tui.render()` 返回同一个数组实例，自比恒真，抓不到就地改写。
		const baseline = [...tui.render(80)];
		const snapshot = renderToSnapshot(tui, 80, 24);

		// 正向控制：快照里必须有 reset；没有就说明常量/管线已失效，下面的反向断言毫无意义。
		expect(snapshot.some((l) => l.includes(SEGMENT_RESET))).toBe(true);
		expect(tui.render(80)).toEqual(baseline);
		expect(tui.render(80).some((l) => l.includes(SEGMENT_RESET))).toBe(false);
	});

	it('缓存数组本身未被原地修改（同一引用内容也不变）', () => {
		const { tui } = makeTui();
		// 先渲染一次，让 1.6 的 Container 建立缓存；再取引用做前后对比
		const cached = tui.render(80);
		const snapshotBefore = [...cached];

		renderToSnapshot(tui, 80, 24);

		expect(cached).toEqual(snapshotBefore);
	});

	it('内容变化后快照跟上（幂等不等于冻结）', () => {
		const { tui, panel } = makeTui(['A', 'B']);

		const snap1 = renderToSnapshot(tui, 80, 24);
		panel.lines = [...panel.lines, 'C'];
		const snap2 = renderToSnapshot(tui, 80, 24);

		expect(snap1.join('\n')).not.toContain('C');
		expect(stripAnsi(snap2.join('\n'))).toContain('C');
	});
});
