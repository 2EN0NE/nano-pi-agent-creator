import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import {
	getKeybindings,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
} from '@earendil-works/pi-tui';
import { bottomBorder, topBorder } from './helpers.js';

export type HelpCommand = { usage: string; description: string; draft?: string };

/**
 * 缺参命令只回填可继续编辑的前缀（ADR-0139 D6）：`/org wake <成员名>` → `/org wake `。
 * 有 `draft` 的按声明走，避免把必填项当成已给。
 */
export function draftFromUsage(usage: string): string {
	const at = usage.search(/[<[]/);
	return at <= 0 ? usage : usage.slice(0, at).trimEnd() + ' ';
}
/**
 * F1 不可用 / 无法确认 / 键位冲突时的静态提示（ADR-0139 D6、SPEC-0003 C6）：
 * 不显示 `F1 帮助`，改为告诉用户另一条可用的路。
 */
export const HELP_UNAVAILABLE_HINT = '面板内帮助不可用；返回主输入栏后可用 / 查找命令';

/**
 * `F1` 能不能当帮助键：只要没有任何动作把 `f1` 绑走，就认为**键位无冲突**
 * （ADR-0139 D6 / SPEC-0003 C6 的「无冲突」条件）。终端是否真的把 F1 送达仍是
 * 环境事实——`input: true` 的面板用本函数显式声明，不再依赖 helper 的默认值。
 *
 * 传面板拿到的会话键位（`custom(tui, theme, keybindings, done)` 的第 3 个形参）而不是
 * 进程全局表：全局实例在运行期改键位后可能过期，且从未被设置时会退回只含 `tui.*`
 * 的默认表（不含 `app.*` 动作），漏判用户把 `app.*` 绑到 `f1` 的冲突。
 */
export type HelpKeybindings = {
	getResolvedBindings(): Record<string, string | readonly string[] | undefined>;
};

export function f1HelpAvailable(keybindings?: HelpKeybindings): boolean {
	const bindings = (keybindings ?? getKeybindings()).getResolvedBindings();
	return !Object.values(bindings).flat().includes('f1');
}

/**
 * 命令表 → 文本帮助的唯一排版（ADR-0139 D6「面板 `?` 与文本帮助同源」）。
 *
 * 每个插件的 `commands.ts` / `command-help.ts` 只声明命令表，别再各抄一份
 * 「`## 标题` + `- \`usage\` 描述` + 空行 + 键位行」——抄十份必然出现空行/缩进口径漂移。
 */
export function renderHelpText(
	title: string,
	commands: readonly HelpCommand[],
	keys?: string,
): string {
	const lines = [`## ${title}`];
	for (const command of commands) lines.push(`- \`${command.usage}\` ${command.description}`);
	if (keys) lines.push('', keys);
	return lines.join('\n');
}

/** 面板被帮助层包起来的形态：转发 render / 输入 / 焦点，并额外暴露 `?` 帮助入口。 */
export type HelpWrappedComponent = Component & {
	handleInput(data: string): void;
	focused?: boolean;
	capturesViewportInput?: boolean;
	dispose?: () => void;
};

/**
 * 两种最常见的 footer 行号口径（ADR-0139 D2）：
 * 面板有底框时提示放在底框上一行，没有底框时就是最后一行。
 * 其余面板自行返回行号（固定行/PANEL_ROWS 之类），不要在这里猜。
 */
export const footerAboveBottomBorder = (lines: readonly string[]): number =>
	Math.max(0, lines.length - 2);

/** 面板没有底框：footer 就是最后一行 */
export const footerLastLine = (lines: readonly string[]): number => Math.max(0, lines.length - 1);

type HelpOptions = {
	commands: readonly HelpCommand[];
	bind?: (command: HelpCommand) => HelpCommand;
	input?: boolean;
	/**
	 * 仅在**确认** Pi 能收到 F1 且无键位冲突时为 `true`。`false` 与未表态同义：
	 * → footer 显示 {@link HELP_UNAVAILABLE_HINT} 静态提示，F1 交回面板（ADR-0139 D6 /
	 * SPEC-0003 C6「未知不得宣称 F1 可用」）。传入面板必须自己核对过键位无冲突。
	 */
	inputHelpAvailable?: boolean;
	/** 输入态（过滤、改名等）时让出 `?`，避免抢占文字输入 */
	canOpenWhen?: () => boolean;
	rows: () => number;
	refresh: () => void;
	accent: (text: string) => string;
	ui: Pick<ExtensionUIContext, 'getEditorText' | 'setEditorText' | 'confirm'>;
	close: () => void;
	title?: string;
	/** 与面板 footer 同色，避免提示看起来像另一种样式 */
	hintStyle?: (text: string) => string;
	footer?: (lines: readonly string[]) => number;
	visibility?: (visible: boolean) => void;
	/**
	 * 回填前的最后一次拦截：面板内持有**未提交**内容（如 `/answer` 已填的答案）时，
	 * 回填必然关面板并丢弃它们，需要用户先说一声。返回 `false` = 取消回填，面板原样留着。
	 * 只负责「问」，不负责恢复；抛错按快速失败处理（不吞）。
	 */
	beforeFill?: () => Promise<boolean>;
};

export function withPluginHelp(
	panel: Component & { focused?: boolean; dispose?: () => void },
	options: HelpOptions,
): HelpWrappedComponent {
	let open = false;
	let selected = 0;
	let confirming = false;
	let disposed = false;
	const { commands, ui } = options;
	/** 帮助能力本身是否可用（与「输入态临时让位」是两件事） */
	const helpReachable = () => !options.input || options.inputHelpAvailable === true;
	const canOpen = () => helpReachable() && (options.canOpenWhen?.() ?? true);
	/**
	 * footer 上的帮助提示：能力可用给快捷键；输入态「未表态/不可用」给静态替代路径；
	 * 输入态临时让位（`canOpenWhen` 为假）不给提示，避免把临时态说成不可用。
	 */
	const hintLabel = (): string | undefined => {
		if (!helpReachable()) return options.input ? HELP_UNAVAILABLE_HINT : undefined;
		if (!canOpen()) return undefined;
		return options.input ? 'F1 帮助' : '? 帮助';
	};
	async function fill(command: HelpCommand) {
		const draft = ui.getEditorText();
		confirming = true;
		try {
			if (draft && !(await ui.confirm('替换主输入草稿？', '只回填命令，不执行。'))) return;
			if (options.beforeFill && !(await options.beforeFill())) return;
			if (disposed || ui.getEditorText() !== draft) return;
			options.close();
			ui.setEditorText(command.draft ?? draftFromUsage(command.usage));
		} finally {
			confirming = false;
			if (!disposed) options.refresh();
		}
	}
	return {
		get capturesViewportInput() {
			return open || panel.capturesViewportInput;
		},
		get focused() {
			return panel.focused ?? false;
		},
		set focused(value: boolean) {
			panel.focused = value;
		},
		invalidate: () => panel.invalidate(),
		dispose() {
			disposed = true;
			panel.dispose?.();
		},
		render(width: number): string[] {
			const base = open ? [] : panel.render(width);
			if (!open) {
				const label = hintLabel();
				if (!label) return [...base];
				const hint = options.hintStyle?.(label) ?? label;
				const sep = options.hintStyle?.(' · ') ?? ' · ';
				const footer = options.footer?.(base) ?? footerAboveBottomBorder(base);
				return base.map((line, i) => {
					if (i !== footer) return line;
					// 面板可能把行补到整宽（trailing 空白），测量时去掉尾随空白，否则会误判「放不下」
					const footerLine = line.trimStart();
					const footerWidth = visibleWidth(footerLine.trimEnd());
					const hintWidth = 1 + visibleWidth(hint) + visibleWidth(sep);
					// 拼接用 trimEnd 后的正文：面板常把行补满到整宽（`Container` 的 `Text` 子项），
					// 用未 trim 的行会让拼接结果超宽，`truncateToWidth` 把尾随空白换成 `…` ——
					// 用户看到行尾莫名多出一个省略号。
					const footerBody = footerLine.trimEnd();
					if (hintWidth + footerWidth <= width)
						return truncateToWidth(` ${hint}${sep}${footerBody}`, width);
					// 放不下时**先裁提示、必要时整条丢弃**：footer 自己的键位（`Esc 关闭` 这类退出键）
					// 必须完整，所以牺牲的是提示而不是它。剩余空间不足 8 列时提示根本没意义，整条不画
					// （窄屏 + 静态替代提示时最容易落到这一支）。
					const keep = width - footerWidth - 4;
					if (keep < 8) return line;
					return truncateToWidth(
						` ${truncateToWidth(hint, keep, '…')}${sep}${footerBody}`,
						width,
					);
				});
			}
			// 面板占 rows 的一整块会顶掉标题：留 6 行给面板外的输入区与边距。
			const height = Math.max(5, Math.min(commands.length + 4, options.rows() - 6));
			const count = height - 4;
			const first = Math.max(0, selected - count + 1);
			return [
				topBorder(`── ${options.title ?? 'Plugin'} · 帮助 `, width),
				...Array.from({ length: count }, (_, i) => {
					const item = commands[first + i];
					const row = item && (options.bind?.(item) ?? item);
					return !row
						? ''
						: first + i === selected
							? options.accent(` > ${row.usage}`)
							: `   ${row.usage}`;
				}),
				` ${commands[selected]?.description ?? ''}`,
				' Esc 返回 · Enter 回填 · ↑↓ 选择',
				bottomBorder(width),
			].map((line) => truncateToWidth(line, width));
		},
		handleInput(data: string) {
			if (confirming) return;
			if (!open) {
				if (!canOpen() || !matchesKey(data, options.input ? Key.f1 : '?')) {
					panel.handleInput?.(data);
					return;
				}
				open = true;
				options.visibility?.(false);
			} else if (matchesKey(data, Key.escape)) {
				open = false;
				options.visibility?.(true);
			} else if (matchesKey(data, Key.up)) selected = Math.max(0, selected - 1);
			else if (matchesKey(data, Key.down))
				selected = Math.min(commands.length - 1, selected + 1);
			else if (matchesKey(data, Key.enter) && commands[selected])
				void fill(options.bind?.(commands[selected]) ?? commands[selected]);
			options.refresh();
		},
	};
}
