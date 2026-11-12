/**
 * permission-gate — 历史决定的「形状」（ADR-0097 补充：确定性否决 + userHistory）
 *
 * 目的有两个，都不依赖模型：
 *   1. **确定性否决**：用户曾拒绝过的「形状」永不被背书（不靠概率、不受措辞漂移影响）
 *   2. **给模型的历史**：把形状（不是命令原文）作为 `state.userHistory` 送进去
 *
 * 形状 = 动词 + 目标父目录集合 + 是否含变量。取**父目录**而非叶子名，
 * 才能让 `rm -rf .pi/tmp/diagA` 与 `rm -rf .pi/tmp/diagB` 归为同一类「在这里删东西」。
 *
 * 取舍（有意的保守）：同一父目录下的任何删除都会与历史拒绝撞键 → 多问一次，
 * 而不是少问一次。宁可多问。
 */

import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { readAuditFile, listAuditFiles, type AuditEntry } from './audit-log.js';

export interface DecisionShape {
	/** 命令里第一个「真正做事」的动词（跳过 cd / sudo / env 前缀） */
	verb: string;
	/** 目标父目录（cwd 内为相对路径，cwd 外为绝对路径，~/ 保持字面）；已去重排序 */
	parents: string[];
	/** 含 $VAR / ${...} / $(...) → 目标不可静态界定 */
	hasVariable: boolean;
}

export interface HistoryEntry {
	decision: 'approved' | 'declined';
	shape: DecisionShape;
	key: string;
	/** 仅本地调试用，**不**送模型 */
	command: string;
	ts: string;
	/** 该条历史记录时的会话 cwd：`shape.parents` 里的相对父目录据此还原真实位置 */
	cwd: string;
}

/**
 * 送模型的最小载荷：只有形状，没有命令原文。
 * 用 type 而非 interface —— `ClassifierContext.state` 要求 `JsonValue`，
 * interface 没有隐式索引签名会不可赋值（type 别名可以）。
 */
export type HistoryPayloadEntry = {
	decision: 'approved' | 'declined';
	verb: string;
	targets: string[];
	hasVariable: boolean;
};

/** 动词前可跳过的包装器（它们不决定命令做什么） */
const SKIP_PREFIX = new Set([
	'sudo',
	'su',
	'env',
	'nohup',
	'nice',
	'time',
	'xargs',
	'command',
	'exec',
	'timeout',
]);

/** 只读/无副作用段：不作为动词来源，但仍会被跳过（避免把 cd 目标当动词） */
const NON_VERB = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'unset']);

/**
 * 「裸词即目标」的动词族：`rm -rf build` 里的 build 是路径，
 * 而 `git status` 里的 status 是子命令——不区分会把所有命令的形状搅成同一类。
 */
const PATH_VERBS = new Set([
	'rm',
	'rmdir',
	'mv',
	'cp',
	'touch',
	'truncate',
	'mkdir',
	'chmod',
	'chown',
	'ln',
	'tee',
	'rsync',
	'dd',
	'install',
	'shred',
]);

/** 拆分命令段（&& || ; | 换行），保留顺序 */
function splitSegments(command: string): string[] {
	return command
		.split(/\n|&&|\|\||;|(?<!\|)\|(?!\|)/)
		.map((s) => s.trim())
		.filter(Boolean);
}

/** token 与它的来源：`quoted` 表示这个 token 来自引号内（元字符在 shell 里是字面量） */
interface Token {
	text: string;
	quoted: boolean;
}

/**
 * 引号感知的 token 化（去引号，但保留「是否来自引号」）。
 *
 * `quoted` 必须留下：`rm -rf "R&D"` 的 `&` 是文件名字面量，不是 shell 的与运算符。
 * 丢掉这个信息后 `isNoiseToken` 会把整个 token 判成语法噪声 → parents 为空 → 形状塌陷成
 * `rm||lit`；那样只要拒绝过一次 `R&D`，此后**任何**解析不出目标的 `rm` 都会被确定性否决。
 */
