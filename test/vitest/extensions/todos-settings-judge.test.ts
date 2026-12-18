/**
 * todos 完成判定设置（ADR-0162 D1/D3/D5/D7 · 工单 03）
 *
 * 纯取值契约（三态循环、阈值步进与地板不可被配置绕过）+ 主设置页与「完成判定」二级页的 headless 渲染。
 * 判定模型可用性的真实探测与试调用在 e2e（工单 07）里验。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initTheme } from '@earendil-works/pi-coding-agent';
import {
	SettingsPanel,
	mainJudgeRowText,
	nextJudgeMode,
	nextThreshold,
	readJudgeTakeover,
} from '../../../extensions/accuracy/todos/ui/settings.js';
import {
	getJudgeConfig,
	normalizeJudgeMode,
	normalizeJudgeThreshold,
	reloadConfig,
	saveConfig,
} from '../../../extensions/accuracy/todos/config.js';
import { judgeModeLabel } from '../../../extensions/accuracy/todos/storage.js';
import { TodoPanel } from '../../../extensions/accuracy/todos/ui/panel.js';
import { DEFAULT_PLUGIN_CONFIG } from '../../../extensions/accuracy/todos/types.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

beforeAll(() => {
	initTheme('dark');
});

// 配置写入走用户级路径：在**任何** getConfigStore() 之前钉住 HOME，否则会写坏真实用户配置
const home = mkdtempSync(join(tmpdir(), 'todos-settings-home-'));
const originalHome = process.env.HOME;
process.env.HOME = home;

afterAll(() => {
	process.env.HOME = originalHome;
	rmSync(home, { recursive: true, force: true });
});

/** 写一份干净的用户级判定配置（测试之间不串味） */
function setJudgeConfig(config: Record<string, unknown>): void {
	saveConfig(config);
	reloadConfig();
}

const theme: any = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

// ── 三态 ─────────────────────────────────────────────

describe('completion judge modes', () => {
	it('cycles off → remind → judge → off', () => {
		expect(nextJudgeMode('off')).toBe('remind');
		expect(nextJudgeMode('remind')).toBe('judge');
		expect(nextJudgeMode('judge')).toBe('off');
	});

	it('maps labels back to modes', () => {
		expect(judgeModeLabel('judge')).toBe('判定模型');
		expect(judgeModeLabel('off')).toBe('关闭');
	});

	it('defaults to remind and never trusts unknown values', () => {
		expect(DEFAULT_PLUGIN_CONFIG.completionJudge).toBe('remind');
		expect(normalizeJudgeMode(undefined)).toBe('remind');
		expect(normalizeJudgeMode('anything')).toBe('remind');
	});
});

// ── 阈值 ─────────────────────────────────────────────

describe('completion judge threshold', () => {
	it('cannot be configured below the floor', () => {
		expect(normalizeJudgeThreshold(0.1)).toBe(0.7);
		expect(normalizeJudgeThreshold(0)).toBe(0.7);
	});

	it('aligns to the 0.05 step within range', () => {
		expect(normalizeJudgeThreshold(0.93)).toBeCloseTo(0.95, 5);
		expect(normalizeJudgeThreshold(1)).toBe(1);
		expect(normalizeJudgeThreshold(2)).toBe(1);
	});

	it('falls back to the default for garbage', () => {
		expect(normalizeJudgeThreshold('x')).toBe(0.9);
		expect(normalizeJudgeThreshold(Number.NaN)).toBe(0.9);
	});

	it('cycles through the whole range and wraps', () => {
		let value = 0.7;
		const seen = new Set<number>();
		for (let i = 0; i < 7; i++) {
			seen.add(value);
			value = nextThreshold(value);
		}
		expect(value).toBeCloseTo(0.7, 5);
		expect(seen.size).toBe(7);
	});

	it('reads a normalized judge config from raw plugin config', () => {
		const judge = getJudgeConfig({
			...DEFAULT_PLUGIN_CONFIG,
			completionJudge: 'judge',
			completionJudgeThreshold: 0.55,
			completionJudgeProvider: 'typesafe',
			completionJudgeId: 'jev-latest',
		});
		expect(judge.mode).toBe('judge');
		expect(judge.threshold).toBe(0.7);
		expect(judge.provider).toBe('typesafe');
		expect(judge.id).toBe('jev-latest');
	});
});

