// org — 领地（territory）与越界判定（ADR-0157 D1/D2）
//
// 领地 = 某成员的**事实边界**：其注册目录 + 其 `pi.agent.json` 可选的 `territory`（外部仓储）。
// 它是**事实**不是策略：org 只负责说「你进了 X 的领地」，派不派仍由 `chiefPolicy` 决定。
//
// 判定原则：**宁可漏报，绝不误报**——因为命中后要 block 一次工具调用，误报会直接把负责人卡死。
// 因此只认**字面绝对路径**：不展开变量、不追相对路径、不追子 shell、不解析 `&&` 之后的继承。
// 已知盲区（写进 ADR-0157「权衡·前提失效条件」）：相对路径、变量、管道、子 shell 一律漏报。

import * as path from 'node:path';
import type { OrgFile } from './types.js';
import { loadManifest } from './manifest.js';

/** 一个成员的领地集合 */
export interface Territory {
	member: string;
	/** 已 `path.resolve` 归一、已去重、已排除自身目录的绝对路径 */
	dirs: string[];
}

/** 一次越界命中 */
export interface TerritoryHit {
	/** 领地主人 */
	member: string;
	/** 命中的领地根 */
	dir: string;
	/** 触发命中的具体路径 */
	path: string;
}

/**
 * 读出某成员目录声明的 external territory（`pi.agent.json.territory`）。
 *
 * 走 `loadManifest`（而不是自己 `readJson` + 自己过滤）：同一份声明在「守卫判定」与
 * 「看板编辑屏」两处必须得出**同一个**领地集合，否则 `" /path"`（前导空格）这类写法会在
 * 一处生效、另一处被当无效值重新展示。归一规则（trim / 只要绝对路径 / 至多 20 条）
 * 只留在 `normalizeManifest` 一处。
 */
export async function readDeclaredTerritory(dir: string): Promise<string[]> {
	const manifest = await loadManifest(dir);
	return manifest?.territory ?? [];
}

/**
 * 构造「**别人的**领地」集合（自己排除）。
 *
 * 为什么要排除自己：负责人在自己目录里干活不是越界；否则每条命令都要表态。
 *
 * 为何**不**在这里看在岗（ADR-0157 `D1` 末条：「只在双方都**在岗**时生效」）：在岗是
 * **时刻事实**，而这个集合要缓存在会话里。若在采集时就把不在岗的主人滤掉，集合就被
 * 钉在采集那一刻——主人随后休眠仍会被拦（违背「宁可漏报，绝不误报」），采集后才上岗的
 * 成员则永不入账。所以在岗判定放在**命中那一刻**（消费方 = `index.ts` 的 `tool_call`）。
 */
export async function otherTerritories(org: OrgFile, selfName: string): Promise<Territory[]> {
	const out: Territory[] = [];
	for (const m of org.members) {
		if (m.name === selfName) continue;
		const dirs = new Set<string>();
		if (m.dir) dirs.add(path.resolve(m.dir));
		for (const p of await readDeclaredTerritory(m.dir)) {
			dirs.add(path.resolve(p));
		}
		if (dirs.size > 0) out.push({ member: m.name, dirs: [...dirs] });
	}
	return out;
}

