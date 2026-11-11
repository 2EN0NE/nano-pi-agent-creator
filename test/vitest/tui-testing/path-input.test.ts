import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	dispatchInput,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	MAX_VISIBLE_CANDIDATES,
	PathInputPanel,
	dropTrailingSegment,
	promptPath,
	type PathHistory,
	type PathInputTheme,
} from '../../../extensions/meta/pi-tui-helpers/path-input.js';

/** 主题桩：只回原文本，便于用纯文本断言 */
const theme: PathInputTheme = { fg: (_c, s) => s, bold: (s) => s };

let root = '';
let spaceRoot = '';
let cjkRoot = '';
let atRoot = '';
let tickRoot = '';
let panel: PathInputPanel | null = null;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'pi-path-input-'));
	writeFileSync(join(root, 'a.md'), '');
	writeFileSync(join(root, 'b.md'), '');
	writeFileSync(join(root, 'notes.txt'), '');
	mkdirSync(join(root, 'sub'));
	writeFileSync(join(root, 'sub', 'c.md'), '');
	mkdirSync(join(root, 'docs'));
	writeFileSync(join(root, 'docs', 'd.md'), '');
	mkdirSync(join(root, 'wide'));
	for (let i = 0; i < 12; i += 1) writeFileSync(join(root, 'wide', `f${i}.md`), '');
	// 含空格 / CJK 标点的**上级目录**：引擎默认会给这类路径的补全值包双引号。
	// 单独开临时目录，避免搅乱 root 下的候选顺序（现有断言依赖字典序）。
	spaceRoot = mkdtempSync(join(tmpdir(), 'pi-path input-'));
	mkdirSync(join(spaceRoot, 'My Dir'));
	writeFileSync(join(spaceRoot, 'My Dir', 'inside.md'), '');
	cjkRoot = mkdtempSync(join(tmpdir(), 'pi-path纪要（一）-'));
	writeFileSync(join(cjkRoot, 'note.md'), '');
	// 以 `@` 开头的候选：验证它们按字面路径补全（不落入引擎的 at-prefix 模糊分支）。
	// 单独开临时目录，避免 `@` 排在 root 候选首位、打乱现有断言依赖的字典序。
	atRoot = mkdtempSync(join(tmpdir(), 'pi-path-at-'));
	writeFileSync(join(atRoot, '@notes.md'), '');
	mkdirSync(join(atRoot, '@scope'));
	writeFileSync(join(atRoot, '@scope', 'x.md'), '');
	// 同一 tick 内连打 + tab 的回归用例：`notes.txt` 排在 `zzz.md` 前面，
	// 若补全拿了上一次候选，就会把刚敲的 `zz` 换成 `notes.txt`。
	tickRoot = mkdtempSync(join(tmpdir(), 'pi-path-tick-'));
	writeFileSync(join(tickRoot, 'notes.txt'), '');
	writeFileSync(join(tickRoot, 'zzz.md'), '');
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(spaceRoot, { recursive: true, force: true });
	rmSync(cjkRoot, { recursive: true, force: true });
	rmSync(atRoot, { recursive: true, force: true });
	rmSync(tickRoot, { recursive: true, force: true });
});

