/**
 * todos 完成留痕与 GC 口径（ADR-0162 D4 / 工单 02）
 *
 * 锁住三件事：
 *   1. 三字段（resolved_by / resolved_at / resolved_note）的往返与老文件兼容
 *   2. GC 用「完成时间优先，缺失回退创建时间」——否则刚被自动完成的老条目会被静默删除
 *   3. 状态切换时来源跟着走（解决记来源，恢复清空）
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initTheme } from '@earendil-works/pi-coding-agent';
import {
	applyStatusChange,
	garbageCollectTodos,
	parseTodoContent,
	resolvedSourceLabel,
	resolvedSourceSuffix,
	resolveTodoSilently,
	serializeTodo,
	updateTodoStatus,
} from '../../../extensions/accuracy/todos/storage.js';
import { buildWidgetContent } from '../../../extensions/accuracy/todos/widget.js';
import { TodoPanel } from '../../../extensions/accuracy/todos/ui/panel.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import type { TodoRecord } from '../../../extensions/accuracy/todos/types.js';

const DAY = 24 * 60 * 60 * 1000;

function record(over: Partial<TodoRecord> = {}): TodoRecord {
	return {
		id: 'aaaaaaaa',
		title: '任务',
		tags: [],
		status: 'open',
		created_at: new Date().toISOString(),
		body: '',
		...over,
	};
}

// ── 状态切换与来源 ───────────────────────────────────

describe('applyStatusChange', () => {
	it('records source and time when resolved', () => {
		const todo = record();
		applyStatusChange(todo, 'done', 'policy', 'typesafe/jev-latest p=0.93');
		expect(todo.status).toBe('done');
		expect(todo.resolved_by).toBe('policy');
		expect(todo.resolved_at).toBeTruthy();
		expect(todo.resolved_note).toBe('typesafe/jev-latest p=0.93');
	});

	it('clears all three fields when reopened', () => {
		const todo = record();
		applyStatusChange(todo, 'done', 'human');
		applyStatusChange(todo, 'open', 'human');
		expect(todo.status).toBe('open');
		expect(todo.resolved_by).toBeUndefined();
		expect(todo.resolved_at).toBeUndefined();
		expect(todo.resolved_note).toBeUndefined();
	});
});

describe('resolvedSourceLabel', () => {
	it('labels each source', () => {
		expect(resolvedSourceLabel(record({ status: 'done', resolved_by: 'human' }))).toBe('手动');
		expect(resolvedSourceLabel(record({ status: 'done', resolved_by: 'model' }))).toBe('会话');
		expect(
			resolvedSourceLabel(
				record({ status: 'done', resolved_by: 'policy', resolved_note: 'x p=0.93' }),
			),
		).toBe('判定模型 0.93');
		expect(resolvedSourceLabel(record({ status: 'done', resolved_by: 'policy' }))).toBe(
			'判定模型',
		);
	});

	it('returns null without provenance', () => {
		expect(resolvedSourceLabel(record({ status: 'done' }))).toBeNull();
		expect(resolvedSourceSuffix(record({ status: 'done' }))).toBe('');
	});

	it('suffix renders inline', () => {
		expect(
			resolvedSourceSuffix(
				record({ status: 'done', resolved_by: 'policy', resolved_note: 'p=0.91' }),
			),
		).toBe(' · 判定模型 0.91');
	});
});

// ── 序列化往返与兼容 ─────────────────────────────────

describe('serializeTodo / parseTodoContent', () => {
	it('round-trips provenance', () => {
		const todo = record({ status: 'done', resolved_by: 'policy', resolved_note: 'p=0.9' });
		applyStatusChange(todo, 'done', 'policy', 'p=0.9', '2026-12-14T00:00:00.000Z');
		const parsed = parseTodoContent(serializeTodo(todo), todo.id);
		expect(parsed.resolved_by).toBe('policy');
		expect(parsed.resolved_at).toBe('2026-12-14T00:00:00.000Z');
		expect(parsed.resolved_note).toBe('p=0.9');
	});

	it('parses legacy front matter without provenance', () => {
		const legacy = `{"id":"aaaaaaaa","title":"旧任务","tags":[],"status":"done","created_at":"2026-01-01T00:00:00.000Z"}\n\nbody\n`;
		const parsed = parseTodoContent(legacy, 'aaaaaaaa');
		expect(parsed.status).toBe('done');
		expect(parsed.resolved_by).toBeUndefined();
		expect(parsed.resolved_at).toBeUndefined();
	});

	it('ignores unknown resolved_by values', () => {
		const raw = `{"id":"aaaaaaaa","title":"x","tags":[],"status":"done","created_at":"2026-01-01T00:00:00.000Z","resolved_by":"classifier"}`;
		expect(parseTodoContent(raw, 'aaaaaaaa').resolved_by).toBeUndefined();
	});

	it('omits empty provenance from serialized output', () => {
		const text = serializeTodo(record());
		expect(text).not.toContain('resolved_by');
	});
});

// ── GC 口径 ──────────────────────────────────────────

describe('garbageCollectTodos — resolution time anchor', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-gc-'));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const write = async (id: string, todo: TodoRecord) =>
		fs.writeFile(path.join(dir, `${id}.md`), serializeTodo(todo), 'utf8');
	const exists = async (id: string) =>
		fs
			.access(path.join(dir, `${id}.md`))
			.then(() => true)
			.catch(() => false);

	it('keeps a just-completed todo even if it was created long ago', async () => {
		const old = new Date(Date.now() - 30 * DAY).toISOString();
		await write(
			'aaaaaaaa',
			record({
				id: 'aaaaaaaa',
				status: 'done',
				created_at: old,
				resolved_at: new Date().toISOString(),
			}),
		);
		await garbageCollectTodos(dir, { gc: true, gcDays: 7 });
		expect(await exists('aaaaaaaa')).toBe(true);
	});

	it('deletes a todo resolved before the retention window', async () => {
		const old = new Date(Date.now() - 30 * DAY).toISOString();
		await write(
			'bbbbbbbb',
			record({ id: 'bbbbbbbb', status: 'done', created_at: old, resolved_at: old }),
		);
		await garbageCollectTodos(dir, { gc: true, gcDays: 7 });
		expect(await exists('bbbbbbbb')).toBe(false);
	});

	it('falls back to created_at for legacy files', async () => {
		const old = new Date(Date.now() - 30 * DAY).toISOString();
		await write('cccccccc', record({ id: 'cccccccc', status: 'done', created_at: old }));
		await garbageCollectTodos(dir, { gc: true, gcDays: 7 });
		expect(await exists('cccccccc')).toBe(false);
	});

	it('never collects open todos', async () => {
		const old = new Date(Date.now() - 30 * DAY).toISOString();
		await write('dddddddd', record({ id: 'dddddddd', status: 'open', created_at: old }));
		await garbageCollectTodos(dir, { gc: true, gcDays: 7 });
		expect(await exists('dddddddd')).toBe(true);
	});
});

// ── 非交互写路径（ADR-0162 D3）─────────────────────

describe('resolveTodoSilently', () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-silent-'));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const write = async (todo: TodoRecord) =>
		fs.writeFile(path.join(dir, `${todo.id}.md`), serializeTodo(todo), 'utf8');
	const read = async (id: string) =>
		parseTodoContent(await fs.readFile(path.join(dir, `${id}.md`), 'utf8'), id);

	it('writes done + policy provenance + body note, and releases the lock', async () => {
		await write(record({ id: 'aaaaaaaa', assigned_to_session: 'S1' }));
		const result = await resolveTodoSilently(dir, 'aaaaaaaa', {
			note: 'typesafe/jev-latest p=0.95',
			bodyNote: 'typesafe/jev-latest p=0.95',
			at: '2026-12-14T00:00:00.000Z',
		});
		expect(result.ok).toBe(true);
		const parsed = await read('aaaaaaaa');
		expect(parsed.status).toBe('done');
		expect(parsed.resolved_by).toBe('policy');
		expect(parsed.resolved_at).toBe('2026-12-14T00:00:00.000Z');
		expect(parsed.assigned_to_session).toBeUndefined();
		expect(parsed.body).toContain('auto-done: typesafe/jev-latest p=0.95');
		await expect(fs.access(path.join(dir, 'aaaaaaaa.lock'))).rejects.toThrow();
	});

	it('reports lock-held (not a generic failure) and leaves the file untouched', async () => {
		await write(record({ id: 'bbbbbbbb' }));
		await fs.writeFile(path.join(dir, 'bbbbbbbb.lock'), '{}', 'utf8');
		const result = await resolveTodoSilently(dir, 'bbbbbbbb', { note: 'p=0.95' });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe('lock-held');
		expect((await read('bbbbbbbb')).status).toBe('open');
	});

	it('takes over a stale lock (crashed process) instead of blocking forever', async () => {
		await write(record({ id: 'dddddddd' }));
		const lockPath = path.join(dir, 'dddddddd.lock');
		await fs.writeFile(lockPath, '{}', 'utf8');
		const stale = new Date(Date.now() - 31 * 60 * 1000);
		await fs.utimes(lockPath, stale, stale);

		const result = await resolveTodoSilently(dir, 'dddddddd', { note: 'p=0.95' });
		expect(result.ok).toBe(true);
		expect((await read('dddddddd')).status).toBe('done');
		await expect(fs.access(lockPath)).rejects.toThrow();
	});

	it('refuses a second write on an already-resolved todo', async () => {
		await write(record({ id: 'cccccccc', status: 'done' }));
		const result = await resolveTodoSilently(dir, 'cccccccc', { note: 'p=0.95' });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe('already-resolved');
		await expect(fs.access(path.join(dir, 'cccccccc.lock'))).rejects.toThrow();
	});
});

// ── 写入口声明来源 ───────────────────────────────────

describe('updateTodoStatus', () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-status-'));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const ctx = {
		hasUI: true,
		ui: { confirm: async () => true, notify: () => {} },
		sessionManager: { getSessionFile: () => 'session.jsonl', getSessionId: () => 'S1' },
	} as any;

	it('records the caller-declared source', async () => {
		await fs.writeFile(
			path.join(dir, 'eeeeeeee.md'),
			serializeTodo(record({ id: 'eeeeeeee' })),
			'utf8',
		);
		const result = await updateTodoStatus(dir, 'eeeeeeee', 'done', ctx, 'human');
		expect('error' in result).toBe(false);
		if ('error' in result) return;
		expect(result.resolved_by).toBe('human');
	});

	it('clears provenance on reopen', async () => {
		await fs.writeFile(
			path.join(dir, 'ffffffff.md'),
			serializeTodo(record({ id: 'ffffffff' })),
			'utf8',
		);
		await updateTodoStatus(dir, 'ffffffff', 'done', ctx, 'model');
		const reopened = await updateTodoStatus(dir, 'ffffffff', 'open', ctx, 'human');
		expect('error' in reopened).toBe(false);
		if ('error' in reopened) return;
		expect(reopened.resolved_by).toBeUndefined();
	});
});

// ── 来源文案的渲染断言（ADR-0162 D7）─────────────────
// D7 的判据是「headless 快照能区分三种来源文案」：标签函数的单测不算，
// 必须在真正 render 出来的行里看见「已完成 · <来源>」。

beforeAll(() => {
	initTheme('dark');
});

const renderTheme: any = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

/** 三种来源各一条，全部是已完成的待办 */
const provenanceTodos: TodoRecord[] = [
	record({
		id: 'a1111111',
		title: '判定的那条',
		status: 'done',
		resolved_by: 'policy',
		resolved_at: '2026-12-14T00:00:00.000Z',
		resolved_note: 'typesafe/jev-latest p=0.93',
	}),
	record({
		id: 'b2222222',
		title: '会话标的',
		status: 'done',
		resolved_by: 'model',
		resolved_at: '2026-12-14T00:00:00.000Z',
	}),
	record({
		id: 'c3333333',
		title: '手动标的',
		status: 'done',
		resolved_by: 'human',
		resolved_at: '2026-12-14T00:00:00.000Z',
	}),
];

