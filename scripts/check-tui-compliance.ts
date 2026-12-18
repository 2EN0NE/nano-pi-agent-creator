/**
 * TUI 合规门禁 — 检测三类视觉违规（ADR-0084）
 *
 * 用法：
 *   npx tsx scripts/check-tui-compliance.ts            # 告警模式（exit 0）
 *   npx tsx scripts/check-tui-compliance.ts --error    # 阻塞模式（发现违规 exit 1）
 *
 * 检测项：
 *   1. 硬编码 ANSI 颜色（SGR 序列以 m 结尾；排除按键序列 \x1b[A-D）
 *   2. 双宽 emoji / 图标（Unicode Extended_Pictographic；单宽箭头 ↑↓←→ 不在其内，天然放行）
 *   3. padEnd/repeat 配 .length 的对齐写法（提示性，需人工确认）
 *   4. 就地改写 render() 返回值（链式 `.render(…).push(…)` 与「先赋值给变量再改」两种形态）
 *   5. handleInput 里用原始字节字面量判键（`data === '\x1b'`；应用 matchesKey）
 *   6. 方角/圆角边框（┌┐└┘╭╮╰╯；纯横线范式，改用 topBorder/bottomBorder 或 ─）
 *   7. 面板有底框无顶框（DynamicBorder/bottomBorder 配不上 TitleBar/topBorder/`── ` 嵌名）
 *
 * 豁免（ADR-0084）：catch-the-fox（像素网格）、pi-tmux-status（tmux 状态栏）、
 * session-analytics / resources-tree（连续色阶热力图，theme 无对应 API）
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const SCAN_DIRS = ['extensions']; // 共享 TUI 辅助已迁入 extensions/meta/pi-tui-helpers（ADR-0074）
const EXEMPT_FILES = new Set([
	'extensions/tui/demo-catch-the-fox', // 像素网格渲染，直接输出 ANSI 转义
	'extensions/auto/pi-tmux-status', // tmux 状态栏 emoji，非 Pi TUI 渲染路径
	'extensions/meta/pi-logger', // 日志基础设施，给终端日志着色（ADR-0084：日志文本不受限）
	'extensions/observability/session-analytics', // 日历热力图：模型颜色加权 RGB + 亮度，连续色阶
	'extensions/context/resources-tree/utils', // 用量比例 256 色渐变，连续色阶
	'extensions/auto/pi-model-router/upstream/config-agent-renderer.ts', // 上游 vendored 渲染器（字节保真，ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/result-viewer.ts', // 上游 vendored 结果查看器（字节保真，ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/expandable-rows.ts', // 上游 vendored 展开行渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/init-save-summary.ts', // 上游 vendored 初始化摘要渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/notice.ts', // 上游 vendored 通知渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/probe-progress.ts', // 上游 vendored 探测进度渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/searchable-select.ts', // 上游 vendored 选择器渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/ui/summary-panel.ts', // 上游 vendored 汇总面板渲染（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/bifrost-commands.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/classifier-status.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/config-agent.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/config-approval.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/inspect-view.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/json-tree.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/result-viewer.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
	'extensions/auto/pi-model-router/upstream/tests/runtime-dimout-observation.test.ts', // 上游 vendored 测试快照（ADR-0170 D1）
]);

// 公开命令面板的帮助覆盖例外：每个条目登记原因、范围与责任票号；补齐 withPluginHelp 后应删除条目。
interface HelpCoverageException {
	reason: string;
	scope: string;
	ticket: string;
}
const HELP_COVERAGE_EXCEPTIONS = new Map<string, HelpCoverageException>([
	[
		'extensions/security/sandbox',
		{
			reason: '手写 ? 帮助页（非 withPluginHelp 实现）',
			scope: 'extensions/security/sandbox/ui/panel.ts 的 /sandbox 公开面板',
			ticket: '票 04 合法实现登记（长期例外）',
		},
	],
	[
		'extensions/meta/selector',
		{
			reason: '共享选择/应答原语；/no-agent 不是该面板的入口命令',
			scope: 'extensions/meta/selector 的共享 selectPanel/应答组件',
			ticket: '票 04 共享原语登记（长期例外）',
		},
	],
]);

interface Finding {
	file: string;
	line: number;
	rule: string;
	text: string;
}

// 检测 1：硬编码 ANSI **颜色** SGR 序列（\x1b[...m / \033[...m / \u001b[...m）
// 匹配颜色码：30-38（前景+256/24位）、40-48（背景）、90-97（亮前景）、100-107（亮背景），
// 含变量插值形态（38;5;${code} / 38;2;${r};${g};${b}）。
// 豁免：reset(0)/bold(1)/dim(2)/italic(3)/underline(4)/normal(22) 等样式序列；
//       连续色阶（数据可视化热力图）由 EXEMPT_FILES 显式豁免，不依赖 regex 巧合漏检。
const ANSI_COLOR_RE =
	/\\(?:x1b|033|u001b)\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:[;0-9]|\$\{[^}]*\})*m/g;

// 检测 2：双宽 emoji / 图标。\p{Extended_Pictographic} 覆盖双宽 emoji（📋⚠⏳▶🔴 等）；
// 显式补充 ✓(U+2713)/✗(U+2717)——它们不是 Extended_Pictographic（实测 false），
// 但宽度不确定、ADR-0084 明确禁止。
// 单宽箭头（U+2190-U+21FF，含 ↔↕↖ 等被 Extended_Pictographic 误收录的）在 scanFile 里排除。
const EMOJI_RE = /[\p{Extended_Pictographic}\u2713\u2717]/gu;

// 检测 3：.padEnd / .repeat 调用参数中直接使用 .length（启发式，提示性）
const LENGTH_ALIGN_RE = /\.(?:padEnd|repeat)\s*\([^)]*\.length\b/g;

// 检测 4：对 render() 返回值就地改写（数组变更方法 / 下标赋值）。
// 根因：pi-tui 1.6.0 起 `render()` 返回 `readonly string[]`，且 `Container` 在子组件与其输出
// 未变时**返回同一数组实例**（`renderChildLines()` → `return previous`）。就地把返回值 push/
// splice/排序/下标赋值 = 污染组件缓存：下次「无变化」时拿回的是被改过的旧行
// （若每帧都 push，行数会一帧帧增长，不止是「旧行」问题）。
//
// 两种形态都抓：
//   4a. 链式 —— `child.render(w).push(…)` / `child.render(w)[0] = …`（同一行）
//   4b. 先赋值 —— `const lines = child.render(w); … lines.push(…)`（跨行，靠 renderVars 跟踪）
// 不报：`[...x]`、`.map()`、`lines.push(...child.render(w))`（展开进自己的数组）。
// 已知盲区（写在这里是为了不让文档承诺大于实现）：返回值的多级传递/别名
// （`const a = render(); const b = a; b.push()`）、泛型实参带括号的调用、以及 `.render` 自身被赋给
// 变量再调用，都看不出来。
const RENDER_ARGS = String.raw`\((?:[^()]|\([^()]*\))*\)`; // 允许一层嵌套括号（如 render(Math.min(a, b))）
const RENDER_MUTATION_RE = new RegExp(
	String.raw`\.render\s*${RENDER_ARGS}\s*(?:\.\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)\s*\(|\[[^\]]*\]\s*=(?!=))`,
	'g',
);

// 检测 4b 的输入：RHS **整段就是一个 render 调用**的赋值（`const lines = child.render(w);`）。
// 带 `.map(...)`/`?? []`/`[...x]` 的都不是「持有 render 返回值」，不在跟踪范围。
const RENDER_RHS_RE = new RegExp(
	String.raw`^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\.\s*render\s*${RENDER_ARGS}\s*(?:as\s+[^;]+)?!?\s*;?\s*$`,
);
const DECLARE_ASSIGN_RE =
	/(?:^|[^.\w$])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/;
const REASSIGN_RE = /^\s*([A-Za-z_$][\w$]*)\s*=\s*(.*)$/;
// 4b 的命中形态：`<var>.push(…)` / `<var>[i] = …`
const VAR_MUTATION_RE =
	/\b([A-Za-z_$][\w$]*)\s*(?:\.\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)\s*\(|\[[^\]]*\]\s*=(?!=))/g;

/**
 * 去掉**注释**、保留字符串：用于「文件里到底有没有真代码用这个 API」这类文件级判据。
 * 必须去注释的原因是反例：`select-panel.ts` 的文档头注释里就写着「顶边框 `── title ──`
 * 嵌名」——把注释算作证据，删掉真代码也照样算「有顶框」。字符串要留着（内联
 * `'── ' + title` 是真实用法）。
 *
 * 逐字符扫描（**引号感知**）：早先的实现在这里用两条正则，字符串里的 `/<star>`、`//`
 * 会被当注释起点 —— `const glob = '**&#47;*.ts'` 之后紧跟一段 JSDoc 时，正则把
 * 「`/<star>` … 后面第一个 `<star>/`」之间的真实代码整段吃掉，被吃掉的正好可能是 `new TitleBar(...)`，
 * 于是阻塞门禁（`lint:tui --error`）误报。字符串里的 `//`（`'a//b'`、`'//server/share'`）
 * 同理会把该行剩余内容截掉。
 *
 * 已知盲区：正则字面量（`/[//]/`）里的 `/` 会被当注释起点。本仓无此形态；真出现时
 * 表现为「该文件被误判缺顶框」，是可见的误报而非静默漏检。
 */
