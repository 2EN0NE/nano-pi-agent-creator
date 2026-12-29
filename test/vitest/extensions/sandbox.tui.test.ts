/**
 * sandbox — `/sandbox` 多级面板（TUI 规范）与视图模型
 *
 * 验收口径（docs/ui/template-ui/tui-compliance-checklist.md ①）：
 *   - 顶边框嵌插件英文名（`── sandbox `），底边框纯横线，无方角、无左右竖线
 *   - 2+ 宽度（80/120）下每行不超宽；总行数恒定（切分类 / 展开详情都不抖）
 *   - 一级分类 tab：`←`/`→`/`Tab` 切换；二级列表 `↑↓` 移动、`Enter` 展开详情
 *   - `?` 直接进帮助分类；`Esc`/`q` 关闭
 *   - 非 TUI 会话退回纯文本（fallbackLines）
 */
import { homedir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	SandboxPanel,
	renderPanelLines,
	showSandboxPanel,
} from '../../../extensions/security/sandbox/ui/panel.js';
import {
	SANDBOX_TABS,
	buildSandboxViewModel,
	buildTabRows,
	viewModelToLines,
} from '../../../extensions/security/sandbox/ui/view-model.js';
import { DenialCounter } from '../../../extensions/security/sandbox/policy/denials.js';

const plainTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

const DOWN = '\u001b[B';
const RIGHT = '\u001b[C';
const LEFT = '\u001b[D';

function makeModel(overrides: Partial<Parameters<typeof buildSandboxViewModel>[0]> = {}) {
	const denials = new DenialCounter();
	denials.record('read', '读取被拒绝：凭据路径 ~/.ssh/id_rsa');
	denials.record('write', '写越界：/Users/x/leak.txt 不在可写白名单');
	return buildSandboxViewModel({
		activation: { state: 'active' },
		backend: 'seatbelt',
		trust: { trusted: true, source: '已信任（trust.json 记录或本会话确认）' },
		denials,
		policy: {
			enabled: true,
			anchor: '/work/proj',
			network: {
				mode: 'allowlist',
				allowedDomains: ['registry.npmjs.org', 'pypi.org'],
				deniedDomains: ['evil.test'],
			},
			filesystem: {
				denyRead: ['/home/u/.ssh', '/home/u/.aws'],
				allowRead: [],
				allowWrite: ['/work/proj', '/home/u/.cache', '/tmp'],
				denyWrite: ['/work/proj/.git/hooks', '/work/proj/.env'],
			},
			warnings: ['测试告警：未知键 foo'],
			sources: [
				{
					key: 'filesystem.allowWrite',
					file: '/work/proj/.pi/extensions-data/sandbox/config.json',
					level: 'cwd',
					value: '/work/proj',
				},
				{
					key: 'filesystem.denyWrite',
					file: 'default',
					level: '内置硬 deny',
					value: '.git/hooks',
				},
			],
		},
		...overrides,
	});
}

describe('/sandbox 多级面板渲染', () => {
	it('80 / 120 宽度下不超宽', () => {
		for (const width of [80, 120]) {
			assertWithinWidth(renderPanelLines({ model: makeModel() }, width), width);
			assertWithinWidth(renderPanelLines({ model: makeModel(), maxRows: 6 }, width), width);
		}
	});

	it('顶边框嵌名、底边框纯横线、无方角与左右竖线', () => {
		const rendered = renderPanelLines({ model: makeModel() }, 90).map(stripAnsi);
		expect(rendered[0].startsWith('── sandbox ')).toBe(true);
		expect(rendered.at(-1)).toMatch(/^─+$/);
		const all = rendered.join('\n');
		for (const bad of ['│', '┌', '┐', '└', '┘', '╭', '╮', '╰', '╯']) {
			expect(all).not.toContain(bad);
		}
	});

	it('一级分类 tab 全在，且当前分类高亮，其余 dim', () => {
		const text = renderPanelLines({ model: makeModel() }, 90).map(stripAnsi).join('\n');
		for (const tab of SANDBOX_TABS) expect(text).toContain(`[${tab.label}]`);
		expect(text).toContain('启用状态：[x] 已启用');
	});

	it('总行数恒定：切分类 / 展开详情 / 内容多少都不改变高度', () => {
		const panel = new SandboxPanel({ model: makeModel(), maxRows: 8 }, plainTheme, () => {});
		const base = panel.render(90).length;
		for (let i = 0; i < SANDBOX_TABS.length - 1; i += 1) {
			panel.handleInput(RIGHT);
			expect(panel.render(90).length).toBe(base);
		}
		panel.handleInput(LEFT);
		panel.handleInput('\r'); // Enter 展开（状态页第一行无 detail 时不动）
		expect(panel.render(90).length).toBe(base);

		const few = renderPanelLines({ model: makeModel(), maxRows: 8 }, 90).length;
		const more = renderPanelLines(
			{ model: makeModel({ policy: undefined }), maxRows: 8 },
			90,
		).length;
		expect(more).toBe(few);
	});
});