// ── 主设置页 headless 渲染 ───────────────────────────

describe('SettingsPanel main page', () => {
	it('lists the completion judge entry', () => {
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		const lines = panel.render(60);
		const text = stripAnsi(lines.join('\n'));
		expect(text).toContain('完成判定');
	});

	it('stays within width when narrow (no colour needed to read it)', () => {
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		assertWithinWidth(panel.render(32), 32);
	});
});

// ── 完成判定二级页 headless 渲染（ADR-0162 D7）───────

/** 主设置页 → 下移 3 格（第 4 项 = 完成判定）→ 回车进入二级页 */
function openJudgeSubPage(panel: SettingsPanel): string {
	panel.render(60); // 必须先渲染，mainSettings 才存在
	for (let i = 0; i < 3; i += 1) panel.handleInput('\x1b[B');
	panel.handleInput('\r');
	return stripAnsi(panel.render(60).join('\n'));
}

const fakeRegistry = (classify = vi.fn(async () => ({ stopReason: 'stop', answers: {} }))) => ({
	findOfType: () => ({ provider: 'typesafe', id: 'jev-latest' }),
	getModelsOfType: () => [{ provider: 'typesafe', id: 'jev-latest' }],
	getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
	classify,
});

describe('SettingsPanel judge sub page', () => {
	it('renders mode / threshold / model rows with an Esc hint', () => {
		const text = openJudgeSubPage(new SettingsPanel(theme, { onClose: () => {} }));
		expect(text).toContain('模式:');
		expect(text).toContain('阈值:');
		expect(text).toContain('判定模型:');
		expect(text).toContain('Esc 返回');
	});

	it('says why the model mode is unavailable (no model context)', () => {
		const text = openJudgeSubPage(new SettingsPanel(theme, { onClose: () => {} }));
		expect(text).toContain('无可用的模型上下文');
	});

	it('explains the /ui-decision block and the manual path', () => {
		const text = openJudgeSubPage(
			new SettingsPanel(theme, { onClose: () => {}, readGate: () => null }),
		);
		expect(text).toContain('/ui-decision');
		expect(text).toContain('仍可用「提醒」模式');
	});

	it('stays within width when narrow', () => {
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		panel.render(32);
		for (let i = 0; i < 3; i += 1) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		assertWithinWidth(panel.render(32), 32);
	});

	it('returns to the main page on Esc', () => {
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		openJudgeSubPage(panel);
		panel.handleInput('\x1b');
		const text = stripAnsi(panel.render(60).join('\n'));
		expect(text).toContain('完成判定');
		expect(text).not.toContain('Esc 返回');
	});

	it('never sends a smoke request while /ui-decision forbids it (D5)', async () => {
		const classify = vi.fn(async () => ({ stopReason: 'stop', answers: {} }));
		const panel = new SettingsPanel(theme, { onClose: () => {}, readGate: () => null }, {
			modelRegistry: fakeRegistry(classify),
		} as any);
		openJudgeSubPage(panel);
		// 二级页「模式」项被回车：remind → judge 的开启路径
		await (panel as any).enableJudgeWithSmoke({ label: '' });
		expect(classify).not.toHaveBeenCalled();
		expect(stripAnsi(panel.render(60).join('\n'))).toContain('未开启：已由 /ui-decision 禁用');
	});
});

// ── 键位：Enter 进下一级、Space 切状态（§3.6【强制】）─────

