// org — 目录绑定 agent 框架扩展（装配入口）
// 职责：org 实体（create/join/leave/删除）、多 org 在岗注册、派发（chief 单方 / 非 chief 握手）、
//       任务/子任务/参与者状态机、交付回传与验收（approve/return）、待办投影（07 基础）、inbox 兜底。
// 依赖 control（成员侧需 --session-control 收消息）；org 数据全局 ~/.pi/org/<org名>/。
import { Type } from 'typebox';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClassifierApi, ClassifierModel } from '@earendil-works/pi-ai';
import { factDetails, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import type { ModelTakeover } from '@zenone/pi-tui-helpers';
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ModelRegistry,
} from '@earendil-works/pi-coding-agent';
import {
	decideAdvice,
	gateSkipReason,
	finalizeAdvice,
	resolveAdvisorSettings,
	takeoverCause,
	takeoverStatus,
	type AdvisorOutcome,
	smokeAdvisor,
	type AdvisorMemberView,
	type AdvisorOrgView,
	type ClassifierPort,
	type ClassifierResponse,
	type ResolvedAdvisorSettings,
} from './advisor.js';
import { appendAuditEntry } from './advisor-audit.js';
import { orgCommands, renderOrgHelpText } from './commands.js';
import type { AgentManifest, AgentRole, OrgFile, OrgMember, Task } from './types.js';
import { dirExists, ensureDir, nowIso, readJson, writeJsonAtomic } from './util.js';
import { ensureManifestDraft, loadManifest, writeMemberProfile } from './manifest.js';
import { collectHealth, renderHealthReport, type HealthFinding } from './health.js';
import {
	blockReason,
	literalPathsFromToolCall,
	matchTerritory,
	otherTerritories,
	parseTerritoryOverride,
	renderTerritoryLine,
	type Territory,
	type TerritoryHit,
} from './territory.js';
import {
	buildDynamicBriefing,
	DRAFT_MARK,
	readPresenceCached,
	SKILL_HINT,
	type SkillPointer,
} from './briefing.js';
import { wakeMember } from './lifecycle.js';
import {
	createOrg,
	findMemberByDir,
	findOrgsForDir,
	joinOrg,
	leaveOrg,
	renameOrg,
	autoWakeEnabled,
	listOrgNames,
	orgExists,
	readDutyIntent,
	readOrg,
	refreshMemberManifest,
	setAdvisorTags,
	setAutoWake,
	setBackground,
	setChiefPolicy,
	setDutyIntent,
	setMemberLaunchArgs,
	setMemberTags,
	transferChief,
	removeOrg,
	runtimeDir,
	runtimeFile,
	withOrgLock,
} from './orgstore.js';
import {
	defaultMemberLaunchArgs,
	manualStartHint,
	orgConfigStore,
	resolveMemberQueueCap,
	saveDispatchAdvisorConfig,
} from './config.js';
import {
	approveWithAdoption,
	attestTask,
	findMemberOpenWork,
	findOverdue,
	hasOpenAssignment,
	listTasks,
	markOverdue,
	queueLengthFor,
	readTask,
	// 聚合状态刷新（`task.status`）与本地状态栏函数同名 → 别名区分：前者改账本，后者改终端状态栏
	refreshStatus as refreshTaskStatus,
	saveTask,
	transitionAssignee,
} from './task.js';
import {
	cancelTaskByDispatcher,
	consentCancel,
	deliverMessage,
	dispatchTask,
	reassignSubTask,
	retrySubTask,
} from './dispatch.js';
import { isSocketAlive, realDir } from './util.js';
import { projectTask, reconcileOrg } from './todoproj.js';
import { collectStartupNotes, pendingHandshakeNote } from './startup.js';
import {
	CONTROL_ENABLE_REQUEST_EVENT,
	CONTROL_SOCKET_EVENT,
	type ControlSocketPayload,
	decideDutyAction,
	dutyOriginWord,
	dutyState,
	isSelfOnDuty,
	offDutyReason,
	offDutyStatusText,
	onDutyRefusal,
	sessionSocketDir,
} from './onduty.js';
import { applyOrgCapability, missingOrgTools, ORG_TOOL_NAMES } from './capability.js';
import {
	DISPATCH_TASK_DESC,
	ORG_FLEET_DESC,
	ORG_REPORT_DESC,
	ORG_REVIEW_DESC,
} from './contracts.js';
import { countOrgStatus, formatOrgStatus } from './statusbar.js';
import {
	DIR_MISSING_WORD,
	inspectMember,
	inspectMembers,
	PRESENCE_POLL_MS,
	PRESENCE_WORDS,
	isPidAlive,
	mergePresenceStates,
	readRuntime,
	type PresenceState,
} from './presence.js';
import { ACTIVITY_FAIL_TEXT, interruptMember } from './activity.js';
import { commitInboxFlush, peekInbox, planContent, planInboxFlush } from './inbox.js';
import {
	claimSlot,
	readSlot,
	reconcileSlot,
	releaseSlot,
	releaseSlotIfStale,
	resolveAbandonedReleaseAfterMs,
} from './slot.js';
import { preemptMember } from './preempt.js';

const log = createLogger('org');

/**
 * 本扩展自带的技能目录（随扩展目录整体同步；不再声明 `pi.skills` 装进全局 `skills/`）。
 * 运行时按 `import.meta.url` 定位自身所在目录——`/reload` 后仍指向当前加载的文件。
 */
function ownSkillsDir(): string {
	try {
		return path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills');
	} catch {
		return '';
	}
}

interface MeState {
	dir: string;
	manifest: AgentManifest | null;
	/** 我加入的全部 org 及其成员身份 */
	orgs: { org: OrgFile; member: OrgMember }[];
}

