/**
 * plannotator-tui — 命令行为测试（headless，不启动 pi）
 *
 * 覆盖：Herdr 环境门控、二进制定位（PLANNOTATOR_TUI_BIN / plugins.json / 损坏清单）、
 * 四种评审的 argv 映射与 cwd、路径解析、未知参数与**已移除的终端批注参数**、
 * 顶层菜单的分发与取消。
 *
 * 外部依赖隔离：`PLANNOTATOR_TUI_BIN` 指向临时目录里的假脚本，仅记录 argv 与 cwd；
 * `pi.exec` 被替换为恒失败的桩（不真的跑 git）；pi-logger 被 mock 掉
 * （既不写真实 ~/.pi/logs，也可断言失败日志）。
 *
 * 候选集解析与选择器的渲染/按键分别在 `plannotator-tui-git.test.ts`、
 * `plannotator-tui-picker.test.ts` 覆盖，此处不重复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const loggerCalls = vi.hoisted(() => [] as { level: string; message: string }[]);

vi.mock('@zenone/pi-logger', () => {
	const record = (level: string) => (message: string) => {
		loggerCalls.push({ level, message });
	};
	return {
		createLogger: () => ({
			info: record('info'),
			debug: record('debug'),
			warn: record('warn'),
			error: record('error'),
		}),
	};
});

import ext, { menuItems } from '../../../extensions/tui/plannotator-tui/index.js';

type Handler = (args: string, ctx: any) => Promise<void>;

type ExecResult = { code: number; stdout: string; stderr: string; killed: boolean };
type ExecLike = (command: string, args: string[]) => Promise<ExecResult>;

/** 默认行为：所有 git 命令失败 → 任何仓库型入口都落到「不在 git 仓库里」。 */
const noRepo: ExecLike = async () => ({ code: 1, stdout: '', stderr: '', killed: false });

/** 一个"在仓库里"的 exec：`rev-parse` 成功，其余按 `afterRevParse` 决定。 */
function inRepo(afterRevParse: ExecLike): ExecLike {
	return async (command, args) => {
		if (args[0] === 'rev-parse') {
			return { code: 0, stdout: '/repo\n', stderr: '', killed: false };
		}
		return afterRevParse(command, args);
	};
}

/** 假 pi：只提供 handler 需要的两件事；`state.exec` 让各用例替换 git 行为。 */
function makePi() {
	let handler: Handler | undefined;
	const state: { exec: ExecLike } = { exec: noRepo };
	const pi = {
		registerCommand: (_name: string, def: { handler: Handler }) => {
			handler = def.handler;
		},
		exec: (command: string, args: string[]) => state.exec(command, args),
	};
	ext(pi as never);
	if (!handler) throw new Error('plannotator-tui 未注册命令');
	return { handler, pi, state };
}

const { handler, pi, state: piState } = makePi();

const PANE_ID = 'w9:p7';

/** `ui.custom` 的答案队列：字符串 = 顶层菜单选中项，undefined = 取消。 */
function makeCtx(menuAnswers: (string | undefined)[] = [], cwd = process.cwd()) {
	const notes: string[] = [];
	const pending = [...menuAnswers];
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			custom: async () => {
				const answer = pending.shift();
				notes.push(`custom -> ${answer}`);
				return answer;
			},
			notify: (message: string, level?: string) => {
				notes.push(`notify[${level ?? 'info'}] ${message}`);
			},
		},
	};
	return { ctx, notes };
}

/**
 * 同一队列喂多种面板：菜单/二级选择返回字符串，候选集选择器返回 FileCandidate 对象。
 * `makeCtx` 只接受字符串，这里放宽到 unknown 以覆盖「选文件 → 选打开方式」的两跳流程。
 */
function makeAnswers(answers: unknown[], cwd = process.cwd()) {
	const notes: string[] = [];
	const pending = [...answers];
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			custom: async () => {
				const answer = pending.shift();
				notes.push(`custom -> ${String(answer)}`);
				return answer;
			},
			notify: (message: string, level?: string) => {
				notes.push(`notify[${level ?? 'info'}] ${message}`);
			},
		},
	};
	return { ctx, notes };
}

