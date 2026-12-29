import { Input, Key, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { describeTriggerSpec, nextTriggerDate } from '@zenone/pi-schedule';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { sleepCommands } from '../commands.ts';
import { adviseConflict, type ClassifierCaller } from './classifier.ts';
import {
	captureDecision,
	defaultConfigRoot,
	grantProject,
	loadUserConfig,
	normalizeConfig,
	projectGrant,
	readEffectiveProjectPolicy,
	saveUserConfig,
} from './config.ts';
import { previewRun, runOnce } from './consolidate.ts';
import { runDoctor, type DoctorReport } from './doctor.ts';
import {
	describeAttempt,
	describeRunReason,
	formatLocalDate,
	formatLocalTime,
	runFailureHint,
	statusLabel,
} from './format.ts';
import { CAPABILITY_CONFLICT } from './gate.ts';
import { resolveProjectAnchor } from './project.ts';
import {
	AUTO_CALLS_MAX,
	CONSOLIDATION_WINDOW,
	effectiveMaxInputChars,
	KEEP_DEFAULT_WEEKS,
} from './limits.ts';
import { validateEndpoint } from './llm.ts';
import {
	applyPiModelChoice,
	listPiModelChoices,
	modelChoiceAvailabilityLabel,
	type PiModelChoice,
	type PiModelRegistryLike,
} from './model-picker.ts';
import { summarizeModelTarget, testModelConnection, type ModelTestResult } from './model-setup.ts';
import {
	describeTaskEnv,
	getScheduleStatus,
	sleepEffectiveSpec,
	sleepEnvReadiness,
	sleepGateStatus,
	type ScheduleStatus,
} from './schedule.ts';
import {
	appendRunEvent,
	approveCandidate,
	conflictCandidates,
	findCandidate,
	findCandidateConflict,
	findMemory,
	findSimilarMemories,
	keepCandidate,
	listCandidates,
	listMemories,
	memoryPoolFor,
	pendingCandidateCount,
	planPurge,
	purgeExpired,
	readState,
	refuseCandidate,
	withdrawMemory,
	type PurgePlan,
} from './store.ts';
import type { Candidate, FormalMemory, SleepConfig } from './types.ts';

export const PANEL_ROWS = 20;
const CONTENT_ROWS = PANEL_ROWS - 5;
const TABS = ['概览', '待审', '正式记忆', '设置'] as const;

export interface PanelTheme {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
}

export interface PanelTui {
	requestRender(): void;
	terminal?: { rows?: number };
}

export interface DecisionToken {
	allowed: boolean;
	token: string | null;
	reason?: string;
}

export interface SleepPanelOptions {
	ctx: ExtensionContext;
	root?: string;
	cwd: string;
	tui: PanelTui;
	theme: PanelTheme;
	done: () => void;
	/** 面板内数据变更（审核/整理/保存）后回调，供宿主立即刷新底部状态栏。 */
	onChanged?: () => void;
	queryDecision: (capabilityId: string) => DecisionToken;
	classifierCall?: ClassifierCaller;
	classifierAvailable?: () => Promise<boolean>;
	modelChoices?: () => PiModelChoice[] | Promise<PiModelChoice[]>;
	connectionTest?: (llm: SleepConfig['llm']) => Promise<ModelTestResult>;
	now?: () => Date;
}

export type View =
	| 'overview'
	| 'review'
	| 'candidate'
	| 'memories'
	| 'memory'
	| 'similar'
	| 'settings'
	| 'model-setup'
	| 'schedule'
	| 'run'
	| 'confirm';

interface ConfirmState {
	title: string;
	lines: string[];
	confirmLabel: string;
	returnView: View;
	onConfirm: () => void | Promise<void>;
}

interface InputState {
	input: Input;
	title: string;
	onDone: (value: string) => void;
}

interface RunProgressState {
	stage: string;
	model: string;
	endpointKind: 'local' | 'remote' | 'unset';
	records: number;
	projectIndex?: number;
	totalProjects?: number;
	checkIndex?: number;
	checkTotal?: number;
	/** 当前模型请求开始等待的本机时间戳（毫秒），用于按秒刷新等待比例。 */
	waitStartedAt?: number;
}

export class SleepPanel {
	private root: string;
	private cwd: string;
	private tui: PanelTui;
	private theme: PanelTheme;
	private done: () => void;
	private ctx: ExtensionContext;
	private queryDecision: (capabilityId: string) => DecisionToken;
	private classifierCall?: ClassifierCaller;
	private classifierAvailable?: () => Promise<boolean>;
	private loadModelChoices?: () => PiModelChoice[] | Promise<PiModelChoice[]>;
	private connectionTest: (llm: SleepConfig['llm']) => Promise<ModelTestResult>;
	private now: () => Date;
	private onChanged?: () => void;

	tab = 0;
	view: View = 'overview';
	/** 待审/正式记忆的范围：当前项目 或 所有项目（设计稿「←→ 范围」）。 */
	scope: 'project' | 'all' = 'project';
	/** 候选正文的审阅草稿：只进草稿，批准时保存确认的版本，不改原候选（设计稿）。 */
	draftText: string | null = null;
	selected = 0;
	confirmIndex = 0;
	confirm: ConfirmState | null = null;
	inputMode: InputState | null = null;
	filterMode = false;
	filterText = '';
	expanded = false;
	note = '';
	loading = false;

	config: SleepConfig;
	draft: SleepConfig;
	settingsPage: 0 | 1 = 0;
	settingsIndex = 0;
	scheduleStatus: ScheduleStatus | null = null;
	private scheduleGate: ReturnType<typeof sleepGateStatus> | null = null;
	private scheduleReadiness: ReturnType<typeof sleepEnvReadiness> | null = null;
	activeCandidateId: string | null = null;
	activeMemoryId: string | null = null;
	similarMemories: FormalMemory[] = [];
	modelChoices: PiModelChoice[] = [];
	modelSetupStep: 'choose' | 'manual' | 'review' = 'choose';
	wizardLlm: SleepConfig['llm'] | null = null;
	wizardChoice: PiModelChoice | null = null;
	wizardSource = '';
	wizardTest: ModelTestResult | null = null;
	runProgress: RunProgressState | null = null;
	private progressTicker: ReturnType<typeof setInterval> | null = null;
	/**
	 * 体检缓存：`render()` 每次按键都会重跑，而 runDoctor 要读全量采集/候选/正式记忆/served/隔离区
	 * 并做 O(n²) 相似度比对。只在数据变更点（reload、候选/记忆动作）失效，不进渲染路径。
	 */
	private doctorCache: DoctorReport | null = null;

	private currentDoctor(): DoctorReport {
		if (!this.doctorCache) this.doctorCache = runDoctor(this.root, this.now());
		return this.doctorCache;
	}

	private invalidateDoctor(): void {
		this.doctorCache = null;
		// 数据变了：通知宿主刷新底部状态栏（待审数等），不等下一次输入事件。
		this.onChanged?.();
	}

	private startRunTicker(): void {
		if (this.progressTicker) return;
		this.progressTicker = setInterval(() => {
			if (this.runProgress?.waitStartedAt !== undefined) this.tui.requestRender();
		}, 1000);
		this.progressTicker.unref?.();
	}

	private stopRunTicker(): void {
		if (!this.progressTicker) return;
		clearInterval(this.progressTicker);
		this.progressTicker = null;
	}

	constructor(options: SleepPanelOptions) {
		this.root = options.root ?? defaultConfigRoot();
		this.cwd = options.cwd;
		this.tui = options.tui;
		this.theme = options.theme;
		this.done = options.done;
		this.ctx = options.ctx;
		this.queryDecision = options.queryDecision;
		this.classifierCall = options.classifierCall;
		this.classifierAvailable = options.classifierAvailable;
		this.loadModelChoices =
			options.modelChoices ??
			(options.ctx?.modelRegistry
				? () =>
						listPiModelChoices(
							// SAFETY: Pi's ModelRegistry facade implements the four read-only methods; the cast only narrows its wider Model<T> signatures.
							options.ctx.modelRegistry as unknown as PiModelRegistryLike,
						)
				: undefined);
		this.connectionTest = options.connectionTest ?? ((llm) => testModelConnection(llm));
		this.now = options.now ?? (() => new Date());
		this.onChanged = options.onChanged;
		this.config = loadUserConfig(this.root);
		this.draft = structuredClone(this.config);
		this.warmProjectAnchors();
		this.refreshSchedule();
		// 默认聚焦待审入口；无待审候选时聚焦运行详情（设计稿）。
		this.selected = pendingCandidateCount(this.root, this.cwd) ? 0 : 2;
	}

	/** 提前解析锚点，避免 render/输入热路径在缓存未命中时同步 spawn git。 */
	private warmProjectAnchors(): void {
		if (!this.config) return;
		resolveProjectAnchor(this.cwd);
		for (const key of Object.keys(this.config.projects)) resolveProjectAnchor(key);
	}

	private refreshSchedule(): void {
		if (!this.config) return;
		this.scheduleStatus = getScheduleStatus(this.config);
		// 总控门与凭证就绪度是同步文件 IO，只在打开/动作后刷新，render 只读缓存。
		this.scheduleGate = sleepGateStatus();
		this.scheduleReadiness = sleepEnvReadiness(this.config);
	}

	private reloadConfig(): void {
		this.config = loadUserConfig(this.root);
		this.draft = structuredClone(this.config);
		this.warmProjectAnchors();
	}

	private reload(): void {
		this.reloadConfig();
		this.refreshSchedule();
		// 整理/保存清理会改变候选与正式记忆，体检缓存必须跟着失效。
		this.invalidateDoctor();
	}

	private tabLine(width: number): string {
		const labels = TABS.map((label, index) => {
			const text = `[${label}]`;
			return index === this.tab ? this.theme.bold(this.theme.fg('accent', text)) : text;
		});
		return truncateToWidth(`  ${labels.join('  ')}`, width);
	}

	get candidates(): Candidate[] {
		return listCandidates(this.root);
	}

	get memories(): FormalMemory[] {
		return listMemories(this.root);
	}

	private pendingForView(): Candidate[] {
		const list =
			this.scope === 'all'
				? listCandidates(this.root).filter((c) => c.status === 'pending')
				: conflictCandidates(this.root, this.cwd);
		if (!this.filterText) return list;
		return list.filter((c) => c.text.toLowerCase().includes(this.filterText.toLowerCase()));
	}

	private activeCandidate(): Candidate | null {
		if (!this.activeCandidateId) return null;
		return findCandidate(this.root, this.activeCandidateId) ?? null;
	}

	private activeMemory(): FormalMemory | null {
		if (!this.activeMemoryId) return null;
		return findMemory(this.root, this.activeMemoryId) ?? null;
	}

	private settingsFields(): Array<{
		label: string;
		value: string;
		toggle?: () => void;
		edit?: () => void | Promise<void>;
	}> {
		if (this.settingsPage === 0) {
			const decision = captureDecision(this.draft, this.cwd);
			const policy = readEffectiveProjectPolicy(this.cwd);
			const grant = projectGrant(this.draft, this.cwd)?.capture === true;
			return [
				{
					label: `[${grant ? 'x' : ' '}] 允许采集此项目`,
					value: '来源：用户授权',
					toggle: () => {
						// 与 config.projectGrant / grantProject 保持同一锚点键（项目锚点）。
						this.draft = grantProject(
							this.draft,
							this.cwd,
							!grant,
							this.now().toISOString(),
						);
					},
				},
				{
					label: '项目策略',
					value: policy.denyCapture ? `禁止 (${policy.reason})` : '未禁用',
				},
				{
					label: '实际采集状态',
					value: decision.allowed ? '开启' : `关闭 (${decision.reason})`,
				},
				{ label: '保存更改', value: this.isDirty() ? '尚未保存' : '无更改' },
			];
		}
		const llm = this.draft.llm;
		return [
			{
				label: '夜间调度（规则/开关）',
				value: '由 /schedule 管理（回填 /schedule）',
				edit: () => this.openScheduleGuide(),
			},
			{
				label: '整理模型',
				value: this.draft.llm.model
					? `${this.draft.llm.model} · ${this.draft.llm.api}`
					: '未配置',
				edit: () => this.openModelSetup(),
			},
			{ label: '整理目标状态', value: this.targetStatusValue() },
			{
				label: `[${llm.allowRemote ? 'x' : ' '}] 允许远端服务`,
				value: '保存前确认',
				toggle: () => {
					this.draft.llm.allowRemote = !this.draft.llm.allowRemote;
				},
			},
			{
				label: '每晚调用上限',
				value:
					llm.callsPerNight > 0
						? String(llm.callsPerNight)
						: `自动（按待整理项目数，上限 ${AUTO_CALLS_MAX}）`,
				edit: () =>
					this.editField(
						'每晚调用上限',
						llm.callsPerNight > 0 ? String(llm.callsPerNight) : '',
						(v) => {
							const trimmed = v.trim().toLowerCase();
							if (trimmed === '' || trimmed === '0' || trimmed === 'auto') {
								this.draft.llm.callsPerNight = 0;
								return;
							}
							const n = Number(trimmed);
							if (Number.isFinite(n) && n >= 1 && n <= 20) {
								this.draft.llm.callsPerNight = Math.trunc(n);
								return;
							}
							this.setNote('请输入 1–20 的整数，或留空使用自动');
						},
						{ allowEmpty: true, emptyHint: '留空=自动（按待整理项目数）' },
					),
			},
			{
				label: '单次输入上限',
				value:
					llm.maxInputChars > 0
						? String(llm.maxInputChars)
						: `自动（${effectiveMaxInputChars(llm)} 字符）`,
				edit: () =>
					this.editField(
						'单次输入上限（字符）',
						llm.maxInputChars > 0 ? String(llm.maxInputChars) : '',
						(v) => {
							const trimmed = v.trim().toLowerCase();
							if (trimmed === '' || trimmed === '0' || trimmed === 'auto') {
								this.draft.llm.maxInputChars = 0;
								return;
							}
							const n = Number(trimmed);
							if (Number.isFinite(n) && n >= 200 && n <= 100000) {
								this.draft.llm.maxInputChars = Math.trunc(n);
								return;
							}
							this.setNote('请输入 200–100000 的整数，或留空使用自动');
						},
						{ allowEmpty: true, emptyHint: '留空=自动（按模型上下文窗口）' },
					),
			},
			{
				label: '输出 token 上限',
				value: llm.maxOutputTokens > 0 ? String(llm.maxOutputTokens) : '自动（服务端默认）',
				edit: () =>
					this.editField(
						'输出 token 上限',
						llm.maxOutputTokens > 0 ? String(llm.maxOutputTokens) : '',
						(v) => {
							const trimmed = v.trim();
							if (
								trimmed === '' ||
								trimmed === '0' ||
								trimmed.toLowerCase() === 'auto'
							) {
								this.draft.llm.maxOutputTokens = 0;
								return;
							}
							const n = Number(trimmed);
							if (Number.isFinite(n) && n >= 64 && n <= 8192) {
								this.draft.llm.maxOutputTokens = Math.trunc(n);
								return;
							}
							this.setNote('请输入 64–8192 的整数，或留空使用服务端默认');
						},
						{ allowEmpty: true, emptyHint: '留空=自动（服务端默认）' },
					),
			},
			{
				label: '材料保留天数',
				value: String(this.draft.capture.retentionDays),
				edit: () =>
					this.editField(
						'材料保留天数',
						String(this.draft.capture.retentionDays),
						(v) => {
							const n = Number(v.trim());
							if (!Number.isInteger(n) || n < 1 || n > 365) {
								this.setNote('请输入 1–365 的整数天数');
								return;
							}
							this.draft.capture.retentionDays = n;
						},
					),
			},
			{
				label: '候选保留天数',
				value: String(this.draft.candidates.retentionDays),
				edit: () =>
					this.editField(
						'候选保留天数',
						String(this.draft.candidates.retentionDays),
						(v) => {
							const n = Number(v.trim());
							if (!Number.isInteger(n) || n < 1 || n > 365) {
								this.setNote('请输入 1–365 的整数天数');
								return;
							}
							this.draft.candidates.retentionDays = n;
						},
					),
			},
			{
				label: `[${this.draft.classifier.conflictAdvice ? 'x' : ' '}] 人工冲突比对`,
				value: '默认关闭，按需发送',
				toggle: () => {
					this.draft.classifier.conflictAdvice = !this.draft.classifier.conflictAdvice;
				},
			},
			{
				label: `[${this.draft.classifier.nightQualityCheck ? 'x' : ' '}] 夜间候选质检`,
				value: '默认关闭，独立授权',
				toggle: () => {
					this.draft.classifier.nightQualityCheck =
						!this.draft.classifier.nightQualityCheck;
				},
			},
			{ label: '夜间调度管理', value: this.scheduleStatus?.state ?? '未知' },
			{ label: '保存更改', value: this.isDirty() ? '尚未保存' : '无更改' },
		];
	}

	settingsFieldCount(): number {
		return this.settingsFields().length;
	}

	itemCountPublic(): number {
		return this.itemCount();
	}

	private isDirty(): boolean {
		return JSON.stringify(this.draft) !== JSON.stringify(this.config);
	}

	isDirtyPublic(): boolean {
		return this.isDirty();
	}

	private targetStatusValue(): string {
		const llm = this.draft.llm;
		if (!llm.endpoint && !llm.model) return '未配置';
		const summary = summarizeModelTarget(llm, process.env);
		const credential = llm.apiKeyEnv
			? `环境变量 ${llm.apiKeyEnv}${process.env[llm.apiKeyEnv] ? '' : '（未设置）'}`
			: '不发送凭证';
		const remoteNote = summary.needsRemoteConfirm && !llm.allowRemote ? ' · 未授权远端' : '';
		const preflight = summary.preflight.ok
			? ''
			: ` · 预检未通过（${summary.preflight.reason}）`;
		return `${summary.endpointKindLabel} · ${credential}${remoteNote}${preflight}`;
	}

	private async openModelSetup(): Promise<void> {
		this.view = 'model-setup';
		this.modelSetupStep = 'choose';
		this.modelChoices = [];
		this.wizardLlm = null;
		this.wizardChoice = null;
		this.wizardSource = '';
		this.wizardTest = null;
		this.selected = 0;
		this.note = '';
		this.loading = true;
		this.tui.requestRender();
		try {
			const choices = this.loadModelChoices ? await this.loadModelChoices() : [];
			if (this.view !== 'model-setup' || this.modelSetupStep !== 'choose') return;
			this.modelChoices = choices;
			const firstUsable = choices.findIndex((choice) => choice.standalone);
			this.selected = firstUsable >= 0 ? firstUsable + 1 : 0;
			this.note = choices.length
				? ''
				: 'Pi 当前没有带凭证的可用模型；可选择「手动配置端点」或先在 Pi 中配置模型';
		} catch (error) {
			if (this.view !== 'model-setup' || this.modelSetupStep !== 'choose') return;
			this.modelChoices = [];
			this.note = `读取 Pi 可用模型失败：${error instanceof Error ? error.message : 'unknown'}`;
		} finally {
			this.loading = false;
			if (this.view === 'model-setup') this.tui.requestRender();
		}
	}

	private returnToSetupChoose(): void {
		this.modelSetupStep = 'choose';
		this.selected = 0;
		this.note = '';
		this.tui.requestRender();
	}

	private startManualSetup(useCurrent: boolean): void {
		this.wizardLlm = structuredClone(
			useCurrent && this.wizardLlm ? this.wizardLlm : this.draft.llm,
		);
		this.wizardChoice = null;
		this.wizardSource = '手动配置';
		this.wizardTest = null;
		this.modelSetupStep = 'manual';
		this.selected = 0;
		this.note = '';
		this.tui.requestRender();
	}

	private choosePiModel(index: number): void {
		const choice = this.modelChoices[index];
		if (!choice) {
			this.startManualSetup(false);
			return;
		}
		if (!choice.standalone) {
			this.setNote(`不能选为整理目标：${modelChoiceAvailabilityLabel(choice)}`);
			return;
		}
		const target = structuredClone(this.draft.llm);
		if (!applyPiModelChoice(target, choice)) {
			this.setNote('该模型不支持整理调用');
			return;
		}
		this.wizardLlm = target;
		this.wizardChoice = choice;
		this.wizardSource = `${choice.provider}/${choice.id}`;
		this.wizardTest = null;
		this.modelSetupStep = 'review';
		this.selected = 0;
		this.note = '';
		this.tui.requestRender();
	}

	private manualFields(): Array<{
		label: string;
		value: string;
		toggle?: () => void;
		edit?: () => void;
	}> {
		if (!this.wizardLlm) this.wizardLlm = structuredClone(this.draft.llm);
		const target = this.wizardLlm;
		return [
			{
				label: '服务端点',
				value: target.endpoint || '未配置',
				edit: () =>
					this.editField('服务端点', target.endpoint, (v) => {
						target.endpoint = v.trim();
						// 手动改端点后旧的 Pi 模型上下文窗口不再可信，回退到未知窗口默认值。
						target.contextWindow = undefined;
						this.wizardTest = null;
					}),
			},
			{
				label: '模型名',
				value: target.model || '未配置',
				edit: () =>
					this.editField('模型名', target.model, (v) => {
						target.model = v.trim();
						target.contextWindow = undefined;
						this.wizardTest = null;
					}),
			},
			{
				label: '调用协议',
				value: target.api,
				toggle: () => {
					target.api = target.api === 'openai' ? 'anthropic' : 'openai';
					this.wizardTest = null;
				},
			},
			{
				label: '凭证环境变量名',
				value: target.apiKeyEnv || '不发送凭证',
				edit: () =>
					this.editField(
						'凭证环境变量名',
						target.apiKeyEnv,
						(v) => {
							const name = v.trim();
							if (name && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
								this.setNote(
									'环境变量名只能包含字母、数字、下划线，且不能以数字开头',
								);
								return;
							}
							target.apiKeyEnv = name;
							this.wizardTest = null;
						},
						{ allowEmpty: true },
					),
			},
			{ label: '继续到确认与验证', value: '' },
			{ label: '返回重选模型', value: '' },
		];
	}

	private reviewActions(): string[] {
		return ['发送合成样例测试', '应用目标并返回设置', '手动修改配置', '返回重选模型'];
	}

	private async activateModelSetup(): Promise<void> {
		if (this.modelSetupStep === 'choose') {
			if (this.selected === 0) this.startManualSetup(false);
			else this.choosePiModel(this.selected - 1);
			return;
		}
		if (this.modelSetupStep === 'manual') {
			const fields = this.manualFields();
			if (this.selected === fields.length - 2) {
				this.modelSetupStep = 'review';
				this.selected = 0;
				this.note = '';
				this.tui.requestRender();
				return;
			}
			if (this.selected === fields.length - 1) {
				this.returnToSetupChoose();
				return;
			}
			const field = fields[this.selected];
			if (field?.toggle) {
				this.setNote('按 Space 切换调用协议');
				return;
			}
			field?.edit?.();
			this.tui.requestRender();
			return;
		}
		if (this.selected === 0) {
			this.openSampleTest();
			return;
		}
		if (this.selected === 1) {
			this.applyWizardTarget();
			return;
		}
		if (this.selected === 2) {
			this.startManualSetup(true);
			return;
		}
		this.returnToSetupChoose();
	}

	private openSampleTest(): void {
		const target = this.wizardLlm;
		if (!target) return;
		const summary = summarizeModelTarget(target, process.env);
		if (!summary.preflight.ok) {
			this.setNote(`预检未通过：${summary.preflightLabel}`);
			return;
		}
		this.openConfirm({
			title: '确认发送合成样例',
			lines: [
				summary.destination,
				`模型：${summary.model || '未配置'} · 协议 ${summary.api}`,
				'仅发送一条合成样例；不包含采集材料、正式记忆或项目路径。',
			],
			confirmLabel: '发送样例测试',
			onConfirm: async () => {
				this.loading = true;
				this.setNote('正在发送合成样例…');
				try {
					const result = await this.connectionTest({
						...target,
						allowRemote: summary.needsRemoteConfirm ? true : target.allowRemote,
					});
					appendRunEvent(this.root, {
						event: 'model-test',
						ok: result.ok,
						error: result.error ?? null,
						detail: result.detail ?? null,
						tokens: result.tokens ?? null,
						diagnostics: result.diagnostics ?? null,
						model: target.model,
						api: target.api,
						maxOutputTokens: target.maxOutputTokens,
						endpointKind: summary.endpointKind,
					});
					this.wizardTest = result;
					this.view = 'model-setup';
					this.modelSetupStep = 'review';
					this.selected = 0;
					this.setNote(
						result.ok
							? '合成样例测试成功；夜间调度环境尚未验证'
							: `合成样例测试失败：${result.error ?? 'unknown'}${result.hint ? ` — ${result.hint}` : ''}`,
					);
				} catch (error) {
					this.wizardTest = {
						ok: false,
						error: error instanceof Error ? error.message : 'unknown',
					};
					this.view = 'model-setup';
					this.modelSetupStep = 'review';
					this.selected = 0;
					this.setNote('合成样例测试失败');
				} finally {
					this.loading = false;
					this.tui.requestRender();
				}
			},
		});
	}

	private applyWizardTarget(): void {
		const target = this.wizardLlm;
		if (!target) return;
		const summary = summarizeModelTarget(target, process.env);
		if (!summary.preflight.ok) {
			this.setNote(`不能应用：${summary.preflightLabel}`);
			return;
		}
		if (this.wizardTest && !this.wizardTest.ok) {
			this.setNote('合成样例测试失败；请修复后重试，或手动修改配置');
			return;
		}
		const next = structuredClone(target);
		if (summary.needsRemoteConfirm) next.allowRemote = true;
		this.draft.llm = next;
		this.tab = 3;
		this.view = 'settings';
		this.settingsIndex = 3;
		this.selected = 0;
		this.setNote(
			`已回填整理目标${summary.needsRemoteConfirm ? '（远端，保存时确认）' : ''}${this.wizardTest?.ok ? '（合成样例通过）' : '（尚未发送合成样例）'}；保存后生效`,
		);
	}

	private editField(
		title: string,
		current: string,
		apply: (value: string) => void,
		options: { allowEmpty?: boolean; emptyHint?: string } = {},
	): void {
		const input = new Input();
		input.focused = true;
		input.setValue(current);
		this.inputMode = {
			input,
			title: `${title}（当前：${current || '空'}，${options.allowEmpty ? (options.emptyHint ?? '留空清除') : '空回车保留'}）`,
			onDone: (value: string) => {
				if (options.allowEmpty || value.trim() !== '') apply(value);
			},
		};
		input.onSubmit = (value: string) => {
			const state = this.inputMode;
			this.inputMode = null;
			state?.onDone(value);
			this.tui.requestRender();
		};
		input.onEscape = () => {
			this.inputMode = null;
			this.tui.requestRender();
		};
	}

	private setNote(text: string): void {
		this.note = text;
		this.tui.requestRender();
	}

	private openConfirm(state: Omit<ConfirmState, 'returnView'>): void {
		this.confirm = { ...state, returnView: this.view };
		this.confirmIndex = 0;
		this.view = 'confirm';
		this.tui.requestRender();
	}

	private backFromSub(): void {
		// 返回后保留筛选与焦点（设计稿）；草稿丢弃。
		this.view = this.previousView();
		this.expanded = false;
		this.draftText = null;
		this.note = '';
		this.tui.requestRender();
	}

	private clampSelection(): void {
		const count = this.itemCount();
		this.selected = Math.max(0, Math.min(this.selected, Math.max(0, count - 1)));
	}

	private scopeLabel(): string {
		const project = this.scope === 'project' ? '[当前项目]' : '当前项目';
		const all = this.scope === 'all' ? '[所有项目]' : '所有项目';
		return `${project}  ${all}`;
	}

	/**
	 * 概览动作：存在可修复配置（采集未授权 / 模型未配置）时追加一项直达对应设置字段，
	 * 跳转不修改任何配置（设计稿）。
	 */
	private overviewItems(): Array<{ label: string; suffix: string }> {
		const pending = pendingCandidateCount(this.root, this.cwd);
		const decision = captureDecision(this.config, this.cwd);
		const items = [
			{ label: '审阅昨夜候选', suffix: `${pending} 条` },
			{ label: '立即整理', suffix: '需确认范围' },
			{ label: '查看运行详情', suffix: '用量、跳过原因' },
			{ label: '夜间调度', suffix: '' },
		];
		if (!decision.allowed) {
			items.push({ label: '去开启采集授权', suffix: '采集关闭' });
		} else if (validateEndpoint(this.config.llm).kind === 'unset') {
			items.push({ label: '去配置整理服务', suffix: '模型未配置' });
		}
		return items;
	}

	private previousView(): View {
		if (this.tab === 0) return 'overview';
		if (this.tab === 1) return 'review';
		if (this.tab === 2) return 'memories';
		return 'settings';
	}

	private goTab(next: number): void {
		if (this.isDirty()) {
			// 设计稿：离开未保存草稿先提示；确认页默认选中「取消」。
			this.openConfirm({
				title: '放弃未保存的更改？',
				lines: ['切换页签会丢弃当前尚未保存的配置草稿。'],
				confirmLabel: '放弃并切换',
				onConfirm: () => this.switchTab(next),
			});
			return;
		}
		this.switchTab(next);
	}

	private switchTab(next: number): void {
		this.tab = (next + TABS.length) % TABS.length;
		this.view = this.previousView();
		this.selected = 0;
		this.settingsIndex = 0;
		this.expanded = false;
		this.filterMode = false;
		this.note = '';
		// 切页只重读配置，不重起 launchctl 探活（进入调度页时再刷新）。
		this.reloadConfig();
		this.tui.requestRender();
	}

	private handleFilterInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			this.filterMode = false;
			this.filterText = '';
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.enter)) {
			this.filterMode = false;
			this.selected = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.backspace)) {
			this.filterText = this.filterText.slice(0, -1);
		} else if (data.length === 1 && data >= ' ') {
			this.filterText += data;
		}
		this.selected = 0;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		// 整理过程中忽略输入，避免切换/关闭后异步回调落到错误页面。
		if (this.runProgress) return;
		if (this.inputMode) {
			this.inputMode.input.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (this.view === 'confirm' && this.confirm) {
			if (matchesKey(data, Key.escape)) {
				const state = this.confirm;
				this.confirm = null;
				this.view = state.returnView;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
				this.confirmIndex = this.confirmIndex === 0 ? 1 : 0;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				const state = this.confirm;
				this.confirm = null;
				// 先把视图还原回调用页：回调自己决定落到哪一页，没设视图的回调（如调度注册）
				// 也不会把面板留在「view=confirm 但 confirm=null」的空白页。
				this.view = state.returnView;
				if (this.confirmIndex === 1) {
					// 确认动作的边界：同步 onConfirm 抛错也要在这里接住并显示，不能穿出按键处理；
					// 异步回调的 rejection 由 catch 分支接住。
					let pending: void | Promise<void>;
					try {
						pending = state.onConfirm();
					} catch (error) {
						this.setNote(
							`操作失败：${error instanceof Error ? error.message : 'unknown'}`,
						);
						this.tui.requestRender();
						return;
					}
					void Promise.resolve(pending)
						.catch((error: unknown) => {
							this.setNote(
								`操作失败：${error instanceof Error ? error.message : 'unknown'}`,
							);
						})
						.finally(() => this.tui.requestRender());
				}
				this.tui.requestRender();
				return;
			}
			return;
		}
		if (this.filterMode) {
			this.handleFilterInput(data);
			return;
		}
		if (matchesKey(data, Key.shift('tab'))) {
			this.goTab(this.tab - 1);
			return;
		}
		if (matchesKey(data, Key.tab)) {
			this.goTab(this.tab + 1);
			return;
		}
		if (matchesKey(data, Key.escape)) {
			if (this.view === 'model-setup' && this.modelSetupStep !== 'choose') {
				this.returnToSetupChoose();
				return;
			}
			if (this.view !== this.previousView()) {
				this.backFromSub();
			} else if (this.isDirty()) {
				// 设计稿：离开未保存草稿先提示；确认页默认选中「取消」。
				this.openConfirm({
					title: '放弃未保存的更改？',
					lines: ['关闭面板会丢弃当前尚未保存的配置草稿。'],
					confirmLabel: '放弃并关闭',
					onConfirm: () => this.done(),
				});
			} else {
				this.done();
			}
			return;
		}
		if (this.view === 'candidate' && matchesKey(data, Key.ctrlShift('o'))) {
			this.expanded = !this.expanded;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			const step = matchesKey(data, Key.up) ? -1 : 1;
			// 设置页的高亮（render）、Space 与 Enter 都读 settingsIndex，上下键必须移动它。
			if (this.view === 'settings') {
				const fields = this.settingsFields().length;
				this.settingsIndex = fields ? (this.settingsIndex + step + fields) % fields : 0;
			} else {
				const count = this.itemCount();
				this.selected = count ? (this.selected + step + count) % count : 0;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
			if (this.view === 'settings') {
				this.settingsPage = this.settingsPage === 0 ? 1 : 0;
				this.settingsIndex = 0;
				this.tui.requestRender();
				return;
			}
			if (this.view === 'review' || this.view === 'memories') {
				this.scope = this.scope === 'project' ? 'all' : 'project';
				this.selected = 0;
				this.tui.requestRender();
				return;
			}
		}
		if (matchesKey(data, Key.space) && this.view === 'settings') {
			const field = this.settingsFields()[this.settingsIndex];
			field?.toggle?.();
			this.tui.requestRender();
			return;
		}
		if (
			matchesKey(data, Key.space) &&
			this.view === 'model-setup' &&
			this.modelSetupStep === 'manual'
		) {
			const field = this.manualFields()[this.selected];
			field?.toggle?.();
			this.tui.requestRender();
			return;
		}
		if (data === '/') {
			if (this.view === 'review' || this.view === 'memories') {
				this.filterMode = true;
				this.filterText = '';
				this.tui.requestRender();
				return;
			}
		}
		if (matchesKey(data, Key.enter)) {
			this.runAction(() => this.activate());
			return;
		}
	}

	private itemCount(): number {
		switch (this.view) {
			case 'overview':
				return this.overviewItems().length;
			case 'review':
				return this.pendingForView().length;
			case 'memories':
				return this.memoriesForView().length;
			case 'candidate':
				return 7;
			case 'memory':
				return 1;
			case 'similar':
				return Math.max(1, this.similarMemories.length);
			case 'settings':
				return this.settingsFields().length;
			case 'model-setup':
				if (this.modelSetupStep === 'choose') return this.modelChoices.length + 1;
				if (this.modelSetupStep === 'manual') return this.manualFields().length;
				return this.reviewActions().length;
			case 'schedule':
				return 6;
			case 'run':
				return 1;
			default:
				return 0;
		}
	}

	private memoriesForView(): FormalMemory[] {
		const pool =
			this.scope === 'all' ? listMemories(this.root) : memoryPoolFor(this.root, this.cwd);
		if (!this.filterText) return pool;
		return pool.filter((memory) =>
			memory.text.toLowerCase().includes(this.filterText.toLowerCase()),
		);
	}

	async openManualPreview(): Promise<void> {
		this.tab = 0;
		this.view = 'overview';
		this.loading = true;
		this.setNote('正在预检手动整理范围…');
		const preview = await previewRun({
			root: this.root,
			cwd: this.cwd,
			mode: 'manual',
			now: this.now(),
		});
		this.loading = false;
		// 远端授权看 validateEndpoint 的 reason，而不是仅看 kind（未授权 / 非 HTTPS / 凭证缺失同样是 remote）。
		const endpointOk =
			preview.endpointReason === 'local' || preview.endpointReason === 'remote-authorized';
		const endpointLabel =
			preview.endpointKind === 'unset'
				? '未配置'
				: preview.endpointKind === 'local'
					? preview.endpointReason === 'local'
						? '本机'
						: `本机（${describeRunReason(preview.endpointReason)}）`
					: preview.endpointReason === 'remote-authorized'
						? '远端（已授权）'
						: `远端（${describeRunReason(preview.endpointReason)}）`;
		this.openConfirm({
			title: '确认手动整理',
			lines: [
				`项目：${this.cwd}`,
				`待整理材料：${preview.records} 条`,
				...(preview.recordsOutsideWindow > 0
					? [
							`窗口外材料：${preview.recordsOutsideWindow} 条（超出每项目 ${CONSOLIDATION_WINDOW} 条整理窗口，本轮不会读到）`,
						]
					: []),
				`整理服务：${endpointLabel} · ${preview.model || '未指定'}`,
				...(preview.endpointKind === 'remote' &&
				preview.endpointReason === 'remote-authorized'
					? ['材料将发送到已配置的远端服务。']
					: endpointOk
						? []
						: [
								`预检未通过：${describeRunReason(preview.endpointReason)}（${preview.endpointReason}）；确认后不会发送请求，本次整理会被跳过。`,
							]),
			],
			confirmLabel: '开始整理',
			onConfirm: async () => {
				this.loading = true;
				this.runProgress = {
					stage: '准备调用整理模型…',
					model: preview.model,
					endpointKind: preview.endpointKind,
					records: preview.records,
				};
				this.startRunTicker();
				this.view = 'run';
				this.selected = 0;
				this.setNote('');
				this.tui.requestRender();
				let outcome: Awaited<ReturnType<typeof runOnce>>;
				try {
					outcome = await runOnce({
						root: this.root,
						mode: 'manual',
						cwd: this.cwd,
						now: this.now(),
						classifierCall: this.classifierCall,
						gateQuery: this.queryDecision,
						onProgress: (progress) => {
							if (!this.runProgress) return;
							this.runProgress = {
								...this.runProgress,
								stage:
									progress.phase === 'quality-check'
										? '正在夜间候选质检…'
										: '正在调用整理模型（最长等待 60 秒）',
								projectIndex: progress.projectIndex,
								totalProjects: progress.totalProjects,
								records: progress.records,
								checkIndex: progress.checkIndex,
								checkTotal: progress.checkTotal,
								waitStartedAt:
									progress.phase === 'calling-model'
										? this.now().getTime()
										: undefined,
							};
							this.tui.requestRender();
						},
					});
				} catch (error) {
					this.stopRunTicker();
					this.loading = false;
					this.runProgress = null;
					this.view = 'overview';
					this.setNote(`操作失败：${error instanceof Error ? error.message : 'unknown'}`);
					return;
				}
				this.stopRunTicker();
				this.loading = false;
				this.runProgress = null;
				this.view = 'run';
				this.selected = 0;
				this.reload();
				this.setNote(
					outcome.status === 'ok'
						? `整理完成：生成 ${outcome.candidates} 条候选，处理 ${outcome.records} 条材料${outcome.pruned?.remaining ? `，剩余 ${outcome.pruned.remaining} 条待下轮` : ''}`
						: `整理未完成：${describeRunReason(outcome.reason)}（${outcome.reason}）`,
				);
			},
		});
	}

	/**
	 * 异步动作的边界：失败原因显示在面板，不让异常变成未处理的 rejection。
	 * 数据文件/配置损坏时 previewRun、runOnce 会抛出（大声失败），此处是它们唯一的 UI 边界。
	 */
	private runAction(action: () => Promise<void>): void {
		void action().catch((error: unknown) => {
			this.loading = false;
			this.setNote(`操作失败：${error instanceof Error ? error.message : 'unknown'}`);
		});
	}

	startManualPreview(): void {
		this.runAction(() => this.openManualPreview());
	}

	private async activate(): Promise<void> {
		if (this.view === 'overview') {
			if (this.selected === 0) {
				this.tab = 1;
				this.view = 'review';
				this.selected = 0;
				this.tui.requestRender();
				return;
			}
			if (this.selected === 1) {
				await this.openManualPreview();
				return;
			}
			if (this.selected === 2) {
				this.view = 'run';
				this.selected = 0;
				this.tui.requestRender();
				return;
			}
			if (this.selected === 3) {
				this.view = 'schedule';
				this.selected = 0;
				this.refreshSchedule();
				this.tui.requestRender();
				return;
			}
			// 第 5 项：直达对应设置字段（跳转不修改配置）。
			const captureAllowed = captureDecision(this.config, this.cwd).allowed;
			this.tab = 3;
			this.view = 'settings';
			this.selected = 0;
			this.settingsPage = captureAllowed ? 1 : 0;
			// 个人页 index 3 = 「整理模型」向导，项目页 index 0 = 「允许采集此项目」。
			this.settingsIndex = captureAllowed ? 3 : 0;
			this.refreshSchedule();
			this.tui.requestRender();
			return;
		}
		if (this.view === 'review') {
			const list = this.pendingForView();
			const item = list[this.selected];
			if (!item) return;
			this.activeCandidateId = item.id;
			this.view = 'candidate';
			this.selected = 0;
			this.expanded = false;
			this.draftText = null;
			this.note = '';
			this.similarMemories = memoryPoolFor(this.root, item.project);
			this.tui.requestRender();
			return;
		}
		if (this.view === 'memories') {
			const item = this.memoriesForView()[this.selected];
			if (!item) return;
			this.activeMemoryId = item.id;
			this.view = 'memory';
			this.selected = 0;
			this.tui.requestRender();
			return;
		}
		if (this.view === 'candidate') {
			await this.activateCandidateAction();
			return;
		}
		if (this.view === 'memory') {
			const memory = this.activeMemory();
			if (!memory) return;
			this.openConfirm({
				title: '确认撤回正式记忆',
				lines: [
					memory.text,
					'撤回后，后续会话请求不再带入这条记忆；记录保留，原候选回到待审。',
				],
				confirmLabel: '确认撤回',
				onConfirm: () => {
					withdrawMemory(this.root, memory.id);
					this.invalidateDoctor();
					this.view = 'memories';
					this.clampSelection();
					this.setNote('已撤回正式记忆，原候选回到待审');
				},
			});
			return;
		}
		if (this.view === 'settings') {
			await this.activateSettings();
			return;
		}
		if (this.view === 'model-setup') {
			await this.activateModelSetup();
			return;
		}
		if (this.view === 'schedule') {
			await this.activateSchedule();
			return;
		}
		if (this.view === 'run') {
			this.view = 'overview';
			this.selected = 0;
			this.tui.requestRender();
			return;
		}
		if (this.view === 'similar') {
			const memory = this.similarMemories[this.selected];
			if (memory) {
				this.activeMemoryId = memory.id;
				this.view = 'memory';
				this.selected = 0;
				this.tui.requestRender();
			}
		}
	}

	private async activateCandidateAction(): Promise<void> {
		const candidate = this.activeCandidate();
		if (!candidate) return;
		switch (this.selected) {
			case 0: {
				// 改写只进审阅草稿，批准时保存确认的版本，不改原候选（设计稿）。
				this.editField('编辑候选正文', this.draftText ?? candidate.text, (value) => {
					this.draftText = value.trim();
					this.setNote('候选正文已修改（草稿），批准时保存');
				});
				return;
			}
			case 1: {
				const text = this.draftText ?? candidate.text;
				this.openConfirm({
					title: '确认批准到来源项目',
					lines: [text, `批准后仅在项目 ${candidate.project} 的后续会话中参考。`],
					confirmLabel: '确认批准',
					onConfirm: () => {
						approveCandidate(this.root, candidate.id, {
							scope: 'project',
							...(this.draftText ? { text: this.draftText } : {}),
						});
						this.draftText = null;
						this.invalidateDoctor();
						this.view = 'review';
						this.clampSelection();
						this.setNote('已批准到来源项目');
					},
				});
				return;
			}
			case 2: {
				const text = this.draftText ?? candidate.text;
				this.openConfirm({
					title: '确认批准为个人全局记忆',
					lines: [
						text,
						'全局记忆会在后续所有项目的会话中作为参考出现（不受该项目采集授权限制）。请确认这不是项目专属事实。',
					],
					confirmLabel: '确认批准为全局',
					onConfirm: () => {
						approveCandidate(this.root, candidate.id, {
							scope: 'global',
							...(this.draftText ? { text: this.draftText } : {}),
						});
						this.draftText = null;
						this.invalidateDoctor();
						this.view = 'review';
						this.clampSelection();
						this.setNote('已批准为个人全局记忆');
					},
				});
				return;
			}
			case 3: {
				// 设计稿：先用本地检索列出可能冲突的同作用域条目，高亮停在最相似的那条。
				const similar = findSimilarMemories(this.root, candidate);
				if (!similar.length) {
					this.setNote('本地检索未发现相似正式记忆');
					return;
				}
				this.similarMemories = similar;
				this.view = 'similar';
				this.selected = 0;
				return;
			}
			case 4: {
				await this.startConflictAdvice(candidate);
				return;
			}
			case 5: {
				// 临时忽略：默认 8 周，可改成正整数周数；不改状态与正文，只写 keepUntil。
				this.editField('忽略时长（周）', String(KEEP_DEFAULT_WEEKS), (value) => {
					const weeks = Number(value.trim());
					if (!Number.isInteger(weeks) || weeks < 1 || weeks > 520) {
						this.setNote('忽略时长需为 1–520 的整数周（默认 8）');
						return;
					}
					try {
						keepCandidate(this.root, candidate.id, weeks, this.now());
					} catch (error) {
						this.setNote(
							`忽略失败：${error instanceof Error ? error.message : 'unknown'}`,
						);
						return;
					}
					this.invalidateDoctor();
					this.view = 'review';
					this.clampSelection();
					this.setNote(`已忽略 ${weeks} 周，状态不变`);
				});
				return;
			}
			case 6: {
				// 拒绝判定：可选说明（留空也允许），判定未解除前不能再批准。
				this.editField(
					'拒绝判定说明（可留空）',
					'',
					(value) => {
						// 这个回调在输入框提交里同步执行，不是异步动作边界：写盘失败要当场显示，不能穿出按键处理。
						try {
							refuseCandidate(this.root, candidate.id, value, this.now());
						} catch (error) {
							this.setNote(
								`拒绝判定失败：${error instanceof Error ? error.message : 'unknown'}`,
							);
							return;
						}
						this.draftText = null;
						this.invalidateDoctor();
						this.view = 'review';
						this.clampSelection();
						this.setNote('已拒绝判定候选');
					},
					{ allowEmpty: true, emptyHint: '留空 = 不记理由' },
				);
				return;
			}
			default:
				return;
		}
	}

	private async startConflictAdvice(candidate: Candidate): Promise<void> {
		if (!this.config.classifier.conflictAdvice) {
			this.setNote('人工冲突比对本地关闭；可在设置中开启');
			return;
		}
		if (!this.config.classifier.provider || !this.config.classifier.model) {
			this.setNote('判定模型未配置');
			return;
		}
		if (!this.classifierCall) {
			this.setNote('当前环境无可用判定模型');
			return;
		}
		const gate = this.queryDecision(CAPABILITY_CONFLICT);
		if (!gate.allowed || !gate.token) {
			this.setNote(`模型比对不可用：${gate.reason || '总控禁用或不可读取'}`);
			return;
		}
		const conflict = findCandidateConflict(this.root, candidate);
		if (!conflict) {
			this.setNote('没有需要比对的相似正式记忆');
			return;
		}
		const available = this.classifierAvailable ? await this.classifierAvailable() : true;
		if (!available) {
			this.setNote('当前环境无可用判定模型');
			return;
		}
		this.openConfirm({
			title: '确认请求模型比对',
			lines: [
				`将候选正文与 1 条相似正式记忆发送给判定服务 ${this.config.classifier.provider}/${this.config.classifier.model}。`,
				'不发送原始采集材料或项目路径。模型只给建议，不改变批准状态。',
			],
			confirmLabel: '发送并比对',
			onConfirm: async () => {
				this.setNote('正在请求模型比对…');
				const advice = await adviseConflict({
					call: this.classifierCall!,
					candidateText: candidate.text,
					memoryText: conflict.memory.text,
				});
				const after = this.queryDecision(CAPABILITY_CONFLICT);
				this.view = 'candidate';
				if (!after.allowed || after.token !== gate.token) {
					this.setNote('总控状态已变化，未展示旧结果');
					return;
				}
				this.setNote(`${advice.verdict}：${advice.note}`);
			},
		});
	}

	private async activateSettings(): Promise<void> {
		const fields = this.settingsFields();
		const field = fields[this.settingsIndex];
		if (!field) return;
		// Enter 只做进入/编辑，开关一律 Space（TUI 交互规范 §6.1 强制）。
		if (this.settingsIndex === fields.length - 1) {
			await this.saveSettings();
			return;
		}
		if (this.settingsPage === 1 && field.label === '夜间调度管理') {
			this.view = 'schedule';
			this.selected = 0;
			this.refreshSchedule();
			this.tui.requestRender();
			return;
		}
		if (field.toggle) {
			this.setNote('按 Space 切换该开关');
			return;
		}
		await field.edit?.();
		this.tui.requestRender();
	}

	private async saveSettings(): Promise<void> {
		if (!this.isDirty()) {
			this.setNote('没有需要保存的更改');
			return;
		}
		const normalized = normalizeConfig(this.draft);
		const plan = planPurge(this.root, normalized, this.now());
		const next = structuredClone(normalized);
		const check = validateEndpoint(next.llm);
		const remoteHost = check.kind === 'remote' ? new URL(next.llm.endpoint).host : '';
		const proceed = () => this.confirmPurgeThenSave(next, plan);
		if (remoteHost && next.llm.allowRemote) {
			this.openConfirm({
				title: '确认保存远端服务配置',
				lines: [
					`采集材料经筛选脱敏后将发送到远端服务：${remoteHost}`,
					'仅在你确认后保存。',
				],
				confirmLabel: '保存远端配置',
				onConfirm: proceed,
			});
			return;
		}
		proceed();
	}

	/** 保存前有两段确认（远端 → 清理）时依次走完，不能进了一段就跳过另一段。 */
	private confirmPurgeThenSave(next: SleepConfig, plan: PurgePlan): void {
		this.view = 'settings';
		const expiredCount = plan.captureExpired + plan.candidatesExpired;
		if (expiredCount > 0) {
			this.openConfirm({
				title: '确认保存并清理过期条目',
				lines: [
					`新保留期会清理 ${plan.captureExpired} 条采集材料和 ${plan.candidatesExpired} 条未审候选。`,
					'已批准/已拒绝的候选记录与正式记忆都不受影响。',
				],
				confirmLabel: '保存并清理',
				onConfirm: () => {
					this.persistDraft(next);
					// 确认页承诺「保存并清理」，保存后立即按新保留期执行。
					const purged = purgeExpired(this.root, this.config, this.now());
					this.view = 'settings';
					this.setNote(
						`已保存配置，清理 ${purged.captureExpired} 条材料与 ${purged.candidatesExpired} 条未审候选`,
					);
				},
			});
			return;
		}
		this.persistDraft(next);
		this.setNote('已保存配置');
	}

	private persistDraft(next: SleepConfig): void {
		saveUserConfig(this.root, next);
		const endpoint = validateEndpoint(next.llm);
		appendRunEvent(this.root, {
			event: 'config-saved',
			model: next.llm.model,
			api: next.llm.api,
			endpointKind: endpoint.kind,
			endpointReason: endpoint.reason,
			apiKeyEnv: next.llm.apiKeyEnv || null,
			maxOutputTokens: next.llm.maxOutputTokens,
			maxInputChars: next.llm.maxInputChars,
			callsPerNight: next.llm.callsPerNight,
			contextWindow: next.llm.contextWindow ?? null,
			allowRemote: next.llm.allowRemote,
			scheduleEnabled: this.scheduleGate?.allowed === true,
			captureRetentionDays: next.capture.retentionDays,
			candidateRetentionDays: next.candidates.retentionDays,
		});
		this.reload();
	}

	private openScheduleGuide(): void {
		try {
			this.ctx.ui?.setEditorText?.('/schedule');
		} catch {
			/* 回填失败不打断面板 */
		}
		this.done();
	}

	private async activateSchedule(): Promise<void> {
		const status = this.scheduleStatus;
		if (this.selected === 0) {
			this.refreshSchedule();
			this.setNote(
				status
					? `已刷新调度状态：${this.scheduleLabel(status.state)}（规则与开关由 /schedule 管理）`
					: '已刷新调度状态',
			);
			return;
		}
		if (this.selected === 1) {
			this.openScheduleGuide();
			return;
		}
		this.view = 'overview';
		this.selected = 0;
		this.tui.requestRender();
	}

	private modelSetupLines(width: number, fg: (color: string, text: string) => string): string[] {
		const lines: string[] = [];
		if (this.modelSetupStep === 'choose') {
			lines.push('  配置整理模型：选择来源');
			const usable = this.modelChoices.filter((choice) => choice.standalone).length;
			lines.push(
				`  Pi 独立入口可用 ${usable}/${this.modelChoices.length} · 选中后再确认凭证与目的地`,
			);
			const total = this.modelChoices.length + 1;
			const maxVisible = CONTENT_ROWS - 3;
			const startIdx = Math.max(
				0,
				Math.min(this.selected - Math.floor(maxVisible / 2), total - maxVisible),
			);
			if (!this.modelChoices.length) lines.push('  没有带凭证的 Pi 可用模型');
			for (let index = startIdx; index < Math.min(total, startIdx + maxVisible); index += 1) {
				const marker = index === this.selected ? '>' : ' ';
				if (index === 0) {
					const text = `${marker} 手动配置端点…    不在 Pi 列表中的服务`;
					const styled = `  ${text}`;
					lines.push(
						index === this.selected ? fg('accent', styled) : fg('warning', styled),
					);
				} else {
					const choice = this.modelChoices[index - 1];
					if (!choice) continue;
					const status = choice.standalone
						? modelChoiceAvailabilityLabel(choice)
						: `不可用：${modelChoiceAvailabilityLabel(choice)}`;
					const text = `${marker} ${choice.provider}/${choice.id}    ${status}`;
					if (!choice.standalone) lines.push(fg('dim', `  ${text}`));
					else if (index === this.selected) lines.push(fg('accent', `  ${text}`));
					else lines.push(`  ${text}`);
				}
			}
			if (this.note) lines.push(`  ${fg('accent', this.note)}`);
			return lines;
		}
		if (this.modelSetupStep === 'manual') {
			lines.push('  手动配置整理目标');
			lines.push('  只写草稿，不写入 token；保存时仍需确认目的地');
			const fields = this.manualFields();
			const maxVisible = CONTENT_ROWS - 4;
			const startIdx = Math.max(
				0,
				Math.min(this.selected - Math.floor(maxVisible / 2), fields.length - maxVisible),
			);
			fields.slice(startIdx, startIdx + maxVisible).forEach((field, offset) => {
				const index = startIdx + offset;
				const marker = index === this.selected ? '>' : ' ';
				const text = `${marker} ${field.label}${field.value ? `    ${field.value}` : ''}`;
				const safe = truncateToWidth(text, Math.max(10, width - 4));
				lines.push(index === this.selected ? fg('accent', `  ${safe}`) : `  ${safe}`);
			});
			if (this.note) lines.push(`  ${fg('accent', this.note)}`);
			return lines;
		}
		const target = this.wizardLlm ?? this.draft.llm;
		const summary = summarizeModelTarget(target, process.env);
		lines.push(`  确认整理目标 · ${this.wizardSource || '未指定'}`);
		lines.push(`  服务：${summary.endpointKindLabel} ${summary.endpoint || '未配置'}`);
		lines.push(`  模型：${summary.model || '未配置'} · 协议 ${summary.api}`);
		lines.push(`  凭证：${summary.credential}`);
		lines.push(`  ${summary.destinationShort}`);
		lines.push(`  预检：${summary.preflightLabel}`);
		lines.push(`  夜间：${summary.nightlyLabel}`);
		const testLabel = this.wizardTest
			? this.wizardTest.ok
				? `合成样例通过${this.wizardTest.tokens !== undefined ? `（tokens ${this.wizardTest.tokens}）` : ''}`
				: `失败 ${this.wizardTest.error ?? 'unknown'}`
			: '尚未发送合成样例';
		lines.push(`  测试：${testLabel}`);
		if (this.wizardTest?.hint) lines.push(`  提示：${this.wizardTest.hint}`);
		lines.push('  ──────────────────────────────────────────');
		this.reviewActions().forEach((action, index) => {
			const marker = index === this.selected ? '>' : ' ';
			lines.push(
				index === this.selected
					? fg('accent', `  ${marker} ${action}`)
					: `  ${marker} ${action}`,
			);
		});
		if (this.note) lines.push(`  ${fg('accent', this.note)}`);
		return lines;
	}

	private contentLines(width: number): string[] {
		const fg = this.theme.fg;
		const lines: string[] = [];
		if (this.view === 'overview') {
			const pending = pendingCandidateCount(this.root, this.cwd);
			const decision = captureDecision(this.config, this.cwd);
			const state = this.scheduleStatus;
			const persisted = readState(this.root);
			const last = persisted.lastRun;
			const lastAttempt = persisted.lastAttempt;
			const skipCount = persisted.skipCount ?? 0;
			const stats = persisted.captureStats;
			lines.push(`  当前项目：${this.cwd}`);
			lines.push(
				`  采集：${decision.allowed ? '已授权' : `关闭 (${decision.reason})`} · 待审候选：${pending} 条`,
			);
			lines.push(
				`  采集统计：接受 ${stats?.accepted ?? 0} · 敏感跳过 ${stats?.skippedSensitive ?? 0} · 过长跳过 ${stats?.skippedTooLong ?? 0} · 未授权跳过 ${stats?.skippedUnauthorized ?? 0}`,
			);
			const effectiveSpec = sleepEffectiveSpec(this.config);
			const gate = this.scheduleGate;
			const runState = !gate
				? '未知'
				: gate.allowed
					? '已启用'
					: gate.reason === 'schedule-skipped-once'
						? `单次跳过（至 ${gate.until ? formatLocalTime(gate.until, { seconds: false }) : '未知'} 恢复）`
						: gate.reason === 'schedule-gate-unreadable'
							? '总控不可读取（按禁止处理）'
							: '已停用';
			lines.push(
				`  调度：${state ? this.scheduleLabel(state.state) : '未知'} · 运行状态：${runState} · 规则 ${describeTriggerSpec(effectiveSpec)}（/schedule 管理）`,
			);
			lines.push(
				`  上次运行：${last ? `${formatLocalTime(last.at, { seconds: false })} ${statusLabel(last.status)} · ${describeRunReason(last.reason)} · 候选 ${last.candidates}` : '尚无记录'}`,
			);
			lines.push(
				`  最后尝试：${lastAttempt ? describeAttempt(lastAttempt, skipCount) : '尚无记录'}`,
			);
			const findings = this.currentDoctor();
			lines.push(
				findings.findings.length
					? `  体检：${findings.findings.length} 条发现 · 紧急度 ${findings.urgency}（/sleep doctor 查看）`
					: `  体检：${fg('dim', '未发现问题')}`,
			);
			lines.push('  ──────────────────────────────────────────');
			const items = this.overviewItems();
			items.forEach((item, index) => {
				const marker = index === this.selected ? '>' : ' ';
				const text = `${marker} ${item.label}${item.suffix ? `    ${item.suffix}` : ''}`;
				lines.push(index === this.selected ? fg('accent', `  ${text}`) : `  ${text}`);
			});
		} else if (this.view === 'review') {
			lines.push(`  ${this.scopeLabel()}`);
			if (this.filterMode) lines.push(`  筛选：${this.filterText || ''}`);
			else if (this.filterText) lines.push(`  筛选结果：${this.filterText}`);
			const list = this.pendingForView();
			if (!list.length) {
				lines.push(
					`  ${fg('dim', this.filterText ? '当前筛选无匹配候选' : '当前没有待审候选')}`,
				);
			}
			const maxVisible = CONTENT_ROWS - 3;
			const startIdx = Math.max(
				0,
				Math.min(this.selected - Math.floor(maxVisible / 2), list.length - maxVisible),
			);
			for (const [offset, candidate] of list
				.slice(startIdx, startIdx + maxVisible)
				.entries()) {
				const index = startIdx + offset;
				const marker = index === this.selected ? '>' : ' ';
				const summary = candidate.text
					.replace(/\s+/g, ' ')
					.slice(0, Math.max(20, width - 30));
				const text = `${marker} ${summary}    ${formatLocalDate(candidate.createdAt)}`;
				lines.push(index === this.selected ? fg('accent', `  ${text}`) : `  ${text}`);
			}
		} else if (this.view === 'candidate') {
			const candidate = this.activeCandidate();
			if (!candidate) {
				lines.push('  候选不存在');
			} else {
				const conflict = findCandidateConflict(this.root, candidate);
				const body = this.draftText ?? candidate.text;
				const detail: string[] = [];
				detail.push(`  来源：${candidate.project} · 整理批次 ${candidate.batchId}`);
				detail.push(
					`  摘要${this.draftText ? '（草稿）' : ''}：${body.replace(/\s+/g, ' ').slice(0, Math.max(20, width - 10))}`,
				);
				detail.push(
					`  冲突：${conflict ? '存在相似正式记忆，可查看或请求比对' : '本地检索未见相似正式记忆'}`,
					...(candidate.quality
						? [
								`  质检：${candidate.quality.verdict}${candidate.quality.reason ? `（${candidate.quality.reason}）` : ''}`,
							]
						: []),
				);
				if (this.expanded)
					detail.push(...wrapText(body, Math.max(20, width - 6)).slice(0, 4));
				else detail.push(`  正文：${fg('dim', 'Ctrl+Shift+O 展开')}`);
				if (candidate.tags?.length) detail.push(`  标签：${candidate.tags.join(' / ')}`);
				if (candidate.eventAt) detail.push(`  所述时刻：${candidate.eventAt}`);
				if (candidate.keepUntil)
					detail.push(
						`  忽略至：${formatLocalTime(candidate.keepUntil, { seconds: false })}`,
					);
				if (candidate.note) detail.push(`  拒绝判定理由：${candidate.note}`);
				if (this.note) detail.push(`  ${fg('accent', this.note)}`);
				const actions = [
					'编辑候选正文',
					'批准到来源项目',
					'批准为个人全局',
					'查看相似正式记忆',
					'请求模型比对',
					'忽略一段时间',
					'拒绝判定（可记理由）',
				];
				// 操作区固定可见：详情过长时只裁剪详情区，保证选中项和 7 个动作不被 CONTENT_ROWS 截掉。
				const detailBudget = Math.max(0, CONTENT_ROWS - actions.length);
				lines.push(...detail.slice(0, detailBudget));
				actions.forEach((action, index) => {
					const marker = index === this.selected ? '>' : ' ';
					const disabled =
						action === '请求模型比对' && !this.config.classifier.conflictAdvice;
					const text = `${marker} ${action}${disabled ? '（本地关闭）' : ''}`;
					lines.push(index === this.selected ? fg('accent', `  ${text}`) : `  ${text}`);
				});
			}
		} else if (this.view === 'memories') {
			const list = this.memoriesForView();
			lines.push(`  ${this.scopeLabel()} · ${list.length} 条`);
			if (this.filterMode) lines.push(`  筛选：${this.filterText || ''}`);
			else if (this.filterText) lines.push(`  筛选结果：${this.filterText}`);
			if (!list.length)
				lines.push(
					`  ${fg('dim', this.filterText ? '当前筛选无匹配记忆' : '尚无正式记忆')}`,
				);
			const maxVisible = CONTENT_ROWS - 3;
			const startIdx = Math.max(
				0,
				Math.min(this.selected - Math.floor(maxVisible / 2), list.length - maxVisible),
			);
			for (const [offset, memory] of list.slice(startIdx, startIdx + maxVisible).entries()) {
				const index = startIdx + offset;
				const marker = index === this.selected ? '>' : ' ';
				const scope = memory.scope === 'global' ? '全局' : '项目';
				const summary = memory.text.replace(/\s+/g, ' ').slice(0, Math.max(20, width - 30));
				const text = `${marker} [${scope}] ${summary}`;
				lines.push(index === this.selected ? fg('accent', `  ${text}`) : `  ${text}`);
			}
		} else if (this.view === 'memory') {
			const memory = this.activeMemory();
			if (!memory) lines.push('  记忆不存在');
			else {
				lines.push(
					`  作用域：${memory.scope === 'global' ? '个人全局' : `项目 ${memory.project}`}`,
				);
				lines.push(`  批准时间：${formatLocalTime(memory.approvedAt)}（本地）`);
				lines.push('  正文：');
				for (const line of wrapText(memory.text, Math.max(20, width - 6)).slice(0, 8))
					lines.push(`  ${line}`);
				lines.push('');
				lines.push(
					this.selected === 0
						? fg('accent', '  > 撤回这条正式记忆')
						: '    撤回这条正式记忆',
				);
				if (this.note) lines.push(`  ${fg('accent', this.note)}`);
			}
		} else if (this.view === 'similar') {
			lines.push('  相似正式记忆（本地检索）');
			this.similarMemories.slice(0, CONTENT_ROWS - 3).forEach((memory, index) => {
				const marker = index === this.selected ? '>' : ' ';
				const text = `${marker} ${memory.text.replace(/\s+/g, ' ').slice(0, Math.max(20, width - 10))}`;
				lines.push(index === this.selected ? fg('accent', `  ${text}`) : `  ${text}`);
			});
			if (!this.similarMemories.length) lines.push('  无');
		} else if (this.view === 'model-setup') {
			lines.push(...this.modelSetupLines(width, fg));
		} else if (this.view === 'settings') {
			const page = this.settingsPage === 0 ? '[当前项目]  个人' : '当前项目  [个人]';
			lines.push(`  范围：${page} · 项目 ${this.cwd}`);
			lines.push(
				`  ${this.isDirty() ? fg('warning', '有未保存更改（保存后生效）') : fg('dim', '无未保存更改')}`,
			);
			const fields = this.settingsFields();
			const maxVisible = CONTENT_ROWS - 5;
			const startIdx = Math.max(
				0,
				Math.min(
					this.settingsIndex - Math.floor(maxVisible / 2),
					fields.length - maxVisible,
				),
			);
			fields.slice(startIdx, startIdx + maxVisible).forEach((field, offset) => {
				const index = startIdx + offset;
				const marker = index === this.settingsIndex ? '>' : ' ';
				const text = `${marker} ${field.label}${field.value ? `    ${field.value}` : ''}`;
				lines.push(
					index === this.settingsIndex
						? fg('accent', `  ${truncateToWidth(text, width - 4)}`)
						: `  ${truncateToWidth(text, width - 4)}`,
				);
			});
			if (this.note) lines.push(`  ${fg('accent', this.note)}`);
		} else if (this.view === 'schedule') {
			const status = this.scheduleStatus;
			const gate = this.scheduleGate;
			const spec = sleepEffectiveSpec(this.config);
			const now = this.now();
			const gateText = !gate
				? '未知'
				: gate.allowed
					? '已启用'
					: gate.reason === 'schedule-gate-unreadable'
						? '总控不可读取（按禁止处理）'
						: gate.reason === 'schedule-skipped-once'
							? `单次跳过（至 ${gate.until ? formatLocalTime(gate.until, { seconds: false }) : '未知'} 自动恢复）`
							: gate.reason === 'schedule-gate-disabled'
								? '已停用（总控或任务开关关闭）'
								: `已停用（${gate.reason}）`;
			const next = nextTriggerDate(spec, now);
			const nextText = next ? formatLocalTime(next.toISOString(), { seconds: false }) : '无';
			const envNames = this.config.llm.apiKeyEnv ? [this.config.llm.apiKeyEnv] : [];
			const envText = describeTaskEnv(envNames, this.scheduleReadiness ?? undefined);
			lines.push(`  执行规则：${describeTriggerSpec(spec)}（由 /schedule 管理）`);
			lines.push(`  运行状态：${gateText} · 下次 ${nextText}（本机）`);
			lines.push(
				`  系统任务：${status ? this.scheduleLabel(status.state) : '未知'} · 私有凭证：${envText}`,
			);
			lines.push(`  详情：${status?.detail ?? 'unknown'}`);
			if (status?.legacyPresent)
				lines.push(
					'  旧版调度项：发现旧 label/旧 cron 标记，请在 /schedule 重新注册或注销以清理',
				);
			lines.push('  ──────────────────────────────────────────');
			const items = [
				'刷新调度状态',
				'前往 /schedule 管理规则与系统任务（回填 /schedule）',
				'返回概览',
			];
			items.forEach((item, index) => {
				const marker = index === this.selected ? '>' : ' ';
				lines.push(
					index === this.selected
						? fg('accent', `  ${marker} ${item}`)
						: `  ${marker} ${item}`,
				);
			});
			if (this.note) lines.push(`  ${fg('accent', this.note)}`);
		} else if (this.view === 'run') {
			const persisted = readState(this.root);
			const last = persisted.lastRun;
			const lastAttempt = persisted.lastAttempt;
			const skipCount = persisted.skipCount ?? 0;
			const wrapWidth = Math.max(20, width - 6);
			lines.push('  运行详情（仅元数据）');
			if (this.runProgress) {
				const p = this.runProgress;
				lines.push(`  阶段：${p.stage}`);
				if (
					p.checkIndex !== undefined &&
					p.checkTotal !== undefined &&
					p.projectIndex !== undefined &&
					p.totalProjects !== undefined
				) {
					lines.push(
						`  进度：候选质检 ${p.checkIndex}/${p.checkTotal} · 项目 ${p.projectIndex}/${p.totalProjects}`,
					);
				} else if (p.projectIndex !== undefined && p.totalProjects !== undefined) {
					lines.push(
						`  进度：项目 ${p.projectIndex}/${p.totalProjects} · 本次发送 ${p.records} 条材料`,
					);
					if (p.waitStartedAt !== undefined) {
						const waited = Math.min(
							60,
							Math.max(
								0,
								Math.floor((this.now().getTime() - p.waitStartedAt) / 1000),
							),
						);
						lines.push(`  等待：${waited}/60 秒 · 超时前返回即完成`);
					}
				} else {
					lines.push(`  待整理材料：${p.records} 条`);
				}
				lines.push(
					`  模型：${p.model || '未配置'} · 服务：${p.endpointKind === 'local' ? '本机' : p.endpointKind === 'remote' ? '远端' : '未配置'}`,
				);
				lines.push('');
				lines.push(fg('dim', '  请稍候，完成后自动显示运行详情。'));
			} else if (!last) {
				if (!lastAttempt) lines.push('  尚无运行记录');
				else {
					lines.push(`  时间：${formatLocalTime(lastAttempt.at)}（本地）`);
					lines.push(
						`  方式：${lastAttempt.mode === 'scheduled' ? '夜间调度' : '手动'} · 状态：跳过`,
					);
					for (const wrapped of wrapText(
						`原因：${describeRunReason(lastAttempt.reason)}（${lastAttempt.reason}）`,
						wrapWidth,
					).slice(0, 2))
						lines.push(`  ${wrapped}`);
					if (skipCount > 0) lines.push(`  连续跳过：${skipCount} 次`);
				}
			} else {
				lines.push(`  时间：${formatLocalTime(last.at)}（本地）`);
				lines.push(
					`  方式：${last.mode === 'scheduled' ? '夜间调度' : '手动'} · 状态：${statusLabel(last.status)}`,
				);
				for (const wrapped of wrapText(
					`原因：${describeRunReason(last.reason)}（${last.reason}）`,
					wrapWidth,
				).slice(0, 2))
					lines.push(`  ${wrapped}`);
				if (last.detail) {
					for (const wrapped of wrapText(`诊断：${last.detail}`, wrapWidth).slice(0, 2))
						lines.push(`  ${wrapped}`);
				}
				if (last.status !== 'ok') {
					const hint = runFailureHint(last.reason, this.config.llm, last.detail);
					if (hint && !hint.startsWith('请求失败：')) {
						for (const wrapped of wrapText(`提示：${hint}`, wrapWidth).slice(0, 3))
							lines.push(`  ${wrapped}`);
					}
				}
				lines.push(
					`  项目 ${last.projects} · 材料 ${last.records} · 候选 ${last.candidates} · tokens ${last.tokens ?? 0}`,
				);
				if (lastAttempt && (skipCount > 0 || lastAttempt.reason !== last.reason)) {
					for (const wrapped of wrapText(
						`最后尝试：${describeAttempt(lastAttempt, skipCount)}`,
						wrapWidth,
					).slice(0, 2))
						lines.push(`  ${wrapped}`);
				}
			}
			lines.push('');
			lines.push(fg('dim', this.runProgress ? '  整理进行中，请稍候…' : '  Esc 返回概览'));
		} else if (this.view === 'confirm' && this.confirm) {
			lines.push(`  ${fg('accent', this.confirm.title)}`);
			for (const line of this.confirm.lines) {
				for (const wrapped of wrapText(line, Math.max(20, width - 6)).slice(0, 2))
					lines.push(`  ${wrapped}`);
			}
			lines.push('');
			lines.push(this.confirmIndex === 0 ? fg('accent', '  > 取消') : '    取消');
			lines.push(
				this.confirmIndex === 1
					? fg('accent', `  > ${this.confirm.confirmLabel}`)
					: `    ${this.confirm.confirmLabel}`,
			);
		}
		if (this.inputMode) {
			lines.push(`  ${this.inputMode.title}`);
			const rendered = this.inputMode.input.render(Math.max(20, width - 6));
			lines.push(`  > ${rendered[0] ?? ''}`);
		}
		if (this.loading && !this.runProgress) lines.push(`  ${fg('warning', '处理中…')}`);
		if (
			this.note &&
			this.view !== 'candidate' &&
			this.view !== 'settings' &&
			this.view !== 'model-setup' &&
			this.view !== 'schedule' &&
			this.view !== 'memory'
		) {
			lines.push(`  ${fg('accent', this.note)}`);
		}
		return lines;
	}

	private scheduleLabel(state: ScheduleStatus['state']): string {
		if (state === 'unregistered') return '未注册';
		if (state === 'registered-paused') return '已注册但暂停';
		if (state === 'registered-enabled') return '已注册且启用';
		if (state === 'unsupported') return '当前平台不支持';
		if (state === 'remote') return '远程会话不显示';
		return '无法确认';
	}

	private footerText(): string {
		if (this.runProgress) return '整理进行中，请稍候…';
		if (this.view === 'confirm') return '↑↓ 选择 · Enter 确认 · Esc 返回';
		if (this.inputMode) return 'Enter 确认 · Esc 取消';
		if (this.view === 'model-setup') {
			if (this.modelSetupStep === 'choose') return '↑↓ 选择 · Enter 下一步 · Esc 返回';
			if (this.modelSetupStep === 'manual')
				return '↑↓ 选择 · Space 切换 · Enter 编辑 · Esc 返回';
			return '↑↓ 选择 · Enter 执行 · Esc 返回';
		}
		if (this.filterMode) return '输入筛选 · Backspace 删除 · Enter/ Esc 完成';
		if (this.view === 'settings')
			return '←→ 切范围 · ↑↓ 选择 · Space 切换 · Enter 编辑 · Esc 关闭';
		if (this.view === 'candidate')
			return '↑↓ 选择 · Enter 进入 · Ctrl+Shift+O 展开正文 · Esc 返回';
		if (this.view === 'review')
			return '↑↓ 选择 · ←→ 范围 · Enter 详情 · / 筛选 · Tab 切页 · Esc 返回';
		if (this.view === 'memories')
			return '↑↓ 选择 · ←→ 范围 · Enter 详情 · / 筛选 · Tab 切页 · Esc 返回';
		return 'Tab/Shift+Tab 切页 · ↑↓ 选择 · Enter 进入 · Esc 关闭';
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, width);
		const fg = this.theme.fg;
		const title = '── pi-sleep-memory ';
		const fill = '─'.repeat(Math.max(0, safeWidth - visibleWidth(title)));
		const lines: string[] = [truncateToWidth(fg('accent', title + fill), safeWidth)];
		lines.push(this.tabLine(safeWidth));
		lines.push(truncateToWidth(` ${'─'.repeat(Math.max(0, safeWidth - 2))} `, safeWidth));
		let content: string[];
		try {
			content = this.contentLines(safeWidth).map((line) => truncateToWidth(line, safeWidth));
		} catch (error) {
			// 渲染边界：数据文件损坏等错误要显示出来，不能当空列表假装没有数据。
			const message = error instanceof Error ? error.message : 'unknown';
			content = [`  ${fg('error', `读取数据失败：${message}`)}`].map((line) =>
				truncateToWidth(line, safeWidth),
			);
		}
		for (let i = 0; i < CONTENT_ROWS; i += 1) lines.push(content[i] ?? '');
		lines.push(truncateToWidth(`    ${this.footerText()}`, safeWidth));
		lines.push(truncateToWidth(` ${'─'.repeat(Math.max(0, safeWidth - 2))} `, safeWidth));
		while (lines.length < PANEL_ROWS) lines.push('');
		return lines.slice(0, PANEL_ROWS).map((line) => truncateToWidth(line, safeWidth));
	}

	invalidate(): void {}

	dispose(): void {}
}

