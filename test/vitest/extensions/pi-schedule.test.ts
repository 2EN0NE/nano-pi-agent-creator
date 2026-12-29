import { describe, it, expect, afterEach } from 'vitest';
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as schedule from '../../../extensions/meta/pi-schedule/api.js';

const roots: string[] = [];

function tempDir(prefix = 'pi-schedule-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

const taskFixture = (overrides: Record<string, unknown> = {}) =>
	({
		taskId: 'demo-task',
		plugin: 'demo',
		label: '演示任务',
		description: '演示用',
		spec: { kind: 'window', start: '03:00', end: '06:00' },
		envNames: ['DEMO_SECRET'],
		osLabel: 'com.zenone.pi-schedule.demo-task',
		entry: { command: ['/usr/bin/node', '/tmp/entry.mjs', 'run', '--scheduled'] },
		...overrides,
	}) as never;

afterEach(() => {
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('pi-schedule 总控门', () => {
	it('无配置文件时允许；全局或单任务关闭时拒绝；写入 0600', () => {
		const root = tempDir();
		expect(schedule.checkScheduleGate('t1', root)).toEqual({ allowed: true, reason: 'ok' });

		expect(schedule.setTaskGate('t1', false, root).ok).toBe(true);
		expect(schedule.checkScheduleGate('t1', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-disabled',
		});
		expect(schedule.checkScheduleGate('t2', root)).toEqual({ allowed: true, reason: 'ok' });

		expect(schedule.setGlobalGate(false, root).ok).toBe(true);
		expect(schedule.checkScheduleGate('t2', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-disabled',
		});

		const file = schedule.paths(root).config;
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it('配置文件损坏时 fail-closed 拒绝，且不覆盖损坏文件', () => {
		const root = tempDir();
		const file = schedule.paths(root).config;
		schedule.writePrivateFile(file, '{ not valid json');
		expect(schedule.checkScheduleGate('t1', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-unreadable',
		});
		expect(schedule.setGlobalGate(true, root)).toMatchObject({
			ok: false,
			reason: 'unreadable',
		});
		expect(readFileSync(file, 'utf8')).toBe('{ not valid json');
	});

	it('配置文件权限放宽时 fail-closed 拒绝，不按其中的值放行', () => {
		const root = tempDir();
		expect(schedule.setGlobalGate(true, root).ok).toBe(true);
		chmodSync(schedule.paths(root).config, 0o644);
		expect(schedule.readGate(root)).toMatchObject({ readable: false, global: false });
		expect(schedule.checkScheduleGate('t1', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-unreadable',
		});
		// 写操作同样拒绝，不静默覆盖宽松权限文件
		expect(schedule.setGlobalGate(false, root)).toMatchObject({
			ok: false,
			reason: 'unreadable',
		});
	});
});

describe('pi-schedule 锁与错误处理', () => {
	it('陈旧锁按 mtime 回收；活跃锁返回 locked 且带 ELOCKED 错误码', () => {
		const root = tempDir();
		const lock = `${schedule.paths(root).config}.lock`;
		schedule.ensurePrivateDir(schedule.paths(root).root);
		writeFileSync(lock, '{"pid":0}', { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		expect(schedule.setGlobalGate(false, root).ok).toBe(true);
		expect(schedule.readGate(root).global).toBe(false);

		writeFileSync(lock, '{"pid":1}', { mode: 0o600 });
		expect(schedule.setGlobalGate(true, root)).toEqual({ ok: false, reason: 'locked' });
		let code: string | undefined;
		try {
			schedule.withFileLock(schedule.paths(root).config, () => {});
		} catch (error) {
			code = (error as NodeJS.ErrnoException).code;
		}
		expect(code).toBe('ELOCKED');
		rmSync(lock, { force: true });
	});

	it('运行摘要缺项时返回失败而不是静默丢弃', () => {
		const root = tempDir();
		expect(
			schedule.recordTaskRun('missing-task', { status: 'ok', reason: 'ok' }, root),
		).toEqual({ ok: false, reason: 'task-not-registered' });
	});
});

describe('pi-schedule 0600 私有调度环境', () => {
	it('写入 0600，读取不覆盖已有环境，缺失变量如实报告', () => {
		const root = tempDir();
		const result = schedule.writeTaskEnv(
			'jit-task',
			['DEMO_SECRET', 'MISSING_ONE'],
			{ DEMO_SECRET: 's3cr3t-value' },
			root,
		);
		expect(result.written).toEqual(['DEMO_SECRET']);
		expect(result.missing).toEqual(['MISSING_ONE']);
		const file = schedule.taskEnvPath('jit-task', root);
		expect(statSync(file).mode & 0o777).toBe(0o600);

		const env: NodeJS.ProcessEnv = {};
		expect(schedule.loadTaskEnv('jit-task', { root, env })).toEqual({
			ok: true,
			loaded: ['DEMO_SECRET'],
			reason: 'loaded',
		});
		expect(env.DEMO_SECRET).toBe('s3cr3t-value');

		// 不覆盖进程已传入的同名变量
		const explicit: NodeJS.ProcessEnv = { DEMO_SECRET: 'override' };
		schedule.loadTaskEnv('jit-task', { root, env: explicit });
		expect(explicit.DEMO_SECRET).toBe('override');

		const readiness = schedule.taskEnvReadiness('jit-task', ['DEMO_SECRET', 'MISSING_ONE'], {
			root,
			env: {},
		});
		expect(readiness.ready).toBe(false);
		expect(readiness.names).toEqual([
			{ name: 'DEMO_SECRET', source: 'file' },
			{ name: 'MISSING_ONE', source: 'missing' },
		]);

		// 调度进程不继承交互 shell 环境：仅进程 env 不算就绪（只提示 source=process）
		const processOnly = schedule.taskEnvReadiness('never-synced', ['DEMO_SECRET'], {
			root,
			env: { DEMO_SECRET: 'in-shell' },
		});
		expect(processOnly.ready).toBe(false);
		expect(processOnly.names).toEqual([{ name: 'DEMO_SECRET', source: 'process' }]);
	});

	it('当前环境缺失的变量保留已保存旧值并回报 preserved', () => {
		const root = tempDir();
		schedule.writeTaskEnv(
			'keep-task',
			['DEMO_SECRET', 'OTHER'],
			{ DEMO_SECRET: 'v1', OTHER: 'o1' },
			root,
		);
		const result = schedule.writeTaskEnv('keep-task', ['DEMO_SECRET', 'OTHER'], {}, root);
		expect(result.written).toEqual([]);
		expect(result.missing).toEqual([]);
		expect(result.preserved).toEqual(['DEMO_SECRET', 'OTHER']);
		const env: NodeJS.ProcessEnv = {};
		schedule.loadTaskEnv('keep-task', { root, env });
		expect(env.DEMO_SECRET).toBe('v1');
		expect(env.OTHER).toBe('o1');
	});

	it('宽松权限的 env 文件 fail-closed 拒绝加载', () => {
		const root = tempDir();
		schedule.writeTaskEnv('insecure', ['DEMO_SECRET'], { DEMO_SECRET: 'v' }, root);
		const file = schedule.taskEnvPath('insecure', root);
		chmodSync(file, 0o644);
		const env: NodeJS.ProcessEnv = {};
		expect(schedule.loadTaskEnv('insecure', { root, env })).toEqual({
			ok: false,
			loaded: [],
			reason: 'env-file-insecure',
		});
		expect(env.DEMO_SECRET).toBeUndefined();
		expect(schedule.taskEnvReadiness('insecure', ['DEMO_SECRET'], { root, env }).problem).toBe(
			'env-file-insecure',
		);
	});

	it('清除私有凭证', () => {
		const root = tempDir();
		schedule.writeTaskEnv('gone', ['DEMO_SECRET'], { DEMO_SECRET: 'v' }, root);
		expect(existsSync(schedule.taskEnvPath('gone', root))).toBe(true);
		expect(schedule.clearTaskEnv('gone', root)).toMatchObject({ ok: true, reason: 'cleared' });
		expect(existsSync(schedule.taskEnvPath('gone', root))).toBe(false);
	});

	it('全部凭证缺失时不创建空 env 文件（保留 no-env-file 语义）', () => {
		const root = tempDir();
		const result = schedule.writeTaskEnv('never-synced', ['DEMO_SECRET'], {}, root);
		expect(result).toMatchObject({ ok: true, reason: 'missing' });
		expect(result.written).toEqual([]);
		expect(result.missing).toEqual(['DEMO_SECRET']);
		expect(existsSync(schedule.taskEnvPath('never-synced', root))).toBe(false);
	});
});

describe('pi-schedule 任务登记表', () => {
	it('记录元数据与最近运行摘要，损坏时不可读', () => {
		const root = tempDir();
		const task = taskFixture();
		expect(schedule.upsertTask(task, root).ok).toBe(true);
		expect(
			schedule.recordTaskRun(
				'demo-task',
				{ at: '2026-12-27T03:00:00.000Z', status: 'ok', reason: 'ok', durationMs: 12 },
				root,
			).ok,
		).toBe(true);
		const reg = schedule.readRegistry(root);
		expect(reg.readable).toBe(true);
		expect(reg.tasks['demo-task']!.lastRun).toEqual({
			at: '2026-12-27T03:00:00.000Z',
			status: 'ok',
			reason: 'ok',
			durationMs: 12,
		});
		expect(statSync(schedule.paths(root).registry).mode & 0o777).toBe(0o600);

		writeFileSync(schedule.paths(root).registry, 'not json');
		expect(schedule.readRegistry(root).readable).toBe(false);
		expect(schedule.upsertTask(task, root)).toMatchObject({
			ok: false,
			reason: 'registry-unreadable',
		});
	});
});

describe('pi-schedule 触发规格与 OS 调度原语', () => {
	it('window 与 calendar 触发规格', () => {
		expect(schedule.triggers({ kind: 'window', start: '03:00', end: '06:00' })).toEqual([
			{ hour: 3, minute: 0 },
			{ hour: 4, minute: 0 },
			{ hour: 5, minute: 0 },
		]);
		expect(schedule.triggers({ kind: 'window', start: '03:30', end: '04:00' })).toEqual([
			{ hour: 3, minute: 30 },
		]);
		expect(schedule.triggers({ kind: 'window', start: '23:30', end: '01:00' })).toEqual([
			{ hour: 23, minute: 30 },
			{ hour: 0, minute: 30 },
		]);
		expect(schedule.triggers({ kind: 'window', start: '03:00', end: '03:00' })).toEqual([]);
		expect(schedule.triggers({ kind: 'calendar', hour: 7, minute: 15, weekday: 1 })).toEqual([
			{ hour: 7, minute: 15, weekday: 1 },
		]);
		expect(schedule.triggers({ kind: 'calendar', hour: 24, minute: 0 })).toEqual([]);
		expect(schedule.validateSpec({ kind: 'window', start: '03:00', end: '06:00' })).toBe(true);
		// 24 小时窗口 / 60 分钟 = 24 个触发点（不再静默截断为 12 个）
		expect(schedule.triggers({ kind: 'window', start: '00:00', end: '23:59' })).toHaveLength(
			24,
		);
		// 超过上限的规格 fail-closed（返回空 → validateSpec=false）
		expect(
			schedule.triggers({
				kind: 'window',
				start: '00:00',
				end: '23:59',
				intervalMinutes: 5,
			}),
		).toEqual([]);
		expect(
			schedule.validateSpec({
				kind: 'window',
				start: '00:00',
				end: '23:59',
				intervalMinutes: 5,
			}),
		).toBe(false);
		// 显式非法 intervalMinutes 同样 fail-closed（不静默回退 60 分钟）
		expect(
			schedule.triggers({ kind: 'window', start: '03:00', end: '06:00', intervalMinutes: 0 }),
		).toEqual([]);
		expect(
			schedule.triggers({
				kind: 'window',
				start: '03:00',
				end: '06:00',
				intervalMinutes: '30',
			} as never),
		).toEqual([]);
	});

	it('非法 osLabel 被拒绝，不会越界写入或删除 LaunchAgents 外的 plist', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-label-home-');
		const bad = taskFixture({ osLabel: '../escape' });
		expect(schedule.isValidOsLabel('../escape')).toBe(false);
		expect(schedule.assertOsLabel(schedule.defaultOsLabel('demo-task'))).toBe(
			'com.zenone.pi-schedule.demo-task',
		);
		expect(
			schedule.getScheduleStatus(bad, { platform: 'darwin', env: {}, home }),
		).toMatchObject({
			state: 'unknown',
			detail: 'invalid-os-label',
		});
		expect(
			schedule.registerTask(bad, root, {
				platform: 'darwin',
				env: {},
				home,
				exec: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
			}),
		).toMatchObject({ ok: false, reason: 'invalid-os-label' });
		expect(
			schedule.unregisterTask(bad, root, { platform: 'darwin', env: {}, home }),
		).toMatchObject({ ok: false, reason: 'invalid-os-label' });
		expect(existsSync(join(home, 'Library'))).toBe(false);
	});

	it('cron 标记块按整行匹配：taskId 前缀冲突不误判已注册', () => {
		const crontab = `# BEGIN pi-schedule:sleep-extra\n0 3 * * * x\n# END pi-schedule:sleep-extra\n`;
		expect(schedule.hasCronBlock(crontab, 'sleep')).toBe(false);
		expect(schedule.hasCronBlock(crontab, 'sleep-extra')).toBe(true);
	});

	it('平台边界：拒绝 Windows / WSL / SSH 远程', () => {
		expect(schedule.canManageSchedule({ platform: 'darwin', env: {} }).ok).toBe(true);
		expect(schedule.canManageSchedule({ platform: 'linux', env: {} }).ok).toBe(true);
		expect(schedule.canManageSchedule({ platform: 'win32', env: {} })).toEqual({
			ok: false,
			reason: 'unsupported-platform',
		});
		expect(
			schedule.canManageSchedule({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } })
				.ok,
		).toBe(false);
		expect(
			schedule.canManageSchedule({ platform: 'darwin', env: { SSH_CONNECTION: '1 2 3 4' } }),
		).toEqual({ ok: false, reason: 'remote-session' });
	});

	it('plist 与 cron 中零密钥明文，且拒绝把凭证名写进静态 env', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-home-');
		const task = taskFixture({ envNames: ['DEMO_SECRET'], staticEnv: { HOME_FLAG: 'x' } });
		const logsDir = schedule.paths(root).logsDir;
		const plist = schedule.buildLaunchAgentPlist(task, { home, logsDir });
		expect(plist).toContain('<key>Hour</key><integer>3</integer>');
		expect(plist).toContain('<key>Hour</key><integer>5</integer>');
		expect(plist).toContain('com.zenone.pi-schedule.demo-task');
		expect(plist).toContain('HOME_FLAG');
		expect(plist).not.toContain('DEMO_SECRET');
		const cron = schedule.buildCronBlock(task, { home, logsDir });
		expect(cron).toContain('# BEGIN pi-schedule:demo-task');
		expect(cron).toContain('# END pi-schedule:demo-task');
		expect(cron).toContain('0 3 * * *');
		expect(cron).not.toContain('DEMO_SECRET');
		// 密钥变量名不得同时出现在 staticEnv（防明文泄漏）
		expect(
			schedule.registerTask(taskFixture({ staticEnv: { DEMO_SECRET: 'oops' } }), root, {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: true, stdout: '', stderr: '' }),
			}),
		).toMatchObject({ ok: false, reason: 'secret-in-static-env' });
		// 非法键名不得进入 crontab 行（否则损坏条目或额外注入一行），注册期直接拒绝
		expect(
			schedule.registerTask(
				taskFixture({ staticEnv: { 'BAD KEY\n0 1 * * * echo hi': 'x' } }),
				root,
				{ platform: 'linux', env: {}, exec: () => ({ ok: true, stdout: '', stderr: '' }) },
			),
		).toMatchObject({ ok: false, reason: 'invalid-static-env' });
	});

	it('macOS：注册写 0600 plist 并 bootstrap，注销 bootout 并删 plist，状态以系统回读为准', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-home-');
		const calls: string[] = [];
		let loaded = false;
		const exec = (cmd: string, args: string[]) => {
			calls.push(`${cmd} ${args.join(' ')}`);
			if (cmd === 'launchctl' && args[0] === 'bootstrap') loaded = true;
			if (cmd === 'launchctl' && args[0] === 'bootout') loaded = false;
			if (cmd === 'launchctl' && args[0] === 'print')
				return { ok: loaded, stdout: '', stderr: '' };
			return { ok: true, stdout: '', stderr: '' };
		};
		const deps = { platform: 'darwin' as const, env: {}, home, uid: 501, exec };
		const task = taskFixture();
		const registered = schedule.registerTask(task, root, deps);
		expect(registered.ok).toBe(true);
		const plistPath = schedule.launchAgentPath('com.zenone.pi-schedule.demo-task', home);
		expect(existsSync(plistPath)).toBe(true);
		expect(statSync(plistPath).mode & 0o777).toBe(0o600);
		expect(schedule.getScheduleStatus(task, deps).state).toBe('registered');
		expect(schedule.readRegistry(root).tasks['demo-task']!.osRegistered).toBe(true);

		expect(schedule.unregisterTask(task, root, deps).ok).toBe(true);
		expect(existsSync(plistPath)).toBe(false);
		expect(schedule.getScheduleStatus(task, deps).state).toBe('unregistered');
		expect(schedule.readRegistry(root).tasks['demo-task']!.osRegistered).toBe(false);
		expect(calls.some((line) => line.startsWith('launchctl bootstrap'))).toBe(true);
		expect(calls.some((line) => line.startsWith('launchctl bootout'))).toBe(true);
	});

	it('Linux：crontab 标记块注册/回读/注销，畸形块拒绝改动', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-home-');
		let crontab = '0 1 * * * /usr/bin/other-job\n';
		const exec = (cmd: string, args: string[], stdin?: string) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: crontab, stderr: '' };
			if (cmd === 'crontab' && args[0] === '-') {
				crontab = stdin ?? '';
				return { ok: true, stdout: '', stderr: '' };
			}
			return { ok: true, stdout: '', stderr: '' };
		};
		const deps = { platform: 'linux' as const, env: {}, home, uid: 501, exec };
		const task = taskFixture();
		expect(schedule.registerTask(task, root, deps).ok).toBe(true);
		expect(crontab).toContain('/usr/bin/other-job');
		expect(crontab).toContain('# BEGIN pi-schedule:demo-task');
		expect(crontab).toContain('0 3 * * *');
		expect(schedule.getScheduleStatus(task, deps).state).toBe('registered');
		// 幂等重注册不重复堆叠
		expect(schedule.registerTask(task, root, deps).ok).toBe(true);
		expect(crontab.split('# BEGIN pi-schedule:demo-task').length).toBe(2);
		expect(schedule.unregisterTask(task, root, deps).ok).toBe(true);
		expect(crontab).toContain('/usr/bin/other-job');
		expect(crontab).not.toContain('pi-schedule:demo-task');

		// 畸形块（只有 BEGIN 没有 END）拒绝改动
		const malformed = '# BEGIN pi-schedule:demo-task\n0 3 * * * echo hi\n';
		const badExec = (cmd: string, args: string[], _stdin?: string) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: malformed, stderr: '' };
			if (cmd === 'crontab' && args[0] === '-') return { ok: true, stdout: '', stderr: '' };
			return { ok: true, stdout: '', stderr: '' };
		};
		expect(schedule.registerTask(task, root, { ...deps, exec: badExec })).toMatchObject({
			ok: false,
			reason: 'cron-block-malformed',
		});
		expect(schedule.getScheduleStatus(task, { ...deps, exec: badExec }).state).toBe('unknown');
	});

	it('Linux：crontab -l 非「no crontab」的退出码 1 视为读失败，不回写覆盖', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-home-');
		let wrote = false;
		const exec = (cmd: string, args: string[]) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: false, status: 1, stdout: '', stderr: 'cannot open spool' };
			if (cmd === 'crontab' && args[0] === '-') {
				wrote = true;
				return { ok: true, stdout: '', stderr: '' };
			}
			return { ok: true, stdout: '', stderr: '' };
		};
		const deps = { platform: 'linux' as const, env: {}, home, uid: 501, exec };
		expect(schedule.registerTask(taskFixture(), root, deps)).toMatchObject({
			ok: false,
			reason: 'crontab-unreadable',
		});
		expect(wrote).toBe(false);
	});

	it('登记表不可读时注册失败并留痕，不静默成功', () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-home-');
		writeFileSync(join(root, 'registry.json'), '{broken');
		let crontab = '';
		const exec = (cmd: string, args: string[], stdin?: string) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: crontab, stderr: '' };
			if (cmd === 'crontab' && args[0] === '-') {
				crontab = stdin ?? '';
				return { ok: true, stdout: '', stderr: '' };
			}
			return { ok: true, stdout: '', stderr: '' };
		};
		const deps = { platform: 'linux' as const, env: {}, home, uid: 501, exec };
		expect(schedule.registerTask(taskFixture(), root, deps)).toMatchObject({
			ok: false,
			reason: 'registry-unreadable',
		});
		expect(crontab).toContain('# BEGIN pi-schedule:demo-task');
		expect(existsSync(schedule.paths(root).events)).toBe(true);
	});

	it('不支持的平台与无效规格拒绝注册', () => {
		const root = tempDir();
		expect(
			schedule.registerTask(taskFixture(), root, { platform: 'win32', env: {} }),
		).toMatchObject({ ok: false, reason: 'unsupported-platform' });
		expect(
			schedule.registerTask(
				taskFixture({ spec: { kind: 'window', start: '03:00', end: '03:00' } }),
				root,
				{ platform: 'linux', env: {}, exec: () => ({ ok: true, stdout: '', stderr: '' }) },
			),
		).toMatchObject({ ok: false, reason: 'invalid-spec' });
	});
});