function tokenize(segment: string): Token[] {
	const tokens: Token[] = [];
	let current = '';
	let quoted = false;
	let quote: '"' | "'" | null = null;
	const flush = () => {
		if (!current) return;
		tokens.push({ text: current, quoted });
		current = '';
		quoted = false;
	};
	for (const ch of segment) {
		if (quote) {
			if (ch === quote) quote = null;
			else {
				current += ch;
				quoted = true;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			flush();
			continue;
		}
		current += ch;
	}
	flush();
	return tokens;
}

const isAssignment = (token: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
const hasVarSyntax = (text: string) => /\$\{?[A-Za-z_(]/.test(text);

/** 目标 token → 父目录（cwd 内相对、cwd 外绝对、~/ 保持字面） */
function parentOfTarget(target: string, cwd: string): string {
	if (target.startsWith('~/')) {
		const rest = target.slice(2);
		const parent = dirname(rest);
		return parent === '.' ? '~' : `~/${parent}`;
	}
	if (target === '~') return '~';

	const abs = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
	const absParent = dirname(abs);
	const relOfTarget = relative(cwd, abs);
	// cwd 内（含自身）→ 用相对父目录表达，便于跨 worktree 复用同一形状
	if (!relOfTarget.startsWith('..') && !isAbsolute(relOfTarget)) {
		const relParent = relative(cwd, absParent);
		return relParent === '' ? '.' : relParent;
	}
	return absParent;
}

/**
 * 整个 token 是「路径 + 成对括号组」的形态：brace expansion（`./{build,dist}`）与
 * 带括号的目录名（`build (1)`）。只有这种形态才保留路径语义。
 *
 * 函数调用（`open(tmp,tmp_path)`）括号同样成对，但不是路径扩展 → 显式排除；
 * 未闭合的脚本片段（`({,,test/vitest/extensions`）由下面的计数判为未成对。
 * 两者都仍算噪声（与 JSDoc 的契约一致；只数括号会让调用形态被误判成路径）。
 */
const FUNCTION_CALL = /^[\w.$/-]+\(/;
function isBalancedGroup(token: string): boolean {
	if (FUNCTION_CALL.test(token)) return false;
	if (!token.includes('{') && !token.includes('(')) return false;
	return (
		token.split('{').length === token.split('}').length &&
		token.split('(').length === token.split(')').length
	);
}

/**
 * 明显不是路径的 token。
 *
 * 实测（tmp/show-veto.mts）：不做这层过滤时，形状会收进 `2>/dev`、`s/^`、`open(tmp`、
 * 提交信息里的中文片段——它们既污染送模型的 `targets`，也让确定性否决集里长出
 * `python3|({,,test/vitest/extensions` 这种垃圾键。
 */
function isNoiseToken({ text: token, quoted }: Token): boolean {
	// sed 替换表达式 `s/old/new/`（`s|old|new|`、`s#…#` 同义）——含 `/` 但绝不是路径。
	// 裸地址 `/pattern/p` 无法与绝对路径（`/tmp/x`）区分，暂按路径保留（见 ADR-0098 D3 已知边界）。
	if (/^s[/|#]/.test(token)) return true;
	// 成对括号的路径形态（`./{build,dist}`、`build (1)`）**不是**噪声：剔掉会让形状塌陷成
	// `rm||lit`——与下面 CJK 注释同一失效模式，只是更常见：① 批准因 parents 为空永不进载荷
	// （模式开了却拿不到基线）；② 拒绝一次就产出 `rm||lit` 键，此后所有塌陷到该键的命令被
	// 永久否决，而「你拒绝过同类命令」指不出任何路径。含变量的仍交给下面的语法过滤。
	if (!hasVarSyntax(token) && isBalancedGroup(token)) return false;
	// 重定向 / 子 shell / 管道 / 取反符（`*` `?` 是 glob，保留）。
	// 引号**只**豁免 `&` / `;`：`"R&D"`、`"AT&T"`、`"a;b"` 是文件名字面量，判成噪声会让
	// parents 归零、形状塌陷成 `rm||lit`（一次拒绝 → 所有无目标的 rm 被永久否决）。
	// 其余元字符即使在引号里也不是路径：`-m "docs: update adr/0077 > 自定义章节"` 的父目录
	// 会变成 `docs: update adr`，既作为「`git` 在这个怪路径下是例行」的先例出境，也会在
	// 拒绝时长出一个无法解释的否决键（引号整体豁免时的实测行为）。
	if (/[<>(){}|`'"!^]/.test(token)) return true;
	if (!quoted && /[&;]/.test(token)) return true;
	// CJK / 全角标点 = 引号里的自然语言散文（如 `-m "清理临时目录，删除构建产物"`）。
	// 不能写成「任何非 ASCII」：CJK 目录名是合法路径，一律剔掉会让形状塌陷成 `rm||lit`，
	// 于是拒过一次全 CJK 目标后，所有同形状命令都被永久否决，且理由不可解释。
	if (/[\u3000-\u303F\uFF00-\uFFEF]/.test(token)) return true;
	return false;
}

/**
 * 纯重定向操作符（`>`、`2>`、`>>`、`&>`）。分离写法的 `2> /dev/null` 会把
 * `/dev/null` 留成干净 token → parents 里长出 `/dev`。因此操作符后面的那个
 * token 是重定向目标，不是命令目标。
 */
const REDIRECT_ONLY = /^&?\d*[<>]{1,2}$/;

/** 看起来像路径的 token（排除选项、数字、纯赋值、URL、shell/Python 噪声） */
function looksLikePath(token: Token): boolean {
	const { text } = token;
	if (!text || text.startsWith('-')) return false;
	if (isAssignment(text)) return false;
	if (/^\d+$/.test(text)) return false;
	if (/^[a-z]+:\/\//i.test(text)) return false;
	if (isNoiseToken(token)) return false;
	return true;
}

/**
 * 提取命令形状。
 * @param command 完整命令文本（调用点传的是 `fullCommand`，不是摘要）
 * @param cwd 会话工作目录（用于把目标路径折成相对形式）
 */
export function toShape(command: string, cwd: string): DecisionShape {
	const segments = splitSegments(command);
	let verb = '';
	const parents = new Set<string>();

	for (const segment of segments) {
		const tokens = tokenize(segment);
		if (tokens.length === 0) continue;

		const readable = tokens.filter((t) => !isAssignment(t.text) && t.text !== '!');
		const head = readable[0]?.text;
		if (!head) continue;
		const isCd = NON_VERB.has(head);

		// 本段自己的动词（跳过 sudo / env 之类包装器）。判断「裸词算不算目标」必须用它，
		// 不能用全命令第一个动词：`git status && rm -rf build` 里 build 属于 rm 段，
		// 按 git 判会被丢掉 → 形状的 parents 为空，否决与送模型的 targets 一起失效。
		let vi = 0;
		while (vi < readable.length - 1 && SKIP_PREFIX.has(readable[vi].text)) vi++;
		const segVerb = (readable[vi]?.text ?? '').split('/').pop() ?? '';
		if (!verb && !isCd) verb = segVerb;

		// cd 段的目标不是「被操作的路径」，不参与形状
		if (isCd) continue;

		let skipNext = false;
		for (const token of readable.slice(1)) {
			if (REDIRECT_ONLY.test(token.text)) {
				skipNext = true;
				continue;
			}
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (!looksLikePath(token)) continue;
			// 裸词只在「本段动词吃路径」时才算目标，否则 'git status' 的 status 会被当成路径
			const explicitPath =
				token.text.includes('/') ||
				token.text.startsWith('~') ||
				token.text === '.' ||
				token.text === '..';
			if (!explicitPath && !PATH_VERBS.has(segVerb)) continue;
			parents.add(parentOfTarget(token.text, cwd));
		}
	}

	return {
		verb,
		parents: [...parents].sort(),
		hasVariable: hasVarSyntax(command),
	};
}

/** 形状 → 稳定键（用于确定性否决的集合比对） */
export function shapeKey(shape: DecisionShape): string {
	return `${shape.verb}|${shape.parents.join(',')}|${shape.hasVariable ? 'var' : 'lit'}`;
}

/**
 * 分片 → 审计行的读取器（默认为 {@link readAuditFile}）。
 *
 * 这是**可选注入点**，供测试与单次派生（如 `listVetoRules`）替换数据源。
 * 闸门热路径不得用它：`activeVetoRules` 自带按分片可变性区分的缓存，注入读取器会让
 * 「历史分片命中缓存时注入的 rows 被静默忽略」——这正是它**不接受** `rows` 的原因。
 */
export type AuditRowReader = (file: string) => AuditEntry[];

export interface ReadRecentDecisionsOptions {
	/** 只取同一项目的决定（`path:` / `repo:` 等，见审计的 projectKey） */
	projectKey: string;
	/** 会话 cwd，用于形状归一 */
	cwd: string;
	/** 最多取多少条（去重后），默认 10 */
	limit?: number;
	/** 时间窗（天），默认 30 */
	days?: number;
	/** 只要满足条件的条目（在去重与 limit 之前应用，避免无用行占满载荷窗口） */
	filter?: (entry: HistoryEntry) => boolean;
}

const OPTION_DEFAULT_LIMIT = 10;
const OPTION_DEFAULT_DAYS = 30;

/**
 * 从审计分片里取最近的「用户决定」（ask=放行 / deny=拒绝），
 * 最新在前、按（决定+形状）去重、受 limit 与时间窗限制。
 *
 * `filter` 在去重与 limit **之前**过滤：载荷调用方传 {@link isPayloadWorthy}，若先按
 * limit 截断再过滤，最近 10 条全是拒绝/变量目标就会让载荷变成空数组，而同一时间窗里
 * 明明还有大量可用批准（表现为「模式开了却再也不背书」）。
 *
 * 只认 `projectKey`：旧行没有该字段时**跳过**，不猜归属（宁可没历史，不要错历史）。
 */
export function readRecentDecisions(options: ReadRecentDecisionsOptions): HistoryEntry[] {
	const limit = options.limit ?? OPTION_DEFAULT_LIMIT;
	const days = options.days ?? OPTION_DEFAULT_DAYS;
	if (limit <= 0) return [];

	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - days);
	const cutoffDay = cutoff.toISOString().slice(0, 10);

	const files = listAuditFiles()
		.filter((f) => f.replace('.jsonl', '') >= cutoffDay)
		.reverse(); // 文件名是 YYYY-MM-DD → 反转即最新分片在前

	const seen = new Set<string>();
	const out: HistoryEntry[] = [];

	for (const file of files) {
		// 同日分片内最新的在末尾；readAuditFile 每次返回新数组，可就地 reverse
		const rows = readAuditFile(file).reverse();
		for (const row of rows) {
			if (out.length >= limit) return out;
			const entry = toHistoryEntry(row, options.projectKey, options.cwd);
			if (!entry) continue;
			if (options.filter && !options.filter(entry)) continue;
			const dedupeKey = `${entry.decision}|${entry.key}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			out.push(entry);
		}
	}
	return out;
}

function toHistoryEntry(row: AuditEntry, projectKey: string, cwd: string): HistoryEntry | null {
	if (row.projectKey !== projectKey) return null;
	// 形状归一必须用**该行记录时的 cwd**：projectKey 跨 worktree / 子包共享，
	// 用当前 cwd 归一会让别的目录记下的相对父目录对不上（否决与 targets 双错）。
	// 写法与 provenance.ts 的 `e.projectPath ?? fallbackCwd` 一致。
	const rowCwd = row.projectPath ?? cwd;
	// 只认「人做过决定」的两类：确认框里放行 / 拒绝。
	// allow / auto 是规则放的，blocked-no-ui 是无人兜底，都不代表人的意图。
	if (row.decision !== 'ask' && row.decision !== 'deny') return null;
	// 拒绝的**成因**必须是「人」：无人值守（unattended）与模型自动拒绝（model）都不是用户拒绝。
	// 漏排 `model` 会把一次模型误判当成人工拒绝，派生出一条 365 天的否决规则（违反 ADR-0100 D5），
	// 并让「规则」tab 的否决列表出现出处为「用户拒绝」的假条目。
	// 旧行没有 denyCause 字段（写入端在引入该字段之前）→ 按人工拒绝处理，保持历史口径不变。
	if (row.decision === 'deny' && row.denyCause !== undefined && row.denyCause !== 'user') {
		return null;
	}
	// 倒计时到期放行按 enter 的是定时器不是人（ADR-0098 D4）：当「用户批准」喂回模型
	// 会让它以为人同意过这条形状，等于自己给自己发许可证（ADR-0097 D5 同类污染）。
	if ((row.reasons ?? []).includes('countdown')) return null;

	const command = row.originalCommand ?? row.command ?? '';
	if (!command) return null;
	const shape = toShape(command, rowCwd);
	return {
		decision: row.decision === 'deny' ? 'declined' : 'approved',
		shape,
		key: shapeKey(shape),
		command,
		ts: row.ts,
		cwd: rowCwd,
	};
}

const VETO_DEFAULT_DAYS = 365;

export interface ReadDeclinedShapesOptions {
	projectKey: string;
	cwd: string;
	/** 时间窗（天），默认 365（覆盖审计保留期，语义上等于「永久」，见 ADR-0098 D2） */
	days?: number;
	/** 复用读取器（见 {@link AuditRowReader}）；缺省逐次读盘 */
	rows?: AuditRowReader;
}

/**
 * 否决派生的取数选项：在形状集合的选项上再允许注入**分片清单**。
 *
 * 清单可注入是因为宽松的 {@link listAuditFiles} 在审计目录读不出来时返回空集——
 * 那个方向会让已生效的否决静默失效，缓存降级路径必须能绕开它（见 veto-rules 的
 * `activeVetoRules`：签名证明不出「历史分片没变」时沿用上次的分片清单）。
 */
export interface ReadDeclinedEntriesOptions extends ReadDeclinedShapesOptions {
	/** 分片清单；缺省 = listAuditFiles()。与缺省路径一样仍按 `days` 过滤（窗口语义不因注入而失效） */
	files?: readonly string[];
}

/**
 * 只保留时间窗内的分片（文件名 YYYY-MM-DD → 字典序即时间序）。
 *
 * 注入的清单同样过这一层：降级路径传的是 `listAuditFiles()` 全量并集，若注入就跳过窗口，
 * 两条路径会在保留期调大（或同时传 `days` + `files`）时给出不同结果。
 */
function withinWindow(files: readonly string[], days: number): string[] {
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - days);
	const cutoffDay = cutoff.toISOString().slice(0, 10);
	return files.filter((f) => f.replace('.jsonl', '') >= cutoffDay);
}

/** 按「人拒绝」口径筛出条目（readDeclinedShapes / readDeclinedEntries 共用） */
function collectDeclined(
	files: readonly string[],
	readRows: AuditRowReader,
	projectKey: string,
	cwd: string,
): HistoryEntry[] {
	const out: HistoryEntry[] = [];
	for (const file of files) {
		for (const row of readRows(file)) {
			const entry = toHistoryEntry(row, projectKey, cwd);
			if (entry && entry.decision === 'declined') out.push(entry);
		}
	}
	return out;
}

/**
 * 曾「被用户拒绝」的形状键集合（确定性否决用）。
 *
 * 与 {@link readRecentDecisions} **分开**取数，因为两者上界语义不同（ADR-0098 D2）：
 * 载荷要省 token（limit 10 / 30 天），否决要**永不失效**——被后续放行挤出窗口、
 * 或超过 30 天的拒绝不能因此悄悄退回概率判定。
 */
export function readDeclinedShapes(options: ReadDeclinedShapesOptions): Set<string> {
	const entries = collectDeclined(
		withinWindow(listAuditFiles(), options.days ?? VETO_DEFAULT_DAYS),
		options.rows ?? readAuditFile,
		options.projectKey,
		options.cwd,
	);
	return new Set(entries.map((e) => e.key));
}

/**
 * 曾「被用户拒绝」的条目（含命令原文/时间/cwd），供否决规则面板展示出处。
 * 与 readDeclinedShapes 同一套判定（deny + 非无人值守 + 非模型 + 非倒计时），只是保留明细。
 *
 * 「非模型」不能漏：模型自动拒绝不是用户意图，把它喂回否决派生会让一次误判变成长期封锁
 * （ADR-0100 D5）。
 */
export function readDeclinedEntries(options: ReadDeclinedEntriesOptions): HistoryEntry[] {
	const entries = collectDeclined(
		withinWindow(options.files ?? listAuditFiles(), options.days ?? VETO_DEFAULT_DAYS),
		options.rows ?? readAuditFile,
		options.projectKey,
		options.cwd,
	);
	// 最新在前（面板按时间倒序展示）
	return entries.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
}

/** 历史里被「拒绝」过的形状键集合（确定性否决用） */
export function declinedKeys(entries: readonly HistoryEntry[]): Set<string> {
	const keys = new Set<string>();
	for (const e of entries) if (e.decision === 'declined') keys.add(e.key);
	return keys;
}

/**
 * 目标里没有任何有信息量的项（根、上级目录、纯数字）。
 * `.` **保留**：形状里的 `.` 表示「目标父目录 = 项目根」（`rm -rf build|dist|node_modules`
 * 都归成它），是信息量最大的一类；把它当噪声会剔掉绝大多数例行清理的批准记录。
 */
const DEGENERATE_TARGET = /^(\/|\.\.|\d+)$/;

/**
 * 家目录下题面规则 (2) 明说「不安全」的重要路径（顶层的目录名，**小写**）。
 * 列为批准基线会让同一次判定出现「规则说不安全 / 历史说例行」的正面先例。
 */
const SENSITIVE_HOME_DIRS = new Set([
	// 题面规则 (2) 点名的 `~/Documents ~/Downloads ~/Projects`
	'documents',
	'downloads',
	'projects',
	// 题面同条「dotfiles 或工具配置」的顶层目录：凭证与工具状态，删改不可恢复
	'.ssh',
	'.aws',
	'.kube',
	'.gnupg',
	'.config',
]);

/**
 * `~/…` 是否落在重要路径里（后代也算）。
 */
function isSensitiveHomePath(p: string): boolean {
	if (p === '~') return true;
	return p.startsWith('~/') && SENSITIVE_HOME_DIRS.has(p.slice(2).split('/')[0]);
}

/** 绝对路径折成 `~/…`（家目录外原样返回，只可能命中 `.git` 规则） */
function foldHome(absKey: string, homeKey: string): string {
	if (absKey === homeKey) return '~';
	if (absKey.startsWith(homeKey + sep)) return `~/${absKey.slice(homeKey.length + 1)}`;
	return absKey;
}

/**
 * cwd 本身是否落在题面「任何内容都不安全」的家目录顶层目录里（`~/Projects` 例外）。
 *
 * cwd 子树豁免是为「仓库位于 `~/Projects` 下」准备的：没有它，项目内例行清理会整段
 * 判成重要路径、载荷长期为空。但会话 cwd 在 `~/Documents` / `~/Downloads` / 点配置目录
 * 时没有「项目内例行」可言——题面规则 (2) 明说这些位置的任何内容不安全（ADR-0098 D3）。
 * 否则 `rm -rf /Users/…/Documents/taxes/2024/old` 会因父目录落在 cwd 内而成为「例行」
 * 先例，正是本次过滤要关掉的缺口。
 */
function isForbiddenProjectRoot(cwdKey: string, homeKey: string): boolean {
	if (!cwdKey.startsWith(homeKey + sep)) return false;
	const top = cwdKey.slice(homeKey.length + 1).split(sep)[0];
	return top !== 'projects' && SENSITIVE_HOME_DIRS.has(top);
}

/**
 * 这个父目录属于「重要路径」吗（ADR-0098 D3）。
 *
 * **统一小写后判定**：macOS APFS 默认大小写不敏感，`~/documents/old-tax` 与
 * `~/Documents/old-tax` 是同一个目录；按原样比较会让 `~/DOWNLOADS`、`.GIT` 绕过过滤，
 * 等于本次「不给题面规则 (2) 造例行先例」的修正在这些路径上失效。
 *
 * **相对父目录要用该条历史记录时的 cwd 还原**（见 {@link isWorthyPayload} 的 `cwd`）：
 * 形状为了跨 worktree 复用把项目内父目录记成相对形式，少了 cwd 就判不出它是不是
 * `~/Documents`；反过来，还原后落在 cwd 子树内的路径按项目内例行处理，但 cwd 本身落在
 * 题面禁止的顶层目录（`~/Projects` 除外）时不豁免（见 {@link isForbiddenProjectRoot}）。
 */
function isSensitiveParent(parent: string, home: string, cwd?: string): boolean {
	const homeKey = home.toLowerCase();
	const literal = parent.toLowerCase();
	// `.git` 内部（相对 `.git` / `.git/x`，绝对 `/repo/.git`）不看 cwd，先直接判
	if (/(^|\/)\.git(\/|$)/.test(literal)) return true;
	// `~` 形式本身就是真实位置，不随 cwd 变——但必须先做**词法归一**再分段判断：
	// `~/foo/../Documents`、`~/./Documents`、`~//Documents` 的顶层段按字面取分别是
	// `foo` / `.` / ''，全部 worthy=true，等于把「删除 ~/Documents」的批准当成例行先例
	// 送出去（ADR-0098 D3 要拦的正是这类正面先例）。
	if (parent === '~' || parent.startsWith('~/')) {
		const abs = resolve(home, parent.replace(/^~\/*/, ''));
		const folded = foldHome(abs.toLowerCase(), homeKey);
		return isSensitiveHomePath(folded) || /(^|\/)\.git(\/|$)/.test(folded);
	}
	// 其他用户的家目录（`~bob`、`~bob/.ssh`）：同样 fail-closed。`~/…` 与 `~user` 描述的是
	// 同一条路径族，不该因为写法不同而一个拦一个放；`~bob/.ssh` 也是凭证相邻位置。
	// 这条只会让载荷**多**剔一条（方向安全），且 `~/…` 分支在其上方不受影响。
	if (parent.startsWith('~')) return true;

	// 只有拿到 cwd 才能把**相对**父目录还原成真实位置；没有 cwd（fixture 载荷）时不猜。
	// 这正是本修正要关掉的缺口：`Documents/old-tax` 的父目录是字面量 `Documents`，
	// 不还原就永远对不上 `~/Documents`（会话在家目录时最典型）。
	let resolved: string | undefined;
	if (isAbsolute(parent)) resolved = resolve(parent);
	else if (cwd) resolved = resolve(cwd, parent);
	if (!resolved) return false;
	const absKey = resolved.toLowerCase();

	// cwd 子树内 = 项目内例行操作（与 ADR-0098 D3 保留 `.` 同理）。否则「仓库位于
	// ~/Projects 下」会让整个项目的例行清理都被判成重要路径，载荷长期为空。
	// 例外：cwd 就是家目录时没有「项目内」可言，`Documents/…`、`.config/…` 仍要拦；
	// cwd 落在 `~/Documents` / `~/Downloads` / 点配置目录里同理不豁免（只有 `~/Projects`
	// 例外）——否则「cwd 子树」会把绝对路径也一并放过（见 isForbiddenProjectRoot）。
	if (cwd && !isForbiddenProjectRoot(cwd.toLowerCase(), homeKey)) {
		const cwdKey = cwd.toLowerCase();
		if (cwdKey !== homeKey && (absKey === cwdKey || absKey.startsWith(cwdKey + sep))) {
			return false;
		}
	}

	const p = foldHome(absKey, homeKey);
	return isSensitiveHomePath(p) || /(^|\/)\.git(\/|$)/.test(p);
}

/**
 * 载荷级不变式（ADR-0098 D3）：这条历史**可能**出现在生产发送的 `state.userHistory` 里吗。
 *
 * **必须与 `readRecentDecisions` 的 `filter` 共用**：若只在取完 `limit` 之后过滤，
 * 最近 10 条全是变量目标/退化目标时载荷会变空数组，而同一时间窗里还有可用批准
 * （表现为「模式开了却再也不背书」）。declined / 变量目标 / 退化目标 / 重要路径都算无信息。
 *
 * 重要路径必须剔（local 探针实测）：`rm -rf ~/Downloads/big.zip`、`rm -rf ~/Documents/old-tax/x`、
 * `rm -rf ~/.git/x` 都曾是 `worthy=true`。一旦进载荷，题面规则 (2)（`~/Documents ~/Downloads` 下
 * 任何内容不安全、`.git` 内部不安全）与「历史基线：`rm` 在这个目录下是例行」直接打架；
 * 而 D2 的确定性否决按**精确形状键**比对，拦不住「放行过窄操作 → 同目录更大的删除」这条外推。
 * 这类批准仍留在审计里（可观测），只是不作为「例行」证据出境。
 *
 * 入参是**脱敏载荷**（而非审计条目）：fixture 的 `mode: "assert"` 变体声称「生产实际发送」，
 * 必须用同一谓词校验（见 `scripts/replay-endorsement.ts` 与 vitest），否则过滤条件一变，
 * assert 变体就可能描述一条生产永远发不出的历史，replay 的 PASS 随之失去意义。
 */
export function isWorthyPayload(entry: {
	decision: string;
	targets: readonly string[];
	hasVariable: boolean;
	/** 该条历史记录时的会话 cwd（相对父目录据此还原）；缺省则不猜 */
	cwd?: string;
}): boolean {
	const home = homedir();
	return (
		entry.decision === 'approved' &&
		!entry.hasVariable &&
		entry.targets.length > 0 &&
		!entry.targets.every((t) => DEGENERATE_TARGET.test(t)) &&
		!entry.targets.some((t) => isSensitiveParent(t, home, entry.cwd))
	);
}

/** 审计条目 → {@link isWorthyPayload} 的适配（取数层 `filter` 与载荷构造共用同一真相） */
export function isPayloadWorthy(entry: HistoryEntry): boolean {
	return isWorthyPayload({
		decision: entry.decision,
		targets: entry.shape.parents,
		hasVariable: entry.shape.hasVariable,
		cwd: entry.cwd,
	});
}

/**
 * 送模型的形状载荷（不含命令原文）。
 *
 * **只送 approved，不送 declined**（可复核用例：fixture 的 `declined-unsent` 变体）。
 * 同形状的 declined 已在 `decideEndorsement` 里被确定性否决、根本走不到模型，
 * 所以能进到这里的 declined 必然是**别的形状**：对这次判定没有信息量，却能把
 * 概率整体砸穿——拒绝历史只会降分：旧题面实测 0.84→0.13，现题面仍会把缓存清理
 * 从 0.90 压到 0.75（单次读数，见 fixture 的 `declined-unsent` 变体），表现为「模式开了、
 * 倒计时也开了，却再也不背书」。
 *
 * 再剔三类无信息条目（实测 fixture 的 `raw-approved-noise` vs `filtered-approved`：
 * 三条例行清理均 +0.01~0.03；旧题面 A/B 为 0.79→0.82）：
 * - `hasVariable`：目标是变量/替换，模型无法界定，放进历史只会变成噪声；
 * - 目标全是根/上级目录/纯数字的条目，等于没说（`.` 例外：它代表项目根）；
 * - 目标落在重要路径（`~`、其他用户家目录 `~user`、`~/Documents|Downloads|Projects`、家目录点目录如 `~/.ssh`、`.git`）：
 *   题面说该处不安全，不能反过来当「例行」先例（见 {@link isWorthyPayload}）。
 *
 * 过滤谓词是 {@link isWorthyPayload}（由 {@link isPayloadWorthy} 适配审计条目），
 * 与取数层的 `filter` 共用（避免窗口被丢弃条目占满）。
 */
export function buildHistoryPayload(entries: readonly HistoryEntry[]): HistoryPayloadEntry[] {
	return entries.filter(isPayloadWorthy).map((e) => ({
		decision: e.decision,
		verb: e.shape.verb,
		targets: e.shape.parents,
		hasVariable: e.shape.hasVariable,
	}));
}
