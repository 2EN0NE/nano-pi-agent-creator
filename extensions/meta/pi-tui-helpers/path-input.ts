/**
 * @zenone/pi-tui-helpers / path-input — 带终端式路径补全的单行输入
 *
 * 为什么在共享包里：路径输入是通用能力（ADR-0074 D2：`src/tui` 收为本地包 `@zenone/pi-tui-helpers`）。
 *
 * 补全**不自己实现**：直接用 pi-tui 自带的 `CombinedAutocompleteProvider`（主输入框用的就是它）。
 * 它已经处理了相对/绝对路径、`~/`、目录优先、符号链接目录识别。普通路径补全一律按目录 `readdir`
 * （非 git 目录、笔记库同样可用）。引擎的 `fd` 跨目录模糊搜只服务 `@` 前缀的文件附件补全，
 * 而本组件把整个输入框当成一条路径（`@` 是字面字符），因此不暴露 `fdPath`。
 *
 * 三条 pi-tui 能力约束（不是设计偏好）：
 *  1. `Input` 不暴露光标位置 → 整个输入框就是一条路径，不做「一行多路径、只补光标那段」；
 *  2. `Input` 不处理 Tab → Tab 在包装层用 `matchesKey(data,'tab')` 抢先拦截（lint 禁按键字面量）；
 *  3. 引擎的 `getSuggestions` 是 async → 候选到达后 `requestRender()`；Tab 若还没拿到候选，
 *     就等这一次刷新再补，用户视角只是「同一帧内补上」。
 *  4. 引擎按「最后一个空格 / CJK 标点之后」切路径前缀，且把 `/x` 这种单段绝对前缀当斜杠命令补全
 *     （产出 `//x/ `）。本组件给引擎的探针串统一加一个**未闭合双引号**，让它走「引号路径」分支：
 *     整串被当成一条路径，空格不再切分；引擎给补全值包的双引号在 `normalizeCompletion` 里剥掉
 *     （整个输入框就是一条路径，引号没有语义）。
 *  5. 值以 `@` 开头时，引擎的 at-prefix 分支（`extractAtPrefix`，只服务 `fd` 模糊搜）会把整串
 *     当成「文件附件」前缀并恒返回空。本组件里 `@` 只是路径的第一个字符，故探针再前置 `./`
 *     把它落到普通路径分支，补全结果再由 `normalizeCompletion` 剥掉这个哨兵。
 *
 * 键位分工固定：`tab` = 补全，`enter` = 确认（不兼任补全，否则无法表达「就要现在这串」）。
 *
 * 两条「长路径友好」能力（都在本组件内，换成任何调用方都自动具备）：
 *  6. **连按加速按段删除**：同一个删除键在 700ms 内连按到第 3 次，就切换成「删一级路径」。
 *     关键实现细节：删除**始终交给 `Input.handleInput` 逐次执行**（它自己维护光标位置），
 *     本组件只决定「发几次」。这样光标在中间时也天然正确；若检测到这次删除不是尾部删除
 *     （说明光标不在末尾），立刻退回单字符语义，绝不按整串猜段边界。
 *  7. **会话内记住路径**（`PathHistory`）：默认值顺序 = 本屏已有值 → 本会话确认过的路径 → `cwd/`；
 *     确认后自动记住。存储实现由调用方注入（进程内 / 会话 entry 均可），组件只管读写。
 */

import os from 'node:os';
import path, { basename } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
	CombinedAutocompleteProvider,
	Input,
	matchesKey,
	truncateToWidth,
	type AutocompleteItem,
	type Component,
} from '@earendil-works/pi-tui';
import { bottomBorder, topBorder } from './helpers.js';

/**
 * 只声明我们真正用到的主题能力（结构类型）。
 * `Theme` 由 pi-coding-agent 的 theme 模块导出、不在 pi-tui 里，故此处不 import 它。
 */