function stripComments(src: string): string {
	let out = '';
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!;
		if (ch === '/' && src[i + 1] === '*') {
			const end = src.indexOf('*/', i + 2);
			if (end === -1) break;
			// 保留换行（与 `//` 分支同口径）：行号定位（helpEntries）靠它，删掉会让报错行号整体前移
			for (let j = i; j <= end + 1; j++) if (src[j] === '\n') out += '\n';
			i = end + 1;
			continue;
		}
		if (ch === '/' && src[i + 1] === '/') {
			const nl = src.indexOf('\n', i + 2);
			if (nl === -1) break;
			i = nl - 1; // 保留换行，行号与拼接都不受影响
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			out += ch;
			for (i++; i < src.length; i++) {
				out += src[i];
				if (src[i] === '\\') {
					if (i + 1 < src.length) out += src[++i];
					continue;
				}
				if (src[i] === ch) break;
			}
			continue;
		}
		out += ch;
	}
	return out;
}

/** 剥离字符串内容与行尾注释，只留结构字符——让花括号计数不被文本噪声干扰。 */
function stripLiterals(line: string): string {
	let out = '';
	let quote: string | null = null;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '/' && line[i + 1] === '/') break;
		out += ch;
	}
	return out;
}

/**
 * 每行语句所属的**块作用域** id + 作用域父子关系。
 *
 * 为什么需要作用域：4b 的判据是「该变量上方最近一次赋值是否来自 render()」。若整文件共用一张表，
 * 另一个函数里更早出现过的 `const lines = x.render(w)` 会让后面同名的**形参** `lines` 被当成
 * 持有 render 返回值——而本门禁在 pre-push / CI 都是阻塞项，误报等于挡下合法写法。
 * 花括号在剥离字符串后计数；模板字符串里的 `${…}` 本身配对，不影响深度。
 */
