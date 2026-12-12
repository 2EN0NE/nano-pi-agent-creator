/**
 * 评审面板「打开位置」= plannotator-tui 的 config.toml 的 `[herdr]` 段。
 *
 * 这里守两条契约：
 * ① 只改 `placement` / `split_direction` 两行——其它段、注释、未知键一律原样留着
 *    （上游对未知键是**报错**，所以多写一个字符都可能让人下次启动失败）；
 * ② 读出来的状态必须与上游语义一致：`split` 没写方向 = 右侧（上游默认）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	configPath,
	loadPlacement,
	placementLabel,
	readPlacement,
	savePlacement,
	patchPlacement,
} from '../../../extensions/tui/plannotator-tui/placement.js';

describe('configPath', () => {
	it('PLANNOTATOR_TUI_CONFIG 最高优先', () => {
		expect(
			configPath({ PLANNOTATOR_TUI_CONFIG: '/etc/p.toml', XDG_CONFIG_HOME: '/x' }, '/home/j'),
		).toBe('/etc/p.toml');
	});

	it('其次 XDG_CONFIG_HOME（只认绝对路径）', () => {
		expect(configPath({ XDG_CONFIG_HOME: '/x' }, '/home/j')).toBe(
			'/x/plannotator-tui/config.toml',
		);
		expect(configPath({ XDG_CONFIG_HOME: 'rel' }, '/home/j')).toBe(
			'/home/j/.config/plannotator-tui/config.toml',
		);
	});

	it('最后 ~/.config', () => {
		expect(configPath({}, '/home/j')).toBe('/home/j/.config/plannotator-tui/config.toml');
	});
});

describe('readPlacement', () => {
	it('空文件按上游默认：overlay', () => {
		expect(readPlacement('')).toBe('overlay');
	});

	it('split 没写方向 = 右侧', () => {
		expect(readPlacement('[herdr]\nplacement = "split"\n')).toBe('split-right');
	});

	it('split + down = 下侧', () => {
		expect(readPlacement('[herdr]\nplacement = "split"\nsplit_direction = "down"\n')).toBe(
			'split-down',
		);
	});

	it('popup 不在菜单可选项里，但要如实报出来', () => {
		expect(readPlacement('[herdr]\nplacement = "popup"\n')).toBe('popup');
	});

	it('别的值不猜', () => {
		expect(readPlacement('[herdr]\nplacement = "zoomed"\n')).toBe('unknown');
		expect(readPlacement('[herdr]\nplacement = "split"\nsplit_direction = "left"\n')).toBe(
			'unknown',
		);
	});

	it('[herdr.xxx] 子表不算 [herdr] 段', () => {
		expect(readPlacement('[herdr.ui]\nplacement = "split"\n')).toBe('overlay');
	});
});

describe('patchPlacement', () => {
	it('没有 [herdr] 段时追加一段', () => {
		expect(patchPlacement('', 'split-down')).toBe(
			'[herdr]\nplacement = "split"\nsplit_direction = "down"\n',
		);
	});

	it('保留其它段与注释，只改方向', () => {
		const before = [
			'# 我的配置',
			'[ui]',
			'theme = "dark"',
			'',
			'[herdr]',
			'placement = "split"',
			'split_direction = "right"',
			'popup_width = "90%"',
			'',
			'[review]',
			'layout = "auto"',
			'',
		].join('\n');
		const after = patchPlacement(before, 'split-down');
		expect(after).toContain('# 我的配置');
		expect(after).toContain('theme = "dark"');
		expect(after).toContain('popup_width = "90%"');
		expect(after).toContain('[review]\nlayout = "auto"');
		expect(after).toContain('split_direction = "down"');
		expect(after).not.toContain('split_direction = "right"');
	});

	it('段里缺 split_direction 时插在该段末尾（不跳到下一个表头后面）', () => {
		const before = [
			'[herdr]',
			'placement = "split"',
			'',
			'[review]',
			'layout = "auto"',
			'',
		].join('\n');
		const after = patchPlacement(before, 'split-down');
		expect(after.indexOf('split_direction')).toBeLessThan(after.indexOf('[review]'));
		expect(after.indexOf('placement = "split"')).toBeLessThan(after.indexOf('split_direction'));
	});

	it('切回 overlay 只改 placement，不动方向', () => {
		const after = patchPlacement(
			'[herdr]\nplacement = "split"\nsplit_direction = "down"\n',
			'overlay',
		);
		expect(after).toBe('[herdr]\nplacement = "overlay"\nsplit_direction = "down"\n');
	});

	it('幂等：同一档写两次结果不变', () => {
		const once = patchPlacement('[herdr]\nplacement = "overlay"\n', 'split-right');
		expect(patchPlacement(once, 'split-right')).toBe(once);
	});

	it('改完能被 readPlacement 读回同一档', () => {
		for (const choice of ['overlay', 'split-right', 'split-down'] as const) {
			expect(readPlacement(patchPlacement('[herdr]\nplacement = "split"\n', choice))).toBe(
				choice,
			);
		}
	});
});

describe('loadPlacement / savePlacement（临时 config.toml）', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'plannotator-tui-placement-'));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it('文件不存在时读默认值，不抛错', () => {
		expect(loadPlacement({ PLANNOTATOR_TUI_CONFIG: join(dir, 'nope.toml') })).toBe('overlay');
	});

	it('写入会建目录、落盘、并能读回', () => {
		const env = { PLANNOTATOR_TUI_CONFIG: join(dir, 'nested', 'config.toml') };
		const result = savePlacement('split-down', env);
		expect(result.before).toBe('overlay');
		expect(result.after).toBe('split-down');
		expect(loadPlacement(env)).toBe('split-down');
		expect(readFileSync(result.path, 'utf8')).toContain('[herdr]');
	});

	it('二次写入改的是同一份文件，不新增段', () => {
		const env = { PLANNOTATOR_TUI_CONFIG: join(dir, 'config.toml') };
		writeFileSync(env.PLANNOTATOR_TUI_CONFIG, '[ui]\ntheme = "dark"\n');
		savePlacement('split-right', env);
		savePlacement('split-down', env);
		const text = readFileSync(env.PLANNOTATOR_TUI_CONFIG, 'utf8');
		expect(text.match(/\[herdr\]/g)).toHaveLength(1);
		expect(text).toContain('[ui]\ntheme = "dark"');
		expect(loadPlacement(env)).toBe('split-down');
	});
});

describe('placementLabel', () => {
	it('三档都有中文标签，非菜单值也说得清', () => {
		expect(placementLabel('overlay')).toContain('当前面板');
		expect(placementLabel('split-right')).toContain('右侧');
		expect(placementLabel('split-down')).toContain('下侧');
		expect(placementLabel('popup')).toContain('popup');
		expect(placementLabel('unknown')).toContain('无法识别');
	});
});
