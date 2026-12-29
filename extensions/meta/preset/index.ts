/**
 * Preset Extension
 *
 * Allows defining named presets that configure model, thinking level, tools,
 * and system prompt instructions. Presets are defined in JSON config files
 * and can be activated via CLI flag, /preset command, or the selector panel.
 *
 * Config sources (merged by priority: session > project > user, using @zenone/pi-config standard):
 * - session (in-memory only, created via TUI panel; not persisted, cleared on session_shutdown)
 * - ~/.pi/agent/extensions-data/preset/config.json (user global)
 * - <cwd>/.pi/extensions-data/preset/config.json (project-local)
 *
 * There are no built-in default presets — with no config.json, the preset list
 * is empty (ADR-0032).
 *
 * Example config.json:
 * ```json
 * {
 *   "plan": {
 *     "provider": "openai-codex",
 *     "model": "gpt-5.2-codex",
 *     ...
 *   },
 *   "implement": {
 *     "provider": "anthropic",
 *     ...
 *   }
 * }
 * ```
 *
 * Usage:
 * - `pi --preset plan` - start with plan preset
 * - `/preset` - show selector to switch presets mid-session
 * - `/preset implement` - switch to implement preset directly
 * - `alt+. p` - open preset selector panel (fallback: Ctrl+Shift+P)
 *
 * CLI flags always override preset values.
 */

