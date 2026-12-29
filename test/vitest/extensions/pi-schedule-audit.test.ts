import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as audit from '../../../extensions/meta/pi-schedule/src/audit.mjs';

const roots: string[] = [];
function tempDir(prefix = 'pi-schedule-audit-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}
afterEach(() => {
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>) {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(join(full, '..'), { recursive: true });
		writeFileSync(full, content);
	}
}

describe('pi-schedule 自定义 cron 审计引擎（工单 05）', () => {
	it('四类 ERROR：直接 OS 命令 / plist 触发字段 / 第三方 cron 库 / 半接入', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugins/a/src/schedule.ts': [
				"import { execFileSync } from 'node:child_process';",
				"execFileSync('crontab', ['-l']);",
				"execFileSync('launchctl', ['bootstrap', 'gui/501', '/x.plist']);",
				"const p = join(home, 'Library/LaunchAgents', 'x.plist');",
				"const plist = '<key>StartCalendarInterval</key>';",
				"import cron from 'node-cron';",
			].join('\n'),
			'plugins/a/package.json': JSON.stringify({
				name: 'a',
				dependencies: { 'node-schedule': '^4.0.0' },
			}),
			'plugins/b/src/index.ts': [
				"pi.events.on('pi-schedule:discover', (reply) => reply({ taskId: 'b' }));",
				'export default function () {}',
			].join('\n'),
			'plugins/b/package.json': JSON.stringify({ name: 'b' }),
		});
		const result = audit.runAudit(root);
		const rules = result.findings.map((f) => f.rule);
		expect(rules).toContain('os-scheduler-command');
		expect(rules).toContain('os-scheduler-path-or-plist');
		expect(rules).toContain('third-party-cron-library');
		expect(rules).toContain('half-integrated-task');
		expect(result.errorCount).toBeGreaterThanOrEqual(5);
		expect(result.findings.every((f) => f.line > 0)).toBe(true);
		expect(audit.formatAuditReport(result)).toContain('ERROR');
	});

	it('半接入只在缺少 checkScheduleGate/recordTaskRun 时命中；已接入不报', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugins/good/src/index.ts': [
				"pi.events.on('pi-schedule:discover', (reply) => reply({ taskId: 'good' }));",
				"const gate = checkScheduleGate('good');",
				'recordTaskRun("good", { status: "ok" });',
			].join('\n'),
			'plugins/good/package.json': JSON.stringify({ name: 'good' }),
		});
		const ok = audit.runAudit(root);
		expect(ok.findings.map((f) => f.rule)).not.toContain('half-integrated-task');
		expect(ok.errorCount).toBe(0);
	});

	it('两类 WARN：超长周期定时器（≥10 分钟）与 5 段式 cron 字面量；短周期不误报', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugins/c/src/index.ts': [
				'setInterval(() => poll(), 30 * 60 * 1000);',
				"const expr = '0 3 * * *';",
				// 短周期（UI 进度/心跳）不告警
				'setInterval(() => tick(), 1000);',
				'setInterval(() => tick(), 60_000);',
			].join('\n'),
		});
		const result = audit.runAudit(root);
		const rules = result.findings.map((f) => f.rule);
		expect(rules).toContain('long-interval-timer');
		expect(rules).toContain('cron-expression-literal');
		expect(result.errorCount).toBe(0);
		expect(result.warnCount).toBe(2);
		// 短周期 timer 未被报告
		const timerFindings = result.findings.filter((f) => f.rule === 'long-interval-timer');
		expect(timerFindings).toHaveLength(1);
		expect(timerFindings[0]!.snippet).toContain('30 * 60 * 1000');
		expect(timerFindings[0]!.message).toContain('1800000');
	});

	it('带理由的行内豁免放行；空理由豁免不生效仍报错', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugins/d/src/ok.ts': [
				"execFileSync('crontab', ['-l']); // schedule-lint-ignore: 迁移期临时只读探测",
				"const expr = '0 3 * * *'; // schedule-lint-ignore: 仅作为展示样本文本",
			].join('\n'),
			'plugins/d/src/bad.ts': [
				"execFileSync('crontab', ['-l']); // schedule-lint-ignore:   ",
				'setInterval(() => poll(), 7200000); // schedule-lint-ignore:',
			].join('\n'),
		});
		const result = audit.runAudit(root);
		expect(result.findings.every((f) => f.file.includes('bad.ts'))).toBe(true);
		const rules = result.findings.map((f) => f.rule);
		expect(rules).toContain('os-scheduler-command');
		expect(rules).toContain('long-interval-timer');
	});

	it('自动跳过测试文件、node_modules、.git、依赖目录与 pi-schedule 本体', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugins/e/src/a.test.ts': "execFileSync('crontab', ['-l']);",
			'plugins/e/node_modules/evil/index.js': "execFileSync('launchctl', ['x']);",
			'.git/hooks/pre-commit': 'crontab -l\n',
			'extensions/meta/pi-schedule/src/schedule.mjs':
				"execFileSync('crontab', ['-l']); // 本体内部实现，应跳过",
			'plugins/e/src/clean.ts': 'export const clean = 1;\n',
		});
		const result = audit.runAudit(root);
		expect(result.errorCount).toBe(0);
		expect(result.warnCount).toBe(0);
		expect(result.scannedFiles).toBeGreaterThanOrEqual(1);
	});

	it('可扫描外部任意目录；CLI 支持 --json 与 --error 退出码', () => {
		const root = tempDir();
		writeFiles(root, {
			'plugin/src/index.ts': "execFileSync('launchctl', ['bootstrap']);\n",
		});
		const cliPath = join(process.cwd(), 'extensions/meta/pi-schedule/audit.mjs');
		const jsonRun = spawnSync(process.execPath, [cliPath, root, '--json'], {
			encoding: 'utf8',
		});
		expect(jsonRun.status).toBe(0);
		const parsed = JSON.parse(jsonRun.stdout) as { errorCount: number };
		expect(parsed.errorCount).toBeGreaterThanOrEqual(1);

		const errorRun = spawnSync(process.execPath, [cliPath, root, '--error'], {
			encoding: 'utf8',
		});
		expect(errorRun.status).toBe(1);
		expect(errorRun.stdout).toContain('ERROR');
	});
});
