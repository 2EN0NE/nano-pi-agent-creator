/**
 * doc-review / snapshots — 每轮评审前的代码侧留底（ADR-0080）
 *
 * 为什么插件自己留快照：pi-rewind 的 checkpoint 只覆盖会话 cwd 内的文件（ADR-0094），
 * 而文稿常在 cwd 之外；「改坏了怎么办」不能依赖宿主扩展。
 *
 * 布局（`<cwd>/tmp/.doc-review/<sessionId>/`）：
 *   pass-0.md / pass-1.md ...  每轮评审前的快照
 *   .gitignore                 内容 `*`，任何仓库里都不污染 git status
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export function docReviewRoot(cwd: string): string {
	return path.join(cwd, 'tmp', '.doc-review');
}

export function sessionDir(cwd: string, sessionId: string): string {
	return path.join(docReviewRoot(cwd), sessionId);
}

/** 建目录 + 写入自忽略的 `.gitignore`（已存在则跳过） */
export async function ensureSessionDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	const ignore = path.join(dir, '.gitignore');
	try {
		await fs.access(ignore);
	} catch {
		await fs.writeFile(ignore, '*\n', 'utf-8');
	}
}

export function snapshotPath(dir: string, pass: number): string {
	return path.join(dir, `pass-${pass}.md`);
}

/** 写一份快照，返回路径 */
export async function writeSnapshot(dir: string, pass: number, content: string): Promise<string> {
	await ensureSessionDir(dir);
	const file = snapshotPath(dir, pass);
	await fs.writeFile(file, content, 'utf-8');
	return file;
}

/** 写一份快照（内容是文件复制），返回路径 */
export async function copySnapshot(dir: string, pass: number, sourceFile: string): Promise<string> {
	const content = await fs.readFile(sourceFile, 'utf-8');
	return writeSnapshot(dir, pass, content);
}

export function hashText(text: string): string {
	return createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 16);
}

export async function readTextIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, 'utf-8');
	} catch {
		return null;
	}
}

/**
 * 当前文件是否与上一轮快照一致。
 * 不一致说明评审期间被外部改过（用户在编辑器保存），必须停下来问，不能静默覆盖。
 */
export async function isUnchangedSinceSnapshot(
	file: string,
	dir: string,
	pass: number,
): Promise<{ unchanged: boolean; currentHash: string; snapshotHash: string | null }> {
	const current = await fs.readFile(file, 'utf-8');
	const snapshot = await readTextIfExists(snapshotPath(dir, pass));
	return {
		unchanged: snapshot !== null && hashText(snapshot) === hashText(current),
		currentHash: hashText(current),
		snapshotHash: snapshot === null ? null : hashText(snapshot),
	};
}
