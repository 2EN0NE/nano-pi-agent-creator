#!/usr/bin/env node
/**
 * 离线包依赖树的「文件完整性」自检（随包分发）。
 *
 * 为什么需要它：`~/.pi/agent/npm` 与 `git/` 是**活快照**——pack 直接 rsync 拷贝，
 * 而 pi 装/更新 npm 插件是 `npm install <spec> --prefix <root>`，**就地写目录**，
 * 没有整体 rename 交换。所以 pack 一旦落在某个插件的安装窗口里，bundle 里就会带上
 * 一个**被截断的包**：加载照常成功（入口 index.ts 完好），只有用户触发具体功能时
 * 才静默失效。
 *
 * 典型受害形态（plannotator，2026-11 实测）：它的 UI 是单文件打包——
 *   `<html …> <plaintext hidden><!--plannotator:packed-assets--> {索引JSON}\n{资源原文…}`
 * 服务器 `packed-app.ts` 用 `bundle.slice(dataAt+start, dataAt+end)` 切资源返回。
 * HTML 尾部被截断时 slice 会**静默钳位**，回 `200` + 正确 Content-Type + 自洽的
 * Content-Length，既不 404 也不报错；而 **CSS 恰好是最后一块**，于是表现成
 * 「网页能打开、内容正常、完全没有样式」。
 *
 * 判据：索引里每个资源的切片长度必须等于声明长度（start/end 是 JS 侧算的，
 * 必须用 JS 字符串口径比对，用字节或 Buffer 切都会误报）。
 *
 * 退出码：0 = 通过（可能有提示）；1 = 发现截断/损坏；2 = 参数或环境错误；
 * 3 = 脚本自身异常（**不要**当成"发现截断"——调用方必须区分，否则崩溃会被误诊为资源损坏）。
 *
 * 用法：
 *   node verify-offline.mjs                        # 默认校验 ~/.pi/agent
 *   node verify-offline.mjs --agent-dir /path      # 指定 agent 目录（打包前查源机）
 *   node verify-offline.mjs --tree /path --tree …  # 追加扫描树（打包/门禁用）
 *   node verify-offline.mjs --report /tmp/v.json   # 额外落一份 JSON 报告
 */
import fs from 'node:fs';
import path from 'node:path';

// 崩溃与"发现截断"必须用不同退出码：node 未捕获异常默认退 1，会和「1 = 发现截断」撞车，
// 调用方就会把脚本自身崩溃误诊成"资源被截断、去重新 pack"。
process.on('uncaughtException', (err) => {
	process.stderr.write(
		`[verify-offline] 自检脚本自身异常（退出码 3，不是"发现截断"）：\n${err?.stack || err}\n`,
	);
	process.exit(3);
});

/** packed-app.ts 的 marker；不含它的 HTML 不是单文件打包型 UI（除非它是被截断了 marker 的那一半）。 */
const PACKED_ASSETS_MARKER = '<plaintext hidden><!--plannotator:packed-assets-->';

/** 打包型 UI 的页面本体引用 `/assets/<带 hash 的文件名>`；用于识别"marker 被截掉"的截断。 */
const PACKED_PAGE_ASSET_REF = /\/assets\/[A-Za-z0-9._-]+/;

/** HTML 文档是否正常收尾（截断的文件一定收不了尾）。 */
function endsWithHtmlClose(text) {
	return /<\/html>\s*$/i.test(text.trimEnd());
}

/** npm 半装留下的临时目录：`node_modules/.foo-1a2B3c4D`、`node_modules/@s/.foo-AbCdEf12` */
const STAGING_DIR = /^\..+-[A-Za-z0-9]{6,}$/;

function usageError(message) {
	process.stderr.write(`[verify-offline] ${message}\n`);
	process.stderr.write(
		'用法：node verify-offline.mjs [--agent-dir DIR] [--tree DIR]… [--report FILE]\n',
	);
	process.exit(2);
}

