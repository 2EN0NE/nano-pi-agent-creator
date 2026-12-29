#!/usr/bin/env node
/**
 * 票 23 / ADR-0168 D12：重置 pi-model-router 当前用户态（可审计归档）。
 *
 * 做：归档并移走 decisions；备份并删除用户级 config.json、model-profiles.json、
 * runtime/state.json、runtime/router-opted-in.json；保留 Pi 的 models.json / auth.json。
 * 不清：logs、cache、reliability 等其它运行态文件；不触碰任何其它扩展数据。
 *
 * 用法：
 *   node scripts/reset-pi-model-router-user-state.mjs [--dry-run]
 * 环境变量：PI_CODING_AGENT_DIR（默认 ~/.pi/agent）
 */
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dryRun = process.argv.includes('--dry-run');
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
const dataDir = join(agentDir, 'extensions-data', 'pi-model-router');
const runtimeDir = join(dataDir, 'runtime');
const stamp = new Date()
	.toISOString()
	.replaceAll(':', '-')
	.replace(/\.\d+Z$/, 'Z');
const archiveRoot = join(runtimeDir, 'archive', `${stamp}-reset`);

function moveOrCopy(from, to) {
	if (!existsSync(from)) return false;
	if (dryRun) {
		console.log(`[dry-run] ${from} → ${to}`);
		return true;
	}
	mkdirSync(join(to, '..'), { recursive: true });
	renameSync(from, to);
	return true;
}

console.log(`pi-model-router 用户态重置${dryRun ? '（dry-run，不修改文件）' : ''}`);
console.log(`agent 目录：${agentDir}`);
if (!existsSync(dataDir)) {
	console.log('没有找到 extensions-data/pi-model-router，无需重置。');
	process.exit(0);
}

const actions = [];
for (const name of ['config.json', 'model-profiles.json']) {
	const source = join(dataDir, name);
	if (moveOrCopy(source, join(archiveRoot, `${name}.bak`))) actions.push(`归档并移除 ${name}`);
}
for (const name of ['state.json', 'router-opted-in.json']) {
	const source = join(runtimeDir, name);
	if (moveOrCopy(source, join(archiveRoot, `${name}.bak`)))
		actions.push(`归档并移除 runtime/${name}`);
}

const decisionsDir = join(runtimeDir, 'decisions');
if (existsSync(decisionsDir)) {
	// 整目录搬进归档（单次 rename）：逐文件挑 `*.jsonl` 再 `rm -rf` 会把非 `.jsonl` 的
	// 分片/子目录静默删掉，而这脚本的承诺是「可审计归档」。
	const entries = readdirSync(decisionsDir);
	if (moveOrCopy(decisionsDir, join(archiveRoot, 'decisions'))) {
		actions.push(`归档并移除 decisions/（${entries.length} 个条目）`);
	}
}

if (actions.length === 0) {
	console.log('当前已是干净状态（没有可重置的配置/档案/运行态标记/决策记录）。');
} else {
	for (const action of actions) console.log(`- ${action}`);
	if (!dryRun) console.log(`归档位置：${archiveRoot}`);
	console.log('未改动 Pi 的 models.json / auth.json 与其它运行态文件。');
}