describe('pi-schedule 可副本化（双实例）', () => {
	it('两个独立模块实例之间没有进程级缓存，一切以磁盘为准', async () => {
		const root = tempDir();
		const url = pathToFileURL(join(process.cwd(), 'extensions/meta/pi-schedule/api.js')).href;
		const [first, second] = (await Promise.all([
			import(`${url}?copy=1`),
			import(`${url}?copy=2`),
		])) as [typeof schedule, typeof schedule];
		expect(first).not.toBe(second);
		expect(first.setTaskGate('shared-task', false, root).ok).toBe(true);
		expect(second.checkScheduleGate('shared-task', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-disabled',
		});
	});
});

describe('pi-schedule 控制态 v2：规则真相源与闹钟式单次跳过', () => {
	it('向后兼容读取旧版 v1 控制态（无 rules/skipUntil）', () => {
		const root = tempDir();
		schedule.writePrivateFile(
			schedule.paths(root).config,
			JSON.stringify({ version: 1, global: false, tasks: { 'demo-task': true } }),
		);
		const gate = schedule.readGate(root);
		expect(gate.readable).toBe(true);
		expect(gate.global).toBe(false);
		expect(gate.tasks['demo-task']).toBe(true);
		expect(gate.skipUntil).toEqual({});
		expect(gate.rules).toEqual({});
		expect(schedule.checkScheduleGate('other', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-disabled',
		});
	});

	it('单次跳过：截止前拦截并回报 until，到期自动恢复，且不修改控制态文件', () => {
		const root = tempDir();
		const until = '2026-12-30T06:00:00.000Z';
		expect(schedule.setTaskSkipUntil('demo-task', until, root).ok).toBe(true);
		const before = readFileSync(schedule.paths(root).config, 'utf8');
		expect(
			schedule.checkScheduleGate('demo-task', root, { now: '2026-12-30T03:00:00.000Z' }),
		).toEqual({
			allowed: false,
			reason: 'schedule-skipped-once',
			until,
		});
		// 到期自动恢复（只读比对，不改盘）
		expect(
			schedule.checkScheduleGate('demo-task', root, { now: '2026-12-30T06:00:00.000Z' }),
		).toEqual({ allowed: true, reason: 'ok' });
		expect(readFileSync(schedule.paths(root).config, 'utf8')).toBe(before);
		// 其它任务不受影响
		expect(
			schedule.checkScheduleGate('other', root, { now: '2026-12-30T03:00:00.000Z' }),
		).toEqual({ allowed: true, reason: 'ok' });
		// 持续停用优先于单次跳过
		schedule.setTaskGate('demo-task', false, root);
		expect(
			schedule.checkScheduleGate('demo-task', root, { now: '2026-12-30T03:00:00.000Z' }),
		).toEqual({ allowed: false, reason: 'schedule-gate-disabled' });
	});

	it('生效规则：持久化优先、默认回退、allowedSpecKinds 限制与非法拒绝', () => {
		const root = tempDir();
		const registration = {
			defaultSpec: {
				kind: 'window' as const,
				start: '03:00',
				end: '06:00',
				intervalMinutes: 60,
			},
			allowedSpecKinds: ['window'],
		};
		expect(schedule.effectiveTaskRule('t', registration, root)).toEqual({
			spec: registration.defaultSpec,
			source: 'default',
			allowedSpecKinds: ['window'],
		});
		const custom = {
			kind: 'window' as const,
			start: '01:00',
			end: '02:00',
			intervalMinutes: 30,
		};
		expect(schedule.setTaskRule('t', custom, root).ok).toBe(true);
		expect(schedule.effectiveTaskRule('t', registration, root)).toEqual({
			spec: custom,
			source: 'persisted',
			allowedSpecKinds: ['window'],
		});
		// 非法规格拒绝不落盘
		expect(
			schedule.setTaskRule('t', { kind: 'window', start: '03:00', end: '03:00' }, root),
		).toEqual({ ok: false, reason: 'invalid-spec' });
		expect(schedule.readTaskRule('t', root)).toEqual(custom);
		// 不在允许形态内 → 回退默认
		expect(schedule.setTaskRule('c', { kind: 'calendar', hour: 7, minute: 0 }, root).ok).toBe(
			true,
		);
		expect(schedule.effectiveTaskRule('c', registration, root).source).toBe('default');
		// 恢复默认
		expect(schedule.clearTaskRule('t', root).ok).toBe(true);
		expect(schedule.readTaskRule('t', root)).toBeUndefined();
	});

	it('修改执行规则自动清除未到期的单次跳过', () => {
		const root = tempDir();
		const until = '2026-12-30T06:00:00.000Z';
		schedule.setTaskSkipUntil('t', until, root);
		const next = { kind: 'window' as const, start: '01:00', end: '02:00', intervalMinutes: 60 };
		const saved = schedule.setTaskRule('t', next, root);
		expect(saved.ok).toBe(true);
		expect(saved.clearedSkip).toBe(true);
		expect(schedule.readGate(root).skipUntil).toEqual({});
		expect(schedule.checkScheduleGate('t', root, { now: '2026-12-30T03:00:00.000Z' })).toEqual({
			allowed: true,
			reason: 'ok',
		});
		// 恢复默认同样清除未到期跳过
		schedule.setTaskSkipUntil('t', until, root);
		const cleared = schedule.clearTaskRule('t', root);
		expect(cleared.clearedSkip).toBe(true);
		expect(schedule.readGate(root).skipUntil).toEqual({});
	});

	it('损坏的 skipUntil / rules 使控制态 fail-closed', () => {
		const root = tempDir();
		schedule.writePrivateFile(
			schedule.paths(root).config,
			JSON.stringify({
				version: 2,
				global: true,
				tasks: {},
				skipUntil: { t: 'not-a-date' },
				rules: {},
			}),
		);
		expect(schedule.readGate(root).readable).toBe(false);
		expect(schedule.checkScheduleGate('t', root)).toEqual({
			allowed: false,
			reason: 'schedule-gate-unreadable',
		});
	});
});

