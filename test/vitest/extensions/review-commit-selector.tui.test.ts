/**
 * review — 提交选择器的 headless 渲染与键位契约
 *
 * 为什么值得单测：这一屏在选中锚点提交（`sinceCommit`）之前必须把「审这一条」和「审这之后」
 * 讲清楚；同时它是最容易踩铁律①（行数恒定）与「硬编码键位」的地方——
 * 两者都不会崩，只会让覆盖层抖动或 Esc 失效，只有快照断言能抓。
 *
 * @see docs/ui/template-ui/AGENTS.md §7.3.1（ctx.ui.custom 三铁律）
 * @see docs/adr/0121-review-since-commit-target.md D5
 */

import { describe, it, expect } from 'vitest';
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from '@earendil-works/pi-tui';
import {
	MockTerminal,
	TuiMainScreen,
	renderToSnapshot,
	stripAnsi,
	makeMockTheme,
	assertWithinWidth,
	dispatchInput,
} from '../../../src/tui-testing/index.js';
import {
	COMMIT_SELECTOR_MAX_ITEMS,
	COMMIT_SELECTOR_ROWS,
	commitSelectorHint,
	commitSelectorKeyHint,
	createCommitSelectorComponent,
	formatCommitLabel,
	CommitItem,
	CommitSelectorMode,
} from '../../../extensions/verification/review/selectors.js';
import { getRecentCommits } from '../../../extensions/verification/review/git.js';

/** 前 7 位互不相同：行首 sha 前缀可用来标识具体某一行。 */
const COMMITS: CommitItem[] = Array.from({ length: 30 }, (_, i) => ({
	sha: (i + 1).toString(16).padStart(7, '0').padEnd(40, 'f'),
	title: `feat: 第 ${i + 1} 条提交`,
	time: `11-${String((i % 28) + 1).padStart(2, '0')} 0${i % 10}:${String(i % 60).padStart(2, '0')}`,
}));

