/**
 * 「会话没有名字」判定的唯一来源（pi-rewind）。
 *
 * 这个字面量出现在两个位置，且**两处语义不同**：
 *   1. **显示**：空标题渲染成 `未命名会话`（`normalizeTitle`）。
 *   2. **判读**：manifest 的 `firstUserMessage` 为空 = 该会话没有首条消息（`isUntitledTitle`），
 *      `/checkpoint` 据此跳过它，不让空会话以「孤儿存储」回流进列表。
 *
 * 判读为什么**必须**同时认显示字面量：`commands/checkpoint-storage.ts` 写 manifest 时用的是
 * `normalizeTitle(...)`，即**显示字面量直接落盘**（空标题在磁盘上就是 `未命名会话`）。所以：
 *   - **manifest 路径**：必须认「空串 ∪ 当前字面量 ∪ 历史字面量」。少认当前字面量 → 新写出的
 *     空会话会重新以孤儿存储出现在列表里；少认历史字面量 → 升级后旧磁盘数据被判成有名字。
 *   - **live session 路径**：`firstMessage` 是原始首条消息，**不得**拿显示字面量当哨兵
 *     （真实用户首条消息恰好等于该字面量时应照常算有名字）。
 *
 * 改文案时的唯一动作：把旧字面量追加进 {@link LEGACY_UNTITLED_TITLES}，不要删任何一项。
 *
 * 本模块刻意不 import 任何东西：`commands/*`（`checkpoint-storage` / `checkpoint-selector-helpers`）
 * 与根目录的 `index-helpers` 都从这里取，避免三份拷贝再次漂移、也避免成环。
 */

/** 当前显示字面量（只用于显示与「新写出的空标题」判读）。 */
export const UNTITLED_TITLE = '未命名会话';

/** 已落盘的旧字面量（墓碑式常量：读过旧 manifest 就必须一直认它）。 */
export const LEGACY_UNTITLED_TITLES: readonly string[] = ['Untitled session'];

function collapse(input: string | undefined): string {
	return input?.replace(/\s+/g, ' ').trim() ?? '';
}

/** 显示用：空标题 → {@link UNTITLED_TITLE}，其余原样（含旧字面量，不偷偷改写用户可见文案）。 */
export function normalizeTitle(input: string | undefined): string {
	const collapsed = collapse(input);
	return collapsed.length > 0 ? collapsed : UNTITLED_TITLE;
}

/** 判读用：空串 / 当前字面量 / 旧字面量都算「没有首条消息」。 */
export function isUntitledTitle(input: string | undefined): boolean {
	const collapsed = collapse(input);
	return (
		collapsed.length === 0 ||
		collapsed === UNTITLED_TITLE ||
		LEGACY_UNTITLED_TITLES.includes(collapsed)
	);
}