describe('pi-schedule 周期原语（本机时区 = UTC 基线）', () => {
	it('window 窗口边界 / 跨午夜 / isInWindow / windowKeyFor', () => {
		const spec = {
			kind: 'window' as const,
			start: '03:00',
			end: '06:00',
			intervalMinutes: 60,
		};
		const inside = new Date('2026-12-30T04:00:00.000Z');
		expect(schedule.windowBounds(spec, inside)).toMatchObject({ inWindow: true });
		expect(schedule.isInWindow(spec, inside)).toBe(true);
		expect(schedule.isInWindow(spec, new Date('2026-12-30T02:00:00.000Z'))).toBe(false);
		expect(schedule.windowKeyFor(spec, inside)).toBe('2026-12-30:03:00-06:00');

		const cross = {
			kind: 'window' as const,
			start: '23:30',
			end: '01:00',
			intervalMinutes: 60,
		};
		const late = new Date('2026-12-29T23:40:00.000Z');
		const early = new Date('2026-12-30T00:30:00.000Z');
		expect(schedule.windowBounds(cross, late)).toMatchObject({ inWindow: true });
		expect(schedule.windowBounds(cross, early)).toMatchObject({ inWindow: true });
		expect(schedule.windowKeyFor(cross, early)).toBe('2026-12-29:23:30-01:00');
		expect(schedule.windowKeyFor(cross, late)).toBe('2026-12-29:23:30-01:00');
		expect(schedule.isInWindow(cross, new Date('2026-12-30T12:00:00.000Z'))).toBe(false);
	});

	it('nextTriggerDate 返回下一次触发时刻（window 与 calendar）', () => {
		const spec = {
			kind: 'window' as const,
			start: '03:00',
			end: '06:00',
			intervalMinutes: 60,
		};
		expect(
			schedule.nextTriggerDate(spec, new Date('2026-12-30T03:30:00.000Z'))?.toISOString(),
		).toBe('2026-12-30T04:00:00.000Z');
		expect(
			schedule.nextTriggerDate(spec, new Date('2026-12-30T06:00:00.000Z'))?.toISOString(),
		).toBe('2026-12-31T03:00:00.000Z');
		const weekly = { kind: 'calendar' as const, hour: 18, minute: 0, weekday: 5 };
		expect(
			schedule.nextTriggerDate(weekly, new Date('2026-12-30T00:00:00.000Z'))?.toISOString(),
		).toBe('2027-01-01T18:00:00.000Z');
	});

	it('computeSkipUntil：窗口跳过至窗口结束（当前/即将），calendar 跳过单次槽位', () => {
		const spec = {
			kind: 'window' as const,
			start: '03:00',
			end: '06:00',
			intervalMinutes: 60,
		};
		// 窗口内 → 跳过本次剩余触发点，截止至本窗口结束
		expect(schedule.computeSkipUntil(spec, new Date('2026-12-30T03:30:00.000Z'))).toBe(
			'2026-12-30T06:00:00.000Z',
		);
		// 窗口外（即将到来）→ 跳过即将到来的整个窗口
		expect(schedule.computeSkipUntil(spec, new Date('2026-12-30T01:00:00.000Z'))).toBe(
			'2026-12-30T06:00:00.000Z',
		);
		// 窗口已过 → 跳过下一个窗口
		expect(schedule.computeSkipUntil(spec, new Date('2026-12-30T07:00:00.000Z'))).toBe(
			'2026-12-31T06:00:00.000Z',
		);
		// 跨午夜窗口内（凌晨）→ 截止到当天结束
		const cross = {
			kind: 'window' as const,
			start: '23:30',
			end: '01:00',
			intervalMinutes: 60,
		};
		expect(schedule.computeSkipUntil(cross, new Date('2026-12-30T00:30:00.000Z'))).toBe(
			'2026-12-30T01:00:00.000Z',
		);
		// calendar → 下一次槽位 +1 分钟
		const cal = { kind: 'calendar' as const, hour: 18, minute: 0 };
		expect(schedule.computeSkipUntil(cal, new Date('2026-12-30T10:00:00.000Z'))).toBe(
			'2026-12-30T18:01:00.000Z',
		);
	});
});