function computeScopes(lines: string[]): {
	scopeAt: number[];
	parentOf: Map<number, number | null>;
} {
	const scopeAt: number[] = [];
	const parentOf = new Map<number, number | null>([[0, null]]);
	const stack: number[] = [0];
	let nextId = 1;
	for (const raw of lines) {
		scopeAt.push(stack[stack.length - 1]!);
		for (const ch of stripLiterals(raw)) {
			if (ch === '{') {
				parentOf.set(nextId, stack[stack.length - 1]!);
				stack.push(nextId++);
			} else if (ch === '}' && stack.length > 1) {
				stack.pop();
			}
		}
	}
	return { scopeAt, parentOf };
}

interface Assignment {
	line: number;
	scope: number;
	render: boolean;
}

/**
 * 记录每个变量名在文件里的赋值点（行号 / 所属作用域 / 这次赋的是不是 render 返回值）。
 *
 * 判据是**就近 + 同作用域链**：某行的 `<var>.push(…)` 只看它**自身或祖先作用域**里、
 * 上方最近一次 `<var> =`。这样既保留「同一函数内（含嵌套 if/for）先取值再改」的命中，
 * 又不会让另一个函数/形参的同名变量被牵连。
 */
function collectAssignments(lines: string[]): Map<string, Assignment[]> {
	const { scopeAt } = computeScopes(lines);
	const table = new Map<string, Assignment[]>();
	const record = (name: string, line: number, render: boolean): void => {
		const list = table.get(name) ?? [];
		list.push({ line, scope: scopeAt[line] ?? 0, render });
		table.set(name, list);
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const declared = DECLARE_ASSIGN_RE.exec(line);
		if (declared) {
			record(declared[1]!, i, RENDER_RHS_RE.test(declared[2]!.trim()));
			continue;
		}
		const reassigned = REASSIGN_RE.exec(line);
		if (reassigned) record(reassigned[1]!, i, RENDER_RHS_RE.test(reassigned[2]!.trim()));
	}
	return table;
}

