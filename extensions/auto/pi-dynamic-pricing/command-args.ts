import { DEFAULT_WINDOWS, type RuleSpec } from './rules.js';

export type PricingCommand =
	| { kind: 'help' }
	| { kind: 'toggle'; id: string }
	| { kind: 'delete'; id: string }
	| { kind: 'edit'; id: string; field: string; value: string }
	| { kind: 'add'; rule: RuleSpec }
	| { kind: 'error'; message: string };

/** `?` 面板帮助与 `/pricing help` 的唯一来源：只列真实可执行的 `/pricing` 命令。 */
export const PRICING_HELP_COMMANDS: readonly { usage: string; description: string }[] = [
	{ usage: '/pricing', description: '打开动态定价面板；非 TUI 环境显示当前判定与规则报告' },
	{ usage: '/pricing help', description: '显示 /pricing 命令帮助' },
	{ usage: '/pricing toggle <id>', description: '启用 / 停用指定规则（内置规则也可切启停）' },
	{
		usage: '/pricing edit <id> <factor|model|provider|from|to> <value>',
		description: '修改自定义规则字段（内置规则只能停用，不能改）',
	},
	{
		usage: '/pricing add <id> <always|time-window|date-range> <modelRegex> <factor> [from to]',
		description: '新增自定义规则（date-range 需 from 与 to）',
	},
	{ usage: '/pricing delete <id>', description: '删除自定义规则（需确认，无人值守视为取消）' },
];

export const PRICING_COMMAND_HELP = PRICING_HELP_COMMANDS.map(
	(command) => `${command.usage} — ${command.description}`,
).join('\n');

/**
 * 命令行风格分词：单引号内按字面保留（含反斜杠）；双引号与裸词只转义「引号 / 空白 / 反斜杠」本身，
 * 其余 `\x`（如正则的 `\b` / `\.` / `\d`）原样保留。用于时间字段等含空格的参数与 model/provider 正则。
 */
export function tokenizeArgs(input: string): string[] | null {
	const tokens: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	let started = false;
	const isEscapable = (ch: string): boolean =>
		ch === '\\' || ch === '"' || ch === "'" || /\s/.test(ch);

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
				continue;
			}
			current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '\\' && next !== undefined && isEscapable(next)) {
				current += next;
				i += 1;
				continue;
			}
			if (ch === '"') {
				quote = null;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			started = true;
			continue;
		}
		if (ch === '\\' && next !== undefined && isEscapable(next)) {
			current += next;
			i += 1;
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) {
				tokens.push(current);
				current = '';
				started = false;
			}
			continue;
		}
		current += ch;
		started = true;
	}

	if (quote) return null;
	if (started) tokens.push(current);
	return tokens;
}

export function parsePricingArgs(raw: string): PricingCommand {
	const tokens = tokenizeArgs(raw);
	if (tokens === null) {
		return { kind: 'error', message: `引号未闭合\n${PRICING_COMMAND_HELP}` };
	}
	if (tokens.length === 0) return { kind: 'help' };
	const [verb, ...rest] = tokens;
	switch (verb) {
		case 'help':
			return { kind: 'help' };
		case 'toggle':
			if (rest.length !== 1) return { kind: 'error', message: '用法：/pricing toggle <id>' };
			return { kind: 'toggle', id: rest[0]! };
		case 'delete':
			if (rest.length !== 1) return { kind: 'error', message: '用法：/pricing delete <id>' };
			return { kind: 'delete', id: rest[0]! };
		case 'edit': {
			if (rest.length < 3) {
				return {
					kind: 'error',
					message: '用法：/pricing edit <id> <factor|model|provider|from|to> <value>',
				};
			}
			const [id, field, ...valueParts] = rest;
			return {
				kind: 'edit',
				id: id!,
				field: field!,
				value: valueParts.join(' '),
			};
		}
		case 'add': {
			if (rest.length < 4) {
				return {
					kind: 'error',
					message:
						'用法：/pricing add <id> <always|time-window|date-range> <modelRegex> <factor> [from to]',
				};
			}
			const [id, kind, model, factorRaw, ...extra] = rest;
			const factor = Number(factorRaw);
			if (!Number.isFinite(factor)) {
				return { kind: 'error', message: 'factor 必须是数字' };
			}
			if (kind === 'always') {
				if (extra.length > 0) {
					return { kind: 'error', message: 'always 规则不接受 from/to' };
				}
				return {
					kind: 'add',
					rule: { id: id!, kind: 'always', match: { model: model! }, factor },
				};
			}
			if (kind === 'time-window') {
				if (extra.length > 0) {
					return { kind: 'error', message: 'time-window 规则不接受 from/to' };
				}
				return {
					kind: 'add',
					rule: {
						id: id!,
						kind: 'time-window',
						match: { model: model! },
						factor,
						windows: DEFAULT_WINDOWS,
						weekdays: [1, 2, 3, 4, 5],
						holidays: 'cn-fixed',
					},
				};
			}
			if (kind === 'date-range') {
				if (extra.length !== 2) {
					return {
						kind: 'error',
						message: 'date-range 需要 from 与 to（含空格的时间请用引号包住）',
					};
				}
				return {
					kind: 'add',
					rule: {
						id: id!,
						kind: 'date-range',
						match: { model: model! },
						factor,
						from: extra[0]!,
						to: extra[1]!,
					},
				};
			}
			return {
				kind: 'error',
				message: `未知规则类型：${String(kind)}（支持 always / time-window / date-range）`,
			};
		}
		default:
			return {
				kind: 'error',
				message: `未知子命令：${String(verb)}\n${PRICING_COMMAND_HELP}`,
			};
	}
}
