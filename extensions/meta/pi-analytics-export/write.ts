/**
 * 快照目录的写入与保留（共享）。
 *
 * 为什么整目录原子：先写唯一命名的临时目录，全部文件写满后 `rename`。
 * 中途失败（ENOSPC / 配额 / 被杀）只会留下一个不符合快照命名的 `.partial` 目录，
 * 不会产出"看起来有效"的半成品快照（否则按 `exports/*​/index.html` 读取的脚本无法分辨）。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 目录名格式：UTC 秒级时间戳，字典序 == 时间序。保留策略按它识别自己的目录。 */
export const EXPORT_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

export const EXPORT_RETENTION = 20;

export interface ExportFile {
	name: string;
	content: string;
}

function pad(n: number, width = 2): string {
	return String(n).padStart(width, '0');
}

export function exportDirName(at: Date | number): string {
	const d = typeof at === 'number' ? new Date(at) : at;
	return (
		`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
		`T${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}Z`
	);
}

/** 在 `<root>/<timestamp>/` 下原子写入全部文件，返回目录绝对路径。 */
export async function writeExportSnapshot(
	root: string,
	files: readonly ExportFile[],
	opts: { at?: Date | number } = {},
): Promise<string> {
	const name = exportDirName(opts.at ?? new Date());
	const dir = join(root, name);
	// 临时目录名带 pid + 随机后缀：多进程并发写入不会共用同一个 partial 目录。
	const tmp = join(root, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.partial`);

	await mkdir(tmp, { recursive: true });
	try {
		for (const file of files) {
			await writeFile(join(tmp, file.name), file.content, 'utf8');
		}
		await rename(tmp, dir);
	} catch (err) {
		// 清理失败不得盖掉真正的错误：临时目录名唯一且不符合快照命名格式
		await rm(tmp, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
	return dir;
}

/**
 * 滚动保留：只留最近 `keep` 个快照目录。
 *
 * 只处理符合命名格式的目录（同级可能有人放了自己的笔记，不归本策略管辖）。
 * `ENOENT` = 首次导出前目录还不存在 → 视为无内容；其它错误向上抛，不谎报"已清理"。
 */
export async function pruneExports(root: string, keep = EXPORT_RETENTION): Promise<string[]> {
	let entries: string[];
	try {
		entries = (await readdir(root, { withFileTypes: true }))
			.filter((e) => e.isDirectory() && EXPORT_DIR_PATTERN.test(e.name))
			.map((e) => e.name)
			.sort();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw err;
	}
	const excess = entries.length - keep;
	if (excess <= 0) return [];
	const removed = entries.slice(0, excess);
	for (const name of removed) {
		await rm(join(root, name), { recursive: true, force: true });
	}
	return removed;
}