let tmp: string;
let tuiLog: string;

/** 写一个只记录 argv / cwd 的假可执行文件。 */
function writeFake(name: string, body: string): string {
	const file = join(tmp, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
}

function fakeTui(): string {
	return writeFake(
		'fake-plannotator-tui',
		`printf '%s\\n' "$*" >> "${tuiLog}"\nprintf 'cwd=%s\\n' "$(pwd)" >> "${tuiLog}"`,
	);
}

/**
 * 会应答 `--help` 的假二进制：差异评审入口先探测 usage。
 * 传入的 usage 必须含 `plannotator-tui herdr review` 才会被认作支持差异评审。
 */
function fakeTuiWithUsage(usage: string): string {
	return writeFake(
		'fake-plannotator-tui-usage',
		[
			'case "$1" in',
			`  --help) printf '%s\\n' "${usage.replace(/"/g, '\\"')}"; exit 0;;`,
			'esac',
			`printf '%s\\n' "$*" >> "${tuiLog}"`,
			`printf 'cwd=%s\\n' "$(pwd)" >> "${tuiLog}"`,
		].join('\n'),
	);
}

/** `herdr review` 的能力行（0.18 形状）。 */
const USAGE_WITH_REVIEW = '  plannotator-tui herdr review [--staged | --pick] --deliver-to <pane>';
/** 有 review 但没有 --pick（0.11.0 形状）。 */
const USAGE_WITHOUT_PICK =
	'  plannotator-tui herdr review [--staged | --base REF] --deliver-to <pane>';

function tuiCalls(): string[] {
	if (!existsSync(tuiLog)) return [];
	return readFileSync(tuiLog, 'utf8').trim().split('\n').filter(Boolean);
}

function useHerdrEnv(overrides: Record<string, string> = {}): void {
	vi.stubEnv('HERDR_ENV', '1');
	vi.stubEnv('HERDR_PANE_ID', PANE_ID);
	vi.stubEnv('HC_TERMINAL_ID', ''); // 跑测试的机器本身就在 herdr app 里，必须隔离
	for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
}

const HC_TERMINAL = 't3';

/** herdr app：没有 HERDR_*，只有 herdr-core 给的终端地址。 */
function useHcEnv(overrides: Record<string, string> = {}): void {
	vi.stubEnv('HERDR_ENV', '');
	vi.stubEnv('HERDR_PANE_ID', '');
	vi.stubEnv('HC_TERMINAL_ID', HC_TERMINAL);
	for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), 'plannotator-tui-'));
	tuiLog = join(tmp, 'tui-calls.log');
	loggerCalls.length = 0;
	vi.stubEnv('PLANNOTATOR_TUI_BIN', '');
	// 菜单里的「打开位置」读 plannotator-tui 的 config.toml：指到临时目录，不能看真实用户配置。
	vi.stubEnv('PLANNOTATOR_TUI_CONFIG', join(tmp, 'config.toml'));
	// 宿主判定的两个变量默认清空：跑测试的机器本身就可能在 herdr app / herdr TUI 里。
	vi.stubEnv('HERDR_ENV', '');
	vi.stubEnv('HERDR_PANE_ID', '');
	vi.stubEnv('HC_TERMINAL_ID', '');
	piState.exec = noRepo;
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

describe('plannotator-tui — Herdr 门控', () => {
	it('不在 Herdr 会话时告警并记录日志，不弹选择器', async () => {
		vi.stubEnv('HERDR_ENV', '');
		vi.stubEnv('HERDR_PANE_ID', '');
		const { ctx, notes } = makeCtx();

		await handler('', ctx);

		expect(notes).toHaveLength(1);
		expect(notes[0]).toContain('当前不在 Herdr 会话里');
		expect(notes[0]).toContain('notify[warning]');
		expect(
			loggerCalls.some((c) => c.level === 'warn' && c.message.includes('不在 Herdr')),
		).toBe(true);
	});

	it('HERDR_ENV=1 但缺 HERDR_PANE_ID 同样视为不在 Herdr', async () => {
		vi.stubEnv('HERDR_ENV', '1');
		vi.stubEnv('HERDR_PANE_ID', '');
		const { ctx, notes } = makeCtx();

		await handler('last', ctx);

		expect(notes.join('\n')).toContain('当前不在 Herdr 会话里');
		expect(tuiCalls()).toHaveLength(0);
	});
});

