/**
 * plannotator-tui / herdr — 与 Herdr 的边界：会话判定、二进制定位、参数拼装、进程调用。
 *
 * 面板由 herdr 侧打开，这里只发起：
 * - `plannotator-tui herdr open|last|terminal --deliver-to <pane>`（文档/回复/终端输出）
 * - `plannotator-tui herdr review [scope] [--gate] --deliver-to <pane>`（差异评审）
 *
 * 二进制路径从 herdr 的 plugins.json 读，插件重装换目录也能跟上，也不要求它在 PATH 上。
 *
 * 差异评审是 **0.11 才有**的能力（`herdr review`，0.11.7 才有 `--pick`），而 Herdr 的
 * annotate 插件自带的二进制可能更旧——所以差异评审走**候选链 + 能力探测**（见
 * `resolveDiffBinary`），按「支持所需子命令」选，不按版本号猜。文档/回复/终端输出三条
 * 老路保持原有解析顺序，不因升级而改变行为。
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const run = promisify(execFile);

/** herdr / plannotator-tui 都是短 RPC（面板由 herdr 侧打开），超时即当失败，避免命令永久挂住。 */
const EXEC_TIMEOUT_MS = 15_000;

/** `--help` 只用来读能力，超时更短：探测不该拖慢一次按键。 */
const PROBE_TIMEOUT_MS = 5_000;

const log = createLogger('plannotator-tui');

export type ReviewKind = 'file' | 'last' | 'newest' | 'terminal';

/** 差异评审的范围，与 `plannotator-tui herdr review` 的 scope flags 一一对应。 */
export type DiffScope =
	| { kind: 'worktree' }
	| { kind: 'staged' }
	| { kind: 'unstaged' }
	| { kind: 'pick' }
	| { kind: 'base'; ref: string }
	| { kind: 'commit'; sha: string };

export interface HerdrSession {
	paneId: string;
	cwd: string;
}

/** 只有在 herdr 的 pane 里才能打开面板；否则提前给出可读提示。 */
export function herdrSession(cwd: string): HerdrSession | null {
	const paneId = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== '1' || !paneId) return null;
	return { paneId, cwd };
}

/** herdr annotate 插件自带的那份二进制（`PLANNOTATOR_TUI_BIN` 之外的最后回落）。 */
function herdrPluginBinary(): { binary: string } | { problem: string } {
	const registry = join(homedir(), '.config', 'herdr', 'plugins.json');
	if (!existsSync(registry)) {
		return { problem: `找不到 plannotator-tui：Herdr 的 annotate 插件未安装（${registry}）` };
	}
	let plugins: unknown;
	try {
		plugins = JSON.parse(readFileSync(registry, 'utf8'));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { problem: `读取 Herdr 插件清单失败：${registry}（${message}）` };
	}
	const entries = Array.isArray(plugins)
		? (plugins as { plugin_id?: string; plugin_root?: string }[])
		: [];
	const root = entries.find((plugin) => plugin.plugin_id === 'annotate')?.plugin_root;
	if (!root) {
		return { problem: `Herdr 插件清单里没有 annotate 的安装目录：${registry}` };
	}
	const binary = join(root, 'bin', 'plannotator-tui.exe');
	return existsSync(binary)
		? { binary }
		: { problem: `找不到 plannotator-tui：annotate 插件未提供该二进制（${binary}）` };
}

/** 老三条路（文档/回复/终端输出）用的二进制：覆盖变量 → herdr 插件目录。 */
export function tuiBinary(): { binary: string } | { problem: string } {
	const override = process.env.PLANNOTATOR_TUI_BIN;
	if (override) {
		return existsSync(override)
			? { binary: override }
			: { problem: `PLANNOTATOR_TUI_BIN 指向的文件不存在：${override}` };
	}
	return herdrPluginBinary();
}

/** 四种评审目标对应的 argv（不含可执行文件本身）。 */
export function tuiArgs(kind: ReviewKind, paneId: string, target: string): string[] {
	switch (kind) {
		case 'file':
			return ['herdr', 'open', target, '--deliver-to', paneId];
		case 'last':
			return ['herdr', 'last', '--deliver-to', paneId];
		case 'newest':
			return ['herdr', 'last', '--newest', '--deliver-to', paneId];
		case 'terminal':
			return ['herdr', 'terminal', '--deliver-to', paneId];
	}
}