function parseArgs(argv) {
	const out = { trees: [] };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--agent-dir' || a === '--report' || a === '--tree') {
			const value = argv[i + 1];
			// 缺值时直接报"缺值"：否则会退化成 undefined → 报出与真实原因无关的错误
			if (value === undefined || value.startsWith('--')) usageError(`${a} 缺少参数值`);
			if (a === '--tree') out.trees.push(path.resolve(value));
			else out[a === '--agent-dir' ? 'agentDir' : 'report'] = value;
			i += 1;
		} else if (a === '--help' || a === '-h') {
			process.stdout.write(
				'用法：node verify-offline.mjs [--agent-dir DIR] [--tree DIR]… [--report FILE]\n',
			);
			process.exit(0);
		} else {
			usageError(`未知参数：${a}`);
		}
	}
	if (!out.agentDir) {
		// 不要退回 cwd 相对路径：那会静默校验错的目录（典型：仓库根下的 .pi/）
		if (!process.env.HOME) usageError('没有 --agent-dir，且 HOME 未设置');
		out.agentDir = path.join(process.env.HOME, '.pi', 'agent');
	}
	out.agentDir = path.resolve(out.agentDir);
	return out;
}

/** 广度受限的递归遍历；读不到的目录直接跳过（权限问题不归本脚本判定）。 */
function walk(root, { maxDepth, onFile, onDir }) {
	const stack = [{ dir: root, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop();
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			if (e.name === '.cache' || e.name.endsWith('.log')) continue;
			const full = path.join(dir, e.name);
			if (e.isDirectory()) {
				onDir?.(full, e.name, depth);
				if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
			} else if (e.isFile()) {
				onFile?.(full, e.name);
			}
		}
	}
}

/**
 * 校验一个单文件打包型 HTML 的每个内嵌资源切片。
 * 返回 null 表示「不是这类文件」。
 *
 * marker 本身也可能被截掉（拷贝只拿到前缀）：那种文件页面引用 `/assets/…` 却完全没有
 * pack 索引，按"不是这类文件"跳过就把**最严重的一种截断**（白屏）报成"通过"，故单列判据。
 * 残留盲区：截断点落在首个 `/assets/` 引用之前（文件只剩前几 KB）时无法自证，只能人工看。
 */
function broken(reason, entries = 0) {
	return { broken: reason, entries, short: [] };
}

/** 比对索引里每个资源的声明长度与实得长度。 */
function checkEntries(text, dataAt, index) {
	if (!index || typeof index !== 'object' || Array.isArray(index))
		return broken('索引不是对象（内容损坏）');
	const names = Object.keys(index);
	const short = [];
	for (const name of names) {
		const entry = index[name];
		// 条目残缺时不能默默跳过，也不能抛出去（那会被误读成"脚本自己崩了"）
		if (!entry || typeof entry.start !== 'number' || typeof entry.end !== 'number')
			return broken(`索引条目残缺（${name}）`, names.length);
		const want = entry.end - entry.start;
		const got = text.slice(dataAt + entry.start, dataAt + entry.end).length;
		if (got !== want) short.push({ name, want, got });
	}
	return { broken: null, entries: names.length, short };
}

function checkPackedHtml(file) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (err) {
		return broken(`读不到：${err.message}`);
	}
	const at = text.indexOf(PACKED_ASSETS_MARKER);
	if (at < 0) {
		if (!PACKED_PAGE_ASSET_REF.test(text) || endsWithHtmlClose(text)) return null;
		return broken('页面引用了 /assets/ 但没有 pack 索引且文档未收尾（marker 之前就被截断）');
	}
	const indexAt = at + PACKED_ASSETS_MARKER.length;
	const lineEnd = text.indexOf('\n', indexAt);
	if (lineEnd < 0) return broken('含 marker 但索引行不完整（文件被截断）');

	let index;
	try {
		index = JSON.parse(text.slice(indexAt, lineEnd));
	} catch (err) {
		return broken(`索引 JSON 解析失败（文件被截断）：${err.message}`);
	}
	return checkEntries(text, lineEnd + 1, index);
}

const errors = [];
const notices = [];
const { agentDir, report, trees: extraTrees } = parseArgs(process.argv.slice(2));