describe('plannotator-tui — 二进制定位', () => {
	it('PLANNOTATOR_TUI_BIN 指向不存在的文件时给出明确提示', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: join(tmp, 'no-such-binary') });
		const { ctx, notes } = makeCtx();

		await handler('last', ctx);

		expect(notes.join('\n')).toContain(`PLANNOTATOR_TUI_BIN 指向的文件不存在：${tmp}`);
		expect(loggerCalls.some((c) => c.level === 'warn')).toBe(true);
	});

	it('既无覆盖也无 plugins.json 时提示 annotate 插件未安装', async () => {
		useHerdrEnv();
		// 无 PLANNOTATOR_TUI_BIN 覆盖 → 走 ~/.config/herdr/plugins.json 探测；用临时 HOME 隔离
		const emptyHome = join(tmp, 'home');
		vi.stubEnv('HOME', emptyHome);
		const { ctx, notes } = makeCtx();

		await handler('terminal', ctx);

		expect(notes.join('\n')).toContain('找不到 plannotator-tui');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('从 plugins.json 的 annotate 安装目录发现二进制（生产路径）', async () => {
		useHerdrEnv();
		const home = join(tmp, 'home');
		const root = join(home, 'plugins', 'annotate');
		mkdirSync(join(root, 'bin'), { recursive: true });
		mkdirSync(join(home, '.config', 'herdr'), { recursive: true });
		const binary = join(root, 'bin', 'plannotator-tui.exe');
		writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${tuiLog}"\n`, { mode: 0o755 });
		writeFileSync(
			join(home, '.config', 'herdr', 'plugins.json'),
			JSON.stringify([
				{ plugin_id: 'other', plugin_root: join(home, 'plugins', 'other') },
				{ plugin_id: 'annotate', plugin_root: root },
			]),
		);
		vi.stubEnv('HOME', home);
		const { ctx } = makeCtx();

		await handler('last', ctx);

		expect(tuiCalls()[0]).toBe(`herdr last --deliver-to ${PANE_ID}`);
	});

	it('plugins.json 损坏时给出可读提示，不抛异常', async () => {
		useHerdrEnv();
		const home = join(tmp, 'home');
		mkdirSync(join(home, '.config', 'herdr'), { recursive: true });
		writeFileSync(join(home, '.config', 'herdr', 'plugins.json'), '{ not json');
		vi.stubEnv('HOME', home);
		const { ctx, notes } = makeCtx();

		await expect(handler('last', ctx)).resolves.toBeUndefined();

		expect(notes.join('\n')).toContain('读取 Herdr 插件清单失败');
		expect(
			loggerCalls.some(
				(c) => c.level === 'warn' && c.message.includes('读取 Herdr 插件清单失败'),
			),
		).toBe(true);
		expect(tuiCalls()).toHaveLength(0);
	});
});

describe('plannotator-tui — 评审 argv 映射', () => {
	it.each([
		['last', 'herdr last --deliver-to ' + PANE_ID],
		['newest', 'herdr last --newest --deliver-to ' + PANE_ID],
		['terminal', 'herdr terminal --deliver-to ' + PANE_ID],
	])('%s → %s', async (alias, expected) => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx } = makeCtx();

		await handler(alias, ctx);

		expect(tuiCalls()[0]).toBe(expected);
		expect(tuiCalls()).toContain(`cwd=${realpathSync(process.cwd())}`);
	});

	it('存在的文件路径 → herdr open <绝对路径>', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const doc = join(tmp, 'note.md');
		writeFileSync(doc, '# hi\n');
		const { ctx } = makeCtx();

		await handler(doc, ctx);

		expect(tuiCalls()[0]).toBe(`herdr open ${doc} --deliver-to ${PANE_ID}`);
	});

	it('相对路径按 ctx.cwd 解析（不是 process.cwd）', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const workdir = join(tmp, 'project');
		mkdirSync(workdir);
		writeFileSync(join(workdir, 'note.md'), '# hi\n');
		const { ctx } = makeCtx([], workdir);

		await handler('note.md', ctx);

		expect(tuiCalls()[0]).toBe(
			`herdr open ${join(workdir, 'note.md')} --deliver-to ${PANE_ID}`,
		);
	});

	it('open 别名 → 评审当前目录（文件夹模式）', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const workdir = join(tmp, 'project');
		mkdirSync(workdir);
		const { ctx } = makeCtx([], workdir);

		await handler('open', ctx);

		expect(tuiCalls()[0]).toBe(`herdr open ${workdir} --deliver-to ${PANE_ID}`);
	});
});

