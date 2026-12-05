import { createEventBus, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDecisionState } from '../../../extensions/meta/ui-decision/state.js';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	makeMockTheme,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import register from '../../../extensions/meta/ui-decision/index.js';

const { save, paths } = vi.hoisted(() => ({
	save: vi.fn(),
	paths: { userFile: '', projectFile: '' },
}));
vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({ getPaths: () => paths, save }),
}));
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'ui-decision-'));
	paths.userFile = join(root, 'user.json');
	paths.projectFile = join(root, 'project.json');
	save.mockReset().mockImplementation((value, scope) => {
		expect(scope).toBe('user');
		writeFileSync(paths.userFile, JSON.stringify(value));
		return true;
	});
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('ui-decision', () => {
	it('does not issue a token when lock cleanup fails after a committed write', () => {
		const realSave = save.getMockImplementation()!;
		save.mockImplementationOnce((value, scope) => {
			const saved = realSave(value, scope);
			rmSync(`${paths.userFile}.lock`);
			return saved;
		});
		expect(createDecisionState().token('test:capability')).toBeNull();
		expect(typeof JSON.parse(readFileSync(paths.userFile, 'utf8')).epoch).toBe('string');
	});
	it('announces the controller before an unexpected query exception', () => {
		const events = createEventBus();
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			let token: string | null = 'no-controller';
			const query = {
				id: 'test:capability',
				begin: () => {
					token = null;
				},
				reply: (value: string | null) => {
					token = value;
				},
			};
			events.emit('ui-decision:query', query);
			expect(token).toBe('no-controller');
			register({ events, registerCommand: vi.fn() } as unknown as ExtensionAPI);
			const reply = query.reply;
			query.reply = () => {
				throw new Error('fixture query interruption');
			};
			events.emit('ui-decision:query', query);
			expect(token).toBeNull();
			expect(report).toHaveBeenCalled();
			query.reply = reply;
			events.emit('ui-decision:query', query);
			expect(token).toEqual(expect.stringMatching(/:unconfigured$/));
		} finally {
			report.mockRestore();
		}
	});
	it('两个状态实例观察最新用户层，停用再允许不恢复旧代际，读取失败不放行', () => {
		const a = createDecisionState();
		const b = createDecisionState();
		const before = b.token('org:member-route');
		const independent = b.token('permission-gate:model-adjudication');
		const project = JSON.stringify({
			capabilities: { 'org:member-route': { allowed: true, generation: 'project' } },
		});
		writeFileSync(paths.projectFile, project);
		expect(b.token('org:member-route')).toBe(before);
		expect(a.toggle('org:member-route')).toBe(false);
		expect(b.token('org:member-route')).toBeNull();
		expect(a.toggle('org:member-route')).toBe(true);
		expect(b.token('org:member-route')).not.toBeNull();
		expect(b.token('org:member-route')).not.toBe(before);
		expect(b.token('permission-gate:model-adjudication')).toBe(independent);
		expect(readFileSync(paths.projectFile, 'utf8')).toBe(project);
		writeFileSync(paths.userFile, '{');
		expect(b.token('org:member-route')).toBeNull();
		expect(a.toggle('org:member-route')).toBe('unreadable');
		expect(readFileSync(paths.userFile, 'utf8')).toBe('{');
	});
	it('首次发出的代际在另一实例停用、配置重置后不会复活', () => {
		const a = createDecisionState();
		const b = createDecisionState();
		const id = 'org:member-route';
		const before = a.token(id);
		expect(before).not.toBeNull();
		expect(b.token(id)).toBe(before);
		expect(b.toggle(id)).toBe(false);
		rmSync(paths.userFile);
		expect(a.token(id)).not.toBe(before);
		expect(a.token(id)).not.toBeNull();
	});
	it('断链不是缺省配置：拒绝签发 token，且保留原链接', () => {
		const unavailable = join(root, 'unmounted', 'config.json');
		symlinkSync(unavailable, paths.userFile);
		const state = createDecisionState();
		expect(state.token('org:member-route')).toBeNull();
		expect(state.toggle('org:member-route')).toBe('unreadable');
		expect(save).not.toHaveBeenCalled();
		expect(readlinkSync(paths.userFile)).toBe(unavailable);
	});
	it('锁冲突明确报告失败，不改配置，也不删除其他写者的锁', () => {
		const lockFile = `${paths.userFile}.lock`;
		writeFileSync(lockFile, '');
		const state = createDecisionState();
		expect(state.toggle('org:member-route')).toBe('locked');
		expect(save).not.toHaveBeenCalled();
		expect(readFileSync(lockFile, 'utf8')).toBe('');
		expect(state.token('org:member-route')).toBeNull();
		rmSync(lockFile);
		expect(state.toggle('org:member-route')).toBe(false);
	});
	it.each([
		[80, 24],
		[48, 12],
	])(
		'%i×%i shows flags, preserves independent capabilities and reports failed saves',
		async (width, height) => {
			const write = save.getMockImplementation()!;
			save.mockImplementationOnce(write).mockReturnValueOnce(false);
			const events = createEventBus();
			const registerCommand = vi.fn();
			register({ events, registerCommand } as unknown as ExtensionAPI);
			events.on('ui-decision:discover', (reply) => {
				const add = reply as (capability: {
					plugin: string;
					id: string;
					label: string;
					description: string;
					takeover?: () => Promise<'模型接管' | '本地关闭'>;
				}) => void;
				add({
					plugin: 'test',
					id: 'test:first',
					label: '建议',
					description: '只给建议',
					takeover: async () => '模型接管',
				});
				add({
					plugin: 'test',
					id: 'test:second',
					label: '裁决',
					description: '只测试开关',
					takeover: async () => '本地关闭',
				});
			});
			const query = (id: string) => {
				const reply = vi.fn();
				events.emit('ui-decision:query', { id, reply });
				return reply.mock.calls[0][0];
			};
			const tui = new TuiMainScreen(new MockTerminal(width, height));
			const handler = registerCommand.mock.calls[0][1].handler;
			// 条目按 label.localeCompare 排序，而中文顺序随 locale 变（拼音下「裁决」在前，C locale 下
			// 按码点则「建议」在前）。所以「第一条是谁」不能写死，改成从渲染出来的首行反推。
			let switchedId = '';
			let switchedLabel = '';
			await handler('', {
				mode: 'tui',
				ui: {
					custom: async (factory: any) => {
						const ui = factory(tui, makeMockTheme(), {}, vi.fn());
						tui.addChild(ui);
						const menuHeight = ui.render(width).length;
						ui.handleInput('\r');
						expect(ui.render(width)).toHaveLength(menuHeight);
						const assertSnapshot = (text: string) => {
							const lines = renderToSnapshot(tui);
							assertWithinWidth(lines, width);
							expect(lines.map(stripAnsi).join('\n')).toContain(text);
						};
						assertSnapshot('[x]');
						await vi.waitFor(() => {
							assertSnapshot('建议 · 模型接管');
							assertSnapshot('裁决 · 本地关闭');
						});
						// 焦点行（`> `）就是 Space 会切换的那一条。
						const focusRow = renderToSnapshot(tui)
							.map(stripAnsi)
							.find((line) => line.includes('>'));
						switchedLabel = focusRow?.includes('建议') ? '建议' : '裁决';
						switchedId = switchedLabel === '建议' ? 'test:first' : 'test:second';
						ui.handleInput(' ');
						assertSnapshot('[ ]');
						ui.handleInput(' ');
						assertSnapshot('保存失败');
						// 保存失败不改开关：被切换的那条仍处禁用态。
						assertSnapshot(`${switchedLabel} · 总控禁用或不可读取`);
						ui.dispose();
					},
				},
			});
			expect(query(switchedId)).toBeNull();
			expect(query(switchedId === 'test:first' ? 'test:second' : 'test:first')).toEqual(
				expect.stringMatching(/:unconfigured$/),
			);
		},
	);
});