describe('SettingsPanel judge sub page key semantics', () => {
	it('toggles the mode with Space and leaves it alone on Enter', () => {
		setJudgeConfig({ completionJudge: 'off' });
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		openJudgeSubPage(panel);

		// Enter 在模式行不改状态（该行也没有下一级可进）
		panel.handleInput('\r');
		expect(getJudgeConfig().mode).toBe('off');

		panel.handleInput(' ');
		expect(getJudgeConfig().mode).toBe('remind');
		expect(stripAnsi(panel.render(60).join('\n'))).toContain('模式: 提醒');
		panel.dispose();
	});

	it('Space 只对模式行生效：焦点在阈值/模型行时不拨开关', () => {
		// §3.6：Space 改变的是**当前条目**的状态。焦点在阈值行时按 Space 若把模式
		// 拨到 judge，还会顺带发起一次真实试调用——那是「顺手切了个开关」的典型反例。
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		openJudgeSubPage(panel);

		panel.handleInput('\x1b[B'); // → 阈值行
		panel.handleInput(' ');
		expect(getJudgeConfig().mode).toBe('remind');

		panel.handleInput('\x1b[B'); // → 判定模型行
		panel.handleInput(' ');
		expect(getJudgeConfig().mode).toBe('remind');
		panel.dispose();
	});

	it('底部提示按键分列写清 Enter 与 Space 的分工', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		const text = openJudgeSubPage(panel);
		expect(text).toContain('Enter 修改阈值/模型');
		expect(text).toContain('Space 切换模式');
		panel.dispose();
	});
});

// ── 面板内的逐级返回（ADR-0162 D7）────────────────────

describe('TodoPanel 内 Esc 逐级返回', () => {
	/** 宿主层级：面板 → 设置主页 → 完成判定二级页 */
	function enterJudgePage() {
		const panel = new TodoPanel(
			theme,
			{ cwd: '/tmp', hasUI: true, ui: { notify: () => {} } } as never,
			{ requestRender: () => {} },
			{ onWorkOnTodo: () => {}, onRefineTodo: () => {}, onClose: () => {} },
			[],
			undefined,
			true,
		);
		panel.render(80);
		(panel as any).switchTab('settings');
		panel.render(80);
		for (let i = 0; i < 3; i += 1) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		return panel;
	}

	it('二级页 Esc 回设置主页，而不是跳到待办列表', () => {
		// 面板层曾先拦截 Esc 直接 exitSettings，导致 SettingsPanel 的层级处理永远收不到 esc
		// ——只驱动 SettingsPanel 的单测因此是假绿，这里从宿主面板入口锁住真实行为。
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = enterJudgePage();
		expect(stripAnsi(panel.render(80).join('\n'))).toContain('Space 切换模式');

		panel.handleInput('\x1b');
		const text = stripAnsi(panel.render(80).join('\n'));
		expect((panel as any).mode).toBe('settings');
		expect(text).toContain('组件设置');
		expect(text).not.toContain('Space 切换模式');
		(panel as any).settingsPanel?.dispose();
	});

	it('再按 Esc 才退出设置回到列表', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = enterJudgePage();
		panel.handleInput('\x1b');
		panel.handleInput('\x1b');
		expect((panel as any).mode).toBe('list');
	});

	it('切标签离开设置页就释放设置实例（接管轮询不跟着进列表页）', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = enterJudgePage();
		expect((panel as any).settingsPanel).not.toBeNull();
		panel.handleInput('\x1b'); // 二级页 → 设置主页
		panel.handleInput('\x1b[C'); // 设置主页右移 → 切到「会话」标签
		expect((panel as any).mode).toBe('list');
		expect((panel as any).settingsPanel).toBeNull();
	});

	it('面板被卸载时释放设置实例（pi 卸载 overlay 会调 dispose）', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = enterJudgePage();
		expect((panel as any).settingsPanel).not.toBeNull();
		panel.dispose();
		expect((panel as any).settingsPanel).toBeNull();
	});
});

// ── 控件弱化与试调用重入（D7 / D5）──────────────