describe('plannotator-tui — 差异评审', () => {
	/** 在真实 tmp 目录里"假装是仓库根"：差异评审会拿仓库根当 cwd spawn 二进制。 */
	function inRepoAt(root: string, afterRevParse: ExecLike): ExecLike {
		return async (command, args) => {
			if (args[0] === 'rev-parse')
				return { code: 0, stdout: `${root}\n`, stderr: '', killed: false };
			return afterRevParse(command, args);
		};
	}

	const gitOk: ExecLike = async () => ({ code: 0, stdout: '', stderr: '', killed: false });

	it('diff → herdr review，cwd 是仓库根', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = repoAt(tmp);
		const { ctx, notes } = makeCtx([], tmp);

		await handler('diff', ctx);

		expect(tuiCalls()[0]).toBe(`herdr review --deliver-to ${PANE_ID}`);
		expect(tuiCalls()).toContain(`cwd=${realpathSync(tmp)}`);
		expect(notes.join('\n')).toContain('已在 Herdr 面板打开差异评审：worktree');
	});

	it('diff --gate staged → scope flag 与 --gate 都在', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = inRepoAt(tmp, gitOk);
		const { ctx } = makeCtx([], tmp);

		await handler('diff --gate staged', ctx);

		expect(tuiCalls()[0]).toBe(`herdr review --staged --gate --deliver-to ${PANE_ID}`);
	});

	it('diff 不在仓库里 → 明确提示，不 spawn 二进制', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = noRepo;
		const { ctx, notes } = makeCtx([], tmp);

		await handler('diff', ctx);

		expect(notes.join('\n')).toContain('无法评审变更差异');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('二进制没有 --pick 时拒绝 pick 并点名 0.11.7', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITHOUT_PICK) });
		piState.exec = inRepoAt(tmp, gitOk);
		const { ctx, notes } = makeCtx([], tmp);

		await handler('diff pick', ctx);

		expect(notes.join('\n')).toContain('0.11.7');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('菜单首项 → 裸 herdr review（不带 --pick，见 ADR-0148 D6b）', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = inRepoAt(tmp, gitOk);
		const { ctx, notes } = makeCtx(['评审变更差异（未提交改动）'], tmp);

		await handler('', ctx);

		// 裸 review：有未提交改动就直接进 diff；没有时上游自己弹挑选器。
		expect(tuiCalls()[0]).toBe(`herdr review --deliver-to ${PANE_ID}`);
		expect(notes.join('\n')).toContain('已在 Herdr 面板打开差异评审：worktree');
	});

	it('未提交的文件 → 选中文件后默认打开该范围的整仓差异', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = inRepoAt(tmp, async (_command, args) =>
			args[0] === 'status'
				? { code: 0, stdout: ' M a.ts\0', stderr: '', killed: false }
				: { code: 0, stdout: '', stderr: '', killed: false },
		);
		const picked = { path: join(tmp, 'a.ts'), display: 'a.ts', isDirectory: false };
		const { ctx, notes } = makeAnswers(
			['未提交的文件（可选查看差异）', picked, '查看差异（未提交改动，整仓）'],
			tmp,
		);

		await handler('', ctx);

		expect(tuiCalls()[0]).toBe(`herdr review --deliver-to ${PANE_ID}`);
		expect(notes.join('\n')).toContain('按 / 输入 "a.ts" 可过滤到该文件');
	});

	it('未提交的文件 → 二级选「打开源文件全文」仍走 herdr open', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = inRepoAt(tmp, async (_command, args) =>
			args[0] === 'status'
				? { code: 0, stdout: ' M a.ts\0', stderr: '', killed: false }
				: { code: 0, stdout: '', stderr: '', killed: false },
		);
		writeFileSync(join(tmp, 'a.ts'), 'export const a = 1;\n');
		const picked = { path: join(tmp, 'a.ts'), display: 'a.ts', isDirectory: false };
		const { ctx } = makeAnswers(
			['未提交的文件（可选查看差异）', picked, '打开源文件全文'],
			tmp,
		);

		await handler('', ctx);

		expect(tuiCalls()[0]).toBe(`herdr open ${join(tmp, 'a.ts')} --deliver-to ${PANE_ID}`);
	});
});

