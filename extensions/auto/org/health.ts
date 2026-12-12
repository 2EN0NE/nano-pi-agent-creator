// org — 配置自愈：把"配置缺失"变成一条**看得见的、可执行补全**的告知（ADR-0158 D2）
//
// 为什么要有它：这套配置的病全是**静默**的。2026-12-12 的实测里，派活顾问其实跑过——
// 审计里躺着 `fail-open: no-classifier: 未选择判定模型`，但负责人的对话里一个字都没有，
// 于是它照旧自己闷头干。判据来自「能力受限」行（`briefing.capabilityLine`）：缺失必须在
// **唯一无条件送达的通道**（每轮尾部块）里报，内容是**可执行的补全动作**，且补全后
// **同一行必须消失**——否则人很快就学会无视它，机制退化成噪音。
//
// 本模块只做**判定与文案**（纯函数），不读磁盘、不写状态：数据由调用方装配，
// 这样七条判据可以被单测逐条钉死，不必起真 org。

import type { DutyIntent, OrgFile, ReminderMode } from './types.js';
import type { MemberPresence } from './presence.js';

/** 一条配置问题（`fix` 必须是**可执行动作**，不是错误码） */
export interface HealthFinding {
	/** 稳定 id（测试与 UI 用；不要拿文案当 id） */
	id: string;
	/** 一句话问题（进简报那一行） */
	text: string;
	/** 怎么补（进 `/org health` 报告） */
	fix: string;
	/**
	 * 只进 `/org health` 列表，不进每轮「配置不足」行（ADR-0158 D2 的例外）。
	 *
	 * 用于「没有补全动作」的项：持久离岗是人的选择而非缺失，把它写进每天那一行会在
	 * 几轮之后教会人无视整行（机制的验收判据是「补全后同一行必须消失」）。
	 */
	listOnly?: boolean;
}

/** 判定所需的最小输入（全部由调用方装配，便于单测） */
export interface HealthInput {
	org: OrgFile;
	/** 派活顾问的本机设置（档位 + 判定模型） */
	advisor: {
		tagClassify: ReminderMode;
		memberRoute: ReminderMode;
		provider?: string;
		id?: string;
	};
	/** 成员目录是否仍存在（注入，避免本模块碰文件系统） */
	dirExists: (dir: string) => boolean;
	/** 在岗探测结果（用于「进程在但不可投递」这条） */
	presences?: Map<string, MemberPresence>;
	/** 我在该 org 的持久在岗意愿（由调用方按成员名解出；本模块不需要知道我是谁） */
	dutyIntent?: DutyIntent;
}

/** 判定模型是否真的会被调用（provider 与 id 必须**同时**显式给出） */
export function advisorModelConfigured(input: { provider?: string; id?: string }): boolean {
	return Boolean(input.provider?.trim()) && Boolean(input.id?.trim());
}

/**
 * 七条判据（ADR-0158 D2）。
 *
 * 顺序 = 呈现顺序：先「顾问根本不工作」这类**让整套机制空转**的，再成员级数据缺失。
 */