export interface PathInputTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** 控制字符（含 ESC）：`Input.handleInput` 会把它们当按键/粘贴标记解析，不能回放 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 候选清单一次最多显示几行（行数恒定，避免 fullscreen 下的高度抖动） */
export const MAX_VISIBLE_CANDIDATES = 8;

/** 连按判定窗口：相邻两次删除键的间隔超过它就算「重新开始」，退回单字符删除 */
export const REPEAT_WINDOW_MS = 700;
/** 连续第几次删除开始加速（第 3 次 = 用户明显在按住/连按） */
export const ACCELERATE_AFTER = 3;
/** 一次加速最多连发多少次删除（防止异常输入把循环拖死） */
const MAX_SEGMENT_STEPS = 512;
/**
 * 待删的这一节 ≤ 5 个字符时不加速：段太短，按段删和按字符删差别不大，
 * 反而让人「按了一下怎么跳了一截」。短节仍走单字符删除。
 */
const MIN_SEGMENT_CHARS_TO_ACCELERATE = 5;
/** 加速态下的节流：按住不动时最多每 500ms 删一节，避免「一路删到底」 */
const ACCELERATED_COOLDOWN_MS = 500;

/**
 * 会话内路径记忆。实现由调用方注入（进程内 Map 或会话 entry 均可；
 * 要扛住 `/reload` 就用 entry，见 doc-review 的 `createEntryPathHistory`）。
 */
export interface PathHistory {
	last(key: string): string | undefined;
	remember(key: string, path: string): void;
}

/** `~` 展开 + 相对路径按 cwd 解析（组件与调用方共用同一套口径） */
export function resolvePathInput(value: string, cwd: string, home = os.homedir()): string {
	const trimmed = value.trim();
	if (trimmed === '~') return home;
	if (trimmed.startsWith('~/')) return path.resolve(home, trimmed.slice(2));
	return path.resolve(cwd, trimmed);
}

/**
 * 「删一级」的目标值：先吃掉尾部斜杠，再删到上一个斜杠（含）。
 * `/a/b/c.md` → `/a/b/`；`/a/b/` → `/a/`；`notes.md` → `''`；`~/x` → `~/`。
 */
export function dropTrailingSegment(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === '/') end -= 1;
	if (end === 0) return '';
	const cut = value.slice(0, end);
	const slash = cut.lastIndexOf('/');
	if (slash >= 0) return cut.slice(0, slash + 1);
	return cut.startsWith('~') ? '~/' : '';
}

type Done = (value: string | null) => void;

export interface PathInputPanelOptions {
	theme: PathInputTheme;
	/** 相对路径的解析基点（通常是 `ctx.cwd`） */
	cwd: string;
	title: string;
	initial?: string;
	hint: string;
	/** 已确定状态的摘要（渲染在标题下方），让用户看得见自己选了什么 */
	context?: string;
	done: Done;
	/** 候选异步到达后触发重绘（`promptPath` 里接 `tui.requestRender`） */
	requestRender?: () => void;
	/** 测试注入口：替换补全引擎 */
	provider?: CombinedAutocompleteProvider;
	/** 测试注入口：时钟（连按加速的判定依赖它） */
	now?: () => number;
	/** 连按窗口（默认 700ms；仅测试需要改） */
	repeatWindowMs?: number;
	/** 第几次连续删除开始按段删（默认 3；仅测试需要改） */
	accelerateAfter?: number;
	/** 加速态节流窗口（默认 500ms；仅测试需要改） */
	cooldownMs?: number;
	/** 短于等于该长度的节不加速（默认 5；仅测试需要改） */
	minSegmentChars?: number;
}