describe('plannotator-tui — 参数', () => {
	it('拼错的子命令给出用法提示，不当作路径', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx();

		await handler('sendd', ctx);

		expect(notes.join('\n')).toContain('无法识别的参数：sendd');
		expect(notes.join('\n')).toContain('可用：open | last | newest | terminal');
		expect(tuiCalls()).toHaveLength(0);
	});

	it.each(['send', 'paste'])('已移除的 %s 只提示、不调用二进制', async (removed) => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx();

		await handler(removed, ctx);

		expect(notes.join('\n')).toContain(`终端批注能力已移除：${removed}`);
		expect(loggerCalls.some((c) => c.level === 'warn' && c.message.includes('已移除'))).toBe(
			true,
		);
		expect(tuiCalls()).toHaveLength(0);
	});
});

describe('plannotator-tui — 顶层菜单', () => {
	it('取消菜单 → 无副作用', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx([undefined]);

		await handler('', ctx);

		expect(notes).toHaveLength(1);
		expect(tuiCalls()).toHaveLength(0);
	});

	it('agent 最新回复 → 交给 plannotator-tui 的 --newest', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx(['agent 最新回复']);

		await handler('', ctx);

		expect(tuiCalls()[0]).toBe(`herdr last --newest --deliver-to ${PANE_ID}`);
		expect(notes.join('\n')).toContain('已在 Herdr 面板打开：newest');
	});

	it('未提交的变更 → 非 git 仓库时给出可读提示', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx(['未提交的文件（可选查看差异）']);

		await handler('', ctx);

		expect(notes.join('\n')).toContain('当前目录不在 git 仓库里');
		expect(tuiCalls()).toHaveLength(0);
		expect(notes.join('\n')).not.toContain('notify[error]');
	});

	it('未提交的变更 → git 失败报 error（不伪装成「没有变更」）', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		piState.exec = inRepo(async () => ({
			code: 128,
			stdout: '',
			stderr: 'fatal: index file corrupt',
			killed: false,
		}));
		const { ctx, notes } = makeCtx(['未提交的文件（可选查看差异）']);

		await handler('', ctx);

		expect(notes.join('\n')).toContain('无法读取未提交的变更：git status 失败');
		expect(notes.join('\n')).toContain('notify[error]');
		expect(
			loggerCalls.some((c) => c.level === 'warn' && c.message.includes('git status 失败')),
		).toBe(true);
		expect(tuiCalls()).toHaveLength(0);
	});

	it('未提交的变更 → 查询成功但为空时给出「没有变更」', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		piState.exec = inRepo(async () => ({ code: 0, stdout: '', stderr: '', killed: false }));
		const { ctx, notes } = makeCtx(['未提交的文件（可选查看差异）']);

		await handler('', ctx);

		expect(notes.join('\n')).toContain('没有未提交的变更');
		expect(notes.join('\n')).not.toContain('无法读取');
		expect(tuiCalls()).toHaveLength(0);
	});
});

/** 仓库在 `root`：`rev-parse` 成功，其余命令成功但无输出。 */
const repoAt =
	(root: string): ExecLike =>
	async (_command, args) =>
		args[0] === 'rev-parse'
			? { code: 0, stdout: `${root}\n`, stderr: '', killed: false }
			: { code: 0, stdout: '', stderr: '', killed: false };