import type { Api, Model } from '@earendil-works/pi-ai/compat';
import {
	type ChainResult,
	type PolicyFileResult,
	type PresetPolicy,
	type ResolveChainOptions,
	chainDisabledByEnv,
	diffAgainstBaseline,
	readChain,
	resolveChain,
} from './chain.js';
import {
	type ExtensionAPI,
	type ExtensionContext,
	DynamicBorder,
	ExtensionInputComponent,
	type Theme,
} from '@earendil-works/pi-coding-agent';
import {
	bottomBorder,
	listThemeWithoutEnglishHint,
	makeThemeColors,
	TitleBar,
	topBorder,
	type StyleFn,
} from '@zenone/pi-tui-helpers';
import { createLogger } from '@zenone/pi-logger';
import {
	type Component,
	Container,
	Key,
	matchesKey,
	type SettingItem,
	SettingsList,
	Text,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { readJsonFile, writeJsonAtomic } from '@zenone/pi-config';
import { createStateStore } from '@zenone/pi-state';
import { showConfirm, showSelect } from '@zenone/pi-selector';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import {
	setPresetSourceProvider,
	currentPresetSource,
	pickChainLayerPath,
	presetCommands,
	renderModeHelpText,
	renderPresetHelpText,
	type PresetSourceKind,
} from './command-help.js';
import { existsSync } from 'node:fs';
// 子模块：工具/技能/命令/prompt 控制（作为 preset 的基础能力，统一注册命令）
import toolsExtension from './tools.js';
import skillsExtension from './skills.js';
import commandsExtension from './commands.js';
import promptEditorExtension from './prompt-editor.js';
import modelExtension, { pickModel } from './model.js';
import {
	appendDriftEvents,
	applyUndoRecord,
	buildDisableExtensionPlan,
	buildPreferencePromotionPlan,
	candidateSatisfiedByPreset,
	commitConfigPlan,
	ignorePreferenceCandidate,
	listDriftCandidates,
	listPreferenceCandidates,
	listUndoRecords,
	presetConfigPaths,
	recordPreferenceEvidence,
	type DriftCandidate,
	type DriftEventRecord,
	type PreferenceCandidate,
	type PromotionScope,
} from './governance.js';
import {
	showPresetConfirmPanel,
	showPresetGovernancePanel,
	showPresetListPanel,
	type PresetGovernanceView,
	type PresetPanelItem as GovernancePanelItem,
} from './panel.js';

const log = createLogger('preset');

/**
 * preset 配置字段（canonical 定义在 `chain.ts`，避免与策略链解析两处漂移）。
 * 三态（ADR-0071）：缺失 / `null` = 无规则；`[]` = 空集；非空 = 白名单。
 */
export type Preset = PresetPolicy;

/** preset 的施加来源（写进 `preset-state` entry 的 `source`，见 ADR-0072 D4）。 */
export type PresetSource = PresetSourceKind;

/**
 * 策略链的**身份**（写进 `preset-state` 的 `name`，也是会话恢复的查找键）。
 *
 * 必须是固定值，不能拿链的展示名（`ChainResult.name`）顶替：两者混用会让链与具名 preset
 * 共享命名空间——面板把同名 preset 标成 active、链文件删除后按同名真实 preset 静默恢复。
 * 展示名另存 `activeLabel`，只用于状态栏与告警文案（ADR-0072 D4 / D7）。
 *
 * ⚠ 保留名：不要用它命名具名 preset（否则恢复路径又会命中它）。
 */
export const CHAIN_PRESET_ID = 'cwd-chain';

interface PresetsConfig {
	[name: string]: Preset;
}

/**
 * preset 来源（作用域）：会话级（内存，TUI 临时）/ 项目级（项目配置文件）/ 全局级（用户配置文件）。
 * 优先级：session > project > user（同名 shadow）。
 */
export type PresetScope = 'session' | 'project' | 'user';

/** preset 面板可编辑的字段。 */
export type PresetField =
	'name' | 'provider' | 'model' | 'thinkingLevel' | 'tools' | 'skills' | 'instructions';

/** 带来源的 preset 条目。 */
export interface ScopedPreset {
	scope: PresetScope;
	preset: Preset;
}

/** 文件级 preset 分层加载结果（分别保留用户级与项目级，供来源标记与 shadow 判断）。 */
interface FilePresets {
	user: PresetsConfig;
	project: PresetsConfig;
}

/**
 * ADR-0071：JSON 里显式 `null` 与字段缺失同义（= 无规则）。
 * 归一成 `undefined`，否则 `null` 会一路传到 `preset.tools.length` / `formatToolsField`
 * 变成运行期 `TypeError`（面板路径）。
 */
function normalizePresetDimensions(preset: Preset): Preset {
	const next = { ...preset } as Preset & { tools?: string[] | null; skills?: string[] | null };
	if (next.tools === null) next.tools = undefined;
	if (next.skills === null) next.skills = undefined;
	return next;
}

function normalizePresets(config: PresetsConfig): PresetsConfig {
	const out: PresetsConfig = {};
	for (const [name, preset] of Object.entries(config)) {
		out[name] = normalizePresetDimensions(preset);
	}
	return out;
}

/**
 * Load file-level presets from config files (user + project, 不合并).
 * Uses @zenone/pi-config standard paths.
 */
function loadFilePresets(cwd: string): FilePresets {
	const paths = presetConfigPaths(cwd);
	// 用户级文件缺失时用**内存里**的默认值，不落盘。
	// 曾经的做法是 session_start 里 seed 一份用户级 config.json，但那是一次
	// 「读取即写入」的副作用：任何跑 pi 的进程（含 e2e）都会在 `$HOME/.pi/agent/
	// extensions-data/preset/` 留下文件。CI 的严格环境哨兵因此每次判红
	// （`+ ~/.pi/agent/extensions-data/preset/config.json`）——而 guard 只重定向
	// pi 内核目录，extensions-data 走 os.homedir() 不在覆盖范围（ADR-0045 D6）。
	// 必须是**克隆**：DEFAULT_PRESETS 是模块级常量，而 repairStaleRefs → applyStaleFix
	// 会就地把 preset.tools/skills/provider 改掉；直接返回引用会让「内置默认值」被
	// 一次修复永久改写（同进程内后续会话/保存都拿到改过的基底）。
	const user = normalizePresets(
		(readJsonFile(paths.userFile) as PresetsConfig | null) ?? structuredClone(DEFAULT_PRESETS),
	);
	const project = normalizePresets(
		(readJsonFile(paths.projectFile) as PresetsConfig | null) ?? {},
	);
	return { user, project };
}

/**
 * 内置默认全局 preset：**只在内存里作为兜底**（用户级 config.json 缺失时生效），
 * 不落盘——读取不产生写入副作用。用户一旦保存即写入 config.json，此后以文件为准。
 *
 * 刻意**不写 `provider` / `model`**：模型是「本机环境事实」，写进内置默认值后，在没配该
 * provider 的机器上每次激活都会触发陈旧引用告警甚至修复流程（ADR-0065）。想固定模型
 * 就在自己的 `config.json` 里覆盖。
 *
 * `plan` 的工具集刻意不含写类工具（`bash` 也算：它能写文件）。加 `questionnaire` / `todo`
 * 是因为「一次只问一个问题」的追问流与待办记录正是调研要用的能力；缺这两个扩展的机器上
 * 它们只是未注册名（无害，激活时提示一次）。
 */
export const DEFAULT_PRESETS: PresetsConfig = {
	plan: {
		thinkingLevel: 'high',
		tools: ['read', 'grep', 'find', 'ls', 'questionnaire', 'todo'],
		instructions:
			'规划模式：仅做调研与规划，绝不修改任何代码、不执行写操作。\n' +
			'- 事实靠探索环境（读代码、文件系统、工具）确认，不臆测。\n' +
			'- 决策类问题一次只问一个，逐个提交用户确认；用户确认共识前不采取任何行动。\n' +
			'- 需要 `git log` / 跑测试这类只读但必须用 shell 的检查时，请用户显式切到 implement。',
	},
	implement: {
		thinkingLevel: 'medium',
		instructions:
			'实现模式：按 spec/ticket 分步骤实现，遵循 TDD。\n' +
			'- 每步之间做中间验证（类型检查、单元测试）。\n' +
			'- 完成后做端到端集成验证，最后运行完整测试套件一次。\n' +
			'- 交付前自查可观测性与验证方式，确保用户 UAT 一次性通过。',
	},
	raw: {
		// 纯 pi（无扩展技能）。`powershell` 是 Windows 才有的内置工具，不进默认集。
		// 刻意不含 `codemode` / `tool_search`：它们由内置扩展注册且默认未激活。
		tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
		skills: [],
	},
};

/**
 * `tools` 字段的三态展示（ADR-0071）：缺失 = 不限制；`[]` = 空集；非空 = 白名单。
 *
 * 必须放在模块作用域：面板/详情组件是顶层函数，看不到 `presetExtension` 内部的闭包。
 */
export function formatToolsField(tools: string[] | null | undefined): string {
	if (tools === undefined || tools === null) return '不限制';
	if (tools.length === 0) return '(空集: 无工具可用)';
	return tools.join(', ');
}

/**
 * 合并三级 preset（纯函数，供测试）：同名 session > project > user（shadow）。
 * 先插入低优先级（user），再覆盖高优先级（project → session）。
 */
export function mergeScopedPresets(
	userPresets: PresetsConfig,
	projectPresets: PresetsConfig,
	sessionPresets: ReadonlyMap<string, Preset>,
): Array<ScopedPreset & { name: string }> {
	const merged = new Map<string, ScopedPreset>();
	for (const [name, preset] of Object.entries(userPresets)) {
		merged.set(name, { scope: 'user', preset });
	}
	for (const [name, preset] of Object.entries(projectPresets)) {
		merged.set(name, { scope: 'project', preset });
	}
	for (const [name, preset] of sessionPresets) {
		merged.set(name, { scope: 'session', preset });
	}
	return [...merged.entries()].map(([name, s]) => ({ name, ...s }));
}

/**
 * 生成复制副本名：`原名-复制`，已存在则递增 `-复制2`、`-复制3`…（纯函数，供测试）。
 */
export function nextCopyName(name: string, exists: (n: string) => boolean): string {
	let copyName = `${name}-复制`;
	let i = 2;
	while (exists(copyName)) {
		copyName = `${name}-复制${i++}`;
	}
	return copyName;
}

/**
 * 将 preset 写入项目级 config.json（读-改-写，保留其他 preset），返回更新后的项目级配置。
 * 纯函数（除文件 IO），供提升（promote）逻辑与测试复用。
 */
export function persistPresetToProject(cwd: string, name: string, preset: Preset): PresetsConfig {
	const paths = presetConfigPaths(cwd);
	const projectRaw = (readJsonFile(paths.projectFile) as PresetsConfig | null) ?? {};
	projectRaw[name] = preset;
	writeJsonAtomic(paths.projectFile, projectRaw);
	return projectRaw;
}

/**
 * 将 preset 写入用户级 config.json（读-改-写，保留其他 preset），返回更新后的用户级配置。
 * 与 persistPresetToProject 对称，供 instructions 等多行字段编辑后写回全局级 preset。
 */
export function persistPresetToUser(cwd: string, name: string, preset: Preset): PresetsConfig {
	const paths = presetConfigPaths(cwd);
	// 与 loadFilePresets 同源：文件不存在时以内存默认值为基底，
	// 否则首次保存只会写回被编辑的那一个 preset，其余内置默认项会消失。
	// 同样必须**克隆**（同 loadFilePresets 的理由）：浅拷贝仍与 DEFAULT_PRESETS 共享
	// 嵌套 preset 对象，一旦后续就地改某个 preset 的 tools/skills，常量就被永久污染。
	const userRaw =
		(readJsonFile(paths.userFile) as PresetsConfig | null) ?? structuredClone(DEFAULT_PRESETS);
	userRaw[name] = preset;
	writeJsonAtomic(paths.userFile, userRaw);
	return userRaw;
}

interface OriginalState {
	model: Model<Api> | undefined;
	thinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export default function presetExtension(pi: ExtensionAPI) {
	// 子模块：工具/技能/命令/prompt/模型控制（作为 preset 的基础能力，统一注册命令）
	toolsExtension(pi);
	// 策略链的 skills 补算必须**先于** skills.ts 的 before_agent_start（它在该事件里按 overlay
	// 裁剪本次提示词）：注册顺序 = 执行顺序（pi 不排序），故占位在所有子模块之前。
	pi.on('before_agent_start', (_event, ctx) => replayChainSkills(ctx));
	skillsExtension(pi);
	commandsExtension(pi);
	promptEditorExtension(pi);
	modelExtension(pi);

	// 三级来源：会话级（pi-state session 层落盘，跟随 sessionId，/reload 后仍生效）/ 项目级（项目配置文件）/ 全局级（用户配置文件）
	const sessionPresets = new Map<string, Preset>();
	// 会话级 preset 持久化底座（session 层 = ~/.pi/agent/extensions-data/preset/<sessionId>.json）
	const presetStore = createStateStore<{
		presets: Record<string, Preset>;
		activeName: string | null;
	}>({
		pluginName: 'preset',
		defaults: { presets: {}, activeName: null },
	});

	/**
	 * 将 sessionPresets 整体覆盖写回 session 层（read-modify-write 保留未属字段）。
	 * 删除 preset 无法用 upsert 表达（deepMerge 不删 key），故统一走整体覆盖。
	 * 同时写入 activeName（当前选中 preset 名），使选中状态随会话一起持久化
	 * （否则 /reload 后选中状态丢失——之前只在 turn_start 写 entry，选中后未发对话即丢失）。
	 */
	function persistSessionState(): void {
		// 会话 entry 与文件落盘解耦：entry 是工具轴判定「preset 是否涉及过」的唯一判据，
		// 无 session 文件（如 --no-session）时它仍必须写（ADR-0065）。
		// `source` 记录本进程的施加者（策略链 / flag / 手动），**仅供审计**：恢复路径不读它
		// （跨会话恢复一律按 `manual`，见 ADR-0072 D7——`pi --preset plan` 之后的 `pi -c`
		// 若据它恢复，状态栏会长期显示过期的 `(flag)`）。
		pi.appendEntry('preset-state', {
			name: activePresetName ?? null,
			source: activePresetName ? (activeSource ?? 'manual') : null,
		});
		const sessionFile = presetStore.getPaths().sessionFile;
		if (!sessionFile) return;
		// readJsonFile 对「文件不存在」与「损坏/非对象」都返回 null，须用 existsSync 区分：
		// 文件存在但解析失败时快速失败而非静默清空覆盖，避免丢失已持久化的会话级 preset。
		const existing = readJsonFile(sessionFile);
		if (existing === null && existsSync(sessionFile)) {
			throw new Error(`preset 会话文件损坏，拒绝覆盖以免丢失数据：${sessionFile}`);
		}
		writeJsonAtomic(sessionFile, {
			...(existing ?? {}),
			presets: Object.fromEntries(sessionPresets),
			activeName: activePresetName ?? null,
		});
	}
	let userPresets: PresetsConfig = {};
	let projectPresets: PresetsConfig = {};
	let activePresetName: string | undefined;
	/**
	 * 当前 preset 的**展示名**（状态栏 / 告警文案用）。身份是 `activePresetName`。
	 *
	 * 两者分开的原因见 {@link CHAIN_PRESET_ID}：链的身份固定、展示名来自链文件；具名 preset
	 * 两者相同。任何需要"给人看的名字"的地方用 `activeLabel ?? activePresetName`，需要
	 * "是谁"的地方（落盘、面板比对、恢复查找）只认 `activePresetName`。
	 */
	let activeLabel: string | undefined;
	let activePreset: Preset | undefined;
	/**
	 * 当前 preset 的来源（ADR-0072 D4 / 来源标记）：
	 * - `cwd-chain`：由目录级策略链施加（项目默认，压过会话记忆）
	 * - `flag`：`--preset` 启动参数
	 * - `manual`：用户经 `/preset` 选择（也用于会话恢复——恢复路径不读 entry 的 `source`）
	 */
	let activeSource: PresetSource | undefined;
	let originalState: OriginalState | undefined;
	/**
	 * 本次 preset 激活内的人工临时突破（ADR-0181 D2）。
	 * 只在内存中、随激活生命周期存在；切换/清除/会话恢复/reload 后清空。
	 */
	let tempOverrides: Partial<Record<'tools' | 'skills', string[]>> = {};
	/** 激活时刻已注册的工具名：用于区分运行时动态注册与其它漂移来源。 */
	let activationToolNames = new Set<string>();
	const fallbackSessionId = `local-${process.pid}-${Date.now()}`;

	function currentSessionId(ctx?: ExtensionContext): string {
		return ctx?.sessionManager?.getSessionId?.() ?? fallbackSessionId;
	}

	function effectivePolicy(): Preset | undefined {
		if (!activePreset) return undefined;
		return {
			...activePreset,
			...(tempOverrides.tools !== undefined ? { tools: tempOverrides.tools } : {}),
			...(tempOverrides.skills !== undefined ? { skills: tempOverrides.skills } : {}),
		};
	}
	// 面板的只读来源行（ADR-0144 D2）：闭包读上面三处状态 + 链报告里**真正施加策略的最近一层**路径
	// （`pickChainLayerPath` 跳过解析失败与零贡献的层——它们不是「为什么被锁」的答案）
	setPresetSourceProvider(() => ({
		kind: activeSource,
		label: activeLabel ?? activePresetName,
		chainPath: pickChainLayerPath(chainBannerState?.chain.layers),
	}));
	// 缓存最近的 ExtensionContext，供 tools.ts/skills.ts 修改启用集后触发偏离状态即时刷新
	let latestCtx: ExtensionContext | undefined;
	// 跨扩展即时刷新钩子：tools.ts/skills.ts 在 applyTools/applySkills 末尾调用，
	// preset 借此在工具/技能变化时立即更新状态栏「已偏离」括号说明（无需等 turn_start）。
	(globalThis as { __presetDriftRefresh?: () => void }).__presetDriftRefresh = () => {
		if (latestCtx) updateStatus(latestCtx);
	};

	/**
	 * 按优先级（session > project > user）解析一个 preset，返回带来源的条目。
	 */
	function resolveScopedPreset(name: string): ScopedPreset | undefined {
		const session = sessionPresets.get(name);
		if (session) return { scope: 'session', preset: session };
		if (projectPresets[name]) return { scope: 'project', preset: projectPresets[name] };
		if (userPresets[name]) return { scope: 'user', preset: userPresets[name] };
		return undefined;
	}

	/**
	 * 列出所有 preset（合并视图，含来源），同名 session > project > user（shadow）。
	 */
	function listScopedPresets(): Array<ScopedPreset & { name: string }> {
		return mergeScopedPresets(userPresets, projectPresets, sessionPresets);
	}

	/**
	 * 新建会话级 preset（空配置）。重名（任一来源）返回错误消息，成功返回 null。
	 */
	function addSessionPreset(name: string): string | null {
		if (resolveScopedPreset(name)) {
			return `已存在同名 preset：${name}`;
		}
		sessionPresets.set(name, {});
		persistSessionState();
		return null;
	}

	/**
	 * 删除会话级 preset。非会话级返回 false（不可删）。
	 */
	function deleteSessionPreset(name: string): boolean {
		if (!sessionPresets.has(name)) return false;
		sessionPresets.delete(name);
		persistSessionState();
		return true;
	}

	// ── pi-lab 实验接入（record 型：preset-usage，纯使用时长统计）──────────
	// 臂 = preset 名；唯一信号 use_duration_ms（continuous，maximize）。
	// 弱代理：仅反映「用了多久」，不构成满意度因果结论（方案①纯统计）。
	// 切换/清除时结算上一臂停留时长；session_shutdown 结算当前臂。

	let _labRecord: ((armId: string, metrics: Record<string, number>) => Promise<void>) | undefined;
	let _usageArm: string | null = null;
	let _usageArmStartTs: number | null = null;

	function _initUsageExperiment(_ctx: ExtensionContext): void {
		const armIds = listScopedPresets().map((s) => s.name);
		if (armIds.length === 0) {
			_labRecord = undefined;
			return;
		}
		// SAFETY: globalThis.__labApi 由 pi-lab 挂载，缺失时判空降级（弱依赖）。
		const mgr = (
			globalThis as unknown as {
				__labApi?: {
					getExperimentManager?: () => {
						registerWeakExperiment: (def: unknown) => unknown;
					};
				};
			}
		).__labApi?.getExperimentManager?.();
		if (!mgr) {
			_labRecord = undefined;
			return;
		}
		try {
			const exp = mgr.registerWeakExperiment({
				owner: 'preset',
				name: 'preset-usage',
				contextKey: 'global',
				arms: armIds.map((id) => ({ id, label: id })),
				metrics: [
					{
						id: 'use_duration_ms',
						type: 'continuous',
						direction: 'maximize',
						description:
							'使用时长（毫秒）。弱代理：仅反映使用程度，不构成满意度因果结论',
					},
				],
				strategy: 'stable-hash',
			});
			if (exp) {
				_labRecord = (armId, metrics) =>
					(exp as { record: (a: string, o: unknown) => Promise<void> }).record(armId, {
						metrics,
					});
				log.info('Experiment registered: preset/preset-usage');
			} else {
				_labRecord = undefined;
				log.warn('Experiment registration blocked (name conflict): preset-usage');
			}
		} catch (err) {
			log.warn('Failed to register experiment preset-usage', {
				error: err instanceof Error ? err.message : String(err),
			});
			_labRecord = undefined;
		}
	}

	function _settleUsage(): void {
		if (_labRecord && _usageArm && _usageArmStartTs !== null) {
			const dur = Date.now() - _usageArmStartTs;
			void _labRecord(_usageArm, { use_duration_ms: dur });
			log.debug('usage settled', { arm: _usageArm, durMs: dur });
		}
		_usageArm = null;
		_usageArmStartTs = null;
	}

	function _startUsage(armId: string | null): void {
		_settleUsage();
		if (armId) {
			_usageArm = armId;
			_usageArmStartTs = Date.now();
		}
	}

	/**
	 * 设置 / 撤回 tools 叠加层（ADR-0049 决策 5）。preset 不写基础层。
	 * toolNames = null → 撤回 overlay（该维度不限制）。
	 * tools.ts 未加载时退化到 pi.setActiveTools。
	 */
	function applyToolsOverlay(toolNames: string[] | null) {
		const api = (globalThis as any).__toolsApi;
		if (api?.setOverlay && api?.clearOverlay) {
			if (toolNames === null) api.clearOverlay();
			else api.setOverlay(toolNames);
		} else {
			pi.setActiveTools(toolNames ?? pi.getAllTools().map((t) => t.name));
		}
	}

	/**
	 * 设置 / 撤回 skills 叠加层（ADR-0049 决策 5）。
	 * undefined → 撤回 overlay；[] → 全部禁止；非空 → 白名单。
	 */
	function applySkillsOverlay(skills: string[] | undefined) {
		const api = (globalThis as any).__skillsApi;
		if (!api) return;
		if (skills === undefined) api.clearOverlay?.();
		else api.setOverlay?.(skills);
	}

	/** 清除 preset 在 /prompt 留下的 override（切换/清除预设时保证不残留）。 */
	function resetPresetInstructionsOverride() {
		const api = (
			globalThis as {
				__promptEditorApi?: { clearOverride?: (k: string) => boolean };
			}
		).__promptEditorApi;
		api?.clearOverride?.('preset_instructions:preset');
	}

	// Register --preset CLI flag
	pi.registerFlag('preset', {
		description: '要使用的预设配置',
		type: 'string',
	});

	/**
	 * Apply a preset configuration.
	 */
	async function applyPreset(
		name: string,
		preset: Preset,
		ctx: ExtensionContext,
		source: PresetSource = 'manual',
		/** 展示名（默认同身份）。链用固定身份 + 链文件里的展示名，见 CHAIN_PRESET_ID。 */
		label?: string,
	): Promise<boolean> {
		// 新一次激活：丢弃上一次的临时突破，并记录激活时刻工具清单（供漂移归因）
		tempOverrides = {};
		activationToolNames = new Set(pi.getAllTools().map((t) => t.name));
		// Snapshot state before the first preset is applied (i.e. only when transitioning from no-preset)
		if (activePresetName === undefined) {
			originalState = {
				model: ctx.model,
				thinkingLevel: pi.getThinkingLevel(),
			};
		}

		// Apply model if specified
		if (preset.provider && preset.model) {
			const model = ctx.modelRegistry.find(preset.provider, preset.model);
			if (model) {
				const success = await pi.setModel(model);
				if (!success) {
					ctx.ui.notify(
						`预设 "${name}"：缺少 ${preset.provider}/${preset.model} 的 API key`,
						'warning',
					);
				}
			} else {
				ctx.ui.notify(
					`Preset "${name}": Model ${preset.provider}/${preset.model} not found`,
					'warning',
				);
			}
		}

		// Apply thinking level if specified
		if (preset.thinkingLevel) {
			pi.setThinkingLevel(preset.thinkingLevel);
		}

		// Apply tools as preset overlay（ADR-0049 / ADR-0071）：
		// 缺失 / null → 无规则（撤回 overlay）；`[]` → 空集（一个工具都不允许）；非空 → 封闭集白名单。
		if (preset.tools !== undefined) {
			const allToolNames = pi.getAllTools().map((t) => t.name);
			const invalidTools = preset.tools.filter((t) => !allToolNames.includes(t));
			// 策略链路径不在此notify：未知项由启动横幅统一展示（ADR-0072 D6），
			// 否则每次启动都会弹一串 toast。
			if (invalidTools.length > 0 && source !== 'cwd-chain') {
				ctx.ui.notify(
					`Preset "${name}": Unknown tools: ${invalidTools.join(', ')}`,
					'warning',
				);
			}
			// overlay 保留**声明名**（非当前已注册集）：白名单是封闭集，未注册名现在
			// 不生效，但一旦运行时注册（org/MCP 等）就按 preset 声明启用。若按「过滤后
			// 空集」回落为 null，会把白名单静默降级成「不限制」（ADR-0049 R3）。
			// `[]` 直接作为空集传下去：tools.ts 的 overlay 是封闭集，空集 = 无工具可用。
			applyToolsOverlay(preset.tools);
		} else {
			// 切换到未声明 tools 的 preset：撤回上一个 preset 的 overlay
			applyToolsOverlay(null);
		}
		// preset 接管工具维度时令 tool-range 实验退避（ADR-0050）
		(globalThis as any).__toolsApi?.clearExperimentInjection?.();

		// Apply skills as preset overlay（ADR-0049）：
		// 非空数组 → 白名单；[] → 全部禁止；未配置 → 撤回 overlay。
		applySkillsOverlay(preset.skills);
		// 切换预设时清除旧的 prompt override，避免抑制新预设的 instructions
		resetPresetInstructionsOverride();

		// Store active preset for system prompt injection
		activePresetName = name;
		activePreset = preset;
		activeSource = source;
		activeLabel = label ?? name;
		// 臂 id 用身份（链固定为 `cwd-chain`）：具名 preset 的臂列表在 _initUsageExperiment
		// 里按名字注册，链不在其中，故它作为一个独立臂出现在统计里（不参与臂分配）。
		_startUsage(name);
		persistSessionState();
		return true;
	}

	/**
	 * 应用一次选择结果：清除（(none)）或激活某个 preset。
	 * showPresetSelector 面板选择后统一走此入口（ADR-0093）。
	 */
	async function applySelection(name: string | null, ctx: ExtensionContext): Promise<void> {
		if (!name) return;

		if (name === '(none)') {
			// Clear preset and restore original state
			tempOverrides = {};
			activePresetName = undefined;
			activePreset = undefined;
			activeSource = undefined;
			activeLabel = undefined;
			_startUsage(null);
			persistSessionState();
			// 撤回 preset 叠加层（基础层原样保留，ADR-0049 决策 5）
			applyToolsOverlay(null);
			applySkillsOverlay(undefined);
			(globalThis as any).__toolsApi?.clearExperimentInjection?.();
			resetPresetInstructionsOverride();
			// model/thinking 恢复进入 preset 前的快照（非工具维度）
			if (originalState) {
				if (originalState.model) {
					await pi.setModel(originalState.model);
				}
				pi.setThinkingLevel(originalState.thinkingLevel);
			}
			ctx.ui.notify('预设已清除，恢复默认值', 'info');
			updateStatus(ctx);
			return;
		}

		const scoped = resolveScopedPreset(name);
		if (scoped) {
			// 陈旧引用：TUI 下先交互式修复，再激活（ADR-0065）
			if (ctx.mode === 'tui') {
				const issues = detectStaleIssues(scoped.preset, ctx);
				if (issues.length > 0) {
					const proceed = await repairStaleRefs(name, scoped.preset, issues, ctx);
					if (!proceed) {
						updateStatus(ctx);
						return;
					}
				}
			}
			await applyPreset(name, scoped.preset, ctx);
			ctx.ui.notify(`预设 "${name}" 已激活`, 'info');
			updateStatus(ctx);
		}
	}

	/**
	 * 单行文本输入（overlay 版）。ctx.ui.input 会 disposeActiveSelector 销毁外层面板，
	 * 嵌套在主面板内不可用；改用 ExtensionInputComponent + overlay:true 覆盖在面板上。
	 * 空输入返回空串（由调用方决定语义），Esc 返回 undefined。
	 */
	async function showTextInput(
		ctx: ExtensionContext,
		title: string,
		prefill?: string,
	): Promise<string | undefined> {
		if (!ctx.hasUI) return undefined;
		// dialog-source: human 组件提供者：preset 面板内的文本输入，仅人类主动调用（ADR-0161 B 类）
		return ctx.ui.custom<string | undefined>(
			(tui, _theme, _kb, done) =>
				new ExtensionInputComponent(
					title,
					prefill ?? '',
					(value) => done(value),
					() => done(undefined),
					{ tui },
				),
			{ overlay: true },
		);
	}

	/**
	 * 多选辅助：用 SettingsList（基础工具的 TUI）一次性列出所有选项，
	 * Enter/Space 切换 `•` 启停标记，Esc 完成并返回选中项。
	 * 与 tools/skills 子模块的启停样式统一（custom-session-tree 的 `•` 小圆点）。
	 */
	async function showMultiSelect(
		ctx: ExtensionContext,
		options: string[],
		initial: Set<string>,
		title: string,
	): Promise<string[] | undefined> {
		const selected = new Set(initial);
		// dialog-source: human 组件提供者：preset 面板内的多选，仅人类主动调用（ADR-0161 B 类）
		const result = await ctx.ui.custom<string[]>(
			(tui, theme, _kb, done) => {
				const items: SettingItem[] = options.map((o) => ({
					id: o,
					label: `${selected.has(o) ? '• ' : '  '}${o}`,
					currentValue: '',
					values: [''],
				}));
				const container = new Container();
				container.addChild(new TitleBar(title, (s) => theme.fg('accent', theme.bold(s))));
				container.addChild(
					new Text(
						// SettingsList 的 Enter 与 Space 都会切换：提示必须两个键都说，否则按 Enter 的人
						// 会以为「没反应」（同 /tools、/skills 的 footer 口径）
						theme.fg('accent', '  Enter/Space 启用/停用') +
							theme.fg('dim', ' · ↑↓ 选择 · Esc 完成'),
						1,
						0,
					),
				);
				container.addChild(new Text('', 1, 0));
				const settingsList = new SettingsList(
					items,
					Math.min(items.length + 2, 15),
					listThemeWithoutEnglishHint(),
					(id) => {
						if (selected.has(id)) selected.delete(id);
						else selected.add(id);
						const item = items.find((i) => i.id === id);
						if (item) item.label = `${selected.has(id) ? '• ' : '  '}${id}`;
						tui.requestRender();
					},
					() => done([...selected]),
				);
				container.addChild(settingsList);
				container.addChild(new DynamicBorder((s) => theme.fg('accent', s)));
				return {
					render(width: number) {
						return container.render(width);
					},
					invalidate() {
						container.invalidate();
					},
					handleInput(data: string) {
						settingsList.handleInput?.(data);
						tui.requestRender();
					},
				};
			},
			{ overlay: true },
		);
		return result;
	}

	/**
	 * Show preset selector UI — master-detail 两级导航面板（ADR-0093）。
	 */
	function currentGovernanceBadge(ctx: ExtensionContext): string {
		const counts = readGovernanceCounts(ctx);
		if (!counts) return '';
		const parts: string[] = [];
		if (counts.prefs > 0) parts.push(`建议 ${counts.prefs}`);
		if (counts.drift > 0) parts.push(`漂移 ${counts.drift}`);
		return parts.join(' / ');
	}

	async function showPresetSelector(ctx: ExtensionContext): Promise<void> {
		let initialPresetIndex: number | undefined;
		const buildItems = (): PresetPanelItem[] => {
			const list = listScopedPresets();
			const items: PresetPanelItem[] = list.map((s) => ({
				name: s.name,
				preset: s.preset,
				scope: s.scope,
				isActive: s.name === activePresetName,
			}));
			items.push({
				name: '(none)',
				preset: null,
				scope: undefined,
				isActive: activePresetName === undefined,
			});
			return items;
		};

		while (true) {
			const items = buildItems();
			if (items.length === 1) {
				// 仅 (none) 项 = 无任何 preset
				ctx.ui.notify(
					'No presets defined. Add presets to extensions-data/preset/config.json',
					'warning',
				);
				return;
			}

			// 初始选中 = 当前激活项（无则第一项）；从治理页签返回时保留预设页签的光标
			const activeIndex = items.findIndex((it) => it.isActive);
			const initialIndex =
				initialPresetIndex !== undefined
					? Math.max(0, Math.min(initialPresetIndex, items.length - 1))
					: activeIndex >= 0
						? activeIndex
						: 0;

			// 面板 actions：连接 UI 与数据层（闭包捕获 ctx + presetExtension 数据）
			const actions: PresetPanelActions = {
				addSessionPreset: (name) => addSessionPreset(name),
				deleteSessionPreset: async (name) => {
					// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
					const ok = await showConfirm(
						ctx,
						'删除会话级 preset?',
						`将删除「${name}」（仅本会话生效的临时设定）`,
						'warning',
					);
					if (!ok) return false;
					return deleteSessionPreset(name);
				},
				getItems: buildItems,
				promptName: async (title) => {
					const v = await showTextInput(ctx, title);
					return v ?? null;
				},
				notify: (message, type) => ctx.ui.notify(message, type),
				editField: async (name, field, current) => {
					const isSession = sessionPresets.has(name);
					// 非 name 字段编辑：写回会话级 preset 并落盘（name 分支内部已处理重命名+写回）。
					// 之前只更新面板 items 不写回 sessionPresets，导致编辑丢失（问题1）。
					const commit = (result: { preset: Preset; name?: string }) => {
						if (isSession && field !== 'name') {
							sessionPresets.set(result.name ?? name, result.preset);
							persistSessionState();
						}
						return result;
					};
					switch (field) {
						case 'name': {
							const v = await showTextInput(
								ctx,
								`preset 名称（当前：${name}，直接回车保留）`,
							);
							if (v === undefined) return null;
							const trimmed = v.trim();
							if (!trimmed || trimmed === name) return null;
							if (resolveScopedPreset(trimmed)) {
								ctx.ui.notify(`已存在同名 preset：${trimmed}`, 'error');
								return null;
							}
							sessionPresets.delete(name);
							sessionPresets.set(trimmed, current);
							persistSessionState();
							if (activePresetName === name) {
								activePresetName = trimmed;
								// 展示名与身份同步（具名 preset 二者相同；链不会走到这里）
								activeLabel = trimmed;
							}
							return { preset: current, name: trimmed };
						}
						case 'thinkingLevel': {
							const opts = THINKING_LEVELS.map((l) => ({ value: l, label: l }));
							const v = await showSelect<
								'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
							>(ctx, '选择思考级别', opts);
							if (!v) return null;
							return commit({ preset: { ...current, thinkingLevel: v.value } });
						}
						case 'model': {
							const picked = await pickModel(ctx, {
								provider: current.provider,
								modelId: current.model,
							});
							if (!picked) return null;
							if (
								picked.provider === current.provider &&
								picked.modelId === current.model
							) {
								return { preset: current };
							}
							return commit({
								preset: {
									...current,
									provider: picked.provider,
									model: picked.modelId,
								},
							});
						}
						case 'tools': {
							const allTools = pi.getAllTools().map((t) => t.name);
							// 三态（ADR-0071）：全不选 = 空集（全禁）、全选 = 不限制、其余 = 白名单。
							// 初值取「真实选择集」：不限制（`undefined`）时以全部工具为初值，否则打开
							// 编辑器直接退出，空选择集会被落成 `[]`（全禁）——反之已有 `[]` 也会因
							// `length === 0 → undefined` 被静默放开。两者都是「看一眼」就改策略。
							const initialTools = current.tools ?? allTools;
							const result = await showMultiSelect(
								ctx,
								allTools,
								new Set(initialTools),
								'选择工具',
							);
							// ADR-0161 D3 约束 2：生效期收口让 custom 立即返回 undefined，
							// 此时**不改写** preset（空集会被误落成「全禁」，EOF 放开也会丢策略）。
							if (result === undefined) {
								ctx.ui.notify(
									'面板已被免确认模式取消（/no-agent off 可恢复）',
									'warning',
								);
								return { preset: current };
							}
							// 选择集未变 → 原样返回，避免「打开即退出」改写策略。
							if (
								result.length === initialTools.length &&
								result.every((t) => initialTools.includes(t))
							) {
								return { preset: current };
							}
							return commit({
								preset: {
									...current,
									tools: result.length === allTools.length ? undefined : result,
								},
							});
						}
						case 'skills': {
							const allSkills = ((
								globalThis as { __skillsApi?: { getSkillNames?: () => string[] } }
							).__skillsApi?.getSkillNames?.() ?? []) as string[];
							const result = await showMultiSelect(
								ctx,
								allSkills,
								new Set(current.skills ?? allSkills),
								'选择技能',
							);
							// 同 tools：收口取消不得落盘（`[]` 会被读成「禁用全部技能」）
							if (result === undefined) {
								ctx.ui.notify(
									'面板已被免确认模式取消（/no-agent off 可恢复）',
									'warning',
								);
								return { preset: current };
							}
							let skills: string[] | undefined;
							if (result.length === 0) {
								skills = [];
							} else if (result.length === allSkills.length) {
								skills = undefined;
							} else {
								skills = result;
							}
							return commit({ preset: { ...current, skills } });
						}
						case 'instructions': {
							// 多行文本：单行输入体验差（默认 preset 的 instructions 含 \n），
							// 且 ExtensionInputComponent 的 placeholder 不渲染（无法预填当前值）。
							// 改为关面板后用 ctx.ui.editor（多行 + 预填当前值）编辑。
							return { preset: current, editInstructions: true };
						}
					}
					return null;
				},
				copyToSession: (name) => {
					const scoped = resolveScopedPreset(name);
					if (!scoped || scoped.scope === 'session') return null;
					const copyName = nextCopyName(name, (n) => Boolean(resolveScopedPreset(n)));
					sessionPresets.set(copyName, { ...scoped.preset });
					return copyName;
				},
				promoteToProject: async (name) => {
					const preset = sessionPresets.get(name);
					if (!preset) return false;
					if (projectPresets[name]) {
						// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
						const ok = await showConfirm(
							ctx,
							'覆盖项目级 preset?',
							`项目级已存在「${name}」，是否覆盖？`,
							'warning',
						);
						if (!ok) return false;
					}
					projectPresets = persistPresetToProject(ctx.cwd, name, preset);
					sessionPresets.delete(name);
					return true;
				},
			};

			const result = await ctx.ui.custom<PresetPanelResult>((tui, theme, _kb, done) => {
				const panel = new PresetPanelComponent(
					items,
					tui,
					theme,
					done,
					initialIndex,
					actions,
					currentGovernanceBadge(ctx),
				);
				// `n` 新建名字、`e` 编辑时面板会切到输入态：`?` 在输入态让位由
				// `canOpenWhen` 负责（ADR-0144 D3）
				return withPresetPanelHelp(panel, {
					tui,
					theme,
					ui: ctx.ui,
					done,
				});
			});

			if (isOpenGovernanceRequest(result)) {
				initialPresetIndex = result.selectedIndex;
				const next = await showGovernanceHub(ctx);
				if (next === 'preset') continue;
				return;
			}

			// 多行 instructions 编辑：关面板后调 ctx.ui.editor（预填当前值），写回后重开面板
			if (isEditInstructionsRequest(result)) {
				const scoped = resolveScopedPreset(result.name);
				if (!scoped) continue;
				// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
				const newContent = await ctx.ui.editor(
					`编辑 Instructions: ${result.name}`,
					scoped.preset.instructions ?? '',
				);
				if (newContent === undefined) continue; // Esc 取消，重开面板
				const instructions = newContent.trim() || undefined;
				if (scoped.scope === 'session') {
					sessionPresets.set(result.name, { ...scoped.preset, instructions });
					persistSessionState();
				} else if (scoped.scope === 'project') {
					projectPresets = persistPresetToProject(ctx.cwd, result.name, {
						...scoped.preset,
						instructions,
					});
				} else {
					userPresets = persistPresetToUser(ctx.cwd, result.name, {
						...scoped.preset,
						instructions,
					});
				}
				continue;
			}

			await applySelection(result, ctx);
			return;
		}
	}

	/**
	 * Update status indicator.
	 */
	/**
	 * 过滤出 tools/skills 白名单中实际存在的名称（与 applyPreset/applySkills 的过滤一致）。
	 * 无效名（已改名/已删除）不参与偏离比较与回滚，避免「期望集含无效名」导致永不收敛。
	 */
	function validToolNames(tools: string[]): string[] {
		const all = pi.getAllTools().map((t) => t.name);
		return tools.filter((t) => all.includes(t));
	}
	// ── 三态展示与维度声明判定（ADR-0071 / ADR-0072）───────────────────────

	/**
	 * preset 是否声明了该维度（只有声明了的维度才锁定对应子工具）。
	 * 「激活即锁定」的按维度化见 ADR-0049 的修订注记与 ticket 06；ADR-0072 的 D6 讲的是未知项处理，不是这条。
	 */
	function isDimensionDeclared(preset: Preset, dimension: string): boolean {
		if (dimension === 'tools') return preset.tools !== undefined;
		if (dimension === 'skills') return preset.skills !== undefined;
		if (dimension === 'instructions') return Boolean(preset.instructions);
		return true;
	}

	function validSkillNames(skills: string[]): string[] {
		const api = (globalThis as { __skillsApi?: { getSkillNames?: () => string[] } })
			.__skillsApi;
		const all = api?.getSkillNames?.() ?? [];
		return skills.filter((n) => all.includes(n));
	}

	// ── 陈旧引用（stale reference）：只查本地可用性，不探测上游（ADR-0065）────────
	type StaleDimension = 'tools' | 'skills' | 'model';

	interface StaleIssue {
		dimension: StaleDimension;
		/** 当前值（tool/skill 名，或 `provider/model`）。 */
		value: string;
		reason: string;
		/** 本地可选的替换候选。 */
		candidates: string[];
	}

	const STALE_LABEL: Record<StaleDimension, string> = {
		tools: '工具',
		skills: '技能',
		model: '模型',
	};

	/** 本地可用模型（`provider/model` 形式）。 */
	function availableModelKeys(ctx: ExtensionContext): string[] {
		return ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
	}

	/** 该 preset 引用但本地已不存在的项。判定只看本地配置。 */
	function detectStaleIssues(preset: Preset, ctx: ExtensionContext): StaleIssue[] {
		const issues: StaleIssue[] = [];
		const allTools = pi.getAllTools().map((t) => t.name);
		for (const tool of preset.tools ?? []) {
			if (!allTools.includes(tool)) {
				issues.push({
					dimension: 'tools',
					value: tool,
					reason: '本地未注册该工具',
					candidates: allTools,
				});
			}
		}
		// 技能维度只在技能清单已收集时判定：未收集时 `getSkillNames()` 返回 []，
		// 会把 preset 声明的技能全判成「本地不存在」，用户选「移除」即误删配置（ADR-0065）。
		const skillsApi = (
			globalThis as {
				__skillsApi?: { getSkillNames?: () => string[]; isLoaded?: () => boolean };
			}
		).__skillsApi;
		if (skillsApi?.isLoaded?.()) {
			const allSkills = skillsApi.getSkillNames?.() ?? [];
			for (const skill of preset.skills ?? []) {
				if (!allSkills.includes(skill)) {
					issues.push({
						dimension: 'skills',
						value: skill,
						reason: '本地不存在该技能',
						candidates: allSkills,
					});
				}
			}
		}
		if (preset.provider && preset.model) {
			if (!ctx.modelRegistry.find(preset.provider, preset.model)) {
				issues.push({
					dimension: 'model',
					value: `${preset.provider}/${preset.model}`,
					reason: '本地 models 配置里没有该模型/provider',
					candidates: availableModelKeys(ctx),
				});
			}
		}
		return issues;
	}

	/** 在 preset 上就地替换（next=null 表示移除）。 */
	function applyStaleFix(preset: Preset, issue: StaleIssue, next: string | null): void {
		if (issue.dimension === 'tools') {
			preset.tools = (preset.tools ?? [])
				.map((t) => (t === issue.value ? next : t))
				.filter((t): t is string => Boolean(t));
			return;
		}
		if (issue.dimension === 'skills') {
			preset.skills = (preset.skills ?? [])
				.map((s) => (s === issue.value ? next : s))
				.filter((s): s is string => Boolean(s));
			return;
		}
		if (next === null) {
			delete preset.provider;
			delete preset.model;
			return;
		}
		const index = next.indexOf('/');
		preset.provider = index === -1 ? next : next.slice(0, index);
		preset.model = index === -1 ? preset.model : next.slice(index + 1);
	}

	/** 按 preset 的所属层级写回（project/user 落 config.json，session 落会话文件）。 */
	function saveScopedPreset(name: string, preset: Preset, ctx: ExtensionContext): void {
		const scoped = resolveScopedPreset(name);
		if (scoped?.scope === 'project') {
			projectPresets = persistPresetToProject(ctx.cwd, name, preset);
		} else if (scoped?.scope === 'user') {
			userPresets = persistPresetToUser(ctx.cwd, name, preset);
		} else {
			sessionPresets.set(name, preset);
		}
		persistSessionState();
	}

	/**
	 * 陈旧引用交互式修复（ADR-0065）。
	 *
	 * 第一个动作永远是「修改并保存」——逐项从本地候选里挑正确值写回；
	 * 第二个「移除」；第三个「取消」。返回 false = 用户取消，不应继续激活。
	 */
	async function repairStaleRefs(
		name: string,
		preset: Preset,
		issues: StaleIssue[],
		ctx: ExtensionContext,
	): Promise<boolean> {
		const detail = issues
			.map((i) => `${STALE_LABEL[i.dimension]}  ${i.value}  —  ${i.reason}`)
			.join('\n');
		// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
		const decision = await showSelect(
			ctx,
			`预设 "${name}" 有 ${issues.length} 项在本地已失效`,
			[
				{
					value: 'fix',
					label: '修改并保存',
					description: '逐项挑选本地可用的正确值，写回该预设',
				},
				{ value: 'remove', label: '移除', description: '删除这些失效项，写回该预设' },
				{ value: 'cancel', label: '取消', description: '不激活，也不修改配置' },
			],
			{ detail, mode: 'warning' },
		);
		if (!decision || decision.value === 'cancel') {
			log.info('stale refs: user cancelled', { preset: name, issues: issues.length });
			return false;
		}

		// 先把所有选择收齐，再统一改 preset：中途取消（Esc）时不能留下"改了一半"的内存状态
		// ——会话级 preset 在下一次 persistSessionState 时会被静默落盘（ADR-0065）。
		const picks: Array<{ issue: StaleIssue; next: string | null }> = [];
		if (decision.value === 'fix') {
			for (const issue of issues) {
				if (issue.candidates.length === 0) {
					ctx.ui.notify(
						`${STALE_LABEL[issue.dimension]} "${issue.value}" 没有本地候选可替换，已保留`,
						'warning',
					);
					continue;
				}
				// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
				const picked = await showSelect(
					ctx,
					`修改${STALE_LABEL[issue.dimension]}：${issue.value}（当前值）`,
					issue.candidates.map((c) => ({ value: c, label: c })),
				);
				if (!picked) {
					log.info('stale refs: user cancelled mid-fix, nothing applied', {
						preset: name,
					});
					return false;
				}
				picks.push({ issue, next: picked.value });
			}
		} else {
			for (const issue of issues) picks.push({ issue, next: null });
		}
		for (const { issue, next } of picks) applyStaleFix(preset, issue, next);

		saveScopedPreset(name, preset, ctx);
		log.info('stale refs repaired', {
			preset: name,
			action: decision.value,
			issues: issues.map((i) => `${i.dimension}:${i.value}`),
		});
		return true;
	}

	/**
	 * 检测当前实际状态是否偏离生效策略（含本次临时突破）。
	 * 返回结构化差异供状态栏与漂移归因使用。
	 */
	function detectDriftDetails(ctx: ExtensionContext): Array<{
		dimension: string;
		expected: string[];
		actual: string[];
		added: string[];
		removed: string[];
	}> {
		const p = effectivePolicy();
		if (!p) return [];
		const drift: Array<{
			dimension: string;
			expected: string[];
			actual: string[];
			added: string[];
			removed: string[];
		}> = [];
		if (p.provider && p.model) {
			const m = ctx.model;
			if (!m || m.provider !== p.provider || m.id !== p.model) {
				drift.push({
					dimension: 'model',
					expected: [`${p.provider}/${p.model}`],
					actual: [m ? `${m.provider}/${m.id}` : 'none'],
					added: m ? [`${m.provider}/${m.id}`] : [],
					removed: [`${p.provider}/${p.model}`],
				});
			}
		}
		if (p.thinkingLevel && pi.getThinkingLevel() !== p.thinkingLevel) {
			drift.push({
				dimension: 'thinking',
				expected: [p.thinkingLevel],
				actual: [pi.getThinkingLevel()],
				added: [pi.getThinkingLevel()],
				removed: [p.thinkingLevel],
			});
		}
		if (p.tools !== undefined) {
			const expected = validToolNames(p.tools).sort();
			if (p.tools.length === 0 || expected.length > 0) {
				const active = [...pi.getActiveTools()].sort();
				if (active.join('\u0000') !== expected.join('\u0000')) {
					const expectedSet = new Set(expected);
					const activeSet = new Set(active);
					drift.push({
						dimension: 'tools',
						expected,
						actual: active,
						added: active.filter((x) => !expectedSet.has(x)),
						removed: expected.filter((x) => !activeSet.has(x)),
					});
				}
			}
		}
		if (p.skills !== undefined) {
			const skillsApi = (
				globalThis as {
					__skillsApi?: { getEnabledSkills?: () => string[] };
				}
			).__skillsApi;
			const active = [...(skillsApi?.getEnabledSkills?.() ?? [])].sort();
			const expected = validSkillNames(p.skills).sort();
			if (active.join('\u0000') !== expected.join('\u0000')) {
				const expectedSet = new Set(expected);
				const activeSet = new Set(active);
				drift.push({
					dimension: 'skills',
					expected,
					actual: active,
					added: active.filter((x) => !expectedSet.has(x)),
					removed: expected.filter((x) => !activeSet.has(x)),
				});
			}
		}
		if (p.instructions) {
			const promptApi = (
				globalThis as {
					__promptEditorApi?: {
						getOverride?: (
							key: string,
						) => { enabled: boolean; content?: string } | undefined;
					};
				}
			).__promptEditorApi;
			const ov = promptApi?.getOverride?.('preset_instructions:preset');
			if (
				ov &&
				(ov.enabled === false ||
					(ov.content !== undefined && ov.content !== p.instructions))
			) {
				drift.push({
					dimension: 'instructions',
					expected: ['preset'],
					actual: [ov.enabled === false ? 'disabled' : 'modified'],
					added: [ov.enabled === false ? 'disabled' : 'modified'],
					removed: [],
				});
			}
		}
		return drift;
	}

	function detectDrift(ctx: ExtensionContext): string[] {
		return detectDriftDetails(ctx).map((d) => d.dimension);
	}

	/** 偏离维度 → 中文标签（notify 用）。 */
	const DIMENSION_LABEL: Record<string, string> = {
		model: '模型',
		thinking: '思考级别',
		tools: '工具',
		skills: '技能',
		instructions: '指令',
	};

	/**
	 * 将单个偏离维度回滚到 preset 设定值（ADR-0035 turn 边界兜底回滚）。
	 * 返回是否真正执行了回滚（false = 该维度无对应回滚手段，跳过）。
	 */
	async function rollbackDimension(dim: string, ctx: ExtensionContext): Promise<boolean> {
		const p = effectivePolicy();
		if (!p) return false;
		switch (dim) {
			case 'model': {
				if (!p.provider || !p.model) return false;
				const m = ctx.modelRegistry.find(p.provider, p.model);
				if (!m) return false;
				await pi.setModel(m);
				return true;
			}
			case 'thinking': {
				if (!p.thinkingLevel) return false;
				pi.setThinkingLevel(p.thinkingLevel);
				return true;
			}
			case 'tools': {
				// 三态（ADR-0071）：未声明 = 无事可做；`[]` 是真实断言（回滚到空集）；
				// 非空白名单但全部未注册 = 无法判定，跳过。
				if (p.tools === undefined) return false;
				if (p.tools.length > 0 && validToolNames(p.tools).length === 0) return false;
				const api = (globalThis as { __toolsApi?: { setOverlay?: (t: string[]) => void } })
					.__toolsApi;
				if (!api?.setOverlay) return false;
				// 回滚写入声明名（非「当前已注册」过滤集），保持封闭集语义与 applyPreset 一致。
				api.setOverlay(p.tools);
				return true;
			}
			case 'skills': {
				if (p.skills === undefined) return false;
				const api = (globalThis as { __skillsApi?: { setOverlay?: (s: string[]) => void } })
					.__skillsApi;
				if (!api?.setOverlay) return false;
				// 过滤无效技能名后回滚（[] 仍表示「全部禁止」）。
				api.setOverlay(validSkillNames(p.skills));
				return true;
			}
			case 'instructions': {
				if (!p.instructions) return false;
				const api = (
					globalThis as {
						__promptEditorApi?: { clearOverride?: (k: string) => boolean };
					}
				).__promptEditorApi;
				if (!api?.clearOverride) return false;
				return api.clearOverride('preset_instructions:preset');
			}
			default:
				return false;
		}
	}

	/**
	 * turn 边界兜底回滚（ADR-0049 决策 4）：preset 激活即硬约束；
	 * 前置守卫已拒绝三子工具的写操作，此处兜底「第三方绕过入口直接改状态」的残留偏离。
	 */
	async function rollbackDrift(ctx: ExtensionContext): Promise<void> {
		if (!activePreset || !activePresetName) return;
		const details = detectDriftDetails(ctx);
		if (details.length === 0) return;
		const events: DriftEventRecord[] = [];
		const time = new Date().toISOString();
		const sessionId = currentSessionId(ctx);
		const toolMeta = pi.getAllTools();
		const defaultSelection = (
			globalThis as { __toolsApi?: { getDefaultSelection?: () => string[] } }
		).__toolsApi?.getDefaultSelection?.();
		const defaultKey = defaultSelection ? [...defaultSelection].sort().join('\u0000') : '';
		const pushEvent = (
			detail: (typeof details)[number],
			item: string,
			direction: 'added' | 'removed',
			writerCategory: DriftEventRecord['writerCategory'],
			extension?: { id: string; scope?: string; origin?: string },
		) => {
			events.push({
				time,
				sessionId,
				project: ctx.cwd,
				presetSource: activeSource ?? 'manual',
				preset: activePresetName ?? '',
				dimension: detail.dimension,
				item,
				direction,
				writerCategory,
				...(extension ? { extensionId: extension.id } : {}),
				...(extension?.scope ? { extensionScope: extension.scope } : {}),
				...(extension?.origin ? { extensionOrigin: extension.origin } : {}),
				expected: detail.expected,
				actual: detail.actual,
			});
		};
		for (const detail of details) {
			const rolledBack = await rollbackDimension(detail.dimension, ctx);
			if (!rolledBack) continue;
			const label = DIMENSION_LABEL[detail.dimension] ?? detail.dimension;
			ctx.ui.notify(`preset 已锁定，「${label}」偏离已被改回`, 'warning');
			if (detail.dimension === 'tools') {
				const actualKey = [...detail.actual].sort().join('\u0000');
				const sessionRestore = Boolean(defaultKey) && actualKey === defaultKey;
				for (const item of detail.added) {
					const meta = toolMeta.find((t) => t.name === item);
					const path = meta?.sourceInfo?.path;
					const source = meta?.sourceInfo?.source;
					// ADR-0181 D6：**工具提供者 ≠ 写者**。`sourceInfo.path` 只说明「这个工具由谁
					// 提供」，不说明「谁把活动集改成了这样」（也可能是其它扩展重置活动集、宿主
					// 会话装载，或 preset 自身之外的另一位写入者）。没有写者证据时只能记
					// unattributed，让 `disableEligible=false`——不猜最可能的扩展。提供者身份仍
					// 作为「来源证据」保留（面板按提供者展示，不构成停用建议）。
					const provider =
						path && !path.startsWith('builtin:') && source !== 'builtin'
							? {
									id: path,
									scope: meta?.sourceInfo?.scope,
									origin: meta?.sourceInfo?.origin,
								}
							: undefined;
					if (sessionRestore) {
						pushEvent(detail, item, 'added', 'session-restore');
					} else if (provider) {
						pushEvent(detail, item, 'added', 'unattributed', provider);
					} else if (!activationToolNames.has(item)) {
						pushEvent(detail, item, 'added', 'dynamic-registration');
					} else {
						pushEvent(detail, item, 'added', 'unattributed');
					}
				}
				for (const item of detail.removed) {
					pushEvent(
						detail,
						item,
						'removed',
						sessionRestore ? 'session-restore' : 'unattributed',
					);
				}
			} else if (detail.dimension === 'skills') {
				for (const item of detail.added) pushEvent(detail, item, 'added', 'unattributed');
				for (const item of detail.removed)
					pushEvent(detail, item, 'removed', 'unattributed');
			} else {
				// model/thinking/instructions：期望值未生效 = 缺失（非「多出」，面板文案随 direction 变）
				const changed = detail.actual[0] ?? 'changed';
				pushEvent(detail, detail.dimension, 'removed', 'unattributed');
				log.info('preset drift other dimension', { dimension: detail.dimension, changed });
			}
		}
		if (events.length > 0) {
			try {
				appendDriftEvents(ctx.cwd, events);
				log.info('preset drift recorded', { count: events.length });
			} catch (err) {
				log.warn('preset drift record failed', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	function updateStatus(ctx: ExtensionContext) {
		if (activePresetName) {
			const drift = detectDrift(ctx);
			const tempDims = Object.entries(tempOverrides)
				.filter(([, v]) => v !== undefined)
				.map(([k]) => k);
			const suffix =
				`${drift.length > 0 ? ` (已偏离:${drift.join('/')})` : ''}` +
				`${tempDims.length > 0 ? ` (临时:${tempDims.join('/')})` : ''}`;
			// 来源标记（ADR-0072 D7）：策略链下的「项目默认」与手动切换必须可区分，
			// 否则用户以为切走了、下次启动又被拉回来。
			const sourceLabel =
				activeSource === 'cwd-chain'
					? '(项目文件)'
					: activeSource === 'flag'
						? '(flag)'
						: '';
			// 空集标记（ADR-0071 D4「必须能一眼看出」）：`tools: []` 激活后工具全消失、
			// `/tools` 也救不回，状态栏若只有名字，现场表现就像「坏了」。
			const emptyTools = activePreset?.tools?.length === 0 ? '(工具:空集)' : '';
			// 展示名（状态栏只放给人看的名字）：链 = 链文件里的 `name` 或最近一层目录名，
			// 具名 preset = 名字本身；身份 `activePresetName` 不出现在这里（见 CHAIN_PRESET_ID）。
			const shownName = activeLabel ?? activePresetName;
			ctx.ui.setStatus(
				'preset',
				ctx.ui.theme.fg(
					'accent',
					`| 预设:${shownName}${sourceLabel}${emptyTools}${suffix}`,
				),
			);
		} else {
			ctx.ui.setStatus('preset', undefined);
		}
	}

	log.debug('registerShortcut');
	async function handleShowSelector(ctx: ExtensionContext): Promise<void> {
		await showPresetSelector(ctx);
	}
	// session_start 时注册（消除加载顺序竞险：hub 在所有扩展工厂函数执行后才挂载）
	pi.on('session_start', () => {
		const shortcutHub = (globalThis as any).__shortcutsApi;
		if (shortcutHub?.register) {
			shortcutHub.register({
				name: 'preset',
				keys: ['p'],
				description: '打开 preset 选择面板',
				handler: handleShowSelector,
			});
		} else {
			pi.registerShortcut(Key.ctrlShift('p'), {
				description: '打开 preset 选择面板',
				handler: handleShowSelector,
			});
		}
	});

	// Register /preset command
	log.debug('registerCommand: preset');
	pi.registerCommand('mode', {
		description: '临时切换 model+thinking 组合（会话级，不落盘 preset）',
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				// 非交互没有面板：给与面板 `?` 同源的文本帮助（ADR-0144 D5），别静默返回
				ctx.ui.notify(renderModeHelpText(), 'info');
				return;
			}
			const picked = await pickModel(ctx);
			if (!picked) return;
			const opts = THINKING_LEVELS.map((l) => ({ value: l, label: l }));
			const thinking = await showSelect<
				'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
			>(ctx, '选择思考级别', opts);
			if (!thinking) return;
			const model = ctx.modelRegistry.find(picked.provider, picked.modelId);
			if (model) {
				const success = await pi.setModel(model);
				if (success) {
					pi.setThinkingLevel(thinking.value);
				} else {
					ctx.ui.notify(
						`缺少 ${picked.provider}/${picked.modelId} 的 API key`,
						'warning',
					);
				}
			}
			// 偏离刷新交给 model_select / thinking_level_select 事件（setModel/setThinkingLevel 会触发）。
			// 此处不手动 updateStatus：setModel 后 ctx.model 尚未更新，手动检测会漏掉 model 偏离。
		},
	});

	// ── ADR-0181：锁定项选择、临时突破、证据提升与漂移治理 ──────────────────
	/**
	 * 切换预选的差异说明（ADR-0181 D1）：必须给出**会一并改变**的工具/技能/模型/思考等级，
	 * 而不是一个计数——用户要能看出这次切换会失去什么。只列与当前生效策略不同的维度。
	 */
	function describeSwitchTarget(target: Preset): string {
		const current = effectivePolicy();
		const diffDimension = (
			label: string,
			cur: string[] | undefined,
			next: string[] | undefined,
		): string | null => {
			if (cur === undefined && next === undefined) return null;
			const curSet = new Set(cur ?? []);
			const nextSet = new Set(next ?? []);
			if (
				cur !== undefined &&
				next !== undefined &&
				curSet.size === nextSet.size &&
				[...curSet].every((x) => nextSet.has(x))
			) {
				return null;
			}
			if (next === undefined) return `${label}：解除限制（不再锁定）`;
			if (next.length === 0) return `${label}：空集（全部禁用）`;
			if (cur === undefined) return `${label}：封闭白名单 ${next.join(', ')}（其余全部禁用）`;
			const added = next.filter((x) => !curSet.has(x));
			const removed = cur.filter((x) => !nextSet.has(x));
			return `${label}：启用[${added.join(', ') || '无'}] 停用[${removed.join(', ') || '无'}]`;
		};
		// 标量维度（模型/思考等级）同样要比对两侧：目标未声明时会**解除**当前锁定，
		// 只输出目标值会把这种「会一并改变」的维度从摘要里漏掉（ADR-0181 D1）。
		const diffScalar = (
			label: string,
			cur: string | undefined,
			next: string | undefined,
		): string | null => {
			if (cur === next) return null;
			if (cur === undefined) return `${label}：${next}`;
			if (next === undefined) return `${label}：解除锁定`;
			return `${label}：${cur} → ${next}`;
		};
		const curModel =
			current?.provider && current.model ? `${current.provider}/${current.model}` : undefined;
		const nextModel =
			target.provider && target.model ? `${target.provider}/${target.model}` : undefined;
		const parts = [
			diffDimension('工具', current?.tools, target.tools),
			diffDimension('技能', current?.skills, target.skills),
			diffScalar('模型', curModel, nextModel),
			diffScalar('thinking', current?.thinkingLevel, target.thinkingLevel),
		].filter((x): x is string => Boolean(x));
		return parts.length > 0 ? `切换后 ${parts.join(' · ')}` : '切换后各维度与当前一致';
	}

	function findSwitchCandidates(dimension: 'tools' | 'skills', item: string, enable: boolean) {
		return listScopedPresets()
			.filter((s) => s.name !== activePresetName && s.name !== CHAIN_PRESET_ID)
			.filter((s) => {
				const list = s.preset[dimension];
				if (list === undefined) return true;
				return enable ? list.includes(item) : !list.includes(item);
			})
			.map((s) => ({
				name: s.name,
				label: s.name,
				summary: describeSwitchTarget(s.preset),
			}));
	}

	async function switchPresetForToggle(name: string, ctx: ExtensionContext): Promise<boolean> {
		await applySelection(name, ctx);
		return activePresetName === name;
	}

	function temporaryOverride(
		dimension: 'tools' | 'skills',
		item: string,
		enable: boolean,
		ctx: ExtensionContext,
	): boolean {
		if (!activePreset || !activePresetName) return false;
		const baseList = activePreset[dimension];
		if (baseList === undefined) return false;
		const current = tempOverrides[dimension] ?? baseList;
		let next: string[];
		if (enable) {
			if (current.includes(item)) return true;
			next = [...current, item];
		} else {
			if (!current.includes(item)) return true;
			next = current.filter((x) => x !== item);
		}
		// 改回 preset 原值时不能留下 `tempOverrides[dimension]`：否则 `effectivePolicy()`
		// 与 activePreset 已一致，状态栏却一直挂着「(临时:tools)」。
		const sameAsBase =
			next.length === baseList.length && next.every((x) => baseList.includes(x));
		if (sameAsBase) delete tempOverrides[dimension];
		else tempOverrides[dimension] = next;
		if (dimension === 'tools') applyToolsOverlay(next);
		else applySkillsOverlay(next);
		const source = activeSource === 'cwd-chain' ? 'cwd-chain' : 'named-preset';
		const presetId = activeSource === 'cwd-chain' ? CHAIN_PRESET_ID : activePresetName;
		try {
			recordPreferenceEvidence(ctx.cwd, {
				project: ctx.cwd,
				source,
				preset: presetId,
				dimension,
				item,
				direction: enable ? 'enable' : 'disable',
				sessionId: currentSessionId(ctx),
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.error('preference evidence record failed', { error: message });
			// 临时突破已生效（D1 确认一次即执行），但该次人工确认没进证据链：必须让用户看见，
			// 否则会以为它已计入 D3 的偏好建议。
			ctx.ui.notify(`临时突破已生效，但偏好证据未记录：${message}`, 'warning');
		}
		log.info('preset temporary override', {
			preset: activePresetName,
			dimension,
			item,
			enable,
			effectiveCount: next.length,
		});
		updateStatus(latestCtx ?? ctx);
		return true;
	}

	function recordManualChange(
		dimension: 'tools' | 'skills',
		item: string,
		enable: boolean,
		ctx: ExtensionContext,
	): void {
		if (activePreset) return;
		try {
			recordPreferenceEvidence(ctx.cwd, {
				project: ctx.cwd,
				source: 'no-preset',
				preset: '',
				dimension,
				item,
				direction: enable ? 'enable' : 'disable',
				sessionId: currentSessionId(ctx),
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.error('no-preset preference evidence record failed', { error: message });
			// 开关已生效（工具/技能集已改），但这次人工确认没进证据链：在屏上提示，不静默吞掉。
			ctx.ui.notify(`本次开关已生效，但偏好证据未记录：${message}`, 'warning');
		}
	}

	(
		globalThis as {
			__presetGovernanceApi?: {
				describeActive: () => { preset: string; reason: string } | null;
				findSwitchCandidates: typeof findSwitchCandidates;
				switchPreset: typeof switchPresetForToggle;
				temporaryOverride: typeof temporaryOverride;
				notifyHints: (ctx: ExtensionContext) => void;
				recordManualChange: typeof recordManualChange;
			};
		}
	).__presetGovernanceApi = {
		describeActive: () => {
			if (!activePreset) return null;
			const name = activeLabel ?? activePresetName ?? '';
			const scope = activePresetName
				? resolveScopedPreset(activePresetName)?.scope
				: undefined;
			let sourceText: string;
			if (activeSource === 'cwd-chain') {
				// ADR-0072 D4：链激活时必须指出是哪一层的 `.agents/preset.jsonc`，
				// 否则用户看不懂「凭什么是这个 preset 锁的」。
				const layer = pickChainLayerPath(chainBannerState?.chain.layers);
				sourceText = layer ? `目录策略链 ${layer}` : '目录策略链 (.agents/preset.jsonc)';
			} else if (activeSource === 'flag') {
				sourceText = '--preset 启动参数';
			} else if (scope === 'project') {
				sourceText = '项目级配置';
			} else if (scope === 'user') {
				sourceText = '用户级配置';
			} else if (scope === 'session') {
				sourceText = '会话级配置';
			} else {
				sourceText = '内置默认';
			}
			return {
				preset: name,
				reason: `来源：${sourceText}；该维度由此预设声明为封闭策略`,
			};
		},
		findSwitchCandidates,
		switchPreset: switchPresetForToggle,
		temporaryOverride,
		notifyHints: (ctx) => notifyGovernanceHints(ctx),
		recordManualChange,
	};

	function visiblePreferenceCandidates(cwd: string): PreferenceCandidate[] {
		// `listPreferenceCandidates` 已按项目过滤（证据库全局一份），这里只剔除目标 preset
		// 已经满足的候选。
		return listPreferenceCandidates(cwd).filter((c) => {
			if (c.source !== 'named-preset') return true;
			const scoped = resolveScopedPreset(c.preset);
			return !(
				scoped &&
				candidateSatisfiedByPreset(scoped.preset, c.dimension, c.item, c.direction)
			);
		});
	}

	function governanceCounts(cwd: string): { prefs: number; drift: number; undos: number } {
		return {
			prefs: visiblePreferenceCandidates(cwd).length,
			drift: listDriftCandidates(cwd).length,
			undos: listUndoRecords(cwd).length,
		};
	}

	/**
	 * 读治理计数。证据库损坏时 `loadEvidenceStore` 会抛（禁止静默覆写），这里作为 UI 边界
	 * 把失败转成可见的 error 通知，而不是假装「没有建议」。
	 */
	function readGovernanceCounts(
		ctx: ExtensionContext,
	): { prefs: number; drift: number; undos: number } | null {
		try {
			return governanceCounts(ctx.cwd);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log.error('governance store unreadable', { error: message });
			ctx.ui.notify(`治理数据读取失败：${message}`, 'error');
			return null;
		}
	}

	function notifyGovernanceHints(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		const counts = readGovernanceCounts(ctx);
		if (!counts) return;
		// 提示只针对「待看建议/报告」：已完成的写入会留下 90 天的撤销记录，计进 total 会让
		// 用户每次打开 /tools、/skills 都被同一条已确认动作反复打扰（且只能靠撤销消除）。
		const actionable = counts.prefs + counts.drift;
		if (actionable === 0) return;
		// D8：提示也留审计记录（谁被提示了哪些可看项）
		log.info('governance hints notified', {
			sessionId: currentSessionId(ctx),
			...counts,
		});
		ctx.ui.notify(
			`有 ${counts.prefs} 条偏好建议、${counts.drift} 条策略漂移报告可查看（打开 /preset）`,
			'info',
		);
	}

	function refreshFilePresets(ctx: ExtensionContext): void {
		try {
			const files = loadFilePresets(ctx.cwd);
			userPresets = files.user;
			projectPresets = files.project;
		} catch (err) {
			log.warn('reload file presets after governance write failed', {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	async function handlePreferenceCandidate(
		ctx: ExtensionContext,
		cand: PreferenceCandidate,
	): Promise<void> {
		const evidenceLine = `证据：${cand.count} 个独立会话确认（最近：${cand.lastAt}）；反向选择 ${cand.reverseCount} 次（最近：${cand.reverseLastAt ?? '无'}）`;
		const scopePick = await showPresetListPanel(ctx, {
			title: `偏好建议：${cand.direction === 'enable' ? '允许' : '禁止'} ${cand.dimension === 'tools' ? '工具' : '技能'}「${cand.item}」`,
			hint: `只写选定作用域；${evidenceLine}`,
			keys: '↑↓ 选择 · Enter 确认 · Esc 取消',
			items: [
				{
					value: 'project',
					label: '提升到项目级（默认）',
					detail: [
						cand.source === 'cwd-chain'
							? '写当前项目目录策略近层，不写共享祖先'
							: cand.source === 'no-preset'
								? '选择或新建项目级具名 preset，仅当前项目生效'
								: '写项目级同名 preset，仅当前项目生效',
						evidenceLine,
					],
					hint: 'Enter 进入确认页：写入选定作用域（项目级）',
				},
				{
					value: 'user',
					label: '提升到用户级（显式）',
					detail: ['跨项目生效；下一屏会展示影响与遮蔽提示', evidenceLine],
					hint: 'Enter 进入确认页：写入用户级并核对遮蔽影响',
				},
				{
					value: 'ignore',
					label: '忽略此建议',
					detail: ['不再提示这条偏好（保留证据；本面板无解除入口）', evidenceLine],
					hint: 'Enter 忽略此建议：保留证据，不再提示',
				},
				{
					value: 'cancel',
					label: '取消',
					detail: ['不改任何配置', evidenceLine],
					hint: 'Enter 取消：不改任何配置',
				},
			],
		});
		if (!scopePick || scopePick === 'cancel') {
			log.info('preset preference promotion cancelled', {
				sessionId: currentSessionId(ctx),
				candidate: cand.key,
				stage: 'scope',
			});
			return;
		}
		if (scopePick === 'ignore') {
			ignorePreferenceCandidate(ctx.cwd, cand.key);
			// D8：消失的候选必须留下「谁在何时忽略的」记录（ignored 列表只有 key，补日志）
			log.info('preset preference candidate ignored', {
				sessionId: currentSessionId(ctx),
				candidate: cand.key,
				dimension: cand.dimension,
				item: cand.item,
				direction: cand.direction,
			});
			ctx.ui.notify('已忽略这条偏好建议', 'info');
			return;
		}
		const scope = scopePick as PromotionScope;
		let targetPresetName: string | undefined;
		if (cand.source === 'no-preset') {
			const pool = scope === 'project' ? projectPresets : userPresets;
			const names = Object.keys(pool);
			const pick = await showPresetListPanel(ctx, {
				title: `无 preset 偏好：选择${scope === 'project' ? '项目级' : '用户级'}具名 preset`,
				hint: '选择已有 preset 或明确新建；不接管启动规则',
				keys: '↑↓ 选择 · Enter 确认 · Esc 取消',
				items: [
					...names.map((n) => ({
						value: `use:${n}`,
						label: `加入预设「${n}」`,
						detail: [
							`写${scope === 'project' ? '项目级' : '用户级'}同名 preset`,
							evidenceLine,
						],
						hint: 'Enter 选定该 preset 并进入确认页',
					})),
					{
						value: 'new',
						label: '新建一套 preset…',
						detail: ['明确创建并写入；不接管启动规则', evidenceLine],
						hint: 'Enter 输入新 preset 名称',
					},
					{
						value: 'cancel',
						label: '取消',
						detail: ['不改配置', evidenceLine],
						hint: 'Enter 取消：不改配置',
					},
				],
			});
			if (!pick || pick === 'cancel') {
				log.info('preset preference promotion cancelled', {
					sessionId: currentSessionId(ctx),
					candidate: cand.key,
					stage: 'target-preset',
				});
				return;
			}
			if (pick === 'new') {
				const input = await showTextInput(
					ctx,
					`新${scope === 'project' ? '项目级' : '用户级'} preset 名称`,
				);
				const name = input?.trim();
				if (!name) {
					log.info('preset preference promotion cancelled', {
						sessionId: currentSessionId(ctx),
						candidate: cand.key,
						stage: 'preset-name',
					});
					return;
				}
				targetPresetName = name;
			} else if (pick.startsWith('use:')) {
				targetPresetName = pick.slice('use:'.length);
			}
			if (!targetPresetName) return;
		}
		const selectedPresetName = cand.source === 'no-preset' ? targetPresetName : cand.preset;
		const existingTarget = selectedPresetName
			? scope === 'project'
				? projectPresets[selectedPresetName]
				: userPresets[selectedPresetName]
			: undefined;
		// 基底必须按**目标作用域**取：`resolveScopedPreset` 的优先级是 session > project > user，
		// 拿它当用户级写入的基底会把项目级/会话级定义整份拷进用户配置、跨项目生效。
		// 用户级没有同名定义时不给基底（拒绝而不是拷贝）；项目级仍允许把用户级定义落成本地覆盖。
		const basePreset =
			cand.source === 'named-preset'
				? scope === 'project'
					? (projectPresets[cand.preset] ?? resolveScopedPreset(cand.preset)?.preset)
					: userPresets[cand.preset]
				: existingTarget;
		// 目标配置里没有同名 preset 时，写入的是整份基底（不只改动的那一维）：
		// 把基底来源作用域交给计划生成器，供确认页披露（ADR-0181 D5）。
		const userFile = presetConfigPaths(ctx.cwd).userFile;
		let basePresetOrigin: string | undefined;
		if (cand.source === 'named-preset' && scope === 'project' && !projectPresets[cand.preset]) {
			const scoped = resolveScopedPreset(cand.preset);
			if (scoped?.scope === 'session') basePresetOrigin = '会话级 preset';
			else if (scoped?.scope === 'user')
				basePresetOrigin = existsSync(userFile) ? '用户级 preset' : '内置默认 preset';
		} else if (scope === 'user' && !existsSync(userFile)) {
			basePresetOrigin = '内置默认 preset';
		}
		const allItems =
			cand.dimension === 'tools'
				? pi.getAllTools().map((t) => t.name)
				: ((
						globalThis as { __skillsApi?: { getSkillNames?: () => string[] } }
					).__skillsApi?.getSkillNames?.() ?? []);
		const plan = buildPreferencePromotionPlan({
			cwd: ctx.cwd,
			candidate: cand,
			scope,
			basePreset,
			basePresetOrigin,
			allItems,
			targetPresetName,
			// 用户配置文件不存在时以内存里的生效集合（内置默认 preset）为基底，
			// 否则首次提升只写出被改的那一个 preset，implement/raw 会从用户配置里消失。
			...(scope === 'user' ? { absentRoot: userPresets } : {}),
		});
		if (!plan.canApply) {
			ctx.ui.notify(plan.reason ?? '当前无法生成这次改动', 'warning');
			return;
		}
		const ok = await showPresetConfirmPanel(ctx, {
			title: `确认提升：${plan.summary}`,
			details: plan.details,
			hint: '确认后写入选定作用域；写入前会校验目标配置，目标规则变化会拒绝',
			context: `确认对象：${plan.summary}`,
			confirmLabel: '确认提升',
		});
		if (!ok) {
			log.info('preset preference promotion cancelled', {
				sessionId: currentSessionId(ctx),
				candidate: cand.key,
				stage: 'confirm',
			});
			return;
		}
		const res = commitConfigPlan(ctx.cwd, plan);
		if (!res.ok) {
			ctx.ui.notify(res.reason ?? '写入失败', 'error');
			return;
		}
		refreshFilePresets(ctx);
		ctx.ui.notify(`已写入 ${plan.targetPath}`, 'info');
		log.info('preset preference promoted', {
			candidate: cand.key,
			scope,
			targetPath: plan.targetPath,
		});
	}

	async function handleUndo(ctx: ExtensionContext, undoId: string): Promise<void> {
		const undo = listUndoRecords(ctx.cwd).find((u) => u.id === undoId);
		if (!undo) {
			ctx.ui.notify('找不到撤销记录', 'warning');
			return;
		}
		const ok = await showPresetConfirmPanel(ctx, {
			title: `撤销：${undo.summary}`,
			details: [
				`目标：${undo.targetPath}`,
				'只移除/恢复本次提升改动并保留后续无关编辑；目标规则已变化时拒绝执行',
				'撤销同样是一次受控写入，确认后生效',
			],
			hint: '只回滚本次提升改动，保留后续无关编辑；目标规则变化会拒绝',
			context: `确认对象：${undo.summary}`,
			confirmLabel: '确认撤销',
		});
		if (!ok) {
			log.info('preset governance undo cancelled', {
				sessionId: currentSessionId(ctx),
				id: undo.id,
				targetPath: undo.targetPath,
			});
			return;
		}
		const res = applyUndoRecord(ctx.cwd, undo.id);
		if (!res.ok) {
			ctx.ui.notify(res.reason ?? '撤销失败', 'error');
			return;
		}
		refreshFilePresets(ctx);
		ctx.ui.notify('已撤销该次写入', 'info');
		log.info('preset governance undo', { id: undo.id, targetPath: undo.targetPath });
	}

	async function showDriftReport(ctx: ExtensionContext, cand: DriftCandidate): Promise<void> {
		// 归因类别不是「扩展写者」时，扩展路径只是该项的**提供者**——不能写成「扩展」，
		// 否则报告读起来像已归因到具体写者（ADR-0181 D6：归因不明不暗示最可能的扩展）。
		const providerLabel = cand.writerCategory === 'extension-tool-provider' ? '扩展' : '提供者';
		const detailLines = [
			`目标项：${cand.dimension}:${cand.item}`,
			`方向：${cand.direction === 'added' ? '多出' : '缺失'}`,
			`次数：${cand.count} 次 / ${cand.sessions} 个会话`,
			`来源类别：${cand.writerCategory}`,
			cand.extensionId
				? `${providerLabel}：${cand.extensionName ?? '未知'}（${cand.extensionId}）`
				: '写者证据：无（未观察到可归因的写者身份）',
			...(cand.extensionOrigin || cand.extensionScope
				? [
						`加载来源：origin=${cand.extensionOrigin ?? '未知'} scope=${cand.extensionScope ?? '未知'}`,
					]
				: []),
			`期望：${cand.expected.join(', ') || '(空)'}`,
			`实际：${cand.actual.join(', ') || '(空)'}`,
		];
		if (!cand.disableEligible) {
			const disabledReason = `归因/可控性不足：${cand.disabledReason ?? '不提供停用建议'}`;
			await showPresetListPanel(ctx, {
				title: '策略漂移报告（仅报告）',
				hint: `仅报告，不改配置；${disabledReason}`,
				keys: 'Enter 关闭 · Esc 关闭',
				items: [
					{
						value: 'ok',
						label: '知道了',
						detail: [disabledReason, ...detailLines],
						hint: 'Enter/Esc 关闭报告；不改配置',
					},
				],
			});
			return;
		}
		// 只提供「所选作用域的 Pi 配置确实能控制该扩展」的作用域（ADR-0181 D5/D7）：
		// 控制不了的写进去就是无效按钮。
		const scopeOptions: GovernancePanelItem[] = [];
		if (cand.disableScopes.includes('project')) {
			scopeOptions.push({
				value: 'project',
				label: '停用扩展（项目级，默认）',
				detail: ['写项目级 Pi 配置；下次启动或 /reload 生效', ...detailLines],
				hint: 'Enter 进入停用确认页（项目级）',
			});
		}
		if (cand.disableScopes.includes('user')) {
			scopeOptions.push({
				value: 'user',
				label: '停用扩展（用户级，作用于本机所有项目）',
				detail: [
					cand.disableScopes.includes('project')
						? '跨项目生效；写用户级 Pi 配置'
						: '该扩展由用户级目录加载，项目级配置控制不了它；写用户级 Pi 配置',
					...detailLines,
				],
				hint: 'Enter 进入停用确认页（用户级）',
			});
		}
		const pick = await showPresetListPanel(ctx, {
			title: '策略漂移：可停用扩展',
			hint: '只在能控制该扩展的作用域提供停用动作；写配置前会再次确认',
			keys: '↑↓ 选择 · Enter 确认 · Esc 取消',
			items: [
				...scopeOptions,
				{
					value: 'report',
					label: '仅查看报告',
					detail: ['不改配置', ...detailLines],
					hint: 'Enter 查看完整报告（不改配置）',
				},
				{
					value: 'cancel',
					label: '取消',
					detail: ['不改配置', ...detailLines],
					hint: 'Enter 取消：不改配置',
				},
			],
		});
		if (!pick || pick === 'cancel') {
			log.info('preset drift report dismissed', {
				sessionId: currentSessionId(ctx),
				candidate: cand.key,
			});
			return;
		}
		if (pick === 'report') {
			await showPresetListPanel(ctx, {
				title: '策略漂移报告',
				hint: '仅查看报告，不改配置',
				keys: 'Enter 关闭 · Esc 关闭',
				items: [
					{
						value: 'ok',
						label: '知道了',
						detail: detailLines,
						hint: 'Enter/Esc 关闭报告；不改配置',
					},
				],
			});
			return;
		}
		if (!cand.extensionId) return;
		const scope = pick as PromotionScope;
		const plan = buildDisableExtensionPlan({
			cwd: ctx.cwd,
			extensionPath: cand.extensionId,
			extensionName: cand.extensionName,
			scope,
			observedCount: cand.count,
			affectedItems: [cand.item],
			sourceScope: cand.extensionScope,
			sourceOrigin: cand.extensionOrigin,
			candidateKey: cand.key,
		});
		if (!plan.canApply) {
			ctx.ui.notify(plan.reason ?? '当前作用域无法停用该扩展', 'warning');
			return;
		}
		const ok = await showPresetConfirmPanel(ctx, {
			title: `确认停用扩展：${cand.extensionName ?? cand.extensionId}`,
			details: plan.details,
			hint: '写入 Pi 配置；下次启动或 /reload 生效',
			context: `确认对象：${cand.extensionName ?? cand.extensionId}（${scope === 'project' ? '项目级' : '用户级'}）`,
			confirmLabel: '确认停用',
		});
		if (!ok) {
			log.info('extension disable cancelled', {
				sessionId: currentSessionId(ctx),
				extension: cand.extensionId,
				scope,
			});
			return;
		}
		const res = commitConfigPlan(ctx.cwd, plan);
		if (!res.ok) {
			ctx.ui.notify(res.reason ?? '写入失败', 'error');
			return;
		}
		ctx.ui.notify(`已写入 ${plan.targetPath}（下次启动或 /reload 生效）`, 'info');
		log.info('extension disable planned via pi settings', {
			extension: cand.extensionId,
			targetPath: plan.targetPath,
		});
	}

	async function showGovernanceHub(ctx: ExtensionContext): Promise<'preset' | 'close'> {
		let initialView: Partial<PresetGovernanceView> | undefined;
		while (ctx.hasUI) {
			const prefs = visiblePreferenceCandidates(ctx.cwd);
			const drifts = listDriftCandidates(ctx.cwd);
			const undos = listUndoRecords(ctx.cwd);
			const prefItems: GovernancePanelItem[] = [];
			for (const cand of prefs) {
				const sourceLabel =
					cand.source === 'cwd-chain'
						? '目录策略链'
						: cand.source === 'no-preset'
							? '无 preset 偏好'
							: `预设 ${cand.preset}`;
				prefItems.push({
					value: `pref:${cand.key}`,
					label: `偏好建议：${cand.direction === 'enable' ? '允许' : '禁止'} ${cand.dimension}:${cand.item}`,
					detail: [
						`${cand.count} 个会话 · 最近 ${cand.lastAt} · 反向 ${cand.reverseCount} · ${sourceLabel}`,
					],
					hint: 'Enter 查看证据并选择作用域（项目级/用户级/忽略/取消）',
				});
			}
			const driftItems: GovernancePanelItem[] = [];
			for (const cand of drifts) {
				driftItems.push({
					value: `drift:${cand.key}`,
					label: `漂移报告：${cand.dimension}:${cand.item} ${cand.direction === 'added' ? '多出' : '缺失'} ×${cand.count}`,
					detail: [
						`${cand.sessions} 个会话 · ${cand.writerCategory}${cand.disableEligible ? ' · 可停用扩展' : ' · 仅报告'}`,
					],
					hint: 'Enter 查看报告与其允许的后续动作',
				});
			}
			const undoItems: GovernancePanelItem[] = [];
			for (const undo of undos) {
				undoItems.push({
					value: `undo:${undo.id}`,
					label: `撤销：${undo.summary}`,
					detail: [undo.targetPath],
					hint: 'Enter 查看撤销影响并确认',
				});
			}
			const result = await showPresetGovernancePanel(
				ctx,
				{ prefs: prefItems, drifts: driftItems, undos: undoItems },
				initialView,
			);
			if (!result || result.action === 'close') {
				log.info('preset governance hub closed', {
					sessionId: currentSessionId(ctx),
					prefs: prefs.length,
					undos: undos.length,
				});
				return 'close';
			}
			initialView = result.view;
			if (result.action === 'open-preset') return 'preset';
			const picked = result.value;
			if (picked.startsWith('pref:')) {
				const key = picked.slice('pref:'.length);
				const cand = prefs.find((c) => c.key === key);
				if (cand) await handlePreferenceCandidate(ctx, cand);
				continue;
			}
			if (picked.startsWith('drift:')) {
				const key = picked.slice('drift:'.length);
				const cand = drifts.find((c) => c.key === key);
				if (cand) await showDriftReport(ctx, cand);
				continue;
			}
			if (picked.startsWith('undo:')) {
				await handleUndo(ctx, picked.slice('undo:'.length));
				continue;
			}
		}
		return 'close';
	}

	pi.registerCommand('preset', {
		description: '切换预设配置',
		handler: async (args, ctx) => {
			// If preset name provided, apply directly
			if (args?.trim()) {
				const name = args.trim();
				const scoped = resolveScopedPreset(name);

				if (!scoped) {
					// `governance` 是显式治理入口（撤销记录会留 90 天，不能靠每次 `/preset`
					// 强制弹面板来暴露，见下面的 prefs/drift 门）；同名 preset 存在时以 preset 为准。
					if (name === 'governance') {
						if (!ctx.hasUI) {
							ctx.ui.notify(renderPresetHelpText(), 'info');
							return;
						}
						const next = await showGovernanceHub(ctx);
						if (next === 'preset') await showPresetSelector(ctx);
						return;
					}
					const available =
						listScopedPresets()
							.map((s) => s.name)
							.join(', ') || '(未定义)';
					ctx.ui.notify(`未知预设 "${name}"。可用：${available}`, 'error');
					return;
				}

				// 走 applySelection：含陈旧引用交互式修复（ADR-0065）
				await applySelection(name, ctx);
				return;
			}

			// Otherwise show selector
			if (!ctx.hasUI) {
				// 非交互没有面板：给与面板 `?` 同源的文本帮助（ADR-0144 D5）。
				// 带参数的 `/preset <名>` 已在上面直接应用，不受这里影响。
				ctx.ui.notify(renderPresetHelpText(), 'info');
				return;
			}
			// 默认入口始终是预设现状与选择；建议/漂移只体现在页签数量，不抢占首屏。
			await showPresetSelector(ctx);
		},
	});

	// instructions 改为经 prompt-editor 的 preset_instructions 组件注入（ADR-0035 决策 1）：
	// 本扩展不再在 before_agent_start 直接追加，prompt-editor 的 rebuildPrompt
	// 通过组件追加并支持 /prompt 覆盖。经 globalThis.__presetApi 暴露 instructions，
	// 供 prompt-editor 的 discoverComponents 读取。
	(
		globalThis as {
			__presetApi?: {
				getInstructions?: () => string | null;
				/** 只读快照（ADR-0171 D4）：外部据此判断「谁在写 model」，无任何写方法。 */
				getState?: () => {
					name: string;
					label?: string;
					source?: string;
					dimensions: {
						model: boolean;
						thinking: boolean;
						tools: boolean;
						skills: boolean;
						instructions: boolean;
					};
				} | null;
			};
		}
	).__presetApi = {
		getInstructions: () => activePreset?.instructions ?? null,
		getState: () => {
			if (!activePresetName || !activePreset) return null;
			return {
				name: activePresetName,
				label: activeLabel ?? activePresetName,
				source: activeSource ?? 'manual',
				dimensions: {
					model: Boolean(activePreset.model),
					thinking: activePreset.thinkingLevel !== undefined,
					tools: activePreset.tools !== undefined,
					skills: activePreset.skills !== undefined,
					instructions: Boolean(activePreset.instructions),
				},
			};
		},
	};

	// 子工具锁死（ADR-0049 决策 4）：preset 激活期间，tools/skills/instructions
	// 的写操作一律拒绝并告警；非激活态放行（用户自由维护基础层）。
	(
		globalThis as {
			__presetGuard?: {
				canModify: (
					dimension: string,
					nextValue?: unknown,
				) => { allowed: boolean; reason?: string };
			};
		}
	).__presetGuard = {
		// 按维度锁定（ADR-0049 「激活即锁定」的修正）：只锁 preset **真正声明了**的维度。
		// 未声明的维度不锁定——否则「不约束却锁死」：例如 implement 不声明 tools，
		// 却仍禁止 /tools 写操作，用户会得到一个自己不该被限制的面板。
		canModify: (dimension: string) => {
			if (!activePreset) return { allowed: true };
			if (!isDimensionDeclared(activePreset, dimension)) return { allowed: true };
			const label = DIMENSION_LABEL[dimension] ?? dimension;
			return {
				allowed: false,
				reason: `preset「${activeLabel ?? activePresetName ?? ''}」已激活，${label} 修改不被允许（请先编辑或清除预设）`,
			};
		},
	};

	// ── 目录级策略链（ADR-0072）──────────────────────────────────────────────
	const CHAIN_WIDGET_KEY = 'preset-chain';
	/** 启动横幅是否已挂上（首个 turn_start 时清除，避免长期占屏）。 */
	let chainBannerVisible = false;
	/**
	 * 链在 `session_start` 解析时拿不到技能基线（清单要到首次 `before_agent_start`，ADR-0065），
	 * 故把这次解析挂起，等基线可用时补算 `skills` 修饰项、校验技能名（见 `replayChainSkills`）。
	 */
	let pendingChainSkills: { files: PolicyFileResult[]; chain: ChainResult } | undefined;
	/**
	 * 启动横幅的绘制输入。
	 *
	 * 需要留着：冷启动时技能基线还没就绪，「排除(相对无管控)」里的技能一栏算不出来，
	 * 首轮补算（`replayChainSkills`）后要用**补算过的链**重新绘制同一块横幅
	 * （提示行由链现算，见 `chainReportNotes`，不保留冷启动时的快照）。
	 */
	let chainBannerState:
		{ chain: ChainResult; modelNote?: string; overriddenByFlag: boolean } | undefined;
	/**
	 * 首轮补算后需要重画横幅。
	 *
	 * **不能在 `before_agent_start` 里直接画**：紧随其后的 `turn_start` 会把启动横幅清掉
	 * （避免长期占屏），画了也看不见。故这里只记标记，由 `turn_start` 在清理**之后**补画——
	 * 横幅因此多留一个回合，但那是「补算结果真的可见」的唯一时机。
	 */
	let chainBannerNeedsRepaint = false;

	/**
	 * 链解析的基线。工具基线来自 `tools.ts` 的「默认工具选择」；技能基线用 `knownSkillNames()`
	 * （`undefined` = 未知/未就绪，见 `ResolveChainOptions.baseSkills`）。
	 */
	function chainResolveOptions(): ResolveChainOptions {
		const toolsApi = (globalThis as { __toolsApi?: { getDefaultSelection?: () => string[] } })
			.__toolsApi;
		const baseTools = toolsApi?.getDefaultSelection?.();
		if (!baseTools) {
			// __toolsApi 由本扩展的 tools.ts 先注册，正常不可达。真到了这里说明装配坏了：
			// 用活动集当基线是**近似**（会话恢复后活动集可能已被旧限制影响），必须留痕，
			// 否则策略链的 `+/-` 修饰项会静默少算条目。
			log.warn(
				'preset-chain: __toolsApi.getDefaultSelection 不可用，工具基线退化为当前活动集（+/- 可能少算）',
			);
		}
		// 技能清单要到首次 `before_agent_start` 才就绪（ADR-0065）：未就绪时必须传 undefined，
		// 不能传 `[]`——空集会把链文件里的 `-x` 反转成「全禁」、`+x` 反转成「只留 x」。
		const skills = knownSkillNames();
		return {
			baseTools: baseTools ?? pi.getActiveTools(),
			baseSkills: skills.trustworthy ? skills.known : undefined,
		};
	}

	/**
	 * 模型解析不到时把 (provider, model) 整对摘掉（ADR-0072 D6：该对不生效，不阻塞启动）。
	 * 返回给横幅展示的说明。
	 */
	function dropUnresolvedModel(chain: ChainResult, ctx: ExtensionContext): string | undefined {
		const { provider, model } = chain.policy;
		if (!provider || !model) return undefined;
		if (ctx.modelRegistry.find(provider, model)) return undefined;
		delete chain.policy.provider;
		delete chain.policy.model;
		return `模型 ${provider}/${model} 本机未配置（该对不生效，沿用当前模型）`;
	}

	/**
	 * 未注册的工具/技能（ADR-0072 D6：忽略但必须可见；技能清单未就绪时不判定）。
	 * 返回两类：`notes` = 真需要处理的（warn），`infoNotes` = 正常流程的中间态（info）。
	 */
	function chainUnknownNotes(chain: ChainResult): { notes: string[]; infoNotes: string[] } {
		const notes: string[] = [];
		const infoNotes: string[] = [];
		const knownTools = new Set(pi.getAllTools().map((t) => t.name));
		const unregistered = (chain.policy.tools ?? []).filter((t) => !knownTools.has(t));
		if (unregistered.length > 0) {
			notes.push(`未注册工具（稍后注册则生效）: ${unregistered.join(', ')}`);
		}
		// 技能清单要等首次 before_agent_start 才就绪（ADR-0065）：未就绪时判定会把
		// 声明的技能全部误报为「不存在」。
		const { known, trustworthy } = knownSkillNames();
		if (trustworthy) {
			const knownSet = new Set(known);
			const unknown = (chain.policy.skills ?? []).filter((s) => !knownSet.has(s));
			if (unknown.length > 0) notes.push(`不存在的技能: ${unknown.join(', ')}`);
		}
		if (chain.skillsDeferred.length > 0) {
			// 正常流程（首个回合即补算），不是需要处理的问题：走 info，避免 warn 级日志每次冷启动都出现。
			infoNotes.push(
				`技能清单尚未加载，以下层的 skills +/- 修饰项推迟到本会话首个回合补算: ${chain.skillsDeferred.join(', ')}`,
			);
		}
		return { notes, infoNotes };
	}

	/**
	 * 本机技能名（权威来源）：`pi.getCommands()` 直读资源加载器清单，**不受**
	 * `event.systemPromptOptions.skills` 的就地裁剪影响（AGENTS.md §16 / ADR-0066）。
	 * 用事件里的数组会把「被上游裁掉的真实技能」误报成「不存在的技能」，也会让 `+/-`
	 * 以「可见集」而不是「全量」为基线。
	 */
	function knownSkillNames(): { known: string[]; trustworthy: boolean } {
		const known = pi
			.getCommands()
			.filter((c) => c.source === 'skill')
			// pi 把技能命令注册为 `skill:<name>`（`/skill:<name>` 调用），而策略文件、
			// `systemPromptOptions.skills[].name`、`/skills` 面板用的都是**裸名**。
			// 不去掉前缀的话修饰项全部匹配不上：`-x` 静默无效，`+x` 会把裸名推到
			// 前缀名集合里，结果是「白名单里只剩被 + 的那几个」（2026-11 实测踩到）。
			.map((c) => c.name.replace(/^skill:/, ''));
		// 空清单既可能是「本机真没有技能」也可能是「清单还没到位」——按后者处理（保持挂起）。
		return { known, trustworthy: known.length > 0 };
	}

	/**
	 * 补算链里依赖技能基线的部分（ADR-0072 D5/D6）。
	 *
	 * 两件事只能等技能清单就绪再做：① 只写 `+/-` 修饰项的层在启动时没有基线（
	 * `ChainResult.skillsDeferred`），② 「技能名不存在」的校验（ADR-0072 D6「忽略 + 可见」）。
	 * 冷启动时 `chainUnknownNotes` 只能跳过 ②，而拼错的 `{"skills":["e2e-tst"]}` 在封闭集下
	 * 会让**全部**技能失效，所以必须补报。
	 *
	 * 只补算技能轴：工具基线在 `session_start` 就已知，重算工具会与用户随后的 `/tools` 改动冲突。
	 */
	function replayChainSkills(ctx: ExtensionContext): void {
		const pending = pendingChainSkills;
		if (!pending) return;
		if (activeSource !== 'cwd-chain') {
			// 用户已切走/清除：链不再是本次策略源，不能再拿它改 overlay。
			pendingChainSkills = undefined;
			return;
		}
		const { known, trustworthy } = knownSkillNames();
		if (!trustworthy) return; // 清单仍未到位：保持挂起，下次再算

		pendingChainSkills = undefined;
		const deferred = pending.chain.skillsDeferred;
		const declared = pending.chain.policy.skills;
		// 链对技能**完全不表态**（没有 `skills` 字段、也没有层被推迟）→ 无需重算：
		// 排除行的技能一栏此时本来就能算出「无」（见 `diffAgainstBaseline`）。
		// ⚠ 不能用 `declared?.length === 0` 判：`[]`（全禁）是可确定施加的空集，
		// 但它的**排除项**仍要基线才**能算**，跳过会让横幅同时出现「(全禁)」与「待首轮补算」。
		if (deferred.length === 0 && declared === undefined) return;

		const replayed = resolveChain(pending.files, {
			baseTools: chainResolveOptions().baseTools,
			baseSkills: known,
		});
		if (replayed.policy.skills !== undefined) {
			applySkillsOverlay(replayed.policy.skills);
			if (activePreset) activePreset = { ...activePreset, skills: replayed.policy.skills };
		}
		const unknown = (replayed.policy.skills ?? []).filter((s) => !known.includes(s));
		if (unknown.length > 0) {
			log.warn('preset-chain: 不存在的技能（本次被忽略）: %s', unknown.join(', '));
		}
		// 把补算结果写回绘制输入：横幅的「排除」行必须按**补算后**的链算差集，
		// 否则技能一栏会永远停在「待首轮补算」（冷启动时 `policy.skills` 是 undefined）。
		// 重新摘一次本机解析不到的模型对，避免重算出的新对象又把它们带回来。
		if (chainBannerState) {
			const modelNote = dropUnresolvedModel(replayed, ctx);
			chainBannerState = { ...chainBannerState, chain: replayed, modelNote };
		}
		if (deferred.length > 0) {
			log.info('preset-chain: 技能清单已就绪，已补算 %d 层的 skills 修饰项', deferred.length);
			updateStatus(ctx);
		}
		// 这里**不画**：紧随的 `turn_start` 会清掉启动横幅（见 `chainBannerNeedsRepaint`）。
		chainBannerNeedsRepaint = true;
	}

	/** 排除项列表的最大展示条数（超出只报数量，避免横幅长到盖住输入区）。 */
	const EXCLUDE_LIST_MAX = 8;

	/** 名字列表的紧凑展示：`a, b, …(+n)`；空集显示「无」。 */
	function formatNameList(names: readonly string[]): string {
		if (names.length === 0) return '无';
		const head = names.slice(0, EXCLUDE_LIST_MAX).join(', ');
		const rest = names.length - EXCLUDE_LIST_MAX;
		return rest > 0 ? `${head} …(+${rest})` : head;
	}

	/** 排除行：净效果之外，**被规则拿掉的**东西（相对无 preset 管控）。 */
	function formatExclusions(chain: ChainResult, baseline: ResolveChainOptions): string {
		const diff = diffAgainstBaseline(chain, baseline);
		const skills = diff.skills === undefined ? '待首轮补算' : formatNameList(diff.skills);
		return `工具: ${formatNameList(diff.tools)} · 技能: ${skills}`;
	}

	/** 策略链报告文本（每层一行 + 净效果一行 + 排除一行）。 */
	function formatChainReport(
		chain: ChainResult,
		notes: string[],
		infoNotes: string[] = [],
		baseline?: ResolveChainOptions,
	): string[] {
		const ok = chain.layers.filter((l) => !l.error).length;
		const lines = [`预设策略链（${ok}/${chain.layers.length} 个文件生效）`];
		for (const layer of chain.layers) {
			if (layer.error) {
				lines.push(`  ${layer.display}  解析失败: ${layer.error}`);
			} else {
				const summary = layer.summary.length > 0 ? layer.summary.join(' ') : '(空策略)';
				lines.push(`  ${layer.display}  ${summary}`);
			}
			if (layer.unknownKeys.length > 0) {
				lines.push(`    未知字段: ${layer.unknownKeys.join(', ')}`);
			}
			if (layer.invalidKeys.length > 0) {
				lines.push(`    取值非法: ${layer.invalidKeys.join(', ')}`);
			}
		}
		for (const note of notes) lines.push(`  ${note}`);
		for (const note of infoNotes) lines.push(`  ${note}`);
		const p = chain.policy;
		// 净效果与排除行同一口径：名单超过 EXCLUDE_LIST_MAX 就折叠成 `…(+n)`。
		// 策略链一旦收成封闭集，名单动辄 50+ 项，原文铺开会把启动横幅顶穿视口。
		let skills = '不限制';
		if (p.skills !== undefined)
			skills = p.skills.length === 0 ? '(全禁)' : formatNameList(p.skills);
		const tools =
			p.tools === undefined
				? '不限制'
				: p.tools.length === 0
					? '(空集: 无工具可用)'
					: formatNameList(p.tools);
		const net = [
			`工具: ${tools}`,
			`技能: ${skills}`,
			p.provider && p.model ? `模型: ${p.provider}/${p.model}` : null,
			p.thinkingLevel ? `thinking: ${p.thinkingLevel}` : null,
		].filter((v): v is string => Boolean(v));
		lines.push(`  净效果  ${net.join(' · ')}`);
		if (baseline) lines.push(`  排除(相对无管控)  ${formatExclusions(chain, baseline)}`);
		return lines;
	}

	/**
	 * 横幅/日志共用的提示行：模型未解析（`dropUnresolvedModel` 的产物，由调用方传入）
	 * + 未注册工具/技能（由链**现算**——不存快照，否则首轮补算后仍会残留
	 * 「推迟到首回合补算」这条已过期的提示）。
	 */
	function chainReportNotes(state: { chain: ChainResult; modelNote?: string }): {
		notes: string[];
		infoNotes: string[];
	} {
		const { notes, infoNotes } = chainUnknownNotes(state.chain);
		return { notes: state.modelNote ? [state.modelNote, ...notes] : notes, infoNotes };
	}

	/** 横幅全文（含 `--preset` 覆盖提示）；日志与 widget 共用同一份文本。 */
	function chainReportLines(
		state: { chain: ChainResult; modelNote?: string; overriddenByFlag: boolean },
		baseline: ResolveChainOptions,
	): string[] {
		const { notes, infoNotes } = chainReportNotes(state);
		const lines = formatChainReport(state.chain, notes, infoNotes, baseline);
		if (state.overriddenByFlag) {
			// 横幅照常展示链的净效果；不点明「未施加」的话，用户会以为链已生效
			// （状态栏的 `(flag)` 是唯一其他线索）。
			lines.unshift('本次被 --preset 覆盖，策略链未施加（以下为链的净效果）');
		}
		return lines;
	}

	/**
	 * 画（或重画）链横幅。
	 *
	 * 重画时机：首轮技能清单就绪后 `replayChainSkills` 补算了 `skills` 修饰项——
	 * 此时「排除(相对无管控)」的技能一栏才能从「待首轮补算」变成具体名单。
	 */
	function paintChainBanner(ctx: ExtensionContext): void {
		const state = chainBannerState;
		if (!state) return;
		if (ctx.mode !== 'tui') return;
		// quietStartup: "header" 同样隐藏 loaded-resource listing（pi docs/settings.md），
		// 启动横幅属于同一类信息，一并抑制。
		const quiet = pi.getSettings().quietStartup;
		if (quiet === true || quiet === 'header') return;
		ctx.ui.setWidget(CHAIN_WIDGET_KEY, chainReportLines(state, chainResolveOptions()));
		chainBannerVisible = true;
	}

	/**
	 * 报告策略链：恒写日志（含 `-p` 模式）；TUI 且未 quietStartup 时挂启动横幅。
	 *
	 * 日志分级（Q6「忽略 + 可见 + warn」）：层级摘要走 info；未知项/未解析模型/坏文件走
	 * **warn**——用户把 `preset` 级别调到 warn 过滤噪声时，恰恰要留下这些真需要处理的行。
	 */
	function reportChain(
		chain: ChainResult,
		ctx: ExtensionContext,
		options: { modelNote?: string; overriddenByFlag: boolean },
	): void {
		// 留一份绘制输入：冷启动时技能基线未就绪（排除行的技能一栏会是「待首轮补算」），
		// 首轮补算后 `replayChainSkills` 会把这里的 `chain` 换成补算过的版本再重画。
		chainBannerState = {
			chain,
			modelNote: options.modelNote,
			overriddenByFlag: options.overriddenByFlag,
		};
		const { notes, infoNotes } = chainReportNotes(chainBannerState);
		const lines = chainReportLines(chainBannerState, chainResolveOptions());
		for (const line of lines) log.info('preset-chain %s', line);
		for (const layer of chain.layers) {
			if (layer.error) log.warn('preset-chain: %s 解析失败: %s', layer.display, layer.error);
			if (layer.unknownKeys.length > 0) {
				log.warn(
					'preset-chain: %s 未知字段: %s',
					layer.display,
					layer.unknownKeys.join(', '),
				);
			}
			if (layer.invalidKeys.length > 0) {
				log.warn(
					'preset-chain: %s 取值非法: %s',
					layer.display,
					layer.invalidKeys.join(', '),
				);
			}
		}
		for (const note of notes) log.warn('preset-chain: %s', note);
		// 正常流程的中间态（如 skills 修饰项推迟到首个回合补算）走 info：它不是需要处理的问题。
		for (const note of infoNotes) log.info('preset-chain: %s', note);
		if (options.overriddenByFlag) log.info('preset-chain: 本次被 --preset 覆盖，未施加');
		paintChainBanner(ctx);
	}

	// Initialize on session start
	pi.on('session_start', async (_event, ctx) => {
		log.debug('event: session_start');
		latestCtx = ctx;
		tempOverrides = {};
		// 恢复会话走的是下面的恢复分支（不经 applyPreset），这里必须同步刷新一次，
		// 否则空的快照会把「非动态注册」的漂移全归因成 dynamic-registration（ADR-0181 D6）。
		activationToolNames = new Set(pi.getAllTools().map((t) => t.name));
		// 首次启动生成默认全局 preset（plan/implement/raw），已存在则跳过

		// Load file-level presets from config files (user + project 分层)
		const filePresets = loadFilePresets(ctx.cwd);
		userPresets = filePresets.user;
		projectPresets = filePresets.project;

		// 读回会话级 preset（session 层落盘，跟随 sessionId，/reload 后仍生效）。
		// 清理过期 session 文件（默认保留 30 天）放在 session_start 而非 shutdown：
		// /reload 会先触发 shutdown，在 shutdown 删会误删当前会话文件。
		const sessionId = ctx.sessionManager?.getSessionId?.();
		let restoredActiveName: string | null = null;
		// session 层是否已有落盘状态：存在时以它的 activeName 为准（含 null = 已清除），
		// 不再回落到旧 preset-state entry（否则 /reload 会复活已清除的 preset，ADR-0049 决策 2）。
		let hasStoredState = false;
		if (sessionId) {
			presetStore.setSessionId(sessionId);
			const sessionFile = presetStore.getPaths().sessionFile;
			hasStoredState = sessionFile ? existsSync(sessionFile) : false;
			presetStore.cleanupExpired();
			const stored = presetStore.get();
			for (const [name, preset] of Object.entries(stored.presets)) {
				sessionPresets.set(name, normalizePresetDimensions(preset as Preset));
			}
			restoredActiveName = stored.activeName ?? null;
		}

		// 注册使用时长实验（臂 = 当前 preset 名），须在 applyPreset 之前
		_initUsageExperiment(ctx);

		// Check for --preset flag
		const presetFlag = pi.getFlag('preset');
		/** --preset 是否**真正施加**了（给了未知名字不算：那时回落到策略链）。 */
		let flagApplied = false;
		if (typeof presetFlag === 'string' && presetFlag) {
			const scoped = resolveScopedPreset(presetFlag);
			if (scoped) {
				if (ctx.mode === 'tui') {
					const issues = detectStaleIssues(scoped.preset, ctx);
					if (issues.length > 0) {
						const proceed = await repairStaleRefs(
							presetFlag,
							scoped.preset,
							issues,
							ctx,
						);
						if (!proceed) {
							// 取消 = 本次不激活任何 preset：工具轴必须回到默认工具选择，
							// 否则 pi 从会话记录恢复的旧限制会留在「无 preset」状态里（ADR-0065）。
							applyToolsOverlay(null);
							persistSessionState();
							updateStatus(ctx);
							return;
						}
					}
				}
				await applyPreset(presetFlag, scoped.preset, ctx, 'flag');
				flagApplied = true;
				ctx.ui.notify(`预设 "${presetFlag}" 已激活`, 'info');
			} else {
				const available =
					listScopedPresets()
						.map((s) => s.name)
						.join(', ') || '(未定义)';
				ctx.ui.notify(`未知预设 "${presetFlag}"。可用：${available}`, 'warning');
			}
		}

		// ── 目录级策略链（ADR-0072 D4）：项目默认 ──
		// 优先级：--preset（一次性覆盖）> 策略链 > 会话记忆。链存在时**压过会话记忆**，
		// 否则 `pi -c` 续会话会静默脱离项目策略（ADR-0072 D4 的唯一实质差别）。
		const chainDisabled = chainDisabledByEnv();
		// 关闭时仍扫描一次：只有「确实有链文件被丢弃」才算策略静默失效，那种情况必须可见
		// （log.warn），不能和「本来就没有链文件」共用一条 info 日志（ADR-0072 的可观测口径）。
		const scannedChainFiles = readChain(ctx.cwd);
		if (chainDisabled) {
			if (scannedChainFiles.length > 0) {
				log.warn(
					`preset-chain: disabled by PI_PRESET_CHAIN，忽略 ${scannedChainFiles.length} 个链文件（项目策略不生效）：` +
						scannedChainFiles.map((f) => f.path).join(', '),
				);
			} else {
				log.info('preset-chain: disabled by PI_PRESET_CHAIN（当前 cwd 无链文件）');
			}
		}
		const chainFiles = chainDisabled ? [] : scannedChainFiles;
		if (chainFiles.length > 0) {
			const options = chainResolveOptions();
			const chain = resolveChain(chainFiles, options);
			const modelNote = dropUnresolvedModel(chain, ctx);
			// 提示行（未注册工具/技能、推迟补算）由 `reportChain` 内部按链现算，
			// 这样补算后重画时它们会跟着新链一起更新，不会残留过期文案。
			reportChain(chain, ctx, { modelNote, overriddenByFlag: flagApplied });
			if (chain.active && !flagApplied) {
				// 技能基线未就绪（冷启动）时挂起：清单到位后补算 skills 修饰项 + 校验技能名
				// （见 `replayChainSkills`）。已就绪（同进程 /new、/reload）则上面已判定完，不再挂起。
				if (options.baseSkills === undefined) {
					pendingChainSkills = { files: chainFiles, chain };
				}
				// 身份 = 固定 `CHAIN_PRESET_ID`（会话状态 / 面板比对 / 恢复查找键），展示名走
				// 第 5 参（链文件的 `name` 或最近一层目录名）——两者混用会让链与具名 preset
				// 共享命名空间（面板误标 active、链文件删除后按同名真实 preset 静默恢复）。
				await applyPreset(CHAIN_PRESET_ID, chain.policy, ctx, 'cwd-chain', chain.name);
				updateStatus(ctx);
				return;
			}
		}

		// Restore preset from session state
		const entries = ctx.sessionManager.getEntries();
		const presetEntry = entries
			.filter(
				(e: { type: string; customType?: string }) =>
					e.type === 'custom' && e.customType === 'preset-state',
			)
			.pop() as { data?: { name: string; source?: PresetSource } } | undefined;

		// 恢复选中状态：--preset flag 已由 applyPreset 设置 activePresetName；
		// 否则以 session 层 activeName 为准（存在落盘状态时，null = 已清除，不回落到旧 entry）；
		// 仅当 session 层无落盘状态时，才 fallback 到会话 entry（旧机制）。
		const restoreName =
			!presetFlag && activePresetName === undefined
				? hasStoredState
					? restoredActiveName
					: (presetEntry?.data?.name ?? null)
				: null;

		if (restoreName) {
			const scoped = resolveScopedPreset(restoreName);
			if (scoped) {
				activePresetName = restoreName;
				activePreset = scoped.preset;
				// 恢复的总是具名 preset（链已在上面 return），故展示名 = 身份。
				activeLabel = restoreName;
				// `source` 只描述**本进程**是谁施加的（ADR-0072 D4/D7）：`flag` 与 `cwd-chain`
				// 都是本次启动的一次性事实。从旧 transcript 恢复时它们早就不成立（`pi --preset plan`
				// 之后 `pi -c` 根本没传 flag；链这次若仍生效会提前 return，走到这说明它没施加），
				// 照抄会让状态栏长期显示过期的 `(flag)` / `(项目文件)`。故恢复一律按 manual。
				activeSource = 'manual';
				_startUsage(restoreName);
				// 三轴 overlay 一致重建（ADR-0049 决策 5 / 修 N4）：tools 封闭集 + skills
				// overlay；instructions 由 activePreset 经 prompt 组件生效。
				// overlay 写声明名（未注册名留待运行时注册后生效），非空白名单不得降级为「不限制」。
				const declaredTools = scoped.preset.tools;
				const validTools = (declaredTools ?? []).filter((t) =>
					pi.getAllTools().some((tt) => tt.name === t),
				);
				// 三态（ADR-0071）：未声明 → 撤回；`[]` → 空集；非空 → 白名单
				applyToolsOverlay(declaredTools ?? null);
				applySkillsOverlay(scoped.preset.skills);
				resetPresetInstructionsOverride();
				log.info('preset restored — overlays re-applied', {
					preset: restoreName,
					tools: validTools,
					skills: scoped.preset.skills ?? null,
				});
			} else {
				// activeName 指向已不存在的 preset（如会话级 preset 被删，或策略链文件已删除），
				// 清空并落盘；**同时复位三轴 overlay**——否则 pi 从会话记录恢复的受限装载清单
				// 会留在「无 preset」状态里（ADR-0065 的同一类问题）。
				// 链的身份是固定值 `cwd-chain`（ADR-0072 D4）：链文件消失时必然走到这里。
				activePresetName = undefined;
				activePreset = undefined;
				activeSource = undefined;
				activeLabel = undefined;
				persistSessionState();
				applyToolsOverlay(null);
				applySkillsOverlay(undefined);
				resetPresetInstructionsOverride();
			}
		} else if (hasStoredState && restoredActiveName === null) {
			// 已清除的预设：会话层状态是权威判据（ADR-0049 决策 2），工具轴据此复位。
			// 只有当前分支末端不是 name=null 时才补写 entry，避免每次 session_start
			// 都往 transcript 追一条重复记录（ADR-0065）。
			applyToolsOverlay(null);
			if (presetEntry?.data?.name != null) persistSessionState();
		}

		updateStatus(ctx);
	});

	// 状态栏偏离检测：用户手动改 model/thinking 后即时刷新（延迟到异步链完成），
	// tools 无变化事件，靠 turn_start 兜底检测。
	pi.on('model_select', async (_event, ctx) => {
		latestCtx = ctx;
		// 硬约束（ADR-0049）：preset 激活且 model 偏离 → 回滚 + error（/model 内置命令无法前置拦截）
		if (activePreset && activePreset.provider && activePreset.model) {
			const m = ctx.model;
			if (m && (m.provider !== activePreset.provider || m.id !== activePreset.model)) {
				const presetModel = ctx.modelRegistry.find(
					activePreset.provider,
					activePreset.model,
				);
				if (presetModel) {
					await pi.setModel(presetModel);
					ctx.ui.notify('preset 已锁定，model 修改不被允许', 'error');
				}
			}
		}
		updateStatus(ctx);
	});
	pi.on('thinking_level_select', (_event, ctx) => {
		latestCtx = ctx;
		// 硬约束（ADR-0049）：preset 激活且 thinking 偏离 → 回滚 + error
		if (activePreset && activePreset.thinkingLevel) {
			if (pi.getThinkingLevel() !== activePreset.thinkingLevel) {
				pi.setThinkingLevel(activePreset.thinkingLevel);
				ctx.ui.notify('preset 已锁定，thinking 修改不被允许', 'error');
			}
		}
		updateStatus(ctx);
	});

	// Persist preset state
	pi.on('turn_start', async (_event, ctx) => {
		if (chainBannerVisible && ctx.mode === 'tui') {
			chainBannerVisible = false;
			ctx.ui.setWidget(CHAIN_WIDGET_KEY, undefined);
		}
		// 首轮补算后的重画必须排在清理**之后**：`before_agent_start` 里画完就会立刻被
		// 上面这段清掉，用户看不到「排除」行的最终内容（横幅因此多留这一个回合）。
		if (chainBannerNeedsRepaint) {
			chainBannerNeedsRepaint = false;
			paintChainBanner(ctx);
		}
		log.debug('event: turn_start');
		latestCtx = ctx;
		// 状态稳定边界：兜底回滚锁定 preset 的偏离维度（tools/skills/instructions 无修改事件，
		// 只能 turn 边界兜底；model/thinking 事件回滚失败的残留也在此兜底），再刷新状态栏。
		await rollbackDrift(ctx);
		updateStatus(ctx);
	});

	// 会话结束结算当前臂停留时长（/reload 会先触发 session_shutdown）。
	// 不删除会话级 preset 文件：跟随 sessionId 落盘，/reload 后仍生效；
	// 超期文件由 session_start 的 presetStore.cleanupExpired() 清理。
	pi.on('session_shutdown', async () => {
		log.debug('event: session_shutdown');
		_settleUsage();
		presetStore.setSessionId(null);
	});
}

/**
 * 选择面板中的一项：preset 名称 + 配置 + 是否激活。
 * preset 为 null 表示「(none) 清除」项。
 */
export interface PresetPanelItem {
	name: string;
	preset: Preset | null;
	/** 来源：会话级/项目级/全局级；(none) 项为 undefined */
	scope?: PresetScope;
	isActive: boolean;
}

/**
 * 面板的动作回调（由 showPresetSelector 闭包注入，连接 UI 与数据层）。
 * 面板组件保持纯 UI，输入/确认/数据变更都通过此接口。
 */
/** 编辑 Instructions 的请求：关面板后由 showPresetSelector 用 ctx.ui.editor 编辑（多行，不嵌套） */
interface EditInstructionsRequest {
	action: 'edit-instructions';
	name: string;
}

interface OpenGovernanceRequest {
	action: 'open-governance';
	selectedIndex: number;
}

type PresetPanelResult = string | null | EditInstructionsRequest | OpenGovernanceRequest;

/** 类型守卫：收窄 custom 面板返回值中的 instructions 编辑请求。 */
function isEditInstructionsRequest(r: PresetPanelResult): r is EditInstructionsRequest {
	if (r === null || typeof r === 'string') return false;
	return r.action === 'edit-instructions';
}

function isOpenGovernanceRequest(r: PresetPanelResult): r is OpenGovernanceRequest {
	if (r === null || typeof r === 'string') return false;
	return r.action === 'open-governance';
}

export interface PresetPanelActions {
	/** n：新建会话级 preset（空配置），重名返回错误消息，成功返回 null */
	addSessionPreset: (name: string) => string | null;
	/** d：删除会话级 preset（含确认），返回是否删除 */
	deleteSessionPreset: (name: string) => Promise<boolean>;
	/** 重新获取面板项（数据变更后刷新列表） */
	getItems: () => PresetPanelItem[];
	/** 弹输入框获取名称，null = 取消 */
	promptName: (title: string) => Promise<string | null>;
	/** 通知 */
	notify: (message: string, type: 'info' | 'warning' | 'error') => void;
	/** e：编辑字段。返回 { preset, name?, editInstructions? } 或 null（取消）。
	 * editInstructions=true 表示需关面板后用 ctx.ui.editor 编辑多行 instructions。 */
	editField: (
		name: string,
		field: PresetField,
		current: Preset,
	) => Promise<{ preset: Preset; name?: string; editInstructions?: boolean } | null>;
	/** 文件级 e：复制为会话级（原名-复制，重名递增），返回副本名或 null */
	copyToSession: (name: string) => string | null;
	/** 会话级 s：提升为项目级（写 config.json + 移除会话级），返回是否成功 */
	promoteToProject: (name: string) => Promise<boolean>;
}

/** 详情视口最多展示的行数（超出则 ↑↓ 滚动）。 */
const DETAIL_MAX_VISIBLE = 10;
/** 一级列表视口最多展示的行数（超出则 ↑↓ 滚动，选中项始终可见）。 */
const LIST_MAX_VISIBLE = 10;
/** 内容行左缩进（纯横线范式无竖线，缩进表达层级）。 */
const PANEL_INDENT = '    ';

/** 来源标记：会话级/项目级/全局级（面板行首与 footer 图例共用）。 */
const SCOPE_LABEL: Record<PresetScope, string> = {
	session: '[会话]',
	project: '[项目]',
	user: '[全局]',
};

/** 思考级别枚举（选择器选项，与 Preset.thinkingLevel 联合类型一致）。 */
const THINKING_LEVELS: Array<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'> = [
	'off',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
];

/** 编辑模式下的字段列表（导航顺序）。 */
const EDIT_FIELDS: Array<{ key: PresetField; label: string }> = [
	{ key: 'name', label: 'Name' },
	{ key: 'model', label: 'Model' },
	{ key: 'thinkingLevel', label: 'Thinking' },
	{ key: 'tools', label: 'Tools' },
	{ key: 'skills', label: 'Skills' },
	{ key: 'instructions', label: 'Instructions' },
];

/**
 * 给预设面板挂 `?` 帮助（导出供 headless 测试复用同一套接线）。
 * 输入态（新建名字 / 编辑字段）让出 `?`，见 ADR-0144 D3。
 */
export function withPresetPanelHelp(
	panel: PresetPanelComponent,
	opts: {
		tui: TUI;
		theme: Theme;
		ui: ExtensionContext['ui'];
		done: (value: string | null | EditInstructionsRequest) => void;
	},
): Component {
	return withPluginHelp(panel, {
		commands: presetCommands,
		title: 'preset',
		rows: () => opts.tui.terminal.rows,
		refresh: () => opts.tui.requestRender(),
		accent: (text: string) => opts.theme.fg('accent', text),
		hintStyle: (text: string) => opts.theme.fg('dim', text),
		ui: opts.ui,
		close: () => opts.done(null),
		canOpenWhen: () => !panel.isEditing(),
	});
}

/**
 * preset 选择面板 — master-detail 两级导航（手绘组件，ADR-0093）。
 *
 * 一级列表：↑↓ 移动 · Enter/→ 进详情 · Space 选用/取消 · Esc 关闭。
 * 二级详情：展示全部 5 字段（未配置显式「未设置」）· ← 返回 · ↑↓ 滚动 · Esc 关闭。
 * 视觉遵循 ADR-0084 纯横线范式：topBorder/bottomBorder、每行 truncateToWidth 兜底、
 * 字段对齐用 padEnd（ASCII 字段名），无 emoji/图标。
 */
export class PresetPanelComponent implements Component {
	private mode: 'list' | 'detail' | 'edit' = 'list';
	private selectedIndex: number;
	private detailScrollOffset = 0;
	private listScrollOffset = 0;
	private editFieldIndex = 0;
	private items: PresetPanelItem[];
	private readonly tui: TUI;
	private readonly onDone: (result: PresetPanelResult) => void;
	private readonly actions?: PresetPanelActions;
	private readonly governanceBadge: string;

	// themed colors (makeThemeColors)
	private dim!: StyleFn;
	private cyan!: StyleFn;
	private yellow!: StyleFn;
	private bold!: StyleFn;

	private cachedWidth?: number;
	private cachedLines?: string[];

	/** 面板是否处于文字输入态（新建名字 / 编辑字段）：此时 `?` 是文字，帮助让位。 */
	isEditing(): boolean {
		return this.mode === 'edit';
	}

	constructor(
		items: PresetPanelItem[],
		tui: TUI,
		theme: Theme,
		onDone: (result: PresetPanelResult) => void,
		initialIndex = 0,
		actions?: PresetPanelActions,
		governanceBadge = '',
	) {
		this.items = items;
		this.tui = tui;
		this.onDone = onDone;
		this.actions = actions;
		this.governanceBadge = governanceBadge;
		this.selectedIndex = Math.max(0, Math.min(initialIndex, items.length - 1));
		Object.assign(this, makeThemeColors(theme));
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	handleInput(data: string): void {
		if (this.mode === 'detail') {
			this.handleDetailInput(data);
		} else if (this.mode === 'edit') {
			this.handleEditInput(data);
		} else {
			this.handleListInput(data);
		}
	}

	private handleListInput(data: string): void {
		if (matchesKey(data, Key.tab) || matchesKey(data, 'shift+tab')) {
			this.onDone({ action: 'open-governance', selectedIndex: this.selectedIndex });
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			if (this.selectedIndex < this.listScrollOffset) {
				this.listScrollOffset = this.selectedIndex;
			}
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.down)) {
			this.selectedIndex = Math.min(this.items.length - 1, this.selectedIndex + 1);
			if (this.selectedIndex >= this.listScrollOffset + LIST_MAX_VISIBLE) {
				this.listScrollOffset = this.selectedIndex - LIST_MAX_VISIBLE + 1;
			}
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.enter) || matchesKey(data, Key.right)) {
			// Enter 与 → 同义：进详情看配置（不再激活，激活/取消交给 Space）
			this.mode = 'detail';
			this.detailScrollOffset = 0;
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.space)) {
			// Space：切换激活/取消（单选，可取消到 (none)）
			const item = this.items[this.selectedIndex];
			if (item) {
				this.onDone(item.isActive ? '(none)' : item.name);
			}
		} else if (matchesKey(data, 'n')) {
			void this.handleAdd();
		} else if (matchesKey(data, 'd')) {
			void this.handleDelete();
		} else if (matchesKey(data, Key.escape)) {
			this.onDone(null);
		}
	}

	/**
	 * 数据变更后刷新列表（重新获取 items + 选中指定项）。
	 */
	private refreshItems(selectName?: string): void {
		if (!this.actions) return;
		this.items = this.actions.getItems();
		if (selectName) {
			const idx = this.items.findIndex((it) => it.name === selectName);
			this.selectedIndex = idx >= 0 ? idx : 0;
		} else {
			this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.items.length - 1));
		}
		this.listScrollOffset = 0;
		this.invalidate();
		this.tui.requestRender();
	}

	/**
	 * n：新建会话级 preset（输入名称 → 重名检查 → 添加 → 刷新并选中）。
	 */
	private async handleAdd(): Promise<void> {
		if (!this.actions) return;
		const name = await this.actions.promptName('请输入 preset 名称（新建会话级）');
		if (name === null) return;
		const trimmed = name.trim();
		if (!trimmed) {
			this.actions.notify('名称不能为空', 'warning');
			return;
		}
		const err = this.actions.addSessionPreset(trimmed);
		if (err) {
			this.actions.notify(err, 'error');
			return;
		}
		this.refreshItems(trimmed);
	}

	/**
	 * d：删除会话级 preset（仅会话级可删）。
	 */
	private async handleDelete(): Promise<void> {
		if (!this.actions) return;
		const item = this.items[this.selectedIndex];
		if (!item || item.scope !== 'session') return;
		const ok = await this.actions.deleteSessionPreset(item.name);
		if (ok) this.refreshItems();
	}

	private handleDetailInput(data: string): void {
		if (matchesKey(data, Key.tab) || matchesKey(data, 'shift+tab')) {
			this.onDone({ action: 'open-governance', selectedIndex: this.selectedIndex });
			return;
		}
		if (matchesKey(data, Key.left)) {
			this.mode = 'list';
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.space)) {
			const item = this.items[this.selectedIndex];
			if (item) this.onDone(item.isActive ? '(none)' : item.name);
		} else if (matchesKey(data, 'e')) {
			const item = this.items[this.selectedIndex];
			if (!this.actions) return;
			if (item?.scope === 'session') {
				this.mode = 'edit';
				this.editFieldIndex = 0;
				this.invalidate();
				this.tui.requestRender();
			} else if (item && item.preset) {
				// 文件级：复制为临时（原名-复制）
				const copyName = this.actions.copyToSession(item.name);
				if (copyName) {
					this.refreshItems(copyName);
					this.mode = 'edit';
					this.editFieldIndex = 0;
					this.invalidate();
					this.tui.requestRender();
				}
			}
		} else if (matchesKey(data, 's')) {
			const item = this.items[this.selectedIndex];
			if (item?.scope === 'session') {
				void this.handlePromote();
			}
		} else if (matchesKey(data, Key.escape)) {
			this.onDone(null);
		} else if (matchesKey(data, Key.up)) {
			this.detailScrollOffset = Math.max(0, this.detailScrollOffset - 1);
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.down)) {
			this.detailScrollOffset += 1;
			this.invalidate();
			this.tui.requestRender();
		}
	}

	private handleEditInput(data: string): void {
		if (matchesKey(data, Key.tab) || matchesKey(data, 'shift+tab')) {
			this.onDone({ action: 'open-governance', selectedIndex: this.selectedIndex });
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.editFieldIndex = Math.max(0, this.editFieldIndex - 1);
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.down)) {
			this.editFieldIndex = Math.min(EDIT_FIELDS.length - 1, this.editFieldIndex + 1);
			this.invalidate();
			this.tui.requestRender();
		} else if (matchesKey(data, Key.enter)) {
			void this.handleEditField();
		} else if (matchesKey(data, Key.escape)) {
			this.mode = 'detail';
			this.invalidate();
			this.tui.requestRender();
		}
	}

	/** 编辑当前选中字段：调用 actions.editField 并更新 items。 */
	private async handleEditField(): Promise<void> {
		if (!this.actions) return;
		const item = this.items[this.selectedIndex];
		if (!item || !item.preset) return;
		const field = EDIT_FIELDS[this.editFieldIndex];
		const result = await this.actions.editField(item.name, field.key, item.preset);
		if (!result) return;
		if (result.editInstructions) {
			// 多行 instructions：关面板 → ctx.ui.editor（预填当前值）→ 重开面板
			this.onDone({ action: 'edit-instructions', name: item.name });
			return;
		}
		item.preset = result.preset;
		if (result.name && result.name !== item.name) {
			item.name = result.name;
		}
		this.invalidate();
		this.tui.requestRender();
	}

	/** s：提升会话级 preset 为项目级（写文件 + 移除会话级）。 */
	private async handlePromote(): Promise<void> {
		if (!this.actions) return;
		const item = this.items[this.selectedIndex];
		if (!item || item.scope !== 'session') return;
		const ok = await this.actions.promoteToProject(item.name);
		if (ok) this.refreshItems(item.name);
	}

	private renderEdit(width: number): string[] {
		const lines: string[] = [];
		const item = this.items[this.selectedIndex];
		if (!item) return lines;
		lines.push(this.cyan(topBorder(`── 编辑预设: ${item.name} `, width)));
		lines.push(truncateToWidth(PANEL_INDENT + this.tabLine(), width));

		const contentWidth = Math.max(0, width - PANEL_INDENT.length);
		const p = item.preset ?? {};
		const fieldValue = (f: PresetField): string => {
			switch (f) {
				case 'name':
					return item.name;
				case 'model':
					return p.provider && p.model ? `${p.provider}/${p.model}` : '未设置';
				case 'thinkingLevel':
					return p.thinkingLevel ?? '未设置';
				case 'tools':
					return formatToolsField(p.tools);
				case 'skills':
					if (p.skills === undefined) return '不限制';
					if (p.skills.length === 0) return '全部禁止';
					return p.skills.join(', ');
				case 'instructions':
					return p.instructions
						? truncateToWidth(
								p.instructions.replace(/\s*\n+\s*/g, ' · '),
								Math.max(1, contentWidth - 16),
							)
						: '未设置';
			}
			return '未设置';
		};

		for (let i = 0; i < EDIT_FIELDS.length; i++) {
			const f = EDIT_FIELDS[i];
			const mark = i === this.editFieldIndex ? '> ' : '  ';
			const value = fieldValue(f.key);
			const row =
				PANEL_INDENT +
				truncateToWidth(`${mark}${f.label.padEnd(12, ' ')}  ${value}`, contentWidth);
			lines.push(i === this.editFieldIndex ? this.cyan(row) : this.dim(row));
		}

		lines.push(' ' + this.dim(bottomBorder(Math.max(0, width - 2))));
		lines.push(
			truncateToWidth(
				PANEL_INDENT + this.cyan('Enter 编辑') + this.dim(' · ↑↓ 选字段 · Esc 返回详情'),
				width,
			),
		);
		lines.push(this.cyan(bottomBorder(width)));
		return lines;
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
		const lines =
			this.mode === 'detail'
				? this.renderDetail(width)
				: this.mode === 'edit'
					? this.renderEdit(width)
					: this.renderList(width);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
	private tabLine(): string {
		const badge = this.governanceBadge ? ` · ${this.governanceBadge}` : '';
		return this.cyan(this.bold('[预设]')) + '  ' + this.dim(`治理${badge}`);
	}

	private lockedDimensions(preset: Preset | null): string[] {
		if (!preset) return [];
		const locks: string[] = [];
		if (preset.provider && preset.model) locks.push('模型');
		if (preset.thinkingLevel) locks.push('思考');
		if (preset.tools !== undefined) locks.push('工具');
		if (preset.skills !== undefined) locks.push('技能');
		if (preset.instructions) locks.push('指令');
		return locks;
	}

	private renderList(width: number): string[] {
		const lines: string[] = [];
		lines.push(this.cyan(topBorder('── preset ', width)));
		lines.push(truncateToWidth(PANEL_INDENT + this.tabLine(), width));
		const active = this.items.find((it) => it.isActive);
		const activeName = active && active.name !== '(none)' ? active.name : '不使用预设';
		lines.push(
			truncateToWidth(
				PANEL_INDENT +
					this.cyan(`当前生效：${activeName}`) +
					this.dim(` · 来源：${currentPresetSource()}`),
				width,
			),
		);
		const locks = this.lockedDimensions(active?.preset ?? null);
		lines.push(
			truncateToWidth(
				PANEL_INDENT +
					this.dim(
						locks.length > 0
							? `锁定：${locks.join('、')} · 其他维度不锁定`
							: '锁定：无',
					),
				width,
			),
		);

		const contentWidth = Math.max(0, width - PANEL_INDENT.length);

		// 滚动视口：选中项始终可见（一级列表必带滚动上限，ADR 交互模式 3.2）
		const maxScroll = Math.max(0, this.items.length - LIST_MAX_VISIBLE);
		this.listScrollOffset = Math.max(0, Math.min(this.listScrollOffset, maxScroll));
		const start = this.listScrollOffset;
		const end = Math.min(this.items.length, start + LIST_MAX_VISIBLE);

		for (let i = start; i < end; i++) {
			const it = this.items[i];
			const mark = i === this.selectedIndex ? '> ' : '  ';
			let scopeLabel = '';
			if (it.scope === 'session') scopeLabel = `${this.yellow(SCOPE_LABEL.session)} `;
			else if (it.scope) scopeLabel = `${SCOPE_LABEL[it.scope]} `;
			const label = it.isActive ? `${it.name}（已应用）` : it.name;
			const row = PANEL_INDENT + truncateToWidth(mark + scopeLabel + label, contentWidth);
			lines.push(i === this.selectedIndex ? this.cyan(row) : this.dim(row));
		}

		if (maxScroll > 0) {
			lines.push(
				truncateToWidth(
					PANEL_INDENT + this.dim(`(${start + 1}-${end}/${this.items.length} ↑↓ 滚动)`),
					width,
				),
			);
		}

		// 内部分隔线（左右各缩进 1 格，ADR-0084）
		lines.push(' ' + this.dim(bottomBorder(Math.max(0, width - 2))));
		// footer 两行：来源图例 + 操作键
		lines.push(
			truncateToWidth(
				PANEL_INDENT +
					this.yellow('[会话]') +
					this.dim(' 临时 · [项目] [全局] 文件级（改配置文件）'),
				width,
			),
		);
		lines.push(
			truncateToWidth(
				PANEL_INDENT +
					this.cyan('Enter 详情') +
					this.dim(' · Space 选用 · ↑↓ 移动 · n 新建 · d 删除 · Esc 关闭'),
				width,
			),
		);
		lines.push(this.cyan(bottomBorder(width)));
		return lines;
	}

	private renderDetail(width: number): string[] {
		const lines: string[] = [];
		const item = this.items[this.selectedIndex];
		if (!item) return lines;
		lines.push(this.cyan(topBorder(`── preset · 详情: ${item.name} `, width)));
		lines.push(truncateToWidth(PANEL_INDENT + this.tabLine(), width));

		const contentWidth = Math.max(0, width - PANEL_INDENT.length);
		const body = this.buildDetailBody(item, contentWidth);

		const total = body.length;
		const maxScroll = Math.max(0, total - DETAIL_MAX_VISIBLE);
		this.detailScrollOffset = Math.max(0, Math.min(this.detailScrollOffset, maxScroll));
		const page = body.slice(
			this.detailScrollOffset,
			this.detailScrollOffset + DETAIL_MAX_VISIBLE,
		);

		for (const l of page) {
			lines.push(truncateToWidth(PANEL_INDENT + l, width));
		}
		if (maxScroll > 0) {
			lines.push(
				truncateToWidth(
					PANEL_INDENT +
						this.dim(
							`(${this.detailScrollOffset + 1}-${Math.min(this.detailScrollOffset + DETAIL_MAX_VISIBLE, total)}/${total} ↑↓ 滚动)`,
						),
					width,
				),
			);
		}

		lines.push(' ' + this.dim(bottomBorder(Math.max(0, width - 2))));
		// 详情页没有「选用」键位（选用是列表页的 Space，见 handleListInput）：footer 只列
		// 这里真能按的键，command 等价动作的标记留给列表页（ADR-0139 D6 / SPEC-0003 C6）。
		let footerKeys = 'Space 启用/清除 · ← 返回 · Esc 关闭';
		if (item.scope === 'session') {
			footerKeys = 'e 编辑 · s 存为项目级 · l 锁定 · Space 启用/清除 · ← 返回 · Esc 关闭';
		} else if (item.preset) {
			footerKeys = 'e 复制为临时 · l 锁定 · Space 启用/清除 · ← 返回 · Esc 关闭';
		}
		lines.push(truncateToWidth(PANEL_INDENT + this.dim(footerKeys), width));
		lines.push(this.cyan(bottomBorder(width)));
		return lines;
	}

	private buildDetailBody(item: PresetPanelItem, contentWidth: number): string[] {
		const p = item.preset;
		const lines: string[] = [];
		if (!p) {
			lines.push('(none)');
			lines.push('');
			lines.push('清除活动预设，恢复默认值。');
			return lines;
		}

		const field = (label: string, value: string): string =>
			`${label.padEnd(12, ' ')}  ${value}`;

		lines.push(field('Model', p.provider && p.model ? `${p.provider}/${p.model}` : '未设置'));
		lines.push(field('Thinking', p.thinkingLevel ?? '未设置'));
		lines.push(field('Tools', formatToolsField(p.tools)));
		lines.push('');
		lines.push('Instructions');
		if (p.instructions) {
			const wrapped = wrapTextWithAnsi(p.instructions, Math.max(1, contentWidth - 2));
			for (const l of wrapped) lines.push('  ' + l);
		} else {
			lines.push('  未设置');
		}
		return lines;
	}
}