/** 该行上的 `<var>` 是否「在自身作用域链里，最近一次赋值来自 render()」。 */
function heldRenderResult(
	table: Map<string, Assignment[]>,
	name: string,
	line: number,
	scopes: { scopeAt: number[]; parentOf: Map<number, number | null> },
): boolean {
	const history = table.get(name);
	if (!history) return false;
	const chain = new Set<number>();
	let cursor: number | null = scopes.scopeAt[line] ?? 0;
	while (cursor !== null) {
		chain.add(cursor);
		cursor = scopes.parentOf.get(cursor) ?? null;
	}
	let latest: Assignment | undefined;
	for (const entry of history) {
		if (entry.line >= line) break; // 同一行的赋值与改写不在本规则判定内（语义不清）
		if (chain.has(entry.scope)) latest = entry;
	}
	return latest?.render === true;
}

// 检测 5：handleInput 里用原始字节/终端按键名称字面量判键
// （data === '\x1b' / "\x1b" / '\r' / 'Escape' / 'escape' / 'ArrowUp' 等）。
// 根因（实测）：终端按键编码不统一 —— Ghostty 走 Kitty keyboard protocol，Esc 发 `\x1b[27u`；
// tmux/screen 发 `\x1b`。硬编码比较会让同一个键在部分终端**完全收不到**（现象：面板卡死、Esc 没反应）。
// 一律用 matchesKey(data, Key.xxx)，或先经 parseKey 等统一归一化再判语义键名
// （docs/ui/template-ui/AGENTS.md §8 按键规则）。
// 变量名不限于 data：`handleInput(input)` 这类形参叫 input/ch/s/str/key 的写法同样要抓
// （曾经只认 data，`input === '\x1b'` 能静默绕过门禁）。
// 引号不限于单引号，命名键不区分大小写（同一类原始输入判断不能靠换写法绕过）。
// 豁免：同一行已有 matchesKey(...) 或 `key === '...'`（归一化后的语义键名）兜底。
// 命名键逐个列出大小写，不用 (?i:)（离线机可能运行较旧 Node）。
const RAW_KEY_WORDS = String.raw`(?:[Ee]scape|[Ee]sc|[Aa]rrow(?:[Uu]p|[Dd]own|[Ll]eft|[Rr]ight)|[Ee]nter|[Rr]eturn|[Tt]ab)`;
const HARDCODED_KEY_RE = new RegExp(
	String.raw`\b(?:data|input|keyData|ch|s|str|key|char|c)(?:\.toLowerCase\(\)|\?\.toLowerCase\(\))?\s*===?\s*(['"])(?:\\x1b(?:\[[A-Za-z0-9;~]*)?|\\r|\\n|\\t|\\x03|${RAW_KEY_WORDS})\1`,
	'g',
);

// 检测 8：`?` 帮助命令表（HelpCommand / OrgCommand 等 usage+description 对象）
// 帮助里只能列真实命令；面板私键（Enter/t/n/d）和操作教程不能伪装成命令或命令描述。
const HELP_OBJECT_RE = /\{[^{}]*\}/gs;
const HELP_KEY_HINT_RE = /\b(?:Enter|Space|Esc|Tab|F1)\b|↑↓|←→|看板按|看板当面按|面板内按键|footer/;

function readStringProperty(body: string, key: string): string | null {
	const re = new RegExp(
		String.raw`\b${key}\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|` +
			'`((?:\\\\[\\s\\S]|[^`\\\\])*)`' +
			')',
	);
	const m = re.exec(body);
	return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

function helpEntries(src: string): Array<{ usage: string; description: string; line: number }> {
	const entries: Array<{ usage: string; description: string; line: number }> = [];
	for (const match of src.matchAll(HELP_OBJECT_RE)) {
		const body = match[0];
		const usage = readStringProperty(body, 'usage');
		const description = readStringProperty(body, 'description');
		if (usage === null || description === null) continue;
		const line = src.slice(0, match.index ?? 0).split('\n').length;
		entries.push({ usage, description, line });
	}
	return entries;
}

// 存量欠账：先登记以阻止**新增**，迁移到 matchesKey 后删除对应条目。
const LEGACY_KEY_LITERAL_FILES = new Set([
	'extensions/meta/pi-session-tree/ui/panel.ts',
	'extensions/meta/pi-shortcuts/ui/editor.ts',
]);

// 检测 4（expect 脚本）：等待循环里只 send/sleep 而不读取 PTY。
// 根因（实测）：expect 停止读 PTY → pi 的 TUI 写满 PTY 缓冲后**同步阻塞在 write** →
// 事件循环冻结 → 工具调用不执行、exec 的 close 不再触发、覆盖层不渲染，最终用例超时
// 且留下未释放的锁（pi-rewind `/rewind` 用例曾因此稳定失败 120s）。
// 判定：循环体内含 send 与 sleep，但不含 expect / read / drain（后者是各文件的排空助手）。
// 排空写法：expect { -timeout 0 -re {.+} { exp_continue } timeout { } }（零延迟，不改节奏）。
const E2E_EXPECT_DIR = 'test/e2e/extensions';

function collectTsFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (entry === 'node_modules' || entry === '.pi') continue;
		const st = statSync(full);
		if (st.isDirectory()) collectTsFiles(full, out);
		else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) out.push(full);
	}
	return out;
}

