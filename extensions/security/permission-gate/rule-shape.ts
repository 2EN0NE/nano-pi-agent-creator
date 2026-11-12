/**
 * permission-gate — 规则形状内核（ADR-0099）
 *
 * 回答一个问题：「这条规则覆盖多大范围」。
 *
 * 四档宽度，**放行（grant）与确定性否决（veto）共用同一套词**：
 *   exact        整段文本逐字（空白折叠）—— 等价于现存的 `cmd:<hash>`，老规则零迁移
 *   prefix       前 2 个 token —— 「python3 - 开头就放行」这类诉求（N=1 ≡ verb，N≥3 对长命令无用）
 *   verb-target  动词 + 目标父目录族 —— 等价于现存否决键 `rm|tmp|lit`
 *   verb         仅动词 —— 最粗，危险等级为严重时**禁止**（见 widthAllowed）
 *
 * 为什么不开放自由组合：四档能一句话说清"管多大"，复合式又回到"用户不知道放了什么"；
 * 且 4 档 × 2 方向 × 3 tier 可穷举测试，笛卡尔积测不完（ADR-0099 D2）。
 */

import { createHash } from 'node:crypto';
import { makeCommandKey } from './config.js';
import type { DangerTier } from './config.js';
import { shapeKey, toShape } from './decision-history.js';

export type RuleWidth = 'exact' | 'prefix' | 'verb-target' | 'verb';

/** 全部档位（顺序 = 界面展示顺序：从最窄到最粗） */
export const RULE_WIDTHS: readonly RuleWidth[] = ['exact', 'prefix', 'verb-target', 'verb'];

/** 档位 → 中文名（确认框、结果页、规则面板共用，避免三处各写一套） */
export const WIDTH_CN: Record<RuleWidth, string> = {
	exact: '仅这一条命令',
	prefix: '同前缀（前 2 个词）',
	'verb-target': '同动词 + 同目录族',
	verb: '仅同动词',
};

/** prefix 档取前几个 token（2：既是"子命令 + 子动作"，也不至于退化成 verb） */
const PREFIX_TOKENS = 2;

const tokens = (command: string): string[] => command.trim().split(/\s+/).filter(Boolean);

const hash16 = (text: string): string =>
	createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * 给定宽度 + 命令，算出这一档的匹配键。
 *
 * 键的稳定性决定了规则的"有效期"：同一条命令重复计算必须得到同一个键，
 * 否则规则永远不命中（现存 `cmd:hash` 类规则命中 0 次就是这个教训）。
 */
export function ruleKeyFor(width: RuleWidth, command: string, cwd: string): string {
	switch (width) {
		case 'exact':
			return makeCommandKey(command);
		case 'prefix':
			return `pfx:${hash16(tokens(command).slice(0, PREFIX_TOKENS).join(' '))}`;
		case 'verb-target':
			return shapeKey(toShape(command, cwd));
		case 'verb': {
			const verb = toShape(command, cwd).verb;
			// 解析不出动词时退化成逐字：否则会得到 `verb:` 这种"匹配一切"的键
			return verb ? `verb:${verb}` : makeCommandKey(command);
		}
	}
}

/**
 * 一条规则是否命中给定命令。
 *
 * 判据是「**同宽度下两边的键相等**」，而不是拿命令去比规则里存的 key——
 * key 里编码了宽度，一旦用户改宽度，旧 key 就与新宽度不符（实测踩过：改宽后规则整体失配）。
 * 所以这里用规则**自己的命令**重算，改宽度只改 `width` 一个字段即可。
 */
export function ruleMatches(
	rule: { width: RuleWidth; command: string },
	command: string,
	cwd: string,
): boolean {
	return ruleKeyFor(rule.width, command, cwd) === ruleKeyFor(rule.width, rule.command, cwd);
}

export type WidthCheck = { ok: true } | { ok: false; reason: string };

/**
 * 该危险等级是否允许这么宽的规则。
 *
 * veto 侧调用方不传 tier（否决无上限）；grant 侧必须传，因为
 * `critical` 的 `verb` 级放行与「永久放行 `rm -rf ~`」在语义上不可区分。
 */
export function widthAllowed(tier: DangerTier | null, width: RuleWidth): WidthCheck {
	if (tier !== 'critical' || width !== 'verb') return { ok: true };
	return {
		ok: false,
		reason: '严重级命令不允许「仅同动词」：它等价于放行任意目标的该命令（含 rm -rf ~）',
	};
}

/**
 * 该危险等级**可选**的宽度（确认框与面板共用；顺序从窄到粗）。
 * 被白名单挡下的档位不在这里出现；界面若要"显示但禁用"，用 widthAllowed 逐档判断。
 */
export function widthOptionsFor(tier: DangerTier | null): RuleWidth[] {
	return RULE_WIDTHS.filter((w) => widthAllowed(tier, w).ok);
}

/** 按 `a` 打开时的默认宽度：越危险越窄（决定"不看就回车"的后果） */
export function defaultWidth(tier: DangerTier | null): RuleWidth {
	return tier === 'critical' ? 'exact' : 'verb-target';
}

const normalizedCommand = (command: string): string => command.trim().replace(/\s+/g, ' ');

/**
 * 结果页/详情页的预览：这条规则**会命中**什么、**不受影响**的是什么。
 *
 * 用户抱怨的正是"不知道粒度"，所以这里必须给出可读的两组例子，而不是只显示档位名。
 */
export function describeMatches(
	width: RuleWidth,
	command: string,
	cwd: string,
): { hit: string[]; miss: string[] } {
	const shape = toShape(command, cwd);
	const verb = shape.verb || tokens(command)[0] || '（未识别）';
	const targets = shape.parents.join('、') || '（命令自身目录）';

	switch (width) {
		case 'exact':
			return {
				hit: [normalizedCommand(command)],
				miss: ['同一条命令改动一个参数或路径', '同目录下的其他命令'],
			};
		case 'prefix': {
			const head = tokens(command).slice(0, PREFIX_TOKENS).join(' ');
			return {
				hit: [`${head} …（同前缀的任意后续参数）`],
				miss: [`前缀不是「${head}」的命令`],
			};
		}
		case 'verb-target':
			return {
				hit: [`${verb} 在 ${targets} 下的任意目标`],
				miss: [`${verb} 落在其他目录（如 src、~）`, `${verb} 之外的动词（如 mv、cp）`],
			};
		case 'verb':
			return {
				hit: [`任意 ${verb} 命令（含其他目标与参数）`],
				miss: ['其他动词的命令'],
			};
	}
}