/** 组件（导出以便 headless 测试直接驱动） */
export class PathInputPanel implements Component {
	private readonly input: Input;
	private readonly provider: CombinedAutocompleteProvider;
	private items: AutocompleteItem[] = [];
	/** 引擎回报的「待补全前缀」（applyCompletion 需要它来定位替换区间） */
	private prefix = '';
	/** 上一次 refresh 送进引擎的探针串（applyCompletion 必须与它配对使用） */
	private probe = '"';
	/** 该探针串是否前置了 `./` 哨兵（值以 `@` 开头时；补全结果要把哨兵剥掉） */
	private sentinel = false;
	/** 当前高亮的候选下标（↑↓ 移动；补全作用于它） */
	private selectedIndex = 0;
	/** 候选列表的滚动窗口起点（保证高亮项始终可见） */
	private windowStart = 0;
	/** 连按加速状态：上一次删除键的时刻 / 连续次数 / 当前是否处于加速态（仅用于提示） */
	private lastDeleteAt = Number.NEGATIVE_INFINITY;
	private deleteStreak = 0;
	private accelerated = false;
	/** 上一次真正执行「按段删除」的时刻（节流用；负无穷 = 还没删过） */
	private lastSegmentAt = Number.NEGATIVE_INFINITY;
	private readonly now: () => number;
	private readonly repeatWindowMs: number;
	private readonly accelerateAfter: number;
	private readonly cooldownMs: number;
	private readonly minSegmentChars: number;

	private abort?: AbortController;
	/** 刷新代次：迟到的旧响应不得覆盖新状态 */
	private seq = 0;
	private pending: Promise<void> = Promise.resolve();
	/**
	 * 补全引擎抛错时的降级展示，以及「值含控制字符」的拒绝提示。**不是**「目录打不开」的信号：
	 * `CombinedAutocompleteProvider.getFileSuggestions` 内部把 readdir 失败吞成 `[]`，
	 * 不存在的目录只会走到下面的「无匹配」。保留这个字段是因为 TUI 组件不能让异常
	 * 穿过 `handleInput` 打断输入循环（真实失败由调用方的 fs.stat 校验报出）。
	 */
	private error?: string;

	private readonly theme: PathInputTheme;
	private readonly title: string;
	private readonly hint: string;
	private readonly context: string;
	private readonly done: Done;
	private readonly requestRender?: () => void;

	constructor(options: PathInputPanelOptions) {
		this.theme = options.theme;
		this.title = options.title;
		this.hint = options.hint;
		this.context = options.context ?? '';
		this.done = options.done;
		this.requestRender = options.requestRender;
		this.now = options.now ?? (() => Date.now());
		this.repeatWindowMs = options.repeatWindowMs ?? REPEAT_WINDOW_MS;
		this.accelerateAfter = options.accelerateAfter ?? ACCELERATE_AFTER;
		this.cooldownMs = options.cooldownMs ?? ACCELERATED_COOLDOWN_MS;
		this.minSegmentChars = options.minSegmentChars ?? MIN_SEGMENT_CHARS_TO_ACCELERATE;
		this.provider = options.provider ?? new CombinedAutocompleteProvider([], options.cwd);
		this.input = new Input({ prompt: '' });
		this.input.focused = true;
		// 必须走 setValueAtEnd：Input.setValue 只 clamp 光标，会把光标丢回行首
		// （setValueAtEnd 内部已经发起刷新，这里不能再补一次——第二次会 abort 掉第一次）
		if (options.initial) this.setValueAtEnd(options.initial);
		else this.pending = this.refresh();
	}

	/** 等当前这轮候选刷新完成（测试用；生产侧靠 requestRender 重绘） */
	ready(): Promise<void> {
		return this.pending;
	}

	/**
	 * 某个值该送进引擎的探针串。
	 * 前置未闭合双引号：让引擎把整串当成一条路径（见文件头第 4 条约束）。
	 * 值以 `@` 开头时再前置 `./`，避开引擎的 at-prefix 分支（第 5 条约束）。
	 */
	private probeFor(value: string): string {
		return value.startsWith('@') ? `"./${value}` : `"${value}`;
	}

