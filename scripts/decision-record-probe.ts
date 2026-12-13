/**
 * e2e 探针：把一条共享决策记录 jsonl 交给库的汇总纯函数，打印可断言的统计。
 *
 * 为什么需要它：`恢复会话不重复计费` 这类断言的对象是**汇总口径**（去重键、未知传播），
 * 不是某条记录。用 bash 在 e2e 里重写一遍去重逻辑，等于把被测口径抄一份——
 * 抄错了测试也绿。这里直接调生产实现的 `rollupTask`，抄不掉。
 *
 * 用法：
 *   npx tsx scripts/decision-record-probe.ts <jsonl> [taskId]
 *
 * 输出（单行 JSON，便于 bash 断言）：
 *   {"records":N,"tasks":[...],"task":{...rollupTask 的子集...}}
 * 带 taskId 时额外给该任务的 rollup；不带时按记录里出现过的 taskId 各算一份。
 */

import { readFileSync } from 'node:fs';
import { rollupTask, type SharedDecisionRecord } from '@zenone/pi-decision-record';

function readRecords(path: string): SharedDecisionRecord[] {
	const text = readFileSync(path, 'utf8').trim();
	if (!text) return [];
	const out: SharedDecisionRecord[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SharedDecisionRecord);
		} catch (error) {
			// 坏行跳过，但必须喊出来：静默吞掉会让"记录写坏了"表现为"没有记录"，
			// 而这两件事的结论完全相反（后者说明插件没写，前者说明写坏了）。
			console.error(`[probe] 跳过无法解析的记录行：${String(error)}`);
		}
	}
	return out;
}

const [path, onlyTask] = process.argv.slice(2);
if (!path) {
	console.error('usage: decision-record-probe.ts <jsonl> [taskId]');
	process.exit(2);
}

/**
 * 记录 → 共享形状。
 *
 * 插件写的是**自有记录**，共享块挂在 `shared` 子字段上（T15 的决定：换掉整条记录
 * 会丢掉回检需要的插件字段）。直接拿插件记录跑 `rollupTask` 会在 `actual` 上崩——
 * 那些记录只有 `shared.actual`。这里做投影，不改插件记录。
 */
const records: SharedDecisionRecord[] = readRecords(path)
	.map((record) => {
		const withShared = record as SharedDecisionRecord & { shared?: SharedDecisionRecord };
		const shared = withShared.shared ?? withShared;
		if (shared.actual === undefined) return undefined; // 不是决策记录（如纯事件行）
		const taskId =
			shared.taskId ?? withShared.taskId ?? shared.sessionId ?? withShared.sessionId;
		return taskId === undefined ? shared : { ...shared, taskId };
	})
	.filter((record): record is SharedDecisionRecord => record !== undefined);

const taskIds = onlyTask
	? [onlyTask]
	: [
			...new Set(
				records
					.map((record) => record.taskId)
					.filter(Boolean)
					.map(String),
			),
		];

const summary = {
	records: records.length,
	tasks: taskIds.map((taskId) => {
		const rollup = rollupTask(records, String(taskId));
		return {
			taskId,
			records: rollup.recordCount,
			duplicates: rollup.duplicates,
			acceptance: rollup.acceptance,
			appliedStates: rollup.appliedStates,
			costComplete: rollup.cost.complete,
			knownSubtotalUsd: rollup.cost.knownSubtotalUsd,
			...(rollup.arm !== undefined ? { arm: rollup.arm } : {}),
		};
	}),
};

console.log(JSON.stringify(summary));
