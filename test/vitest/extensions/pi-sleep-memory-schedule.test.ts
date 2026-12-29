import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import * as sched from '../../../extensions/meta/pi-schedule/api.js';
import {
	defaultConfig,
	grantProject,
	loadUserConfig,
	saveUserConfig,
} from '../../../extensions/context/pi-sleep-memory/src/config.ts';
import { resolveProjectAnchor } from '../../../extensions/context/pi-sleep-memory/src/project.ts';
import { SleepPanel } from '../../../extensions/context/pi-sleep-memory/src/tui.ts';
import {
	SLEEP_TASK_ID,
	getScheduleStatus,
	registerSchedule,
	sleepTaskDescriptor,
} from '../../../extensions/context/pi-sleep-memory/src/schedule.ts';
import sleepMemoryExtension from '../../../extensions/context/pi-sleep-memory/index.ts';
import { runCli } from '../../../extensions/context/pi-sleep-memory/cli.ts';
import { previewRun } from '../../../extensions/context/pi-sleep-memory/src/consolidate.ts';
import { migrateLegacySchedule } from '../../../extensions/context/pi-sleep-memory/src/migrate.ts';
import {
	appendCapture,
	ensureStore,
	layout,
} from '../../../extensions/context/pi-sleep-memory/src/store.ts';

const roots: string[] = [];
const envBackup = {
	schedule: process.env.PI_SCHEDULE_HOME,
	sleep: process.env.PI_SLEEP_MEMORY_HOME,
};

