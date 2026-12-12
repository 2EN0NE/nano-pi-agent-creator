/**
 * 启动头（ADR-0124 修订记录：Context 语义统一）
 *
 * 两组分区：
 * - `[Context Files]`：AGENTS 链（交给 pi 的 `loadProjectContextFiles` 决定），带字符估算；
 * - `[System Prompt]`：`SYSTEM.md` / `APPEND_SYSTEM.md`。项目 `.pi/` 那份需项目 trusted 才生效，
 *   否则退回全局那份（互斥）；未生效的一方就地标 `(未生效：…)`，不靠用户自己推断。
 *
 * header 是**启动发现**（一次性）：它回答"磁盘上哪些 context 文件会生效"，
 * 与面板的"这次请求付了多少"（运行期组成）是两件事，故不在这里算 prompt 结构。
 */
import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { estimateTokens, formatTokens } from './composition.js';
import {
	discoverContextInventory,
	effectivePromptScope,
	type ContextInventory,
} from './context-inventory.js';
import { scanAllResources, type ScannedResources } from './scanner.js';
import { shortenHomePath, srcOrderIndex, wrapLines } from './utils.js';
import { state } from './state.js';

const log = createLogger('resources-tree');

/** `[Context Files]` 与 `[System Prompt]` 两组（纯渲染，便于 headless 断言）。 */
export function renderContextGroups(
	inventory: ContextInventory,
	theme: Theme,
	trusted: boolean,
): string[] {
	const lines: string[] = [];

	if (inventory.files.length > 0) {
		lines.push('');
		lines.push(`  ${theme.fg('accent', theme.bold('[Context Files]'))}`);
		for (const file of inventory.files) {
			lines.push(
				`    ${theme.fg('dim', shortenHomePath(file.path))}  ${formatTokens(estimateTokens(file.chars))}`,
			);
		}
		if (inventory.shadowed.length > 0) {
			lines.push(`    ${theme.fg('warning', `(被遮蔽 ${inventory.shadowed.length})`)}`);
		}
	}

	const promptRows: string[] = [];
	const row = (name: string, scope: string, path: string, note?: string): void => {
		const suffix = note ? `  ${theme.fg('warning', note)}` : '';
		promptRows.push(
			`    ${theme.fg('dim', name)}  ${theme.fg('muted', scope)} ${shortenHomePath(path)}${suffix}`,
		);
	};
	for (const [name, entry] of [
		['SYSTEM.md', inventory.systemPrompt],
		['APPEND_SYSTEM.md', inventory.appendSystemPrompt],
	] as const) {
		// 两份互斥：只有 effectivePromptScope 指到的那份真正生效，另一份就地标注原因
		const effective = effectivePromptScope(entry, trusted);
		if (entry.project) {
			row(
				name,
				'项目',
				entry.project,
				effective === 'project' ? undefined : '(未生效：项目未 trusted)',
			);
		}
		if (entry.global) {
			row(
				name,
				'全局',
				entry.global,
				effective === 'global' ? undefined : '(未生效：项目文件优先)',
			);
		}
	}
	if (promptRows.length > 0) {
		lines.push('');
		lines.push(`  ${theme.fg('accent', theme.bold('[System Prompt]'))}`);
		lines.push(...promptRows);
	}

	return lines;
}

/**
 * 资源清单的渲染（Skills / Extensions / Themes 三段）。
 *
 * 抽成纯函数是为了让「平铺布局」与「包布局」两种发现结果能在同一层比对渲染输出——
 * 迁移后清单来源从目录变成 `settings.packages[]`，用户可见的必须是同一份清单。
 */
export function renderResourceGroups(resources: ScannedResources, t: Theme): string[] {
	const lines: string[] = [];
	const add = (title: string, items: { name: string; sourceLabel: string }[]) => {
		if (!items.length) return;
		lines.push('');
		lines.push(`  ${t.fg('accent', t.bold(`[${title}]`))}`);
		const g = new Map<string, string[]>();
		for (const i of items) {
			if (!g.has(i.sourceLabel)) g.set(i.sourceLabel, []);
			g.get(i.sourceLabel)!.push(i.name);
		}
		const sorted = [...g.entries()].sort(
			([a], [b]) => srcOrderIndex(a) - srcOrderIndex(b) || a.localeCompare(b),
		);
		for (const [src, names] of sorted) {
			names.sort();
			lines.push(
				`    ${t.fg('dim', src + '/')} ${t.fg('muted', '\u2192')} ${names.join(t.fg('muted', ', '))}`,
			);
		}
	};

	add('Skills', resources.skills);
	add('Extensions', resources.extensions);
	add('Themes', resources.themes);
	return lines;
}

/** Build the startup header lines showing all discovered resources. */
function buildHeaderLines(ctx: ExtensionContext): string[] {
	const resources = scanAllResources(ctx);
	const t = ctx.ui.theme;
	const lines: string[] = [];
	lines.push(t.fg('accent', t.bold('Resources Tree')));

	// 用 pi 自己的配置根解析（尊重 PI_CODING_AGENT_DIR），不要写死 ~/.pi/agent——
	// 否则「哪些文件会生效」会报出 pi 并不加载的那一份
	const inventory = discoverContextInventory(ctx.cwd, getAgentDir());
	if (inventory.shadowed.length > 0) {
		log.info('context files shadowed count=%d', inventory.shadowed.length);
		log.debug('context files shadowed paths=%s', inventory.shadowed.join(' '));
	}
	lines.push(...renderContextGroups(inventory, t, ctx.isProjectTrusted()));

	lines.push(...renderResourceGroups(resources, t));
	lines.push('');
	lines.push(t.fg('dim', '  esc interrupt \u00B7 ctrl+c/ctrl+d clear/exit \u00B7 / commands'));
	return lines;
}

/** Set the startup header component. */
export function setHeader(ctx: ExtensionContext): void {
	try {
		state.cachedHeader = buildHeaderLines(ctx);
	} catch (error) {
		state.cachedHeader = [
			ctx.ui.theme.fg('error', `[resources-tree] ${(error as Error).message}`),
		];
	}
	ctx.ui.setHeader((_tui, _theme) => ({
		render(w: number) {
			return wrapLines(state.cachedHeader, w);
		},
		invalidate() {},
		dispose() {},
	}));
}
