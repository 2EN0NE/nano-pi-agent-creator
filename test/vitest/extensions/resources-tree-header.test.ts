/**
 * 启动头两组渲染（Context Files / System Prompt）
 *
 * 断言口径：header = 启动发现（磁盘清单），与面板的运行期组成不同；
 * 文件来自 pi 的加载结果（见 resources-tree-context-inventory 用例），这里只验呈现。
 */
import { describe, it, expect } from 'vitest';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { renderContextGroups } from '../../../extensions/context/resources-tree/header.js';
import type { ContextInventory } from '../../../extensions/context/resources-tree/context-inventory.js';

type Theme = Parameters<typeof renderContextGroups>[1];

function inventory(overrides: Partial<ContextInventory> = {}): ContextInventory {
	return {
		files: [
			{ path: '/home/u/.pi/agent/AGENTS.md', chars: 12000 },
			{ path: '/repo/AGENTS.md', chars: 80000 },
		],
		shadowed: [],
		systemPrompt: {},
		appendSystemPrompt: {},
		...overrides,
	};
}

function render(inv: ContextInventory, trusted = false): string[] {
	return renderContextGroups(inv, makeMockTheme() as unknown as Theme, trusted).map(stripAnsi);
}

describe('renderContextGroups', () => {
	it('列出生效文件并给 ~k 估算', () => {
		const lines = render(inventory());

		expect(lines).toContain('  [Context Files]');
		expect(lines.some((l) => l.includes('AGENTS.md') && l.includes('~3k'))).toBe(true);
		expect(lines.some((l) => l.includes('/repo/AGENTS.md') && l.includes('~20k'))).toBe(true);
	});

	it('有被遮蔽文件时给出一行计数', () => {
		const lines = render(inventory({ shadowed: ['/repo/CLAUDE.md'] }));
		expect(lines).toContain('    (被遮蔽 1)');
	});

	it('无遮蔽时不出现计数行', () => {
		expect(render(inventory()).some((l) => l.includes('被遮蔽'))).toBe(false);
	});

	it('项目 trusted 且项目文件存在 → 项目生效，全局标「项目文件优先」', () => {
		const lines = render(
			inventory({
				systemPrompt: {
					project: '/repo/.pi/SYSTEM.md',
					global: '/home/u/.pi/agent/SYSTEM.md',
				},
			}),
			true,
		);

		expect(lines).toContain('  [System Prompt]');
		expect(lines).toContain('    SYSTEM.md  项目 /repo/.pi/SYSTEM.md');
		expect(lines).toContain(
			'    SYSTEM.md  全局 /home/u/.pi/agent/SYSTEM.md  (未生效：项目文件优先)',
		);
	});

	it('项目未 trusted 且只有项目文件 → 就地标注未生效（pi 实际一份都不加载）', () => {
		const lines = render(inventory({ systemPrompt: { project: '/repo/.pi/SYSTEM.md' } }));

		expect(lines).toContain(
			'    SYSTEM.md  项目 /repo/.pi/SYSTEM.md  (未生效：项目未 trusted)',
		);
	});

	it('项目 trusted 且只有全局文件 → 不出现任何未生效标注', () => {
		const lines = render(
			inventory({ systemPrompt: { global: '/home/u/.pi/agent/SYSTEM.md' } }),
			true,
		);

		expect(lines.some((l) => l.includes('未生效'))).toBe(false);
	});

	it('未 trusted 时项目 APPEND_SYSTEM.md 与 SYSTEM.md 同理标注', () => {
		const lines = render(
			inventory({
				appendSystemPrompt: { project: '/repo/.pi/APPEND_SYSTEM.md' },
			}),
		);

		expect(lines).toContain(
			'    APPEND_SYSTEM.md  项目 /repo/.pi/APPEND_SYSTEM.md  (未生效：项目未 trusted)',
		);
	});

	it('两处都没有时不渲染空组', () => {
		expect(render(inventory({ files: [] }))).toEqual([]);
	});
});
