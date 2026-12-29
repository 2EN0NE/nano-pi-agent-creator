/**
 * scripts/lib/doc-scan.ts — 文档门禁（ADR / SPEC）共用的扫描域
 *
 * 为什么单独成文件：两个门禁的**作用域必须一致**，否则同一类死引用在一个门禁被抓、在另一个
 * 门禁静默通过。2026-11 实测：SPEC 门禁原只扫 `docs/` + 4 个根文件，`extensions/`、`skills/`、
 * `test/`、`scripts/` 里的 `SPEC-XXXX` 死引用全盲（沙箱验证：只在这些目录留死引用时门禁退 0）；
 * 而隔壁 ADR 门禁扫 7 个根目录。清单抄两份必然漂移，故共用同一实现。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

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

/**
 * 不参与引用扫描的子树（仓库相对路径前缀）。
 *
 * 与 SKIP_DIRS 的区别：这些目录在仓库里、也在 git 里，属于**逐字节外部快照**。它们的文档与代码
 * 引用的是**外部项目的编号空间**（例如上游自己编号空间里的 0005 号），用本仓的编号表判会恒假红；
 * 而改写上游文档来迁就本仓门禁，会破坏快照的字节一致性与同步通道（ADR-0170 D1/D3）。
 * 想排除一棵子树时登记在这里，而不是在门禁脚本里加临时判断——两个门禁共用本清单。
 */
const SCAN_EXCLUDED_PREFIXES = [
	join('extensions', 'auto', 'pi-model-router', 'upstream') + sep, // 上游快照（ADR-0170 D1）：独立编号空间
];

/** 收集所有参与引用扫描的文件：根文件 + 各根目录递归（按仓库相对路径）。 */
export function collectScanFiles(): string[] {
	const files: string[] = [];
	for (const f of DOC_SCAN_FILES) if (existsSync(f)) files.push(f);
	for (const d of DOC_SCAN_ROOTS) walk(d, files);
	return files.filter((f) => !SCAN_EXCLUDED_PREFIXES.some((p) => f.startsWith(p)));
}