/** 差异评审的 argv：`herdr review [scope] [--gate] --deliver-to <pane>`。 */
export function diffArgs(paneId: string, scope: DiffScope, gate = false): string[] {
	const args = ['herdr', 'review'];
	switch (scope.kind) {
		case 'worktree':
			break;
		case 'staged':
			args.push('--staged');
			break;
		case 'unstaged':
			args.push('--unstaged');
			break;
		case 'pick':
			args.push('--pick');
			break;
		case 'base':
			args.push('--base', scope.ref);
			break;
		case 'commit':
			args.push('--commit', scope.sha);
			break;
	}
	if (gate) args.push('--gate');
	args.push('--deliver-to', paneId);
	return args;
}

/**
 * 差异评审所需的能力：`diff` = 有 `herdr review`（≥0.11）；`pick` = 该命令带 `--pick`（≥0.11.7）。
 *
 * 判据是二进制的 usage 文本，不是版本号——版本号语义会变（`review` 与 `--pick` 就不是同一版
 * 引入的），而 usage 是 CLI 自己声明的能力。
 */
export type DiffCapability = 'diff' | 'pick';

const HERDR_REVIEW_LINE = /^\s*plannotator-tui\s+herdr\s+review\b/m;

export function usageSupports(usage: string, capability: DiffCapability): boolean {
	if (!HERDR_REVIEW_LINE.test(usage)) return false;
	return capability === 'diff' ? true : usage.includes('--pick');
}

const PROBE_UPGRADE_HINT =
	'升级二选一：herdr plugin update annotate --yes（插件自带那份）或 cargo install plannotator-tui --force（PATH 那份）';

async function defaultUsage(binary: string): Promise<string> {
	try {
		const { stdout, stderr } = await run(binary, ['--help'], { timeout: PROBE_TIMEOUT_MS });
		return `${stdout}\n${stderr}`;
	} catch (error) {
		// 老版本对 `--help` 是「unknown flag + usage」，退出码非 0；usage 在 stdout/stderr 里。
		const detail = error as { stdout?: string; stderr?: string };
		return `${detail.stdout ?? ''}\n${detail.stderr ?? ''}`;
	}
}

/** 探测结果按二进制路径缓存：同一次会话里反复点菜单不该反复 spawn。 */
const usageCache = new Map<string, Promise<string>>();

export interface DiffBinaryDeps {
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
	/** PATH 上的同名二进制；返回 null 表示没找到 */
	pathLookup?: (name: string) => string | null;
	/** 读 usage 文本（注入以便单测，不真的 spawn） */
	usage?: (binary: string) => Promise<string>;
	/** herdr 插件目录那份（注入以便单测） */
	pluginBinary?: () => { binary: string } | { problem: string };
}

export type DiffBinary =
	{ binary: string; source: 'env' | 'path' | 'herdr-plugin' } | { problem: string };

/** PATH 查找：只认可执行文件存在（不解析 shebang），够本插件用。 */
function lookupPath(name: string, exists: (path: string) => boolean): string | null {
	const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
	for (const dir of dirs) {
		const candidate = join(dir, name);
		if (exists(candidate)) return candidate;
	}
	return null;
}

/**
 * 差异评审用哪份二进制。
 *
 * 顺序：`PLANNOTATOR_TUI_BIN` → PATH → herdr 插件目录，取**第一个支持所需能力**的。
 * 全部不支持时返回可执行的提示（含两条升级命令），而不是让用户看到一句
 * `unexpected argument`。
 */
