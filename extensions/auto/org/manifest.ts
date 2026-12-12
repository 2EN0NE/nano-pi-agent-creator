// org — agent-manifest 解析与校验（ticket 01）
// 约定：agent 目录根放 `pi.agent.json`（轻量元数据入口），身份正文仍用 AGENTS.md。
// 缺失/非法 → 降级：name=目录 basename、role=member（目录仍可加入 org，只是无自述）。
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { createLogger } from '@zenone/pi-logger';
import type { AgentManifest, AgentRole } from './types.js';
import { readJson, writeJsonAtomic } from './util.js';

const log = createLogger('org');

export const MANIFEST_FILE = 'pi.agent.json';

/** 目录 basename 作为默认名；对非法名降级为目录 hash 尾缀 */
function fallbackName(dir: string): string {
	const base = path.basename(dir) || 'agent';
	const safe = base.replace(/[/\\\u0000-\u001f]/g, '_').slice(0, 64);
	return safe || `agent_${Math.abs(hashOf(dir)) % 100000}`;
}

function hashOf(value: string): number {
	let h = 0;
	for (let i = 0; i < value.length; i++) {
		h = (h * 31 + value.charCodeAt(i)) | 0;
	}
	return h;
}

/** 宽松校验单个 manifest（不抛错，非法字段丢弃） */
export function normalizeManifest(raw: unknown, dir: string): AgentManifest {
	const obj =
		raw && typeof raw === 'object' && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const fallback = fallbackName(dir);
	const name =
		typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 64) : fallback;
	const role: AgentRole = obj.role === 'chief' ? 'chief' : 'member';
	const manifest: AgentManifest = {
		name,
		role,
		label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : name,
	};
	if (typeof obj.description === 'string' && obj.description.trim()) {
		manifest.description = obj.description.trim();
	}
	if (Array.isArray(obj.tools) && obj.tools.every((t) => typeof t === 'string')) {
		manifest.tools = (obj.tools as string[]).slice(0, 50);
	}
	// 领地（ADR-0157 D1）：只收绝对路径，其余丢弃（相对路径在判定里必然漏报，留着只会误导）
	if (Array.isArray(obj.territory)) {
		const dirs = obj.territory
			.filter((t): t is string => typeof t === 'string' && t.trim().startsWith('/'))
			.map((t) => t.trim())
			.slice(0, 20);
		if (dirs.length > 0) manifest.territory = dirs;
	}
	if (obj.sandbox && typeof obj.sandbox === 'object') {
		// SAFETY: 仅透传声明性配置，org 不解释其内容
		manifest.sandbox = obj.sandbox as Record<string, unknown>;
	}
	if (typeof obj.memory === 'string') manifest.memory = obj.memory;
	if (typeof obj.chief === 'string' && obj.chief.trim()) manifest.chief = obj.chief.trim();
	// 草稿标记：只认显式 true（缺省 = 已确认）
	if (obj.draft === true) manifest.draft = true;
	return manifest;
}

/** 读目录的 agent manifest（缺失/解析失败返回 null） */
export async function loadManifest(dir: string): Promise<AgentManifest | null> {
	const file = path.join(dir, MANIFEST_FILE);
	const raw = await readJson<unknown>(file);
	if (raw === null) return null;
	try {
		return normalizeManifest(raw, dir);
	} catch {
		return null;
	}
}

/** 目录是否具备 manifest 文件（文件系统级判断，不含降级） */
export async function hasManifestFile(dir: string): Promise<boolean> {
	try {
		await fs.access(path.join(dir, MANIFEST_FILE));
		return true;
	} catch {
		return false;
	}
}

// ── 简介草稿（ticket 01）─────────────────────────────────────────────────────
//
// 为什么要起草：`pi.agent.json` 是**设计上的入口**，但它不是必需品——三个真实成员目录
// 全都没有，于是简报长期显示「职责：（未填写）」，而 `AGENTS.md` 里其实写着"这是什么"。
// 人要的是"谁管什么"这件事可见，不是让人先去学一个 manifest 格式。
//
// 为什么**不用模型总结**：join/上岗是高频路径，一次模型调用就要选 provider、要超时、
// 要 fail-open —— 与派活顾问 `no-classifier` 是同一类失败模式。而 `AGENTS.md` 的
// 首段/`## 这是什么` 节通常本来就是一句定位语，规则化提取就够。

/** 简介草稿长度上限（简报与名册都要截断展示；这里先在上游收口） */
const DRAFT_MAX = 160;

/**
 * 章节标题里表示"这是什么"的常见写法（中英各一）。
 *
 * 不能用 `\b` 收尾：中文不是 `\w`，「这是什么」后面紧跟行尾时 `\b` 永不成立（实测踩过）。
 * 用「到行尾或到括号」收口，允许 `## 这是什么（一句话）` 这类写法。
 */
const SUMMARY_HEADING = /^#{2,3}\s*(这是什么|这份仓库是什么|what is this)(?=\s|$|[（(])/i;

/**
 * 从 `AGENTS.md` 规则化提取一句简介（不做模型总结）。
 *
 * 提取顺序：① 存在 `## 这是什么`（或英文同义标题）则取其下第一段；② 否则取标题行之后的第一段。
 * 返回 null = 没有可提取的内容（调用方据此保留「（未填写）」）。
 */
