/**
 * 读一个上下文文件的唯一入口（两段共用）。
 *
 * 安全口径集中在这里，别处不要再 `open` 上下文文件：
 * - `O_NOFOLLOW`：符号链接一律不跟随（逃出边界的常见通道）；
 * - 读取量被 `maxFileSizeBytes + 1` 卡住：stat 之后文件又长大也不会注入半个文件；
 * - 非 UTF-8 拒绝，错误只落固定原因码，绝不带路径与正文。
 */

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { StaleReason } from './registry.js';

export type ReadTextOutcome =
	| { kind: 'ok'; path: string; content: string; mtimeMs: number; size: number }
	| { kind: 'missing' }
	| { kind: 'skipped'; path: string; reason: StaleReason };

export async function readTextFile(
	path: string,
	maxFileSizeBytes: number,
): Promise<ReadTextOutcome> {
	let handle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const metadata = await handle.stat();
		if (!metadata.isFile()) return { kind: 'skipped', path, reason: 'unreadable' };
		if (metadata.size > maxFileSizeBytes) {
			return { kind: 'skipped', path, reason: 'too-large' };
		}
		const buffer = Buffer.alloc(maxFileSizeBytes + 1);
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
			if (bytesRead === 0) break;
			size += bytesRead;
		}
		if (size > maxFileSizeBytes) return { kind: 'skipped', path, reason: 'too-large' };
		let content: string;
		try {
			content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
		} catch {
			return { kind: 'skipped', path, reason: 'invalid-utf8' };
		}
		return {
			kind: 'ok',
			path,
			content: content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'),
			mtimeMs: metadata.mtimeMs,
			size,
		};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
		return { kind: 'skipped', path, reason: 'unreadable' };
	} finally {
		await handle?.close();
	}
}