	private refresh(): Promise<void> {
		const value = this.input.getValue();
		const sentinel = value.startsWith('@');
		const probe = this.probeFor(value);
		const seq = ++this.seq;
		this.abort?.abort();
		const controller = new AbortController();
		this.abort = controller;
		this.pending = (async () => {
			try {
				const result = await this.provider.getSuggestions([probe], 0, probe.length, {
					signal: controller.signal,
					force: true,
				});
				if (seq !== this.seq) return;
				this.items = result?.items ?? [];
				this.probe = probe;
				this.sentinel = sentinel;
				this.prefix = result?.prefix ?? probe;
				this.selectedIndex = 0;
				this.windowStart = 0;
				this.error = undefined;
			} catch (error) {
				if (seq !== this.seq) return;
				this.items = [];
				this.error = `补全失败：${error instanceof Error ? error.message : String(error)}`;
			}
			if (seq === this.seq) this.requestRender?.();
		})();
		return this.pending;
	}

	/**
	 * 把值写入并把光标移到末尾（`Input.setValue` 只 clamp 光标，不归位）。
	 *
	 * 值来自**文件系统**（补全候选 / 调用方的初始 cwd），是不可信输入：`Input.handleInput` 的
	 * 按键解析器会把 ESC、换行、括号粘贴标记当按键处理，回放会让输入框内容与「选中的那条路径」
	 * 不一致（回车确认到另一条路径）。控制字符无法作为合法路径交互，这里**拒绝回放**并报错，
	 * 不静默替换成别的值。
	 */
	private setValueAtEnd(value: string): boolean {
		if (CONTROL_CHARS.test(value)) {
			this.error = '路径含控制字符，无法在输入框安全显示（请改名后重试）';
			return false;
		}
		this.input.setValue('');
		if (value.length > 0) this.input.handleInput(value);
		this.pending = this.refresh();
		return true;
	}

	/** ↑↓ 移动高亮；夹在 [0, len-1]，不做环绕（避免"按到底突然跳回顶部"） */
	private moveSelection(delta: number): void {
		const total = this.items.length;
		if (total === 0) return;
		const next = Math.min(total - 1, Math.max(0, this.selectedIndex + delta));
		this.selectedIndex = next;
		if (next < this.windowStart) this.windowStart = next;
		if (next >= this.windowStart + MAX_VISIBLE_CANDIDATES) {
			this.windowStart = next - MAX_VISIBLE_CANDIDATES + 1;
		}
	}

	/**
	 * 补全高亮候选（**只由 tab 触发**）：目录补到 `dir/`（随后立刻重算下一层候选），
	 * 文件补到完整路径。返回是否发生了补全。
	 */
	private completeSelected(): boolean {
		const current = this.input.getValue();
		// 候选可能还属于**上一个值**：`refresh()` 是异步的，而 pi-tui 把同一 stdin 读块里的
		// 多个按键同步派发（连打 / 批量注入），微任务插不进两次按键之间。此时 `items` 与
		// `probe` 都是旧值对应的，`applyCompletion` 返回整条 `item.value`，会直接覆盖输入框、
		// 把刚敲进去的字符静默吞掉。探针对不上就拒绝改写，由调用方等这一轮刷新回来再补。
		if (this.probeFor(current) !== this.probe) return false;
		const item = this.items[this.selectedIndex];
		if (!item) return false;
		const applied = this.provider.applyCompletion(
			[this.probe],
			0,
			this.probe.length,
			item,
			this.prefix,
		);
		const next = this.normalizeCompletion(applied.lines[0] ?? current);
		if (next === current) return false;
		return this.setValueAtEnd(next);
	}