/** 收集 expect 脚本（tui-*.test.sh / *.exp） */
function collectExpectFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (entry === 'node_modules') continue;
		const st = statSync(full);
		if (st.isDirectory()) collectExpectFiles(full, out);
		else if (entry.endsWith('.test.sh') || entry.endsWith('.exp')) out.push(full);
	}
	return out;
}

/**
 * 找出「等待循环只 send/sleep、不排空 PTY」的循环体行号。
 *
 * 用大括号配对（而非正则）提取 `while {…} { … }` / `for {…} { … }` 的**体**，
 * 再判断体内是否含 send+sleep、且无 expect/read/drain。嵌套循环由扫描自然覆盖。
 */
function findUndrainedLoops(src: string): number[] {
	const hits: number[] = [];
	const re = /(?:^|[\s;])(while|for)\s*\{/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src)) !== null) {
		// Tcl：while {cond} {body} / for {init} {cond} {incr} {body}
		// → 收集紧跟其后的所有大括号组，**最后一组**才是循环体（曾只跳 1 组，
		//   把 for 的「条件组」当成体 → 规则永不命中）。
		const groups: Array<{ start: number; end: number }> = [];
		let pos = src.indexOf('{', m.index);
		while (pos !== -1 && groups.length <= 4) {
			let depth = 0;
			let k = pos;
			for (; k < src.length; k++) {
				if (src[k] === '{') depth++;
				else if (src[k] === '}') {
					depth--;
					if (depth === 0) break;
				}
			}
			if (depth !== 0) break;
			groups.push({ start: pos, end: k });
			let nxt = k + 1;
			while (nxt < src.length && /\s/.test(src[nxt])) nxt++;
			if (src[nxt] !== '{') break;
			pos = nxt;
		}
		const last = groups[groups.length - 1];
		if (!last) continue;
		const body = src.slice(last.start, last.end + 1);
		const hasSleep = /\bsleep\b/.test(body);
		// 判据是「等待（sleep）期间不读 PTY」，**与是否 send 无关**：pi-rewind 的
		// 死锁循环体里只有 `file exists` 轮询（无 send），而 pi 正在流式输出 →
		// 同样写满 PTY 缓冲。只看 send 会漏掉真正的元凶（曾因此规则形同虚设）。
		// \bdrain 前缀匹配：harness 助手名为 drain_pty（\bdrain\b 会被下划线挡住 → 曾漏判）
		const drains = /\bexpect\b|\bread\b|\bdrain/.test(body);
		if (hasSleep && !drains) {
			hits.push(src.slice(0, m.index).split('\n').length);
		}
	}
	return hits;
}

function findUnboundedDrains(src: string): number[] {
	const hits: number[] = [];
	const re = /\bexpect\b[^\n]*\{/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src)) !== null) {
		const open = src.indexOf('{', m.index);
		const startLine = src.slice(0, open).split('\n').length;
		const startLineText = src.split('\n')[startLine - 1] ?? '';
		// 注释里的示例不算（缺陷只在真代码里）
		if (startLineText.trim().startsWith('#')) {
			re.lastIndex = open + 1;
			continue;
		}
		let depth = 0;
		let k = open;
		for (; k < src.length; k++) {
			if (src[k] === '{') depth++;
			else if (src[k] === '}') {
				depth--;
				if (depth === 0) break;
			}
		}
		if (depth !== 0) continue;
		const block = src.slice(open, k + 1);
		// 无界特征：`exp_continue` 反复续读 + `-timeout 0`（**无时间上限**）+ 无 `break`（无块数上限）
		// → pi 只要在流式输出就永远 exp_continue（实测 case 003 因此挂满 300s 被预算杀掉）。
		// 有界写法：`-timeout 2`（时间限）或带计数 `break`（块数限，见 harness 的 drain_pty）。
		if (
			/\bexp_continue\b/.test(block) &&
			/-timeout\s+0\b/.test(block) &&
			!/\bbreak\b/.test(block)
		) {
			hits.push(startLine);
		}
		re.lastIndex = k + 1;
	}
	return hits;
}