describe('plannotator-tui — herdr app（hc）', () => {
	it('HC_TERMINAL_ID 就算在 Herdr 里：走 hc 子命令族并点名终端', async () => {
		useHcEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx(['agent 最新回复']);

		await handler('', ctx);

		expect(tuiCalls()[0]).toBe(`hc last --newest --terminal ${HC_TERMINAL}`);
		expect(notes.join('\n')).toContain('已在 herdr app 面板打开：newest');
	});

	it('文件路径 → hc open <绝对路径> --terminal', async () => {
		useHcEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const doc = join(tmp, 'note.md');
		writeFileSync(doc, '# hi\n');
		const { ctx } = makeCtx();

		await handler(doc, ctx);

		expect(tuiCalls()[0]).toBe(`hc open ${doc} --terminal ${HC_TERMINAL}`);
	});

	it('差异评审要求 hc review：只有 herdr review 的二进制被拒', async () => {
		useHcEnv({ PLANNOTATOR_TUI_BIN: fakeTuiWithUsage(USAGE_WITH_REVIEW) });
		piState.exec = repoAt(tmp);
		const { ctx, notes } = makeCtx([], tmp);

		await handler('diff', ctx);

		expect(notes.join('\n')).toContain('hc review');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('「本 pane 终端输出」在 app 侧提示不可用，不调用二进制', async () => {
		useHcEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx();

		await handler('terminal', ctx);

		expect(notes.join('\n')).toContain('herdr app 下没有「本 pane 终端输出」');
		expect(notes.join('\n')).toContain('notify[warning]');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('同时具备两个变量时按 herdr TUI（TUI 里也会继承 HC_*）', async () => {
		useHerdrEnv({ HC_TERMINAL_ID: HC_TERMINAL, PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx } = makeCtx();

		await handler('last', ctx);

		expect(tuiCalls()[0]).toBe(`herdr last --deliver-to ${PANE_ID}`);
	});

	it('两个宿主变量都没有时告警里同时点名两条判据', async () => {
		vi.stubEnv('HERDR_ENV', '');
		vi.stubEnv('HERDR_PANE_ID', '');
		vi.stubEnv('HC_TERMINAL_ID', '');
		const { ctx, notes } = makeCtx();

		await handler('last', ctx);

		expect(notes.join('\n')).toContain('HERDR_ENV=1');
		expect(notes.join('\n')).toContain('HC_TERMINAL_ID');
		expect(tuiCalls()).toHaveLength(0);
	});
});

describe('plannotator-tui — 打开位置设置', () => {
	const placementItem = (): string =>
		menuItems().find((item) => item.value === 'placement')!.label;

	it('菜单项自带当前值', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx } = makeCtx([undefined]);

		await handler('', ctx);

		expect(placementItem()).toContain('当前面板展开');
	});

	it('选「下侧新面板」写进 plannotator-tui 的 config.toml', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx([placementItem(), '下侧新面板（split down）']);

		await handler('', ctx);

		const written = readFileSync(process.env.PLANNOTATOR_TUI_CONFIG!, 'utf8');
		expect(written).toContain('[herdr]');
		expect(written).toContain('placement = "split"');
		expect(written).toContain('split_direction = "down"');
		expect(notes.join('\n')).toContain('打开位置已设为');
		expect(tuiCalls()).toHaveLength(0);
	});

	it('选当前已生效的那一档 → 提示未改动且不写文件', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const { ctx, notes } = makeCtx([placementItem(), '当前面板展开（overlay） · 当前']);

		await handler('', ctx);

		expect(notes.join('\n')).toContain('打开位置未改动');
		expect(existsSync(process.env.PLANNOTATOR_TUI_CONFIG!)).toBe(false);
	});

	it('落盘后菜单项显示新的当前值', async () => {
		useHerdrEnv({ PLANNOTATOR_TUI_BIN: fakeTui() });
		const first = makeCtx([placementItem(), '右侧新面板（split right）']);
		await handler('', first.ctx);

		expect(placementItem()).toContain('右侧新面板');
	});
});