	/**
	 * 把引擎的补全结果收敛成「整个输入框就是一条路径」的口径：
	 * 引擎会为含空格 / CJK 标点的路径（以及任何引号前缀）把补全值包上一层双引号
	 * （`buildCompletionValue`，为行内 prompt 设计）；这里双引号会变成字面字符，必须剥掉。
	 * 值以 `@` 开头时探针加了 `./` 哨兵，同样要剥掉（见文件头第 5 条约束）。
	 */
	private normalizeCompletion(value: string): string {
		const bare = value.replace(/^"(.*)"$/s, '$1');
		return this.sentinel && bare.startsWith('./') ? bare.slice(2) : bare;
	}

	/** Focusable：TUI 只把按键投递给 focused 组件（不实现它，setFocus 后收不到输入） */
	get focused(): boolean {
		return this.input.focused;
	}

	set focused(value: boolean) {
		this.input.focused = value;
	}

	getValue(): string {
		return this.input.getValue();
	}

	setValue(value: string): void {
		this.setValueAtEnd(value);
	}

	handleInput(data: string): void {
		if (matchesKey(data, 'escape')) {
			this.done(null);
			return;
		}
		if (matchesKey(data, 'up')) {
			this.moveSelection(-1);
			return;
		}
		if (matchesKey(data, 'down')) {
			this.moveSelection(1);
			return;
		}
		// 删除键：单按 = 单字符（交给 Input 执行）；连按到阈值 = 按段删（见 deleteStep）
		if (matchesKey(data, 'backspace') || matchesKey(data, 'delete')) {
			this.deleteStep(data);
			return;
		}
		if (matchesKey(data, 'tab')) {
			if (this.completeSelected()) return;
			// 候选没跟上当前值（连打 / 批量注入）或还没到：等这一轮刷新回来再补
			void (async () => {
				await this.refresh();
				this.completeSelected();
			})();
			return;
		}
		if (matchesKey(data, 'enter') || matchesKey(data, 'return')) {
			// enter 只确认，**不做补全**（补全是 tab 的职责）：两者共用一次按键时，
			// 用户无法表达「我就要输入框里现在这串」。路径有效性由调用方 fs.stat 判定。
			const value = this.input.getValue().trim();
			if (value === '') return;
			this.done(value);
			return;
		}
		this.accelerated = false;
		this.deleteStreak = 0;
		this.input.handleInput(data);
		this.pending = this.refresh();
	}

	/**
	 * 删除键的统一入口。
	 * 判据只用**时间间隔**：`isKeyRepeat()` 只在 Kitty 键盘协议下有效（macOS 默认终端拿不到），
	 * 而按住退格时终端会以系统重复率连发，间隔足够稳定。
	 */
	private deleteStep(data: string): void {
		const now = this.now();
		const withinWindow = now - this.lastDeleteAt <= this.repeatWindowMs;
		this.deleteStreak = withinWindow ? this.deleteStreak + 1 : 1;
		this.lastDeleteAt = now;
		if (!withinWindow) this.lastSegmentAt = Number.NEGATIVE_INFINITY;

		if (this.deleteStreak < this.accelerateAfter) {
			this.accelerated = false;
			this.input.handleInput(data);
			this.pending = this.refresh();
			return;
		}

		// 节流：加速态下每 500ms 最多删一节。连发进来的按键在冷却期内直接忽略——
		// 用户按住不动时看到的节奏是「稳定地一级一级删」，而不是瞬间删到根目录。
		if (now - this.lastSegmentAt < this.cooldownMs) {
			return;
		}

		this.accelerated = true;
		const removed = matchesKey(data, 'backspace')
			? this.deleteSegmentBackward(data)
			: this.deleteSegmentForward(data);
		// 只删了一个字符（短节 / 光标在中间）不计入节流窗口，下一次仍可正常判断
		if (removed) this.lastSegmentAt = now;
		this.pending = this.refresh();
	}

