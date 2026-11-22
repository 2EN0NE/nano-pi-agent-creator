/**
 * scripts/lib/status-token.ts — 文档门禁（ADR / SPEC）共用的「状态行」判据
 *
 * 为什么要共用：两个门禁都对 `- 状态：<词>` 做白名单校验，**词表不同**（ADR / SPEC）但**形状相同**。
 * 判据抄两份必然漂移：2026-11 实测 SPEC 侧只放行「尾随括注 + 整行结束」，于是照 ADR 习惯写的
 * `active — 说明` / `accepted（2026-09）；决策 2 已被 ADR-0033 取代` 在 ADR 门禁通过、在 SPEC 门禁
 * 被判非法（同一个仓库里同一种写法一过一红）。
 *
 * 统一后的形状：
 *   可选 `**` 粗体包裹 → 白名单词 → **其后不得紧跟 ASCII 字母数字**（`accepted2` / `acceptedfoo`
 *   不是合法词）→ 其余任意说明放行（括注 / `；` 补充 / 日期）。
 *   放宽尾部是必要的：存量 ADR 大量使用 `accepted（2026-09）；决策 N 已被 ADR-00XX 取代` 这类写法。
 *
 * @param vocabulary 白名单词的正则片段，由调用方给（如 `proposed|accepted|…`）。含反斜杠时
 *   在模板字符串里要写双反斜杠（`superseded by ADR-\\d{4}`）。
 */
export function statusPattern(vocabulary: string): RegExp {
	return new RegExp(`^\\**(?:${vocabulary})\\**(?![A-Za-z0-9])`);
}