function tempDir(prefix = 'pi-sleep-schedule-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
const tui = { requestRender() {}, terminal: { rows: 24 } };

function configFor(project: string) {
	const config = defaultConfig();
	config.schedule.enabled = true;
	config.schedule.start = '00:00';
	config.schedule.end = '23:59';
	config.llm = {
		endpoint: '',
		api: 'openai',
		model: 'local-test',
		apiKeyEnv: 'DEMO_KEY',
		allowRemote: false,
		callsPerNight: 1,
		maxInputChars: 2000,
		maxOutputTokens: 0,
	};
	return grantProject(config, project, true);
}

afterEach(() => {
	if (envBackup.schedule === undefined) delete process.env.PI_SCHEDULE_HOME;
	else process.env.PI_SCHEDULE_HOME = envBackup.schedule;
	if (envBackup.sleep === undefined) delete process.env.PI_SLEEP_MEMORY_HOME;
	else process.env.PI_SLEEP_MEMORY_HOME = envBackup.sleep;
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('sleep 接入 pi-schedule 夜间入口链路', () => {
	it('总控门关闭时 scheduled 运行被跳过并留痕，且记录任务运行摘要', async () => {
		const root = tempDir('pi-sleep-chain-root-');
		const project = tempDir('pi-sleep-chain-proj-');
		const scheduleRoot = tempDir('pi-sleep-chain-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		appendCapture(root, { cwd: project, text: '夜间链路测试采集材料内容' }, config);
		// 预登记任务，便于验证运行摘要回写
		sched.upsertTask(sleepTaskDescriptor(config, { root }), scheduleRoot);
		sched.setGlobalGate(false, scheduleRoot);

		const lines: string[] = [];
		await runCli(['run', '--scheduled', '--root', root], { out: (l) => lines.push(l) });
		expect(lines.join('\n')).toContain('skipped (schedule-gate-disabled)');
		expect(sched.readRegistry(scheduleRoot).tasks[SLEEP_TASK_ID]!.lastRun).toMatchObject({
			status: 'skipped',
			reason: 'schedule-gate-disabled',
		});
		expect(lines.join('\n')).not.toContain('发送');
	});

	it('私有 env 文件权限宽松时 fail-closed 跳过（env-file-insecure）', async () => {
		const root = tempDir('pi-sleep-chain-root-');
		const project = tempDir('pi-sleep-chain-proj-');
		const scheduleRoot = tempDir('pi-sleep-chain-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		appendCapture(root, { cwd: project, text: '权限宽松测试采集材料内容' }, config);
		sched.writeTaskEnv(SLEEP_TASK_ID, ['DEMO_KEY'], { DEMO_KEY: 'v' }, scheduleRoot);
		chmodSync(sched.taskEnvPath(SLEEP_TASK_ID, scheduleRoot), 0o644);

		const lines: string[] = [];
		await runCli(['run', '--scheduled', '--root', root], { out: (l) => lines.push(l) });
		expect(lines.join('\n')).toContain('skipped (env-file-insecure)');
	});

	it('声明了凭证变量但私有 env 文件缺失时以 no-env-file 跳过', async () => {
		const root = tempDir('pi-sleep-chain-root-');
		const project = tempDir('pi-sleep-chain-proj-');
		const scheduleRoot = tempDir('pi-sleep-chain-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		expect(config.llm.apiKeyEnv).toBe('DEMO_KEY');
		saveUserConfig(root, config);
		appendCapture(root, { cwd: project, text: '未同步凭证时应跳过夜间整理' }, config);
		sched.upsertTask(sleepTaskDescriptor(config, { root }), scheduleRoot);

		const lines: string[] = [];
		await runCli(['run', '--scheduled', '--root', root], { out: (l) => lines.push(l) });
		expect(lines.join('\n')).toContain('skipped (no-env-file)');
		expect(sched.readRegistry(scheduleRoot).tasks[SLEEP_TASK_ID]!.lastRun).toMatchObject({
			status: 'skipped',
			reason: 'no-env-file',
		});
	});

	it('总控允许且私有 env 就绪后进入整理（无端点时跳过 endpoint-unconfigured）', async () => {
		const root = tempDir('pi-sleep-chain-root-');
		const project = tempDir('pi-sleep-chain-proj-');
		const scheduleRoot = tempDir('pi-sleep-chain-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		appendCapture(root, { cwd: project, text: '私有凭证就绪后进入整理链路' }, config);
		sched.writeTaskEnv(SLEEP_TASK_ID, ['DEMO_KEY'], { DEMO_KEY: 'v' }, scheduleRoot);
		sched.upsertTask(sleepTaskDescriptor(config, { root }), scheduleRoot);

		const lines: string[] = [];
		await runCli(['run', '--scheduled', '--root', root], { out: (l) => lines.push(l) });
		expect(lines.join('\n')).toContain('skipped (endpoint-unconfigured)');
		expect(sched.readRegistry(scheduleRoot).tasks[SLEEP_TASK_ID]!.lastRun).toMatchObject({
			status: 'skipped',
			reason: 'endpoint-unconfigured',
		});
	});
});

describe('sleep 接入 pi-schedule 发现与 /sleep schedule 视图', () => {
	it('响应 pi-schedule:discover 返回本插件的夜间任务描述', () => {
		const root = tempDir('pi-sleep-discover-root-');
		const project = tempDir('pi-sleep-discover-proj-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		saveUserConfig(root, configFor(project));
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const pi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			registerCommand: () => {},
			events: {
				on: (name: string, fn: (...args: unknown[]) => unknown) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
				emit: () => {},
			},
		};
		sleepMemoryExtension(pi as never);
		const discovered: Array<Record<string, unknown>> = [];
		for (const fn of handlers.get('pi-schedule:discover') ?? [])
			fn((task: Record<string, unknown>) => discovered.push(task));
		expect(discovered).toHaveLength(1);
		expect(discovered[0]).toMatchObject({
			taskId: SLEEP_TASK_ID,
			plugin: 'pi-sleep-memory',
			osLabel: 'com.zenone.pi-schedule.pi-sleep-memory',
			envNames: ['DEMO_KEY'],
		});
		expect((discovered[0]!.entry as { command: string[] }).command.join(' ')).toContain(
			'run --scheduled',
		);
	});

	it('/sleep schedule 展示只读摘要（生效规则/运行状态/凭证）并引导前往 /schedule', async () => {
		const root = tempDir('pi-sleep-view-root-');
		const project = tempDir('pi-sleep-view-proj-');
		const scheduleRoot = tempDir('pi-sleep-view-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		saveUserConfig(root, configFor(project));
		// 在 pi-schedule 改写执行规则与单次跳过：摘要立即反映（规则真相源在总控）
		sched.setTaskRule(
			SLEEP_TASK_ID,
			{ kind: 'window', start: '01:00', end: '02:00', intervalMinutes: 30 },
			scheduleRoot,
		);
		sched.setTaskSkipUntil(SLEEP_TASK_ID, '2099-01-01T00:00:00.000Z', scheduleRoot);
		let filled = '';
		let closed = 0;
		const panel = new SleepPanel({
			ctx: { ui: { setEditorText: (text: string) => (filled = text) } } as never,
			root,
			cwd: project,
			tui,
			theme,
			done: () => {
				closed += 1;
			},
			queryDecision: () => ({ allowed: true, token: 'x' }),
		});
		panel.tab = 0;
		panel.view = 'schedule';
		panel.selected = 0;
		const text = panel.render(100).map(stripAnsi).join('\n');
		expect(text).toContain('执行规则：每日 01:00–02:00（每 30 分）');
		expect(text).toContain('单次跳过');
		expect(text).toContain('私有凭证');
		expect(text).toContain('/schedule');
		// 只读视图：不再内嵌注册/注销/凭证动作
		expect(text).not.toContain('移除当前用户的夜间任务');
		// 刷新调度状态：只刷新不写盘
		panel.selected = 0;
		panel.handleInput('\r');
		expect(panel.note).toContain('已刷新调度状态');
		// 前往 /schedule：回填命令并关闭面板
		panel.selected = 1;
		panel.handleInput('\r');
		expect(filled).toBe('/schedule');
		expect(closed).toBe(1);
	});
});

describe('0.1.0 旧版调度项：探测与注册/注销时自动清理', () => {
	it('Linux：旧 cron 标记块在注册时被清理（保留他人条目），状态展示 legacyPresent', () => {
		const root = tempDir('pi-sleep-legacy-root-');
		const project = tempDir('pi-sleep-legacy-proj-');
		const scheduleRoot = tempDir('pi-sleep-legacy-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		let crontab =
			'15 4 * * * /usr/local/bin/other-job\n' +
			'# BEGIN pi-sleep-memory-nightly\n' +
			"0 3 * * * '/usr/bin/node' '/opt/cli.ts' run --scheduled\n" +
			'# END pi-sleep-memory-nightly\n';
		const deps = {
			platform: 'linux' as NodeJS.Platform,
			env: {},
			home: tempDir('pi-sleep-legacy-home-'),
			uid: 501,
			exec: (cmd: string, args: string[], stdin?: string) => {
				if (cmd !== 'crontab') return { ok: false, stdout: '', stderr: 'unexpected' };
				if (args[0] === '-l')
					return crontab
						? { ok: true, status: 0, stdout: crontab, stderr: '' }
						: { ok: false, status: 1, stdout: '', stderr: 'no crontab for tester' };
				if (args[0] === '-') {
					crontab = stdin ?? '';
					return { ok: true, status: 0, stdout: '', stderr: '' };
				}
				return { ok: false, status: 2, stdout: '', stderr: 'bad-args' };
			},
		};
		expect(getScheduleStatus(config, deps).legacyPresent).toBe(true);
		const res = registerSchedule(config, deps);
		expect(res.ok).toBe(true);
		expect(crontab).not.toContain('# BEGIN pi-sleep-memory-nightly');
		expect(crontab).toContain('/usr/local/bin/other-job');
		expect(crontab).toContain('# BEGIN pi-schedule:pi-sleep-memory');
		expect(getScheduleStatus(config, deps).legacyPresent).toBe(false);
	});

	it('macOS：旧 label plist 在注册时被 bootout 并删除', () => {
		const root = tempDir('pi-sleep-legacy-root-');
		const project = tempDir('pi-sleep-legacy-proj-');
		const scheduleRoot = tempDir('pi-sleep-legacy-sched-');
		const home = tempDir('pi-sleep-legacy-home-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		// 旧 label 默认值 com.zenone.pi-sleep-memory.nightly
		const legacyDir = join(home, 'Library', 'LaunchAgents');
		mkdirSync(legacyDir, { recursive: true });
		const legacyPlist = join(legacyDir, 'com.zenone.pi-sleep-memory.nightly.plist');
		writeFileSync(legacyPlist, '<plist/>');
		let legacyLoaded = true;
		const deps = {
			platform: 'darwin' as NodeJS.Platform,
			env: {},
			home,
			uid: 501,
			exec: (cmd: string, args: string[]) => {
				if (cmd === 'launchctl' && args[0] === 'print') {
					if (args[1] === 'gui/501/com.zenone.pi-sleep-memory.nightly')
						return { ok: legacyLoaded, status: 0, stdout: '', stderr: '' };
					return { ok: false, status: 113, stdout: '', stderr: '' };
				}
				if (
					cmd === 'launchctl' &&
					args[0] === 'bootout' &&
					args[1] === 'gui/501/com.zenone.pi-sleep-memory.nightly'
				) {
					legacyLoaded = false;
					return { ok: true, status: 0, stdout: '', stderr: '' };
				}
				if (cmd === 'launchctl' && args[0] === 'bootout')
					return { ok: true, status: 0, stdout: '', stderr: '' };
				if (cmd === 'launchctl' && args[0] === 'bootstrap')
					return { ok: true, status: 0, stdout: '', stderr: '' };
				return { ok: false, status: 1, stdout: '', stderr: 'unexpected' };
			},
		};
		expect(getScheduleStatus(config, deps).legacyPresent).toBe(true);
		const res = registerSchedule(config, deps);
		expect(res.ok).toBe(true);
		expect(existsSync(legacyPlist)).toBe(false);
		expect(legacyLoaded).toBe(false);
	});
});

describe('sleep 打开面板触发存量迁移（非只读生命周期点）', () => {
	it('/sleep schedule 打开面板前先把旧 worktree 键与数据归并到主仓库锚点', async () => {
		const repo = tempDir('pi-sleep-open-repo-');
		const git = (cwd: string, args: string[]) =>
			execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
		git(repo, ['init', '-q']);
		writeFileSync(join(repo, 'README.md'), '# open\n');
		git(repo, ['add', '.']);
		git(repo, ['commit', '-q', '-m', 'init']);
		const wt = join(tempDir('pi-sleep-open-wt-'), 'a');
		git(repo, ['worktree', 'add', '-q', '-b', 'wt-open', wt]);
		const root = tempDir('pi-sleep-open-root-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		ensureStore(root);
		const anchor = resolveProjectAnchor(repo);

		// 旧数据：配置授权按 worktree 路径，采集记录也按 worktree 路径存储
		const config = defaultConfig();
		config.projects[wt] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		writeFileSync(
			join(layout(root).capture),
			`${JSON.stringify({ id: 'r_open', at: '2026-12-10T00:00:00.000Z', project: wt, text: '来自旧 worktree 的采集材料内容', source: 'user', kind: 'input' })}\n`,
		);

		const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
		const pi = {
			on: () => {},
			registerCommand: (
				name: string,
				def: { handler: (args: string, ctx: unknown) => unknown },
			) => {
				commands.set(name, def.handler);
			},
			events: { on: () => {}, emit: () => {} },
		};
		sleepMemoryExtension(pi as never);
		let keysAtPanelOpen: string[] = [];
		const ctx = {
			cwd: repo,
			hasUI: true,
			mode: 'tui',
			ui: {
				custom: async () => {
					// 进入面板前迁移已完成（openPanel 在 openSleepPanel 之前执行迁移）
					keysAtPanelOpen = Object.keys(loadUserConfig(root).projects);
				},
				notify: () => {},
				setStatus: () => {},
			},
			modelRegistry: {},
		};

		await commands.get('sleep')!('schedule', ctx);
		expect(keysAtPanelOpen).toEqual([anchor]);
		const migrated = loadUserConfig(root);
		expect(migrated.projects[wt]).toBeUndefined();
		expect(migrated.projects[anchor]).toEqual({
			capture: true,
			grantedAt: '2026-12-01T00:00:00.000Z',
		});
		const captureText = readFileSync(layout(root).capture, 'utf8');
		expect(captureText).not.toContain(wt);
		expect(captureText).toContain(anchor);
		expect(existsSync(join(layout(root).root, 'migrations.json'))).toBe(true);
	});
});

describe('pi-sleep-memory 定时配置收口回归（工单 04）', () => {
	it('旧版定时配置一次性幂等迁移：写规则/开关、留 .bak 备份与日志，不覆盖 pi-schedule 既有选择', () => {
		const root = tempDir('pi-sleep-mig-root-');
		const project = tempDir('pi-sleep-mig-proj-');
		const scheduleRoot = tempDir('pi-sleep-mig-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		config.schedule.enabled = true;
		config.schedule.start = '01:00';
		config.schedule.end = '02:30';
		saveUserConfig(root, config);

		const first = migrateLegacySchedule(root);
		expect(first.migrated).toBe(true);
		expect(first.backups).toHaveLength(1);
		expect(existsSync(first.backups[0]!)).toBe(true);
		// 规则与开关进入 pi-schedule 控制态
		expect(sched.readTaskRule(SLEEP_TASK_ID, scheduleRoot)).toEqual({
			kind: 'window',
			start: '01:00',
			end: '02:30',
			intervalMinutes: 60,
		});
		expect(sched.readGate(scheduleRoot).tasks[SLEEP_TASK_ID]).toBe(true);
		expect(loadUserConfig(root).schedule.migrated).toBe(true);

		// 幂等：第二次不再迁移也不再备份
		const second = migrateLegacySchedule(root);
		expect(second).toEqual({ migrated: false, reason: 'already-migrated', backups: [] });
		const events = readFileSync(layout(root).events, 'utf8');
		expect(events).toContain('schedule-migrated');

		// 已有 pi-schedule 显式选择时不覆盖（即便 migrated 标记被清掉重跑）
		sched.setTaskRule(
			SLEEP_TASK_ID,
			{ kind: 'window', start: '03:30', end: '04:30', intervalMinutes: 60 },
			scheduleRoot,
		);
		sched.setTaskGate(SLEEP_TASK_ID, false, scheduleRoot);
		const reset = loadUserConfig(root);
		reset.schedule.migrated = false;
		reset.schedule.start = '01:00';
		reset.schedule.end = '02:30';
		saveUserConfig(root, reset);
		const again = migrateLegacySchedule(root);
		expect(again.migrated).toBe(true);
		expect(sched.readTaskRule(SLEEP_TASK_ID, scheduleRoot)).toMatchObject({
			start: '03:30',
			end: '04:30',
		});
		expect(sched.readGate(scheduleRoot).tasks[SLEEP_TASK_ID]).toBe(false);
	});

	it('只读入口（status / doctor / dry-run / inject）严格不写盘、不触发迁移', async () => {
		const root = tempDir('pi-sleep-ro-root-');
		const project = tempDir('pi-sleep-ro-proj-');
		const scheduleRoot = tempDir('pi-sleep-ro-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		config.schedule.enabled = true;
		config.schedule.start = '01:00';
		config.schedule.end = '02:00';
		saveUserConfig(root, config);
		const before = readFileSync(join(root, 'config.json'), 'utf8');

		await runCli(['status', '--root', root], { out: () => {} });
		await runCli(['doctor', '--root', root], { out: () => {} });
		await runCli(['run', '--dry-run', '--root', root], { out: () => {} });
		await runCli(['inject', '--root', root, '--cwd', project], { out: () => {} });

		expect(readFileSync(join(root, 'config.json'), 'utf8')).toBe(before);
		expect(sched.readTaskRule(SLEEP_TASK_ID, scheduleRoot)).toBeUndefined();
		expect(sched.readGate(scheduleRoot).tasks).toEqual({});
		expect(existsSync(sched.paths(scheduleRoot).config)).toBe(false);
	});

	it('在 pi-schedule 改窗口与单次跳过立即生效；运行历史上报来源/中文原因/指标摘要', async () => {
		const root = tempDir('pi-sleep-eff-root-');
		const project = tempDir('pi-sleep-eff-proj-');
		const scheduleRoot = tempDir('pi-sleep-eff-sched-');
		process.env.PI_SLEEP_MEMORY_HOME = root;
		process.env.PI_SCHEDULE_HOME = scheduleRoot;
		const config = configFor(project);
		saveUserConfig(root, config);
		sched.upsertTask(sleepTaskDescriptor(config, { root }), scheduleRoot);
		// 写死窗口 01:00–02:00：窗口判定立即跟随总控规则
		sched.setTaskRule(
			SLEEP_TASK_ID,
			{ kind: 'window', start: '01:00', end: '02:00', intervalMinutes: 60 },
			scheduleRoot,
		);
		sched.setTaskGate(SLEEP_TASK_ID, true, scheduleRoot);
		const previewIn = await previewRun({
			root,
			mode: 'dry-run',
			config,
			now: new Date(2026, 11, 20, 1, 30, 0),
		});
		expect(previewIn.inWindow).toBe(true);
		expect(previewIn.windowKey).toBe('2026-12-20:01:00-02:00');
		const previewOut = await previewRun({
			root,
			mode: 'dry-run',
			config,
			now: new Date(2026, 11, 20, 3, 30, 0),
		});
		expect(previewOut.inWindow).toBe(false);

		// 单次跳过（远未来截止时刻）：scheduled 入口拦截并写历史
		sched.setTaskSkipUntil(SLEEP_TASK_ID, '2099-01-01T00:00:00.000Z', scheduleRoot);
		const lines: string[] = [];
		await runCli(['run', '--scheduled', '--root', root], { out: (l) => lines.push(l) });
		expect(lines.join('\n')).toContain('schedule-skipped-once');
		const history = sched.readTaskHistory(SLEEP_TASK_ID, scheduleRoot).entries;
		expect(history[0]).toMatchObject({
			trigger: 'scheduled',
			status: 'skipped',
			reason: 'schedule-skipped-once',
			reasonText: '已设置单次跳过',
		});
		expect(history[0]!.summary).toContain('0项目');

		// 手动运行同样上报来源（manual）与单行纯指标摘要
		await runCli(['run', '--manual', '--root', root], { out: () => {} });
		const hist2 = sched.readTaskHistory(SLEEP_TASK_ID, scheduleRoot).entries;
		expect(hist2[0]).toMatchObject({
			trigger: 'manual',
			status: 'skipped',
			reason: 'endpoint-unconfigured',
		});
		expect(hist2[0]!.summary).toContain('0项目');
		expect(hist2[0]!.summary).not.toContain('\n');
	});
});
