/**
 * 可副本化（ADR-0137 D13 / SPEC-0002 C15）
 *
 * 为什么测：自包含包让同一个共享库在同一进程里出现**多份副本**——今天扁平安装下
 * 这些库只有单实例。多实例的失败不会报错，只会静默给出旧值（配置缓存各说各话）
 * 或撕裂写入（日志半行）。所以这里钉住三库的最小契约：
 *
 *   ① `pi-config`：A 实例 save 后，B 实例的 `get()` 立即看到新值（缓存按 mtime+size 失效）。
 *   ② `pi-logger`：连续多次写入不产生半行（appendFileSync + O_APPEND 语义）。
 *   ③ `pi-selector`：「是否有选择器打开」以 globalThis 为唯一真相，跨副本一致。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createConfigStore } from '@zenone/pi-config';
import { createLogger } from '../../../extensions/meta/pi-logger/api.js';
import { loadConfiguration } from '../../../extensions/meta/pi-logger/config.js';
import { isSelecting } from '@zenone/pi-selector';

interface Cfg {
	level: string;
	nested: { n: number };
}

const DEFAULTS: Cfg = { level: 'info', nested: { n: 1 } };

let tmpDir: string;

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), 'copy-safe-'));
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

describe('pi-config 双实例', () => {
	const storeFor = () =>
		createConfigStore<Cfg>({
			pluginName: 'copy-safe',
			defaults: DEFAULTS,
			homeDir: tmpDir,
			cwd: tmpDir,
		});

	it('A 写入后 B 立即读到新值（不依赖 reload）', () => {
		const a = storeFor();
		const b = storeFor();

		expect(b.get().level).toBe('info'); // B 先形成缓存
		expect(a.save({ level: 'debug', nested: { n: 1 } }, 'user')).toBe(true);

		expect(b.get().level).toBe('debug');
	});

	it('磁盘被外部改动（另一个进程/副本写的）也能被看到', () => {
		const store = storeFor();
		expect(store.get().level).toBe('info');

		const userFile = store.getPaths().userFile;
		mkdirSync(join(userFile, '..'), { recursive: true });
		writeFileSync(userFile, JSON.stringify({ level: 'warn' }), 'utf8');

		expect(store.get().level).toBe('warn');
	});

	it('未改动时返回同一对象引用（缓存仍然有效，不是每次都重读）', () => {
		const store = storeFor();
		const first = store.get();
		const second = store.get();
		expect(second).toBe(first);
	});
});

describe('pi-logger 并发写入不撕行', () => {
	const origCwd = process.cwd();
	let sandbox: string;

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), 'copy-safe-log-'));
		// 必须在任何日志调用之前 chdir：无事件总线时日志目录按 cwd 解析一次
		process.chdir(sandbox);
		loadConfiguration(sandbox);
	});

	afterEach(() => {
		process.chdir(origCwd);
	});

	it('同一 source 连续写入后每行完整、行数不缺', () => {
		// 复刻副本化场景：同一 source 由多个写入方各自持有自己的 logger 句柄
		const a = createLogger('copy-safe');
		const b = createLogger('copy-safe');
		for (let i = 0; i < 10; i += 1) {
			a.info('line-a-%d', i);
			b.info('line-b-%d', i);
		}

		const dir = join(sandbox, '.pi', 'logs');
		const files = readdirSync(dir).filter((f) => f.startsWith('copy-safe'));
		expect(files.length).toBe(1); // 两个句柄写同一个文件，不是各开一份
		const lines = readFileSync(join(dir, files[0]), 'utf8').split('\n').filter(Boolean);
		expect(lines.length).toBe(20);
		// 每行都带来源与消息体 ⇒ 没有半行（撕裂行会缺消息体）
		for (const line of lines) {
			expect(line).toContain('copy-safe');
			expect(line).toMatch(/line-[ab]-\d+/);
		}
	});
});

describe('pi-selector 选择态跨副本一致', () => {
	it('globalThis 上的状态就是真相，模块变量不再各说各话', () => {
		const g = globalThis as { __piTmuxDialogState?: { isSelecting?: boolean } };
		const previous = g.__piTmuxDialogState;
		try {
			g.__piTmuxDialogState = { isSelecting: true };
			expect(isSelecting()).toBe(true);
			g.__piTmuxDialogState = { isSelecting: false };
			expect(isSelecting()).toBe(false);
		} finally {
			g.__piTmuxDialogState = previous;
		}
	});
});

/**
 * 真正的「两份副本」：`vi.resetModules()` 后重新 import，得到**互相独立的模块实例**
 * （等价于同一个库被拷进两个宿主的 node_modules 各加载一份）。
 * 上面那些用例只用了同一个实例，护不住 D13 真正禁止的东西——进程级可变单例。
 */
