import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { formatTokens, type CompositionSnapshot } from '../composition.js';
import { srcLabel, sortGroups, makeUsageColor } from '../utils.js';
import { state, getUsageRatio } from '../state.js';

/**
 * 「这笔钱已含在 `Context ~k` 内」的从属标记（ADR-0124 D7）。
 *
 * `sections.skills` 本就计入 Context 合计，Skills 列报它属于**子集**视图，
 * 不参与任何加总；标记必须跟着数字一起出现，否则读者会把两列相加。
 */
export const SKILLS_SUBSET_MARK = '\u2282';

/**
 * 技能清单 section 的成本；拿不到结构、没有该 section、或该 section 已被整段接管
 * 替换掉时为 null（不猜 0）。
 */
function skillsSectionTokens(comp: CompositionSnapshot | null): number | null {
	if (!comp || !comp.available) return null;
	// 整段接管（opaque）且 `skills` 定位不到 = 它不在这次请求里：Context 列此时报的是
	// 请求文本自身（`F*`）、展开视图会把该段标成 `(已被替换)`。再在 Skills 列宣布
	// 「~k⊂ 已含在 Context 列」就是同一帧内两个互斥结论，而这个标记的全部意义正是
	// 「这笔钱确实在 Context 里」（ADR-0124 D7）。
	if (comp.forced === 'opaque' && comp.droppedSections.includes('skills')) return null;
	const section = comp.sections.find((s) => s.name === 'skills');
	return section ? section.tokens : null;
}

/**
 * Skills 列的标题/折叠单元格：`Skills 12/45 ~1.2k⊂`。
 *
 * 量的是**技能清单文本**（`sections.skills`），不是技能正文——正文按需加载，
 * 不进 system prompt。
 */
export function skillsHeaderLabel(
	xmlSkillCount: number,
	fsSkillCount: number,
	comp: CompositionSnapshot | null,
): string {
	return skillsLabelFrom(xmlSkillCount, fsSkillCount, skillsSectionTokens(comp));
}

/**
 * 同一个标签的「已算好成本」形态：`tokens === null` 时只报个数。
 *
 * 拆出这一层是为了让「标题」与「释义行是否出现」共用**一次**取值——两处分别调用
 * `skillsSectionTokens` 的话，口径一旦分叉就会出现「有 `⊂` 没释义」或「有释义没 `⊂`」。
 */
function skillsLabelFrom(
	xmlSkillCount: number,
	fsSkillCount: number,
	tokens: number | null,
): string {
	const cost = tokens === null ? '' : ` ${formatTokens(tokens)}${SKILLS_SUBSET_MARK}`;
	return `Skills ${xmlSkillCount}/${fsSkillCount}${cost}`;
}

/** 展开视图里给从属标记的释义行（折叠行宽度不够，只在这里出现）。 */
function skillsSubsetLegend(): string {
	return `${SKILLS_SUBSET_MARK} = 已含在 Context 列`;
}

/** Build the Skills column lines for the widget. */
export function buildSkillsLines(ctx: ExtensionContext): string[] {
	const t = ctx.ui.theme;
	const lines: string[] = [];

	if (state.loadedSkills) {
		const tokens = skillsSectionTokens(state.composition);
		lines.push(
			t.fg(
				'accent',
				t.bold(skillsLabelFrom(state.xmlSkillCount, state.fsSkillCount, tokens)),
			),
		);
		if (tokens !== null) {
			lines.push(t.fg('dim', `  ${skillsSubsetLegend()}`));
		}

		// Recent skills queue
		if (state.recentSkillNames.length > 0) {
			const queueItems = state.recentSkillNames.map((n, idx) => {
				const color = makeUsageColor(getUsageRatio(n));
				const prefix = idx === 0 ? t.fg('accent', '\u25B6') : '';
				return `${prefix}${color(n)}`;
			});
			lines.push(queueItems.join(t.fg('borderMuted', ' | ')));
		}

		// Group by source
		const groups = new Map<string, string[]>();
		for (const s of state.loadedSkills) {
			const label = srcLabel(s.sourceInfo?.source, (s.sourceInfo as any)?.scope);
			if (!groups.has(label)) groups.set(label, []);
			groups.get(label)!.push(s.name);
		}

		for (const [src, names] of sortGroups(groups)) {
			const unique = [...new Set(names)];
			unique.sort(
				(a, b) =>
					(state.skillUsageCounts.get(b) ?? 0) - (state.skillUsageCounts.get(a) ?? 0),
			);
			lines.push(
				`  ${t.fg('dim', src + '/')} ${t.fg('success', '\u2713')} ${unique.map((n) => makeUsageColor(getUsageRatio(n))(n)).join(', ')}`,
			);
		}
	} else {
		lines.push(t.fg('accent', t.bold('Skills 0')));
		lines.push(t.fg('dim', '(loading...)'));
	}

	return lines;
}
