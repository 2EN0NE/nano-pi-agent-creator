import {
	foregroundAnsi,
	mixColors,
	parseColor,
	type TerminalColorMode,
} from '@earendil-works/pi-tui';

export type ModelTakeover =
	| '模型接管'
	| '总控禁用或不可读取'
	| '本地关闭'
	| '仅记录'
	| '降级：派活链路缺工具'
	| '未选择判定模型'
	| '模型不可用'
	| '状态不可读取'
	| '检查模型中';
let palette: ReturnType<typeof parseColor>[] | undefined;

export function modelTakeoverLabel(
	status: ModelTakeover,
	elapsed: number,
	mode?: TerminalColorMode,
) {
	if (status !== '模型接管' || !mode || process.env.NO_COLOR !== undefined) return status;
	const colors = (palette ??= ['#4d9abf', '#83ccd2', '#f1be57', '#f09082'].map(parseColor));
	return (
		Array.from(status, (char, i) => {
			const position = (((i / 3 - elapsed / 700) % 4) + 4) % 4;
			const band = Math.floor(position);
			return (
				foregroundAnsi(
					mixColors(colors[band], colors[(band + 1) % 4], position - band, 'srgb'),
					mode,
				) + char
			);
		}).join('') + '\x1b[39m'
	);
}

/** Checks availability (never calls the model), only for the lifetime of the owning view. */
export function animateModelTakeover(refresh: () => void) {
	let timer: ReturnType<typeof setInterval> | undefined;
	const stop = () => {
		clearInterval(timer);
		timer = undefined;
	};
	return {
		set(active: boolean) {
			if (!active || process.env.NO_COLOR !== undefined) stop();
			else if (!timer) {
				timer = setInterval(refresh, 80);
				timer.unref?.();
			}
		},
		stop,
	};
}

/**
 * 轮询「模型是否真的在接管」（只查可用性，不调用模型）。
 *
 * 失败模式：`read()` 抛错 = **状态读不到**（配置/清单不可读），与「模型不可用」是两件事
 * （ADR-0140 D4 要求用文字区分原因）。这里是 500ms 轮询的边界：不能把异常抛回定时器，
 * 故返回 `状态不可读取` 这一边界安全结果，并把原始错误交给 `onError` 让消费方留痕。
 *
 * `onError` 只在**可读 → 不可读**的迁移上报一次：定时器 500ms 一跳，持续不可读（配置被删、
 * 清单损坏）若每跳都报，一个面板开着就能把同期日志埋掉。恢复可读后再失败会重新上报一次。
 */
export function watchModelTakeover(
	read: () => Promise<ModelTakeover>,
	refresh: () => void,
	onError?: (error: unknown) => void,
) {
	let status: ModelTakeover = '检查模型中';
	let checking = false;
	let alive = true;
	let lastReadFailed = false;
	async function update() {
		if (checking) return;
		checking = true;
		try {
			let value: ModelTakeover;
			try {
				value = await read();
				lastReadFailed = false;
			} catch (error) {
				if (!lastReadFailed) onError?.(error);
				lastReadFailed = true;
				value = '状态不可读取';
			}
			if (alive && value !== status) {
				status = value;
				refresh();
			}
		} finally {
			checking = false;
		}
	}
	const poll = setInterval(() => void update(), 500);
	poll.unref?.();
	void update();
	return {
		get: () => status,
		dispose() {
			alive = false;
			clearInterval(poll);
		},
	};
}