function mountPanel(): TodoPanel {
	const panel = new TodoPanel(
		renderTheme,
		{ cwd: '/tmp', ui: { notify: () => {}, confirm: async () => true } } as never,
		{ requestRender: () => {} },
		{ onWorkOnTodo: () => {}, onRefineTodo: () => {}, onClose: () => {} },
		provenanceTodos,
		undefined,
		true,
	);
	// 默认会话页没有当前会话 → 切到全局页看全部待办（与 todos-panel-migration 同一手法）
	(panel as any).switchTab('global');
	return panel;
}

describe('来源后缀的渲染（ADR-0162 D7 判据）', () => {
	it('面板列表行区分三种来源', () => {
		const panel = mountPanel();
		const out = panel.render(80);
		assertWithinWidth(out, 80);
		const view = out.map(stripAnsi).join('\n');
		expect(view).toContain('已完成 · 判定模型 0.93');
		expect(view).toContain('已完成 · 会话');
		expect(view).toContain('已完成 · 手动');
	});

	it('面板详情页顶部元信息也带来源', () => {
		const panel = mountPanel();
		(panel as any).detailRecord = provenanceTodos[0];
		(panel as any).mode = 'detail';
		const out = panel.render(80);
		assertWithinWidth(out, 80);
		expect(out.map(stripAnsi).join('\n')).toContain('已完成 · 判定模型 0.93');
	});

	it('窄屏仍可读且不越界（去掉颜色也能区分）', () => {
		const panel = mountPanel();
		assertWithinWidth(panel.render(40), 40);
		expect(stripAnsi(panel.render(40).join('\n'))).toContain('判定模型');
	});

	it('组件摘要与详情两种展示都带来源', () => {
		const summary = buildWidgetContent(provenanceTodos, renderTheme, undefined, {
			widgetShow: true,
			widgetScope: 'project',
			widgetDisplay: 'summary',
		})
			.map(stripAnsi)
			.join('\n');
		expect(summary).toContain('判定模型 0.93');
		expect(summary).toContain('会话');
		expect(summary).toContain('手动');

		const details = buildWidgetContent(provenanceTodos, renderTheme, undefined, {
			widgetShow: true,
			widgetScope: 'project',
			widgetDisplay: 'details',
		})
			.map(stripAnsi)
			.join('\n');
		expect(details).toContain('（已完成 · 判定模型 0.93）');
		expect(details).toContain('（已完成 · 会话）');
		expect(details).toContain('（已完成 · 手动）');
	});
});
