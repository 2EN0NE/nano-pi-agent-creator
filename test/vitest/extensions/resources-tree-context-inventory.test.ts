/**
 * 启动发现（Context Files / System Prompt 分组）
 *
 * 断言口径：**跟着 pi 的加载规则走**（候选文件名、每目录首个命中、全局 → 祖先 → cwd 顺序），
 * 而不是自己维护一份清单；「存在但没生效」单独计数。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
	CONTEXT_CANDIDATES,
	discoverContextInventory,
	effectivePromptScope,
} from '../../../extensions/context/resources-tree/context-inventory.js';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';

let root = '';
let agentDir = '';
let cwd = '';

function write(path: string, content: string): string {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, content);
	return path;
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'resources-tree-inv-'));
	agentDir = join(root, 'agent');
	cwd = join(root, 'repo', 'packages', 'app');
	mkdirSync(cwd, { recursive: true });

	// 全局
	write(join(agentDir, 'AGENTS.md'), 'g'.repeat(40));
	write(join(agentDir, 'SYSTEM.md'), 'system global');

	// 祖先链：根与中间层各有 AGENTS.md
	write(join(root, 'repo', 'AGENTS.md'), 'r'.repeat(80));
	write(join(root, 'repo', 'packages', 'AGENTS.md'), 'm'.repeat(20));

	// cwd 同时有 AGENTS.md 和 CLAUDE.md：后者被前者压掉（同一目录首个命中）
	write(join(cwd, 'AGENTS.md'), 'a'.repeat(120));
	write(join(cwd, 'CLAUDE.md'), 'c'.repeat(60));

	// cwd 的项目级 SYSTEM.md 与 APPEND_SYSTEM.md
	write(join(cwd, '.pi', 'SYSTEM.md'), 'project system');
	write(join(cwd, '.pi', 'APPEND_SYSTEM.md'), 'project append');
});

afterAll(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

describe('discoverContextInventory', () => {
	it('按 pi 的加载顺序列出生效文件（全局 → 祖先 → cwd）', () => {
		const inventory = discoverContextInventory(cwd, agentDir);
		const names = inventory.files.map((f) => f.path.replace(root, ''));
		expect(names).toEqual([
			'/agent/AGENTS.md',
			'/repo/AGENTS.md',
			'/repo/packages/AGENTS.md',
			'/repo/packages/app/AGENTS.md',
		]);
	});

	it('文件带上字符数（与面板 ~k 同源）', () => {
		const inventory = discoverContextInventory(cwd, agentDir);
		const cwdFile = inventory.files.at(-1);
		expect(cwdFile?.chars).toBe(120);
	});

	it('同目录被优先级的 CLAUDE.md 计入「被遮蔽」', () => {
		const inventory = discoverContextInventory(cwd, agentDir);
		expect(inventory.shadowed.map((p) => p.replace(root, ''))).toEqual([
			'/repo/packages/app/CLAUDE.md',
		]);
	});

	it('系统提示文件分项目/全局两处报出（不猜谁生效）', () => {
		const inventory = discoverContextInventory(cwd, agentDir);
		expect(inventory.systemPrompt.project?.replace(root, '')).toBe(
			'/repo/packages/app/.pi/SYSTEM.md',
		);
		expect(inventory.systemPrompt.global?.replace(root, '')).toBe('/agent/SYSTEM.md');
		expect(inventory.appendSystemPrompt.project?.replace(root, '')).toBe(
			'/repo/packages/app/.pi/APPEND_SYSTEM.md',
		);
		expect(inventory.appendSystemPrompt.global).toBeUndefined();
	});

	it('没有 context 文件时返回空清单而不是抛错', () => {
		const empty = mkdtempSync(join(tmpdir(), 'resources-tree-empty-'));
		try {
			const inventory = discoverContextInventory(empty, join(empty, 'nowhere'));
			expect(inventory.files).toEqual([]);
			expect(inventory.systemPrompt.project).toBeUndefined();
			expect(inventory.systemPrompt.global).toBeUndefined();
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});
});

describe('候选清单与 pi 的一致性（CONTEXT_CANDIDATES 是 pi 规则的镜像）', () => {
	it.each(CONTEXT_CANDIDATES)('只放 %s 时 pi 确实加载它（pi 改名单则本用例如实失败）', (name) => {
		const dir = mkdtempSync(join(tmpdir(), 'resources-tree-pin-'));
		const emptyAgent = mkdtempSync(join(tmpdir(), 'resources-tree-pin-agent-'));
		write(join(dir, name), 'x');
		try {
			const loaded = loadProjectContextFiles({ cwd: dir, agentDir: emptyAgent });
			// 按小写比：大小写不敏感文件系统上 pi 回的是**候选名**（`AGENTS.MD` 会回成 `AGENTS.md`）
			expect(loaded.some((f) => basename(f.path).toLowerCase() === name.toLowerCase())).toBe(
				true,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(emptyAgent, { recursive: true, force: true });
		}
	});

	it('同名目录不算候选（pi 跳过非普通文件，不记成「被遮蔽」）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'resources-tree-dir-'));
		const emptyAgent = mkdtempSync(join(tmpdir(), 'resources-tree-dir-agent-'));
		mkdirSync(join(dir, 'AGENTS.md'), { recursive: true });
		write(join(dir, 'CLAUDE.md'), 'c');
		try {
			const inventory = discoverContextInventory(dir, emptyAgent);
			// 目录不是候选：pi 会 continue 到 CLAUDE.md，且目录不该被记成「被遮蔽」
			expect(inventory.files.map((f) => basename(f.path))).toEqual(['CLAUDE.md']);
			expect(inventory.shadowed).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(emptyAgent, { recursive: true, force: true });
		}
	});
});

describe('effectivePromptScope（与 pi 的 SYSTEM.md 查找一致：两份互斥）', () => {
	it('trusted 且有项目文件 → 项目（不看全局）', () => {
		expect(effectivePromptScope({ project: '/p', global: '/g' }, true)).toBe('project');
	});

	it('未 trusted 且有全局文件 → 全局（项目文件被忽略）', () => {
		expect(effectivePromptScope({ project: '/p', global: '/g' }, false)).toBe('global');
	});

	it('未 trusted 且只有项目文件 → 无生效文件', () => {
		expect(effectivePromptScope({ project: '/p' }, false)).toBeUndefined();
	});

	it('仅全局文件 → 全局', () => {
		expect(effectivePromptScope({ global: '/g' }, true)).toBe('global');
	});
});
