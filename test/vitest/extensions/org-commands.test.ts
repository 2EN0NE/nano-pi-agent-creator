/**
 * `/org` 命令声明表 — 面板帮助与文本帮助的**同源**契约（SPEC-0003 C8 / ADR-0139 D6）
 *
 * 验证：① 文本帮助与面板帮助来自同一张表（`/org help` 自己也在表里，否则「列出全部
 * 公开命令」不成立）② 缺参命令回填的是可继续编辑的前缀，而不是把 `a|b` 二选一当成命令
 */
import { describe, it, expect } from 'vitest';
import { orgCommands, renderOrgHelpText } from '../../../extensions/auto/org/commands.js';
import { draftFromUsage } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';

/** `handleOrgCommand` 里分派的公开子命令（别名只列主名，别名不进表是与旧 HELP 一致的取舍） */
const PUBLIC_SUBS = [
	'',
	'help',
	'on',
	'off',
	'wake',
	'abort',
	'urgent',
	'retry',
	'orgs',
	'list',
	'create',
	'join',
	'leave',
	'kick',
	'transfer',
	'delete',
	'rename',
	'status',
	'fleet',
	'tasks',
	'my-tasks',
	'task',
	'show',
	'dispatch',
	'settings',
	'set',
	'reconcile',
	'accept',
	'reject',
	'claim',
	'report',
	'approve',
	'return',
	'cancel',
	'reassign',
	'consent-cancel',
];

const usages = orgCommands.map((c) => c.usage);

describe('/org 命令声明表', () => {
	it('每个公开子命令都在表里（含 `/org help` 自己）', () => {
		for (const sub of PUBLIC_SUBS) {
			const ok =
				sub === ''
					? usages.includes('/org')
					: usages.some((u) => u.split(' ')[1]?.split('|').includes(sub));
			expect(ok, `缺少 /org ${sub}`).toBe(true);
		}
	});

	it('文本帮助由同一张表渲染（两者不会各写一份）', () => {
		const text = renderOrgHelpText();
		for (const command of orgCommands) expect(text).toContain(`\`${command.usage}\``);
		expect(text).toContain('`/org help`');
	});

	it('回填只给可继续编辑的前缀：二选一的 `/org status|fleet` 回落为 `/org status `', () => {
		const entry = orgCommands.find((c) => c.usage.startsWith('/org status'));
		expect(entry).toBeDefined();
		const filled = entry?.draft ?? draftFromUsage(entry!.usage);
		expect(filled).toBe('/org status ');
		expect(draftFromUsage('/org wake <成员名> [org名]')).toBe('/org wake ');
		expect(draftFromUsage('/org')).toBe('/org');
	});
});
