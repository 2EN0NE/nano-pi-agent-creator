/**
 * 详情指路（ADR-0124 D8）。
 *
 * widget 不做可交互详情，只把「去哪看逐项 diff」告诉用户；命令是否存在由
 * index.ts 探测一次后缓存在 state，render 只读缓存，不每帧调 `pi.getCommands()`。
 */
export const DETAIL_HINT = '详情 /context injections';

/** `true` 才提示；`false` / 未探测（null）都不提示，也不提示安装。 */
export function detailHint(hasContextCommand: boolean | null): string {
	return hasContextCommand === true ? DETAIL_HINT : '';
}
