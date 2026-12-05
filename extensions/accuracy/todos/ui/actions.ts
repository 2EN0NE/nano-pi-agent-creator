import { type Theme } from '@earendil-works/pi-coding-agent';
import { Container, SelectList, Text, type SelectItem } from '@earendil-works/pi-tui';
import type { TodoMenuAction, TodoRecord } from '../types.js';
import { formatTodoId, isTodoDone, isTodoClosed } from '../storage.js';

// ── Action Menu ──────────────────────────────────────

export interface TodoMenuHandlers {
	onSelect: (action: TodoMenuAction) => void;
	onCancel: () => void;
}

export class TodoActionMenuComponent extends Container {
	private selectList: SelectList;
	private titleText: string;

	constructor(theme: Theme, todo: TodoRecord, handlers: TodoMenuHandlers) {
		super();
		const done = isTodoDone(todo.status);
		const closed = isTodoClosed(todo.status);
		const resolved = done || closed;
		const title = todo.title || '(无标题)';
		this.titleText = `待办操作 ${formatTodoId(todo.id)} "${title}"`;
		const options: SelectItem[] = [
			{ value: 'view', label: '查看', description: '查看待办详情' },
			...(resolved
				? []
				: [
						{ value: 'work', label: '处理', description: '开始处理待办' },
						{ value: 'refine', label: '细化', description: '细化任务' },
					]),
			// Status transitions
			...(closed
				? [{ value: 'reopen', label: '恢复', description: '恢复待办' }]
				: done
					? [
							{ value: 'reopen', label: '恢复', description: '重新打开待办' },
							{ value: 'close', label: '隐藏', description: '隐藏待办' },
						]
					: [
							{ value: 'done', label: '完成', description: '标记为已完成' },
							{ value: 'close', label: '隐藏', description: '隐藏待办' },
						]),
			...(todo.assigned_to_session && !resolved
				? [{ value: 'release', label: '释放', description: '释放分配' }]
				: []),
			{
				value: 'copyPath',
				label: '复制路径',
				description: '复制绝对路径到剪贴板',
			},
			{
				value: 'copyText',
				label: '复制文本',
				description: '复制标题和正文到剪贴板',
			},
			{ value: 'delete', label: '删除', description: '删除待办（硬删除）' },
		];

		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg('accent', text),
			selectedText: (text) => theme.fg('accent', text),
			description: (text) => theme.fg('muted', text),
			scrollInfo: (text) => theme.fg('dim', text),
			noMatch: (text) => theme.fg('warning', text),
		});

		this.selectList.onSelect = (item) => handlers.onSelect(item.value as TodoMenuAction);
		this.selectList.onCancel = () => handlers.onCancel();

		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg('dim', '回车 确认  Esc 返回')));
	}

	getTitle(): string {
		return `── ${this.titleText} `;
	}

	handleInput(keyData: string): void {
		this.selectList.handleInput(keyData);
	}

	override invalidate(): void {
		super.invalidate();
	}
}

// ── Delete Confirm ────────────────────────────────────

export interface DeleteConfirmHandlers {
	onConfirm: (confirmed: boolean) => void;
}

export class TodoDeleteConfirmComponent extends Container {
	private selectList: SelectList;
	private titleText: string;

	constructor(theme: Theme, message: string, handlers: DeleteConfirmHandlers) {
		super();
		this.titleText = message;
		const options: SelectItem[] = [
			{ value: 'yes', label: '是' },
			{ value: 'no', label: '否' },
		];

		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg('accent', text),
			selectedText: (text) => theme.fg('accent', text),
			description: (text) => theme.fg('muted', text),
			scrollInfo: (text) => theme.fg('dim', text),
			noMatch: (text) => theme.fg('warning', text),
		});

		this.selectList.onSelect = (item) => handlers.onConfirm(item.value === 'yes');
		this.selectList.onCancel = () => handlers.onConfirm(false);

		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg('dim', '回车 确认  Esc 取消')));
	}

	getTitle(): string {
		return `── ${this.titleText} `;
	}

	handleInput(keyData: string): void {
		this.selectList.handleInput(keyData);
	}

	override invalidate(): void {
		super.invalidate();
	}
}
