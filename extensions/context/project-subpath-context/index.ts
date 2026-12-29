/**
 * project-subpath-context — 按文件访问提取项目子路径上下文（ADR-0115）
 *
 * pi 原生只加载 cwd 及其祖先的 `AGENTS.md` 与 `.agents/skills`。本插件在工具
 * **访问 cwd 之下的某个路径**时，把该路径所在目录链上的后代上下文取进来，
 * 追加到**那一次的工具结果**里（而不改 system prompt）——为的是保住 provider
 * 的前缀缓存：每条指令一生只发一次，不重发整段提示。
 *
 * 来源：fork 自 mkusaka/pi-lazy-agents v0.0.3（MIT），改造点见 README「与原版的差异」。
 *
 * 埋点说明（ADR-0115 D5）：本插件**不写** pi-journal 事实。注入文本随 tool result
 * 落 journal，`grep 'directory-instructions' <session>.jsonl` 即可还原「谁在何时被注入了
 * 什么」——按 ADR-0107 D4「能从 journal 既有痕迹读出的不重记」，再写一条事实只是重复。
 * 可观测改由 `/subpath` 与 `log.debug('inject …')` 承担。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { withPluginHelp, type HelpCommand } from '@zenone/pi-tui-helpers';
import { createStore, sanitizeConfig } from './config.js';
import type { SubpathContextConfig } from './config.js';
import { createSubpathPanel } from './panel.js';
import type { ConfigLayer, PanelSnapshot } from './panel.js';
import { buildViewModel } from './view.js';
import { projectPath } from './path.js';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { scanAncestors } from './ancestor.js';
import type { MissedRule } from './rules.js';
import { discover } from './discovery.js';
import { reminder } from './injection.js';
import { formatRegistryReport, parseAction } from './command.js';
import { Registry } from './registry.js';
import type { Discovery } from './registry.js';
import { evaluateSkillsPolicy, readSkillsApi, skillsAllowed } from './skills-policy.js';

const log = createLogger('project-subpath-context');

const STATUS_KEY = 'subpath';

const subpathCommands: readonly HelpCommand[] = [
	{ usage: '/subpath', description: '打开项目子路径上下文面板（也支持 on / off / reload）' },
	{ usage: '/subpath reload', description: '清空祖先段扫描缓存，下一次请求重扫' },
	{ usage: '/subpath on', description: '在用户层启用项目子路径上下文' },
	{ usage: '/subpath off', description: '在用户层关闭项目子路径上下文' },
];

export default function projectSubpathContext(pi: ExtensionAPI): void {
	const store = createStore();

	let registry = new Registry();
	let pending = new Map<string, Discovery>();
	/** 已随某条工具结果发出的键（路径+版本 / 技能路径）。 */
	let sent = new Set<string>();
	/** 「策略未就绪」只告警一次，避免每轮刷屏。 */
	let warnedNotReady = false;
	/** 上一轮由本插件写进 system prompt 的祖先段文件（下一轮先摘掉，避免重复追加）。 */
	let ancestorOwned = new Set<string>();
	/** 上一轮祖先段命中的文件集合（判「集合变化」用）。 */
	let ancestorPaths = new Set<string>();
	/** 已完成的重扫次数：首次不通知（那是基线）。 */
	let ancestorScans = 0;
	let ancestorListingCache = new Map<string, { mtimeMs: number; files: string[] }>();
	let ancestorMisses: MissedRule[] = [];
	/** 后代段最近一次发现的落空规则（ADR-0152 D4）。 */
	let descendantMisses: MissedRule[] = [];
	/** 落空告警每会话只打一次，避免每条工具结果刷屏。 */
	let warnedMisses = false;
	/** 当前分支上最新压缩条目的 id（用于感知无中断 turn_end 压缩） */
	let lastCompactionId: string | undefined;
	/** 上一次扫描分支时的 leaf id：leaf 未变则压缩条目也不可能变，跳过 O(branch) 扫描。 */
	let lastScannedLeaf: string | null | undefined;
	/**
	 * 状态栏上一次渲染的两个读数（ADR-0152「修订」）：`parent` = 上一轮 system prompt 里父级上下文的
	 * 份数，`child` = 上一轮的后代段已加载份数。箭头就是「本次 vs 这两个值」，渲染后立刻被覆盖。
	 */
	let statusParent: number | undefined;
	let statusChild: number | undefined;
	/** 上一轮真正写进状态栏的文本，用于避免无变化也调一次 `setStatus`。 */
	let statusText: string | undefined;
	/**
	 * 当前这一轮要显示的箭头（ADR-0152「修订」）。在读数**真的变了**时设置，在下一轮请求开始时
	 * （`before_agent_start` 开头就地清空）回落。不能渲染即清：同一轮里「加载完成」与「注入完成」
	 * 是两次 `updateStatus`，第一次的箭头会被第二次吃掉，用户只看得到无箭头的最终数字。
	 */
	let arrowParent: '↑' | '↓' | undefined;
	let arrowChild: '↑' | '↓' | undefined;

	const reset = (): void => {
		registry = new Registry();
		pending = new Map();
		sent = new Set();
		warnedNotReady = false;
		ancestorOwned = new Set();
		ancestorPaths = new Set();
		ancestorScans = 0;
		ancestorListingCache = new Map();
		ancestorMisses = [];
		descendantMisses = [];
		warnedMisses = false;
		lastCompactionId = undefined;
		lastScannedLeaf = undefined;
		statusParent = undefined;
		statusChild = undefined;
		statusText = undefined;
		arrowParent = undefined;
		arrowChild = undefined;
	};

	/** 落空规则：面板与文本报告都要看到，日志每会话只提醒一次。 */
	const noteMisses = (): void => {
		if (warnedMisses) return;
		const total = ancestorMisses.length + descendantMisses.length;
		if (total === 0) return;
		warnedMisses = true;
		log.warn(`存在落空规则（rule-missed: ${total}）`);
	};

	/**
	 * 当前分支上最后一个 compaction 条目的 id。
	 * 读取失败返回 `{ ok: false }`：与「确实没有压缩」区分开，调用方不得据此变更缓存。
	 */
	const latestCompactionId = (
		ctx: ExtensionContext,
	): { ok: true; id: string | undefined } | { ok: false } => {
		try {
			const branch = ctx.sessionManager.getBranch() as Array<{ type?: string; id?: string }>;
			for (let i = branch.length - 1; i >= 0; i -= 1) {
				if (branch[i]?.type === 'compaction') return { ok: true, id: branch[i].id };
			}
			return { ok: true, id: undefined };
		} catch (error) {
			log.warn(
				'读取分支失败，跳过本次压缩检测（compaction-detect-failed）:',
				error instanceof Error ? error.message : String(error),
			);
			return { ok: false };
		}
	};

	/**
	 * 感知压缩条目变化（包括 `turn_end` 无中断边界压缩——它不派发 `session_compact`）。
	 * 检测到新压缩条目时清空已发集合与待决映射，让下一条工具结果重发目录规范。
	 *
	 * 每次工具调用/结果都会被调用：用 leaf id 做输缓存，leaf 未变时直接返回，
	 * 避开每次 O(branch) 的 getBranch() 构造（长会话可感知）。
	 */
	const syncBoundaryCompaction = (
		ctx: ExtensionContext,
		opts: { clearPending?: boolean } = {},
	): void => {
		const clearPending = opts.clearPending ?? true;
		const leaf =
			typeof ctx.sessionManager?.getLeafId === 'function'
				? ctx.sessionManager.getLeafId()
				: undefined;
		// 未知 leaf（上下文未提供 getLeafId）时不走缓存，保留旧行为。
		if (leaf !== undefined && leaf === lastScannedLeaf) return;
		const scanned = latestCompactionId(ctx);
		// 读取失败：不缓存、不改 lastCompactionId（否则旧压缩会被下次成功读取误判为新压缩），
		// 下一次事件重试。
		if (!scanned.ok) return;
		lastScannedLeaf = leaf;
		const id = scanned.id;
		if (id === lastCompactionId) return;
		lastCompactionId = id;
		if (id === undefined) return;
		sent = new Set();
		if (clearPending) pending.clear();
		log.debug(
			`检测到压缩条目变化（compaction=${id}），重置已发集合${clearPending ? '与 pending' : ''}`,
		);
	};

	/**
	 * 祖先段（ADR-0152 D1）：写进 system prompt 的 `project_context`，与后代段的工具结果载体分开。
	 *
	 * 每轮重扫（D7），先摘掉上一轮自己加进去的条目再重建——否则会一轮轮追加重复内容。
	 * 与 pi 原生已加载的上下文文件按 realpath 去重（D4）：`AGENTS.md` 归 pi，这里一笔不加。
	 */
	pi.on('before_agent_start', async (event, ctx) => {
		const config = store.get();
		syncBoundaryCompaction(ctx);
		// 新的一轮：上一轮的箭头到此为止（ADR-0152「修订」）。先清再算，本轮若真变了会立刻重新设上。
		arrowParent = undefined;
		arrowChild = undefined;
		const options = event.systemPromptOptions as {
			contextFiles?: { path: string; content: string }[];
		};
		const previousPaths = ancestorPaths;
		// 就地修改（与 ADR-0066 同一范式）：换掉数组实例会被上游当成「整段变了」。
		const kept = options.contextFiles ?? (options.contextFiles = []);
		for (let index = kept.length - 1; index >= 0; index -= 1) {
			const file = kept[index];
			if (file && ancestorOwned.has(resolve(file.path))) kept.splice(index, 1);
		}
		ancestorOwned = new Set();
		ancestorPaths = new Set();

		// 扫描失败或本段未声明时，`P` 仍然要更新：它数的是 system prompt 里父级上下文的全部份数，
		// 与 `ancestorFiles` 有没有配无关（配空时 P 也常 ≥1，来自 pi 原生的全局与各级祖先）。
		if (config.enabled && config.ancestorFiles.length > 0) {
			const exclude = new Set(kept.map((file) => resolve(file.path)));
			let scan;
			try {
				scan = await scanAncestors({
					cwd: ctx.cwd,
					patterns: config.ancestorFiles,
					maxFileSizeBytes: config.maxFileSizeBytes,
					exclude,
					listingCache: ancestorListingCache,
				});
			} catch {
				log.warn('祖先段扫描失败，本轮不注入（ancestor-scan-failed）');
				updateStatus(ctx, kept.length);
				return;
			}

			ancestorMisses = scan.misses;
			noteMisses();
			for (const file of scan.files) {
				kept.push({ path: file.path, content: file.content });
				ancestorOwned.add(file.path);
				ancestorPaths.add(file.path);
			}

			const added = [...ancestorPaths].filter((path) => !previousPaths.has(path)).length;
			const removed = [...previousPaths].filter((path) => !ancestorPaths.has(path)).length;
			// 只落日志：变化量已由状态栏的 `↑`/`↓` 承担（ADR-0152「修订」），再弹一次通知等于同一件事说两遍。
			if (ancestorScans > 0 && added + removed > 0)
				log.info(`祖先规则命中变化 +${added} -${removed}`);
			ancestorScans += 1;
		}

		// `kept` 此刻 = 本轮 system prompt 将注入的全部父级上下文（pi 原生 + 本插件祖先段）。
		updateStatus(ctx, kept.length);
	});

	/**
	 * 一层的读取结果。`error !== undefined` 表示**文件存在但读不出**（坏 JSON / 非对象 / IO 错误）——
	 * 展示方可以当「未声明」继续工作，写入方必须拒绝（见 `saveLayer`）。
	 */
	interface LayerRead {
		raw: Record<string, unknown>;
		/** 净化后的本层声明。与 `raw` 同批算出并缓存——净化会 `log.warn`，重算一次就是一次刷屏。 */
		own: Partial<SubpathContextConfig>;
		error?: string;
	}

	/** 每层配置文件的解析结果缓存（按 mtime+size 失效），避免每帧渲染重复读盘与重复告警。 */
	const layerCache = new Map<ConfigLayer, { fingerprint: string; read: LayerRead }>();

	/**
	 * 读某一层文件里**自己声明**的原始 JSON 对象（不合并），并如实带回读取失败。
	 *
	 * - 该层没有文件（ENOENT）：常态，`raw = {}` 且无 error（= 未声明任何键）；
	 * - 坏 JSON / 顶层不是对象 / stat 或读取失败：`log.warn` 一次并带 `error`。
	 *
	 * 返回值连同净化结果一起按 `mtime+size` 缓存：净化（`sanitizeConfig`）对非法键会 `log.warn`，
	 * 而调用方每次渲染面板都会问一遍，逐次重算就会把同一条告警刷成每帧一条。
	 */
	const readLayerFile = (scope: ConfigLayer): LayerRead => {
		const paths = store.getPaths();
		const file = scope === 'project' ? paths.projectFile : paths.userFile;
		let fingerprint = 'missing';
		let statError: string | undefined;
		try {
			const metadata = statSync(file);
			fingerprint = `${metadata.mtimeMs}:${metadata.size}`;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') {
				fingerprint = 'missing';
			} else {
				// 非「不存在」的 stat 失败（EACCES / EIO …）不能当成「未声明」：把读不出当空层，
				// 随后的写入就会整文件覆盖，抹掉读不出的内容。
				statError = code ?? 'stat-error';
				fingerprint = `stat-error:${statError}`;
			}
		}
		const cached = layerCache.get(scope);
		if (cached?.fingerprint === fingerprint) return cached.read;

		let raw: Record<string, unknown> = {};
		let readError: string | undefined;
		if (statError !== undefined) {
			log.warn(`该层配置无法 stat（${statError}）`);
			readError = `stat ${statError}`;
		} else if (fingerprint !== 'missing') {
			try {
				const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'));
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					raw = parsed as Record<string, unknown>;
				} else {
					log.warn('该层配置不是 JSON 对象，按未声明展示（expected-object）');
					readError = 'expected-object';
				}
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				readError = code ?? 'parse-error';
				log.warn(`该层配置无法解析，按未声明展示（${readError}）`);
			}
		}
		const read: LayerRead = { raw, own: sanitizeConfig(raw) ?? {} };
		if (readError !== undefined) read.error = readError;
		layerCache.set(scope, { fingerprint, read });
		return read;
	};

	/** 某一层自己的、净化后的声明（非法键被丢弃并告警；净化结果与 `raw` 同批缓存）。 */
	const readOwnLayer = (scope: ConfigLayer): Partial<SubpathContextConfig> =>
		readLayerFile(scope).own;

	const oppositeLayer = (layer: ConfigLayer): ConfigLayer =>
		layer === 'project' ? 'user' : 'project';

	/**
	 * 某段规则的来源层：声明该键的最高层（project > user > 内置默认）。
	 *
	 * 数组是整段替换（`pi-config` 语义），所以「来源层」对整段成立，可逐条标注（ADR-0152 D8）。
	 */
	const ruleSource = (segment: 'ancestor' | 'descendant'): ConfigLayer | 'default' => {
		const key = segment === 'ancestor' ? 'ancestorFiles' : 'descendantFiles';
		if (readOwnLayer('project')[key] !== undefined) return 'project';
		if (readOwnLayer('user')[key] !== undefined) return 'user';
		return 'default';
	};

	/**
	 * 只把**自己这一层**已有的键 + 本次改动写回磁盘。
	 *
	 * `store.get()` 是合并结果，直接存进某一层会把另一层的值固化成显式键——之后在另一层
	 * 改什么都不再生效（用户看不到任何报错，只会觉得「配置没起作用」）。
	 *
	 * 该层读不出时**拒绝写入**（fail-fast，不降级）：`pi-config` 的 `save` 是整文件替换，
	 * 按空层写会把 `tools` / `maxFileSizeBytes` / `enabled` 一并抹掉——那比「保存失败」严重得多。
	 */
	const saveLayer = (
		scope: ConfigLayer,
		patch: Partial<SubpathContextConfig>,
	): { saved: boolean; reason?: string } => {
		const current = readLayerFile(scope);
		if (current.error !== undefined) {
			log.error(`拒绝写入 ${scope} 层配置：该层不可读（${current.error}）`);
			return {
				saved: false,
				reason: `${scope} 层配置不可读（${current.error}），已拒绝写入以免覆盖其余键`,
			};
		}
		const saved = store.save({ ...current.raw, ...patch } as SubpathContextConfig, scope);
		layerCache.clear();
		return saved ? { saved } : { saved, reason: `${scope} 层可能不可写` };
	};

	/**
	 * 状态栏 `| subctx:P↑/D`（ADR-0152「修订」翻转了 D7 末句：状态栏**承载**瞬时变化）。
	 *
	 * - `P` = 当前 system prompt 里父级上下文的份数（pi 原生全局 `agentDir` + 各级祖先 + 本插件祖先段）。
	 *   取 `systemPromptOptions.contextFiles.length`，正是模型这一轮真正看到的父级份数——也是
	 *   「为什么父级 AGENTS.md 没进来」这类问题的直接答案。
	 * - `D` = 后代段注册表里**已加载**的份数（与面板「已加载」同口径，不是已注入数）。
	 * - `↑` / `↓` 各自跟随 `P` / `D`，只在读数真的变了时设上，**持续到下一轮请求开始**（`before_agent_start`
	 *   开头清空）才回落。不是「渲染即消费」——同一条 `tool_result` 里「加载完成」与「注入成功」是两次
	 *   `updateStatus`，渲染即清会让第一次的箭头被第二次吃掉。也不用定时器：`/reload` 会让所有闭包与
	 *   定时器失效（AGENTS.md 第 8 条），而 `before_agent_start` 每轮必触发，本身就是天然的「下一拍」。
	 *
	 * `parentCount` 缺省时沿用上一轮 `before_agent_start` 记下的值：`tool_result` 只改 `D`，
	 * 此刻 `P` 的真值仍是那一轮请求 system prompt 里的份数。
	 *
	 * `force` 用于命令面（`/subpath on|off`）：这两条命令要的是「屏幕现在就对」，所以绕过文本去重
	 * 与空态跳过，即使本次读数与上次一致也重设一遍。
	 */
	const updateStatus = (ctx: ExtensionContext, parentCount?: number, force = false): void => {
		if (!ctx.hasUI) return;
		// 关闭后不该留下任何读数（`/subpath off` 的语义），也别让下一次 on 带着旧箭头回来。
		if (!store.get().enabled) {
			const wasVisible = statusText !== undefined || statusChild !== undefined;
			statusParent = undefined;
			statusChild = undefined;
			statusText = undefined;
			arrowParent = undefined;
			arrowChild = undefined;
			if (wasVisible || force) ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		const parent = parentCount ?? statusParent ?? 0;
		const child = registry.counts().instructions;
		// 首次（`undefined`）是基线，不是变化——否则每次启动都会误报一次 `2↑`。
		if (statusParent !== undefined && parent !== statusParent)
			arrowParent = parent > statusParent ? '↑' : '↓';
		if (statusChild !== undefined && child !== statusChild)
			arrowChild = child > statusChild ? '↑' : '↓';
		statusParent = parent;
		statusChild = child;
		const text =
			parent === 0 && child === 0
				? undefined
				: `| subctx:${parent}${arrowParent ?? ''}/${child}${arrowChild ?? ''}`;

		if (text === statusText && !force) return;
		statusText = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	pi.on('session_start', (_event, ctx) => {
		store.reload();
		reset();
		// `reset()` 把 statusText 清成 undefined，若本轮读数也是 0/0，去重会让 `updateStatus` 直接返回，
		// 旧会话留在屏幕上的状态栏就摘不掉。会话替换时先无条件清一次，再交给读数重建。
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		updateStatus(ctx);
		// 这里 `P` 只能是占位的 0（pi 尚未组装 system prompt）：把它当基线会让启动后首条请求
		// 误报一次 `↑`。丢弃这个基线，让首条请求自己当基线（ADR-0152「修订」判据 ①）。
		statusParent = undefined;
	});

	// 压缩会把早先的 reminder 摘要掉；下一条工具结果重发全部在用指令。
	// 顺带清掉 pending：被 block 的工具不会有 tool_result，条目会永久滞留。
	pi.on('session_compact', (event) => {
		sent = new Set();
		pending.clear();
		lastCompactionId = event.compactionEntry?.id ?? lastCompactionId;
		lastScannedLeaf = undefined;
	});

	// 会话树导航（rewind / 分支切换）只发 session_tree，不发 session_start——历史被改写后
	// 「已发集合」同样失效：带着注入的那条工具结果可能已不在当前分支上。不清空的话，同一文件
	// 再被访问时键命中、不重发，模型在该分支里永久丢失这份目录规范（且无日志可查）。
	pi.on('session_tree', () => {
		sent = new Set();
		pending.clear();
		lastCompactionId = undefined;
		lastScannedLeaf = undefined;
	});

	pi.on('tool_call', async (event, ctx) => {
		// 无中断 turn_end 边界压缩不派发 session_compact，也不重发 before_agent_start；
		// 在每次工具调用前感知压缩条目变化，保证同 run 内后续工具结果能重发目录规范。
		syncBoundaryCompaction(ctx);
		const config = store.get();
		if (!config.enabled || !config.tools.includes(event.toolName)) return;

		const path = 'path' in event.input ? (event.input as { path?: unknown }).path : undefined;
		if (typeof path !== 'string' || !path) return;

		const current = registry;
		try {
			const discovery = await discover({
				cwd: ctx.cwd,
				input: path,
				allowMissing: event.toolName !== 'read',
				cached: current.instructions,
				trusted: ctx.isProjectTrusted(),
				maxFileSizeBytes: config.maxFileSizeBytes,
				rules: config.descendantFiles,
			});
			// 发现期间可能发生了会话替换（registry 已被 reset）。
			if (!discovery || current !== registry) return;
			pending.set(event.toolCallId, discovery);
		} catch {
			// 绝不把文件系统异常（可能含私有路径）交给 pi。
			log.warn('发现失败，工具调用不受影响（discovery-failed）');
		}
	});

	pi.on('tool_result', (event, ctx) => {
		// 先消费本次工具调用的 discovery，再同步压缩状态（且不误清并发在途的其它 pending）。
		const discovery = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		syncBoundaryCompaction(ctx, { clearPending: false });
		// 一律「成功才并入」（ADR-0115 D3）：失败的操作不该让模型以为规范已看过。
		if (discovery && !event.isError) {
			registry.apply(discovery);
			descendantMisses = discovery.misses ?? [];
			noteMisses();
			updateStatus(ctx);
		}

		const config = store.get();
		// 嵌套工具调用的结果只回到调用它的工具，注入到父结果里没有意义。
		if (!config.enabled || event.parentToolCallId) return;

		try {
			const verdict = evaluateSkillsPolicy(readSkillsApi());
			if (verdict === 'deny-not-ready' && !warnedNotReady) {
				warnedNotReady = true;
				log.warn('技能策略未就绪，本次跳过后代技能（skills-policy-not-ready）');
			}
			const rendered = reminder(registry, sent, { includeSkills: skillsAllowed(verdict) });
			if (!rendered) return;
			log.debug(`inject files=${rendered.instructions} skills=${rendered.skills}`);
			updateStatus(ctx);
			return {
				content: [...event.content, { type: 'text' as const, text: rendered.text }],
				structuredContent: event.structuredContent,
			};
		} catch {
			log.warn('注入失败，工具结果保持不变（inject-failed）');
		}
	});

	/** 面板与文本报告共用同一份聚合（ADR-0152 D6）。 */
	const buildSnapshot = (layer: ConfigLayer): PanelSnapshot => {
		const config = store.get();
		const view = buildViewModel({
			registry,
			sent,
			enabled: config.enabled,
			misses: { ancestor: ancestorMisses, descendant: descendantMisses },
		});
		// D6：三件事必须同时可见——本层声明了什么、另一层声明了什么、生效值来自哪一层。
		const own = readOwnLayer(layer);
		const other = readOwnLayer(oppositeLayer(layer));
		return {
			enabled: config.enabled,
			layer,
			tools: config.tools,
			rules: {
				ancestor: {
					own: own.ancestorFiles,
					effective: config.ancestorFiles,
					source: ruleSource('ancestor'),
				},
				descendant: {
					own: own.descendantFiles,
					effective: config.descendantFiles,
					source: ruleSource('descendant'),
				},
			},
			other: {
				layer: oppositeLayer(layer),
				ancestor: other.ancestorFiles,
				descendant: other.descendantFiles,
			},
			instructions: view.instructions,
			skills: view.skills,
			misses: view.misses,
		};
	};

	const reportText = (): string =>
		formatRegistryReport({
			registry,
			sent,
			enabled: store.get().enabled,
			misses: { ancestor: ancestorMisses, descendant: descendantMisses },
		});

	const openPanel = async (ctx: ExtensionContext): Promise<void> => {
		let layer: ConfigLayer = 'project';
		// dialog-source: human /subpath 面板：命令触发，仅人类
		await ctx.ui.custom((tui, theme, _keybindings, done) => {
			const panel = createSubpathPanel({
				theme,
				snapshot: () => buildSnapshot(layer),
				refresh: () => tui.requestRender(),
				close: () => done(undefined),
				switchLayer: () => {
					layer = layer === 'project' ? 'user' : 'project';
					log.info(`面板切层 → ${layer}`);
				},
				rescan: () => {
					ancestorListingCache = new Map();
					log.info('/subpath 面板重扫 → 缓存已清空');
					// 必须在界面上留痕：缓存清空本身不可见，下一次请求才真正重扫（与 `/subpath reload` 同文案）。
					ctx.ui.notify('已清空祖先段扫描缓存，下一次请求重扫', 'info');
				},
				saveRules: (segment, rules) => {
					// 本层写入**本层自己的**规则（不是合并值），再回读三件事：
					// 盘上留下了什么、生效值是什么、被哪一层压住——保存后必须有可见结果（D6）。
					// 写入前先走一次与读盘同一把尺子（`sanitizeConfig`）：非法 / 越界 / 重复条目
					// 不进文件，否则提示说「已丢弃」而磁盘上原样留着，用户按提示去改文件会看到条目其实还在。
					const normalized = sanitizeConfig({
						[segment === 'ancestor' ? 'ancestorFiles' : 'descendantFiles']: rules,
					});
					const key = segment === 'ancestor' ? 'ancestorFiles' : 'descendantFiles';
					const accepted = normalized?.[key];
					// 全部被拒 → 拒绝写入（不是写空数组）：写 `[]` 等于「本层声明该键为空」，
					// 会静默关掉这一段的匹配并把另一层压住，比「保存失败」严重得多。
					if (accepted === undefined || (rules.length > 0 && accepted.length === 0)) {
						ctx.ui.notify(
							`保存失败：${rules.length} 条规则全部未通过校验（! 排除、绝对路径、越界目录都不允许），本层未改动`,
							'warning',
						);
						return;
					}
					const patch: Partial<SubpathContextConfig> =
						segment === 'ancestor'
							? { ancestorFiles: accepted }
							: { descendantFiles: accepted };
					// 写入前本层是否声明过这个键（`a` 在未声明时只写这一次，用户需要知道这是一段新列表）。
					// 必须写入前读：`saveLayer` 一落盘就把本层变成「已声明」，之后问不出来了。
					const ownBefore = readOwnLayer(layer);
					const wasUndeclared =
						(segment === 'ancestor'
							? ownBefore.ancestorFiles
							: ownBefore.descendantFiles) === undefined;
					const result = saveLayer(layer, patch);
					if (!result.saved) {
						ctx.ui.notify(
							`保存失败：${result.reason ?? `${layer} 层可能不可写`}`,
							'warning',
						);
						return;
					}
					store.reload();
					const own = readOwnLayer(layer);
					const stored =
						(segment === 'ancestor' ? own.ancestorFiles : own.descendantFiles) ?? [];
					const effective = store.get();
					const applied =
						segment === 'ancestor'
							? effective.ancestorFiles
							: effective.descendantFiles;
					// 未写入的条目（非法 / 越界 / 与已有条重复）——`normalizeRules` 会去重，
					// 所以这里不能一律叫「非法」。
					const rejected = rules.filter((rule) => !stored.includes(rule));
					const shadowed = JSON.stringify(applied) !== JSON.stringify(stored);
					const notes: string[] = [];
					log.info(
						`面板保存 ${segment} rules=${rules.length}（layer=${layer} saved=${result.saved} stored=${stored.length} effective=${applied.length} rejected=${rejected.length} shadowed-by=${shadowed ? ruleSource(segment) : 'none'}）`,
					);
					if (rejected.length > 0) {
						notes.push(
							`${rejected.length} 条规则未写入（非法或重复）：${rejected.join(' ')}`,
						);
					}
					if (shadowed) {
						notes.push(
							`生效值来自 ${ruleSource(segment)} 层（同名键整段覆盖），改动当前不生效`,
						);
					} else if (wasUndeclared) {
						// 只有「真写成了本层声明」才说这句：被另一层压住时说「原有生效值不再适用」是错的。
						notes.push(
							'本层此前未声明该键：已在本层新建列表（原有生效值不再适用，数组是整段替换）',
						);
					}
					// 两条提示不能互斥（P3 回归）：既丢弃条目又被另一层压住时只报前者，
					// 用户会从「其余 N 条已写入」读成「改动已生效」。
					if (notes.length > 0) {
						ctx.ui.notify(
							`${notes.join('；')}；${layer} 层现有 ${stored.length} 条规则`,
							'warning',
						);
						return;
					}
					ctx.ui.notify(
						`${layer} 层 ${segment} 规则已保存（${stored.length} 条）`,
						'info',
					);
				},
				readPreview: (displayPath) => {
					for (const instruction of registry.instructions.values()) {
						if (projectPath(registry.root, instruction.path) === displayPath) {
							return instruction.content;
						}
					}
					return undefined;
				},
				input: async (title) => {
					// dialog-source: human /subpath 输入框：面板内交互，仅人类
					const value = await ctx.ui.input(title, '');
					return value === undefined || value === '' ? undefined : value;
				},
				notify: (message, level) => ctx.ui.notify(message, level),
			});
			return withPluginHelp(panel, {
				commands: subpathCommands,
				title: 'subpath',
				canOpenWhen: () => panel.canOpenHelp(),
				rows: () => tui.terminal.rows,
				refresh: () => tui.requestRender(),
				accent: (text) => theme.fg('accent', text),
				hintStyle: (text) => theme.fg('dim', text),
				ui: ctx.ui,
				close: () => done(undefined),
			});
		});
	};

	pi.registerCommand('subpath', {
		description: '查看/切换项目子路径上下文（后代段与祖先段规则、后代技能）',
		handler: async (args, ctx) => {
			const action = parseAction(args);
			if (action === 'reload') {
				// 清掉通配符列举缓存，下一次 `before_agent_start` 立即按磁盘现状重扫（ADR-0152 D7）。
				ancestorListingCache = new Map();
				log.info(
					`/subpath reload → 缓存已清空，祖先段将在下一次请求重扫（misses=${ancestorMisses.length}）`,
				);
				if (ctx.hasUI) ctx.ui.notify('已清空祖先段扫描缓存，下一次请求重扫', 'info');
				return;
			}
			if (action === 'on' || action === 'off') {
				// on|off 是**命令面**（设计稿：脚本化与 e2e 断言用），恒写用户层，不开面板。
				const result = saveLayer('user', { enabled: action === 'on' });
				log.info(`enabled=${action === 'on'}（saved=${result.saved}）`);
				if (!result.saved) {
					if (ctx.hasUI)
						ctx.ui.notify(
							`写入失败：${result.reason ?? '用户层可能不可写'}`,
							'warning',
						);
					else log.error(`写入失败：${result.reason ?? '用户层可能不可写'}`);
					return;
				}
				store.reload();
				// 关闭后状态栏不该继续显示已加载数量；重新打开时按注册表重建（否则要等下一条
				// 新发现才会回来，中间状态栏与 `/subpath` 输出不一致）。两条路径都走 `updateStatus`：
				// 它内部判 `enabled` 并维护 `statusText`，直接 `setStatus` 会让去重状态与屏幕不一致。
				updateStatus(ctx, undefined, true);
				log.info(`/subpath ${action} → files=${registry.counts().instructions}`);
				if (ctx.hasUI) ctx.ui.notify(reportText(), 'info');
				else log.info(reportText());
				return;
			}
			log.info(`/subpath ${action} → files=${registry.counts().instructions}`);
			if (ctx.mode === 'tui' && ctx.hasUI) {
				await openPanel(ctx);
				return;
			}
			if (ctx.hasUI) ctx.ui.notify(reportText(), 'info');
			else log.info(reportText());
		},
	});
}