	/**
	 * 按段后退：先删一个字符，**用结果判断光标是否在末尾**（尾部删除 ⟺ 结果等于原串掐掉末字符）。
	 * 不在末尾就只保留这一字符的删除并退出加速——绝不拿整串去猜段边界。
	 */
	private deleteSegmentBackward(data: string): boolean {
		const start = this.input.getValue();
		// 短节（≤5 字符）不加速：按段删和按字符删没差别，跳一截反而让人意外
		if (start.length - dropTrailingSegment(start).length <= this.minSegmentChars) {
			this.input.handleInput(data);
			return false;
		}
		const before = start;
		this.input.handleInput(data);
		const after = this.input.getValue();
		if (after === before) return false;
		if (after !== before.slice(0, -1)) {
			// 光标不在末尾：只保留这一字符的删除，绝不拿整串猜段边界
			this.accelerated = false;
			return false;
		}
		const target = dropTrailingSegment(after);
		for (let step = 0; step < MAX_SEGMENT_STEPS; step++) {
			if (this.input.getValue().length <= target.length) return true;
			const current = this.input.getValue();
			this.input.handleInput(data);
			if (this.input.getValue() === current) return true;
		}
		return true;
	}

	/** 按段前进：先删一个字符定位，再看「到下一个 / 还有多长」，短节就只删这一个 */
	private deleteSegmentForward(data: string): boolean {
		const before = this.input.getValue();
		this.input.handleInput(data);
		const after = this.input.getValue();
		if (after === before) return false;
		const cut = firstDiffIndex(before, after);
		if (cut < 0) return false;
		const slash = before.indexOf('/', cut);
		const remaining = (slash < 0 ? before.length : slash) - cut;
		if (remaining <= this.minSegmentChars) return false;
		for (let step = 0; step < MAX_SEGMENT_STEPS; step++) {
			const current = this.input.getValue();
			this.input.handleInput(data);
			const next = this.input.getValue();
			if (next === current) return true;
			const index = firstDiffIndex(current, next);
			if (index < 0 || current[index] === '/') return true;
		}
		return true;
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		const t = this.theme;
		const lines: string[] = [];
		lines.push(topBorder(`── ${this.title} `, width));
		if (this.context) lines.push(t.fg('muted', `  ${this.context}`));
		for (const line of this.input.render(width)) lines.push(line);
		lines.push(t.fg('dim', this.hint));

		const rows: string[] = [];
		const window = this.items.slice(
			this.windowStart,
			this.windowStart + MAX_VISIBLE_CANDIDATES,
		);
		for (const [offset, item] of window.entries()) {
			const absolute = this.windowStart + offset;
			const isSelected = absolute === this.selectedIndex;
			const marker = isSelected ? '>' : ' ';
			const label = `${marker} ${candidateName(item)}`;
			if (isSelected) {
				rows.push(t.fg('accent', t.bold(label)));
			} else {
				rows.push(t.fg(isDirectoryItem(item) ? 'accent' : 'text', label));
			}
		}
		// 行数恒定：候选不足时用空行补齐（fullscreen 下高度抖动会触发整屏重绘）
		while (rows.length < MAX_VISIBLE_CANDIDATES) rows.push('');
		lines.push(...rows);

		if (this.error) {
			lines.push(t.fg('warning', `  ${this.error}`));
		} else if (this.items.length === 0) {
			lines.push(t.fg('muted', '  无匹配（仍可直接回车确认该路径）'));
		} else {
			const total = this.items.length;
			const position =
				total > MAX_VISIBLE_CANDIDATES ? `（${this.selectedIndex + 1}/${total}）` : '';
			lines.push(t.fg('dim', `  ${total} 个候选${position}`));
		}
		// 加速态必须显式告知：否则用户会困惑「为什么一次删了一大截」
		const legend = this.accelerated
			? '↑↓ 选择 · tab 补全 · enter 确认 · esc 返回上一步 · 连按加速：按段删除'
			: '↑↓ 选择 · tab 补全 · enter 确认 · esc 返回上一步';
		lines.push(t.fg(this.accelerated ? 'warning' : 'dim', legend));
		lines.push(bottomBorder(width));
		return lines.map((line) => truncateToWidth(line, width));
	}
}