describe('两份模块副本（vi.resetModules 模拟副本化加载）', () => {
	it('pi-logger：A 副本的日志目录不受 B 副本配置影响', async () => {
		const dirA = mkdtempSync(join(tmpdir(), 'copy-a-'));
		const dirB = mkdtempSync(join(tmpdir(), 'copy-b-'));
		const origCwd = process.cwd();
		process.chdir(dirA); // 无事件总线时日志目录按 cwd 解析一次

		vi.resetModules();
		const cfgA = await import('../../../extensions/meta/pi-logger/config.js');
		cfgA.loadConfiguration(dirA);
		const apiA = await import('../../../extensions/meta/pi-logger/api.js');

		vi.resetModules();
		const cfgB = await import('../../../extensions/meta/pi-logger/config.js');
		cfgB.loadConfiguration(dirB);

		// A 的句柄在 B 配置之后才用：状态是每副本一份，写入仍落在 A 的目录
		apiA.createLogger('copy-probe').info('after-b-configured');

		const logsA = join(dirA, '.pi', 'logs');
		expect(readdirSync(logsA).some((f) => f.startsWith('copy-probe'))).toBe(true);
		expect(existsSync(join(dirB, '.pi', 'logs', 'copy-probe.log'))).toBe(false);

		process.chdir(origCwd);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	});

	it('pi-journal：两份副本经 globalThis 共享同一真相（不各记一份模式）', async () => {
		vi.resetModules();
		const a = await import('../../../extensions/meta/pi-journal/api.js');
		vi.resetModules();
		const b = await import('../../../extensions/meta/pi-journal/api.js');

		a.bindMode({ mode: 'tui' });
		expect(b.currentMode()).toBe('tui'); // B 不是自己记了一份，而是读同一真相

		b.bindMode({ mode: 'print' });
		expect(a.currentMode()).toBe('print');
	});

	it('pi-journal：纯函数在两份副本间给出一致结果', async () => {
		vi.resetModules();
		const a = await import('../../../extensions/meta/pi-journal/api.js');
		vi.resetModules();
		const b = await import('../../../extensions/meta/pi-journal/api.js');

		const input = {
			kind: 'abort' as const,
			writer: 'plugin' as const,
			channel: 'command' as const,
			detail: { tool: 'bash' },
		};
		expect(JSON.stringify(a.makeFact(input))).toBe(JSON.stringify(b.makeFact(input)));
	});

	it('pi-config：两份副本各自新建 store 时互不共享缓存', async () => {
		vi.resetModules();
		const modA = await import('@zenone/pi-config');
		const storeA = modA.createConfigStore<Cfg>({
			pluginName: 'copy-safe',
			defaults: DEFAULTS,
			homeDir: tmpDir,
			cwd: tmpDir,
		});
		vi.resetModules();
		const modB = await import('@zenone/pi-config');
		const storeB = modB.createConfigStore<Cfg>({
			pluginName: 'copy-safe',
			defaults: DEFAULTS,
			homeDir: tmpDir,
			cwd: tmpDir,
		});

		expect(storeB.get().level).toBe('info');
		storeA.save({ level: 'error', nested: { n: 1 } }, 'user');
		expect(storeB.get().level).toBe('error');
	});
});
