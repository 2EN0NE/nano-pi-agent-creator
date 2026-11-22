/**
 * scripts/lib/doc-scan.ts — 文档门禁（ADR / SPEC）共用的扫描域
 *
 * 为什么单独成文件：两个门禁的**作用域必须一致**，否则同一类死引用在一个门禁被抓、在另一个
 * 门禁静默通过。2026-11 实测：SPEC 门禁原只扫 `docs/` + 4 个根文件，`extensions/`、`skills/`、
 * `test/`、`scripts/` 里的 `SPEC-XXXX` 死引用全盲（沙箱验证：只在这些目录留死引用时门禁退 0）；
 * 而隔壁 ADR 门禁扫 7 个根目录。清单抄两份必然漂移，故共用同一实现。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 需要扫描引用的根目录（仓库相对路径）。 */
export const DOC_SCAN_ROOTS = [
	'extensions',
	'docs',
	'skills',
	'test',
	'bench',
	'scripts',
	'.github',
];

/** 需要扫描引用的仓库根文件。 */
export const DOC_SCAN_FILES = ['AGENTS.md', 'GLOSSARY.md', 'CHANGELOG.md', 'README.md'];

/** 参与引用扫描的文件后缀（`.json` / `.sh` 里也会写引用）。 */
export const DOC_SCAN_EXT = /\.(md|ts|tsx|sh|yml|yaml|json|py|mjs|js|cjs)$/;

/** 扫描时跳过的目录名（临时区、生成物与依赖目录）。 */
export const SKIP_DIRS = new Set([
	'node_modules',
	'.git',
	'.pi',
	'tmp',
	'temp',
	'results',
	'dist',
	'.scratch',
]);

// 用 dirents 判目录（不 statSync）：不跟随目录软链——否则软链环会无限递归直到栈溢出。
// 但软链目录**不能静默丢弃**：只经它可达的引用会躲过门禁（正是本模块要消灭的那类盲区），
// 故显式告警后跳过，让「门禁没覆盖这里」可见。
// 悬空软链不在此处兜底：它会在后续 readFileSync 处抛 ENOENT（宁可 fail-fast，不静默跳过整个文件）。
function walk(dir: string, out: string[]): void {
	if (!existsSync(dir)) return;
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP_DIRS.has(e.name)) continue;
		const p = join(dir, e.name);
		if (e.isDirectory()) {
			walk(p, out);
			continue;
		}
		if (e.isSymbolicLink() && statSync(p, { throwIfNoEntry: false })?.isDirectory()) {
			console.error(`[doc-scan] 跳过软链目录（其内引用不在门禁覆盖范围内）：${p}`);
			continue;
		}
		if (DOC_SCAN_EXT.test(e.name)) out.push(p);
	}
}

/** 收集所有参与引用扫描的文件：根文件 + 各根目录递归（按仓库相对路径）。 */
export function collectScanFiles(): string[] {
	const files: string[] = [];
	for (const f of DOC_SCAN_FILES) if (existsSync(f)) files.push(f);
	for (const d of DOC_SCAN_ROOTS) walk(d, files);
	return files;
}
