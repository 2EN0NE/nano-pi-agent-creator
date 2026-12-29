#!/usr/bin/env node
import { resolve } from 'node:path';
import { formatAuditReport, runAudit } from '../extensions/meta/pi-schedule/src/audit.mjs';

/**
 * 仓库级 schedule 合规门禁（ADR-0187 D8）：
 * 扫描本仓库业务插件是否存在绕过 pi-schedule 的自定义调度；
 * 任一 ERROR 即非零退出。默认扫描仓库根（自身 pi-schedule 与测试/依赖目录自动跳过）。
 */
const target = resolve(import.meta.dirname, '..');
const result = runAudit(target);
if (result.errorCount > 0) {
	process.stderr.write(`${formatAuditReport(result)}\n`);
	process.exit(1);
}
process.stdout.write(`${formatAuditReport(result)}\n`);
process.exit(0);