export async function resolveDiffBinary(
	capability: DiffCapability = 'diff',
	deps: DiffBinaryDeps = {},
): Promise<DiffBinary> {
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const usage =
		deps.usage ??
		((binary: string) => {
			let cached = usageCache.get(binary);
			if (!cached) {
				cached = defaultUsage(binary);
				usageCache.set(binary, cached);
			}
			return cached;
		});

	const override = env.PLANNOTATOR_TUI_BIN;
	if (override) {
		if (!exists(override)) {
			return { problem: `PLANNOTATOR_TUI_BIN 指向的文件不存在：${override}` };
		}
		const text = await usage(override);
		return usageSupports(text, capability)
			? { binary: override, source: 'env' }
			: {
					problem: `PLANNOTATOR_TUI_BIN 指向的二进制不支持差异评审（需要 ${
						capability === 'pick' ? '--pick，≥0.11.7' : 'herdr review，≥0.11'
					}）：${override}\n${PROBE_UPGRADE_HINT}`,
				};
	}

	const plugin = (deps.pluginBinary ?? herdrPluginBinary)();
	const candidates: { binary: string; source: 'path' | 'herdr-plugin' }[] = [];
	const onPath = (deps.pathLookup ?? ((name: string) => lookupPath(name, exists)))(
		'plannotator-tui',
	);
	if (onPath) candidates.push({ binary: onPath, source: 'path' });
	if ('binary' in plugin) candidates.push({ binary: plugin.binary, source: 'herdr-plugin' });

	if (candidates.length === 0) {
		return {
			problem: `找不到 plannotator-tui：${'problem' in plugin ? plugin.problem : 'PATH 与 Herdr 插件目录都没有'}`,
		};
	}

	const tried: string[] = [];
	for (const candidate of candidates) {
		const text = await usage(candidate.binary);
		if (usageSupports(text, capability)) return candidate;
		tried.push(candidate.binary);
	}

	const need = capability === 'pick' ? '--pick（≥0.11.7）' : 'herdr review（≥0.11）';
	log.warn(`没有支持差异评审的二进制：${tried.join(', ')}`);
	return {
		problem: `差异评审需要 plannotator-tui 提供 ${need}，现有二进制都不支持：\n${tried
			.map((item) => `- ${item}`)
			.join('\n')}\n${PROBE_UPGRADE_HINT}`,
	};
}

/** execFile 的失败优先取 stderr 的最后一行（CLI 的业务原因都在那里，例如「没有暂存的变更」）。 */
function failureDetail(error: unknown): string {
	const detail = error as { stderr?: string; message?: string };
	const stderr = (detail.stderr ?? '').trim();
	if (stderr) {
		const lines = stderr.split('\n').filter((line) => line.trim());
		return lines[lines.length - 1] ?? stderr;
	}
	return detail.message ?? String(error);
}

function failure(ctx: ExtensionCommandContext, error: unknown): void {
	const message = failureDetail(error);
	log.error(`执行失败：${message}`);
	ctx.ui.notify(`执行失败：${message}`, 'error');
}

/** 打开评审面板。`file` 目标既可以是文件也可以是文件夹（plannotator-tui 原生两档模式）。 */
export async function openReview(
	ctx: ExtensionCommandContext,
	session: HerdrSession,
	kind: ReviewKind,
	target: string,
): Promise<void> {
	if (kind === 'file' && !existsSync(target)) {
		log.warn(`评审目标不存在：${target}`);
		ctx.ui.notify(`找不到路径：${target}`, 'warning');
		return;
	}
	const lookup = tuiBinary();
	if ('problem' in lookup) {
		log.warn(lookup.problem);
		ctx.ui.notify(lookup.problem, 'error');
		return;
	}
	try {
		await run(lookup.binary, tuiArgs(kind, session.paneId, target), {
			cwd: session.cwd,
			timeout: EXEC_TIMEOUT_MS,
		});
		log.info(`已打开评审面板：${kind}${target ? ` ${target}` : ''}`);
		ctx.ui.notify(`已在 Herdr 面板打开：${kind === 'file' ? target : kind}`, 'info');
	} catch (error) {
		failure(ctx, error);
	}
}

/** 打开差异评审面板；`cwd` 用仓库根，避免在子目录里评到半个仓库。 */
export async function openDiffReview(
	ctx: ExtensionCommandContext,
	session: HerdrSession,
	repoRoot: string,
	scope: DiffScope,
	gate: boolean,
): Promise<void> {
	const capability: DiffCapability = scope.kind === 'pick' ? 'pick' : 'diff';
	const lookup = await resolveDiffBinary(capability);
	if ('problem' in lookup) {
		log.warn(lookup.problem);
		ctx.ui.notify(lookup.problem, 'error');
		return;
	}
	const args = diffArgs(session.paneId, scope, gate);
	try {
		await run(lookup.binary, args, { cwd: repoRoot, timeout: EXEC_TIMEOUT_MS });
		const label = gate ? `${scope.kind}（含批准）` : scope.kind;
		log.info(`已打开差异评审面板：scope=${scope.kind}, gate=${gate}, source=${lookup.source}`);
		ctx.ui.notify(`已在 Herdr 面板打开差异评审：${label}`, 'info');
	} catch (error) {
		failure(ctx, error);
	}
}