/** 把 dim 标记出来的主题：用于断言「控件弱化」确实落进了渲染（ADR-0162 D7） */
const dimTheme: any = {
	fg: (color: string, text: string) => (color === 'dim' ? `<dim>${text}</dim>` : text),
	bold: (text: string) => text,
};

describe('SettingsPanel judge sub page 控件弱化（D7）', () => {
	it('总控禁用时把判定相关的行弱化，原因仍以文字给出', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = new SettingsPanel(dimTheme, { onClose: () => {}, readGate: () => null }, {
			modelRegistry: fakeRegistry(),
		} as any);
		const text = openJudgeSubPage(panel);
		expect(text).toContain('<dim>模式: 提醒');
		expect(text).toContain('<dim>阈值:');
		expect(text).toContain('<dim>判定模型:');
		expect(text).toContain('仍可用「提醒」模式');
		panel.dispose();
	});

	it('可用时不弱化', () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = new SettingsPanel(
			dimTheme,
			{ onClose: () => {}, readGate: () => 'epoch:gen' },
			{ modelRegistry: fakeRegistry() } as any,
		);
		const text = openJudgeSubPage(panel);
		expect(text).not.toContain('<dim>模式:');
		panel.dispose();
	});

	it('试调用在途时再按 Space 不会发出第二次真实请求', async () => {
		setJudgeConfig({ completionJudge: 'remind' });
		let inFlight = 0;
		const classify = vi.fn(async () => {
			inFlight += 1;
			await new Promise((resolve) => setTimeout(resolve, 20));
			inFlight -= 1;
			return {
				stopReason: 'stop',
				answers: { 'done:smoke000': { type: 'bool', value: true, probability: 0.99 } },
			};
		});
		const panel = new SettingsPanel(theme, { onClose: () => {}, readGate: () => 'epoch:gen' }, {
			modelRegistry: fakeRegistry(classify),
		} as any);
		await Promise.all([
			(panel as any).enableJudgeWithSmoke({ label: '' }),
			(panel as any).enableJudgeWithSmoke({ label: '' }),
		]);
		expect(classify).toHaveBeenCalledTimes(1);
		setJudgeConfig({ completionJudge: 'remind' });
		panel.dispose();
	});
});