function scanExpectFile(file: string): Finding[] {
	const src = readFileSync(file, 'utf-8');
	const findings: Finding[] = findUndrainedLoops(src).map((line) => ({
		file,
		line,
		rule: 'expect-poll-without-drain',
		text: '等待循环内只 sleep 未读 PTY：pi 会写满 PTY 缓冲后同步阻塞（循环内加 drain_pty 20 或 expect { -timeout 2 ... }）',
	}));
	for (const line of findUnboundedDrains(src)) {
		findings.push({
			file,
			line,
			rule: 'unbounded-pty-drain',
			text: '排空无界：-timeout 0 + exp_continue 且无 break → pi 持续流式输出时永不返回（用 drain_pty 20，或给 -timeout 非 0）',
		});
	}
	return findings;
}

function extensionPluginDirs(): string[] {
	const dirs: string[] = [];
	const root = join(process.cwd(), 'extensions');
	if (!existsSync(root)) return dirs;
	for (const category of readdirSync(root)) {
		const categoryDir = join(root, category);
		if (!statSync(categoryDir).isDirectory()) continue;
		for (const name of readdirSync(categoryDir)) {
			const dir = join(categoryDir, name);
			if (statSync(dir).isDirectory() && existsSync(join(dir, 'package.json')))
				dirs.push(dir);
		}
	}
	return dirs;
}

