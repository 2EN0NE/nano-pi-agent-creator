import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { analyzePromptComposition, type AttributionSource } from './composition.js';
import { state } from './state.js';
import { loadAllSkillsFromFs, scanAllResources } from './scanner.js';
import { setHeader } from './header.js';
import {
	updateWidget,
	scheduleUpdate,
	cancelScheduledUpdate,
	showWidget,
	toggleCollapsed,
} from './widget/core.js';
import { openSettings } from './widget/settings.js';
import { createLogger } from '@zenone/pi-logger';
import { renderResourceTreeHelpText } from './commands.js';

const log = createLogger('resources-tree');

// ── Helpers ───────────────────────────────────────────────────────

/**
 * Extract raw system prompt text from a provider payload.
 * Returns the first found system prompt text, or null if none exists.
 * Handles both simple string and array-of-content-blocks formats.
 */
function extractSystemText(payload: unknown): string | null {
	if (typeof payload !== 'object' || payload === null) return null;
	const p = payload as Record<string, unknown>;

	// Anthropic-style: messages[].role === "system"
	if (Array.isArray(p.messages)) {
		for (const msg of p.messages) {
			if (
				msg &&
				typeof msg === 'object' &&
				(msg as Record<string, unknown>).role === 'system'
			) {
				const content = (msg as Record<string, unknown>).content;
				if (typeof content === 'string') return content;
				if (Array.isArray(content)) {
					for (const block of content) {
						if (
							block &&
							typeof block === 'object' &&
							typeof (block as Record<string, unknown>).text === 'string'
						) {
							return (block as Record<string, unknown>).text as string;
						}
					}
				}
			}
		}
	}

	// Anthropic-style: top-level system field
	if (p.system !== undefined && p.system !== null) {
		if (typeof p.system === 'string') return p.system;
		if (Array.isArray(p.system)) {
			for (const block of p.system) {
				if (
					block &&
					typeof block === 'object' &&
					typeof (block as Record<string, unknown>).text === 'string'
				) {
					return (block as Record<string, unknown>).text as string;
				}
			}
		}
	}

	return null;
}

/**
 * Count <name> tags inside <available_skills> in a system prompt text.
 * If the text has <available_skills> but it's empty or absent, returns 0.
 * Returns null only when no system prompt text is found at all.
 */
function countSkillsInPayload(payload: unknown): number | null {
	const systemText = extractSystemText(payload);
	if (systemText === null) return null;

	const m = systemText.match(/<available_skills>([\s\S]*?)<\/available_skills>/);
	if (!m) return 0; // System text exists but no XML block → 0 skills

	return (m[1].match(/<name>/g) || []).length;
}

/**
 * 归因候选名册：只收「装了工具或命令」的来源，按来源合并名字（ADR-0124 D6）。
 * pi 自带的 builtin/sdk 不算候选——否则任何提到 read/bash 的段落都会被归到 pi 自己。
 */
function collectAttributionSources(pi: ExtensionAPI): AttributionSource[] {
	const byId = new Map<string, { id: string; label: string; names: string[]; path?: string }>();
	const add = (name: string, info: { source: string; path: string } | undefined): void => {
		if (!info || info.source === 'builtin' || info.source === 'sdk') return;
		const id = `${info.source}\n${info.path}`;
		const existing = byId.get(id);
		if (existing) {
			existing.names.push(name);
			return;
		}
		byId.set(id, {
			id,
			label: provenanceLabel(info.path, info.source),
			names: [name],
			path: info.path,
		});
	};
	for (const tool of pi.getAllTools()) add(tool.name, tool.sourceInfo);
	for (const command of pi.getCommands()) {
		add(command.name.startsWith('/') ? command.name : `/${command.name}`, command.sourceInfo);
	}
	return [...byId.values()];
}

/** `/repo/extensions/context/claude-rules/index.ts` → `claude-rules`；`…/foo/index.ts` → `foo`。 */
function provenanceLabel(path: string, fallback: string): string {
	const parts = path.split(/[/\\]/).filter((p) => p.length > 0);
	const file = parts.pop();
	const base = file?.replace(/\.[cm]?[jt]sx?$/, '');
	if (!base || base === 'index') return parts.pop() ?? base ?? fallback;
	return base;
}

