export const REVIEW_LOOP_START_TIMEOUT_MS = 15000;
export const REVIEW_LOOP_START_POLL_MS = 50;

/** 提示词发送前等待会话真正空闲：需要稳定一小段窗口，避开 agent_settled 派发期（isIdle 瞬时为真但 prompt 会被延后/吞掉）。 */
export const REVIEW_SESSION_IDLE_STABLE_MS = 100;
export const REVIEW_SESSION_IDLE_POLL_MS = 50;
export const REVIEW_SESSION_IDLE_TIMEOUT_MS = 600_000;
/** 发送后确认提示词（user 消息）落盘的时间预算 */
export const REVIEW_PROMPT_LAND_TIMEOUT_MS = 2000;
/** 提示词发送尝试次数（首发送 + 一次重试） */
export const REVIEW_PROMPT_SEND_ATTEMPTS = 2;
/** 循环收尾遇到会话忙时的等待上限（等会话空闲再返回主分支） */
export const REVIEW_LANDING_IDLE_TIMEOUT_MS = 60_000;
/** 落点遇到忙时的宽限期：超过后判定为旁支上的压缩/自动续跑，abort 后再返回主线 */
export const REVIEW_LANDING_BUSY_GRACE_MS = 800;

/**
 * 同分支模型报错（`stopReason=error`）后的默认退避冷却序列（ms）：
 * 覆盖上游代理熔断窗口，2 次仍失败才放弃原旁支回主线。
 */
export const REVIEW_ERROR_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000];

/**
 * 读取生效的错误退避冷却序列。
 * 仅测试可通过 `PI_REVIEW_ERROR_RETRY_DELAYS_MS` 覆写（如 `"50,100"` / `"0,0"` / `"off"`）；
 * 未设置或格式非法时一律回落默认 `[30_000, 60_000]`。
 */
export function resolveErrorRetryDelaysMs(): readonly number[] {
	const raw = process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS?.trim();
	if (!raw) return REVIEW_ERROR_RETRY_DELAYS_MS;
	if (raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return [];
	const parts = raw
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	if (parts.length === 0) return REVIEW_ERROR_RETRY_DELAYS_MS;
	const parsed: number[] = [];
	for (const part of parts) {
		const ms = Number(part);
		if (!Number.isFinite(ms) || ms < 0) return REVIEW_ERROR_RETRY_DELAYS_MS;
		parsed.push(Math.floor(ms));
	}
	return parsed;
}
