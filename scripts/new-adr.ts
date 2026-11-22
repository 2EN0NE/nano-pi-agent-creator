/**
 * 新建 ADR 脚手架 — 取号 + 渲染骨架（模板为唯一源）
 *
 * 用法：
 *   npm run adr:new -- <slug> ["<标题>"]
 *   npx tsx scripts/new-adr.ts backup-policy "备份与回滚策略"
 *
 * 为什么不让人手抄模板：结构合规靠「生成」比靠「记忆 + 门禁补漏」可靠——手抄容易漏状态行、
 * 漏「考虑过的选项」、编号取错，而这三样正是门禁要反复抓的东西（见 ADR-0102）。
 *
 * 生成物**去掉**模板末尾的「修订记录」空节：新 ADR 没有修订可记，留个空壳会被 `adr-skeleton`
 * 拦下（也只会在那里塞进非修订内容）。模板保留该节是为了示范「真发生修订时怎么写」。
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ADR_DIR = 'docs/adr';
const TEMPLATE = join(ADR_DIR, 'TEMPLATE.md');

function die(message: string): never {
	console.error(`✖ ${message}`);
	process.exit(1);
}

/** 本地日期（不用 toISOString：那是 UTC，跨时区会差一天） */
function today(): string {
	return new Date().toLocaleDateString('sv-SE');
}

function nextNumber(): string {
	if (!existsSync(ADR_DIR)) die(`找不到 ${ADR_DIR}（在仓库根目录运行）`);
	const nums = readdirSync(ADR_DIR)
		.filter((n) => /^\d{4}-.+\.md$/.test(n))
		.map((n) => Number(n.slice(0, 4)));
	return String(Math.max(...nums, 0) + 1).padStart(4, '0');
}

function main(): void {
	const [slug, ...titleParts] = process.argv.slice(2);
	if (!slug) die('用法：npm run adr:new -- <slug> ["<标题>"]');
	if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
		die(`slug 非法：${slug}（只允许小写字母/数字/连字符，形如 backup-policy）`);
	}
	if (!existsSync(TEMPLATE)) die(`找不到模板 ${TEMPLATE}（模板是唯一结构源）`);

	const num = nextNumber();
	const title = titleParts.join(' ').trim() || slug;
	const file = join(ADR_DIR, `${num}-${slug}.md`);
	// 自动取号让「同路径」几乎不可能撞上，所以额外守住「同名 slug」：两份同 slug 的 ADR
	// 在目录里无法凭文件名区分，读历史时等于制造了新的歧义。
	const sameSlug = readdirSync(ADR_DIR).find((n) => n.endsWith(`-${slug}.md`));
	if (sameSlug)
		die(`已存在同名 slug：docs/adr/${sameSlug}（改用更具体的 slug，或直接改那份 ADR）`);
	if (existsSync(file)) die(`${file} 已存在（不覆盖已有 ADR）`);

	const body = readFileSync(TEMPLATE, 'utf8')
		.replace(/^# ADR-00XX:.*$/m, `# ADR-${num}: ${title}`)
		.replace(/^- 日期：YYYY-MM-DD$/m, `- 日期：${today()}`)
		.replace(/^- 可选：涉及路径.*\n/m, '')
		// 修订记录里的示例行是格式示范，成品不该带着占位符（否则作者会误以为那是待填内容）
		.replace(/^- YYYY-MM-DD 部分修订.*\n/m, '')
		// 新 ADR 本来就没有修订可记：只留标题 + 引导句就是空壳（`adr-skeleton` 会拦），
		// 也会变成塞入非修订内容的垃圾桶。真发生修订时按「ADR 写作要点」再补这一节。
		.replace(/\n*## 修订记录\n\n只追加，不改写已有条目：\n?/, '\n');

	writeFileSync(file, body.endsWith('\n') ? body : `${body}\n`);
	console.log(`✔ 已创建 ${file}`);
	console.log('接下来：');
	console.log(
		'  1) 填「背景 / 考虑过的选项 / 决策 D<n> / 权衡 / 后果」（章节只有标题会被门禁拦）',
	);
	console.log('  2) npm run lint:adr:strict    # 自查骨架');
}

main();
