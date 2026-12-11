#!/usr/bin/env node
/**
 * export-plugins.mjs — 离线取件导出（ADR-0137 D1 / D11；SPEC-0002 C4）
 *
 * 把选中的分发单元物化成「自包含目录 + catalog.json」，直接可拷到 U 盘/内网机器。
 * 与 `sync-to-local-pi.ts --layout package` 共用同一个物化器，只是落点与 mode 不同。
 *
 * 用法：
 *   node scripts/export-plugins.mjs --ext permission-gate --ext todos --skill e2e-test -o /media/usb
 *   node scripts/export-plugins.mjs --all -o ./tmp/export            # 全部常规分发单元
 *   node scripts/export-plugins.mjs --ext todos -o ./tmp/export --dry-run
 *
 * 产物：`<out>/<namespace>/<unit>/…` + `<out>/<namespace>/catalog.json`
 * 消费方：把 `<namespace>` 整个目录拷到自己机器，`.pi/settings.json` 写
 *   `{ "packages": [{ "source": "./<namespace>/<unit>" }] }`（相对路径按 settings 文件解析）。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverUnits, extensionInstallId, materialize, readJson } from './lib/materialize.mjs';

const argv = process.argv.slice(2);
const ext = [];
const skills = [];
let out;
let all = false;
let dryRun = false;
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === '--all') all = true;
	else if (arg === '--dry-run') dryRun = true;
	else if (['--ext', '--skill', '-o', '--out'].includes(arg)) {
		const value = argv[++i];
		if (!value?.trim() || value.startsWith('-')) throw new Error(`${arg} 缺参数`);
		if (arg === '--ext') ext.push(value);
		else if (arg === '--skill') skills.push(value);
		else {
			if (out !== undefined) throw new Error('-o / --out 只能指定一次');
			out = value;
		}
	} else throw new Error(`未知参数：${arg}`);
}

if (!out) {
	console.error('✖ 缺 -o <目录>（导出到哪个目录，例如 /media/usb 或 ./tmp/export）');
	process.exit(1);
}

const rootPkg = readJson(join(process.cwd(), 'package.json'));
const namespace = rootPkg.piBundle?.namespace;

const selectedIds = new Set([
	// `extensionInstallId` 让历史 `DEMO:<name>` 选择名仍可用（ADR-0151 的迁移垫片）。
	// 没有它时旧名会匹配不到任何单元，且不报「找不到」——只会导出一个空目录。
	...ext.map((id) => `extension:${extensionInstallId(id)}`),
	...skills.map((id) => `skill:${id}`),
]);
if (!all && selectedIds.size === 0) {
	console.error('✖ 至少指定一个 --ext / --skill，或用 --all 导出全部分发单元');
	process.exit(1);
}

const targetRoot = join(out, namespace);

const units = discoverUnits(process.cwd());
if (all) {
	for (const { kind, id } of units) {
		// The first TUI pilot is opt-in until user acceptance (SPEC-0003 C5).
		if (kind !== 'extension' || id !== 'ui-decision') selectedIds.add(`${kind}:${id}`);
	}
}

// Validate from the source checkout; the artifact and its verifier need no TS loader.
const selectedExtensions = units.filter(
	({ kind, id }) => kind === 'extension' && selectedIds.has(`extension:${id}`),
);
if (selectedExtensions.length) {
	const { assertPluginReadmes } = await import('./check-plugin-readme.ts');
	await assertPluginReadmes(selectedExtensions);
}

const { catalog } = materialize({
	repoRoot: process.cwd(),
	targetRoot,
	namespace,
	selectedIds: [...selectedIds],
	mode: 'export',
	targetKind: 'bundle',
	dryRun,
});

const lines = [];
lines.push(dryRun ? '（dry-run，未写盘）' : '已导出');
lines.push(`  命名空间：${namespace}`);
lines.push(`  落点：${targetRoot}`);
lines.push(
	`  单元：${catalog.items.length}（扩展 ${catalog.items.filter((i) => i.kind === 'extension').length}，技能 ${catalog.items.filter((i) => i.kind === 'skill').length}）`,
);
lines.push(
	`  来源：commit ${catalog.source.commit}${catalog.source.dirty ? '（工作区有未提交改动）' : ''}`,
);
for (const item of catalog.items) {
	lines.push(
		`    - ${item.id}@${item.version} (${item.kind}${Object.keys(item.libraries).length ? `, 依赖 ${Object.keys(item.libraries).length} 个库副本` : ''})`,
	);
}
lines.push('');
lines.push('消费方（无网机器）：');
lines.push(`  1) 拷贝 ${out}/${namespace}/ 到目标仓库的 .pi/ 下（用户级则放在 agent 目录下）。`);
lines.push('     不要从导出目录运行 pi install：Pi 只登记路径，不复制包。重新导出请用新目录。');
lines.push(`  2) 将下列条目合并到安装位置旁的 settings.json，保留已有包：`);
const settings = {
	packages: catalog.items
		.filter(({ loaded }) => loaded)
		.map(({ id }) => ({ source: `./${namespace}/${id}` })),
};
lines.push('     纯库无需声明；消费方扩展已内置各自需要的库副本。');
lines.push(JSON.stringify(settings, null, 2));
lines.push(
	`  3) 取件目录不含校验工具。请在已安装项目依赖的源码仓中运行：`,
	`     node scripts/check-distribution.mjs --verify --verify-catalog --verify-deps --target <目标 .pi 目录>`,
	`     若目标机没有源码仓，可在源机对取件目录运行 --verify-catalog --verify-deps。`,
);
console.log(lines.join('\n'));

if (!dryRun) {
	writeFileSync(
		join(targetRoot, 'README-取件说明.txt'),
		lines.slice(lines.indexOf('消费方（无网机器）：')).join('\n') + '\n',
	);
}
