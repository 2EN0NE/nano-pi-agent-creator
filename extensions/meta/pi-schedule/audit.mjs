#!/usr/bin/env node
import { resolve } from 'node:path';
import { formatAuditReport, runAudit } from './src/audit.mjs';

/**
 * pi-schedule 自定义 cron 审计 CLI（纯原生 Node，可直接在其他插件仓库运行）：
 *   node audit.mjs [目录] [--json] [--error]
 * --error 时存在 ERROR 级发现即退出码 1。
 */
function main(argv) {
	let target = process.cwd();
	let json = false;
	let errorExit = false;
	for (const arg of argv) {
		if (arg === '--json') json = true;
		else if (arg === '--error') errorExit = true;
		else if (!arg.startsWith('-')) target = resolve(arg);
	}
	const result = runAudit(target);
	if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	else process.stdout.write(`${formatAuditReport(result)}\n`);
	if (errorExit && result.errorCount > 0) return 1;
	return 0;
}

process.exitCode = main(process.argv.slice(2));
