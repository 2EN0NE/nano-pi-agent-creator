/**
 * 幽灵 socket 清理（ticket 05）。
 *
 * 背景事实：`/new` 会重绑扩展（pi 文档「会话替换」），socket 文件名只含 sessionId、不含 pid。
 * 旧实例没关掉的 socket 会留在 `~/.pi/session-control/`，别的成员探活会把它算成"在岗"，
 * 而它内部 ctx 已 stale。判定规则必须保守：**活着的一律不碰**。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:net';
import { sweepStaleSockets } from '../../../extensions/auto/control/index.js';
import { closeServers, listenFakeControl } from './org-lifecycle-helpers.js';

let dir = '';
let servers: Server[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ctl-sweep-'));
	servers = [];
});

afterEach(async () => {
	await closeServers(servers);
	rmSync(dir, { recursive: true, force: true });
});

/** 造一个"死 socket"文件（不存在监听者） */
function deadSocket(name: string, ageMs = 0): string {
	const p = join(dir, name);
	writeFileSync(p, '');
	if (ageMs > 0) {
		const t = new Date(Date.now() - ageMs);
		utimesSync(p, t, t);
	}
	return p;
}

const DAY = 24 * 60 * 60 * 1000;

describe('sweepStaleSockets', () => {
	it('本 pid 名下、不是当前会话的死 socket → 立刻清掉（这正是 /new 留下的幽灵）', async () => {
		const ghost = deadSocket('old-session.sock');
		writeFileSync(`${ghost}.owner`, String(process.pid), 'utf8');
		const removed = await sweepStaleSockets({
			dir,
			keep: join(dir, 'new-session.sock'),
			pid: process.pid,
		});
		expect(removed).toEqual([ghost]);
		expect(existsSync(ghost)).toBe(false);
		expect(existsSync(`${ghost}.owner`)).toBe(false);
	});

	it('当前会话的 socket 绝不删（keep 优先于一切）', async () => {
		const mine = deadSocket('current.sock');
		writeFileSync(`${mine}.owner`, String(process.pid), 'utf8');
		const removed = await sweepStaleSockets({ dir, keep: mine, pid: process.pid });
		expect(removed).toEqual([]);
		expect(existsSync(mine)).toBe(true);
	});

	it('活着的 socket 但 owner 是**别的** pid → 不碰（可能别的进程正在用）', async () => {
		const socketPath = join(dir, 'live.sock');
		servers.push(await listenFakeControl(socketPath));
		writeFileSync(`${socketPath}.owner`, '999999', 'utf8');
		const removed = await sweepStaleSockets({ dir, keep: null, pid: process.pid });
		expect(removed).toEqual([]);
		expect(existsSync(socketPath)).toBe(true);
	});

	it('活着的 socket 但 owner 写着本 pid（旧会话的幽灵，仍能连上）→ 也要清掉', async () => {
		// ADR-0156 背景 3 的幽灵就是这种形态：`/new` 之后旧 socket 仍被本进程监听，
		// 能连上但内部 ctx 已 stale。判活排在最前面会让它永远清不掉。
		const socketPath = join(dir, 'ghost.sock');
		servers.push(await listenFakeControl(socketPath));
		writeFileSync(`${socketPath}.owner`, String(process.pid), 'utf8');
		const removed = await sweepStaleSockets({
			dir,
			keep: join(dir, 'new-session.sock'),
			pid: process.pid,
		});
		expect(removed).toEqual([socketPath]);
		expect(existsSync(socketPath)).toBe(false);
	});

	it('别人名下的死 socket：未过阈值 → 保留（判活失败的瞬时状态不叫可删）', async () => {
		const other = deadSocket('other.sock', 60_000);
		writeFileSync(`${other}.owner`, '999999', 'utf8');
		const removed = await sweepStaleSockets({ dir, keep: null, pid: process.pid });
		expect(removed).toEqual([]);
		expect(existsSync(other)).toBe(true);
	});

	it('无人认领的死 socket：超过 mtime 阈值才清（旧版本残留）', async () => {
		const old = deadSocket('ancient.sock', 8 * DAY);
		const fresh = deadSocket('recent.sock', 1000);
		const removed = await sweepStaleSockets({ dir, keep: null, pid: process.pid });
		expect(removed).toEqual([old]);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
	});

	it('目录不存在 → 返回空数组，不抛（首次运行）', async () => {
		expect(
			await sweepStaleSockets({ dir: join(dir, 'nope'), keep: null, pid: process.pid }),
		).toEqual([]);
	});
});