/** 渲染直到监视器给出结论（首次渲染只建监视器，状态异步到达） */
async function renderTakeover(panel: SettingsPanel): Promise<string> {
	openJudgeSubPage(panel);
	for (let i = 0; i < 20; i += 1) {
		const text = stripAnsi(panel.render(60).join('\n'));
		if (!text.includes('检查模型中')) return text;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return stripAnsi(panel.render(60).join('\n'));
}

describe('completion judge takeover status', () => {
	it('labels the local switch, the gate and the takeover separately', async () => {
		setJudgeConfig({ completionJudge: 'remind' });
		expect(await readJudgeTakeover(undefined, undefined)).toBe('本地关闭');

		setJudgeConfig({
			completionJudge: 'judge',
			completionJudgeProvider: '',
			completionJudgeId: '',
		});
		expect(await readJudgeTakeover(undefined, () => null)).toBe('总控禁用或不可读取');
		expect(await readJudgeTakeover(undefined, () => 'epoch:gen')).toBe('模型不可用');
		expect(
			await readJudgeTakeover({ modelRegistry: fakeRegistry() } as any, () => 'epoch:gen'),
		).toBe('模型接管');
	});

	it('shows the takeover line on the judge page, with the reason when off', async () => {
		setJudgeConfig({ completionJudge: 'remind' });
		const off = new SettingsPanel(theme, { onClose: () => {} });
		expect(await renderTakeover(off)).toContain('完成判定：本地关闭');
		off.dispose();

		setJudgeConfig({
			completionJudge: 'judge',
			completionJudgeProvider: '',
			completionJudgeId: '',
		});
		const gated = new SettingsPanel(theme, { onClose: () => {}, readGate: () => null }, {
			modelRegistry: fakeRegistry(),
		} as any);
		expect(await renderTakeover(gated)).toContain('完成判定：总控禁用或不可读取');
		gated.dispose();
	});
});

describe('SettingsPanel main page — model takeover label', () => {
	const coloredTheme: any = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		getColorMode: () => '256color',
	};
	const registry = {
		findOfType: () => ({ provider: 'typesafe', id: 'jev-latest' }),
		getModelsOfType: () => [{ provider: 'typesafe', id: 'jev-latest' }],
		getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
	};

	it('renders the flowing 模型接管 label when judge really takes over', async () => {
		setJudgeConfig({
			completionJudge: 'judge',
			completionJudgeThreshold: 0.9,
			completionJudgeProvider: 'typesafe',
			completionJudgeId: 'jev-latest',
		});
		const panel = new SettingsPanel(coloredTheme, { onClose: () => {} }, {
			modelRegistry: registry,
		} as any);
		panel.render(60); // 启动接管状态轮询
		await new Promise((r) => setTimeout(r, 30));
		const lines = panel.render(60);
		const raw = lines.join('\n');
		expect(stripAnsi(raw)).toContain('模型接管');
		expect(raw).toContain('\u001b['); // 有颜色/动效码，不是纯文本
		assertWithinWidth(lines, 60);
		panel.dispose();
	});

	it('stays plain text when the model is unavailable', async () => {
		setJudgeConfig({
			completionJudge: 'judge',
			completionJudgeThreshold: 0.9,
			completionJudgeProvider: 'typesafe',
			completionJudgeId: 'jev-latest',
		});
		const panel = new SettingsPanel(coloredTheme, { onClose: () => {} }, {
			modelRegistry: { ...registry, getAvailableOfType: async () => [] },
		} as any);
		panel.render(60);
		await new Promise((r) => setTimeout(r, 30));
		const text = stripAnsi(panel.render(60).join('\n'));
		expect(text).toContain('判定模型（模型不可用）');
		expect(text).not.toContain('模型接管');
		panel.dispose();
	});
});

// ── 主设置页「完成判定」行（ADR-0140 D4 / ADR-0162 D7）──

describe('mainJudgeRowText', () => {
	it('shows the plain mode label when not in judge mode', () => {
		expect(mainJudgeRowText('模型不可用', 'remind', 0)).toBe('提醒');
		expect(mainJudgeRowText('本地关闭', 'off', 0)).toBe('关闭');
	});

	it('shows the animated takeover label only when the model really takes over', () => {
		const colored = mainJudgeRowText('模型接管', 'judge', 0, '256color');
		expect(stripAnsi(colored)).toBe('模型接管');
		expect(colored).toContain('\u001b[');
	});

	it('falls back to plain text without colour support', () => {
		const plain = mainJudgeRowText('模型接管', 'judge', 0);
		expect(plain).toBe('模型接管');
		expect(plain).not.toContain('\u001b[');
	});

	it('explains why judge mode is not taking over, without colour', () => {
		expect(mainJudgeRowText('模型不可用', 'judge', 0, '256color')).toBe(
			'判定模型（模型不可用）',
		);
		expect(mainJudgeRowText('总控禁用或不可读取', 'judge', 0, '256color')).toBe(
			'判定模型（总控禁用）',
		);
		expect(mainJudgeRowText('检查模型中', 'judge', 0)).toBe('判定模型（检查中）');
		expect(mainJudgeRowText('仅记录', 'judge', 0)).toBe('判定模型（未接管）');
	});
});

describe('SettingsPanel Kitty Esc 兼容（票 06）', () => {
	it('完成判定二级页按 Kitty Esc 序列回到主设置页', () => {
		initTheme('dark');
		setJudgeConfig({ completionJudge: 'remind' });
		const panel = new SettingsPanel(theme, { onClose: () => {} });
		openJudgeSubPage(panel);
		panel.handleInput('\x1b[27u');
		const text = stripAnsi(panel.render(60).join('\n'));
		expect(text).toContain('完成判定');
		expect(text).not.toContain('Esc 返回');
		panel.dispose();
	});
});