/** 可推进的假时钟：连按加速用「相邻删除键间隔」判定，必须能确定性控制 */
function clock() {
	let now = 0;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

function makePanel(
	options: {
		initial?: string;
		cwd?: string;
		done?: (value: string | null) => void;
		now?: () => number;
	} = {},
) {
	panel = new PathInputPanel({
		theme,
		cwd: options.cwd ?? root,
		title: '文稿路径',
		hint: 'tab 补齐 · enter 确认',
		context: '类型：全文提炼 · 参照源：raw.md',
		initial: options.initial ?? `${root}/`,
		done: options.done ?? (() => {}),
		now: options.now,
	});
	return panel;
}

const BACKSPACE = '\x7f';
const FORWARD_DELETE = '\x1b[3~';
const LEFT = '\x1b[D';
const ENTER_KEY = '\r';

const text = (p: PathInputPanel, width = 100): string[] =>
	p.render(width).map((line) => stripAnsi(line));

async function type(p: PathInputPanel, input: string): Promise<void> {
	for (const char of input) p.handleInput(char);
	await p.ready();
}

describe('PathInputPanel 渲染', () => {
	it('标题、上下文、提示与候选都在，且候选区行数恒定', async () => {
		const p = makePanel();
		await p.ready();
		const lines = text(p);
		expect(lines[0]).toContain('文稿路径');
		expect(lines[1]).toContain('类型：全文提炼 · 参照源：raw.md');
		// 键位图例是唯一来源：tab 补全、enter 确认（两者不共用一次按键）
		expect(lines.join('\n')).toContain('tab 补全 · enter 确认');
		expect(lines.join('\n')).toContain('docs/');
		// 顶边框 + 上下文 + 输入 + hint + 8 行候选 + 计数 + 键位提示 + 底边框
		expect(lines.length).toBe(MAX_VISIBLE_CANDIDATES + 7);
	});

	it('窄终端下每行不超宽', async () => {
		const p = makePanel();
		await p.ready();
		for (const width of [24, 40, 80]) {
			for (const line of p.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it('目录带尾部 /，无候选时给出可确认提示', async () => {
		const p = makePanel();
		await p.ready();
		expect(text(p).join('\n')).toContain('docs/');

		await type(p, 'zzz-nope');
		expect(text(p).join('\n')).toContain('无匹配');
	});
});

describe('PathInputPanel 键盘交互', () => {
	it('输入前缀会收窄候选（走 pi 自带补全引擎）', async () => {
		const p = makePanel();
		await p.ready();
		expect(text(p).join('\n')).toContain('notes.txt');

		await type(p, 'no');
		const joined = text(p).join('\n');
		expect(joined).toContain('notes.txt');
		expect(joined).not.toContain('a.md');
	});

	it('↑↓ 移动高亮且不环绕（到底/到顶夹住）', async () => {
		const p = makePanel();
		await p.ready();
		// 默认高亮第一项
		expect(text(p)[4]).toContain('> docs/');

		p.handleInput('\x1b[B');
		expect(text(p)[5]).toContain('> sub/');

		p.handleInput('\x1b[A');
		expect(text(p)[4]).toContain('> docs/');

		// 已到顶，再按 ↑ 不环绕到最后一项
		p.handleInput('\x1b[A');
		expect(text(p)[4]).toContain('> docs/');
		expect(text(p).join('\n')).not.toContain('> wide/');
	});

	it('Tab 把文件补成完整路径，光标留在末尾', async () => {
		const p = makePanel();
		await p.ready();
		await type(p, 'notes');
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe(`${root}/notes.txt`);
	});

	it('Tab 补目录会加 / 并立刻展开下一层候选', async () => {
		const p = makePanel();
		await p.ready();
		await type(p, 'do');
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe(`${root}/docs/`);
		expect(text(p).join('\n')).toContain('d.md');
	});

	it('Enter 只确认、不补全（补全专属 tab）', async () => {
		let confirmed: string | null | undefined;
		const p = makePanel({ done: (value) => (confirmed = value) });
		await p.ready();
		await type(p, 'a.m');

		// 输入残缺但回车 = “就要这串”，不应被候选替你改掉
		p.handleInput('\r');
		await p.ready();
		expect(confirmed).toBe(`${root}/a.m`);
	});

	it('tab 补全后 enter 确认的是补全后的完整路径', async () => {
		let confirmed: string | null | undefined;
		const p = makePanel({ done: (value) => (confirmed = value) });
		await p.ready();
		await type(p, 'a.m');

		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe(`${root}/a.md`);
		expect(confirmed).toBeUndefined();

		p.handleInput('\r');
		expect(confirmed).toBe(`${root}/a.md`);
	});

	it('含空格的目录：Tab 补全后输入框里不留引号', async () => {
		const p = makePanel({ initial: `${spaceRoot}/My` });
		await p.ready();
		expect(text(p).join('\n')).toContain('My Dir/');

		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe(`${spaceRoot}/My Dir/`);
		// 补全到目录后立刻展开下一层，证明留的不是带引号的字面路径
		expect(text(p).join('\n')).toContain('inside.md');
	});

	it('已在路径里输入空格时，候选仍按整条路径算（不退回 cwd）', async () => {
		const p = makePanel({ initial: `${spaceRoot}/My ` });
		await p.ready();
		const joined = text(p).join('\n');
		expect(joined).toContain('My Dir/');
		// 若退回 cwd 前缀，候选会变成 root 下的 docs/ sub/ …
		expect(joined).not.toContain('sub/');
	});

	it('含 CJK 标点的目录同样不带引号', async () => {
		const p = makePanel({ initial: `${cjkRoot}/no` });
		await p.ready();
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe(`${cjkRoot}/note.md`);
	});

	it('单段绝对前缀不当斜杠命令补全（/tm → /tmp/，不是 //tmp/ ）', async () => {
		// `/tmp` 在 macOS 与 Linux 上均存在（macOS 下是符号链接，引擎会识别为目录）
		const p = makePanel({ initial: '/tm' });
		await p.ready();
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe('/tmp/');
	});

	it('`@` 开头的相对路径按字面补全（不落入引擎的 at-prefix 模糊分支）', async () => {
		const p = makePanel({ initial: '', cwd: atRoot });
		await p.ready();

		await type(p, '@no');
		expect(text(p).join('\n')).toContain('@notes.md');
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe('@notes.md');

		// 目录补全后继续展开下一层，证明 `./` 哨兵没有残留到输入框里
		p.setValue('@sc');
		await p.ready();
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe('@scope/');
		expect(text(p).join('\n')).toContain('x.md');
	});

	it('无匹配的 `@` 前缀：Tab 不改写输入（也不残留引号）', async () => {
		const p = makePanel({ initial: '', cwd: atRoot });
		await p.ready();
		await type(p, '@zzz');
		p.handleInput('\t');
		await p.ready();
		expect(p.getValue()).toBe('@zzz');
	});

	it('同一 tick 内连打 + tab：不用上一次的候选改写刚键入的字符', async () => {
		const p = makePanel({ initial: '', cwd: tickRoot });
		await p.ready();

		// 中间**不** await ready()：pi-tui 会把同一 stdin 读块里的按键同步派发，
		// 刷新结果（微任务）插不进两次按键之间——这正是真实连打 / 批量注入的时序。
		p.handleInput('z');
		p.handleInput('z');
		p.handleInput('\t');
		await p.ready();
		await p.ready();

		// 引擎给的补全值相对 cwd（输入框里就一条路径，这里保持引擎口径）
		expect(p.getValue()).toBe('zzz.md');
	});

	it('空输入按 enter 不确认（不能把空路径交给调用方）', async () => {
		let confirmed: string | null | undefined;
		const p = makePanel({ initial: '', done: (value) => (confirmed = value) });
		await p.ready();
		p.handleInput('\r');
		expect(confirmed).toBeUndefined();
	});

	it('Esc 返回 null（调用方据此回退上一步）', async () => {
		let confirmed: string | null | undefined;
		const p = makePanel({ done: (value) => (confirmed = value) });
		await p.ready();
		p.handleInput('\x1b');
		expect(confirmed).toBeNull();
	});
});

describe('PathInputPanel 经 TUI 挂载（焦点 + 按键派发链路）', () => {
	function mount(options: { initial?: string; done?: (value: string | null) => void } = {}): {
		p: PathInputPanel;
		tui: TuiMainScreen;
	} {
		const p = makePanel(options);
		const tui = new TuiMainScreen(new MockTerminal(80, 24));
		tui.addChild(p);
		tui.setFocus(p);
		return { p, tui };
	}

	it('setFocus 后经 TUI 渲染不超宽，且显示标题', async () => {
		const { p, tui } = mount();
		await p.ready();
		const snapshot = renderToSnapshot(tui, 80, 24);
		assertWithinWidth(snapshot, 80);
		expect(stripAnsi(snapshot.join('\n'))).toContain('文稿路径');
	});

	it('↓ 经派发链路到 handleInput，且 matchesKey 判定生效', async () => {
		const { p, tui } = mount();
		await p.ready();
		dispatchInput(tui, '\x1b[B');
		expect(stripAnsi(renderToSnapshot(tui, 80, 24).join('\n'))).toContain('> sub/');
	});

	it('Tab 补全与 Enter 确认在派发链路上都生效', async () => {
		let confirmed: string | null | undefined;
		const { p, tui } = mount({ done: (value) => (confirmed = value) });
		await p.ready();
		for (const char of 'a.m') dispatchInput(tui, char);
		await p.ready();

		dispatchInput(tui, '\t');
		await p.ready();
		expect(p.getValue()).toBe(`${root}/a.md`);

		dispatchInput(tui, '\r');
		expect(confirmed).toBe(`${root}/a.md`);
	});

	it('Esc 经派发链路返回 null', async () => {
		let confirmed: string | null | undefined;
		const { p, tui } = mount({ done: (value) => (confirmed = value) });
		await p.ready();
		dispatchInput(tui, '\x1b');
		expect(confirmed).toBeNull();
	});
});

describe('PathInputPanel 长列表', () => {
	it('超过显示上限时滚动窗口且高亮项始终可见', async () => {
		const p = makePanel({ initial: `${root}/wide/` });
		await p.ready();
		const first = text(p).join('\n');
		expect(first).toMatch(/（1\/12）/);

		for (let i = 0; i < 9; i += 1) p.handleInput('\x1b[B');
		const lines = text(p);
		// 高亮项落在可见窗口内，且计数跟随
		expect(lines.join('\n')).toMatch(/（10\/12）/);
		const candidateRows = lines.slice(4, 4 + MAX_VISIBLE_CANDIDATES);
		// 引擎按字典序排（f0,f1,f10,f11,f2…），这里只断言"窗口内恰有一个高亮且已滚到第 2 行起"
		expect(candidateRows.filter((line) => line.includes('> ')).length).toBe(1);
		expect(candidateRows[0]).not.toContain('> ');
	});
});

describe('不可信路径：控制字符不得被当成按键回放', () => {
	it('含 ESC 的值被拒绝写入（不静默改写、不落到别的路径）', async () => {
		// 文件系统允许含 ESC/换行的文件名；Input.handleInput 会把它们当按键解析。
		const p = makePanel({ initial: '' });
		await p.ready();
		p.setValue('a\u001b[Db');
		expect(p.getValue()).toBe('');
		expect(text(p).join('\n')).toContain('控制字符');
	});
});

describe('连按删除键 → 按段删除（长路径友好）', () => {
	/** 长节用于触发加速；短节（≤5 字符）刻意留一个反例 */
	const LONG = '/x/first-long-segment/second-long-segment/third-long-name.md';

	it('三次快速退格删掉一整级（第 3 次起按段删）', async () => {
		const c = clock();
		const p = makePanel({ initial: LONG, now: c.now });
		await p.ready();

		p.handleInput(BACKSPACE);
		c.advance(50);
		p.handleInput(BACKSPACE);
		c.advance(50);
		expect(p.getValue()).toBe(`${LONG.slice(0, -2)}`);

		p.handleInput(BACKSPACE);
		expect(p.getValue()).toBe('/x/first-long-segment/second-long-segment/');
	});

	it('短节（≤5 字符）不加速：只按字符删', async () => {
		const c = clock();
		const p = makePanel({ initial: '/a/b/a.md', now: c.now });
		await p.ready();

		for (let i = 0; i < 3; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(30);
		}
		// 三次都是单字符：'d' 'm' '.' 依次删掉，不会跳到 '/a/b/'
		expect(p.getValue()).toBe('/a/b/a');
	});

	it('加速后节流：500ms 内继续按不再删节', async () => {
		const c = clock();
		const p = makePanel({ initial: LONG, now: c.now });
		await p.ready();

		for (let i = 0; i < 3; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(20);
		}
		expect(p.getValue()).toBe('/x/first-long-segment/second-long-segment/');

		// 冷却期内连按 5 次：不再删节（按住不动不会一路删到底）
		for (let i = 0; i < 5; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(20);
		}
		expect(p.getValue()).toBe('/x/first-long-segment/second-long-segment/');

		// 过了 500ms 冷却：再删一节
		c.advance(600);
		p.handleInput(BACKSPACE);
		expect(p.getValue()).toBe('/x/first-long-segment/');
	});

	it('连按超过窗口（>700ms）不会加速，仍是单字符', async () => {
		const c = clock();
		const p = makePanel({ initial: LONG, now: c.now });
		await p.ready();

		for (let i = 0; i < 3; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(900);
		}
		expect(p.getValue()).toBe(LONG.slice(0, -3));
	});

	it('光标不在末尾时安全降级：只删一个字符，不按整串猜段边界', async () => {
		const c = clock();
		const p = makePanel({ initial: LONG, now: c.now });
		await p.ready();
		p.handleInput(LEFT); // 光标不再处于末尾
		await p.ready();

		for (let i = 0; i < 3; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(20);
		}
		// 三次都退化为单字符：长度只少 3，且没有跳到段边界
		expect(p.getValue()).toHaveLength(LONG.length - 3);
		expect(p.getValue().endsWith('/')).toBe(false);
	});

	it('加速后按其它键退出加速态，图例恢复', async () => {
		const c = clock();
		const p = makePanel({ initial: LONG, now: c.now });
		await p.ready();
		for (let i = 0; i < 3; i += 1) {
			p.handleInput(BACKSPACE);
			c.advance(30);
		}
		expect(text(p).join('\n')).toContain('按段删除');

		p.handleInput('z');
		await p.ready();
		expect(text(p).join('\n')).not.toContain('按段删除');
	});

	it('前删（delete）同样加速：删到下一个段边界', async () => {
		const c = clock();
		const p = makePanel({ initial: '/a/second-long-segment/d.md', now: c.now });
		await p.ready();
		// 光标移到 '/a/' 之后（串长 27，←24 次落在 's' 之前）
		for (let i = 0; i < 24; i += 1) p.handleInput(LEFT);
		await p.ready();

		for (let i = 0; i < 3; i += 1) {
			p.handleInput(FORWARD_DELETE);
			c.advance(20);
		}
		expect(p.getValue()).toBe('/a/d.md');
	});
});

describe('按段删除的边界（纯函数）', () => {
	it('删一级的四种形态', () => {
		expect(dropTrailingSegment('/a/b/c.md')).toBe('/a/b/');
		expect(dropTrailingSegment('/a/b/')).toBe('/a/');
		expect(dropTrailingSegment('notes.md')).toBe('');
		expect(dropTrailingSegment('~/x')).toBe('~/');
		expect(dropTrailingSegment('/')).toBe('');
	});
});

describe('promptPath：默认值三级回落 + 确认后记住', () => {
	/** 极简 ctx：只实现 promptPath 用到的 custom，把面板交回给用例驱动 */
	function mount(cwd: string) {
		let mounted: PathInputPanel | undefined;
		const ctx = {
			mode: 'tui',
			cwd,
			ui: {
				custom: (factory: (...args: unknown[]) => PathInputPanel) =>
					new Promise<string | null>((resolve) => {
						mounted = factory(
							{ requestRender: () => {} },
							theme,
							{},
							(value: string | null) => resolve(value),
						);
					}),
			},
		};
		return { ctx: ctx as unknown as ExtensionContext, panel: () => mounted as PathInputPanel };
	}

	function memoryHistory(): PathHistory & { snapshot: () => Record<string, string> } {
		const store: Record<string, string> = {};
		return {
			last: (key) => store[key],
			remember: (key, value) => {
				store[key] = value;
			},
			snapshot: () => ({ ...store }),
		};
	}

	it('本屏已有值优先于会话记忆', async () => {
		const history = memoryHistory();
		history.remember('doc', '/remembered/old.md');
		const mounted = mount(root);
		void promptPath(mounted.ctx, {
			title: '文稿路径',
			initial: '/this/screen.md',
			history,
			historyKey: 'doc',
		});
		await Promise.resolve();
		expect(mounted.panel().getValue()).toBe('/this/screen.md');
	});

	it('会话记忆的初始值：有记忆用它，没有才用 cwd/', async () => {
		const history = memoryHistory();
		history.remember('doc', '/remembered/old.md');

		const withMemory = mount(root);
		void promptPath(withMemory.ctx, {
			title: '文稿路径',
			history,
			historyKey: 'doc',
		});
		await Promise.resolve();
		expect(withMemory.panel().getValue()).toBe('/remembered/old.md');

		const withoutMemory = mount(root);
		void promptPath(withoutMemory.ctx, {
			title: '文稿路径',
			history: memoryHistory(),
			historyKey: 'doc',
		});
		await Promise.resolve();
		expect(withoutMemory.panel().getValue()).toBe(`${root}/`);
	});

	it('确认后记住解析过的绝对路径，且不同用途互不覆盖', async () => {
		const history = memoryHistory();
		const doc = mount(root);
		const docPromise = promptPath(doc.ctx, {
			title: '文稿路径',
			history,
			historyKey: 'doc',
		});
		await Promise.resolve();
		doc.panel().setValue('notes.txt');
		doc.panel().handleInput(ENTER_KEY);
		expect(await docPromise).toBe('notes.txt');

		const source = mount(root);
		const sourcePromise = promptPath(source.ctx, {
			title: '原文路径',
			history,
			historyKey: 'source',
		});
		await Promise.resolve();
		source.panel().setValue('a.md');
		source.panel().handleInput(ENTER_KEY);
		await sourcePromise;

		expect(history.snapshot()).toEqual({
			doc: `${root}/notes.txt`,
			source: `${root}/a.md`,
		});
	});
});
