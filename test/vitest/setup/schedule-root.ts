/**
 * pi-schedule / pi-sleep-memory 配置根的 vitest 兜底 —— 防止用例读写用户真实数据目录。
 *
 * pi-sleep-memory 的窗口判定与调度入口会读 `@zenone/pi-schedule` 的控制态
 * （`PI_SCHEDULE_HOME`，缺省落到 `~/.pi/agent/extensions-data/pi-schedule`）。
 * 若测试不设隔离根，开发机上真实的 `config.json`（持久化执行规则/单次跳过）会渗进用例。
 *
 * 每个测试（beforeEach）重新分配一个专属临时目录：旧配置迁移会向控制态写单任务开关，
 * 若同一测试文件共用一个根，前一个用例迁移出的「已停用」会渗进后一个用例。
 * 刻意无条件覆盖（不用 `if (!process.env...)`），避免开发者 shell 里导出的真实路径被放行。
 * 需要自建根的用例显式覆盖该变量。
 */
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach } from 'vitest';

process.env.PI_SCHEDULE_HOME = mkdtempSync(join(tmpdir(), 'vitest-pi-schedule-'));

beforeEach(() => {
	process.env.PI_SCHEDULE_HOME = mkdtempSync(join(tmpdir(), 'vitest-pi-schedule-'));
});
