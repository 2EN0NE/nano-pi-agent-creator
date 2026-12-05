/**
 * pi-tui-helpers 模型接管动效的生命周期契约（SPEC-0003 C7）
 *
 * 面板内帮助打开时会 `visibility(false)` 暂停接管状态；这里锁住两个前提：
 * ① `watchModelTakeover().dispose()` 是**终止性**的（之后 `get()` 冻结在最后值），
 *    想恢复轮询只能重建实例——org 因此在 `visibility(true)` 时重建监视器；
 * ② `animateModelTakeover().stop()` 是可恢复的（下一次 `set(true)` 重新起定时器）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	animateModelTakeover,
	watchModelTakeover,
} from '../../../extensions/meta/pi-tui-helpers/model-takeover.js';

afterEach(() => {
	vi.useRealTimers();
	delete process.env.NO_COLOR;
});

describe('watchModelTakeover：dispose 后必须重建', () => {
	it('dispose 之后不再读新状态（get 冻结）', async () => {
		vi.useFakeTimers();
		let status: '检查模型中' | '模型接管' = '检查模型中';
		const monitor = watchModelTakeover(
			async () => status,
			() => {},
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(monitor.get()).toBe('检查模型中');

		monitor.dispose();
		status = '模型接管';
		await vi.advanceTimersByTimeAsync(2000);
		expect(monitor.get()).toBe('检查模型中');

		// 重建实例才能恢复轮询
		const rebuilt = watchModelTakeover(
			async () => status,
			() => {},
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(rebuilt.get()).toBe('模型接管');
		rebuilt.dispose();
	});
});

describe('watchModelTakeover：读不到状态 ≠ 模型不可用', () => {
	it('read 抛错时给「状态不可读取」并把错误交给 onError（ADR-0140 D4）', async () => {
		vi.useFakeTimers();
		const onError = vi.fn();
		const monitor = watchModelTakeover(
			async () => {
				throw new Error('配置不可读');
			},
			() => {},
			onError,
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(monitor.get()).toBe('状态不可读取');
		expect(onError).toHaveBeenCalledOnce();
		expect((onError.mock.calls[0]?.[0] as Error).message).toBe('配置不可读');
		monitor.dispose();
	});

	it('持续不可读只上报一次（500ms 轮询不刷日志），恢复后再失败重新上报', async () => {
		vi.useFakeTimers();
		const onError = vi.fn();
		let broken = true;
		const monitor = watchModelTakeover(
			async () => {
				if (broken) throw new Error('配置不可读');
				return '模型接管' as const;
			},
			() => {},
			onError,
		);
		// 构造即读一次 + 5 跳（2.5s）持续失败：只允许一条
		await vi.advanceTimersByTimeAsync(2500);
		expect(onError).toHaveBeenCalledOnce();
		expect(monitor.get()).toBe('状态不可读取');

		// 恢复可读 → 再坏一次：重新上报（迁移去重，不是永久静音）
		broken = false;
		await vi.advanceTimersByTimeAsync(600);
		expect(monitor.get()).toBe('模型接管');
		broken = true;
		await vi.advanceTimersByTimeAsync(600);
		expect(onError).toHaveBeenCalledTimes(2);
		monitor.dispose();
	});
});

describe('animateModelTakeover：stop 后可重新拉起', () => {
	it('stop 之后 set(true) 重新起定时器，set(false) 停止', () => {
		vi.useFakeTimers();
		const refresh = vi.fn();
		const animation = animateModelTakeover(refresh);
		animation.set(true);
		vi.advanceTimersByTime(240);
		expect(refresh.mock.calls.length).toBeGreaterThan(0);

		animation.stop();
		const after = refresh.mock.calls.length;
		vi.advanceTimersByTime(240);
		expect(refresh.mock.calls.length).toBe(after);

		animation.set(true);
		vi.advanceTimersByTime(240);
		expect(refresh.mock.calls.length).toBeGreaterThan(after);

		animation.set(false);
		const paused = refresh.mock.calls.length;
		vi.advanceTimersByTime(240);
		expect(refresh.mock.calls.length).toBe(paused);
	});
});
