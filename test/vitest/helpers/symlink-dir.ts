/**
 * 平台无关的目录软链（ADR-0151 D4/D6）。
 *
 * Windows 上 `'dir'` 建的是真符号链接，需要 Developer Mode / `SeCreateSymbolicLinkPrivilege`，
 * 普通账户直接 `EPERM`；`'junction'`（目录联接）无需特权，代价是目标必须是**绝对路径**。
 *
 * 边界：本 helper 只覆盖「目标已存在的目录链接」这一种形态。**文件**链接与**断链**
 * （如 `_pruneDeadZenoneLinks` 的用例）无法用 junction 表达，仍然需要符号链接特权——
 * 那批用例登记在 `docs/platform-support.md` 的「例外清单」与 ADR-0151 `D6` 里。
 */
import { symlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * 建目录软链，语义与 `symlinkSync(target, path, 'dir')` 一致：
 * `target` 为相对路径时按 `path` 所在目录解析（与 POSIX 软链一致）。
 */
export function symlinkDir(target: string, path: string): void {
	if (process.platform === 'win32') symlinkSync(resolve(dirname(path), target), path, 'junction');
	else symlinkSync(target, path, 'dir');
}