export default function (pi: ExtensionAPI) {
	const routeCapability = 'org:member-route';
	pi.events?.on('ui-decision:discover', (reply) => {
		(
			reply as (item: {
				plugin: string;
				id: string;
				label: string;
				description: string;
				takeover: (ctx: ExtensionContext) => Promise<ModelTakeover>;
			}) => void
		)({
			plugin: 'org',
			id: routeCapability,
			label: '成员路由建议',
			description: '禁用后仍可手动派活',
			takeover: routeTakeover,
		});
	});
	const routeToken = () => {
		let token: string | null = 'no-controller';
		pi.events?.emit('ui-decision:query', {
			id: routeCapability,
			begin: () => {
				token = null;
			},
			reply: (value: string | null) => {
				token = value;
			},
		});
		return token as string | null;
	};
	const routeAllowed = () => routeToken() !== null;
	/**
	 * 采**本机/本会话**的派活顾问事实（纯读，不调用模型）。
	 *
	 * 两个消费方共用这一份事实与判序：`/ui-decision` 要共享联合类型的 `ModelTakeover`，
	 * 看板运行态要能区分「未上岗/档位关/仅记录/非负责人/缺工具/未选模型/模型不可用」。
	 */
	async function advisorFacts(ctx: ExtensionContext) {
		const settings = resolveAdvisorSettings(orgConfigStore.get());
		const base = {
			onDuty: onDutyActive,
			memberRoute: settings.memberRoute,
			missingTools: checkOrgToolAvailability('ui-decision'),
			isChief: false,
			modelConfigured: false,
			modelAvailable: false,
		};
		// 与 `takeoverCause` 的判序一致：未上岗 / 档位关时不必读 org 文件、更不必碰判定模型
		if (!onDutyActive || settings.memberRoute === 'off') return base;
		const me = await resolveSelf();
		const isChief = me.orgs.some(({ member }) => member.role === 'chief');
		// 非负责人：顾问不在本机跑。必须在碰 registry 之前返回——本方法每秒级轮询，
		// 非负责人白读 classifier 目录/凭证没有意义。**也必须在 observe 没算清之前**算出来：
		// 否则非负责人 + 默认档位 observe 会被报成「仅记录」（真实原因是「非负责人」）。
		if (!isChief) return { ...base, isChief };
		if (settings.memberRoute !== 'remind') return { ...base, isChief };
		const modelConfigured = Boolean(settings.provider && settings.id);
		// 只查可用性，不调用模型（`pick()` 不产生分类请求）
		const picked = modelConfigured
			? await advisorPort(ctx.modelRegistry, settings).pick()
			: undefined;
		return {
			...base,
			isChief,
			modelConfigured,
			modelAvailable: picked !== undefined && !('error' in picked),
		};
	}

	/**
	 * 能力位上报的「是否真的接管」：ADR-0140 D4 要求按**生效档位**判定，不能只看配置档位。
	 * 派活链路（`DISPATCH_CHAIN_TOOLS`，见 `advisor.ts`）被工具白名单/预设遮掉时，顾问按 ADR-0132 D7
	 * 整体降级为只记录，此时配置写着 `remind` 也**不算接管**，标签必须显示降级原因。
	 */
	async function routeTakeover(ctx: ExtensionContext): Promise<ModelTakeover> {
		return takeoverStatus(await advisorFacts(ctx));
	}
	const respond = async (text: string): Promise<void> => {
		// 入口可能是别的 agent 的消息、也可能是人敲命令的回执——源头不可判定，
		// 因此 channel 记 injected（派生为 unknown），不猜。
		pi.sendMessage(
			{
				customType: 'org',
				content: text,
				display: true,
				details: factDetails(
					makeFact({
						kind: 'inject',
						writer: 'org',
						channel: 'injected',
						detail: { route: 'org-card' },
					}),
				),
			},
			{ triggerTurn: false },
		);
	};

	/**
	 * 面向人的提示（ADR-0047 D2）：**不进 LLM 上下文**。
	 * 有 UI → `ui.notify`（TUI toast）；无 UI（print / 脚本 / CI）→ 回落 `respond`，信息不丢。
	 */
	const notifyHuman = async (ctx: ExtensionCommandContext, text: string): Promise<void> => {
		if (ctx.hasUI) {
			ctx.ui.notify(text, 'info');
			return;
		}
		await respond(text);
	};

	/**
	 * 显式唤醒的**唯一实现**（ADR-0048 `D3`–`D6`）：agent 工具与 `/org wake` 命令共用同一实现与文案。
	 *
	 * 门禁：该组织「自动唤醒」关闭 ⇒ **拒绝**（并给出两条出路）——开关是自主/命令唤醒的总门；
	 * 权限：限该 org 负责人（ADR-0040 `D2`）；拒绝时**据实说明**，不静默隐藏（静默会让 agent
	 * 无从知晓、转而自行发明路径——正是那次 UAT 的失败模式）。
	 */
	async function wakeForCaller(orgName: string, member: string): Promise<string> {
		const file = await readOrg(orgName).catch(() => null);
		if (!file) return `[org] 组织「${orgName}」不存在或读取失败。`;
		const me = await resolveSelf();
		const mine = me.orgs.find((o) => o.org.name === orgName);
		if (!mine) {
			log.info('显式唤醒被拒：调用者不在该组织', { org: orgName, member, caller: me.dir });
			return `[org] 你不在组织「${orgName}」中，无法唤醒其成员。`;
		}
		if (file.chiefName !== mine.member.name) {
			log.info('显式唤醒被拒：非负责人', { org: orgName, member, caller: mine.member.name });
			return `[org] 未唤醒 ${member}：唤醒权限限本 org 负责人（本组织负责人是 ${file.chiefName}）。`;
		}
		if (!autoWakeEnabled(file)) {
			log.info('显式唤醒被拒：门禁关闭（autoWake 关）', { org: orgName, member });
			return (
				`[org] 未唤醒 ${member}：本组织「自动唤醒」已关（该开关是自主/命令唤醒的总门）。` +
				`可请人类在 /org 看板 → 设置页开启「自动唤醒」，或在成员视角对 ${member} 按 w 当面唤醒。`
			);
		}
		const res = await wakeMember(orgName, member, { selfDir: process.cwd() });
		log.info('显式唤醒结果', {
			org: orgName,
			member,
			started: res.started,
			skipped: res.skipped ?? null,
			error: res.error ?? null,
		});
		// 06：唤醒返回前已校验「起来没有」——成功要区分在岗/尚在启动，失败带原因
		if (res.started) {
			// 07：降级过一次也要说清楚（只影响本次拉起，成员记录未被改写）
			const degraded = res.degradedFrom?.length
				? `注意：${res.degradedFrom.join(' ')} 未被该成员环境识别，本次已忽略后启动（成员记录未改）。`
				: '';
			return (
				(res.online
					? `[org] 已唤醒 ${member}（已在岗）。`
					: `[org] 已唤醒 ${member}（进程已拉起，尚在启动；可 tmux attach -t ${res.sessionName} 观察）。`) +
				degraded
			);
		}
		if (res.skipped === 'online') return `[org] ${member} 已在岗，无需唤醒。`;
		if (res.skipped === 'session-exists')
			return `[org] ${member} 正在拉起中（终端会话已存在），已跳过。`;
		if (res.skipped === 'self')
			return '[org] 不能唤醒自己所在的目录（一目录 = 一名成员的在岗进程）。';
		return `[org] 未唤醒 ${member}：${res.error ?? '未知原因'}`;
	}

	/**
	 * 中断成员的**当前轮次**（ADR-0053）——工具面与命令面共用的**唯一实现**。
	 *
	 * - 权限：`caller === 'agent'`（`org_abort` 工具）时**仅该 org 负责人**（与唤醒同口径，
	 *   ADR-0048 `D5`）；`caller === 'human'`（`/org abort` 命令）时**不校验负责人**——命令面
	 *   属人类操作台（ADR-0041 `D3`「人类操作台永远可用」、ADR-0053 `D2`、CONTEXT「中断」词条）；
	 * - 门禁：**不受**「自动唤醒」约束——中断是"停"不是"起"（ADR-0053 `D6`）；
	 * - 语义：只停当前轮，进程 / 会话 / 记忆都保留，随后可继续派活或重试；
	 * - 据实回报：不在岗、成员不存在、进程版本旧、超时，都说明原因，**绝不假装成功**（`D7`）。
	 */
	async function interruptForCaller(
		orgName: string,
		member: string,
		caller: 'agent' | 'human',
	): Promise<string> {
		const file = await readOrg(orgName).catch(() => null);
		if (!file) return `[org] 组织「${orgName}」不存在或读取失败。`;
		const me = await resolveSelf();
		const mine = me.orgs.find((o) => o.org.name === orgName);
		if (!mine) return `[org] 你不在组织「${orgName}」中，无法中断其成员。`;
		if (caller === 'agent' && file.chiefName !== mine.member.name) {
			return `[org] 未中断 ${member}：中断权限限本 org 负责人（本组织负责人是 ${file.chiefName}）。`;
		}
		if (!file.members.some((m) => m.name === member)) {
			return `[org] 成员 ${member} 不在组织「${orgName}」中。`;
		}
		const socketPath = (await readRuntime(orgName, member))?.socketPath;
		if (!socketPath) {
			log.info('中断跳过：成员不在岗', { org: orgName, member });
			return `[org] ${member} 不在岗（无需中断）。`;
		}
		const res = await interruptMember(socketPath);
		if (res.ok) {
			// ADR-0053 `D4`：留痕"谁（人类 / 哪个 agent）对谁做了什么"——命令面 = human，工具面 = agent
			log.info('中断成员当前轮', { org: orgName, member, by: caller });
			return `[org] 已中断 ${member} 的当前轮（进程与会话保留，可继续派活或重试）。`;
		}
		log.warn('成员中断失败', { org: orgName, member, reason: res.reason });
		return `[org] 未中断 ${member}：${ACTIVITY_FAIL_TEXT[res.reason]}。`;
	}

	/**
	 * 成员关系变更（create / join）后的**统一后置动作**：在岗则补工具；未在岗则据实告知出路
	 * （走面人通道，不进上下文）。简报不需要重装——它是每轮现算的（ADR-0131 D2）。
	 */
	async function afterMembershipChange(ctx: ExtensionCommandContext): Promise<void> {
		if (onDutyActive) {
			ensureOrgTools();
			await respond(SKILLS_RELOAD_HINT);
		} else {
			await notifyHuman(
				ctx,
				`[org] 注意：${offDutyReason()}——org 工具、在岗简报与状态栏在本进程不可用。`,
			);
		}
	}

	/**
	 * 会话中途 create/join 的技能提示：`resources_discover` 只在 session_start 后触发一次，
	 * 本会话已加载技能不会因中途加入而新增——静态简报里的技能指路要重启后才可 `read`。
	 */
	const SKILLS_RELOAD_HINT =
		'[org] 提示：org 技能（org-chief / org-member / org-recover）将在下次启动或 /reload 后随会话加载。';

	// ── 在岗能力门控（ADR-0041 D2）：org 工具仅在岗注册 ──────────────────────
	let toolsRegistered = false;
	function ensureOrgTools(): void {
		if (toolsRegistered) return;
		toolsRegistered = true;
		registerOrgTools();
	}

	/** 上一次留痕的缺失签名：每轮复查按「变化」触发日志，既不刷屏又不错过恢复 */
	let lastMissingOrgTools = '';

	/**
	 * 在岗能力自检（D1）：活动集里是否真有 org 工具。
	 *
	 * 为什么需要：`registerTool` 只保证「注册」，不保证「模型能调」。preset 的封闭集 overlay
	 * （ADR-0049 / ADR-0071）会在 `before_agent_start` 把白名单外的工具从活动集剔除——
	 * 2026-11-25 wechatbot 实测：chief 在岗、简报照常报「obsidian 空闲」，而 11 个 org 工具
	 * 都没进活动集，模型只能自己 bash 读文件，且**全链路零日志**。
	 *
	 * 只读（`getActiveTools`），**不修正活动集**：限制权只有 preset 与 /tools（ADR-0050），
	 * org 不得反推或改写。检出后的告知走两条：本函数留痕 + 动态简报的「能力受限」行。
	 *
	 * @returns 缺失清单（供简报渲染；空数组 = 全部可用）
	 */
	function checkOrgToolAvailability(source: string): string[] {
		if (!onDutyActive) return [];
		const missing = missingOrgTools(pi);
		const sig = missing.join(',');
		if (missing.length === 0) {
			if (lastMissingOrgTools) {
				lastMissingOrgTools = '';
				log.info('org 工具恢复可用', { source, total: ORG_TOOL_NAMES.length });
			}
			return [];
		}
		if (sig !== lastMissingOrgTools) {
			lastMissingOrgTools = sig;
			log.warn('org 工具不在活动集（被预设/工具白名单禁用）', {
				source,
				missing,
				missingCount: missing.length,
				total: ORG_TOOL_NAMES.length,
			});
		}
		return missing;
	}

	/**
	 * 把 `ctx.modelRegistry` 适配成顾问需要的两个方法（唯一耦合点）。
	 *
	 * 口径同 ADR-0111：无凭证 / 目录不可读 / classify 抛错都**不抛给调用方**，转成 `{error}`，
	 * 由顾问 fail-open（本轮不提醒）并留痕。判定模型是"能加分的可选件"，坏了不能拖垮对话。
	 */
	function advisorPort(
		registry: ModelRegistry,
		settings: ResolvedAdvisorSettings,
	): ClassifierPort {
		let chosen: { provider: string; id: string } | null = null;
		// 具体到 `ClassifierModel`：`ReturnType` 会把泛型参数退化成 ModelType 联合，反而对不上 classify()
		let model: ClassifierModel<ClassifierApi> | null = null;
		return {
			async pick() {
				// ADR-0132 D3「模型不设缺省 id」：**未显式配置时不产生任何模型调用**。
				// 曾经回落到「候选清单里的第一个」，那等于替用户挑一家供应商，并在默认 `observe`
				// 档下对每条人类消息都真打一次（多一笔成本与至多 4s 首字节延迟，用户没报名）。
				if (!settings.provider || !settings.id) {
					return {
						error: '未选择判定模型（/org 看板「派活顾问 → 判定模型」里选一个）',
					};
				}
				try {
					const available = await registry.getAvailableOfType(
						'classifier',
						settings.provider,
					);
					const exact = available.find(
						(m) => m.provider === settings.provider && m.id === settings.id,
					);
					if (!exact) {
						// 两种故障分开报：凭证好的但 id 不在目录里，让人去翻 key 只会把排查带到错的方向
						return {
							error: available.length
								? `模型 id 不可用：${settings.provider}/${settings.id} 不在候选清单里（在看板「派活顾问 → 判定模型」里重选）`
								: `无可用判定模型（${settings.provider} 目录为空或没配凭证）`,
						};
					}
					const picked = exact;
					model = picked;
					chosen = { provider: picked.provider, id: picked.id };
					return chosen;
				} catch (e) {
					return {
						error: `判定模型目录不可读：${e instanceof Error ? e.message : String(e)}`,
					};
				}
			},
			async classify(_m, payload, opts) {
				// 未选模型 = 调用顺序错（pick 必先）；仍按 fail-open 返回而不是抛，
				// 让「判定模型坏了不能拖垮对话」这条口径只有一个出口（顾问统一处理 error）。
				if (!model) return { stopReason: 'error', errorMessage: '未选判定模型' };
				const { canRequest, ...options } = opts;
				const res = await registry.classify(model, payload, {
					...options,
					...(canRequest && {
						// Pi runs this after async auth preparation, before invoking the provider.
						transformHeaders: (headers) => {
							if (!canRequest())
								throw new Error('ui-decision state changed before send');
							return headers;
						},
					}),
				});
				// 显式搬运而不是整体断言：顾问只消费这四项，字段名与语义一一对应（不引新假设）
				const answers: ClassifierResponse['answers'] = {};
				for (const [key, value] of Object.entries(res.answers ?? {})) {
					answers[key] = {
						type: value.type,
						choice: value.type === 'choice' ? value.choice : undefined,
						probabilities: value.type === 'choice' ? value.probabilities : undefined,
					};
				}
				return {
					stopReason: res.stopReason,
					errorMessage: res.errorMessage,
					usage: res.usage,
					answers,
				};
			},
		};
	}

	/**
	 * 跑一轮派活顾问（ADR-0132）：对**全部所属负责人 org** 判一次，产出提醒文案。
	 *
	 * 只读：不改任务、不唤醒、不改活动工具集。审计**总是**写（不论提醒与否），因为
	 * 「为什么这条没提醒」是它唯一的用途。
	 *
	 * 顺序：先过门槛（纯字符串判定，不读盘、不探活）→ 才装配视图。这样被 D4 挡下的消息
	 * （`/` 开头、成员消息、空正文、流式插话）也能留一条只含真值部分的记录（D8），而不用付探活成本。
	 */
	async function runDispatchAdvisor(
		me: MeState,
		text: string,
		unavailableTools: readonly string[],
		ctx: ExtensionContext,
		steer = false,
	): Promise<AdvisorOutcome | undefined> {
		// 档位/阈值/模型是本机偏好（插件配置，跨全部所属 org 生效；ADR-0132 D3）
		const settings = resolveAdvisorSettings(orgConfigStore.get());
		if (settings.tagClassify === 'off' && settings.memberRoute === 'off') return;
		// 只把「我是负责人」的 org 放进判定：其他 org 的消息不由本模块判定，记下来只会制造噪音
		const chiefs = me.orgs.filter(({ member }) => member.role === 'chief');
		if (chiefs.length === 0) return;

		// D4 门槛（唯一来源 `gateSkipReason`）：被挡下的消息只写真值部分（时间 / org / 门槛结论），
		// 不写题面与置信度——「三个月前那次为什么没提醒」正需要这条记录。
		const skip = gateSkipReason({ onDuty: onDutyActive, isChief: true, text, steer });
		if (skip) {
			const ts = nowIso();
			for (const { org, member } of chiefs) {
				appendAuditEntry({
					ts,
					org: org.name,
					member: member.name,
					gate: skip,
					action: 'gate-skip',
				});
			}
			return;
		}

		const views: AdvisorOrgView[] = [];
		for (const { org, member } of chiefs) {
			const tasks = await listTasks(org.name);
			const presence = await readPresenceCached(
				org.name,
				org.members.map((m) => m.name),
				tasks,
			);
			const members: AdvisorMemberView[] = org.members.map((m) => ({
				name: m.name,
				role: m.role,
				description: (m.manifest.description ?? '').trim(),
				tags: m.tags ?? [],
				presence: presence.presences.get(m.name)?.state ?? 'sleeping',
			}));
			views.push({
				org: org.name,
				member: member.name,
				// 词表是唯一住在 org.json 的顾问数据（ADR-0132 D3「存储位置」）
				tags: org.settings?.dispatchAdvisor?.tags ?? [],
				members,
				autoWake: org.settings?.autoWake === true,
			});
		}
		return decideAdvice({
			text,
			onDuty: onDutyActive,
			isChief: true,
			steer,
			// 缺哪几件由顾问自己按 D7 分层判定：只有派活链路断了才降级，只缺 org_wake 照常提醒
			unavailableTools,
			orgs: views,
			settings,
			memberRouteToken: routeToken,
			port: advisorPort(ctx.modelRegistry, settings),
		});
	}

	// ── 在岗简报（ADR-0042 → 重构于 ADR-0131）────────────────────────────────
	//
	// 简报不再有任何会话级快照：归属与现状都是**每轮现算**（ADR-0131 D2），
	// 并且全部拼进用户轮次尾部——org 不往系统提示里写东西（D1）。

	/**
	 * 本角色技能的指路指针（ADR-0131 D3）：名字 + 时机 + **绝对路径** + 是否已加载。
	 *
	 * 「是否已加载」用 `pi.getCommands()`（`skill:<name>`）探活，零 I/O；不靠 `resources_discover`
	 * 有没有跑过——那个事件每会话只触发一次，上岗晚于它就整场缺席。
	 *
	 * **不判「可见」**：`input` 先于 `before_agent_start` 执行，org 的 handler 又先于 `preset`
	 * 串行执行，因此在拼尾部块时拿不到「本 run 经 preset `skills` 白名单裁剪后」的名单；
	 * 抄一份裁剪前的快照会把被裁掉的技能报成「已加载且可见」，agent 就不去读路径了（正是 D3 要
	 * 消灭的失效）。所以只承诺「已加载」，并在文案里请 agent 自行核对 `<skills>`（见 briefing.ts）。
	 */
	function skillPointerFor(role: AgentRole): SkillPointer | null {
		const base = ownSkillsDir();
		if (!base) return null;
		const name = role === 'chief' ? 'org-chief' : 'org-member';
		const file = path.join(base, name, 'SKILL.md');
		if (!existsSync(file)) return null;
		let loaded = false;
		try {
			loaded = pi
				.getCommands()
				.some((c) => c.source === 'skill' && c.name === `skill:${name}`);
		} catch {
			// 取不到命令表不当作「已加载」：宁可多给一次路径，也不要让 agent 以为技能在
			loaded = false;
		}
		return { name, hint: SKILL_HINT[role], path: file, loaded };
	}

	/** 惰性催办（ADR-0039 D）：处理人侧 org 操作后提示仍未决的握手（无则不打扰） */
	async function remindPendingHandshakes(orgName: string, memberName: string): Promise<void> {
		// ADR-0047 D3：面向模型的卡片只在岗时发（离岗会话不该把 org 卡片塞进上下文）
		if (!onDutyActive) return;
		try {
			const note = await pendingHandshakeNote(orgName, memberName);
			if (!note) return;
			pi.sendMessage(
				{
					customType: 'org-handshake',
					content: note,
					display: true,
					details: factDetails(
						makeFact({
							kind: 'inject',
							writer: 'org',
							channel: 'injected',
							detail: {
								route: 'handshake-reminder',
								org: orgName,
								member: memberName,
							},
						}),
					),
				},
				{ triggerTurn: false },
			);
		} catch (e) {
			log.warn('握手惰性催办失败', {
				org: orgName,
				err: e instanceof Error ? e.message : String(e),
			});
		}
	}

	function textResult(text: string, details: Record<string, unknown>) {
		return { content: [{ type: 'text' as const, text }], details };
	}

	// ── 身份：当前目录 agent 在哪些 org、以什么名字/角色 ─────────────────────
	async function resolveSelf(): Promise<MeState> {
		const dir = process.cwd();
		const manifest = await loadManifest(dir);
		const orgs: MeState['orgs'] = [];
		const found = await findOrgsForDir(dir);
		for (const org of found) {
			const member = await findMemberByDir(org, dir);
			if (member) orgs.push({ org, member });
		}
		return { dir, manifest, orgs };
	}

	function meName(member: OrgMember): string {
		return member.manifest.label && member.manifest.label !== member.name
			? `${member.manifest.label}（${member.name}）`
			: member.name;
	}

	/** 命令的 org 上下文：rest 首项若是本机 org 名则消费之；否则取我唯一所属；再否则抛错 */
	async function pickOrg(
		me: MeState,
		rest: string[],
	): Promise<{ orgName: string; rest: string[] }> {
		if (rest.length > 0 && (await orgExists(rest[0]))) {
			return { orgName: rest[0], rest: rest.slice(1) };
		}
		if (me.orgs.length === 1) return { orgName: me.orgs[0].org.name, rest };
		if (me.orgs.length === 0) {
			throw new Error(
				'本目录未加入任何 org。先 /org create <org名>（负责人）或 /org join <org名>。',
			);
		}
		throw new Error(
			`本目录加入了多个 org（${me.orgs.map((o) => o.org.name).join('、')}），请指定要操作的 org：在命令首参传入 org 名。`,
		);
	}

	async function memberNames(orgName: string): Promise<string[]> {
		const org = await readOrg(orgName);
		return org.members.map((m) => m.name);
	}

	/**
	 * 未上岗告知行的收窄条件（ADR-0156「修订记录」2026-12-15）：
	 * 本目录就是负责人、**或**本目录有等着它消化的东西（未读 inbox / 待确认握手）、
	 * **或**所属 org 的负责人此刻在岗时才提示；负责人休眠且无事可做的成员目录不再每轮刷一行。
	 *
	 * 「有等着消化的东西」这条不能省：非负责人也能派活（握手派发对未在岗目标落 inbox，
	 * 上岗时才补投），抑掉这一行会让那份请求在远端**完全静默**——正是 ADR-0156 D7 要防的事。
	 *
	 * 探活异常**不吞**：`readRuntime` / `isSocketAlive` 内部已在 `readJson` 与自身 catch 里
	 * 留痕并降级，能冒到这里的只有真正的意外 —— 交给 `input` 边界处理，
	 * 不把它伪装成「负责人睡眠」（那会静默抹掉用户可见的降级提示）。
	 */
	async function shouldAnnounceOffDuty(me: MeState): Promise<boolean> {
		const checks = await Promise.all(
			me.orgs.map(async ({ org, member }) => {
				if (member.role === 'chief') return true;
				if (await hasPendingWorkForMember(org.name, member.name)) return true;
				const chiefName =
					org.chiefName ?? org.members.find((m) => m.role === 'chief')?.name;
				if (!chiefName) return false;
				return chiefAwake(org.name, chiefName);
			}),
		);
		return checks.some(Boolean);
	}

	/** 本目录成员是否有等着它消化的东西：未读 inbox（未在岗期间的投递落点）或待确认握手 */
	async function hasPendingWorkForMember(orgName: string, memberName: string): Promise<boolean> {
		const [inbox, handshake] = await Promise.all([
			peekInbox(orgName, memberName),
			pendingHandshakeNote(orgName, memberName),
		]);
		return inbox.length > 0 || handshake !== null;
	}

	/**
	 * 负责人此刻是否在岗（判据 = socket 可连，ADR-0043 D2），带 **短超时 + TTL 缓存**。
	 *
	 * 这一行拼在每条人类输入前，不能让它变成输入路径上的秒级阻塞：负责人的 runtime
	 * 残留而 socket 半开（连上但不回 response —— 幽灵 socket 形态）时，`inspectMember`
	 * 的 1.2s 超时会给每条消息各加上一次。这里只回答「够不够拼那一行」，故用自己的
	 * 短超时，缓存 TTL 取 `PRESENCE_POLL_MS`（与看板巡检同量级）。
	 */
	const CHIEF_PROBE_TIMEOUT_MS = 400;
	const CHIEF_PROBE_TTL_MS = PRESENCE_POLL_MS;
	const chiefAwakeCache = new Map<string, { at: number; awake: boolean }>();
	async function chiefAwake(orgName: string, chiefName: string): Promise<boolean> {
		const key = `${orgName}/${chiefName}`;
		const now = Date.now();
		const cached = chiefAwakeCache.get(key);
		if (cached && now - cached.at < CHIEF_PROBE_TTL_MS) return cached.awake;
		const runtime = await readRuntime(orgName, chiefName);
		const awake = runtime?.socketPath
			? await isSocketAlive(runtime.socketPath, CHIEF_PROBE_TIMEOUT_MS)
			: false;
		chiefAwakeCache.set(key, { at: now, awake });
		return awake;
	}

	/** 提取 `--org <名>` 标志；其余 token 原样保留（launch-args 里的 --xxx 不会被误吃） */
	function extractOrgFlag(tokens: string[]): { org?: string; rest: string[] } {
		const rest: string[] = [];
		let org: string | undefined;
		for (let i = 0; i < tokens.length; i++) {
			if (tokens[i] === '--org' && i + 1 < tokens.length) {
				org = tokens[i + 1];
				i++;
				continue;
			}
			rest.push(tokens[i]);
		}
		return { org, rest };
	}

	const DISPATCH_FLAGS = new Set([
		'--org',
		'--title',
		'--to',
		'--item',
		'--bg',
		'--background',
		'--due',
	]);

	/** 解析 `/org dispatch`：值可跨多个 token（直到下一个已知 flag），所以标题/描述可含空格 */
	function parseDispatchTokens(tokens: string[]): {
		org?: string;
		title: string;
		background: string;
		items: string[];
		dueAt?: string;
		targets: { agent: string; description: string }[];
	} {
		const segments: { flag: string; tokens: string[] }[] = [];
		const positionals: string[] = [];
		for (const tok of tokens) {
			if (DISPATCH_FLAGS.has(tok)) {
				segments.push({ flag: tok, tokens: [] });
			} else if (segments.length === 0) {
				positionals.push(tok);
			} else {
				segments[segments.length - 1].tokens.push(tok);
			}
		}
		const valueOf = (flag: string): string => {
			const seg = segments.find((s) => s.flag === flag);
			return seg ? seg.tokens.join(' ').trim() : '';
		};
		const title = valueOf('--title') || positionals.join(' ').trim();
		const background = valueOf('--bg') || valueOf('--background');
		const dueAt = valueOf('--due') || undefined;
		const items = segments
			.filter((s) => s.flag === '--item')
			.map((s) => s.tokens.join(' ').trim())
			.filter(Boolean);
		const targets: { agent: string; description: string }[] = [];
		for (const seg of segments.filter((s) => s.flag === '--to')) {
			const raw = seg.tokens.join(' ').trim();
			const idx = raw.search(/[:：]/);
			if (idx <= 0) {
				throw new Error(`--to 需要 <成员>:<子任务描述>（收到：${raw || '空'}）`);
			}
			const agents = raw
				.slice(0, idx)
				.split(/[,，]/)
				.map((s) => s.trim())
				.filter(Boolean);
			const description = raw.slice(idx + 1).trim();
			if (agents.length === 0 || !description) {
				throw new Error(`--to 需要 <成员>:<子任务描述>（收到：${raw}）`);
			}
			for (const agent of agents) targets.push({ agent, description });
		}
		return {
			org: valueOf('--org') || undefined,
			title,
			background,
			items,
			dueAt,
			targets,
		};
	}

	async function orgNameForCommand(me: MeState, orgFlag?: string): Promise<string> {
		if (orgFlag) {
			if (!(await orgExists(orgFlag))) throw new Error(`org「${orgFlag}」不存在。`);
			return orgFlag;
		}
		return (await pickOrg(me, [])).orgName;
	}

	/**
	 * `<成员名> [org名]` 型命令（kick / transfer）的 org 解析。
	 *
	 * 不能走 `pickOrg(me, rest)`：它只认**首参**是 org 名，于是 `kick worker dev-team`
	 * 里的 `dev-team` 会被当成"成员名之后的噪声"——单 org 目录下静默忽略（写错 org 就踢错了
	 * 组织的同名成员），多 org 目录下则抛「请指定要操作的 org（在命令首参传入 org 名）」，
	 * 与命令用法自相矛盾。
	 */
	async function orgNameForMemberOp(me: MeState, explicitOrg?: string): Promise<string> {
		if (explicitOrg) {
			if (!(await orgExists(explicitOrg))) throw new Error(`org「${explicitOrg}」不存在。`);
			return explicitOrg;
		}
		if (me.orgs.length === 1) return me.orgs[0].org.name;
		if (me.orgs.length === 0) {
			throw new Error('本目录未加入任何 org。');
		}
		throw new Error(
			`本目录加入了多个 org（${me.orgs.map((o) => o.org.name).join('、')}），请补上 org 名（写在成员名之后）。`,
		);
	}

	/**
	 * 解析 `<id>:<标签>,…` 词表。省略 id 的条目按**本次列表**的位置生成 `tag-N`
	 * （编号取自最终列表，不取被覆盖的旧词表）；生成/显式 id 撞车或重复一律抛错
	 * ——词表 id 是成员 `tags` 与判定候选项的引用键，重了就没法唯一指认。
	 */
	function parseTagListArg(input: string): { id: string; label: string }[] {
		if (!input || input === '--clear') return [];
		const parts = input
			.split(/[,，]/)
			.map((s) => s.trim())
			.filter(Boolean);
		const used = new Set<string>();
		const out: { id: string; label: string }[] = [];
		parts.forEach((part, i) => {
			const idx = part.search(/[:=：]/);
			let id: string;
			let label: string;
			if (idx > 0) {
				id = part.slice(0, idx).trim();
				label = part.slice(idx + 1).trim();
				if (!id || !label) throw new Error(`标签格式应为 <id>:<标签>（收到：${part}）`);
			} else {
				let n = i + 1;
				while (used.has(`tag-${n}`)) n++;
				id = `tag-${n}`;
				label = part;
			}
			if (used.has(id)) {
				throw new Error(
					`标签 id 重复：${id}（省略 id 的标签会生成 tag-N，与显式 id 撞车时请给它也写上 id）`,
				);
			}
			used.add(id);
			out.push({ id, label });
		});
		return out;
	}

	function renderTaskDetail(orgName: string, task: Task): string {
		const lines: string[] = [];
		lines.push(`## 任务 ${task.id} · ${task.title}`);
		lines.push(`- org：${orgName}`);
		lines.push(`- 状态：${taskStatusLabel(task)}`);
		lines.push(
			`- 派发人：${task.dispatcher}（${task.dispatcherRole === 'chief' ? '负责人' : '成员'}）`,
		);
		if (task.dueAt) lines.push(`- 期望完成：${task.dueAt}`);
		lines.push(`- 创建：${task.createdAt}`);
		if (task.background) lines.push(`- 背景：${task.background}`);
		if (task.items.length) {
			lines.push('- 任务清单：');
			task.items.forEach((it, i) => lines.push(`  ${i + 1}. ${it}`));
		}
		lines.push(`- 子任务（${task.subTasks.length}）：`);
		for (const sub of task.subTasks) {
			lines.push(
				`  - ${sub.id}：${sub.description}${sub.dueAt ? `（期望 ${sub.dueAt}）` : ''}`,
			);
			for (const a of sub.assignees) {
				const stopped = a.stopped ? '（已叫停）' : '';
				lines.push(
					`    - ${a.agent}：${assigneeStatusLabel(a.status)}${a.round > 0 ? ` ×${a.round}` : ''}${stopped}`,
				);
				for (const d of a.deliveries) {
					const files = d.files
						.map((f) => (f.lines ? `${f.path}:${f.lines}` : f.path))
						.join('，');
					lines.push(
						`      交付 ${d.at}：${d.summary}${files ? `（产出：${files}）` : ''}`,
					);
				}
			}
		}
		if (task.acceptance) {
			lines.push(
				`- 验收：${task.acceptance.result === 'accepted' ? '通过' : '打回'}（by ${task.acceptance.by}，第 ${task.acceptance.round} 轮）${task.acceptance.note ? `：${task.acceptance.note}` : ''}`,
			);
		}
		if (task.history.length) {
			lines.push('- 最近动态：');
			for (const h of task.history.slice(-5)) {
				lines.push(`  - ${h.at} ${h.event} by ${h.by}${h.note ? `：${h.note}` : ''}`);
			}
		}
		return lines.join('\n');
	}

	function orgSettingsText(orgName: string, org: OrgFile): string {
		const adv = resolveAdvisorSettings(orgConfigStore.get());
		const vocab = org.settings?.dispatchAdvisor?.tags ?? [];
		const lines = [
			`## org「${orgName}」设置`,
			`- 负责人：${org.chiefName ?? '未指定'}`,
			`- 自动唤醒：${autoWakeEnabled(org) ? '开' : '关'}`,
			`- 组织背景：${org.background ?? '（未填写）'}`,
			`- 派活策略：${org.settings?.chiefPolicy ?? '（未填写）'}`,
			`- 标签词表：${vocab.length ? vocab.map((t) => `${t.id}=${t.label}`).join('，') : '（空）'}`,
			`- 派活顾问（本机偏好）：标签档位=${adv.tagClassify}，成员路由=${adv.memberRoute}，最低置信度=${adv.minConfidence}，判定模型=${adv.provider && adv.id ? `${adv.provider}/${adv.id}` : '（未选择）'}`,
			`- 成员（${org.members.length}）：`,
		];
		for (const m of org.members) {
			const tags = (m.tags ?? []).join(',') || '—';
			const desc = (m.manifest?.description ?? '').trim() || '（无简介）';
			lines.push(
				`  - ${m.name} [${m.role === 'chief' ? '负责人' : '成员'}] 标签=${tags} 启动参数=${m.launchArgs ?? '（无）'} 简介=${desc} 目录=${m.dir}`,
			);
		}
		return lines.join('\n');
	}

	/** 派发投递状态文案（命令行与 dispatch_task 工具共用一份，避免两处漂移） */
	function formatDeliveryModes(
		deliveries: readonly {
			agent: string;
			mode: 'online' | 'uncertain' | 'inbox' | 'unreachable';
		}[],
	): string {
		const label = (mode: 'online' | 'uncertain' | 'inbox' | 'unreachable'): string => {
			if (mode === 'online') return '在岗送达';
			if (mode === 'uncertain') return '送达存疑（未收到成员回报）';
			if (mode === 'inbox') return '已入收件箱（未在岗）';
			return '已入收件箱（进程残留）';
		};
		return deliveries.map((d) => `${d.agent}:${label(d.mode)}`).join('，');
	}

	// ── 在岗注册（多 org）────────────────────────────────────────────────────
	async function registerRuntime(me: MeState, sessionId: string, busy: boolean): Promise<void> {
		if (!sessionId) return;
		const socketPath = path.join(sessionSocketDir(), `${sessionId}.sock`);
		const now = nowIso();
		for (const { org, member } of me.orgs) {
			await ensureDir(runtimeDir(org.name));
			await writeJsonAtomic(runtimeFile(org.name, member.name), {
				schemaVersion: 1,
				name: member.name,
				dir: me.dir,
				pid: process.pid,
				socketPath,
				sessionId,
				busy,
				startedAt: now,
				updatedAt: now,
			});
		}
	}

	async function clearRuntime(me: MeState): Promise<void> {
		for (const { org, member } of me.orgs) {
			await readJson(runtimeFile(org.name, member.name))
				.then(() => import('node:fs/promises'))
				.then((fs) => fs.unlink(runtimeFile(org.name, member.name)).catch(() => {}))
				.catch(() => {});
		}
	}

	async function setBusyAll(me: MeState | null, busy: boolean): Promise<void> {
		if (!me) return;
		for (const { org, member } of me.orgs) {
			const file = runtimeFile(org.name, member.name);
			const rt = await readJson<{ busy: boolean }>(file);
			if (rt) {
				await writeJsonAtomic(file, { ...rt, busy, updatedAt: nowIso() });
			}
		}
	}

	// ── 在岗状态机（ADR-0043 D2/D4 → 修订：ADR-0046 D1/D2/D4）────────────────
	/**
	 * 本进程当前是否在岗（org 能力已放）——**由 org 自决**（ADR-0046 D1）。
	 *
	 * 「socket 可连」只是**必要条件**（ADR-0046 D2），不构成上岗；上岗时机有两条：
	 * ① 启动时 socket 已然可连 → 自动上岗（跟随启动 flag 的启动意图，ADR-0046 D4）；
	 * ② 会话内显式 `/org on`（或看板设置行 / `o` 键）。运行中 `/control on` **不再**触发上岗。
	 */
	let onDutyActive = false;
	/** 必要条件现状：「可上岗」= control 的 socket 可连。由 session_start 探测 + 广播维护 */
	let socketUp = false;

	/**
	 * 「可上岗」判定的**唯一实现**（ADR-0046 D2）：探测本会话控制 socket 是否**真的可连**。
	 * session_start 的启动探测与 `/org on` 的必要条件复核都走这里，避免两份判定漂移。
	 * （`control:socket` 事件不走探测——它本身就是 control 广播来的物理真相。）
	 */
	async function probeSocketUp(ctx: ExtensionContext): Promise<boolean> {
		socketUp = await isSelfOnDuty(ctx.sessionManager.getSessionId() ?? '');
		return socketUp;
	}
	/** 最近一次 session_start 的 ctx（事件回调用；尚未 start 时不动作） */
	let liveCtx: ExtensionContext | null = null;

	/** 上岗时刻：自愈触发有启动宽限期，避免与"上线补投"重复触发（ADR-0054 `D4`） */
	let onDutyAt = 0;
	/** 本会话是否正在跑一轮：自愈只在空闲时触发，绝不打断在跑的轮次 */
	let turnInFlight = false;
	/** 巡检节拍：执行槽每拍对账，期限扫描降频（省 I/O） */
	let patrolTicks = 0;
	/** 宽限期防抖只留痕一次（ADR-0054 `D8`：防抖跳过也要可查，但不能每拍刷屏） */
	let selfHealGraceLogged = false;
	/** 状态栏轮询定时器（只在岗期间跑） */
	let statusTimer: ReturnType<typeof setInterval> | null = null;

	/**
	 * 意愿来源的**展示用缓存**（ADR-0156 D6：状态栏与看板都要能说清「这层意愿从哪来」）。
	 *
	 * 为什么是缓存：看板 `render()` 是同步的，而 `dutyIntentFor` 要读 org.json；把结果算成一个
	 * 字符串后两处渲染都零 I/O。刷新点 = 上岗 / `/org on|off` / 未上岗时状态栏重绘。
	 * 读失败**不猜**——写成「未知」比沿用旧值更诚实（旧值会让人以为意愿没变）。
	 */
	let dutyOriginWordCache = dutyOriginWord(undefined);

	async function refreshDutyOriginWord(): Promise<void> {
		try {
			dutyOriginWordCache = dutyOriginWord(await dutyIntentFor(await resolveSelf()));
		} catch (e) {
			dutyOriginWordCache = '未知（读取意愿失败）';
			log.warn('读取在岗意愿失败（来源标注不可信）', {
				err: e instanceof Error ? e.message : String(e),
			});
		}
	}

	/**
	 * 刷新状态栏 `|org: x/y/z成员`（ADR-0043 D3）。
	 * 只读巡检（不唤醒、不清理）→ 守 ADR-0040 D4「感知不写副作用」。
	 *
	 * **多所属**（ADR-0070 D1/D11-adjacent）：本目录可同时属于多家 org，而本进程上岗时会在
	 * 每一家各写一份在岗注册，所以计数必须覆盖**全部**所属组织——旧实现只取 `me.orgs[0]`，
	 * 那个"第一个"其实是字母序第一，与本目录的归属无关。
	 *
	 * 跨 org 去重按**成员名**：同一目录在各 org 里的名字相同（名字来自 manifest 或目录 basename，
	 * 与 org 无关），故同名即同一名成员；不同目录恰好同名会被并成一条（罕见，且只影响计数展示）。
	 * 状态取"最活跃"的那个（在岗优先于睡眠），避免一个组织里残留的睡眠 runtime 把已上岗的统计拉低。
	 */
	async function refreshStatus(): Promise<void> {
		const ctx = liveCtx;
		if (!ctx) return;
		const me = await resolveSelf();
		if (me.orgs.length === 0) return;
		// 状态栏只关心「在岗 / 忙」：交付态不影响计数 → tasks 传空数组，省一次账本读。
		// 多所属合并（去重 + 取最活跃）在 presence 的纯函数里做，便于穷举测试。
		// 各家 org **并发**探测：单家 socket 探活最坏 1.2s（SOCKET_PROBE_TIMEOUT_MS），串行会把
		// 4s 节拍按 org 数放大到重叠（定时器无重入保护），并发则与改前的单 org 延迟一致。
		const perOrg = await Promise.all(
			me.orgs.map(({ org }) =>
				inspectMembers(
					org.name,
					org.members.map((m) => m.name),
					[],
				),
			),
		);
		const entries: { name: string; state: PresenceState }[] = [];
		for (const presences of perOrg) {
			for (const [name, p] of presences) entries.push({ name, state: p.state });
		}
		const counts = countOrgStatus(mergePresenceStates(entries));
		ctx.ui.setStatus(
			'org',
			// ADR-0156 D6：在岗时也要能说出意愿来源，否则「为什么下次自动上岗」仍然只能翻文件
			`${formatOrgStatus(counts, (tone, text) => {
				if (tone === 'busy') return ctx.ui.theme.fg('accent', text);
				if (tone === 'dim') return ctx.ui.theme.fg('dim', text);
				return text;
			})} · ${dutyOriginWordCache}`,
		);
	}

	/**
	 * 三态状态栏（ADR-0046 D2）：不可上岗 / 可上岗（待上岗）/ 在岗。
	 *
	 * 这是 org **唯一**面向人的「未上岗 / 不可上岗」告知通道——原先用 `pi.sendMessage`
	 * 发 `org-off-duty` 卡片，会被 pi 的 `convertToLlm` 转成 `role:"user"` 污染上下文（ADR-0047）。
	 */
	async function renderDutyStatus(): Promise<void> {
		const ctx = liveCtx;
		if (!ctx) return;
		if (onDutyActive) {
			await refreshStatus(); // 在岗：|org: x/y/z成员
			return;
		}
		// 未在岗且我在某个 org 里：把**意愿来源**写进状态栏，否则"为什么又变回来"只能靠翻文件
		const me = await resolveSelf();
		if (me.orgs.length > 0) {
			await refreshDutyOriginWord();
			ctx.ui.setStatus(
				'org',
				ctx.ui.theme.fg(
					'dim',
					`${offDutyStatusText({ orgCount: me.orgs.length, socketUp })} · ${dutyOriginWordCache}`,
				),
			);
			return;
		}
		const text = offDutyStatusText({ orgCount: 0, socketUp });
		ctx.ui.setStatus('org', ctx.ui.theme.fg('dim', text));
	}

	function stopStatusTimer(): void {
		if (statusTimer) clearInterval(statusTimer);
		statusTimer = null;
	}

	function startStatusTimer(): void {
		if (statusTimer) return;
		void refreshStatus().catch(() => {});
		statusTimer = setInterval(() => {
			void refreshStatus().catch(() => {});
			void selfHealInbox().catch(() => {});
			void patrolOnce().catch(() => {});
		}, PRESENCE_POLL_MS);
		statusTimer.unref?.(); // 不阻止进程退出
	}

	/** 自愈的启动宽限期：给"上线补投"留出时间，避免同一批消息触发两次（ADR-0054 `D4`） */
	const SELF_HEAL_GRACE_MS = 15_000;
	/** 期限扫描降频：每 N 拍一次（执行槽对账则每拍都做） */
	const PATROL_DEADLINE_EVERY = 15;

	/**
	 * 在岗自愈（ADR-0054 `D4`）：在岗 + 空闲 + 收件箱有**未注入过**的内容 → 消化并起一轮。
	 *
	 * 为什么需要：启动窗口与运行期落进收件箱的消息，旧实现里**没有消化者**（takeInbox 只在上岗那一刻跑一次），
	 * 成员于是永远不知道有事——这正是 UAT 里"唤醒后一直待领取"的另一半。
	 */
	async function selfHealInbox(): Promise<void> {
		if (!onDutyActive || turnInFlight) return;
		if (Date.now() - onDutyAt < SELF_HEAL_GRACE_MS) {
			// D8：防抖跳过也要留痕（原因可查），但每会话只记一次，避免每拍刷屏
			if (!selfHealGraceLogged) {
				selfHealGraceLogged = true;
				log.info('在岗自愈跳过', {
					reason: 'grace',
					triggered: false,
					graceMs: SELF_HEAL_GRACE_MS,
				});
			}
			return;
		}
		if (!liveCtx) return;
		const me = await resolveSelf();
		if (me.orgs.length === 0) return;
		const targets = me.orgs.map(({ org, member }) => ({ org: org.name, agent: member.name }));
		const plan = await planInboxFlush(targets);
		if (plan.total === 0) {
			// 本批没有「未注入过」的内容，但可能有**已注入未 ack** 的残留（`commitInboxFlush`
			// 在写簿记与删除之间中断）或事件去重的重复项。旧口径只问「有没有 fresh」（`hasFreshInbox`），
			// 这些残留就永远不归零（`inbox N` 计数与简报内容清单长期不消失、每轮重复出现）。
			// 有残留 → 只清账（commit），**不起轮次**。
			const cleanup = plan.entries.some((e) => e.replay.length > 0 || e.deduped.length > 0);
			if (cleanup) await commitInboxFlush(plan);
			// 无内容 = 正常空闲：用 debug 留痕（默认 info 级不刷屏），需要排障时开 debug 即可查
			log.debug('在岗自愈跳过', {
				reason: cleanup ? 'deduped' : 'empty',
				triggered: false,
				targets: targets.map((t) => `${t.org}/${t.agent}`),
			});
			return;
		}
		try {
			pi.sendMessage(
				{
					customType: 'org-inbox',
					content: `[org] 你不在岗期间收到 ${plan.total} 条任务消息：\n${planContent(plan)}`,
					display: true,
					details: factDetails(
						makeFact({
							kind: 'inject',
							writer: 'org',
							channel: 'injected',
							detail: { route: 'inbox-flush', count: plan.total },
						}),
					),
				},
				{ triggerTurn: true },
			);
			await commitInboxFlush(plan);
			log.info('在岗自愈触发', {
				members: targets.map((t) => `${t.org}/${t.agent}`),
				count: plan.total,
				triggered: true,
				reason: 'fresh',
			});
		} catch (e) {
			log.warn('在岗自愈注入失败，消息保留待下次', {
				err: e instanceof Error ? e.message : String(e),
			});
		}
	}

	/**
	 * 释放在任务侧已失效的执行槽（ADR-0055 `D2`）。
	 *
	 * 只处理**本进程**持有、且槽指向的任务/子任务上已无在手工作的槽：取消 / 叫停（`stopped`）/
	 * 改派移出 / 任务关闭都会让成员脱离非终态，槽若不释放，「一次只做一件」会把它永久挡住
	 * （`reconcileSlot` 因本进程存活永远判 held，救不回来）。
	 */
	async function releaseStaleSlotFor(orgName: string, memberName: string): Promise<boolean> {
		return releaseSlotIfStale(orgName, memberName, async (record) => {
			const task = await readTask(orgName, record.taskId);
			// 任务账本已不存在 → 槽必失效；否则看该成员在槽指向的子任务上是否还有在手工作
			if (!task) return false;
			return hasOpenAssignment(task, memberName, record.subTaskId);
		});
	}

	/**
	 * 巡检（ADR-0055）：执行槽保守对账（每拍）+ 逾期标记与通知（降频）。
	 *
	 * 逾期动作（人类裁定 `D3`）= **标记逾期 + 通知派发人与人类，不自动回落**；
	 * 通知以 `[evt:overdue:<task>:<sub>:<agent>]` 为稳定 id，接收侧据此去重（ADR-0054 `D10`）。
	 *
	 * 逾期扫描拿 per-org 写锁串行化：巡检在**每个在岗成员进程**里都会跑，而「读账本 → 查重 →
	 * 写历史 → 通知」不是原子的——两个进程若在任一 `saveTask` 前都读到未标记状态，会各发一次
	 * 提醒（在线投递带 `triggerTurn`，派发人会被重复唤醒处理同一件逾期）。
	 */
	async function patrolOnce(): Promise<void> {
		if (!onDutyActive) return;
		const me = await resolveSelf();
		if (me.orgs.length === 0) return;
		// 僵尸槽回收阈值（`false`=禁用；数值钳位 5min–24h）
		const abandoned = resolveAbandonedReleaseAfterMs(
			orgConfigStore.get().abandonedSlotReleaseAfterMs,
		);
		patrolTicks += 1;
		const scanDeadlines = patrolTicks % PATROL_DEADLINE_EVERY === 0;
		for (const { org, member } of me.orgs) {
			try {
				for (const m of org.members) {
					const res = await reconcileSlot(org.name, m.name, {
						abandonedAfterMs: abandoned,
					});
					if (res.state === 'reclaimed') {
						log.warn('执行槽回收', {
							org: org.name,
							member: m.name,
							reason: res.reason,
						});
						continue;
					}
					if (res.state === 'held') await releaseStaleSlotFor(org.name, m.name);
				}
				if (!scanDeadlines) continue;
				await withOrgLock(org.name, async () => {
					const tasks = await listTasks(org.name);
					for (const entry of findOverdue(tasks)) {
						if (!markOverdue(entry)) continue;
						await saveTask(entry.task);
						const evtId = `overdue:${entry.task.id}:${entry.sub.id}:${entry.assignee.agent}`;
						log.info('任务逾期', {
							org: org.name,
							task: entry.task.id,
							sub: entry.sub.id,
							agent: entry.assignee.agent,
							dueAt: entry.dueAt,
						});
						if (entry.task.dispatcher !== member.name) {
							await deliverMessage(
								org.name,
								entry.task.dispatcher,
								`[evt:${evtId}] [org:system] 任务 ${entry.task.id} 的 ${entry.sub.id} 已逾期（期望完成时间 ${entry.dueAt}，处理人 ${entry.assignee.agent}）。请决定：催办 / 打回 / 改派。`,
							).catch((e: unknown) => {
								// ADR-0047「不静默」：逾期事实已入 history，但"通知派发人失败"若不留痕就不可查
								log.warn('逾期通知派发人失败', {
									org: org.name,
									task: entry.task.id,
									sub: entry.sub.id,
									dispatcher: entry.task.dispatcher,
									err: e instanceof Error ? e.message : String(e),
								});
								return 'unreachable' as const;
							});
						}
						liveCtx?.ui.notify(
							`org ${org.name}：任务 ${entry.task.id}/${entry.sub.id} 逾期（处理人 ${entry.assignee.agent}）`,
							'warning',
						);
					}
				});
			} catch (e) {
				log.warn('巡检异常', {
					org: org.name,
					err: e instanceof Error ? e.message : String(e),
				});
			}
		}
	}

	// ── 生命周期事件 ─────────────────────────────────────────────────────────
	pi.on('session_start', async (_event, ctx) => {
		liveCtx = ctx;
		const sessionId = ctx.sessionManager.getSessionId() ?? '';
		// 必要条件：control 的 socket 真的可连（ADR-0043 D2 的判据，ADR-0046 D2 降为前置条件）。
		// 启动瞬间就已然可连 ⇒ 只可能是「跟随启动 flag」建的 socket（运行中人工 /control on
		// 必然发生在此之后）⇒ 按 ADR-0046 D4 自动上岗；否则等人工 /org on。
		socketUp = await probeSocketUp(ctx);
		if (!socketUp) {
			// ADR-0156 D4：持久意愿为 on 时**主动索取** socket（不再等人 `/control on`）。
			// 这是 org 索取自己的前置条件，不是让 control 决定在岗（D1 不动）。
			const meAtStart = await resolveSelf().catch(() => null);
			const intent = meAtStart ? await dutyIntentFor(meAtStart) : undefined;
			if (intent === 'on' && meAtStart && meAtStart.orgs.length > 0) {
				socketUp = await requestControlSocket(sessionId);
				if (socketUp) log.info('按持久意愿取回控制 socket', { sessionId });
			}
			if (!socketUp) {
				log.info('未上岗：控制 socket 不可连（等待 /control on 或直接 /org create）', {
					sessionId,
					cwd: process.cwd(),
				});
				await renderDutyStatus(); // 告知走状态栏（ADR-0047 D1）
				return;
			}
		}
		await goOnDuty(ctx);
	});

	/**
	 * 上岗 / 离岗的**唯一实现**（ADR-0046 D3）：`/org on|off` 命令与看板（设置行 + `o` 键）共用。
	 *
	 * 上岗前用 socket **真相**复核必要条件（不信缓存），失败时说明出路——不静默、不半上岗。
	 * 面向人的结果回报走 `ui.notify` / 命令回复（ADR-0047 D1），不发消息卡片。
	 */
	async function setDuty(
		on: boolean,
		ctx: ExtensionContext,
		by: 'command' | 'board' = 'command',
		force = false,
	): Promise<{ ok: boolean; message: string }> {
		const me = await resolveSelf();
		// ADR-0156 D1：**对称**落盘——on 与 off 都写持久层。
		// 只持久 on 会让「持久离岗」无法表达（人以为临时关一下，一周后仍在离岗）。
		const persist = async (): Promise<void> => {
			for (const { org, member } of me.orgs) {
				await setDutyIntent(org.name, member.name, on ? 'on' : 'off', by);
			}
		};
		if (!on) {
			dutyRefusalReason = null; // 主动离岗：上一个「被别的进程挡住」的原因不再适用
			if (!onDutyActive) {
				await persist(); // 已不在岗也要记住「从此别再自动上岗」
				await refreshDutyOriginWord();
				return { ok: true, message: '本会话不在岗（已记住离岗意愿）' };
			}
			await goOffDuty();
			await persist();
			await renderDutyStatus();
			log.info('离岗（/org off）');
			return { ok: true, message: '已离岗：org 工具与在岗简报已收回（已记住离岗意愿）' };
		}
		if (onDutyActive) {
			await persist();
			await refreshDutyOriginWord();
			return { ok: true, message: '本会话已在岗（已记住在岗意愿）' };
		}
		// 必要条件复核（ADR-0046 D2）：socket 真的可连，否则明确拒绝并给出出路
		socketUp = await probeSocketUp(ctx);
		const refusal = onDutyRefusal({ orgCount: me.orgs.length, socketUp });
		if (refusal) {
			await renderDutyStatus();
			return { ok: false, message: refusal };
		}
		// ADR-0156 D5：一人一岗。**总是**先探有没有别的在岗进程——`--force` 也要，否则
		// 「谁接管了谁」在日志里只剩一个 by，事后查不清。
		const blocker =
			(
				await Promise.all(
					me.orgs.map(async (o) => otherDutyProcess(o.org.name, o.member.name)),
				)
			).find((x): x is { pid: number } => x !== null) ?? null;
		if (blocker && !force) {
			dutyRefusalReason = blockerMessage(blocker.pid);
			return { ok: false, message: `不可上岗：${dutyRefusalReason}` };
		}
		if (blocker && force)
			log.warn('强制接管在岗（/org on --force）', { by, fromPid: blocker.pid });
		await goOnDuty(ctx, { force });
		await persist();
		log.info('上岗（/org on）', { sessionId: ctx.sessionManager.getSessionId(), by });
		return {
			ok: true,
			// org 技能由 resources_discover 在 session_start / reload 时贡献，运行中 /org on 拿不到 → 显式告知（与 create/join 同口径）
			message: `已在岗：org 工具、在岗简报与状态栏计数已生效。${SKILLS_RELOAD_HINT}`,
		};
	}

	/**
	 * 配置自愈的判定缓存（ADR-0158 D2）：**上岗时采一次**、`/org health` 手动刷新。
	 *
	 * 为什么不是每轮采：采一次要探活全部成员（逐个 unix socket，秒级预算），
	 * 那是简报 TTL 缓存的同一类成本；而配置问题是**低频变化**的，不需要每轮重算。
	 */
	const healthByOrg = new Map<string, HealthFinding[]>();

	/**
	 * 领地（ADR-0157 D1/D2）——缓存**目录集合**（与在岗无关的事实），键为 org 名。
	 *
	 * `territoryBlockedThisRequest` 是**一条人类消息**内的去重标记：只软拦一次，
	 * 否则「顺手看一眼那个仓库」会变成多轮摩擦（ADR-0157 D2 的判据）。
	 * 注意它**只影响拦不拦**，不影响记不记：撞见越界就要留痕（D2 事实层）。
	 *
	 * `memberCount` = 采集时的名册人数：`[]` 也是真值，不能拿空集合当「没采过」，
	 * 故用人数变化（新成员加入 / 成员移除）作为失效条件。
	 */
	const territoryByOrg = new Map<string, { memberCount: number; list: Territory[] }>();
	let territoryBlockedThisRequest = false;
	/** 最近一次越界（下一轮简报里的独立事实行；由 input 消费后清空 = 每轮现算） */
	let lastTerritoryHit: TerritoryHit | null = null;

	/**
	 * 向 control 索取本会话的 socket 并等它真的可用（ADR-0156 D4）。
	 *
	 * 为什么不只是 `emit` 出去就完事：`session_start` 里必须**真的**能连上才能判在岗，
	 * fire-and-forget 会复现"探活早于建 socket"的时序竞态。这里以**探测到可用**为答复判据
	 * （control 建好后本来就会广播 `control:socket`，那条路径由既有监听器处理）。
	 */
	async function requestControlSocket(sessionId: string, timeoutMs = 2000): Promise<boolean> {
		try {
			pi.events.emit(CONTROL_ENABLE_REQUEST_EVENT, {
				requestId: `org-${sessionId}-${Date.now()}`,
				requester: 'org',
				sessionId,
			});
		} catch (e) {
			log.warn('请求控制 socket 失败（control 可能未装载）', {
				err: e instanceof Error ? e.message : String(e),
			});
			return false;
		}
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			await new Promise<void>((r) => setTimeout(r, 50));
			if (await isSelfOnDuty(sessionId).catch(() => false)) return true;
		}
		return false;
	}

	/**
	 * 本目录是否**已有另一个存活进程**在岗（ADR-0156 D5）。
	 *
	 * `runtime/<成员名>.json` 按成员名单文件 → 一个成员同一时刻只能有一个在岗进程。
	 * 判据与在岗判据同源（ADR-0043 D2）：pid 存活 **且** socket 可连才算"占着位"；
	 * 进程在但不可投递（未开 --session-control）不算占位，否则会把人永久锁在门外。
	 */
	async function otherDutyProcess(
		orgName: string,
		memberName: string,
	): Promise<{ pid: number } | null> {
		const rt = await readJson<{ pid?: number; socketPath?: string }>(
			runtimeFile(orgName, memberName),
		);
		const pid = rt?.pid;
		if (typeof pid !== 'number' || pid === process.pid) return null;
		if (!isPidAlive(pid)) return null;
		const socketPath = rt?.socketPath;
		if (!socketPath || !(await isSocketAlive(socketPath).catch(() => false))) return null;
		return { pid };
	}

	/**
	 * 采「**别人的**领地」：自己的目录不算越界，否则负责人每步都要表态。
	 *
	 * **不看在岗**：在岗是时刻事实，而这个集合是缓存的（见 `territory.ts` `otherTerritories`
	 * 的注释）。ADR-0157 `D1` 末条「只在双方都**在岗**时生效」在**命中那一刻**现探
	 * （`tool_call` 里的领地主人探活）。
	 */
	async function refreshTerritories(orgName: string, selfName: string): Promise<void> {
		try {
			const org = await readOrg(orgName);
			territoryByOrg.set(orgName, {
				memberCount: org.members.length,
				list: await otherTerritories(org, selfName),
			});
		} catch (e) {
			log.warn('领地采集失败（本次不启用越界判定）', {
				org: orgName,
				err: e instanceof Error ? e.message : String(e),
			});
		}
	}

	/**
	 * 采一个 org 的健康项（探活失败不阻塞上岗：该条判据退化为「不报」，但必须留痕——
	 * 「进程在但派不进去」恰好只能在那个通道里看见）。
	 */
	async function collectOrgHealth(orgName: string, memberName: string): Promise<HealthFinding[]> {
		const org = await readOrg(orgName);
		const settings = resolveAdvisorSettings(orgConfigStore.get());
		const tasks = await listTasks(orgName).catch(() => []);
		const presences = await inspectMembers(
			orgName,
			org.members.map((m) => m.name),
			tasks,
		).catch((e: unknown) => {
			log.warn('配置自检探活失败（跳过「进程在但不可投递」判据）', {
				org: orgName,
				err: e instanceof Error ? e.message : String(e),
			});
			return undefined;
		});
		return collectHealth({
			org,
			advisor: {
				tagClassify: settings.tagClassify,
				memberRoute: settings.memberRoute,
				provider: settings.provider,
				id: settings.id,
			},
			dirExists,
			presences,
			dutyIntent: org.settings?.duty?.[memberName]?.desired,
		});
	}

	/**
	 * 重采某 org 的健康项（看板补全配置后立即生效）。
	 *
	 * 失败**不静默糊住**：删掉缓存而不是拿旧文案继续显示——旧 findings 说的问题已经被人补了，
	 * 再挂着就是一条骗人的「配置不足」。下次上岗 `/org health` 会重新采。
	 */
	async function refreshOrgHealth(orgName: string): Promise<void> {
		try {
			const me = await resolveSelf();
			const mine = me.orgs.find((o) => o.org.name === orgName);
			// 不是我所属的 org：健康项由该 org 的在岗者自己算，这里不越权
			if (!mine) return;
			healthByOrg.set(orgName, await collectOrgHealth(orgName, mine.member.name));
		} catch (e) {
			healthByOrg.delete(orgName);
			log.warn('配置自检刷新失败（该项不再显示，等下次上岗或 /org health）', {
				org: orgName,
				err: e instanceof Error ? e.message : String(e),
			});
		}
	}

	/** 顾问偏好是本机全局设置：变更后重采本进程所属全部 org 的健康项（ADR-0158 D2 补全后同行消失） */
	async function refreshOwnOrgHealth(): Promise<void> {
		const me = await resolveSelf();
		await Promise.all(me.orgs.map(async ({ org }) => refreshOrgHealth(org.name)));
	}

	/**
	 * 顾问这一轮的失败/降级原因（ADR-0158 D2 来源①）：只在**真出错**时给一条。
	 *
	 * 返回 `HealthFinding` 而不是裸字符串：它要和配置项一起走 `renderHealthLine`，
	 * 通道规则只在那一处收口；它不是「缺失」，故没有补全动作（`fix` 指向 `/org health`）。
	 */
	function advisorHealthHint(advice?: AdvisorOutcome): HealthFinding | null {
		const bad = advice?.entries.find(
			(e) => e.action === 'fail-open' || e.action === 'degraded',
		);
		if (!bad) return null;
		const why = bad.reason?.trim();
		return {
			id: 'advisor-runtime',
			text:
				bad.action === 'fail-open'
					? `派活顾问未生效${why ? `（${why}）` : ''}`
					: `派活顾问降级${why ? `（${why}）` : ''}`,
			fix: '看 `/org health` 的「派活顾问」项：先选判定模型、再补词表与成员标签',
		};
	}

	/**
	 * 本会话所属于 org 的**持久在岗意愿**（ADR-0156 D2）。
	 *
	 * 多 org 归属下的口径：任一 org 记为 `on` 即 `on`（在岗本身仍是 all-or-nothing，
	 * 与 `onDutyActive` 的单布尔一致）；全部记为 `off` 才是 `off`；无任何记录 = undefined。
	 */
	async function dutyIntentFor(me: MeState): Promise<'on' | 'off' | undefined> {
		const seen: ('on' | 'off')[] = [];
		for (const { org, member } of me.orgs) {
			const d = await readDutyIntent(org.name, member.name);
			if (d) seen.push(d);
		}
		if (seen.length === 0) return undefined;
		return seen.includes('on') ? 'on' : 'off';
	}

	/**
	 * 最近一次「拒绝自动上岗」的原因（ADR-0156 D5：要如实点名，不能只写日志）。
	 *
	 * 由未上岗告知行（D7）消费——否则远端用户只会看到「先 /control on 再 /org on」这条
	 * 在 socket 已经通了的情况下**是错的**出路，照着做只会再撞一次同样的拒绝。
	 */
	let dutyRefusalReason: string | null = null;

	/** 「已有在岗进程」的统一文案（自动路径与 `/org on` 共用，避免两处说法漂移） */
	function blockerMessage(pid: number): string {
		return `本目录已有在岗进程（pid ${pid}）。若确实要接管，用 /org on --force（会在 org 日志留下接管记录）。`;
	}

	/**
	 * 重探「被别的在岗进程挡住」这个原因是否**仍然成立**（ADR-0156 D5/D7）。
	 *
	 * 为何需要：{@link dutyRefusalReason} 是写入式的缓存，而它被当作**事实**进了每轮的
	 * D7 告知行。挡住它的那个进程退出后，不移除就会一直告诉人「本目录已有在岗进程（pid X）」——
	 * 一句已不成立的话，还把「先 `/control on`」这条正确出路一起顶掉。此处只在原因非空时
	 * 才探（罕见路径），且重置后仍由上岗路径统一把关，不会造成抢占。
	 *
	 * 读盘/探活失败按「不在了」处理：最坏结果是提示回到通用出路，再次 `/org on` 时
	 * 上岗路径会重新探一次并给出正确原因（不靠这个缓存把关）。
	 */
	async function clearStaleDutyRefusal(me: MeState): Promise<void> {
		if (!dutyRefusalReason) return;
		for (const { org, member } of me.orgs) {
			if (await otherDutyProcess(org.name, member.name).catch(() => null)) return;
		}
		dutyRefusalReason = null;
	}

	/**
	 * 进入在岗。**幂等由这一层保证**：`enterDuty` 主体里有多个 `await`（探 blocker、写注册、
	 * 补投收件箱），而本次新增了第二条触发路径（`session_start` 里索取 socket 后直接上岗，
	 * 同时 control 的 `control:socket` 广播也会触发）。没有本守卫时两条路径能同时穿过
	 * `if (onDutyActive) return`，导致收件箱被注入两遍、runtime/manifest 重复写。
	 */
	let goOnDutyInFlight = false;
	async function goOnDuty(ctx: ExtensionContext, opts: { force?: boolean } = {}): Promise<void> {
		if (onDutyActive || goOnDutyInFlight) return; // 幂等：重复事件/并发路径不重复注册
		goOnDutyInFlight = true;
		try {
			await enterDuty(ctx, opts);
		} finally {
			goOnDutyInFlight = false;
		}
	}

	/** 在岗的主体：探 blocker → 放能力 → 写在岗注册 → 装简报 → 补投未在岗期间的消息 → 启动骨架 */
	async function enterDuty(ctx: ExtensionContext, opts: { force?: boolean } = {}): Promise<void> {
		const me = await resolveSelf();
		if (me.orgs.length === 0) return; // 本目录未加入任何 org
		// ADR-0156 D5：一个成员同一时刻只能有一个在岗进程
		if (!opts.force) {
			for (const { org, member } of me.orgs) {
				const busy = await otherDutyProcess(org.name, member.name).catch(() => null);
				if (!busy) continue;
				dutyRefusalReason = blockerMessage(busy.pid);
				log.warn('拒绝上岗：本目录已有在岗进程', {
					org: org.name,
					member: member.name,
					otherPid: busy.pid,
				});
				socketUp = await probeSocketUp(ctx).catch(() => socketUp);
				await renderDutyStatus().catch(() => undefined);
				return;
			}
		}
		dutyRefusalReason = null;
		onDutyActive = true;
		ensureOrgTools();
		applyOrgCapability(pi, true);
		// 放完问一句「真的放上了吗」（D1）：preset 封闭集（ADR-0049）会在 before_agent_start 再剔除，
		// 这里只能拓到「一开始就没进活动集」的一半；权威复查看 before_agent_start / input。
		checkOrgToolAvailability('on-duty');
		const sessionId = ctx.sessionManager.getSessionId();
		await registerRuntime(me, sessionId ?? '', false);

		// ticket 06①：在岗注册时把自己的简档快照写回 org.json
		// （成员自己的启动动作，不是感知循环 → 不违反 ADR-0040 D4）
		// ticket 01：缺 `pi.agent.json`（或其中无简介）时先起草一句——从 AGENTS.md 规则化提取，
		// 否则简报与名册永远显示「（未填写）」，而人要先去学一个 manifest 格式。
		const drafted = await ensureManifestDraft(me.dir, me.manifest);
		if (drafted.drafted) {
			me.manifest = drafted.manifest;
			log.info('成员简介草稿已起草', { dir: me.dir });
		}
		for (const { org } of me.orgs) {
			await refreshMemberManifest(org.name, me.dir, {
				label: me.manifest?.label,
				description: me.manifest?.description,
				draft: me.manifest?.draft,
			});
		}
		// 配置自愈（ADR-0158 D2）：上岗时采一次，把"配置不足"变成简报里的可见事实
		for (const { org, member } of me.orgs) {
			void refreshTerritories(org.name, member.name);
			try {
				healthByOrg.set(org.name, await collectOrgHealth(org.name, member.name));
			} catch (e) {
				log.warn('配置自检失败（本轮不报配置项）', {
					org: org.name,
					err: e instanceof Error ? e.message : String(e),
				});
			}
		}
		onDutyAt = Date.now();
		selfHealGraceLogged = false;
		turnInFlight = false;
		// 来源词随上岗刷新：看板与在岗状态栏用的都是缓存，不等下一次重绘
		await refreshDutyOriginWord();

		// 上线补投（ADR-0054 `D3`/`D11`）：先算（只读）→ 注入成功 → 才记账与删除。
		// 顺序不能颠倒：旧实现「先删后注入」在注入失败时会永久丢消息。
		// 有可执行内容（收件箱非空或存在启动提醒）才 `triggerTurn` —— 唤醒即可工作。
		const plan = await planInboxFlush(
			me.orgs.map(({ org, member }) => ({ org: org.name, agent: member.name })),
		);
		const chunks: string[] = [];
		if (plan.total > 0) {
			chunks.push(`[org] 你不在岗期间收到 ${plan.total} 条任务消息：\n${planContent(plan)}`);
		}
		log.info('在岗注册', {
			orgs: me.orgs.map((o) => `${o.org.name}:${o.member.name}:${o.member.role}`),
			pid: process.pid,
			sessionId,
		});

		// 会话启动骨架（07 · ADR-0039）：对账 issues（启动层触发）+ 未决握手惰性催办
		const noteLines: string[] = [];
		try {
			for (const { org, member } of me.orgs) {
				noteLines.push(...(await collectStartupNotes(org.name, member.name)));
			}
		} catch (e) {
			log.warn('启动骨架异常', { err: e instanceof Error ? e.message : String(e) });
		}
		if (noteLines.length > 0) chunks.push(`[org] 启动提醒\n${noteLines.join('\n')}`);

		if (chunks.length > 0) {
			try {
				pi.sendMessage(
					{
						customType: 'org-inbox',
						content: chunks.join('\n\n'),
						display: true,
						details: factDetails(
							makeFact({
								kind: 'inject',
								writer: 'org',
								channel: 'injected',
								detail: { route: 'startup-inbox', count: plan.total },
							}),
						),
					},
					{ triggerTurn: true },
				);
				await commitInboxFlush(plan); // 注入成功才记账 + 删除（`D11`）
				log.info('上线补投触发', {
					members: me.orgs.map((o) => `${o.org.name}/${o.member.name}`),
					count: plan.total,
					triggered: true,
					reason: plan.total > 0 ? 'fresh' : 'startup-notes',
				});
			} catch (e) {
				log.warn('上线补投注入失败，消息保留待下次', {
					err: e instanceof Error ? e.message : String(e),
				});
			}
		} else {
			log.debug('上线补投跳过', {
				members: me.orgs.map((o) => `${o.org.name}/${o.member.name}`),
				count: 0,
				triggered: false,
				reason: 'empty',
			});
		}
		startStatusTimer();
	}

	/** 离开在岗：收能力 + 清在岗注册 + 卸简报 + 清状态栏（ADR-0043 D4 的"收回路径"） */
	async function goOffDuty(): Promise<void> {
		if (!onDutyActive) return;
		onDutyActive = false;
		applyOrgCapability(pi, false);
		stopStatusTimer();
		liveCtx?.ui.setStatus('org', undefined);
		const me = await resolveSelf();
		if (me.orgs.length > 0) await clearRuntime(me);
		// 离岗即释放执行槽：否则"幽灵在跑"会一直占着队列与上限（ADR-0055 `D2`）
		for (const { org, member } of me.orgs) {
			const slot = await readSlot(org.name, member.name);
			if (slot && slot.pid === process.pid) {
				await releaseSlot(org.name, member.name, slot.token);
			}
		}
	}

	// control 的 socket 状态变化 → 只刷新「可上岗性」；是否上岗由 org 自决（ADR-0046 D1）
	pi.events.on(CONTROL_SOCKET_EVENT, (data: unknown) => {
		const e = data as ControlSocketPayload | undefined;
		if (!e || typeof e.enabled !== 'boolean') return;
		const ctx = liveCtx;
		if (!ctx) return; // 会话尚未 start：由 session_start 的探测兜底
		socketUp = e.enabled;
		if (e.origin === undefined) {
			// 缺字段按 runtime 处理：宁可不自动上岗，也不退回「control 驱动 org」
			log.warn('control 广播缺 origin 字段，按 runtime 处理（不自动上岗）', {
				enabled: e.enabled,
			});
		}
		// 判定与副作用分离（纯函数 decideDutyAction，单测锁三条铁律）：
		// 必要条件丢失 → 强制回落；启动意图 → 自动上岗；运行中人工切换 → 只到「可上岗」；
		// `persisted` → 只在持久意愿为 on 时上岗（ADR-0156 D4）
		void (async () => {
			const intent = await dutyIntentFor(await resolveSelf());
			const action = decideDutyAction(e, onDutyActive, intent);
			// ADR-0156 D4 的待裁决 P0（startup 分支是否该被意愿 off 压住）：
			// 按公式实现时冲突会真实发生，**必须显式留痕**，否则"我明明 /org off 过"只能靠人猜
			if (action === 'go-on-duty' && e.origin === 'startup' && intent === 'off') {
				log.warn('持久离岗意愿与启动 flag 冲突：按 D4 公式仍自动上岗（待人裁决）', {
					origin: e.origin,
				});
			}
			if (action === 'go-off-duty') {
				log.warn('控制 socket 关闭 → 强制离岗（必要条件丢失）');
				await goOffDuty();
			} else if (action === 'go-on-duty') {
				await goOnDuty(ctx);
				return; // 上岗路径自会起状态栏轮询
			}
			await renderDutyStatus();
		})().catch((err: unknown) => {
			log.warn('在岗状态切换失败', { err: err instanceof Error ? err.message : String(err) });
		});
	});

	/**
	 * 领地软拦（ADR-0157 D2）：**本条人类请求内第一次**跨入他人领地的工具调用被拦一次。
	 *
	 * 四条边界：
	 *  ① 只认字面绝对路径（`territory.ts` 的盲区说明）——宁可漏报，绝不误报；
	 *  ② 只拦一次：表态后整条请求放行，否则"顺手看一眼"要反复跨同一道门；
	 *  ③ 但**每次都留痕**：拦截只降一次，事实层（org 日志 + 下一轮简报那一行）不降——
	 *     ADR-0157 D2 的违反判据明写「命中却不写任何事实记录」；
	 *  ④ 出口是一条 bash 口令（`echo territory_override: <理由>`），理由必填并写 org 日志
	 *     ——"我决定自己干"因此成为**可审计的意图**，而不是沉默的默认。表态也**不抹掉**
	 *     越界事实：那句「你在 X 的领地」恰是表态之后最该留着的东西。
	 */
	pi.on('tool_call', async (event) => {
		if (!onDutyActive) return;
		const input = event.input as Record<string, unknown> | undefined;
		const command = typeof input?.command === 'string' ? input.command : '';
		// 先认口令：出口自己不能被拦
		if (event.toolName === 'bash') {
			const reason = parseTerritoryOverride(command);
			if (reason) {
				territoryBlockedThisRequest = true;
				log.info('越界表态（自己干）', { reason });
				return;
			}
		}
		const paths = literalPathsFromToolCall(event.toolName, event.input);
		if (paths.length === 0) return;
		const me = await resolveSelf().catch(() => null);
		if (!me || me.orgs.length === 0) return;
		for (const { org, member } of me.orgs) {
			let cached = territoryByOrg.get(org.name);
			// 名册变了（新成员加入 / 成员移除）就重采：空集合也是真值，不能当「没采过」
			if (!cached || cached.memberCount !== org.members.length) {
				await refreshTerritories(org.name, member.name);
				cached = territoryByOrg.get(org.name);
			}
			const hit = matchTerritory(paths, cached?.list ?? []);
			if (!hit) continue;
			// ADR-0157 D1 末条「只在双方都在岗时生效」：在**命中那一刻**现探领地主人。
			// 探活失败按在岗处理（宁可多拦一次，不可漏拦一个真在岗的领地），但必留痕。
			const owner = await inspectMember(org.name, hit.member, []).catch((e: unknown) => {
				log.warn('领地主人探活失败（按在岗处理，宁可多拦一次）', {
					org: org.name,
					owner: hit.member,
					err: e instanceof Error ? e.message : String(e),
				});
				return null;
			});
			if (owner?.state === 'sleeping') continue;
			// 事实层：命中即留痕（不因是否已拦过而跳过）
			lastTerritoryHit = hit;
			const blocked = !territoryBlockedThisRequest;
			log.info(blocked ? '领地越界（已软拦一次）' : '领地越界（本条请求已拦过，只留痕）', {
				org: org.name,
				member: member.name,
				owner: hit.member,
				dir: hit.dir,
				path: hit.path,
			});
			// 拦截层：一条人类请求内只拦一次（D2 判据）；拦过之后仍留痕但不拦
			if (territoryBlockedThisRequest) return;
			territoryBlockedThisRequest = true;
			return { block: true, reason: blockReason(hit) };
		}
	});

	// 系统提示：org **不写任何东西**（ADR-0131 D1）。全局描述挂在工具 `description` 与尾部块上，
	// 这样归属一变不会让整段系统提示失效，也不需要人去 `/reload`。
	// 这里只做能力自检（不返回值）。
	pi.on('before_agent_start', () => {
		// D1 的权威复查点：preset 封闭集就是在这道事件里把白名单外的工具剔除的（另一家扩展也可能），
		// 所以每轮开场先看一眼，不能只信 goOnDuty 那一次的结论。
		// 已知局限（一拍的延迟）：handler 按扩展加载顺序（字母序）串行执行，`org` 先于 `preset`，
		// 所以本回调看到的是**上一轮**剔完后的活动集 —— 刚上岗后的第一轮看不到遮蔽，第二轮起稳定可见。
		checkOrgToolAvailability('before_agent_start');
	});

	// 简报：追在每个用户轮次尾部（随用户消息持久化 → 不破坏前缀缓存）— ADR-0042 D3 → ADR-0131
	pi.on('input', async (event, ctx) => {
		// ADR-0157 D2：软拦的作用域是**一条人类消息** → 新请求重置表态标记
		territoryBlockedThisRequest = false;
		// ADR-0156 D7：未上岗时**也必须**有一行告知——远端（微信）侧没有状态栏，
		// 否则 `/new` 之后到重新上岗之间是完全静默的降级。
		if (!onDutyActive) {
			const isCmd = event.text.trimStart().startsWith('/');
			if (isCmd || event.streamingBehavior === 'steer')
				return { action: 'continue' as const };
			try {
				const me = await resolveSelf();
				if (me.orgs.length === 0) return { action: 'continue' as const };
				// 只有本目录是负责人、或所属 org 的负责人此刻在岗时才提示
				// （负责人休眠时对成员目录不再每轮刷未上岗行；例外登记见 ADR-0156「修订记录」2026-12-15）。
				if (!(await shouldAnnounceOffDuty(me))) return { action: 'continue' as const };
				// 原因优先：被另一个在岗进程挡住时，「先 /control on」是**错的**出路；
				// 但这个原因可能已不成立（那个进程已退出）——先重探，不拿旧话说事（ADR-0156 D5）。
				await clearStaleDutyRefusal(me);
				// socket 已通时再叫人 `/control on` 同样多一步无效操作（`offDutyStatusText` 已经分过这道叉）
				const next = socketUp ? '`/org on`' : '先 `/control on` 再 `/org on`';
				const line = `[org] 本会话未上岗：${dutyRefusalReason ?? next}（未上岗时收不到成员消息，也没有 org 工具与在岗简报）`;
				return { action: 'transform' as const, text: `${event.text}\n\n${line}` };
			} catch (e) {
				// 边界留痕：`shouldAnnounceOffDuty` 里的探活/读账本异常不得被静默当作「无事可报」
				log.warn('未上岗告知行计算失败（本轮不提示）', {
					err: e instanceof Error ? e.message : String(e),
				});
				return { action: 'continue' as const };
			}
		}
		// `streamingBehavior: 'steer'` = 流式期间的插话：**不附简报**（那是插话，不是新的一轮），
		// 但**仍要过顾问的门槛**：ADR-0132 D8 要求人类消息都能回答「为什么没提醒」，
		// `skip:steer` 就是其中一种（在此提前 return 会让这类消息彻底无记录）。
		const isSteer = event.streamingBehavior === 'steer';
		// `/` 开头的消息不附简报（那是命令，不是内容），但**仍要过顾问的门槛**：
		// ADR-0132 D8 要求「被 D4 门槛挡下的消息也有一条记录」，`skip:slash` 正是其中一种。
		const isSlash = event.text.trimStart().startsWith('/');
		try {
			// 归属每轮现算（ADR-0131 D2）：不缓存「我属于哪些 org」，被踢出 / 改名下一轮即生效
			const me = await resolveSelf();
			if (me.orgs.length === 0) return { action: 'continue' as const };
			// 同一份缺失清单喂给各家 org 的简报：能力是**本进程**的属性，与 org 归属无关
			const unavailableTools = checkOrgToolAvailability('input');
			// ── 派活顾问（ADR-0132）：在岗负责人专有；只产出一条提醒，不改任何状态 ──
			let advice: AdvisorOutcome | undefined;
			try {
				advice = await runDispatchAdvisor(me, event.text, unavailableTools, ctx, isSteer);
			} catch (e) {
				// 顾问坏了不能拖垮对话：本轮不提醒，但必须留痕
				log.warn('派活顾问执行失败（本轮不提醒）', {
					err: e instanceof Error ? e.message : String(e),
				});
			}
			const blocks: string[] = [];
			// 越界事实（ADR-0157 D2 事实层）：上一轮踏进别人领地的记录，本轮独立成行；
			// 取用即清空 = 每轮现算（不因为「表态自己干」就把这条事实抹掉）
			const territoryFact = isSlash || isSteer ? null : renderTerritoryLine(lastTerritoryHit);
			if (!isSlash && !isSteer) lastTerritoryHit = null;
			const advisorHint = advisorHealthHint(advice);
			for (const { org, member } of isSlash || isSteer ? [] : me.orgs) {
				blocks.push(
					await buildDynamicBriefing(org.name, member.name, {
						unavailableTools,
						skill: skillPointerFor(member.role),
						// ADR-0042 D6③：简介**实时**读本目录 pi.agent.json（只读不写回），
						// 不拿 org.json 的快照顶替——快照只在在岗注册/看板 r 时回写。
						selfDescription: me.manifest?.description,
						selfDraft: me.manifest?.draft,
						// 传原始 findings：`listOnly` 的通道规则由 renderHealthLine 收口
						health: [
							...(healthByOrg.get(org.name) ?? []),
							...(advisorHint ? [advisorHint] : []),
						],
						extraLines: territoryFact ? [territoryFact] : [],
					}),
				);
			}
			if (advice) {
				advice = finalizeAdvice(advice, routeToken);
				const ts = nowIso();
				for (const entry of advice.entries) appendAuditEntry({ ts, ...entry });
			}
			const tail = [...blocks, ...(advice?.reminders ?? [])].join('\n\n');
			if (!tail) return { action: 'continue' as const };
			return {
				action: 'transform' as const,
				text: `${event.text}\n\n${tail}`,
			};
		} catch (e) {
			log.warn('在岗简报生成失败（本轮不附简报）', {
				err: e instanceof Error ? e.message : String(e),
			});
			return { action: 'continue' as const };
		}
	});

	// 技能门控：org 技能不全局安装，**仅在岗时**按角色贡献（ADR-0041 D2 的门控语义不变）。
	// 但技能可见性**不承担正确性**（ADR-0131 D3）：拿了不到也不影响尾部块给路径。
	pi.on('resources_discover', async () => {
		if (!onDutyActive) return undefined;
		const base = ownSkillsDir();
		if (!base) return undefined;
		const me = await resolveSelf();
		if (me.orgs.length === 0) return undefined;
		const wanted = new Set<string>(['org-recover']);
		for (const { member } of me.orgs) {
			wanted.add(member.role === 'chief' ? 'org-chief' : 'org-member');
		}
		const paths = [...wanted].map((n) => path.join(base, n)).filter((d) => existsSync(d));
		return paths.length > 0 ? { skillPaths: paths } : undefined;
	});

	pi.on('turn_start', () => {
		turnInFlight = true;
		if (!onDutyActive) return;
		void resolveSelf().then((me) => setBusyAll(me, true));
	});
	pi.on('turn_end', () => {
		turnInFlight = false;
		if (!onDutyActive) return;
		void resolveSelf().then((me) => setBusyAll(me, false));
	});
	pi.on('session_shutdown', async () => {
		stopStatusTimer();
		if (!onDutyActive) return;
		const me = await resolveSelf();
		if (me.orgs.length > 0) await clearRuntime(me);
		onDutyActive = false;
	});

	// ── 文本视图 ─────────────────────────────────────────────────────────────
	// 词表统一（GLOSSARY.md「可感知状态」）：睡眠 / 空闲 / 工作中 / 待验收
	function stateLabel(online: boolean, busy: boolean, receivable: boolean): string {
		if (!online) return PRESENCE_WORDS.sleeping;
		if (!receivable) return `${PRESENCE_WORDS.sleeping}（进程在·未开 --session-control）`;
		return busy ? PRESENCE_WORDS.working : PRESENCE_WORDS.idle;
	}

	async function fleetText(orgName: string): Promise<string> {
		const org = await readOrg(orgName);
		const tasks = await listTasks(orgName);
		const queueCap = resolveMemberQueueCap(orgConfigStore.get().memberQueueCap);
		const lines: string[] = [`## org「${orgName}」状态`, ''];
		const row = async (m: OrgMember): Promise<string> => {
			const file = runtimeFile(orgName, m.name);
			const rt = await readJson<{ pid?: number; socketPath?: string; busy?: boolean }>(file);
			const online = !!rt && typeof rt.pid === 'number' && isPidAlive(rt.pid);
			let receivable = false;
			if (online && rt?.socketPath) {
				receivable = await isSocketAlive(rt.socketPath, 1000).catch(() => false);
			}
			const flag = m.role === 'chief' ? '负责人' : '成员';
			// 注册目录已失效 → 必须与「睡眠」区分：睡眠可唤醒，这类唤醒必失败（据实标注）
			const stateWord = dirExists(m.dir)
				? stateLabel(online, rt?.busy ?? false, receivable)
				: `${DIR_MISSING_WORD}·唤醒必失败`;
			// 队列与在跑（ADR-0055 `D4`/`D5`）：排队要看得见，否则无法干预
			const queue = queueLengthFor(tasks, m.name);
			const slot = await readSlot(orgName, m.name);
			const queueWord = `队列 ${queue}${queueCap === undefined ? '' : `/${queueCap}`}`;
			const runWord = slot
				? ` 在跑 ${slot.taskId}${slot.subTaskId ? `/${slot.subTaskId}` : ''}`
				: '';
			// 简介（ticket 01）：派活前要知道「谁管什么」；草稿必须自己声明是草稿
			const desc = (m.manifest?.description ?? '').trim();
			const profileWord = desc
				? ` · ${desc}${m.manifest?.draft === true ? DRAFT_MARK : ''}`
				: '';
			return `- [${flag}] ${meName(m)}（${m.name}）【${stateWord}】${profileWord} ${queueWord}${runWord}  ${m.dir}`;
		};
		for (const m of org.members) {
			lines.push(await row(m));
		}
		const chief = org.members.find((m) => m.role === 'chief');
		lines.unshift(
			`负责人：${chief ? meName(chief) : '未指定（人类可让新目录以负责人角色 join）'}`,
		);
		lines.push('');
		lines.push(
			`提示：派发给未在岗成员会进 inbox 排队不丢；收任务需成员以 ${manualStartHint()} 启动。`,
		);
		return lines.join('\n');
	}

	function taskStatusLabel(t: Task): string {
		switch (t.status) {
			case 'todo':
				return '待办';
			case 'in_progress':
				return '进行中';
			case 'waiting_accept':
				return '等待验收';
			case 'closed':
				return t.acceptance ? '已关闭(验收)' : '已关闭(取消)';
		}
	}

	function assigneeStatusLabel(s: string): string {
		switch (s) {
			case 'invited':
				return '待确认/待领';
			case 'claimed':
				return '进行中';
			case 'delivered':
				return '已交付';
			case 'returned':
				return '返工中';
			case 'rejected':
				return '已拒绝';
			case 'cancelled':
				return '已取消';
			default:
				return s;
		}
	}

	function taskOneLine(t: Task): string {
		const subs = t.subTasks
			.map((s) =>
				s.assignees
					.map(
						(a) =>
							`${a.agent}:${assigneeStatusLabel(a.status)}${a.round > 0 ? `×${a.round}` : ''}`,
					)
					.join(' '),
			)
			.join(' | ');
		return `- [${taskStatusLabel(t)}] ${t.id} ${t.title}（派发：${t.dispatcher}）${t.dueAt ? ` 期望 ${t.dueAt}` : ''}\n  ${subs}`;
	}

	async function taskListText(orgName: string, filter?: (t: Task) => boolean): Promise<string> {
		const tasks = await listTasks(orgName);
		const list = filter ? tasks.filter(filter) : tasks;
		if (list.length === 0) return `## org「${orgName}」任务\n（暂无）`;
		return `## org「${orgName}」任务（${list.length}）\n\n${list.map(taskOneLine).join('\n')}`;
	}

	/** 某个 agent 参与的任务（作为处理人 / 作为派发人） */
	function agentInvolved(t: Task, agent: string): boolean {
		return (
			t.subTasks.some((s) => s.assignees.some((a) => a.agent === agent)) ||
			t.dispatcher === agent
		);
	}

	// ── 命令实现 ─────────────────────────────────────────────────────────────
	const HELP = renderOrgHelpText();

	async function handleOrgCommand(
		sub: string,
		rest: string[],
		ctx: ExtensionCommandContext,
	): Promise<void> {
		const me = await resolveSelf();
		switch (sub) {
			case '': {
				// 无参数：**tui 模式**才开看板面板；rpc/print/json 一律回退文本帮助（ADR-0070 D10）。
				// 判据是运行时模式，不是 stdout 是否终端——后者在「终端里跑 print 模式」时仍为真，
				// 而该模式 uiContext 是 noOp（custom 立刻返回 undefined）→ 面板不开、帮助也不打 = 静默无输出。
				if (ctx.mode === 'tui') {
					const meName0 = me.orgs[0]?.member.name ?? '';
					// 所属组织集合（ADR-0070 D1）：成员注册表精确匹配的结果，直接交给看板，
					// 看板不再自己从名单反推"我的组织"。`resolveSelf` 已在上面算过。
					const ownOrgs = me.orgs.map((o) => o.org.name);
					// 看板与帮助壳只在真正打开面板时用到：动态导入把 4109 行的 board +
					// pi-tui-helpers 移出启动热路径（非值班 / 不打开看板时不加载）。
					// 导入失败不能落进下面「面板异常」的 catch 被静默吞掉——用户会看不到任何输出。
					let boardModule: typeof import('./board.js');
					let tuiHelpers: typeof import('@zenone/pi-tui-helpers');
					try {
						[boardModule, tuiHelpers] = await Promise.all([
							import('./board.js'),
							import('@zenone/pi-tui-helpers'),
						]);
					} catch (e) {
						const reason = e instanceof Error ? e.message : String(e);
						log.warn('/org 看板模块加载失败: %s', reason);
						await respond(`[org] 看板模块加载失败：${reason}\n\n${HELP}`);
						return;
					}
					const { OrgBoard } = boardModule;
					const { withPluginHelp } = tuiHelpers;
					try {
						// dialog-source: human 命令入口：/org 看板，仅人类主动调用（ADR-0161 B 类）
						const panelResult = await ctx.ui.custom<string | null>(
							(tui, theme, _kb, done) => {
								// theme 官方窄类型与板组件的宽松签名（兼容 headless mock）之间显式桥接
								const boardTheme = theme as {
									fg: (color: unknown, text: string) => string;
									bold: (text: string) => string;
									bg?: (color: unknown, text: string) => string;
								};
								const board = new OrgBoard(
									meName0,
									tui,
									boardTheme,
									done,
									{
										onAction: (orgName, taskId, action, detail) =>
											log.info('board action', {
												org: orgName,
												task: taskId,
												action,
												detail,
											}),
										// 上岗入口（ADR-0046 D3）：看板设置行 + `o` 键共用 setDuty
										duty: {
											state: () =>
												dutyState({ onDuty: onDutyActive, socketUp }),
											// 意愿来源（ADR-0156 D6）：看板是唯一能同时看到「意愿 + 谁改的」的地方
											originWord: () => dutyOriginWordCache,
											toggle: async (on: boolean) => {
												const c = liveCtx;
												if (!c)
													return {
														ok: false,
														message: '会话尚未就绪，请稍后重试',
													};
												// `by: 'board'` = 从看板触发（org.json 的 updatedBy 留痕据此区分命令面与操作台）
												return setDuty(on, c, 'board');
											},
										},
										// 派活顾问的判定模型清单（ADR-0132 D3）：看板不持有 modelRegistry，由这里注入。
										// provider 取自**插件配置**（本机偏好，跨全部所属 org 一致），故不需要 org 参数。
										advisorRouteAllowed: routeAllowed,
										// 运行态三行里「本会话」那一行：只报原因，不报「模型接管」字样
										// （ADR-0140 D4 的接管标签属于消费方自身界面，不放进组织设置页）
										advisorCause: async () => {
											// 总控门**先于**本机判序（ADR-0140 D4：总控禁用的能力不算接管）
											if (!routeAllowed()) return 'route-disabled';
											return takeoverCause(await advisorFacts(ctx));
										},
										advisorModels: {
											list: async () => {
												const c = liveCtx;
												if (!c) return [];
												try {
													const settings = resolveAdvisorSettings(
														orgConfigStore.get(),
													);
													const available =
														await c.modelRegistry.getAvailableOfType(
															'classifier',
															settings.provider,
														);
													return available.map((m) => ({
														provider: m.provider,
														id: m.id,
													}));
												} catch (e) {
													log.warn('判定模型清单读取失败', {
														err:
															e instanceof Error
																? e.message
																: String(e),
													});
													return [];
												}
											},
										},
										// 开 remind 之前的真实冲烟（ADR-0132 D3）：真打一次 classify，失败则保持 observe。
										// 判定编排与「有没有真调用」的判据都在 `advisor.smokeAdvisor()`（可单测）；
										// 这里只负责拿到 modelRegistry 并注入端口。
										advisorSmoke: async (which) => {
											const token =
												which === 'memberRoute' ? routeToken() : undefined;
											if (token === null)
												return {
													ok: false,
													reason: '由 /ui-decision 禁用或状态不可读取；恢复允许后手动重试',
												};
											const c = liveCtx;
											if (!c) return { ok: false, reason: '会话尚未就绪' };
											const settings = resolveAdvisorSettings(
												orgConfigStore.get(),
											);
											return smokeAdvisor(
												advisorPort(c.modelRegistry, settings),
												settings,
												undefined,
												() => token === undefined || routeToken() === token,
											);
										},
										// 看板里补全了配置（词表/环节/简介/策略）→ 立即重采健康项。
										// 否则「配置不足」那一行会挂到下次上岗，而「补全后同一行必须消失」
										// 是 ADR-0158 D2 唯一的验收判据。
										onConfigChanged: (orgName) =>
											void refreshOrgHealth(orgName),
									},
									ownOrgs,
								);
								const shell = {
									render(width: number) {
										board.invalidate();
										return board.render(width);
									},
									invalidate: () => board.invalidate(),
									handleInput: (key: string) => board.handleInput(key),
									dispose() {
										board.dispose();
									},
								};
								return withPluginHelp(shell, {
									commands: orgCommands,
									title: 'org',
									canOpenWhen: () => board.helpAvailable(),
									hintStyle: (text) => theme.fg('muted', text),
									rows: () => tui.terminal.rows,
									refresh: () => tui.requestRender(),
									accent: (text) => theme.fg('accent', text),
									ui: ctx.ui,
									close: () => done(null),
								});
							},
						);
						// Agent 免确认模式（--no-agent-confirm）的 UI 收口会让 custom 立刻返回 undefined：
						// 不静默失败，给出原因、恢复面板的办法与同源文本帮助。
						if (panelResult === undefined) {
							await respond(
								'[org] 面板未打开：当前会话启用了 Agent 免确认模式（--no-agent-confirm），' +
									'UI 收口会跳过所有交互面板。要打开组织看板，先执行 `/no-agent off` 再 `/org`。\n\n' +
									HELP,
							);
						}
					} catch (e) {
						log.warn('/org 面板关闭或异常', {
							err: e instanceof Error ? e.message : String(e),
						});
					}
					return;
				}
				await respond(HELP);
				return;
			}
			case 'help': {
				await respond(HELP);
				return;
			}
			case 'on':
			case 'off': {
				const force = sub === 'on' && rest.includes('--force');
				const res = await setDuty(sub === 'on', ctx, 'command', force);
				await notifyHuman(ctx, `[org] ${res.message}`);
				return;
			}
			case 'orgs': {
				const all = await listOrgNames();
				const mine = me.orgs.map((o) => o.org.name);
				const lines = all.map((n) => `- ${n}${mine.includes(n) ? '（我所属）' : ''}`);
				await respond(`## 本机 org\n${lines.join('\n') || '（无）'}`);
				return;
			}
			case 'list': {
				if (rest.length === 0) {
					const all = await listOrgNames();
					if (all.length === 0) {
						await respond('## 本机 org\n（无）');
						return;
					}
					const mine = new Set(me.orgs.map((o) => o.org.name));
					const rows = await Promise.all(
						all.map(async (n) => {
							try {
								const org = await readOrg(n);
								const tasks = await listTasks(n);
								const open = tasks.filter((t) => t.status !== 'closed').length;
								const chief =
									org.members.find((m) => m.role === 'chief')?.name ??
									org.chiefName ??
									'未指定';
								return `- ${n}${mine.has(n) ? '（我所属）' : ''} · 负责人 ${chief} · 成员 ${org.members.length} · 未关闭任务 ${open}`;
							} catch (e) {
								return `- ${n}（读取失败：${e instanceof Error ? e.message : String(e)}）`;
							}
						}),
					);
					await respond(`## 本机 org（${all.length}）\n${rows.join('\n')}`);
					return;
				}
				const { orgName } = await pickOrg(me, rest);
				const fleet = await fleetText(orgName);
				const tasks = await taskListText(orgName);
				await respond(`${fleet}\n\n${tasks}`);
				return;
			}
			case 'create': {
				const orgName = rest[0];
				if (!orgName) {
					await respond('[org] 用法：/org create <org名>（在负责人目录执行）');
					return;
				}
				const manifest = me.manifest ?? {};
				const name = manifest.name ?? path.basename(me.dir);
				await createOrg(orgName, {
					name,
					dir: me.dir,
					label: manifest.label,
					description: manifest.description,
					launchArgs: defaultMemberLaunchArgs(),
				});
				await respond(
					`[org] 组织「${orgName}」已创建，你（${name}）是负责人。员工请 cd 到自己目录后 /org join ${orgName}。`,
				);
				await afterMembershipChange(ctx);
				return;
			}
			case 'join': {
				const orgName = rest[0];
				if (!orgName) {
					await respond('[org] 用法：/org join <org名>');
					return;
				}
				const drafted = await ensureManifestDraft(me.dir, me.manifest);
				me.manifest = drafted.manifest;
				const manifest = me.manifest ?? {};
				const disposition = rest.find((r) => r.startsWith('--'))?.replace('--', '') as
					'inherit' | 'fresh' | 'exit' | undefined;
				try {
					const res = await joinOrg(orgName, {
						manifest,
						dir: me.dir,
						disposition,
						launchArgs: defaultMemberLaunchArgs(),
					});
					if (res.dispositionRequired) {
						await respond(
							`[org] 「${orgName}」历史上存在同名 agent（${res.history?.name}，曾于 ${res.history?.leftAt} 离开）。请选择：\n` +
								`- /org join ${orgName} --inherit  （继承历史记录，继续使用）\n` +
								`- /org join ${orgName} --fresh   （清空历史重来）\n` +
								`- /org join ${orgName} --exit    （不加入；可修改 agent 名后重试）`,
						);
						return;
					}
					const role = res.member.role === 'chief' ? '负责人' : '成员';
					await respond(
						`[org] 你（${res.member.name}）已加入 org「${orgName}」，身份：${role}。` +
							(role === '成员' ? `收任务请以 ${manualStartHint()} 启动本进程。` : ''),
					);
					await afterMembershipChange(ctx);
				} catch (error) {
					await respond(
						`[org] ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				return;
			}
			case 'leave': {
				const { orgName, rest: r2 } = await pickOrg(me, rest);
				const org = await readOrg(orgName);
				const member = await findMemberByDir(org, me.dir);
				if (!member) {
					await respond(`[org] 本目录不是 org「${orgName}」的成员。`);
					return;
				}
				// 盘点未结子任务
				const tasks = await listTasks(orgName);
				const open = tasks.filter(
					(t) => t.status !== 'closed' && findMemberOpenWork(t, member.name),
				);
				if (r2.includes('--confirm')) {
					await leaveOrg(
						orgName,
						me.dir,
						r2.filter((x) => !x.startsWith('--')).join(' ') || undefined,
					);
					await respond(
						`[org] 你（${member.name}）已退出 org「${orgName}」。记录保留可指认；未结任务将留在任务池待派发人改派。`,
					);
					return;
				}
				const head = open.length
					? `你有 ${open.length} 个未结任务（${open.map((t) => t.id).join('、')}），退出后它们会退回任务池。`
					: '你名下没有未结任务。';
				await respond(
					`[org] 确认退出 org「${orgName}」？\n${head}\n执行：/org leave ${orgName} --confirm`,
				);
				return;
			}
			case 'kick': {
				const confirm = rest.includes('--confirm');
				const pos = rest.filter((x) => x !== '--confirm');
				const targetName = pos[0];
				if (!targetName) {
					await respond('[org] 用法：/org kick <成员名> [org名] [--confirm]');
					return;
				}
				const orgName = await orgNameForMemberOp(me, pos[1]);
				const org = await readOrg(orgName);
				const member = org.members.find((m) => m.name === targetName);
				if (!member) {
					await respond(`[org] 成员「${targetName}」不在 org「${orgName}」中。`);
					return;
				}
				if (member.role === 'chief') {
					await respond(
						`[org] 「${targetName}」是负责人，不可踢退；先 /org transfer <新负责人> ${orgName}`,
					);
					return;
				}
				if (org.members.length <= 1) {
					await respond(`[org] 最后一名成员不可踢退（org「${orgName}」会无主）。`);
					return;
				}
				const tasks = await listTasks(orgName);
				const open = tasks.filter(
					(t) => t.status !== 'closed' && findMemberOpenWork(t, targetName),
				);
				if (!confirm) {
					const head = open.length
						? `${targetName} 名下有 ${open.length} 个未结任务（${open.map((t) => t.id).join('、')}），踢退后它们会留在任务池待改派。`
						: `${targetName} 名下没有未结任务。`;
					await respond(
						`[org] 确认把成员「${targetName}」移出 org「${orgName}」？\n${head}\n执行：/org kick ${targetName} ${orgName} --confirm`,
					);
					return;
				}
				await leaveOrg(orgName, member.dir, '人类踢退（命令行）');
				await respond(
					`[org] 已将成员「${targetName}」移出 org「${orgName}」（历史档案保留，可指认；未结任务待改派）。`,
				);
				if (realDir(member.dir) === realDir(me.dir)) await afterMembershipChange(ctx);
				return;
			}
			case 'transfer': {
				const confirm = rest.includes('--confirm');
				const pos = rest.filter((x) => x !== '--confirm');
				const newChief = pos[0];
				if (!newChief) {
					await respond('[org] 用法：/org transfer <新负责人名> [org名] [--confirm]');
					return;
				}
				const orgName = await orgNameForMemberOp(me, pos[1]);
				if (!confirm) {
					const org = await readOrg(orgName);
					const next = org.members.find((m) => m.name === newChief);
					if (!next) {
						await respond(`[org] 成员「${newChief}」不在 org「${orgName}」中。`);
						return;
					}
					if (org.chiefName === newChief) {
						await respond(`[org] 「${newChief}」已经是负责人。`);
						return;
					}
					await respond(
						`[org] 确认把 org「${orgName}」负责人由 ${org.chiefName ?? '（未指定）'} 转给「${newChief}」？\n` +
							`原负责人将降为普通成员。\n` +
							`执行：/org transfer ${newChief} ${orgName} --confirm`,
					);
					return;
				}
				await transferChief(orgName, newChief);
				await respond(
					`[org] org「${orgName}」负责人已转给「${newChief}」，原负责人降为普通成员。`,
				);
				return;
			}
			case 'delete': {
				const orgName = rest[0];
				if (!orgName) {
					await respond('[org] 用法：/org delete <org名>（人类操作，删除前归档）');
					return;
				}
				const res = await removeOrg(orgName);
				await respond(
					res.removed
						? `[org] org「${orgName}」已删除，数据归档于 ${res.archivedTo}（可恢复）。`
						: `[org] org「${orgName}」不存在。`,
				);
				return;
			}
			case 'rename': {
				const [oldName, newName] = rest;
				if (!oldName || !newName) {
					await respond('[org] 用法：/org rename <旧公司名> <新公司名>');
					return;
				}
				try {
					const res = await renameOrg(oldName, newName);
					await notifyHuman(
						ctx,
						`[org] 公司「${res.from}」已改名为「${res.to}」（目录/任务账本/投影已迁移）。` +
							`其他成员进程建议重启以刷新公司名。`,
					);
				} catch (e) {
					await notifyHuman(ctx, `[org] ${e instanceof Error ? e.message : String(e)}`);
				}
				return;
			}
			case 'wake': {
				const { orgName, rest: wakeRest } = await pickOrg(me, rest);
				const target = wakeRest[0];
				if (!target) {
					await respond('[org] 用法：/org wake <成员名> [org名]');
					return;
				}
				// 结果面向人（ADR-0047 D1）：走通知通道，不塞进 LLM 上下文
				await notifyHuman(ctx, await wakeForCaller(orgName, target));
				return;
			}
			case 'abort':
			case 'interrupt': {
				const { orgName, rest: abortRest } = await pickOrg(me, rest);
				const target = abortRest[0];
				if (!target) {
					await respond(
						'[org] 用法：/org abort <成员名> [org名]（中断其当前轮；进程与会话保留）',
					);
					return;
				}
				// 命令面 = 人类操作台：不校验负责人（ADR-0053 D2）
				await notifyHuman(ctx, await interruptForCaller(orgName, target, 'human'));
				return;
			}
			case 'urgent': {
				const { orgName, rest: urgentRest } = await pickOrg(me, rest);
				const target = urgentRest[0];
				if (!target) {
					await respond(
						'[org] 用法：/org urgent <成员名> <内容|任务号> [--hard]\n' +
							'默认只**插话**（不中断其当前轮）；`--hard` 会先中断当前轮再投递。',
					);
					return;
				}
				const hard = urgentRest.includes('--hard');
				const body = urgentRest
					.slice(1)
					.filter((x) => x !== '--hard')
					.join(' ')
					.trim();
				if (!body) {
					await respond('[org] 请给出要插话的内容（或任务号）。');
					return;
				}
				// 命令面 = 人类操作台：不校验负责人（ADR-0041 D3、ADR-0055 D6「人类或该 org 负责人」）
				const mineName =
					me.orgs.find((o) => o.org.name === orgName)?.member.name ?? 'human';
				const msg = /^M-[a-z0-9]+$/i.test(body)
					? `【紧急】${mineName} 要求你优先处理任务 ${body}；若你正在做别的任务，请先说明当前进度再切换。`
					: `【紧急】${mineName} 插话：${body}`;
				const res = await preemptMember(orgName, target, msg, { hard, by: mineName });
				await notifyHuman(
					ctx,
					`[org] 抢占 ${target}（${hard ? '硬抢占' : '插话'}）：${res.message}`,
				);
				return;
			}
			case 'retry': {
				const { orgName, rest: retryRest } = await pickOrg(me, rest);
				const retryTaskId = retryRest[0];
				if (!retryTaskId) {
					await respond(
						'[org] 用法：/org retry <任务编号> [成员名]（把任务重新投递给该成员；已关闭任务需新开并引用）',
					);
					return;
				}
				const retryTask = await readTask(orgName, retryTaskId).catch(() => null);
				if (!retryTask) {
					await respond(`[org] 任务 ${retryTaskId} 不存在。`);
					return;
				}
				const wanted = retryRest[1];
				// 可重试 = 尚未交付的参与者（invited / claimed / returned）；
				// 已交付走「打回」，已叫停/取消走「改派」——不静默替用户决定。
				const retryTargets: { subId: string; agent: string }[] = [];
				for (const sub of retryTask.subTasks) {
					for (const a of sub.assignees) {
						if (wanted && a.agent !== wanted) continue;
						if (
							a.status === 'invited' ||
							a.status === 'claimed' ||
							a.status === 'returned'
						) {
							retryTargets.push({ subId: sub.id, agent: a.agent });
						}
					}
				}
				if (retryTargets.length === 0) {
					await respond(
						`[org] 任务 ${retryTaskId} 没有可重试的参与者（已交付的请用「打回」，已叫停/取消的请用「改派」）。`,
					);
					return;
				}
				const retryMe = me.orgs.find((o) => o.org.name === orgName)?.member.name ?? 'human';
				const retryLines: string[] = [];
				for (const tg of retryTargets) {
					const r = await retrySubTask(orgName, retryTaskId, tg.subId, tg.agent, {
						by: retryMe,
						note: '人类命令 /org retry',
					});
					retryLines.push(`${r.ok ? 'ok' : 'fail'} ${r.message}`);
				}
				await respond(`[org] 重试 ${retryTaskId}：\n${retryLines.join('\n')}`);
				return;
			}
			case 'health': {
				const { orgName } = await pickOrg(me, rest);
				const mine = me.orgs.find((o) => o.org.name === orgName);
				const findings = await collectOrgHealth(
					orgName,
					mine?.member.name ?? me.orgs[0]?.member.name ?? '',
				);
				healthByOrg.set(orgName, findings);
				await respond(renderHealthReport(orgName, findings));
				return;
			}
			case 'status':
			case 'fleet': {
				const { orgName } = await pickOrg(me, rest);
				await respond(await fleetText(orgName));
				return;
			}
			case 'tasks':
			case 'missions': {
				const { orgName } = await pickOrg(me, rest);
				await respond(await taskListText(orgName));
				return;
			}
			case 'my-tasks': {
				if (me.orgs.length === 0) {
					await respond('[org] 本目录未加入任何 org。');
					return;
				}
				const perOrg: string[] = [];
				for (const { org } of me.orgs) {
					const tasks = await listTasks(org.name);
					const mine = tasks.filter((t) =>
						agentInvolved(t, me.orgs.find((o) => o.org.name === org.name)!.member.name),
					);
					perOrg.push(
						`### ${org.name}\n${mine.length ? mine.map(taskOneLine).join('\n') : '（无相关任务）'}`,
					);
				}
				await respond(`## 我的任务\n${perOrg.join('\n\n')}`);
				return;
			}
			case 'reconcile': {
				const { orgName } = await pickOrg(me, rest);
				const res = await reconcileOrg(orgName);
				const head = `## org「${orgName}」对账完成\n- 补投影：${res.projected} 条`;
				const body = res.issues.length
					? `\n\n需处理（${res.issues.length}）：\n${res.issues.map((i) => `- [${i.agent}] ${i.message}`).join('\n')}`
					: '';
				await respond(head + body);
				return;
			}
			case 'dispatch': {
				const parsed = parseDispatchTokens(rest);
				let orgName: string;
				if (parsed.org) {
					if (!(await orgExists(parsed.org))) {
						await respond(`[org] org「${parsed.org}」不存在。`);
						return;
					}
					orgName = parsed.org;
				} else {
					orgName = (await pickOrg(me, [])).orgName;
				}
				const mine = me.orgs.find((o) => o.org.name === orgName);
				if (!mine) {
					await respond(`[org] 你在 org「${orgName}」中没有身份，不能派发。`);
					return;
				}
				if (!parsed.title) {
					await respond(
						'[org] 用法：/org dispatch <标题> --to <成员>:<描述> [--item <清单项>]… [--bg <背景>] [--due <时间>] [--org <org名>]',
					);
					return;
				}
				if (parsed.targets.length === 0) {
					await respond('[org] 至少需要一个 --to <成员>:<子任务描述>。');
					return;
				}
				const names = await memberNames(orgName);
				const unknown = parsed.targets.filter((t) => !names.includes(t.agent));
				if (unknown.length > 0) {
					await respond(
						`[org] 处理人「${unknown.map((t) => t.agent).join('、')}」不是 org「${orgName}」的成员（成员：${names.join('、')}）。`,
					);
					return;
				}
				try {
					const res = await dispatchTask({
						org: orgName,
						dispatcher: mine.member.name,
						dispatcherRole: mine.member.role,
						title: parsed.title,
						background: parsed.background,
						items: parsed.items,
						dueAt: parsed.dueAt ?? null,
						targets: parsed.targets.map((t) => ({
							agent: t.agent,
							description: t.description,
							dueAt: null,
						})),
					});
					const modeInfo = formatDeliveryModes(res.deliveries);
					await respond(
						`[org] 任务 ${res.task.id} 已创建并投递（${modeInfo}）。\n` +
							`${mine.member.role === 'chief' ? '你是负责人，任务单方生效。' : '你是普通成员派发，已发握手请求，处理人确认后生效。'}\n` +
							`详情：/org task ${res.task.id} ${orgName}`,
					);
				} catch (error) {
					await respond(
						`[org] 派发失败：${error instanceof Error ? error.message : String(error)}`,
					);
				}
				return;
			}
			case 'task':
			case 'show': {
				const taskId = rest[0];
				if (!taskId) {
					await respond('[org] 用法：/org task <任务号> [org名]');
					return;
				}
				const explicitOrg = rest[1];
				let found: { orgName: string; task: Task } | null = null;
				if (explicitOrg) {
					if (!(await orgExists(explicitOrg))) {
						await respond(`[org] org「${explicitOrg}」不存在。`);
						return;
					}
					const task = await readTask(explicitOrg, taskId);
					if (task) found = { orgName: explicitOrg, task };
				} else {
					for (const { org } of me.orgs) {
						const task = await readTask(org.name, taskId);
						if (task) {
							found = { orgName: org.name, task };
							break;
						}
					}
					if (!found) {
						for (const n of await listOrgNames()) {
							const task = await readTask(n, taskId);
							if (task) {
								found = { orgName: n, task };
								break;
							}
						}
					}
				}
				if (!found) {
					await respond(`[org] 任务 ${taskId} 不存在。`);
					return;
				}
				await respond(renderTaskDetail(found.orgName, found.task));
				return;
			}
			case 'settings': {
				const { orgName } = await pickOrg(me, rest);
				const org = await readOrg(orgName);
				await respond(orgSettingsText(orgName, org));
				return;
			}
			case 'set': {
				const { org: orgFlag, rest: kv } = extractOrgFlag(rest);
				const key = kv[0];
				const args = kv.slice(1);
				const valueText = args.join(' ').trim();
				if (!key) {
					await respond(
						'[org] 用法：/org set <键> <值…> [--org <org名>]\n键：auto-wake | background | policy | tags | member-tags | launch-args | profile | territory | tag-mode | route-mode | advisor-model | min-confidence',
					);
					return;
				}
				const applyOrg = async (
					fn: (orgName: string) => Promise<string>,
				): Promise<void> => {
					const orgName = await orgNameForCommand(me, orgFlag);
					const msg = await fn(orgName);
					await refreshOrgHealth(orgName);
					await respond(msg);
				};
				switch (key) {
					case 'auto-wake': {
						if (
							valueText !== 'on' &&
							valueText !== 'off' &&
							valueText !== 'true' &&
							valueText !== 'false'
						) {
							await respond('[org] 用法：/org set auto-wake on|off [--org <org名>]');
							return;
						}
						const enabled = valueText === 'on' || valueText === 'true';
						await applyOrg(async (orgName) => {
							await setAutoWake(orgName, enabled);
							return `[org] org「${orgName}」自动唤醒已${enabled ? '开启' : '关闭'}。`;
						});
						return;
					}
					case 'background': {
						if (!valueText) {
							await respond(
								'[org] 用法：/org set background <背景文本…|--clear> [--org <org名>]',
							);
							return;
						}
						const text = valueText === '--clear' ? '' : valueText;
						await applyOrg(async (orgName) => {
							await setBackground(orgName, text);
							return text
								? `[org] org「${orgName}」组织背景已更新（${text.length} 字）。`
								: `[org] org「${orgName}」组织背景已清除。`;
						});
						return;
					}
					case 'policy': {
						if (!valueText) {
							await respond(
								'[org] 用法：/org set policy <策略文本…|--clear> [--org <org名>]',
							);
							return;
						}
						const text = valueText === '--clear' ? '' : valueText;
						await applyOrg(async (orgName) => {
							await setChiefPolicy(orgName, text);
							return text
								? `[org] org「${orgName}」派活策略已更新（${text.length} 字）。`
								: `[org] org「${orgName}」派活策略已清除。`;
						});
						return;
					}
					case 'tags': {
						if (!valueText) {
							await respond(
								'[org] 用法：/org set tags <id:标签,...|--clear> [--org <org名>]',
							);
							return;
						}
						await applyOrg(async (orgName) => {
							const tags = parseTagListArg(valueText);
							await setAdvisorTags(orgName, tags.length > 0 ? tags : null);
							return tags.length > 0
								? `[org] org「${orgName}」标签词表已更新：${tags.map((t) => `${t.id}=${t.label}`).join('，')}`
								: `[org] org「${orgName}」标签词表已清空。`;
						});
						return;
					}
					case 'member-tags': {
						const memberName = args[0];
						if (!memberName) {
							await respond(
								'[org] 用法：/org set member-tags <成员> <id,...|--clear> [--org <org名>]',
							);
							return;
						}
						const raw = args.slice(1).join(' ').trim();
						if (!raw) {
							await respond(
								'[org] 用法：/org set member-tags <成员> <id,...|--clear> [--org <org名>]',
							);
							return;
						}
						const tags =
							raw === '--clear'
								? []
								: raw
										.split(/[,，]/)
										.map((s) => s.trim())
										.filter(Boolean);
						await applyOrg(async (orgName) => {
							await setMemberTags(orgName, memberName, tags);
							return tags.length > 0
								? `[org] 成员 ${memberName} 标签已更新：${tags.join(',')}`
								: `[org] 成员 ${memberName} 标签已清除。`;
						});
						return;
					}
					case 'launch-args': {
						const memberName = args[0];
						if (!memberName) {
							await respond(
								'[org] 用法：/org set launch-args <成员> <参数…|--clear> [--org <org名>]',
							);
							return;
						}
						const raw = args.slice(1).join(' ').trim();
						if (!raw) {
							await respond(
								'[org] 用法：/org set launch-args <成员> <参数…|--clear> [--org <org名>]',
							);
							return;
						}
						const launchArgs = raw === '--clear' ? '' : raw;
						await applyOrg(async (orgName) => {
							const member = await setMemberLaunchArgs(
								orgName,
								memberName,
								launchArgs,
							);
							return `[org] 成员 ${member.name} 启动参数已更新：${member.launchArgs ?? '（无）'}`;
						});
						return;
					}
					case 'profile':
					case 'territory': {
						const memberName = args[0];
						if (!memberName) {
							await respond(
								`[org] 用法：/org set ${key} <成员> <值…|--clear> [--org <org名>]`,
							);
							return;
						}
						const raw = args.slice(1).join(' ').trim();
						if (!raw) {
							await respond(
								`[org] 用法：/org set ${key} <成员> <值…|--clear> [--org <org名>]`,
							);
							return;
						}
						await applyOrg(async (orgName) => {
							const org = await readOrg(orgName);
							const member = org.members.find((m) => m.name === memberName);
							if (!member) {
								throw new Error(`成员「${memberName}」不在 org「${orgName}」中。`);
							}
							if (key === 'profile') {
								const description = raw === '--clear' ? '' : raw;
								await writeMemberProfile(member.dir, { description });
							} else {
								const dirs =
									!raw || raw === '--clear'
										? []
										: raw
												.split(/[,，]/)
												.map((s) => s.trim())
												.filter(Boolean);
								const bad = dirs.filter((d) => !d.startsWith('/'));
								if (bad.length > 0) {
									throw new Error(`领地只收绝对路径（收到：${bad.join('、')}）`);
								}
								await writeMemberProfile(member.dir, { territory: dirs });
							}
							const fresh = await loadManifest(member.dir);
							if (fresh) await refreshMemberManifest(orgName, member.dir, fresh);
							return key === 'profile'
								? `[org] 成员 ${memberName} 简介已${raw === '--clear' ? '清除' : '更新'}。`
								: `[org] 成员 ${memberName} 领地已${raw === '--clear' ? '清除' : '更新'}。`;
						});
						return;
					}
					case 'tag-mode':
					case 'route-mode': {
						const mode = valueText as 'off' | 'observe' | 'remind';
						if (!['off', 'observe', 'remind'].includes(mode)) {
							await respond(`[org] 用法：/org set ${key} off|observe|remind`);
							return;
						}
						saveDispatchAdvisorConfig(
							key === 'tag-mode' ? { tagClassify: mode } : { memberRoute: mode },
						);
						await refreshOwnOrgHealth();
						await respond(
							`[org] 派活顾问「${key === 'tag-mode' ? '标签档位' : '成员路由'}」已设为 ${mode}。`,
						);
						return;
					}
					case 'advisor-model': {
						if (valueText === '') {
							await respond(
								'[org] 用法：/org set advisor-model <provider> <id> | --clear',
							);
							return;
						}
						if (valueText === '--clear') {
							saveDispatchAdvisorConfig({ provider: null, id: null });
							await refreshOwnOrgHealth();
							await respond('[org] 判定模型已清除（零调用）。');
							return;
						}
						const [provider, id] = valueText.split(/\s+/);
						if (!provider || !id) {
							await respond(
								'[org] 用法：/org set advisor-model <provider> <id> | --clear',
							);
							return;
						}
						saveDispatchAdvisorConfig({ provider, id });
						await refreshOwnOrgHealth();
						await respond(`[org] 判定模型已设为 ${provider}/${id}。`);
						return;
					}
					case 'min-confidence': {
						if (!valueText) {
							await respond('[org] 用法：/org set min-confidence <0–1>');
							return;
						}
						const n = Number(valueText);
						if (!Number.isFinite(n) || n < 0 || n > 1) {
							await respond('[org] 用法：/org set min-confidence <0–1>');
							return;
						}
						saveDispatchAdvisorConfig({ minConfidence: n });
						await refreshOwnOrgHealth();
						await respond(`[org] 派活顾问最低置信度已设为 ${n}。`);
						return;
					}
					default: {
						await respond(
							`[org] 未知设置键「${key}」。可用键：auto-wake | background | policy | tags | member-tags | launch-args | profile | territory | tag-mode | route-mode | advisor-model | min-confidence`,
						);
						return;
					}
				}
				return;
			}
			case 'accept':
			case 'reject':
			case 'claim':
			case 'report':
			case 'approve':
			case 'return':
			case 'cancel':
			case 'consent-cancel':
			case 'reassign': {
				// 需显式任务编号，先在所属 org 里找到该任务（跨 org 查找）
				const taskId = rest[0];
				if (!taskId) {
					await respond(`[org] 用法见 /org help（命令 ${sub} 需任务编号）。`);
					return;
				}
				// 跨所属 org 找任务
				let found: { task: Task; orgName: string } | null = null;
				for (const { org } of me.orgs) {
					const t = await readTask(org.name, taskId);
					if (t) {
						found = { task: t, orgName: org.name };
						break;
					}
				}
				if (!found) {
					await respond(`[org] 任务 ${taskId} 不存在（或不在你所属的 org）。`);
					return;
				}
				const { task, orgName } = found;
				const memberName = me.orgs.find((o) => o.org.name === orgName)!.member.name;
				const msg = await handleTaskOp(sub, orgName, task, memberName, rest.slice(1));
				if (
					[
						'accept',
						'reject',
						'claim',
						'report',
						'approve',
						'return',
						'cancel',
						'consent-cancel',
						'reassign',
					].includes(sub)
				) {
					void projectTask(orgName, task.id).catch((e) =>
						log.warn('投影失败', { err: e, task: task.id }),
					);
				}
				// 惰性催办（ADR-0039 D）：每次 org 操作后重查未决握手（无则不打扰）
				void remindPendingHandshakes(orgName, memberName);
				await respond(msg);
				return;
			}
			default: {
				await respond(`[org] 未知子命令「${sub}」。\n${HELP}`);
			}
		}
	}

	// ── 任务操作（命令与工具共用）────────────────────────────────────────────
	async function handleTaskOp(
		op: string,
		orgName: string,
		task: Task,
		meName: string,
		rest: string[],
	): Promise<string> {
		switch (op) {
			case 'accept': {
				const subId = rest[0] ?? firstSubOf(task, meName);
				const sub = findSub(task, meName, subId);
				if (!sub) return `[org] 找不到你负责的子任务（任务 ${task.id}）。`;
				const assignee = sub.assignees.find((a) => a.agent === meName);
				if (!assignee) return `[org] 你不是该子任务的处理人。`;
				if (task.dispatcherRole === 'chief') {
					return `[org] 该任务由负责人单方派发，无需确认；直接 /org claim ${task.id} ${sub.id} 开工即可。`;
				}
				if (assignee.status !== 'invited') {
					return `[org] 该子任务已处理（${assignee.status}），不能重复确认。`;
				}
				// 一次只做一件（ADR-0055 `D1`）：执行槽被**别的任务**占着就拒绝接手，而不是并发两件
				// 先清掉"任务已被取消/叫停/改派"却仍占着的失效槽，否则该成员会被永久挡住（ADR-0055 `D2`）
				await releaseStaleSlotFor(orgName, meName);
				const slotRes = await claimSlot(orgName, meName, {
					taskId: task.id,
					subTaskId: sub.id,
				});
				if (!slotRes.ok) {
					return `[org] 你手上还有 ${slotRes.holder.taskId}${slotRes.holder.subTaskId ? `/${slotRes.holder.subTaskId}` : ''} 在执行（一次只做一件）。先交付或说明后再接手。`;
				}
				transitionAssignee(assignee, 'claimed', meName, { note: 'handshake accept' });
				task.history.push({ at: nowIso(), event: 'accepted', by: meName });
				refreshTaskStatus(task); // 聚合状态（in_progress）必须落盘，否则看板/简报显示 todo
				await saveTask(task);
				return `[org] 你已同意接手 ${task.id} 子任务 ${sub.id}，状态：进行中。完成后 /org report ${task.id} ${sub.id} <摘要>。`;
			}
			case 'reject': {
				// 启发式：rest[0] 仅当是该任务真实存在的子任务号时才消费；否则整段视为原因（缺省回退名下子任务）
				const explicitSub = rest[0]?.trim() || '';
				const hasSub =
					explicitSub !== '' && task.subTasks.some((s) => s.id === explicitSub);
				const subId = hasSub ? explicitSub : (firstSubOf(task, meName) ?? '');
				const reason = (hasSub ? rest.slice(1) : rest).join(' ').trim();
				if (!reason)
					return `[org] 拒绝必须带原因：/org reject ${task.id} ${subId} <原因>。`;
				const sub = findSub(task, meName, subId);
				const assignee = sub?.assignees.find((a) => a.agent === meName);
				if (!sub || !assignee) return '[org] 你不是该子任务的处理人。';
				if (task.dispatcherRole === 'chief') {
					return `[org] 负责人派发的任务不可拒接（组织规则）。如确有困难请向负责人说明。`;
				}
				transitionAssignee(assignee, 'rejected', meName, { note: reason });
				task.history.push({ at: nowIso(), event: 'rejected', by: meName, note: reason });
				refreshTaskStatus(task); // 拒接后可能已无人未决 → 聚合状态需回落
				await saveTask(task);
				await notifyDispatcher(
					orgName,
					task,
					`处理人 ${meName} 拒绝了子任务 ${sub.id}：${reason}`,
					meName,
				);
				return `[org] 你已拒绝 ${task.id} 子任务 ${sub.id}（原因已记录）。该子任务将交回派发人处理。`;
			}
			case 'claim': {
				const subId = rest[0] ?? firstSubOf(task, meName);
				const sub = findSub(task, meName, subId);
				const assignee = sub?.assignees.find((a) => a.agent === meName);
				if (!sub || !assignee) return '[org] 你不是该子任务的处理人。';
				if (assignee.status !== 'invited' && assignee.status !== 'returned') {
					return `[org] 当前状态（${assignee.status}）不能领取。`;
				}
				// 执行槽（ADR-0055 `D1`/`D2`）：同一时刻只做一件
				// 先清掉"任务已被取消/叫停/改派/已交付"却仍占着的失效槽：与 `accept` 同口径，
				// 否则领取要等巡检下一拍（≤4s）才放行，且槽的持有者若已换代就永久挡住（ADR-0055 `D2`）
				await releaseStaleSlotFor(orgName, meName);
				const slotRes = await claimSlot(orgName, meName, {
					taskId: task.id,
					subTaskId: sub.id,
				});
				if (!slotRes.ok) {
					return `[org] 你手上还有 ${slotRes.holder.taskId}${slotRes.holder.subTaskId ? `/${slotRes.holder.subTaskId}` : ''} 在执行（一次只做一件）。先交付或说明后再领取。`;
				}
				transitionAssignee(assignee, 'claimed', meName);
				task.history.push({ at: nowIso(), event: 'claimed', by: meName });
				refreshTaskStatus(task); // 领取即 in_progress（此前从未落盘 → 看板一直显示 todo）
				await saveTask(task);
				return `[org] 你已领取 ${task.id} 子任务 ${sub.id}，开始执行。`;
			}
			case 'report': {
				// 启发式同 reject：rest[0] 仅当是真实子任务号才消费；否则并入正文（摘要）
				const explicitSub = rest[0]?.trim() || '';
				const hasSub =
					explicitSub !== '' && task.subTasks.some((s) => s.id === explicitSub);
				const subId = hasSub ? explicitSub : (firstSubOf(task, meName) ?? '');
				const args = hasSub ? rest.slice(1) : rest;
				const fileFlags: string[] = [];
				const cleanArgs: string[] = [];
				for (let i = 0; i < args.length; i++) {
					if (args[i] === '--file') {
						fileFlags.push(args[i + 1] ?? '');
						i++;
					} else {
						cleanArgs.push(args[i]);
					}
				}
				const summary = cleanArgs.join(' ').trim();
				if (!summary) {
					return `[org] 交付需带结果摘要：/org report ${task.id} ${subId} <摘要> [--file 路径[:行]]`;
				}
				const sub = findSub(task, meName, subId);
				const assignee = sub?.assignees.find((a) => a.agent === meName);
				if (!sub || !assignee) return '[org] 你不是该子任务的处理人。';
				if (assignee.status === 'delivered' && assignee.deliveries.length > 0) {
					return `[org] 该子任务已交付过（幂等保护）。如需补充请等待派发人打回。`;
				}
				assignee.deliveries.push({
					at: nowIso(),
					by: meName,
					summary,
					files: fileFlags.map((f) => {
						const idx = f.lastIndexOf(':');
						if (idx > 0 && /^\d+(-?\d+)?$/.test(f.slice(idx + 1))) {
							return { path: f.slice(0, idx), lines: f.slice(idx + 1) };
						}
						return { path: f };
					}),
				});
				assignee.status = 'delivered';
				task.history.push({ at: nowIso(), event: 'delivered', by: meName, note: summary });
				refreshTaskStatus(task); // 全部交付齐 → waiting_accept（待验收）
				// 交付即释放执行槽（ADR-0055 `D2`）：否则后续任务会被"幽灵占用"挡住
				const slotNow = await readSlot(orgName, meName);
				if (slotNow && slotNow.taskId === task.id && slotNow.pid === process.pid) {
					await releaseSlot(orgName, meName, slotNow.token);
				}
				await saveTask(task);
				// 每次交付都通知派发人
				await notifyDispatcher(
					orgName,
					task,
					`处理人 ${meName} 已交付子任务 ${subId}：\n${summary}${fileFlags.length ? `\n产出：${fileFlags.join(', ')}` : ''}`,
					meName,
				);
				const allClear = !task.subTasks.some((s) =>
					s.assignees.some((a) => ['invited', 'claimed', 'returned'].includes(a.status)),
				);
				const extra = allClear ? '\n该任务全部子任务已交付，可整体验收。' : '';
				return `[org] 交付已记录（任务 ${task.id} 子任务 ${subId}）。${extra}`;
			}
			case 'approve': {
				if (task.dispatcher !== meName) {
					return `[org] 只有派发人 ${task.dispatcher} 能验收通过。`;
				}
				try {
					const note = rest.join(' ');
					// 情形 B 采纳：先叫停未交付参与者，再整体验收关闭（attest 要求 waiting_accept）
					const { stopped } = approveWithAdoption(task, meName, note || undefined);
					await saveTask(task);
					for (const agent of stopped) {
						await deliverMessage(
							orgName,
							agent,
							`[org] 任务 ${task.id} 已完成（采纳了更早的交付），你无需继续。感谢付出。`,
							{ sender: meName },
						);
					}
					return `[org] 任务 ${task.id} 验收通过并关闭（铁终态）。${stopped.length ? `已通知 ${stopped.length} 位未采纳参与者无需继续。` : ''}`;
				} catch (error) {
					return `[org] 验收失败：${error instanceof Error ? error.message : String(error)}`;
				}
			}
			case 'return': {
				if (task.dispatcher !== meName) {
					return `[org] 只有派发人 ${task.dispatcher} 能打回。`;
				}
				const note = rest.join(' ').trim();
				if (!note)
					return `[org] 打回需带原因（点明返工哪些点）：/org return ${task.id} <原因>`;
				try {
					await attestTask(task, meName, 'rejected', note);
					await saveTask(task);
					return `[org] 任务 ${task.id} 已打回（返工轮次 ${task.acceptance?.round ?? 1}）。对应处理人已回到返工状态。`;
				} catch (error) {
					return `[org] 打回失败：${error instanceof Error ? error.message : String(error)}`;
				}
			}
			case 'cancel': {
				if (task.dispatcher !== meName) {
					return `[org] 只有派发人 ${task.dispatcher} 能取消任务。`;
				}
				const note = rest.join(' ').trim();
				const res = await cancelTaskByDispatcher(
					orgName,
					task.id,
					meName,
					note || undefined,
				);
				if (!res.ok && res.needConsent) {
					return `[org] ${res.message} 可先与处理人沟通，处理人同意后 /org consent-cancel ${task.id}。`;
				}
				return `[org] ${res.message}`;
			}
			case 'consent-cancel': {
				const res = await consentCancel(orgName, task.id, meName);
				return `[org] ${res.message}`;
			}
			case 'reassign': {
				const subId = rest[0];
				const agent = rest[1];
				if (!subId || !agent) {
					return `[org] 用法：/org reassign <任务号> <子任务号> <agent> [--replace]`;
				}
				const replace = rest.includes('--replace');
				if (task.dispatcher !== meName) return '[org] 只有派发人能改派。';
				const res = await reassignSubTask(orgName, task.id, subId, meName, agent, {
					replace,
				});
				if (res.ok) {
					const subT = task.subTasks.find((s) => s.id === subId);
					if (subT) {
						void deliverMessage(
							orgName,
							agent,
							`[org:task] ${meName} 改派给你一个子任务：\n任务 ${task.id}：${task.title}\n你负责的子任务 ${subId}：${subT.description}`,
							{ sender: meName },
						).catch((e) => log.warn('reassign deliver fail', { err: e }));
					}
				}
				return `[org] ${res.message}`;
			}
			default:
				return `[org] 未知操作 ${op}`;
		}
	}

	function firstSubOf(task: Task, meName: string): string | undefined {
		const s = task.subTasks.find((x) => x.assignees.some((a) => a.agent === meName));
		return s?.id;
	}
	function findSub(task: Task, meName: string, subId?: string) {
		if (subId) return task.subTasks.find((s) => s.id === subId);
		return task.subTasks.find((s) => s.assignees.some((a) => a.agent === meName));
	}

	/** 交付/拒绝等事件通知派发人（在线优先，离线 inbox） */
	async function notifyDispatcher(
		orgName: string,
		task: Task,
		content: string,
		/** 报告人（成员名）—— 投递时作为发送者头，使派发人可归因（ADR-0044 D2） */
		sender?: string,
	): Promise<void> {
		const org = await readOrg(orgName);
		const dispatcher = org.members.find((m) => m.name === task.dispatcher);
		if (!dispatcher) return;
		void deliverMessage(
			orgName,
			dispatcher.name,
			`[org:report] 任务 ${task.id} 动态：\n${content}`,
			{ sender },
		).catch((e) => log.warn('notify dispatcher fail', { err: e }));
	}

	pi.registerCommand('org', {
		description:
			'agent 组织（目录绑定）：orgs/create/join/leave/delete、wake 显式唤醒、status/tasks/my-tasks 视图、accept/reject/claim/report 处理人操作、approve/return/cancel/reassign 派发人操作',
		handler: async (args: string, ctx) => {
			const argv = (args ?? '').trim().split(/\s+/).filter(Boolean);
			const sub = argv[0] ?? '';
			const rest = argv.slice(1);
			try {
				await handleOrgCommand(sub, rest, ctx);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				log.warn('/org 命令失败', { sub, error: msg });
				await respond(`[org] 命令失败：${msg}`);
			}
		},
	});

	// ── 工具（仅在岗注册；ADR-0041 D2）───────────────────────────────────────
	function registerOrgTools(): void {
		pi.registerTool({
			name: 'dispatch_task',
			label: '派发任务给子领域 agent（组织）',
			description: DISPATCH_TASK_DESC,
			parameters: Type.Object({
				org: Type.String({ description: 'org 名（先 /org orgs 查看）' }),
				title: Type.String({ description: '任务标题' }),
				background: Type.String({ description: '概要背景（为什么做这件事）' }),
				items: Type.Array(Type.String({ description: '逐点任务清单' })),
				dueAt: Type.Optional(
					Type.String({ description: '任务级期望完成时间（ISO 时间，可空）' }),
				),
				targets: Type.Array(
					Type.Object({
						agent: Type.String({ description: '处理人 agent 名（org 成员）' }),
						description: Type.String({ description: '该处理人负责的子任务内容' }),
						dueAt: Type.Optional(
							Type.String({
								description: '子任务级期望完成时间（可空，继承任务级）',
							}),
						),
					}),
					{ description: '处理人列表（每人一个子任务）' },
				),
			}),
			async execute(
				_toolCallId,
				params: {
					org: string;
					title: string;
					background: string;
					items: string[];
					dueAt?: string;
					targets: { agent: string; description: string; dueAt?: string }[];
				},
			) {
				const me = await resolveSelf();
				if (me.orgs.length === 0) {
					return textResult('[org] 本目录未加入任何 org，不能派发。', {});
				}
				const member = me.orgs.find((o) => o.org.name === params.org)?.member;
				if (!member) {
					return textResult(`[org] 你在 org「${params.org}」中没有身份。`, {});
				}
				if (member.role !== 'chief') {
					const isMemberOfOrg = me.orgs.some((o) => o.org.name === params.org);
					if (!isMemberOfOrg)
						return textResult(`[org] org「${params.org}」不存在或你不是成员。`, {});
				}
				// 校验目标都是 org 成员
				const names = await memberNames(params.org);
				for (const t of params.targets) {
					if (!names.includes(t.agent)) {
						return textResult(
							`[org] 处理人「${t.agent}」不是 org「${params.org}」的成员（成员：${names.join('、')}）。`,
							{},
						);
					}
				}
				try {
					const res = await dispatchTask({
						org: params.org,
						dispatcher: member.name,
						dispatcherRole: member.role,
						title: params.title,
						background: params.background,
						items: params.items,
						dueAt: params.dueAt ?? null,
						targets: params.targets.map((t) => ({
							agent: t.agent,
							description: t.description,
							dueAt: t.dueAt ?? null,
						})),
					});
					const modeInfo = formatDeliveryModes(res.deliveries);
					return textResult(
						`[org] 任务 ${res.task.id} 已创建并投递（${modeInfo}）。\n` +
							`${member.role === 'chief' ? '你是负责人，任务单方生效。' : '你是普通成员派发，已发握手请求，处理人确认后生效。'}\n` +
							`进度查看：/org tasks ${params.org}`,
						{ taskId: res.task.id, deliveries: res.deliveries },
					);
				} catch (error) {
					return textResult(
						`[org] 派发失败：${error instanceof Error ? error.message : String(error)}`,
						{},
					);
				}
			},
		});

		async function meOrgNames(): Promise<string[]> {
			const me = await resolveSelf();
			return me.orgs.map((o) => o.org.name);
		}

		pi.registerTool({
			name: 'org_wake',
			label: '唤醒睡眠成员',
			description:
				'把一个睡眠成员叫起来（在其注册目录启动在岗进程）。幂等、不改组织数据、不产生任务——' +
				'与派活分离（只需叫醒、不必建任务时用它）。受「自动唤醒」门禁：该组织关闭时会被**明确拒绝**' +
				'并给出出路（不会静默跳过）。仅该 org 负责人可调用。',
			parameters: Type.Object({
				member: Type.String({ description: '要唤醒的成员名' }),
				org: Type.Optional(Type.String({ description: 'org 名（缺省你所属唯一 org）' })),
			}),
			async execute(_toolCallId, params: { member: string; org?: string }) {
				const orgs = await meOrgNames();
				const orgName = params.org ?? (orgs.length === 1 ? orgs[0] : null);
				if (!orgName) {
					return textResult(
						`[org] 请指定 org（你所属：${orgs.join('、') || '无'}）。`,
						{},
					);
				}
				return textResult(await wakeForCaller(orgName, params.member), { org: orgName });
			},
		});

		pi.registerTool({
			name: 'org_abort',
			label: '中断成员当前轮',
			description:
				'中断某个在岗成员**当前正在跑的这一轮**（相当于在它终端按 ESC）：进程、会话与记忆都保留，' +
				'随后可以继续派活、重试或换人。不唤醒、不杀进程、不改组织数据。' +
				'仅该 org 负责人可调用；成员不在岗、或它的控制通道不支持中断（进程版本旧）时会**据实拒绝**并说明原因，' +
				'绝不假装成功。',
			parameters: Type.Object({
				member: Type.String({ description: '要中断的成员名' }),
				org: Type.Optional(Type.String({ description: 'org 名（缺省你所属唯一 org）' })),
			}),
			async execute(_toolCallId, params: { member: string; org?: string }) {
				const orgs = await meOrgNames();
				const orgName = params.org ?? (orgs.length === 1 ? orgs[0] : null);
				if (!orgName) {
					return textResult(
						`[org] 请指定 org（你所属：${orgs.join('、') || '无'}）。`,
						{},
					);
				}
				return textResult(await interruptForCaller(orgName, params.member, 'agent'), {
					org: orgName,
				});
			},
		});

		pi.registerTool({
			name: 'org_urgent',
			label: '把紧急事项插给在岗成员',
			description:
				'在成员**正在干活**时把紧急事项推给它：默认只插话（`steer`：当前工具调用结束后、下一次模型调用前插入，' +
				'不打断它这一轮、不丢进度）；`hard: true` 先中断其当前轮再投递（仅当方向已错、继续跑就是浪费时用）。' +
				'仅该 org 负责人可调用；不在岗、或进程版本旧不支持中断时**据实回报**。',
			parameters: Type.Object({
				member: Type.String({ description: '目标成员名' }),
				message: Type.String({ description: '要插进去的话（也可只给任务号）' }),
				hard: Type.Optional(
					Type.Boolean({ description: 'true = 先中断其当前轮再投递（默认只插话）' }),
				),
				org: Type.Optional(Type.String({ description: 'org 名（缺省你所属唯一 org）' })),
			}),
			async execute(
				_t: never,
				p: { member: string; message: string; hard?: boolean; org?: string },
			) {
				const orgs = await meOrgNames();
				const orgName = p.org ?? (orgs.length === 1 ? orgs[0] : null);
				if (!orgName) {
					return textResult(
						`[org] 请指定 org（你所属：${orgs.join('、') || '无'}）。`,
						{},
					);
				}
				const me = await resolveSelf();
				const mine = me.orgs.find((o) => o.org.name === orgName);
				if (!mine) return textResult(`[org] 你不在 org「${orgName}」中。`, {});
				const file = await readOrg(orgName).catch(() => null);
				// fail-closed：读不到组织就无从证明调用者是负责人 → 拒绝（与 interruptForCaller 同口径）
				if (!file) {
					return textResult(
						`[org] 组织「${orgName}」不存在或读取失败，无法校验抢占权限。`,
						{},
					);
				}
				if (file.chiefName !== mine.member.name) {
					return textResult(
						`[org] 未抢占 ${p.member}：抢占权限限本 org 负责人（本组织负责人是 ${file.chiefName}）。`,
						{},
					);
				}
				const res = await preemptMember(orgName, p.member, p.message, {
					hard: p.hard === true,
					by: mine.member.name,
				});
				const extra = res.taskId
					? `（其当前任务：${res.taskId}${res.subTaskId ? `/${res.subTaskId}` : ''}）`
					: '';
				return textResult(`[org] ${res.message}${extra}`, { ...res });
			},
		});

		pi.registerTool({
			name: 'org_fleet',
			label: '查看组织成员与在岗状态',
			description: ORG_FLEET_DESC,
			parameters: Type.Object({
				org: Type.Optional(Type.String({ description: 'org 名（缺省你所属唯一 org）' })),
			}),
			async execute(_toolCallId, params: { org?: string }) {
				const orgs = await meOrgNames();
				const orgName = params.org ?? (orgs.length === 1 ? orgs[0] : null);
				if (!orgName) {
					return textResult(
						`[org] 请指定 org（你所属：${orgs.join('、') || '无'}）。`,
						{},
					);
				}
				try {
					return textResult(await fleetText(orgName), { org: orgName });
				} catch (error) {
					return textResult(
						`[org] ${error instanceof Error ? error.message : String(error)}`,
						{},
					);
				}
			},
		});

		pi.registerTool({
			name: 'org_my_tasks',
			label: '查看与我相关的任务',
			description:
				'列出我在各 org 作为处理人（待确认/进行中/待交付/返工）与作为派发人的任务。',
			parameters: Type.Object({}),
			async execute() {
				const me = await resolveSelf();
				if (me.orgs.length === 0) return textResult('[org] 本目录未加入任何 org。', {});
				const out: string[] = [];
				for (const { org, member } of me.orgs) {
					const tasks = await listTasks(org.name);
					const relevant = tasks.filter(
						(t) => t.status !== 'closed' && agentInvolved(t, member.name),
					);
					const lines = relevant.map(taskOneLine);
					out.push(
						`### org「${org.name}」\n${lines.length ? lines.join('\n') : '（无未关闭相关任务）'}`,
					);
				}
				return textResult(out.join('\n\n'), {});
			},
		});

		// 处理人侧快捷工具：把 /org op 参数转成 handleTaskOp 调用
		async function taskOpTool(
			op: string,
			taskId: string,
			rest: string[],
		): Promise<ReturnType<typeof textResult>> {
			const me = await resolveSelf();
			if (me.orgs.length === 0) return textResult('[org] 本目录未加入任何 org。', {});
			for (const { org, member } of me.orgs) {
				const task = await readTask(org.name, taskId);
				if (task) {
					const msg = await handleTaskOp(op, org.name, task, member.name, rest);
					// 惰性催办（ADR-0039 D）：工具面 org 操作后同样重查未决握手
					void remindPendingHandshakes(org.name, member.name);
					return textResult(msg, { taskId });
				}
			}
			return textResult(`[org] 任务 ${taskId} 不存在（不在你所属 org）。`, {});
		}

		pi.registerTool({
			name: 'org_accept',
			label: '同意接手派发的任务（握手）',
			description: '非负责人派发来的任务需你确认后才生效：同意接手一个子任务。',
			parameters: Type.Object({
				taskId: Type.String({ description: '任务编号' }),
				subTaskId: Type.Optional(
					Type.String({ description: '子任务编号（缺省你名下的那个）' }),
				),
			}),
			async execute(_t: never, p: { taskId: string; subTaskId?: string }) {
				return taskOpTool('accept', p.taskId, p.subTaskId ? [p.subTaskId] : []);
			},
		});
		pi.registerTool({
			name: 'org_reject',
			label: '拒绝派发的任务（握手，带原因）',
			description: '非负责人派发的任务可拒绝（负责人派发不可拒）。拒绝必须带原因。',
			parameters: Type.Object({
				taskId: Type.String({ description: '任务编号' }),
				subTaskId: Type.Optional(Type.String({ description: '子任务编号' })),
				reason: Type.String({ description: '拒绝原因' }),
			}),
			async execute(_t: never, p: { taskId: string; subTaskId?: string; reason: string }) {
				// subTaskId 缺省时保留空串占位 → rest[0] 为空 → handleTaskOp 内 fallback 到你名下的子任务
				// （若直接省略，reason 会落进 rest[0] 被当成子任务号，reason 必现为空）
				return taskOpTool('reject', p.taskId, [p.subTaskId ?? '', p.reason]);
			},
		});
		pi.registerTool({
			name: 'org_claim',
			label: '领取任务开始执行',
			description: '领取指派给你的子任务（负责人派发直接开工；握手任务需先 accept）。',
			parameters: Type.Object({
				taskId: Type.String({ description: '任务编号' }),
				subTaskId: Type.Optional(
					Type.String({ description: '子任务编号（缺省你名下的那个）' }),
				),
			}),
			async execute(_t: never, p: { taskId: string; subTaskId?: string }) {
				return taskOpTool('claim', p.taskId, p.subTaskId ? [p.subTaskId] : []);
			},
		});
		pi.registerTool({
			name: 'org_report',
			label: '交付任务（回传结果）',
			description: ORG_REPORT_DESC,
			parameters: Type.Object({
				taskId: Type.String({ description: '任务编号' }),
				subTaskId: Type.Optional(
					Type.String({ description: '子任务编号（缺省你名下的那个）' }),
				),
				summary: Type.String({ description: '结果摘要（做了什么、结果如何）' }),
				files: Type.Optional(
					Type.Array(
						Type.String({ description: '产出文件路径（可带 :行号 说明具体位置）' }),
					),
				),
			}),
			async execute(
				_t: never,
				p: { taskId: string; subTaskId?: string; summary: string; files?: string[] },
			) {
				// subTaskId 缺省时保留空串占位（不能 filter 掉）：空 rest[0] 触发 handleTaskOp 内
				// fallback 到你名下的子任务；若省略则 summary 落进 rest[0] 被当成子任务号 → 摘要必现为空
				const rest: string[] = [p.subTaskId ?? '', p.summary];
				for (const f of p.files ?? []) rest.push('--file', f);
				return taskOpTool('report', p.taskId, rest);
			},
		});
		pi.registerTool({
			name: 'org_review',
			label: '验收 / 打回任务（派发人）',
			description: ORG_REVIEW_DESC,
			parameters: Type.Object({
				taskId: Type.String({ description: '任务编号' }),
				result: Type.Union([Type.Literal('accepted'), Type.Literal('rejected')], {
					description: 'accepted=验收通过并关闭；rejected=打回返工',
				}),
				note: Type.Optional(Type.String({ description: '验收说明 / 打回原因' })),
			}),
			async execute(
				_t: never,
				p: { taskId: string; result: 'accepted' | 'rejected'; note?: string },
			) {
				return taskOpTool(
					p.result === 'accepted' ? 'approve' : 'return',
					p.taskId,
					p.note ? [p.note] : [],
				);
			},
		});
	}
}