/** 绝对路径 token 的最小识别：以 `/` 开头，且不含变量/通配/子 shell 语法 */
function isLiteralAbsPath(token: string): boolean {
	if (!token.startsWith('/')) return false;
	return !/[$`*?{}()[\]<>|;&\\]/.test(token);
}

/** 去掉包裹的引号 */
function stripQuotes(s: string): string {
	return s.replace(/^["']|["']$/g, '');
}

/**
 * 从一个工具调用里抽出**字面绝对路径**。
 *
 * 只认两种形态：
 *  ① 常见路径参数（`path` / `file_path` / `cwd`）且是字面绝对路径；
 *  ② bash 命令里 `cd <字面绝对路径>`（含 `cd "..."`）。
 *
 * 不解析其它命令的参数——见文件头的盲区说明。
 */
export function literalPathsFromToolCall(toolName: string, input: unknown): string[] {
	if (!input || typeof input !== 'object') return [];
	const obj = input as Record<string, unknown>;
	const out: string[] = [];
	for (const key of ['path', 'file_path', 'filePath', 'cwd', 'directory']) {
		const v = obj[key];
		if (typeof v === 'string') {
			const t = stripQuotes(v);
			if (isLiteralAbsPath(t)) out.push(t);
		}
	}
	if (toolName === 'bash' && typeof obj.command === 'string') {
		const re = /(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(obj.command)) !== null) {
			const raw = stripQuotes(m[1] ?? '');
			if (isLiteralAbsPath(raw)) out.push(raw);
		}
	}
	return out;
}

/** 路径是否落在某领地内（前缀匹配，边界对齐到目录分隔符） */
export function isInside(target: string, root: string): boolean {
	const t = path.resolve(target);
	const r = path.resolve(root);
	return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
}

/** 第一个命中（多条命中只报一条：制造噪音没有额外价值） */
export function matchTerritory(
	paths: readonly string[],
	territories: readonly Territory[],
): TerritoryHit | null {
	for (const p of paths) {
		for (const t of territories) {
			for (const dir of t.dirs) {
				if (isInside(p, dir)) return { member: t.member, dir, path: p };
			}
		}
	}
	return null;
}

/**
 * 越界出口：`echo territory_override: <理由>`（沿用 go-to-bed 的"唯一口令"形状）。
 *
 * 为什么用一条 bash 而不是新工具：① 不扩工具面（`ORG_TOOL_NAMES` 会牵动 preset 封闭集与契约测试）；
 * ② 它必须能被**同一条拦截规则**识别并放行，否则出口自己被拦——口令正则是最小的放行口。
 * 理由**必填**：`echo territory_override:` 后无内容不算表态。
 */
export const TERRITORY_OVERRIDE_PREFIX = 'territory_override:';

export const TERRITORY_OVERRIDE_COMMAND = `echo ${TERRITORY_OVERRIDE_PREFIX} <一句话理由>`;

/**
 * 理由里出现这些字符 → 这条 bash 不是「只说一句话」，而是夹带了别的命令（管道 / 串行 /
 * 重定向 / 命令替换）。
 *
 * 为何必须拒：ADR-0157 `D2` 把出口定为**唯一形态**（一条 `echo territory_override: <理由>`），
 * 并明写「写在……其它命令里的同名文本不解除拦截」。不加这道门时
 * `echo territory_override: x && rm -rf …` 会被当成合法表态：整条请求被放行，而且
 * 写进 org 日志的「理由」是一段 shell 片断，审计价值也一起没了。
 */
const OVERRIDE_REASON_FORBIDDEN = /[;&|`$<>]/;

/** 这条 bash 命令是不是一次合法的越界表态？返回理由（null = 不是） */
export function parseTerritoryOverride(command: string): string | null {
	const m = /^\s*echo\s+["']?territory_override:\s*(.+?)["']?\s*$/i.exec(command);
	if (!m) return null;
	const reason = (m[1] ?? '').trim();
	if (reason.length === 0) return null;
	if (OVERRIDE_REASON_FORBIDDEN.test(reason)) return null;
	return reason;
}

/** 简报里那一行（每轮现算；无越界则 null） */
export function renderTerritoryLine(hit: TerritoryHit | null): string | null {
	if (!hit) return null;
	return `越界：你正在 ${hit.member} 的领地（${hit.dir}）里操作`;
}

/** 拦截理由（`block.reason`）：**必须**同时给出两条出路，否则模型只能绕过 */
export function blockReason(hit: TerritoryHit): string {
	const head = `领地越界：${hit.path} 属于 ${hit.member} 的领地（${hit.dir}）。`;
	return `${head}要派活就用 dispatch_task；要自己干就先单独执行一条 bash: ${TERRITORY_OVERRIDE_COMMAND}（理由会写进 org 日志；不得与其它命令串在一起）。`;
}
