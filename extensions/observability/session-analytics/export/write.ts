/**
 * 落盘与保留。
 *
 * 落点是**用户级** `~/.pi/agent/extensions-data/session-analytics/exports/`：
 * 这个扩展装在 `user-install` profile 上，会在任何项目的 cwd 里被打开——锚在仓库 `tmp/`
 * 会让导出散落在你走过的每个项目里，还会污染别人仓库的 `git status`。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 目录名格式：UTC 秒级时间戳，字典序 == 时间序。保留策略按它识别自己的目录。 */
export const EXPORT_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

/** 保留份数：超过即删最旧的整目录。 */
export const EXPORT_RETENTION = 20;

export interface ExportFile {
	name: string;
	content: string;
}

function pad(n: number, width = 2): string {
	return String(n).padStart(width, '0');
}

export function exportDirName(at: Date): string {
	return (
		`${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}` +
		`T${pad(at.getUTCHours())}-${pad(at.getUTCMinutes())}-${pad(at.getUTCSeconds())}Z`
	);
}

/**
 * 在 `<root>/<timestamp>/` 下写入本次导出的全部文件，返回该目录的绝对路径。
 *
 * **写入是原子的**：先写唯一命名的临时目录，全部文件写满后 `rename` 到最终目录。
 * 否则中途失败（ENOSPC / 配额 / 进程被杀）会留下一个「看起来有效」的半成品快照——
 * 对按 `exports/*​/index.html` 或 `exports/*​/run-meta.json` 读取的脚本而言，它与成功的一模一样，
 * 还会占掉保留配额的其中一格。
 *
 * 同秒冲突：最终目录名仍是秒级时间戳，所以两个进程同一秒导出时，后者的 `rename` 会失败并
 * **大声报错**（而不是像逐个覆盖那样拼出一个 `index.html` 与 `run-meta.json` 不同源的目录，
 * 破坏 ADR-0104 D3/D5）。重试一次即可落到下一秒。
 */
export async function writeExportSnapshot(
	root: string,
	files: ExportFile[],
	opts: { at?: Date } = {},
): Promise<string> {
	const name = exportDirName(opts.at ?? new Date());
	const dir = join(root, name);
	// 临时目录名带 pid + 随机后缀：不同进程的并发写入不会共用同一个 partial 目录。
	const tmp = join(root, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.partial`);

	await mkdir(tmp, { recursive: true });
	try {
		for (const file of files) {
			await writeFile(join(tmp, file.name), file.content, 'utf8');
		}
		await rename(tmp, dir);
	} catch (err) {
		// 清理失败不得盖掉真正的错误：临时目录名唯一且不符合快照命名格式，
		// 即使残留也不会被误认成快照、不会进入保留策略。
		await rm(tmp, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
	return dir;
}

/**
 * 滚动保留：只留最近 `keep` 个快照目录，更早的整目录删除。
 *
 * 只处理符合本插件命名格式的目录——目录里可能有人放了自己的笔记，不属于本策略管辖。
 * 返回被删除的目录名（升序），供调用方记日志。
 */
export async function pruneExports(root: string, keep = EXPORT_RETENTION): Promise<string[]> {
	let entries: string[];
	try {
		entries = (await readdir(root, { withFileTypes: true }))
			.filter((e) => e.isDirectory() && EXPORT_DIR_PATTERN.test(e.name))
			.map((e) => e.name)
			.sort();
	} catch (err) {
		// 首次导出前目录不存在 = 没有可清理的东西。其它错误（EACCES 等）不能谎报「无」，
		// 交给调用方记告警——静默按「已清理」处理会让保留策略永久失效而无人知晓。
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
