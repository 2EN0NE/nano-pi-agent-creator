#!/usr/bin/env node
/**
 * 生成 docs/adr/INDEX.md —— ADR 决策索引（ADR-0117 D1）
 *
 * 纯派生：只读 docs/adr/*.md，只写 docs/adr/INDEX.md。字段固定四列（ADR-0117 D3）。
 * 不猜测格式：状态行兼容 `- 状态：` 与 `**状态**：` 两种写法；两列都缺时填占位符，
 * 并在 stderr 报出数量（存量债要让它在每次生成时被看见，而不是静默补全）。
 *
 * 用法：
 *   node scripts/gen-adr-index.mjs                 # 写入 docs/adr/INDEX.md
 *   node scripts/gen-adr-index.mjs --check         # 只校验：与磁盘不一致则 exit 1
 *   node scripts/gen-adr-index.mjs --root <dir>    # 覆盖仓库根（测试夹具用）
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

const ARGV = process.argv.slice(2);
const ROOT = resolve(
	ARGV.includes('--root')
		? ARGV[ARGV.indexOf('--root') + 1]
		: join(dirname(fileURLToPath(import.meta.url)), '..'),
);
const ADR_DIR = join(ROOT, 'docs/adr');
const OUT_FILE = join(ADR_DIR, 'INDEX.md');
const FILE_RE = /^(\d{4})-(.+)\.md$/;
// 2026-11 实测：93 份用 `- 状态：`，2 份（0004/0007）用 `**状态**：`，21 份无状态行。
const STATUS_RE = /^(?:- 状态：|\*\*状态\*\*：)\s*(.+)$/;
const DATE_RE = /^-\s*日期：\s*(.+)$/;

function parseAdrFile(name) {
	const text = readFileSync(join(ADR_DIR, name), 'utf8');
	const lines = text.split('\n');
	const h1 = lines.find((l) => l.startsWith('# ')) ?? '';
	const m = /^# ADR-(\d{4}):\s*(.*)$/.exec(h1);
	let status = '';
	let date = '';
	for (const raw of lines) {
		const line = raw.trim();
		if (!status) {
			const s = STATUS_RE.exec(line);
			if (s) status = s[1].trim();
		}
		if (!date) {
			const d = DATE_RE.exec(line);
			if (d) date = d[1].trim();
		}
	}
	return {
		num: m?.[1] ?? name.slice(0, 4),
		title: (m?.[2] ?? h1.replace(/^#\s*/, '')).trim(),
		status: status || '未标注',
		date: date || '—',
	};
}

/** 表格单元格：转义管道符。三列同走这条路径——只在标题转义，任一状态行写进 `|`
 *  就会静默产出多列行，让表结构与 `--check` 的真实内容脱节。 */
function cell(text) {
	return String(text).replace(/\|/g, '\\|');
}

/** 状态列只留可检索 token：剥掉 Markdown 强调符、截到第一个括号/逗号，再封顶 48 字。
 *  原因：① 索引存在的唯一理由是「一次 grep 定位」，`- 状态：**accepted**（…）` 这种写法
 *  若原样落表，`grep '| accepted '` 会漏掉它（实测 25 份 ADR 是这种写法）；
 *  ② ADR-0055 的状态行有 466 字，原样内插后 prettier 表对齐会把 116 行全部
 *  填到 600+ 字宽，`grep` 输出不可读（2026-11-20 实测）。 */
function statusToken(status) {
	const cut = String(status)
		.replace(/\*\*/g, '')
		.split(/[（(，,]/)[0]
		.trim();
	return cut.length > 48 ? `${cut.slice(0, 47)}…` : cut;
}

function render() {
	const files = existsSync(ADR_DIR)
		? readdirSync(ADR_DIR)
				.filter((n) => FILE_RE.test(n))
				.sort((a, b) => a.localeCompare(b))
		: [];
	const rows = files.map(parseAdrFile);
	const missingStatus = rows.filter((r) => r.status === '未标注').length;
	const missingDate = rows.filter((r) => r.date === '—').length;
	/** 未标注项里的最大编号：注记不写死阈值（「均为 ≤0092」曾与实测不符——0093–0097 也缺日期）。 */
	const maxNumOf = (pred) =>
		rows
			.filter(pred)
			.map((r) => r.num)
			.sort()
			.at(-1) ?? '';
	const maxStatusNum = maxNumOf((r) => r.status === '未标注');
	const maxDateNum = maxNumOf((r) => r.date === '—');

	const out = [];
	out.push('# ADR 索引');
	out.push('');
	out.push('<!-- 自动生成，请勿手改：npm run adr:index（ADR-0117 D1） -->');
	out.push('');
	out.push(
		`共 ${rows.length} 份。按编号升序；状态取自各 ADR 的状态行，标题取自 H1。检索示例：\`grep -i '关键字' docs/adr/INDEX.md\`。`,
	);
	out.push('');
	out.push('| 编号 | 标题 | 状态 | 日期 |');
	out.push('| --- | --- | --- | --- |');
	for (const r of rows) {
		out.push(
			`| ADR-${r.num} | ${cell(r.title)} | ${cell(statusToken(r.status))} | ${cell(r.date)} |`,
		);
	}
	out.push('');
	if (missingStatus || missingDate) {
		out.push(
			`> 存量债：${missingStatus} 份未标注状态（最大编号 ${maxStatusNum || '—'}）、` +
				`${missingDate} 份未标注日期（最大编号 ${maxDateNum || '—'}）；` +
				'`lint:adr` 的骨架检查不覆盖它们，见 ADR-0117「后果」。',
		);
		out.push('');
	}
	return { text: out.join('\n'), count: rows.length, missingStatus, missingDate };
}

const { text: raw, count, missingStatus, missingDate } = render();

/**
 * 生成物必须与 prettier 结果逐字节一致，否则 `format:check` 与 `--check` 会互为敌人
 * （2026-11-20 实测：不格式化时 `--check` 与 prettier 后的文件必然不一致）。
 * 因此把格式化收进生成器内部：prettier 只是 devDependency，CI 与本地都装了。
 */
const prettierConfig = (await prettier.resolveConfig(OUT_FILE)) ?? {};
const text = await prettier.format(raw, { ...prettierConfig, parser: 'markdown' });

const check = process.argv.includes('--check');
const current = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, 'utf8') : null;

if (check) {
	if (current !== text) {
		// rule id 与 ADR-0117 D2/D4 的验证判据一字不差：否则「无 adr-index-drift」是恒真的假断言。
		process.stderr.write(
			'[adr-index] adr-index-drift: INDEX.md 与磁盘不一致：请运行 `npm run adr:index` 并提交结果\n',
		);
		process.exit(1);
	}
	process.stdout.write(`[adr-index] 一致（${count} 份）\n`);
	process.exit(0);
}

writeFileSync(OUT_FILE, text, 'utf8');
process.stdout.write(
	`[adr-index] 已写入 docs/adr/INDEX.md（${count} 份；未标注状态 ${missingStatus}、未标注日期 ${missingDate}）\n`,
);
