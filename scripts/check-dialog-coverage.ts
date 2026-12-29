/**
 * 对话框声明门禁 — 任何询问类 UI 调用点都必须能回答「无人应答时怎么办」（ADR-0161 D5）
 *
 * 用法：
 *   npx tsx scripts/check-dialog-coverage.ts            # 告警模式（exit 0）
 *   npx tsx scripts/check-dialog-coverage.ts --error    # 阻塞模式（有未声明则 exit 1）
 *
 * 判据（每条命中须在**所在函数体**内出现其一）：
 *   1. `isAttended(` / `isEnabled(` —— 调用方自己做了在场/生效判定
 *   2. `noAgentDefault`           —— 声明了免确认期采用的默认答案（放行语义）
 *   3. `// dialog-source: human <理由>` —— 显式声明「人类专属对话框，不需要在场判定」
 *
 * 为什么不查 `ctx.hasUI`：它既非充分也非必要条件（生效期 `ctx.hasUI` 恒为 true，
 * 见 ADR-0161 D3 约束 2），拿它当豁免会让「忘了判空」的调用点通过门禁。
 *
 * 已知边界（写进 README 与 ADR，避免被当成完备保证）：
 *   - 只判「有没有声明」，不判「声明写得对不对」（`isAttended` 写在无关分支里也能骗过门禁）
 *   - 看不到跨文件的间接调用：helper 只在其**定义处**被检查（定义处有闸门即等价安全）
 *   - 覆盖不到本仓库之外的扩展（npm 安装的第三方扩展）
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SCAN_DIRS = ['extensions'];
const EXEMPT_FILES = new Set([
	// 闸门与收口的实现方自身：这里的 `ctx.ui.custom` 是「开门」而不是「被门拦」
	'extensions/meta/selector/index.ts',
	'extensions/meta/selector/ui-funnel.ts',
]);

/**
 * 询问类 UI 调用点。
 *
 * **必须容忍显式类型实参**（`ctx.ui.custom<string | null>(`、`showSelect<Foo>(`）：实测全仓 245 处调用里
 * 有 65 处是泛型形式，早期版本的 `\s*\(` 把它们整类漏掉，于是 `confirm-tree.ts` 这种 A 类自动弹框
 * 会在「全部调用点均已声明」的结论下蒙混过关。泛型括号内不含括号，用 `[^()\n]` 限定避免跨行跑飞。
 */
const DIALOG_CALL =
	/\b(?:ctx\.ui\.(?:select|confirm|input|editor|custom)|showSelect|showConfirm|showConfirmDestructive)\s*(?:<[^()\n]{0,200}>\s*)?\(/;

const MARKERS = [
	// 注解必须带理由（ADR-0161 D5）：`dialog-source: human|agent <理由>`，裸标记不算声明。
	// 理由必须与标记同一行（用 `[ \t]` 而非 `\s`，否则下一行的代码会被当成理由）。
	// agent 分支用于「在场判定写在别的函数/文件里」的交接（如工具 execute 顶部拦、弹框在下方 helper）。
	{ re: /dialog-source:\s*agent[ \t]+\S/, why: 'dialog-source: agent <理由>' },
	{ re: /\bisAttended\s*\(/, why: 'isAttended(' },
	{ re: /\bisEnabled\s*\(/, why: 'isEnabled(' },
	{ re: /\bnoAgentDefault\b/, why: 'noAgentDefault' },
	{ re: /dialog-source:\s*human[ \t]+\S/, why: 'dialog-source: human <理由>' },
];

interface Finding {
	file: string;
	line: number;
	text: string;
	reason: string;
}

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name.startsWith('.')) continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
	}
	return out;
}

/**
 * 正则字面量的「起始 `/`」判据：前一个非空白字符是运算符/分隔符，或前一个词是关键字。
 * 没有这一步，`/'/` 里的引号会被当成字符串起点，后面的花括号配对全乱。
 */
const REGEX_PREV_CHARS = new Set('(,=:[!&|?{};+-*%~^<>'.split(''));
const REGEX_PREV_KEYWORD =
	/(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await)$/;

function isRegexStart(source: string, i: number): boolean {
	let j = i - 1;
	while (
		j >= 0 &&
		(source[j] === ' ' || source[j] === '\t' || source[j] === '\n' || source[j] === '\r')
	)
		j--;
	if (j < 0) return true;
	if (REGEX_PREV_CHARS.has(source[j])) return true;
	return REGEX_PREV_KEYWORD.test(source.slice(Math.max(0, j - 12), j + 1));
}