function scanHelpCoverage(): Finding[] {
	const findings: Finding[] = [];
	const seen = new Set<string>();
	for (const dir of extensionPluginDirs()) {
		const rel = relative(process.cwd(), dir);
		seen.add(rel);
		let hasCommand = false;
		let hasPanel = false;
		let hasHelp = false;
		for (const file of collectTsFiles(dir)) {
			const code = stripComments(readFileSync(file, 'utf8'));
			if (/registerCommand\s*\(/.test(code)) hasCommand = true;
			// 泛型调用 `ctx.ui.custom<T>(...)` 同样算自绘面板入口（仓库里多数面板走这一形态）
			if (/\.ui\.custom\s*(?:<[^>]*>)?\s*\(/.test(code)) hasPanel = true;
			if (/withPluginHelp\s*\(/.test(code)) hasHelp = true;
		}
		const exception = HELP_COVERAGE_EXCEPTIONS.get(rel);
		if (hasCommand && hasPanel && !hasHelp && exception === undefined) {
			findings.push({
				file: rel,
				line: 1,
				rule: 'panel-help-coverage',
				text: '公开命令 + 自绘面板缺少 ? 帮助接线（接 withPluginHelp，或登记显式例外）',
			});
		}
		if (exception !== undefined && hasHelp) {
			findings.push({
				file: rel,
				line: 1,
				rule: 'panel-help-coverage',
				text: `帮助覆盖例外已过期（已接 withPluginHelp，请从例外清单移除）：${exception.reason}（${exception.ticket}）`,
			});
		}
	}
	// 例外清单的键对不上任何插件目录（拼写错误 / 插件已退役）时报孤儿例外，避免清单悄悄腐烂。
	// 仅当父分类目录存在时才报：夹具 cwd 下没有真实仓库的分类目录，不能把仓库级例外误报成夹具违规。
	for (const [key, exception] of HELP_COVERAGE_EXCEPTIONS) {
		if (seen.has(key)) continue;
		if (!existsSync(join(process.cwd(), dirname(key)))) continue;
		findings.push({
			file: key,
			line: 1,
			rule: 'panel-help-coverage',
			text: `帮助覆盖例外指向的插件不存在（拼写错误或已退役，请从例外清单移除）：${exception.reason}（${exception.ticket}）`,
		});
	}
	return findings;
}

function isExempt(rel: string): boolean {
	for (const prefix of EXEMPT_FILES) {
		if (rel.startsWith(prefix)) return true;
	}
	return false;
}

function scanFile(file: string): Finding[] {
	const findings: Finding[] = [];
	const rel = relative(process.cwd(), file);
	if (isExempt(rel)) return findings;

	const content = readFileSync(file, 'utf8');
	const code = stripComments(content);
	const lines = content.split('\n');

	// 检测 8：帮助命令表必须只包含真实命令形状，描述不得写面板操作键教程。
	for (const entry of helpEntries(code)) {
		if (!entry.usage.startsWith('/')) {
			findings.push({
				file: rel,
				line: entry.line,
				rule: 'help-command-usage',
				text: entry.usage,
			});
		}
		if (HELP_KEY_HINT_RE.test(entry.description)) {
			findings.push({
				file: rel,
				line: entry.line,
				rule: 'help-description-key-hints',
				text: entry.description,
			});
		}
	}

	// 检测 7（文件级）：有底框却没顶框 → 面板缺上横线（ADR-0084 / ADR-0145 D3）。
	// 根因实例（2026-12-11）：`pi-tui-helpers/select-panel.ts` 在「统一页脚」重构里把 TitleBar
	// 一并删了，底框留着、顶框消失——7 个插件 29 处 `selectPanel` 面板一起缺上横线，
	// 当时的门禁（颜色/emoji/宽度/方角）全都不看「上下是否对称」，所以静默了两周。
	// 顶框认四种形态：TitleBar 组件、topBorder()/titleBar() 手绘、内联 `── 标题 ` 字符串。
	// 底框只认**构造“new DynamicBorder(”或底层调用**bottomBorder(”——裸标识符会把
	// 「只 import 了 DynamicBorder」的文件也当成有底框（preset/command-help.ts 就 import 了它）。
	// 盲区：把整个边框交给别的模块渲染的文件也会被报——本仓现存文件都自带顶框标记，
	// 真遇上再往 EXEMPT_FILES 里写理由。
	if (
		/(?:new\s+DynamicBorder\s*\(|bottomBorder\s*\()/.test(code) &&
		!/(?:new\s+TitleBar\s*\(|topBorder\s*\(|titleBar\s*\(|\u2500\u2500 )/.test(code)
	) {
		findings.push({
			file: rel,
			line: 1,
			rule: 'panel-missing-top-border',
			text: '有底框无顶框：面板首行应为 `── 标题 ──`（TitleBar/topBorder/ui.custom 面板不可省）',
		});
	}
	// 检测 4b 的赋值表要跨行，先扫一遍全文件（见 collectAssignments 注释）
	const scopes = computeScopes(lines);
	const assignments = collectAssignments(lines);

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		// 跳过纯注释行，减少误报（含 /** 块注释开头行）
		if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))
			continue;
		// 行内豁免：// tui-exempt（ADR-0084：通知文案/日志文本不受限）
		if (line.includes('tui-exempt')) continue;

		for (const m of line.matchAll(ANSI_COLOR_RE)) {
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'hardcoded-ansi-color',
				text: m[0],
			});
		}
		for (const m of line.matchAll(EMOJI_RE)) {
			// 排除单宽箭头（U+2190-U+21FF，如 ↔↕↖），宽度恒为 1 无崩溃风险（ADR 允许 ↑↓←→ 及同类）
			const cp = m[0].codePointAt(0);
			if (cp !== undefined && cp >= 0x2190 && cp <= 0x21ff) continue;
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'wide-emoji',
				text: m[0],
			});
		}
		for (const m of line.matchAll(LENGTH_ALIGN_RE)) {
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'length-alignment',
				text: m[0],
			});
		}
		for (const m of line.matchAll(RENDER_MUTATION_RE)) {
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'render-mutation',
				text: m[0],
			});
		}
		// 4b：`const lines = child.render(w)` 之后再 `lines.push(…)` / `lines[0] = …`
		// 只看该变量**上方最近一次**赋值是不是 render 返回值（就近判据，见 heldRenderResult）
		for (const m of line.matchAll(VAR_MUTATION_RE)) {
			if (!heldRenderResult(assignments, m[1]!, i, scopes)) continue;
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'render-mutation',
				text: m[0],
			});
		}
		if (!LEGACY_KEY_LITERAL_FILES.has(rel)) {
			// 同一行已有规范化解析（matchesKey / KeybindingsManager 的 key === '...'）则不算硬编码
			const hasNormalizedKey = line.includes('matchesKey(') || /\bkey\s*===/.test(line);
			if (!hasNormalizedKey) {
				for (const m of line.matchAll(HARDCODED_KEY_RE)) {
					findings.push({
						file: rel,
						line: i + 1,
						rule: 'hardcoded-key-literal',
						text: m[0],
					});
				}
			}
		}
		// 方角/圆角边框：仅报成对的框（┌┐ 同行顶框、└┘ 同行底框）。
		// 单独的 └/├（树形 connector，如 '└─ '、'│' 延续）是树结构本体，ADR-0084 豁免。
		const hasTopCorners = line.includes('\u250c') && line.includes('\u2510');
		const hasBottomCorners = line.includes('\u2514') && line.includes('\u2518');
		if (hasTopCorners || hasBottomCorners) {
			findings.push({
				file: rel,
				line: i + 1,
				rule: 'box-corner',
				text: hasTopCorners ? '方角顶框' : '方角底框',
			});
		}
	}
	return findings;
}