export function collectHealth(input: HealthInput): HealthFinding[] {
	const { org, advisor } = input;
	const out: HealthFinding[] = [];
	const tags = org.settings?.dispatchAdvisor?.tags ?? [];
	const advisorOn = advisor.tagClassify !== 'off' || advisor.memberRoute !== 'off';

	if (advisorOn && !advisorModelConfigured(advisor)) {
		out.push({
			id: 'advisor-no-model',
			text: '派活顾问未启用（未选择判定模型）',
			fix: '在 `/org` 设置页「派活顾问 → 判定模型」选一个可用且有凭证的判定模型',
		});
	}
	if (tags.length === 0) {
		out.push({
			id: 'advisor-no-vocab',
			text: '派活顾问没有词表（无法按领域路由）',
			fix: '在 `/org` 设置页「派活顾问 → 标签词表」加几条（如 decision-record / ipo-research）',
		});
	}
	// 派活策略空值：ADR-0158 `D1` 明写「空值不渲染（由 `D2` 报缺）」——简报里没有那一行时，
	// 这里必须报，否则负责人拿到的是「策略不存在」而没有任何信号（`org-chief` 技能也让人来这里找）。
	// 只判 `trim()` 非空：策略是人类的自由文本，org 永不解析语义（D1）。
	if (!(org.settings?.chiefPolicy ?? '').trim()) {
		out.push({
			id: 'policy-missing',
			text: '本组织还没写派活策略（负责人无策略可依）',
			fix: '在 `/org` 设置页「派活策略（本组织）」写一段可判定的句子，例如「需要别人地盘的凭据才能做的事，一律派」',
		});
	}
	if (tags.length > 0) {
		const untagged = org.members.filter((m) => (m.tags ?? []).length === 0);
		if (untagged.length > 0) {
			out.push({
				id: 'members-untagged',
				text: `${untagged.length} 名成员未打擅长标签（${untagged.map((m) => m.name).join('、')}）`,
				fix: '在 `/org` 成员视角按 `t` 勾选词表里的标签',
			});
		}
	}
	const noProfile = org.members.filter((m) => !(m.manifest?.description ?? '').trim());
	if (noProfile.length > 0) {
		out.push({
			id: 'members-no-profile',
			text: `${noProfile.length} 名成员缺简介（${noProfile.map((m) => m.name).join('、')}）`,
			fix: '在 `/org` 成员视角按 `e` 确认/编辑简介（成员下次上岗会自动从 AGENTS.md 起草一份）',
		});
	}
	const gone = org.members.filter((m) => !input.dirExists(m.dir));
	if (gone.length > 0) {
		out.push({
			id: 'members-dir-missing',
			text: `${gone.length} 名成员的注册目录已不存在（${gone.map((m) => m.name).join('、')}）`,
			fix: '让该成员在其现有目录重新 `/org join`，或由人类在看板移除',
		});
	}
	// 「进程在但不可投递」＝ 未开 `--session-control` 或 socket 已断——这是"看着在岗、其实派不进去"的典型
	const unreachable = org.members.filter((m) => {
		const p = input.presences?.get(m.name);
		return Boolean(p?.runtime) && p?.pidAlive === true && p?.socketAlive === false;
	});
	if (unreachable.length > 0) {
		out.push({
			id: 'members-unreachable',
			text: `${unreachable.length} 名成员进程在但不可投递（${unreachable.map((m) => m.name).join('、')}）`,
			fix: '让它以 `pi -a --session-control --no-permission-gate` 重启（或看板 `w` 重新唤醒）',
		});
	}
	if (input.dutyIntent === 'off') {
		out.push({
			id: 'duty-off-persisted',
			text: '本目录记着**持久离岗**意愿',
			fix: '要上岗就执行 `/org on`（会改写持久意愿）；当前版本没有"一次性上岗"档',
			// ADR-0158 D2：持久离岗是**正当状态**（ADR-0156 D3），不是"缺失"——
			// 它没有补全动作，进每轮那行只会让人学会无视整行。可见性由 /org health 与来源标注承担。
			listOnly: true,
		});
	}
	return out;
}

/**
 * 简报尾部块那一行（健康时返回 null：**补全后整行必须消失**）。
 *
 * `extraTexts` = 不属于"配置缺失"但同样要进这一行的事实（如派活顾问本轮的 `fail-open`
 * 原因）。**通道规则在这里收口**：`listOnly` 的项（持久离岗）永远不会进这一行——ADR-0158
 * `D2` ⑦。调用方不得自己拼这一行，否则这条规则会被绕过（历史实现就是这样漏的）。
 */
export function renderHealthLine(
	findings: readonly HealthFinding[],
	extraTexts: readonly string[] = [],
): string | null {
	const inline = [...findings.filter((f) => !f.listOnly).map((f) => f.text), ...extraTexts];
	if (inline.length === 0) return null;
	return `配置不足：${inline.join('；')}（/org health 看怎么补）`;
}

/** `/org health` 的正文（有问题才逐条给补全动作；没问题明说健康） */
export function renderHealthReport(orgName: string, findings: readonly HealthFinding[]): string {
	// 不写「七项」这类计数：判据条数会随 ADR 追加而变，写死会让报告与实现对不上
	if (findings.length === 0) return `[org] ${orgName} 配置健康：全部判据通过。`;
	const lines = [`## org「${orgName}」配置检查（${findings.length} 项）`, ''];
	for (const f of findings) lines.push(`- ${f.text}`, `  → ${f.fix}`);
	return lines.join('\n');
}