function wrapText(text: string, width: number): string[] {
	const max = Math.max(8, width);
	const lines: string[] = [];
	let current = '';
	for (const ch of text) {
		if (ch === String.fromCharCode(10)) {
			lines.push(current);
			current = '';
			continue;
		}
		if (visibleWidth(current + ch) > max) {
			lines.push(current);
			current = ch;
		} else {
			current += ch;
		}
	}
	if (current || !lines.length) lines.push(current);
	return lines;
}

export async function openSleepPanel(
	options: Omit<SleepPanelOptions, 'tui' | 'theme' | 'done'> & {
		initial?: { tab?: number; view?: View };
		autoManual?: boolean;
	},
): Promise<void> {
	// dialog-source: human 用户通过 /sleep 主动打开的 TUI 面板
	await options.ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const panel = new SleepPanel({
			...options,
			tui,
			theme: {
				fg: (color: string, text: string) => theme.fg(color as never, text),
				bold: (text: string) => theme.bold(text),
			},
			done: () => done(undefined),
		});
		if (options.initial?.tab !== undefined) panel.tab = options.initial.tab;
		if (options.initial?.view) panel.view = options.initial.view;
		if (options.autoManual) panel.startManualPreview();
		const component = withPluginHelp(panel, {
			commands: sleepCommands,
			title: 'pi-sleep-memory',
			canOpenWhen: () => !panel.inputMode && !panel.filterMode,
			rows: () => tui.terminal?.rows ?? 24,
			refresh: () => tui.requestRender(),
			accent: (text) => theme.fg('accent', text),
			hintStyle: (text) => theme.fg('dim', text),
			ui: options.ctx.ui,
			close: () => done(undefined),
			beforeFill: async () => {
				if (!panel.isDirtyPublic()) return true;
				// dialog-source: human 帮助回填会关闭面板，先确认未保存草稿
				return await options.ctx.ui.confirm('放弃未保存的更改？', '回填命令会关闭面板。');
			},
		});
		return component;
	});
}