/** 行尾时间列：`MM-DD HH:mm` 锚在行末（右对齐）。 */
const TRAILING_TIME = /[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/;

function mount(
	mode: CommitSelectorMode,
	opts: {
		width?: number;
		commits?: CommitItem[];
		loadMore?: () => Promise<CommitItem[] | null>;
		requestRender?: () => void;
	} = {},
): {
	component: ReturnType<typeof createCommitSelectorComponent>;
	tui: TuiMainScreen;
	picked: CommitItem[];
	cancelled: () => number;
	lines: () => string[];
} {
	const width = opts.width ?? 80;
	const picked: CommitItem[] = [];
	let cancelledCount = 0;
	const component = createCommitSelectorComponent({
		commits: opts.commits ?? COMMITS,
		mode,
		theme: makeMockTheme(),
		keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
		onSelect: (item) => picked.push(item),
		onCancel: () => {
			cancelledCount += 1;
		},
		...(opts.loadMore ? { loadMore: opts.loadMore } : {}),
		...(opts.requestRender ? { requestRender: opts.requestRender } : {}),
	});
	const tui = new TuiMainScreen(new MockTerminal(width, 40));
	tui.addChild(component);
	tui.setFocus(component);
	return {
		component,
		tui,
		picked,
		cancelled: () => cancelledCount,
		lines: () => renderToSnapshot(tui, width, 40),
	};
}

describe('commitSelectorHint', () => {
	it('两种入口模式的说明文案不同，且都不是空串', () => {
		const single = commitSelectorHint('single');
		const since = commitSelectorHint('since');
		expect(single.trim().length).toBeGreaterThan(0);
		expect(since.trim().length).toBeGreaterThan(0);
		expect(single).not.toBe(since);
	});
});

describe('createCommitSelectorComponent 渲染', () => {
	it.each([80, 120])('%i 宽不超宽且行数恒等于预算', (width) => {
		const { lines } = mount('since', { width });
		const snapshot = lines();
		assertWithinWidth(snapshot, width);
		expect(snapshot.length).toBe(COMMIT_SELECTOR_ROWS);
	});

	it('两种入口模式的行数相同（说明行恒定，不随文案变长而多行）', () => {
		const single = mount('single').lines();
		const since = mount('since').lines();
		expect(single.length).toBe(since.length);
	});

	it('说明行按入口模式渲染出可读文案', () => {
		const sinceText = stripAnsi(mount('since').lines().join('\n'));
		expect(sinceText).toContain(commitSelectorHint('since'));
		const singleText = stripAnsi(mount('single').lines().join('\n'));
		expect(singleText).toContain(commitSelectorHint('single'));
	});

	it('滚动到中段后行数不抖动（SelectList 的条件滚动行被补齐）', () => {
		const mounted = mount('since');
		const before = mounted.lines();
		for (let i = 0; i < 5; i++) dispatchInput(mounted.tui, '\x1b[B');
		const after = mounted.lines();
		expect(after.length).toBe(before.length);
		expect(after.length).toBe(COMMIT_SELECTOR_ROWS);
	});

	it('筛选无匹配时行数同样恒定，并给出可读空态', () => {
		const { tui, lines } = mount('single');
		for (const ch of 'zzzz') dispatchInput(tui, ch);
		const snapshot = lines();
		expect(snapshot.length).toBe(COMMIT_SELECTOR_ROWS);
		expect(stripAnsi(snapshot.join('\n'))).toContain('没有匹配的提交');
	});

	it('提交只有一条时行数仍恒定（列表区被补空行）', () => {
		const { lines } = mount('single', { commits: COMMITS.slice(0, 1) });
		expect(lines().length).toBe(COMMIT_SELECTOR_ROWS);
	});
});

describe('提交行的时间列', () => {
	const commitRows = (width: number, commits: CommitItem[] = COMMITS): string[] =>
		mount('single', { width, commits })
			.lines()
			.map((line) => stripAnsi(line))
			.filter((line) => /^[→ ]{2}[0-9a-f]{7} /.test(line));

	it.each([80, 120])('%i 宽：每条可见提交都带 MM-DD HH:mm，且时间贴行尾', (width) => {
		const rows = commitRows(width);
		expect(rows.length).toBe(10); // 列表区固定 10 行
		for (const row of rows) {
			expect(row).toMatch(TRAILING_TIME);
			// 贴右边界（row = 选中前缀 2 + SelectList 给的 maxWidth），右对齐才成立
			expect(visibleWidth(row)).toBe(width - 2);
		}
	});

	it('窄终端下压缩的是备注，时间仍在行尾（不被挤掉）', () => {
		const long: CommitItem[] = [
			{
				sha: COMMITS[0]!.sha,
				// 168 列：宽 200 装得下（可用 176 列），宽 50 必然截断
				title: `feat: ${'很长很长的提交备注'.repeat(9)}`,
				time: '11-23 14:05',
			},
		];
		const [narrow] = commitRows(50, long);
		expect(narrow).toBeDefined();
		expect(narrow).toContain('…'); // 备注被截断
		expect(narrow!.endsWith('11-23 14:05')).toBe(true); // 时间完整且在行尾

		const [wide] = commitRows(200, long);
		expect(wide).not.toContain('…'); // 宽度充裕时不压缩备注
	});

	it('时间列不参与筛选：纯数字查询不会因时间命中所有提交', () => {
		// sha / 标题全是字母：只有时间串里合数字，所以「命中」等于「时间进了 haystack」。
		const letters: CommitItem[] = [
			{ sha: 'a'.repeat(40), title: 'feat: 无数字标题', time: '11-23 14:05' },
			{ sha: 'b'.repeat(40), title: 'fix: 也没有数字', time: '12-01 09:59' },
		];
		const mounted = mount('single', { commits: letters });
		// 先确认时间列真的渲染了（下面断言的空态不能是「时间根本没画」造成）
		expect(stripAnsi(mounted.lines().join('\n'))).toContain('11-23 14:05');
		for (const ch of '1') dispatchInput(mounted.tui, ch);
		expect(stripAnsi(mounted.lines().join('\n'))).toContain('没有匹配的提交');
	});
});

describe('formatCommitLabel', () => {
	const commit: CommitItem = {
		sha: 'abcdef1234',
		title: 'fix: 一条很长的备注信息',
		time: '07-04 09:05',
	};

	it.each([20, 24, 30, 40, 80])('宽度 %i 下不超宽，且时间始终保留', (width) => {
		const line = formatCommitLabel(commit, width);
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(line).toContain('07-04 09:05');
	});

	it('宽度充裕时备注完整，时间对齐到最后一列', () => {
		const line = formatCommitLabel(commit, 60);
		expect(line).toContain(commit.title);
		expect(visibleWidth(line)).toBe(60);
		expect(line).toMatch(TRAILING_TIME);
	});

	it('非当年时间带年份时仍贴行尾且不超宽（宽度按实际列数算）', () => {
		const line = formatCommitLabel(
			{ sha: commit.sha, title: commit.title, time: '2024-11-23 14:05' },
			60,
		);
		expect(visibleWidth(line)).toBe(60);
		expect(line.endsWith('2024-11-23 14:05')).toBe(true);
	});

	it('没有时间时退化为单段文案（不抛错、不出现时间列）', () => {
		const line = formatCommitLabel({ sha: commit.sha, title: commit.title }, 40);
		expect(line).toContain('abcdef1');
		expect(line).not.toMatch(TRAILING_TIME);
	});
});

/**
 * `git log` 解析：时间列的数据来源。
 *
 * 上面所有用例的时间都是手写的，这条链路一旦坏（`%aI` 没了、`--pretty` 被改回 `--oneline`、
 * `%x1f` 拆分错位），表现不是报错而是**时间列静默变空**——只能在这里钉住。
 */
describe('getRecentCommits 解析（%x1f 三字段）', () => {
	const SEP = '\x1f';
	const THIS_YEAR = new Date().getFullYear();

	const stub = (stdout: string, code = 0, calls: string[][] = []) =>
		({
			exec: async (_command: string, args: string[]) => {
				calls.push(args);
				return { stdout, stderr: '', code };
			},
		}) as never;

	it('按 %x1f 拆分 sha / 时间 / 备注，且备注里的空格原样保留', async () => {
		const rows = await getRecentCommits(
			stub(
				[
					`a1b2c3d${SEP}${THIS_YEAR}-03-04T05:06:00+00:00${SEP}feat: 带 多个 空格的 备注`,
					`e4f5a6b${SEP}${THIS_YEAR}-03-05T06:07:00+00:00${SEP}fix: 第二条`,
				].join('\n'),
			),
		);
		expect(rows).toHaveLength(2);
		expect(rows![0]!.sha).toBe('a1b2c3d');
		expect(rows![0]!.title).toBe('feat: 带 多个 空格的 备注');
		expect(rows![1]!.title).toBe('fix: 第二条');
		// 当年不补年份（具体时分取决于本机时区，只钉形状）
		expect(rows![0]!.time).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
	});

	it('非当年补年份（跨年不能渲染成同一行）', async () => {
		const rows = await getRecentCommits(
			stub(`a1b2c3d${SEP}2001-03-04T05:06:00+00:00${SEP}feat: 很早的提交`),
		);
		expect(rows![0]!.time).toMatch(/^2001-\d{2}-\d{2} \d{2}:\d{2}$/);
	});

	it('请求参数带时间字段，分页时带 --skip', async () => {
		const calls: string[][] = [];
		await getRecentCommits(stub('', 0, calls), 20, 40);
		const args = calls[0]!.join(' ');
		expect(args).toContain('--pretty=format:%H%x1f%aI%x1f%s');
		expect(args).toContain('-n 20');
		expect(args).toContain('--skip=40');
	});

	it('git 非零退出返回 null（读取失败 ≠ 到底）', async () => {
		expect(await getRecentCommits(stub('', 1))).toBeNull();
	});

	it('空输出返回空数组（成功但无提交）', async () => {
		expect(await getRecentCommits(stub(''))).toEqual([]);
	});
});

describe('createCommitSelectorComponent 键位', () => {
	it('↓ 移动后回车选中的是第二条提交', () => {
		const { tui, picked } = mount('since');
		dispatchInput(tui, '\x1b[B');
		dispatchInput(tui, '\r');
		expect(picked.map((c) => c.sha)).toEqual([COMMITS[1]!.sha]);
	});

	it('Esc 取消（不触发 onSelect）', () => {
		const { tui, picked, cancelled } = mount('single');
		dispatchInput(tui, '\x1b');
		expect(picked).toEqual([]);
		expect(cancelled()).toBe(1);
	});

	it('输入字符进入筛选：不触发选中也不改变行数', () => {
		const { tui, picked, lines } = mount('since');
		for (const ch of '第 3') dispatchInput(tui, ch);
		expect(picked).toEqual([]);
		expect(lines().length).toBe(COMMIT_SELECTOR_ROWS);
	});
});

/** 让 `handleInput` 里 fire-and-forget 的加载跑完。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function laterCommits(from: number, count: number): CommitItem[] {
	return Array.from({ length: count }, (_, i) => {
		const n = from + i;
		return { sha: n.toString(16).padStart(40, 'f'), title: `feat: 更早的第 ${n} 条` };
	});
}

describe('触底加载（连续滚动）', () => {
	it('光标在末项时按 ↓ 加载下一批，光标前移一位', async () => {
		let calls = 0;
		const mounted = mount('since', {
			commits: laterCommits(0, 3),
			loadMore: async () => {
				calls += 1;
				return laterCommits(100, 20);
			},
		});
		// 3 条：两次 ↓ 到末项，第三次 ↓ 触发加载
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		expect(calls).toBe(0);
		expect(mounted.component.loadedCount()).toBe(3);
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(1);
		expect(mounted.component.loadedCount()).toBe(23);
		// 光标落到新加载的第一条：直接回车应当选中它
		dispatchInput(mounted.tui, '\r');
		expect(mounted.picked[0]?.sha).toBe(laterCommits(100, 1)[0]!.sha);
	});

	it('筛选框有内容时不触发加载（筛选只作用于已加载集合）', async () => {
		let calls = 0;
		const mounted = mount('since', {
			commits: laterCommits(0, 3),
			loadMore: async () => {
				calls += 1;
				return laterCommits(100, 20);
			},
		});
		for (const ch of 'feat') dispatchInput(mounted.tui, ch);
		for (let i = 0; i < 8; i++) dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(0);
		expect(mounted.component.loadedCount()).toBe(3);
	});

	it('已到 1000 条上限时不再请求，提示行换成可执行指引（不新增行）', async () => {
		let calls = 0;
		const mounted = mount('since', {
			commits: laterCommits(0, COMMIT_SELECTOR_MAX_ITEMS),
			loadMore: async () => {
				calls += 1;
				return laterCommits(5000, 20);
			},
		});
		const text = () => stripAnsi(mounted.lines().join('\n'));
		// 直接断言上限文案本身。原先用 `commitSelectorKeyHint('capped').slice(0, 12)`，
		// 取到的是「回车选中 · ESC 取」——exhausted / failed 两种状态也以它开头，
		// 除了 more 态什么也没排除，等于没断言上限。
		expect(text()).toContain(`已到 ${COMMIT_SELECTOR_MAX_ITEMS} 条`);
		expect(mounted.component.loadedCount()).toBe(COMMIT_SELECTOR_MAX_ITEMS);

		// 必须先真的走到末项，否则 atLoadedEnd() 恒为 false、下面的 calls===0 恒真（假绿）。
		// PgDn 每页 10 条 → 100 次正好到第 1000 项；滚动信息行 (1000/1000) 是「确实在末项」的
		// 可观测证据，不靠推断。
		for (let i = 0; i < 100; i++) dispatchInput(mounted.tui, '\x1b[6~');
		expect(text()).toContain('(1000/1000)');

		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(0);
		expect(mounted.component.loadedCount()).toBe(COMMIT_SELECTOR_MAX_ITEMS);
		expect(mounted.lines().length).toBe(COMMIT_SELECTOR_ROWS);
	});

	it('git 已无更早提交时标记到底，且不再重复请求', async () => {
		let calls = 0;
		const mounted = mount('single', {
			commits: laterCommits(0, 2),
			loadMore: async () => {
				calls += 1;
				return [];
			},
		});
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(1);
		expect(stripAnsi(mounted.lines().join('\n'))).toContain(
			commitSelectorKeyHint('exhausted').slice(0, 8),
		);
		for (let i = 0; i < 3; i++) dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(1);
		expect(mounted.lines().length).toBe(COMMIT_SELECTOR_ROWS);
	});

	it('PgDn 仍是列表内翻页（真的移动了），且不触发加载', async () => {
		let calls = 0;
		const mounted = mount('since', {
			commits: laterCommits(0, 30),
			loadMore: async () => {
				calls += 1;
				return laterCommits(100, 20);
			},
		});
		const text = () => stripAnsi(mounted.lines().join('\n'));
		expect(text()).toContain('(1/30)');
		// 一次 PgDn = 一页（maxVisible 10）→ 选中项应到第 11 项。
		// 断言下标真的变了，否则「不触发加载」在 PgDn 完全失效时也恒真（本条曾是假绿）。
		dispatchInput(mounted.tui, '\x1b[6~');
		expect(text()).toContain('(11/30)');
		for (let i = 0; i < 4; i++) dispatchInput(mounted.tui, '\x1b[6~');
		await flush();
		expect(calls).toBe(0);
		expect(mounted.component.loadedCount()).toBe(30);
	});
});

describe('异步加载后的重绘（不请求帧 = 新列表停在屏幕外）', () => {
	it('触底加载落地后自己请求一帧', async () => {
		let renders = 0;
		const mounted = mount('since', {
			commits: laterCommits(0, 3),
			requestRender: () => {
				renders += 1;
			},
			loadMore: async () => laterCommits(100, 20),
		});
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(mounted.component.loadedCount()).toBe(3);
		expect(renders).toBe(0);
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(mounted.component.loadedCount()).toBe(23);
		// 关键断言：加载完成后必须有一帧，否则 selectedIndex 已前移而屏幕还是旧列表
		expect(renders).toBe(1);
	});
});

describe('加载失败与「到底」是两件事', () => {
	it('读取失败不标记到底：提示可重试，且已加载集合不变', async () => {
		let calls = 0;
		const mounted = mount('single', {
			commits: laterCommits(0, 2),
			loadMore: async () => {
				calls += 1;
				return calls === 1 ? null : laterCommits(100, 20);
			},
		});
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(1);
		expect(mounted.component.loadedCount()).toBe(2);
		const text = () => stripAnsi(mounted.lines().join('\n'));
		expect(text()).toContain(commitSelectorKeyHint('failed').slice(0, 12));
		// 「读取失败」不能被渲染成「已到最早的提交」这类确定性假结论
		expect(text()).not.toContain('已到最早的提交');
		expect(mounted.lines().length).toBe(COMMIT_SELECTOR_ROWS);

		// 失败后仍可重试：再按一次 ↓ 就应该拿到数据（而不是永久「已到最早」）
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(calls).toBe(2);
		expect(mounted.component.loadedCount()).toBe(22);
		expect(text()).not.toContain(commitSelectorKeyHint('failed').slice(0, 12));
	});
});

describe('窄终端下行数仍受预算约束', () => {
	it.each([40, 50])('%i 宽：固定文案保持单行，行数不超预算', (width) => {
		const snapshot = mount('since', { width }).lines();
		expect(snapshot.length).toBe(COMMIT_SELECTOR_ROWS);
	});

	it.each([40, 50])('%i 宽：到顶提示的关键文案仍在（不能被折行裁掉）', (width) => {
		const mounted = mount('since', {
			width,
			commits: laterCommits(0, COMMIT_SELECTOR_MAX_ITEMS),
		});
		const text = stripAnsi(mounted.lines().join('\n'));
		expect(mounted.lines().length).toBe(COMMIT_SELECTOR_ROWS);
		// 唯一的可执行兜底：别被「回车选中 · ESC 取消」挤掉
		expect(text).toContain('对比基');
	});

	it.each([40, 50])('%i 宽：读取失败时「按 ↓ 重试」仍在', async (width) => {
		const mounted = mount('single', {
			width,
			commits: laterCommits(0, 2),
			loadMore: async () => null,
		});
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		await flush();
		expect(mounted.lines().length).toBe(COMMIT_SELECTOR_ROWS);
		expect(stripAnsi(mounted.lines().join('\n'))).toContain('重试');
	});
});

describe('加载在途时的按键不会被 SelectList 末项 wrap 吃掉', () => {
	it('连按两次 ↓ 不会把光标弹回列表顶部', async () => {
		let release: (() => void) | null = null;
		const mounted = mount('since', {
			commits: laterCommits(0, 3),
			loadMore: async () => {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return laterCommits(100, 20);
			},
		});
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B');
		dispatchInput(mounted.tui, '\x1b[B'); // 触发加载（此刻在途）
		dispatchInput(mounted.tui, '\x1b[B'); // 在途期间再按一次
		release!();
		await flush();
		// 光标应停在第一批新提交（index 3），而不是被 wrap 回 0
		dispatchInput(mounted.tui, '\r');
		expect(mounted.picked[0]?.sha).toBe(laterCommits(100, 1)[0]!.sha);
	});
});
