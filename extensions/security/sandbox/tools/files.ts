/**
 * 文件工具的内核强制（ADR-0163 D1/D13）。
 *
 * 分工：
 * - `write`：**落盘**经固定 worker 子进程，在沙箱内核策略下执行（写入是破坏面）；
 * - `read`：走应用层守卫（`tool_call` 预检 + canonicalize），不做 worker（大仓库高频，代价不值）。
 *
 * 为什么用 worker 而不是在进程内写：进程内的 fs 调用不受 OS 沙箱约束，等于 `write` 裸奔；
 * worker 里执行的是**固定程序**，模型给的只有 JSON 里的 path/content，不进 argv。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WriteOperations } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

import { wrapCommand } from '../backend/runtime.js';
import { evaluateWrite } from '../policy/evaluate.js';
import type { ResolvedPolicy } from '../policy/types.js';

const log = createLogger('sandbox:files');

/**
 * 固定 worker 程序：只认 JSON 里的 op/path/content，不做任何 argv 求值。
 *
 * 输入上限（16MB）到顶时**不回 exit(1)**：那会让父进程只看到「worker 异常退出（1）」，既看不出
 * 是体积限制，又像内核拒绝。这里把其余输入读完丢弃，再返回结构化的 `{ok:false, code:'E2BIG'}`。
 */
const WORKER_SOURCE = `const fs = require('node:fs/promises');
const MAX_INPUT = 16 * 1024 * 1024;
let input = '';
let tooLarge = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (tooLarge) return;
  input += chunk;
  if (input.length > MAX_INPUT) { tooLarge = true; input = ''; }
});
process.stdin.on('end', async () => {
  if (tooLarge) {
    process.stdout.write(JSON.stringify({ ok: false, error: '写入内容超过沙箱 worker 的 16MB 上限', code: 'E2BIG' }));
    return;
  }
  try {
    const { op, path, content } = JSON.parse(input);
    if (typeof path !== 'string') throw new Error('invalid path');
    if (op === 'write') await fs.writeFile(path, content ?? '', 'utf8');
    else if (op === 'mkdir') await fs.mkdir(path, { recursive: true });
    else if (op === 'delete') await fs.unlink(path);
    else throw new Error('unknown op: ' + op);
    process.stdout.write(JSON.stringify({ ok: true }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error && error.message, code: error && error.code }));
  }
});
`;

let workerPath: string | undefined;

/**
 * worker 由 pi 进程（不受限）落到临时目录；沙箱内只需要读它。
 *
 * 用 `mkdtempSync` 而不是固定文件名（`…-${pid}.cjs`）：临时目录是全局可写的，可预测的名字会被
 * 先占位成指向受害文件的符号链接，`writeFileSync` 一跟就是一次截断。目录随进程结束交给系统回收。
 */
function ensureWorker(): string {
	if (workerPath) return workerPath;
	const dir = mkdtempSync(join(tmpdir(), 'pi-sandbox-worker-'));
	workerPath = join(dir, 'file-worker.cjs');
	writeFileSync(workerPath, WORKER_SOURCE, 'utf8');
	return workerPath;
}

/**
 * 杀掉整棵进程树。
 *
 * `runConfined` 用 `detached: true` 把子进程放进自己的进程组，所以 `-pid` 能一次带走
 * 它启的子进程（`sandbox-exec` / worker）。只 `child.kill()` 会漏掉孙子进程：调用方已经
 * 拿到 `超时`，worker 却可能稍后才把文件写下去（报失败但副作用仍发生）。
 */
function killTree(child: ReturnType<typeof spawn>): void {
	if (child.pid) {
		try {
			process.kill(-child.pid, 'SIGKILL');
			return;
		} catch {
			// 进程组已不存在（子进程已退出）→ 退回单进程信号
		}
	}
	child.kill('SIGKILL');
}