/** 跳到正则字面量的收尾斜杠之后（字符类 `[]` 内的 `/` 不算收尾；未闭合则止于行尾） */
function skipRegex(source: string, i: number): number {
	let j = i + 1;
	let inClass = false;
	while (j < source.length) {
		const c = source[j];
		if (c === '\\') {
			j += 2;
			continue;
		}
		if (c === '\n') return j;
		if (inClass) {
			if (c === ']') inClass = false;
		} else if (c === '[') {
			inClass = true;
		} else if (c === '/') {
			return j + 1;
		}
		j++;
	}
	return j;
}

/**
 * 用括号配对找出每个下标所在的**最内层花括号作用域文本**。
 *
 * 简单词法器：跳过行/块注释、三种字符串字面量与正则字面量（模板串的 `${}` 会被当成普通字符，
 * 对我们的判据无害——标记出现在模板串里的概率极低，且漏判方向是「报错」而非「放过」）。
 *
 * 正则字面量必须跳过：`/'/` 这类含引号的正则一旦被当成字符串起点，后续花括号配对会整段错位，
 * 作用域退化成「整个文件」，于是**同一文件里任何一处 `isAttended(` 都能让真正的违规点通过**。
 */
/**
 * 跳过字符串 / 模板字面量，返回其后的下标。
 *
 * 模板必须按 `${…}` 递归：里面可以再嵌字符串、对象字面量与嵌套模板
 * （`\`${a ? \`x\` : \`y\`}\``）。早期实现把整个模板当普通字符串，遇到嵌套反引号就
 * 提前收尾，之后的花括号配对整段错位——实测 `extensions/meta/preset/tools.ts` 因此
 * 丢掉外层作用域，已声明的调用点被误报成「顶层作用域没有声明」。
 */
function skipStringLiteral(source: string, i: number): number {
	const quote = source[i];
	i++;
	while (i < source.length) {
		const c = source[i];
		if (c === '\\') {
			i += 2;
			continue;
		}
		if (c === quote) return i + 1;
		if (quote === '`' && c === '$' && source[i + 1] === '{') {
			i = skipTemplateExpression(source, i + 2);
			continue;
		}
		i++;
	}
	return i;
}

/** 从 `${` 之后走到配对 `}` 之后（模板表达式里可能再嵌字符串 / 正则 / 模板） */
function skipTemplateExpression(source: string, i: number): number {
	let depth = 1;
	while (i < source.length) {
		const c = source[i];
		if (c === '/' && source[i + 1] === '/') {
			const nl = source.indexOf('\n', i);
			i = nl === -1 ? source.length : nl + 1;
			continue;
		}
		if (c === '/' && source[i + 1] === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end === -1 ? source.length : end + 2;
			continue;
		}
		if (c === '/' && isRegexStart(source, i)) {
			i = skipRegex(source, i);
			continue;
		}
		if (c === '"' || c === "'" || c === '`') {
			i = skipStringLiteral(source, i);
			continue;
		}
		if (c === '{') {
			depth++;
			i++;
			continue;
		}
		if (c === '}') {
			depth--;
			i++;
			if (depth === 0) return i;
			continue;
		}
		i++;
	}
	return i;
}

function braceScopes(source: string): { start: number; end: number }[] {
	const scopes: { start: number; end: number }[] = [];
	const stack: number[] = [];
	let i = 0;
	while (i < source.length) {
		const c = source[i];
		if (c === '/' && source[i + 1] === '/') {
			const nl = source.indexOf('\n', i);
			i = nl === -1 ? source.length : nl + 1;
			continue;
		}
		if (c === '/' && source[i + 1] === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end === -1 ? source.length : end + 2;
			continue;
		}
		if (c === '/' && isRegexStart(source, i)) {
			i = skipRegex(source, i);
			continue;
		}
		if (c === '"' || c === "'" || c === '`') {
			i = skipStringLiteral(source, i);
			continue;
		}
		if (c === '{') stack.push(i);
		else if (c === '}') {
			const start = stack.pop();
			if (start !== undefined) scopes.push({ start, end: i });
		}
		i++;
	}
	// 未闭合的作用域（词法器仍可能被没见过的语法骗到）按「延伸到文件末尾」记账：
	// 若直接丢弃它们，调用点会退化成「顶层作用域」，已声明的调用点被误报。
	for (const start of stack) scopes.push({ start, end: source.length });
	return scopes;
}

/**
 * 抹掉 `[from, to)` 内的嵌套作用域，只留**守卫 / 条件**文本。
 *
 * 为什么必须抹：外层作用域的 `slice` 天然包含其内部的嵌套函数体，于是
 * 「同一入口函数里另一个 command handler 写了 `isEnabled()`」会给当前调用点背书——
 * 实测假阴性（未声明的工厂级 `ctx.ui.confirm` 报 exit 0）。判据要的是「调用点自己的守卫」，
 * 不是「这个文件里某处提过一句」。
 */