describe('pi-schedule 旧版 OS 调度清理原语', () => {
	it('Linux 清理旧 cron 标记块并保留其它条目；畸形块拒绝改动', () => {
		let crontab = '# 用户条目\n# BEGIN legacy-block\n0 3 * * * x\n# END legacy-block\n';
		const exec = (cmd: string, args: string[], stdin?: string) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: crontab, stderr: '' };
			if (cmd === 'crontab' && args[0] === '-') {
				crontab = stdin ?? '';
				return { ok: true, stdout: '', stderr: '' };
			}
			return { ok: true, stdout: '', stderr: '' };
		};
		const legacy = {
			cronBlocks: [{ begin: '# BEGIN legacy-block', end: '# END legacy-block' }],
		};
		const res = schedule.cleanupLegacyOsSchedule(legacy, {
			platform: 'linux',
			env: {},
			exec,
		});
		expect(res).toMatchObject({ ok: true, reason: 'removed' });
		expect(res.removed).toEqual(['legacy-cron-block:# BEGIN legacy-block']);
		expect(crontab).toContain('# 用户条目');
		expect(crontab).not.toContain('legacy-block');
		// 再清理一次：absent
		expect(
			schedule.cleanupLegacyOsSchedule(legacy, { platform: 'linux', env: {}, exec }),
		).toMatchObject({ ok: true, reason: 'absent' });

		// 畸形块拒绝改动
		const malformed = '# BEGIN legacy-block\n0 3 * * * x\n';
		const badExec = (cmd: string, args: string[]) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: malformed, stderr: '' };
			return { ok: true, stdout: '', stderr: '' };
		};
		expect(
			schedule.cleanupLegacyOsSchedule(legacy, {
				platform: 'linux',
				env: {},
				exec: badExec,
			}),
		).toMatchObject({ ok: false, reason: 'legacy-cron-block-malformed' });
	});

	it('macOS 清理旧 label plist：先 bootout 再删除，不存在的忽略', () => {
		const home = tempDir('pi-schedule-legacy-home-');
		const label = 'com.zenone.pi-legacy.nightly';
		const plistPath = schedule.launchAgentPath(label, home);
		schedule.writePrivateFile(plistPath, '<plist/>');
		const calls: string[] = [];
		const loaded = new Set([label]);
		const exec = (cmd: string, args: string[]) => {
			calls.push(`${cmd} ${args.join(' ')}`);
			if (cmd === 'launchctl' && args[0] === 'bootout')
				loaded.delete(args[1]!.split('/').pop()!);
			if (cmd === 'launchctl' && args[0] === 'print')
				return {
					ok: loaded.has(args[1]!.split('/').pop()!),
					stdout: '',
					stderr: '',
				};
			return { ok: true, stdout: '', stderr: '' };
		};
		const res = schedule.cleanupLegacyOsSchedule(
			{ labels: [label, 'com.zenone.pi-legacy.missing'] },
			{ platform: 'darwin', env: {}, home, uid: 501, exec },
		);
		expect(res).toMatchObject({ ok: true, reason: 'removed' });
		expect(res.removed).toEqual([`legacy-label:${label}`]);
		expect(existsSync(plistPath)).toBe(false);
		expect(calls.some((line) => line.startsWith('launchctl bootout'))).toBe(true);
	});
});