if (!fs.existsSync(agentDir)) {
	process.stderr.write(`[verify-offline] agent 目录不存在：${agentDir}\n`);
	process.exit(2);
}

// 只扫随包下发 / 第三方安装的几棵树；extensions/ 的可加载性由 probe.mjs 负责。
// 物化包布局：agent 目录下带 catalog.json 的目录（如 <namespace>/）同样纳入扫描。
const namespaceRoots = [];
try {
	for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(agentDir, entry.name);
		if (fs.existsSync(path.join(dir, 'catalog.json'))) namespaceRoots.push(dir);
	}
} catch {
	/* agent 目录读不到由下面统一报错 */
}
const roots = [
	...namespaceRoots,
	path.join(agentDir, 'npm', 'node_modules'),
	path.join(agentDir, 'node_modules'),
	path.join(agentDir, 'git'),
	path.join(agentDir, 'extensions'),
	...extraTrees,
].filter((p) => fs.existsSync(p));

const htmlFiles = [];
let stagingCount = 0;

for (const root of roots) {
	walk(root, {
		maxDepth: 8,
		onFile: (full, name) => {
			if (/\.html$/i.test(name)) htmlFiles.push(full);
		},
		onDir: (_full, name) => {
			if (STAGING_DIR.test(name)) stagingCount += 1;
		},
	});
}

let uiChecked = 0;
let assetsChecked = 0;
for (const file of htmlFiles) {
	const result = checkPackedHtml(file);
	if (!result) continue;
	uiChecked += 1;
	assetsChecked += result.entries;
	const rel = path.relative(agentDir, file);
	if (result.broken) {
		errors.push(`${rel}：${result.broken}`);
		continue;
	}
	if (result.short.length === 0) continue;
	const sample = result.short
		.slice(0, 5)
		.map((s) => `${s.name}（声明 ${s.want}，实得 ${s.got}）`);
	errors.push(
		`${rel}：${result.short.length}/${result.entries} 个内嵌资源被截断 → ${sample.join('；')}` +
			(result.short.length > 5 ? ` 等 ${result.short.length} 项` : ''),
	);
}

// staging 目录只作旁证：它在正常机器上也可能长期存在（npm 清理不彻底），不足以单独定罪，
// 但「有截断 + 有 staging 残留」就是打包时抓到安装窗口的强证据。
if (stagingCount > 0) {
	notices.push(`npm staging 残留 ${stagingCount} 处（安装未完成的痕迹，仅作旁证）`);
}

// ── 输出 ────────────────────────────────────────────────────────────
const summary = `单文件打包型 UI ${uiChecked} 个（${assetsChecked} 个内嵌资源），error ${errors.length} 个`;
process.stdout.write(`[verify-offline] agent 目录：${agentDir}\n`);
process.stdout.write(`[verify-offline] ${summary}\n`);
for (const e of errors) process.stdout.write(`  [ERROR] ${e}\n`);
for (const n of notices) process.stdout.write(`  [NOTE ] ${n}\n`);

if (errors.length === 0) {
	process.stdout.write('[verify-offline] 通过：没有发现被截断的打包资源\n');
} else {
	process.stdout.write(
		'[verify-offline] 失败：上面这些资源在磁盘上就是坏的（文件被截断），不是运行时问题。\n' +
			'  若来自离线包 → 打包时源机插件目录正处于安装/更新窗口，让 pi 空闲后重新 pack。\n',
	);
}

if (report) {
	try {
		const target = path.resolve(report);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		// 同目录 tmp + rename：崩溃/中断不会留下半截 JSON 被当成"本次结果"读到
		const tmp = `${target}.tmp-${process.pid}`;
		fs.writeFileSync(
			tmp,
			`${JSON.stringify(
				{
					checkedAt: new Date().toISOString(),
					agentDir,
					summary,
					uiChecked,
					assetsChecked,
					stagingCount,
					errors,
					notices,
				},
				null,
				2,
			)}\n`,
		);
		fs.renameSync(tmp, target);
	} catch (err) {
		process.stdout.write(`  [NOTE ] 写报告失败（${report}）：${err.message}\n`);
	}
}

process.exit(errors.length > 0 ? 1 : 0);