/** 在沙箱内执行一次文件操作（固定 worker + 内核策略）。 */
export async function runConfined(payload: {
	op: 'write' | 'mkdir' | 'delete';
	path: string;
	content?: string;
}): Promise<void> {
	const worker = ensureWorker();
	const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(worker)}`;
	const wrapped = await wrapCommand(command);
	await new Promise<void>((resolve, reject) => {
		const child = spawn('bash', ['-c', wrapped], {
			stdio: ['pipe', 'pipe', 'pipe'],
			detached: true,
		});
		let out = '';
		let err = '';
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
		}, 60_000);
		child.stdout.on('data', (chunk) => {
			out += chunk;
		});
		child.stderr.on('data', (chunk) => {
			err += chunk;
		});
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (timedOut) {
				reject(new Error('沙箱写入 worker 超时（60s）'));
				return;
			}
			let parsed: { ok?: boolean; error?: string; code?: string };
			try {
				parsed = JSON.parse(out);
			} catch {
				reject(new Error(`沙箱写入 worker 异常退出（${code}）：${err || out || '无输出'}`));
				return;
			}
			if (!parsed.ok) {
				const error = new Error(parsed.error ?? '沙箱写入失败') as NodeJS.ErrnoException;
				error.code = parsed.code;
				reject(error);
				return;
			}
			resolve();
		});
		child.stdin.end(JSON.stringify(payload));
	});
}

/**
 * 内核拒绝的判据：只有权限类错误才是「沙箱拦的」。
 *
 * `runConfined` 也会因 ENOSPC / ENOENT / 超时而失败，那些不是拦截——混计会把状态栏与
 * `/sandbox` 的 `拦:N` 弄成噪声（`policy/denials.ts` 的契约：只统计本扩展主动拒绝的操作）。
 */
function isKernelDenial(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
	return code === 'EPERM' || code === 'EACCES';
}

/**
 * 受控写入口（ADR-0163 D13）：`write` 工具与 `@zenone/pi-edit` 共用同一条落盘路径。
 *
 * 先经应用层判定给出可读原因，再经内核策略真正执行——两层都在，缺一层就有一类场景漏掉。
 */
export function createGuardedWriteOperations(
	getPolicy: () => ResolvedPolicy,
	onDenied?: (kind: 'read' | 'write' | 'exec', detail: string) => void,
): WriteOperations {
	return {
		async writeFile(absolutePath, content) {
			assertWritable(absolutePath, getPolicy(), onDenied);
			try {
				await runConfined({ op: 'write', path: absolutePath, content });
			} catch (error) {
				if (isKernelDenial(error))
					onDenied?.('write', error instanceof Error ? error.message : String(error));
				throw error;
			}
		},
		async mkdir(dir) {
			assertWritable(dir, getPolicy(), onDenied);
			try {
				await runConfined({ op: 'mkdir', path: dir });
			} catch (error) {
				if (isKernelDenial(error))
					onDenied?.('write', error instanceof Error ? error.message : String(error));
				throw error;
			}
		},
	};
}

/**
 * 受控写入口（跨插件契约，`GLOSSARY.md`「受控写入口」）。
 *
 * 拉取式：`@zenone/pi-edit` 在真正落盘时调这里，沙箱在被调用的那一刻才读状态。
 */
export interface SandboxWriteBridge {
	available: () => boolean;
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	deleteFile: (absolutePath: string) => Promise<void>;
}

/**
 * 桥的三种状态。
 *
 * `blocked` 是 fail-closed 的载体（ADR-0163 D5）：后端不可用时沙箱仍要**接管**落盘并拒绝，
 * 不能报「我不在场」——那会让调用方回退到无沙箱写。
 */
export type WriteBridgeState =
	| { state: 'active'; policy: ResolvedPolicy }
	| { state: 'blocked'; reason: string }
	| { state: 'off' };

export const SANDBOX_WRITE_BRIDGE = '__sandboxWrite';

export function createSandboxWriteBridge(
	getState: () => WriteBridgeState,
	onDenied?: (kind: 'read' | 'write' | 'exec', detail: string, failClosed?: boolean) => void,
): SandboxWriteBridge {
	/** 当前可用的策略；不可用时给可读原因并抛出（不返回回退值）。 */
	const requirePolicy = (): ResolvedPolicy => {
		const current = getState();
		if (current.state === 'active') return current.policy;
		const reason = current.state === 'blocked' ? current.reason : '沙箱未启用';
		onDenied?.('write', reason, current.state === 'blocked');
		throw new Error(reason);
	};
	return {
		available: () => getState().state !== 'off',
		async writeFile(absolutePath, content) {
			const policy = requirePolicy();
			assertWritable(absolutePath, policy, onDenied);
			try {
				await runConfined({ op: 'write', path: absolutePath, content });
			} catch (error) {
				if (isKernelDenial(error))
					onDenied?.('write', error instanceof Error ? error.message : String(error));
				throw error;
			}
		},
		async deleteFile(absolutePath) {
			const policy = requirePolicy();
			assertWritable(absolutePath, policy, onDenied);
			try {
				await runConfined({ op: 'delete', path: absolutePath });
			} catch (error) {
				if (isKernelDenial(error))
					onDenied?.('write', error instanceof Error ? error.message : String(error));
				throw error;
			}
		},
	};
}

/** 应用层判定：拒绝时给可读原因（内核拒绝只会回 EPERM，看不出是被谁拦的）。 */
export function assertWritable(
	absolutePath: string,
	policy: ResolvedPolicy,
	onDenied?: (kind: 'read' | 'write' | 'exec', detail: string) => void,
): void {
	const decision = evaluateWrite(absolutePath, policy);
	if (decision.allowed) return;
	log.warn('写入被拒绝', { path: absolutePath, kind: decision.kind, rule: decision.rule });
	onDenied?.('write', decision.reason);
	throw new Error(decision.reason);
}