export default function (pi: ExtensionAPI): void {
	// Store pi for modules that need it (tools column).
	state.pi = pi;

	// ── Events ────────────────────────────────────────────────

	pi.on('session_start', async (_event, ctx) => {
		if (!ctx.hasUI) return;

		// Load skills from FS immediately (correct grouping from the start).
		state.loadedSkills = loadAllSkillsFromFs();

		// Restore cache from prior session if richer.
		try {
			const branches = ctx.sessionManager.getBranch();
			for (const entry of branches) {
				if (entry.type === 'custom' && entry.customType === 'skills-cache') {
					const data = entry.data as { skills: typeof state.loadedSkills } | undefined;
					if (data?.skills && data.skills.length > (state.loadedSkills?.length ?? 0)) {
						state.loadedSkills = data.skills;
					}
					break;
				}
			}
		} catch {
			/* first run */
		}

		// FS skill count = same logic as startup header (scanAllResources).
		state.fsSkillCount = new Set(scanAllResources(ctx).skills.map((s) => s.name)).size;

		setHeader(ctx);
		state.widgetVisible = true;
		showWidget(ctx);
	});

	pi.on('before_agent_start', async (event, ctx) => {
		// ── System prompt deduplication ─────────────────────────────
		// Strip duplicate "Available skills:" line injected by prompt-customizer.
		// The native <available_skills> XML is the canonical source.
		let promptResult: { systemPrompt: string } | undefined;
		const cleanedPrompt = event.systemPrompt.replace(/^Available skills: .+$/m, '');
		if (cleanedPrompt !== event.systemPrompt) {
			promptResult = { systemPrompt: cleanedPrompt };
		}

		// ── Skill count computation (best-effort estimate) ───────────
		// Count skills from <available_skills> XML in the system prompt at this
		// point. This may be updated later by before_provider_request with the
		// final payload (after all extensions have modified the prompt).
		if (event.systemPromptOptions.skills) {
			const xmlBlock = event.systemPrompt.match(
				/<available_skills>([\s\S]*?)<\/available_skills>/,
			);
			state.xmlSkillCount = 0;
			if (xmlBlock) {
				const nameMatches = xmlBlock[1].match(/<name>([^<]+)<\/name>/g);
				if (nameMatches) state.xmlSkillCount = nameMatches.length;
			}

			// Filter loadedSkills based on XML tags in system prompt.
			const enabledNames = new Set<string>();
			const re = /<skill name="([^"]+)"/g;
			let m: RegExpExecArray | null;
			while ((m = re.exec(event.systemPrompt)) !== null) {
				enabledNames.add(m[1]);
			}

			// 注意：`all` 可能已被 preset 的 skills 白名单就地裁剪（ADR-0066），因此这份
			// 列表是「当前可见集」还是「全量」取决于 handler 注册顺序；分母另有权威来源（见下）。
			const all = event.systemPromptOptions.skills;
			const use = enabledNames.size > 0 ? all.filter((s) => enabledNames.has(s.name)) : all;
			state.loadedSkills = use.map((s) => ({
				name: s.name,
				filePath: s.filePath,
				sourceInfo: s.sourceInfo
					? { source: s.sourceInfo.source, scope: s.sourceInfo.scope }
					: undefined,
			}));

			pi.appendEntry('skills-cache', { skills: state.loadedSkills });
		}

		// ── Denominator from Pi's authoritative total ──────────────
		// 分母要的是「Pi 已加载的全量技能」，不能用 event.systemPromptOptions.skills：
		// 那是事件链上共享的可变对象，preset 的 skills 白名单会就地裁剪它（ADR-0066），
		// handler 注册顺序不同就会让分母变成可见集（如 "0/0"）。
		// 也不能用 ctx.getSystemPromptOptions()——它只挂在**命令** ctx 上，事件 ctx 没有
		// （实测 before_agent_start 的 ctx 上为 undefined）。改用 pi.getCommands()：它直读
		// resourceLoader 的完整技能清单（agent-session.js: getCommands → getSkills().skills），
		// 不受 options 裁剪影响，且与 handler 顺序无关。
		const loadedSkillCount = new Set(
			pi
				.getCommands()
				.filter((c) => c.source === 'skill')
				.map((c) => c.name),
		).size;
		if (loadedSkillCount > 0) state.fsSkillCount = loadedSkillCount;

		// ── Debug logging (emitted to pi-logger EventBus if available) ──
		// 数字写进 message：pi-logger 的文件 appender 只落 message、不落 details 字段。
		log.info('before_agent_start skill_counts=%s/%s', state.xmlSkillCount, state.fsSkillCount);

		if (!ctx.hasUI) return promptResult;

		if (event.systemPromptOptions.contextFiles) {
			state.loadedContextFiles = event.systemPromptOptions.contextFiles;
		}

		updateWidget(ctx);
		return promptResult;
	});

	// ── Skill usage tracking ──────────────────────────────────

	pi.on('input', (event, ctx) => {
		if (!ctx.hasUI) return;

		if (event.text.startsWith('/skill:')) {
			const rest = event.text.slice(7).trim();
			const spaceIdx = rest.indexOf(' ');
			const skillName = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
			if (skillName) {
				state.skillUsageCounts.set(
					skillName,
					(state.skillUsageCounts.get(skillName) ?? 0) + 1,
				);
				state.totalSkillLoads++;
				state.recentSkillNames = [
					skillName,
					...state.recentSkillNames.filter((n) => n !== skillName),
				].slice(0, 3);
			}
		}
	});

	pi.on('message_start', (event, ctx) => {
		if (!ctx.hasUI) return;
		const msg = event.message;
		if (msg.role === 'user' && msg.content && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					block.type === 'text' &&
					typeof block.text === 'string' &&
					block.text.startsWith('<skill name="')
				) {
					const match = block.text.match(/^<skill name="([^"]+)"/);
					if (match) {
						const skillName = match[1];
						state.skillUsageCounts.set(
							skillName,
							(state.skillUsageCounts.get(skillName) ?? 0) + 1,
						);
						state.totalSkillLoads++;
						state.recentSkillNames = [
							skillName,
							...state.recentSkillNames.filter((n) => n !== skillName),
						].slice(0, 3);
					}
				}
			}
		}
	});

	pi.on('tool_call', async (event, ctx) => {
		if ('toolName' in event) {
			const name = (event as any).toolName as string;
			state.toolUsageCounts.set(name, (state.toolUsageCounts.get(name) ?? 0) + 1);
			state.totalToolCalls++;
			state.recentToolNames = [
				name,
				...state.recentToolNames.filter((n) => n !== name),
			].slice(0, 3);
		}
		if (ctx.hasUI) scheduleUpdate(ctx);
	});

	pi.on('tool_execution_start', async (_event, ctx) => {
		if (ctx.hasUI) scheduleUpdate(ctx);
	});

	// ── Provider payload verification (ground truth) ────────────────
	// Inspect the actual payload before it's sent to the provider. This is the
	// authoritative count — it reflects what the LLM actually receives after all
	// extensions (including skills.ts) have modified the system prompt.
	// If the payload has system prompt text but no <available_skills> XML,
	// assume 0 skills (the XML was removed entirely by some extension).
	// If no system text is found at all, keep the previous estimate.
	pi.on('before_provider_request', (event, ctx) => {
		const actualCount = countSkillsInPayload(event.payload);
		if (actualCount === null) return; // No system text in payload yet

		const oldCount = state.xmlSkillCount;
		if (oldCount !== actualCount) {
			log.info('xmlSkillCount set from provider payload', {
				old: oldCount,
				new: actualCount,
			});
		}
		state.xmlSkillCount = actualCount;
		if (ctx.hasUI) scheduleUpdate(ctx);
	});

	// 静态区剖面：结构取自请求侧 transcript（ADR-0124 D2），每请求算一次并缓存（D9）。
	// 只观察，不改写 transcript —— 必须返回 undefined。
	let warnedMissingTools = false;
	let attributionSources: AttributionSource[] | null = null;
	pi.on('context_with_system', (event, ctx) => {
		const startedAt = Date.now();
		attributionSources ??= collectAttributionSources(pi);
		const snapshot = analyzePromptComposition(event.messages, state.loadedContextFiles, {
			requestPrompt: ctx.getSystemPrompt(),
			sources: attributionSources,
		});
		state.compositionPrev = state.composition;
		state.composition = snapshot;
		// 只探测一次：render 每帧读缓存，不调 pi.getCommands()（D8）
		state.hasContextCommand ??= pi.getCommands().some((c) => c.name === 'context');
		// 降级要留痕：结构在、但拿不到工具声明（字段改名/缺失时只说个数，不猜成本）
		if (snapshot.available && snapshot.toolCount === null && !warnedMissingTools) {
			warnedMissingTools = true;
			log.warn('toolsAdded unavailable: 工具声明成本降级为只报个数');
		}
		// 每请求一条摘要：面板数字都能在这里复核（ADR-0124 D9 / 观测落点）。
		// 用 %d/%s 而不是 details 对象 —— 文件 appender 的 pattern 只渲染 message 字段。
		log.info(
			'prompt composition sections=%d sectionTokens=%d additions=%d forced=%s toolTokens=%s history=%d analyzeMs=%d',
			snapshot.sections.length,
			snapshot.tokens,
			snapshot.additionSources,
			snapshot.forced,
			snapshot.toolTokens === null ? 'n/a' : snapshot.toolTokens,
			snapshot.historyCount,
			Date.now() - startedAt,
		);
		if (ctx.hasUI) scheduleUpdate(ctx);
		return undefined;
	});

	pi.on('session_shutdown', async () => {
		cancelScheduledUpdate();
	});

	// ── Command & Shortcut ──────────────────────────────────────

	pi.registerCommand('resource-tree', {
		description: '打开资源树设置面板',
		handler: async (_args, ctx) => {
			// 非交互终端没有面板：把与面板 `?` 同源的文本帮助落日志（ADR-0139 D6）
			if (!ctx.hasUI) {
				log.info('/resource-tree help (no TUI):\n%s', renderResourceTreeHelpText());
				return;
			}
			openSettings(ctx);
		},
	});

	function handleToggleResourceTree(ctx: any): void {
		log.debug('toggleCollapsed fired', {
			collapsed: state.widgetCollapsed,
		});
		toggleCollapsed(ctx);
	}
	// session_start 时注册（消除加载顺序竞险：hub 在所有扩展工厂函数执行后才挂载）
	pi.on('session_start', () => {
		const shortcutHub = (globalThis as any).__shortcutsApi;
		if (shortcutHub?.register) {
			shortcutHub.register({
				name: 'resources-tree',
				keys: ['r'],
				description: '展开/收起资源树面板',
				handler: handleToggleResourceTree,
			});
		} else {
			pi.registerShortcut('ctrl+shift+z', {
				description: '展开/收起资源树面板',
				handler: handleToggleResourceTree,
			});
		}
	});
}
