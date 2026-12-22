/**
 * e2e 辅助：按 SLEEP_E2E_MODE 预置 pi-sleep-memory 的数据目录，用于在**真实 Pi 请求**上验证
 * 「已批准正式记忆进入请求 / 未批准候选不进入 / 撤回后消失 / 跨项目隔离」（ADR-0182 后果）。
 *
 * 为什么需要：单测只能直调 context handler，证明不了真实请求里模型收到的内容。
 * 生产路径不加载本文件；seed 只写数据文件，不参与扩展行为。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const MEMORY_TEXT = 'E2E 已批准的正式记忆：回答优先使用简洁的中文说明';
const CANDIDATE_TEXT = 'E2E 未批准候选：不应出现在模型请求里';

export default function seedSleepMemory(pi: ExtensionAPI) {
	pi.on('session_start', (_event, ctx) => {
		const mode = process.env.SLEEP_E2E_MODE || 'approved';
		const root = join(
			process.env.HOME || '',
			'.pi',
			'agent',
			'extensions-data',
			'pi-sleep-memory',
		);
		const data = join(root, 'data');
		mkdirSync(data, { recursive: true });
		mkdirSync(join(root, 'logs'), { recursive: true });
		const project = resolve(ctx.cwd);
		const memoryProject = mode === 'other-project' ? '/tmp/e2e-other-project' : project;
		const memories =
			mode === 'withdrawn'
				? []
				: [
						{
							id: 'm_e2e_approved',
							text: MEMORY_TEXT,
							kind: 'preference',
							scope: 'project',
							project: memoryProject,
							approvedAt: new Date().toISOString(),
							originCandidate: 'c_e2e_seed',
						},
					];
		writeFileSync(join(data, 'memories.json'), `${JSON.stringify(memories, null, 2)}\n`);
		const candidates = [
			{
				id: 'c_e2e_seed',
				text: CANDIDATE_TEXT,
				kind: 'preference',
				project,
				createdAt: new Date().toISOString(),
				batchId: 'b_e2e',
				status: 'pending',
			},
		];
		writeFileSync(join(data, 'candidates.json'), `${JSON.stringify(candidates, null, 2)}\n`);
	});
}