describe('/sandbox 多级面板导航', () => {
	it('→ / ← / Tab 切分类，← 从第一个回到最后一个（循环）', () => {
		const panel = new SandboxPanel({ model: makeModel() }, plainTheme, () => {});
		expect(panel.render(90).join('\n')).toContain('启用状态');

		panel.handleInput(RIGHT);
		expect(panel.render(90).join('\n')).toContain('档位：allowlist');

		panel.handleInput(LEFT);
		expect(panel.render(90).join('\n')).toContain('启用状态');

		panel.handleInput(LEFT); // 从第一个再往左 → 帮助（最后一个分类）
		expect(panel.render(90).join('\n')).toContain('/sandbox on');
	});

	it('Shift+Tab 反向切分类，Tab 正向且首尾循环', () => {
		const panel = new SandboxPanel({ model: makeModel() }, plainTheme, () => {});
		panel.handleInput('\t');
		expect(panel.render(90).join('\n')).toContain('档位：allowlist');
		panel.handleInput('\x1b[Z');
		expect(panel.render(90).join('\n')).toContain('启用状态');
		panel.handleInput('\x1b[Z');
		expect(panel.render(90).join('\n')).toContain('/sandbox on');
		panel.handleInput('\t');
		expect(panel.render(90).join('\n')).toContain('启用状态');
	});

	it('Enter 展开详情，再按收起（master-detail）', () => {
		const panel = new SandboxPanel(
			{ model: makeModel(), initialTab: 'sources', maxRows: 10 },
			plainTheme,
			() => {},
		);
		const before = panel.render(100).map(stripAnsi).join('\n');
		expect(before).toContain('filesystem.allowWrite：/work/proj');
		expect(before).not.toContain('extensions-data/sandbox/config.json');

		panel.handleInput('\r');
		expect(panel.render(100).map(stripAnsi).join('\n')).toContain(
			'extensions-data/sandbox/config.json',
		);

		panel.handleInput('\r');
		expect(panel.render(100).map(stripAnsi).join('\n')).not.toContain(
			'extensions-data/sandbox/config.json',
		);
	});

	it('↑↓ 移动选中项，且选中项始终留在可见窗口内', () => {
		const panel = new SandboxPanel(
			{ model: makeModel(), initialTab: 'filesystem', maxRows: 5 },
			plainTheme,
			() => {},
		);
		const total = 1 + 2 + 1 + 0 + 1 + 3 + 1 + 2; // 读拒绝 2 + 读放行 0 + 写允许 3 + 写拒绝 2 + 4 个分组行
		for (let i = 0; i < total - 1; i += 1) panel.handleInput(DOWN);
		const lines = panel.render(90).map(stripAnsi);
		// 最后一行内容（写拒绝的第二条）必须出现在窗口里，否则说明光标跑出视口
		expect(lines.join('\n')).toContain('/work/proj/.env');
		expect(lines.join('\n')).toContain(' > ');
	});

	it('先展开一条详情再滚到底：选中行仍在窗口内（cursor 与 offset 同坐标系）', () => {
		const panel = new SandboxPanel(
			{ model: makeModel(), initialTab: 'filesystem', maxRows: 5 },
			plainTheme,
			() => {},
		);
		// 第 5 行（写允许 `/work/proj`）是带 detail 的配置条目：展开后扁平行整体后移一位
		for (let i = 0; i < 5; i += 1) panel.handleInput(DOWN);
		panel.handleInput('\r');
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('来源：');
		// 再滚到最后一行：若仍拿行下标与扁平行下标相比，这一行会被挤出窗口
		for (let i = 0; i < 5; i += 1) panel.handleInput(DOWN);
		const lines = panel.render(90).map(stripAnsi);
		expect(lines.join('\n')).toContain('/work/proj/.env');
		expect(lines.join('\n')).toContain(' > ');
	});

	it('`?` 直接进帮助分类，列出全部子命令', () => {
		const panel = new SandboxPanel({ model: makeModel() }, plainTheme, () => {});
		panel.handleInput('?');
		const text = panel.render(100).join('\n');
		for (const usage of ['/sandbox on', '/sandbox off', '/sandbox allow', '/sandbox ?']) {
			expect(text).toContain(usage);
		}
	});

	it('Esc / q 关闭', () => {
		const onClose = vi.fn();
		const panel = new SandboxPanel({ model: makeModel() }, plainTheme, onClose);
		panel.handleInput('\u001b');
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

describe('showSandboxPanel 入口与文本回退', () => {
	it('TUI 会话开面板，不退回 notify', async () => {
		const notify = vi.fn();
		const custom = vi.fn(async (factory: unknown) => {
			const build = factory as (
				tui: unknown,
				theme: typeof plainTheme,
				kb: unknown,
				done: (v: unknown) => void,
			) => SandboxPanel;
			const panel = build({}, plainTheme, {}, () => {});
			expect(panel.render(80)[0]).toContain('── sandbox ');
			return undefined;
		});
		const model = makeModel();
		const used = await showSandboxPanel(
			{ mode: 'tui', hasUI: true, ui: { notify, custom } as never },
			{ model, fallbackLines: viewModelToLines(model) },
		);
		expect(used).toBe(true);
		expect(notify).not.toHaveBeenCalled();
	});

	it('非 TUI 会话退回文本 notify（内容与面板同源）', async () => {
		const notify = vi.fn();
		const custom = vi.fn();
		const model = makeModel();
		const used = await showSandboxPanel(
			{ mode: 'rpc', hasUI: true, ui: { notify, custom } as never },
			{ model, fallbackLines: viewModelToLines(model) },
		);
		expect(used).toBe(false);
		expect(custom).not.toHaveBeenCalled();
		const text = String(notify.mock.calls[0][0]);
		expect(text).toContain('沙箱状态：active');
		expect(text).toContain('拦截：2 次');
		expect(text).toContain('锚点（cwd）：/work/proj');
	});

	it('视图模型：未解析策略时也能渲染（失败/停用态）', () => {
		const model = buildSandboxViewModel({
			activation: { state: 'failed', reason: '沙箱初始化失败：boom' },
			backend: 'seatbelt',
			dependencies: { ok: false },
		});
		const text = renderPanelLines({ model }, 90).map(stripAnsi).join('\n');
		expect(text).toContain('失败');
		// failed 态下失败原因与依赖探测直接可见，不藏进折叠 detail
		expect(text).toContain('失败原因：沙箱初始化失败：boom');
		expect(text).toContain('依赖探测：缺失（未找到 rg）');
		expect(viewModelToLines(model).join('\n')).toContain('原因：沙箱初始化失败：boom');
	});

	it('失败态状态页：配置启用消歧、重试提示、拦截记录带本地时间与连带拒绝标注，且不超宽', () => {
		const denials = new DenialCounter();
		const at = new Date(2026, 11, 25, 23, 41, 0).getTime();
		// 用显式 failClosed 标记（不依赖消息文本前缀），验证即使文案改动仍识别为连带拒绝
		denials.record('exec', '后端未初始化，命令已拒绝执行（任意文案）', {
			at,
			failClosed: true,
		});
		const model = makeModel({
			activation: {
				state: 'failed',
				reason: '沙箱初始化失败：Sandbox dependencies are not available on this system. Required: ripgrep (rg).',
			},
			dependencies: { ok: false },
			denials,
		});
		for (const width of [80, 120, 160]) {
			assertWithinWidth(renderPanelLines({ model }, width), width);
		}
		// 宽屏（160 列）下不应在视图模型层被 .length 预截断掉完整原因
		const wide = renderPanelLines({ model }, 160).map(stripAnsi).join('\n');
		expect(wide).toContain('Required: ripgrep (rg).');

		const rows = buildTabRows(model, 'status');
		expect(rows[0]?.detail).toContain('重试初始化');
		expect(rows.some((r) => r.label.includes('失败原因：沙箱初始化失败：'))).toBe(true);
		expect(
			rows.some((r) => r.label.includes('配置启用：是（配置位为开启，但实际初始化失败）')),
		).toBe(true);
		expect(rows.some((r) => r.label.includes('拒绝次数：1 次（含 fail-closed 连带拒绝'))).toBe(
			true,
		);
		const denialRow = rows.find((r) => r.label.startsWith('拦截记录：'));
		expect(denialRow?.label).toContain('23:41');
		expect(denialRow?.label).toContain('连带拒绝');
		expect(denialRow?.detail).toContain('fail-closed 连带拒绝');

		// 非 TUI 纯文本回退与面板同源：同样区分拒绝次数与连带拒绝
		const plain = viewModelToLines(model).join('\n');
		expect(plain).toContain('拒绝：1 次（最近：连带拒绝');
		expect(plain).toContain('[23:41] 连带拒绝');
		expect(plain).toContain('fail-closed 连带拒绝');
	});
});

describe('黑白名单的 TUI 编辑（a 追加 / d 删除）', () => {
	const HOME = homedir();
	const CFG = '/proj/.pi/extensions-data/sandbox/config.json';

	/**
	 * 编辑用模型：锚点取真实存在的 HOME——canonicalize 对不存在的路径会解析到最近存在的祖先，
	 * 用假路径当锚点会让「配置条目」与「内置条目」的规范化结果都对不上。
	 */
	function editModel(): ReturnType<typeof buildSandboxViewModel> {
		return buildSandboxViewModel({
			activation: { state: 'active' },
			backend: 'seatbelt',
			trust: { trusted: true, source: '已信任' },
			policy: {
				enabled: true,
				anchor: HOME,
				network: {
					mode: 'allowlist',
					allowedDomains: ['registry.npmjs.org'],
					deniedDomains: [],
				},
				filesystem: {
					denyRead: [],
					allowRead: [],
					allowWrite: [HOME, '/tmp'],
					denyWrite: [],
				},
				warnings: [],
				sources: [
					{ key: 'filesystem.allowWrite', file: CFG, level: 'cwd', value: '.' },
					{
						key: 'filesystem.allowWrite',
						file: 'default',
						level: '内置默认',
						value: '/tmp',
					},
					{
						key: 'network.allowedDomains',
						file: 'default',
						level: '内置默认',
						value: 'registry.npmjs.org',
					},
				],
			},
		});
	}

	/** 选中某一 tab 里 label 匹配的行。 */
	function selectRow(panel: SandboxPanel, rows: { label: string }[], label: string): void {
		const at = rows.findIndex((row) => row.label.trim() === label);
		expect(at).toBeGreaterThanOrEqual(0);
		for (let i = 0; i < at; i += 1) panel.handleInput(DOWN);
	}

	it('视图模型：配置条目带 file/level 且可删，内置条目 locked', () => {
		const rows = buildTabRows(editModel(), 'filesystem');
		const configured = rows.find((row) => row.label.trim() === HOME);
		expect(configured?.edit).toMatchObject({
			key: 'allowWrite',
			value: '.',
			file: CFG,
			level: 'cwd',
			locked: false,
		});

		const builtin = rows.find((row) => row.label.trim() === '/tmp');
		expect(builtin?.edit?.locked).toBe(true);
		expect(builtin?.detail).toContain('内置，不可删');

		const group = rows.find((row) => row.label.startsWith('写允许：'));
		expect(group?.groupKey).toBe('allowWrite');
	});

	it('d 在内置条目上只提示，不调用删除', () => {
		const remove = vi.fn();
		const model = editModel();
		const panel = new SandboxPanel(
			{ model, initialTab: 'filesystem', actions: { add: vi.fn(), remove } },
			plainTheme,
			() => {},
		);
		selectRow(panel, buildTabRows(model, 'filesystem'), '/tmp');
		panel.handleInput('d');
		expect(remove).not.toHaveBeenCalled();
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('内置规则不可删');
	});

	it('d 在配置条目上调用删除，并渲染回执与新模型', async () => {
		const model = editModel();
		const next = { ...model, filesystem: { ...model.filesystem, allowWrite: ['/tmp'] } };
		const remove = vi.fn(async (edit: { value: string }) => ({
			model: next,
			notice: `已从配置删除 ${edit.value}`,
		}));
		const panel = new SandboxPanel(
			{ model, initialTab: 'filesystem', actions: { add: vi.fn(), remove } },
			plainTheme,
			() => {},
		);
		selectRow(panel, buildTabRows(model, 'filesystem'), HOME);
		panel.handleInput('d');
		await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));

		const called = remove.mock.calls[0] as unknown as [{ key: string; value: string }];
		expect(called[0]).toMatchObject({ key: 'allowWrite', value: '.' });
		const text = panel.render(90).map(stripAnsi).join('\n');
		expect(text).toContain('已从配置删除');
		expect(text).not.toContain(`  ${HOME}`);
	});

	it('a 在分组行上按该分组键追加；在帮助页给出提示', async () => {
		const add = vi.fn(async (key: string) => ({ model: editModel(), notice: `已加 ${key}` }));
		const model = editModel();
		const panel = new SandboxPanel(
			{ model, initialTab: 'network', actions: { add, remove: vi.fn() } },
			plainTheme,
			() => {},
		);
		selectRow(panel, buildTabRows(model, 'network'), '允许域名：1 条');
		panel.handleInput('a');
		await vi.waitFor(() => expect(add).toHaveBeenCalledWith('allowedDomains'));

		const helpPanel = new SandboxPanel(
			{ model, initialTab: 'help', actions: { add: vi.fn(), remove: vi.fn() } },
			plainTheme,
			() => {},
		);
		helpPanel.handleInput('a');
		expect(helpPanel.render(90).map(stripAnsi).join('\n')).toContain('没有可追加的名单');
	});

	it('取消编辑（actions 返回 null）给出「已取消」而不是假装成功', async () => {
		const add = vi.fn(async () => null);
		const model = editModel();
		const panel = new SandboxPanel(
			{ model, initialTab: 'network', actions: { add, remove: vi.fn() } },
			plainTheme,
			() => {},
		);
		selectRow(panel, buildTabRows(model, 'network'), '允许域名：1 条');
		panel.handleInput('a');
		await vi.waitFor(() => expect(add).toHaveBeenCalled());
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('已取消');
	});
});

describe('面板里的开关（状态页第一行 Space）', () => {
	it('状态页第一行带 toggle 动作与 Space 提示', () => {
		const rows = buildTabRows(makeModel(), 'status');
		expect(rows[0]?.action).toBe('toggle');
		expect(rows[0]?.detail).toContain('Space');
	});

	it('Space 触发 actions.toggle，并渲染新状态与回执；Enter 只展开详情', async () => {
		const model = makeModel();
		const off = buildSandboxViewModel({
			activation: { state: 'disabled', reason: '本次会话手动禁用' },
			backend: 'seatbelt',
		});
		const toggle = vi.fn(async () => ({ model: off, notice: '已关闭沙箱（本次会话）' }));
		const panel = new SandboxPanel(
			{ model, actions: { add: vi.fn(), remove: vi.fn(), toggle } },
			plainTheme,
			() => {},
		);
		panel.handleInput('\r');
		expect(toggle).not.toHaveBeenCalled();
		panel.handleInput(' ');
		await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(1));
		const text = panel.render(90).map(stripAnsi).join('\n');
		expect(text).toContain('已停用');
		expect(text).toContain('已关闭沙箱');
	});

	it('只读模式（无 actions）下 Enter 走展开，不假装能开关', () => {
		const panel = new SandboxPanel({ model: makeModel() }, plainTheme, () => {});
		panel.handleInput('\r');
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('Space 关闭（本次会话）');
	});
});