function withoutNestedScopes(
	source: string,
	from: number,
	to: number,
	scopes: { start: number; end: number }[],
): string {
	const nested = scopes
		.filter((s) => s.start >= from && s.end < to)
		.sort((a, b) => a.start - b.start);
	let out = '';
	let cursor = from;
	for (const s of nested) {
		// 已被更外层的嵌套作用域覆盖（其文本整段丢弃）
		if (s.start < cursor) continue;
		out += source.slice(cursor, s.start);
		cursor = s.end + 1;
	}
	return out + source.slice(cursor, to);
}

function checkFile(file: string): Finding[] {
	const rel = relative(process.cwd(), file);
	if (EXEMPT_FILES.has(rel)) return [];
	const source = readFileSync(file, 'utf8');
	const scopes = braceScopes(source);
	const findings: Finding[] = [];

	for (const m of source.matchAll(new RegExp(DIALOG_CALL.source, 'g'))) {
		const idx = m.index ?? 0;
		// 由内向外最多取 3 层作用域：闸门常写成 `if (isAttended(ctx)) { … }`，
		// 判据在**外层块的条件里**，只看最内层会把已判定的调用点误报为未声明。
		const chain = scopes
			.filter((s) => s.start < idx && idx < s.end)
			.sort((a, b) => b.start - a.start)
			.slice(0, 3);
		const enclosing = chain[0];
		// 判据文本 = 最内层作用域全文（`if (isEnabled()) return;` 与调用点同块的情形）
		// ＋ 各外层作用域**到下一层起点为止**的守卫文本（`if (isAttended(ctx)) {` 的条件在块外）。
		// 外层前缀必须抹掉并列的嵌套作用域，否则「别的函数体里的标记」能给当前调用点背书。
		let text = '';
		if (enclosing) {
			text = source.slice(enclosing.start, enclosing.end);
			for (let i = 1; i < chain.length; i++) {
				text += `\n${withoutNestedScopes(source, chain[i].start, chain[i - 1].start, scopes)}`;
			}
		}
		if (MARKERS.some((mk) => mk.re.test(text))) continue;

		// 注释里的调用点不算（文档示例）
		const lineStart = source.lastIndexOf('\n', idx) + 1;
		const lineEnd = source.indexOf('\n', idx);
		const lineText = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
		if (/^\s*(\*|\/\/)/.test(lineText)) continue;

		findings.push({
			file: rel,
			line: source.slice(0, idx).split('\n').length,
			text: lineText.trim().slice(0, 100),
			reason: enclosing
				? '所在函数体内没有 isAttended( / isEnabled( / noAgentDefault / dialog-source: human'
				: '顶层作用域没有声明（应包在带判定的函数里）',
		});
	}
	return findings;
}

function main(): void {
	const errorMode = process.argv.includes('--error');
	const jsonMode = process.argv.includes('--json');
	const files = SCAN_DIRS.flatMap((d) => walk(d));
	const findings = files.flatMap(checkFile);

	if (jsonMode) {
		console.log(JSON.stringify(findings, null, 2));
		// 输出格式变 JSON，但阻塞语义不变：`--error` 下仍以退出码表达（否则「看起来能阻塞、实际不阻塞」）
		if (errorMode && findings.length > 0) process.exit(1);
		return;
	}

	if (findings.length === 0) {
		console.log(`对话框声明门禁：${files.length} 个文件，全部调用点均已声明 ✓`);
		return;
	}

	const byDir = new Map<string, number>();
	for (const f of findings) {
		const dir = f.file.split('/').slice(0, 2).join('/');
		byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
	}
	console.log(`对话框声明门禁：${findings.length} 处未声明（扫描 ${files.length} 个文件）\n`);
	for (const [dir, count] of [...byDir].sort((a, b) => b[1] - a[1])) {
		console.log(`  ${dir}: ${count}`);
	}
	console.log('');
	for (const f of findings) {
		console.log(`  ${f.file}:${f.line}  ${f.text}`);
		console.log(`      ✗ ${f.reason}`);
	}
	console.log('\n修复：在调用点所在函数体内加 `isAttended(ctx)` / `isEnabled()` 判定，');
	console.log('      或声明 `noAgentDefault`（放行，须写理由），');
	console.log('      或加 `// dialog-source: human <理由>`（人类专属对话框）。');
	if (errorMode) {
		console.log('\n[ERROR] 未声明调用点未清，阻塞（ADR-0161 D5）。');
		process.exit(1);
	}
	console.log('\n[WARN] 告警模式，不阻塞（分批注解完成后再切 --error）。');
}

main();
