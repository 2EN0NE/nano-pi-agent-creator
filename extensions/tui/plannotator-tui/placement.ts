/**
 * 评审面板开在哪里 —— 直接读写 plannotator-tui 自己那份 `config.toml` 的 `[herdr]` 段。
 *
 * 为什么不另存一份设置（含 `@zenone/pi-config`）：上游把 `placement` 与 `split_direction`
 * 都放在这份 TOML 里，**且 herdr TUI 与 herdr app（`hc`）读的是同一段**（`hc/cli.rs` 取的
 * 就是 `config.herdr.placement` / `config.herdr.split_direction`，0.18 ~ 0.21 一致），
 * 而 CLI 没有 `--direction`。插件如果自带一份设置，手敲 `plannotator-tui herdr open`
 * 就会和 `/plannotator-tui` 走成两个位置。所以：**设置就是这份文件**，只有一个真源。
 *
 * 路径与上游 `config_path()` 同序：`PLANNOTATOR_TUI_CONFIG` → `XDG_CONFIG_HOME` → `~/.config`。
 * 只改 `placement` / `split_direction` 两行，其余内容（含注释、其它段）原样保留。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('plannotator-tui');

/** 菜单里可选的三种落点。`popup`（上游的浮动框）不在菜单里：没被要求，且 app 侧等同 overlay。 */
export type Placement = 'overlay' | 'split-right' | 'split-down';

/** 文件里实际是什么，可能不在可选项里（手改过 config.toml）。 */
export type CurrentPlacement = Placement | 'popup' | 'unknown';

export const PLACEMENT_CHOICES: readonly { value: Placement; label: string }[] = [
	{ value: 'overlay', label: '当前面板展开（overlay）' },
	{ value: 'split-right', label: '右侧新面板（split right）' },
	{ value: 'split-down', label: '下侧新面板（split down）' },
];

const LABELS: Record<CurrentPlacement, string> = {
	overlay: '当前面板展开（overlay）',
	'split-right': '右侧新面板',
	'split-down': '下侧新面板',
	popup: '浮动框（popup，配置文件手设）',
	unknown: '无法识别（配置文件里是别的值）',
};

export function placementLabel(current: CurrentPlacement): string {
	return LABELS[current];
}

/** config.toml 的位置，与上游 `config_path()` 同序。 */
export function configPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const explicit = env.PLANNOTATOR_TUI_CONFIG;
	if (explicit) return explicit;
	const xdg = env.XDG_CONFIG_HOME;
	const base = xdg && xdg.startsWith('/') ? xdg : join(home, '.config');
	return join(base, 'plannotator-tui', 'config.toml');
}

/** `[herdr]` 段的行区间（含表头，不含后面的下一个表头）。 */
function herdrTable(lines: string[]): { header: number; end: number } | null {
	const header = lines.findIndex((line) => /^\s*\[\s*herdr\s*\]\s*(?:#.*)?$/.test(line));
	if (header < 0) return null;
	let end = lines.length;
	for (let index = header + 1; index < lines.length; index += 1) {
		if (/^\s*\[/.test(lines[index] ?? '')) {
			end = index;
			break;
		}
	}
	return { header, end };
}

const HERDR_KEYS = {
	placement: /^\s*placement\s*=\s*"([^"]*)"/,
	split_direction: /^\s*split_direction\s*=\s*"([^"]*)"/,
} as const;

/** 读 `[herdr]` 段的某个字符串键；缺省或非字符串返回 undefined。 */
function readKey(
	lines: string[],
	header: number,
	end: number,
	key: keyof typeof HERDR_KEYS,
): string | undefined {
	for (let index = header + 1; index < end; index += 1) {
		const match = HERDR_KEYS[key].exec(lines[index] ?? '');
		if (match) return match[1];
	}
	return undefined;
}

/** 现在配的是哪一种落点。文件缺失/缺键一律按上游默认（overlay + 右侧）。 */
export function readPlacement(text: string): CurrentPlacement {
	const lines = text.split('\n');
	const table = herdrTable(lines);
	if (!table) return 'overlay';
	const placement = readKey(lines, table.header, table.end, 'placement');
	if (placement === undefined || placement === 'overlay') return 'overlay';
	if (placement === 'popup') return 'popup';
	if (placement !== 'split') return 'unknown';
	const direction = readKey(lines, table.header, table.end, 'split_direction');
	if (direction === undefined || direction === 'right') return 'split-right';
	if (direction === 'down') return 'split-down';
	return 'unknown';
}

/** 把落点写成 config.toml 文本（纯函数，便于单测）。 */
export function patchPlacement(text: string, choice: Placement): string {
	let desired: Record<string, string> = { placement: 'overlay' };
	if (choice === 'split-right') desired = { placement: 'split', split_direction: 'right' };
	if (choice === 'split-down') desired = { placement: 'split', split_direction: 'down' };

	const lines = text.split('\n');
	const table = herdrTable(lines);

	if (!table) {
		const body = Object.entries(desired).map(([key, value]) => `${key} = "${value}"`);
		const trimmed = text.replace(/\n*$/, '');
		const head = trimmed ? `${trimmed}\n\n` : '';
		return `${head}[herdr]\n${body.join('\n')}\n`;
	}

	const remaining = new Map(Object.entries(desired));
	for (let index = table.header + 1; index < table.end; index += 1) {
		const match = /^(\s*)([A-Za-z0-9_-]+)\s*=\s*.*$/.exec(lines[index] ?? '');
		const key = match?.[2];
		if (!match || !key || !remaining.has(key)) continue;
		lines[index] = `${match[1]}${key} = "${remaining.get(key)}"`;
		remaining.delete(key);
	}

	if (remaining.size > 0) {
		// 插在该段最后一个非空行之后：跳过段尾的空行，免得把键塞到下一个表头前面。
		let at = table.end;
		while (at > table.header + 1 && (lines[at - 1] ?? '').trim() === '') at -= 1;
		const inserted = [...remaining].map(([key, value]) => `${key} = "${value}"`);
		lines.splice(at, 0, ...inserted);
	}

	return lines.join('\n');
}

/** 当前落点；文件不存在或读不动时按默认（不因此挡住评审）。 */
export function loadPlacement(env: NodeJS.ProcessEnv = process.env): CurrentPlacement {
	const path = configPath(env);
	try {
		return readPlacement(readFileSync(path, 'utf8'));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') {
			log.warn(`读取 ${path} 失败（按默认 overlay 处理）：${String(error)}`);
		}
		return 'overlay';
	}
}

/** 落成文件：读 → 只改该改的两行 → 同目录临时文件 + rename（原子替换）。 */
export function savePlacement(
	choice: Placement,
	env: NodeJS.ProcessEnv = process.env,
): { path: string; before: CurrentPlacement; after: CurrentPlacement } {
	const path = configPath(env);
	let text = '';
	if (existsSync(path)) text = readFileSync(path, 'utf8');
	const before = readPlacement(text);
	const next = patchPlacement(text, choice);
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, next, 'utf8');
	renameSync(temp, path);
	const after = readPlacement(next);
	log.info(`打开位置已写入 ${path}：${before} → ${after}`);
	return { path, before, after };
}