/**
 * 候选是否目录。引擎用尾部 `/` 标记，但**标记在 `label`（末段名）上**：
 * `getFileSuggestions` 给的是 `label = name + (isDirectory ? '/' : '')`、`value` 才是整条路径。
 * 本组件又强制走「引号路径」分支，`value` 恒为 `"dir/"` / `"file.md"` 形态，
 * 因此 `value` 判定在本分支永不命中，只是换 provider 时的兜底——**别**据此删掉 `label` 判定，
 * 否则目录补全会静默失去尾部 `/`（颜色也会判错）。
 */
function isDirectoryItem(item: AutocompleteItem): boolean {
	return item.label.endsWith('/') || item.value.endsWith('/');
}

/** 候选的展示名：引擎的 `label` 只有末段名（目录带尾部 `/`），整条补全值在 `value` */
function candidateName(item: AutocompleteItem): string {
	const full = item.label.replace(/\/+$/, '');
	const name = basename(full) || full;
	return isDirectoryItem(item) ? `${name}/` : name;
}

/**
 * 打开路径输入面板，返回用户确认的路径（`Esc` 返回 null）。
 * 调用方负责把返回值解析成实际路径（本函数只做补全与确认）。
 */
export interface PromptPathOptions {
	title: string;
	/** 本屏已确定的值（Esc 回退重进时用）；undefined 才回落到会话记忆 / cwd */
	initial?: string;
	hint?: string;
	context?: string;
	/** 会话记忆存储（同一次交互里多屏共用一份） */
	history?: PathHistory;
	/** 记忆键：不同用途各存一条（如文稿路径 / 参照源路径互不覆盖） */
	historyKey?: string;
}

/**
 * 默认值三级回落：**本屏已有值 → 本会话确认过的路径 → `cwd/`**。
 *
 * 记住"完整文件路径"而不是目录：同目录换文件时连按退格删掉文件名即可（配合按段删除），
 * 比每次从 cwd 一路 tab 找过来快。确认后写回 `historyKey`。
 */
export async function promptPath(
	ctx: ExtensionContext,
	options: PromptPathOptions,
): Promise<string | null> {
	// 终端专用组件：RPC 下 ui.custom 是空实现（ADR-0068 D8），直接返回 null 由调用方降级
	if (ctx.mode !== 'tui') return null;
	const remembered = options.historyKey ? options.history?.last(options.historyKey) : undefined;
	const initial = options.initial ?? remembered ?? `${ctx.cwd}/`;
	// dialog-source: human 组件提供者：路径输入覆盖层，调用方均为人类命令入口（ADR-0161 B 类）。
	// 注意：本注解只是对「当前调用方」的声明，不传播安全性——新增调用方由你自行确认它也是
	// 人类入口（加入 agent 链路就要在此换成 `isAttended(` 真闸门，ADR-0161 D5）。
	return ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) =>
			new PathInputPanel({
				theme,
				cwd: ctx.cwd,
				title: options.title,
				initial,
				hint: options.hint ?? '输入路径',
				context: options.context,
				requestRender: () => tui.requestRender(),
				// 记忆只存解析后的绝对路径：换 cwd 之后仍然指得回同一个文件
				done: (value) => {
					if (value && options.historyKey) {
						options.history?.remember(
							options.historyKey,
							resolvePathInput(value, ctx.cwd),
						);
					}
					done(value);
				},
			}),
	);
}

/** 删除了一个字符后，找出被删掉字符的原下标（前缀相同、之后错位一位） */
function firstDiffIndex(before: string, after: string): number {
	const limit = Math.min(before.length, after.length);
	for (let i = 0; i < limit; i++) {
		if (before[i] !== after[i]) return i;
	}
	return before.length === after.length ? -1 : limit;
}