describe('pi-schedule 运行历史（20 条）与健康诊断', () => {
	const seedTask = (root: string) =>
		schedule.upsertTask(
			{
				taskId: 'history-task',
				plugin: 'demo',
				label: '历史任务',
				description: '',
				spec: { kind: 'window', start: '03:00', end: '06:00', intervalMinutes: 60 },
				envNames: [],
				osLabel: schedule.defaultOsLabel('history-task'),
				entry: { command: ['/usr/bin/node', '/tmp/x.mjs'] },
			},
			root,
		);

	it('按任务独立落盘、倒序保留最近 20 条，自动/手动来源与摘要清洗', () => {
		const root = tempDir();
		seedTask(root);
		for (let i = 0; i < 25; i += 1) {
			expect(
				schedule.recordTaskRun(
					'history-task',
					{
						at: `2026-12-${String(i + 1).padStart(2, '0')}T03:00:00.000Z`,
						trigger: i % 2 === 0 ? 'scheduled' : 'manual',
						status: i === 24 ? 'failed' : 'ok',
						reason: 'ok',
						durationMs: i,
						summary: `项目 ${i}\n材料 ${i} 条   →   候选 1`,
					},
					root,
				),
			).toMatchObject({ ok: true });
		}
		const history = schedule.readTaskHistory('history-task', root);
		expect(history.entries).toHaveLength(20);
		// 倒序：最新在前
		expect(history.entries[0]!.at).toBe('2026-12-25T03:00:00.000Z');
		expect(history.entries[0]!.status).toBe('failed');
		expect(history.entries[0]!.trigger).toBe('scheduled');
		// 倒数第二条是 i=23（manual）
		expect(history.entries[1]!.trigger).toBe('manual');
		// 摘要换行被清洗为单行且限长
		const summary = history.entries[0]!.summary!;
		expect(summary).not.toContain('\n');
		expect(summary.length).toBeLessThanOrEqual(schedule.SUMMARY_MAX);
		expect(summary).toContain('→');
		// 历史文件 0600 且与控制态/登记表分离
		expect(schedule.historyPath('history-task', root)).not.toBe(schedule.paths(root).config);
		expect(schedule.historyPath('history-task', root)).not.toBe(schedule.paths(root).registry);
	});

	it('历史文件损坏不影响总控门、规则与其他任务', () => {
		const root = tempDir();
		seedTask(root);
		schedule.writePrivateFile(
			schedule.historyPath('history-task', root),
			'{broken line\nnot-json\n',
		);
		expect(schedule.checkScheduleGate('history-task', root)).toEqual({
			allowed: true,
			reason: 'ok',
		});
		expect(
			schedule.setTaskRule(
				'history-task',
				{ kind: 'window', start: '01:00', end: '02:00' },
				root,
			).ok,
		).toBe(true);
		expect(schedule.readTaskHistory('history-task', root).entries).toEqual([]);
		// 追加仍可用
		expect(
			schedule.recordTaskRun('history-task', { status: 'ok', reason: 'ok' }, root),
		).toMatchObject({ ok: true });
		expect(schedule.readTaskHistory('history-task', root).entries).toHaveLength(1);
	});

	it('摘要清洗：空串丢弃、超长截断', () => {
		expect(schedule.sanitizeSummary('   \n  ')).toBeUndefined();
		const long = schedule.sanitizeSummary('a'.repeat(200));
		expect(long).toHaveLength(schedule.SUMMARY_MAX);
		expect(long!.endsWith('…')).toBe(true);
	});

	it('公共原因码中文映射：插件原因优先、公共码翻译、未知安全回退', () => {
		expect(schedule.describeScheduleReason('schedule-skipped-once')).toBe('已设置单次跳过');
		expect(schedule.describeScheduleReason('env-file-insecure')).toBe('私有调度凭证权限过宽');
		expect(schedule.describeScheduleReason('custom-code', '插件自定义说明')).toBe(
			'插件自定义说明',
		);
		expect(schedule.describeScheduleReason('some-unknown-code')).toBe('some-unknown-code');
		expect(schedule.describeScheduleReason('')).toBe('无原因说明');
	});

	it('健康诊断：规则与 OS 不同步、凭证异常、连续失败与门状态', () => {
		const root = tempDir();
		schedule.upsertTask(
			{
				taskId: 'health-task',
				plugin: 'demo',
				label: '体检任务',
				description: '',
				spec: { kind: 'window', start: '03:00', end: '06:00', intervalMinutes: 60 },
				envNames: ['DEMO_SECRET'],
				osLabel: schedule.defaultOsLabel('health-task'),
				entry: { command: ['/usr/bin/node', '/tmp/x.mjs'] },
				osRegistered: true,
			},
			root,
		);
		// 持久化规则与登记表 spec 不同 → 规则未同步异常
		schedule.setTaskRule('health-task', { kind: 'window', start: '01:00', end: '02:00' }, root);
		schedule.recordTaskRun('health-task', { status: 'failed', reason: 'timeout' }, root);
		schedule.recordTaskRun('health-task', { status: 'failed', reason: 'timeout' }, root);
		schedule.recordTaskRun('health-task', { status: 'ok', reason: 'ok' }, root);
		schedule.recordTaskRun('health-task', { status: 'failed', reason: 'timeout' }, root);

		const registration = {
			defaultSpec: {
				kind: 'window' as const,
				start: '03:00',
				end: '06:00',
				intervalMinutes: 60,
			},
			allowedSpecKinds: ['window'],
			envNames: ['DEMO_SECRET'],
		};
		const health = schedule.collectTaskHealth('health-task', registration, {
			root,
			env: {},
			osState: 'unregistered',
		});
		const codes = health.anomalies.map((a) => a.code);
		expect(codes).toContain('rule-out-of-sync');
		expect(codes).toContain('env-not-ready');
		expect(health.consecutiveFailures).toBe(1);
		expect(health.ruleSynced).toBe(false);
		expect(health.gateState).toBe('enabled');
		expect(health.anomalyCount).toBe(health.anomalies.length);

		// 单次跳过 → gateState=skipped-once
		schedule.setTaskSkipUntil('health-task', '2099-01-01T00:00:00.000Z', root);
		expect(
			schedule.collectTaskHealth('health-task', registration, { root, env: {} }).gateState,
		).toBe('skipped-once');
		// 持续停用 → task-disabled
		schedule.setTaskGate('health-task', false, root);
		expect(
			schedule.collectTaskHealth('health-task', registration, { root, env: {} }).gateState,
		).toBe('task-disabled');
		// 总闸关闭 → gate-disabled
		schedule.setTaskGate('health-task', true, root);
		schedule.setGlobalGate(false, root);
		expect(
			schedule.collectTaskHealth('health-task', registration, { root, env: {} }).gateState,
		).toBe('gate-disabled');

		// 异常汇总
		expect(schedule.summarizeAnomalies([health, health])).toBe(health.anomalyCount * 2);
	});
});