function main(): void {
	const errorMode = process.argv.includes('--error');
	const files: string[] = [];
	for (const dir of SCAN_DIRS) files.push(...collectTsFiles(join(process.cwd(), dir)));
	const all: Finding[] = [];
	for (const f of files) all.push(...scanFile(f));
	for (const f of collectExpectFiles(join(process.cwd(), E2E_EXPECT_DIR))) {
		all.push(...scanExpectFile(f));
	}
	all.push(...scanHelpCoverage());

	if (all.length === 0) {
		console.log('TUI 合规检查通过：未发现违规。');
		return;
	}

	// 按规则分组统计
	const byRule = new Map<string, number>();
	for (const f of all) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);

	console.log(`TUI 合规检查：发现 ${all.length} 处违规\n`);
	for (const [rule, count] of byRule) console.log(`  ${rule}: ${count}`);
	console.log('');

	for (const f of all) {
		console.log(`${f.file}:${f.line}  [${f.rule}]  ${f.text}`);
	}

	console.log('\n规则说明：');
	console.log('  hardcoded-ansi-color: 硬编码 ANSI 颜色，改用 theme.fg/accent/... 主题色');
	console.log('  wide-emoji: 双宽 emoji/图标，改用纯文本（OK/BLOCK/[x]/[ ]/等）');
	console.log('  length-alignment: 对齐用 .length 而非 visibleWidth，宽字符会错位');
	console.log(
		'  render-mutation: 就地改写 render() 返回值（push/splice/sort/下标赋值）会污染组件缓存，先 [...lines] 复制',
	);
	console.log(
		'  box-corner: 方角/圆角边框（┌┐└┘╭╮╰╯），纯横线范式禁用（改用 topBorder/bottomBorder）',
	);
	console.log(
		'  panel-missing-top-border: 有底框无顶框，面板顶边框必须嵌名（TitleBar / topBorder）',
	);
	console.log(
		'  hardcoded-key-literal: 用 data/input === \'\\x1b\'/"\\x1b"/\'Escape\'/"escape" 等原始字节或按键名字面量判键，改用 matchesKey(data, Key.xxx)（终端编码不统一）',
	);
	console.log(
		'  help-command-usage: ? 帮助条目（usage）必须是真实斜杠命令（以 / 开头），面板私键不能伪装成命令',
	);
	console.log(
		'  help-description-key-hints: ? 帮助描述不得写面板操作键教程（Enter/Space/Esc/Tab/↑↓/面板内按键等）',
	);
	console.log(
		'  panel-help-coverage: 有公开命令的自绘面板需接 withPluginHelp（? 帮助），否则登记 HELP_COVERAGE_EXCEPTIONS',
	);
	console.log(
		'  expect-poll-without-drain: 等待循环只 sleep 不读 PTY → pi 会同步阻塞在 write（循环内调用 drain_pty 20）',
		'  unbounded-pty-drain: -timeout 0 + exp_continue 且无 break 的排空在持续流式输出下永不返回（用 drain_pty 20）',
	);
	console.log(
		'\n豁免提示：ctx.ui.notify() 通知文案、日志文本按 ADR-0084 不受限，命中需人工判断。',
	);

	if (errorMode) {
		console.log('\n[ERROR] 违规未清，阻塞。');
		process.exit(1);
	}
	console.log('\n[WARN] 告警模式，不阻塞（违规清完后再切 --error 阻塞）。');
}

main();
