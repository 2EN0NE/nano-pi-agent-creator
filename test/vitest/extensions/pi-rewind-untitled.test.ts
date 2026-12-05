/**
 * pi-rewind — 「没有首条消息」的判读（升级兼容）
 *
 * manifest 的 `firstUserMessage` 是**持久化字段**：旧版本把空会话写成
 * `'Untitled session'`，当前版本写 `'未命名会话'`。判空若只认当前字面量，
 * 升级后旧的空会话会以「孤儿存储」回流进 /checkpoint 列表（可选、可删）。
 */
import { describe, it, expect } from 'vitest';
import {
	isUntitledTitle,
	normalizeTitle,
} from '../../../extensions/auto/pi-rewind/commands/checkpoint-storage.js';

describe('isUntitledTitle：空会话判读要认旧字面量', () => {
	it('空 / 空白 / 缺字段 → 空会话', () => {
		expect(isUntitledTitle(undefined)).toBe(true);
		expect(isUntitledTitle('')).toBe(true);
		expect(isUntitledTitle('  \n\t ')).toBe(true);
	});

	it('当前字面量与旧版本字面量都算空（升级后旧 manifest 仍会被跳过）', () => {
		expect(isUntitledTitle('未命名会话')).toBe(true);
		expect(isUntitledTitle('Untitled session')).toBe(true);
	});

	it('真实标题不算空（不能被误跳掉）', () => {
		expect(isUntitledTitle('修一下 rewind 的空会话判读')).toBe(false);
		expect(isUntitledTitle('Untitled session 之后的追问')).toBe(false);
	});

	it('显示用 normalizeTitle 仍给中文字面量（判读不靠它）', () => {
		expect(normalizeTitle(undefined)).toBe('未命名会话');
		expect(normalizeTitle('Untitled session')).toBe('Untitled session');
	});
});