export async function extractSummaryFromAgentsMd(dir: string): Promise<string | null> {
	let text: string;
	try {
		text = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8');
	} catch {
		return null;
	}
	const lines = text.split(/\r?\n/);
	const isProse = (l: string): boolean => {
		const t = l.trim();
		return t.length > 0 && !t.startsWith('#') && !t.startsWith('|') && !t.startsWith('```');
	};

	/** 从 start 行往下取第一个"段落"（连续非空非标题行，遇到空行或标题即止） */
	const firstParagraphAfter = (start: number): string | null => {
		let i = start;
		while (i < lines.length && !isProse(lines[i] ?? '')) i++;
		const buf: string[] = [];
		while (i < lines.length && isProse(lines[i] ?? '')) {
			buf.push((lines[i] as string).trim());
			i++;
		}
		return buf.length > 0 ? buf.join(' ') : null;
	};

	let headingAt = -1;
	for (let i = 0; i < lines.length; i++) {
		if (SUMMARY_HEADING.test((lines[i] ?? '').trim())) {
			headingAt = i;
			break;
		}
	}
	const raw = headingAt >= 0 ? firstParagraphAfter(headingAt + 1) : firstParagraphAfter(0);
	if (!raw) return null;
	const collapsed = raw.replace(/\s+/g, ' ').trim();
	if (!collapsed) return null;
	return collapsed.length > DRAFT_MAX ? `${collapsed.slice(0, DRAFT_MAX - 1)}…` : collapsed;
}

/**
 * 读 `pi.agent.json` 的**原始对象**（要保真其它字段，故不经 `normalizeManifest`）。
 *
 * 返回 `null` 仅表示**文件不存在**（首次起草）。文件存在却读不出/解析不了时**抛**：
 * 把这种情况当空对象重建，会一次抹掉 `name`/`role`/`tools`/`territory`——
 * `util.readJson` 的注释说的就是这条（「避免损坏数据被下一次写入静默覆盖」）。
 */
async function readRawManifest(file: string): Promise<Record<string, unknown> | null> {
	let text: string;
	try {
		text = await fs.readFile(file, 'utf8');
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw e;
	}
	const parsed = JSON.parse(text) as unknown; // 解析失败大声抛，不静默重建
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`${file} 不是 JSON 对象`);
	}
	return parsed as Record<string, unknown>;
}

/**
 * 保证目录有可用的成员简介：缺 `pi.agent.json` 或其中无 description 时，从 `AGENTS.md`
 * 起草一句并**写回**该目录（标 `draft: true`）。
 *
 * 只在两个**成员自己的动作**里调用（`/org join`、在岗注册），不做感知循环的一部分
 * （ADR-0040 D4）。已有 description（无论是否 draft）一律不覆盖——人的/agent 的
 * 明确写法优先于机器起草。
 */
export async function ensureManifestDraft(
	dir: string,
	current: AgentManifest | null,
): Promise<{ manifest: AgentManifest | null; drafted: boolean }> {
	if (current?.description && current.description.trim())
		return { manifest: current, drafted: false };
	const summary = await extractSummaryFromAgentsMd(dir);
	if (!summary) return { manifest: current, drafted: false };
	const next: AgentManifest = {
		...normalizeManifest(current ?? {}, dir),
		description: summary,
		draft: true,
	};
	try {
		const file = path.join(dir, MANIFEST_FILE);
		// 保留文件里其它字段（tools/sandbox/territory…），只补 description 与 draft。
		// 原子写：并发读者（loadManifest / 看板）不得看到截断内容。
		const raw = (await readRawManifest(file)) ?? {};
		await writeJsonAtomic(file, { ...raw, description: summary, draft: true });
	} catch (e) {
		// 边界：目录只读 / 文件损坏。**不静默**——本次会话仍用内存版草稿（简报可见），
		// 但不落盘这件事必须留痕，否则人以为已经存下了。
		log.warn('简介草稿落盘失败（仅本会话可见，未持久化）', {
			dir,
			err: e instanceof Error ? e.message : String(e),
		});
		return { manifest: next, drafted: true };
	}
	return { manifest: next, drafted: true };
}

/**
 * 人类在 TUI 里**确认/改写**某成员的简介与领地（ADR-0157 D1；ticket 07）。
 *
 * 三条口径：
 *  ① 人写的东西**清掉 `draft`**——否则草稿标记永存，`/org health` 的「缺简介」永远修不完；
 *  ② 领地只收绝对路径（相对路径在判定里必然漏报，留着只会误导）；
 *  ③ 保留 manifest 里其它字段（tools/sandbox/name/role…），只动这两个。
 *
 * 返回是否真的写了盘。
 */
export async function writeMemberProfile(
	dir: string,
	patch: { description?: string; territory?: string[] },
): Promise<boolean> {
	const file = path.join(dir, MANIFEST_FILE);
	// 损坏/读不出 → 抛（抛给看板显示，不拿空对象重建）；只接受"文件不存在"
	const raw = (await readRawManifest(file)) ?? {};
	const next: Record<string, unknown> = { ...raw };
	if (patch.description !== undefined) {
		const d = patch.description.trim();
		if (d) next.description = d;
		else delete next.description;
		delete next.draft;
	}
	if (patch.territory !== undefined) {
		const dirs = patch.territory.map((t) => t.trim()).filter((t) => t.startsWith('/'));
		if (dirs.length > 0) next.territory = dirs;
		else delete next.territory;
	}
	await writeJsonAtomic(file, next);
	return true;
}
