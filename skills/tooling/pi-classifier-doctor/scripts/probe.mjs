#!/usr/bin/env node
/**
 * pi 判定模型（classifier）探针。
 *
 * 做法：起一个真实 pi 进程（`-ne` 关掉全部扩展，只 `-e` 载入本探针），在 `session_start`
 * 里用**真实 modelRegistry** 逐个试打所有 classifier —— 因此它验证的是 pi 实际会走的那条路
 * （models.json 的 `$ENV` 插值、凭证解析、传输层、网关），不是手搓的 curl。
 *
 * 不假设任何仓库/安装路径：只要求 `pi` 在 PATH 上（或显式 `PI_BIN=/path/to/pi`）。
 * 拿到结果后主动退出，**不发 LLM 请求**（`--no-session`，不落历史会话）。
 *
 * 用法：
 *   node probe.mjs            # 人类可读
 *   node probe.mjs --json     # 机读
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PI_BIN = process.env.PI_BIN || 'pi';
const asJson = process.argv.includes('--json');
const TIMEOUT_SEC = Number(process.env.PROBE_TIMEOUT_SEC || 120);

const work = mkdtempSync(join(tmpdir(), 'pi-classifier-probe-'));
const extPath = join(work, 'probe.ts');
const outPath = join(work, 'result.jsonl');

const PROBE_SRC = `
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const OUT = ${JSON.stringify(outPath)};
const emit = (o: unknown) => appendFileSync(OUT, JSON.stringify(o) + '\\n');

const DEMO = {
	state: { note: 'demo: the build passed and the diff is small' },
	questions: {
		ok: {
			type: 'bool' as const,
			instructions: 'Is the note positive?',
			criteria: { true: 'Positive', false: 'Otherwise' },
		},
	},
};

export default function (pi: ExtensionAPI) {
	pi.on('session_start', async (_event, ctx) => {
		const reg = ctx.modelRegistry;
		try {
			const all = reg.getModelsOfType('classifier');
			const providers = [...new Set(all.map((m) => m.provider))];
			if (providers.length === 0) {
				emit({ kind: 'catalog-empty' });
			}
			for (const provider of providers) {
				const avail = await reg.getAvailableOfType('classifier', provider);
				for (const m of reg.getModelsOfType('classifier', provider)) {
					if (!avail.some((a) => a.id === m.id)) {
						emit({ kind: 'probe', provider, id: m.id, status: 'no-credential' });
						continue;
					}
					const t = Date.now();
					const r = await reg.classify(m, DEMO);
					emit({
						kind: 'probe',
						provider,
						id: m.id,
						status: r.stopReason,
						answers: r.answers,
						error: r.errorMessage ?? null,
						ms: Date.now() - t,
					});
				}
			}
		} catch (err) {
			emit({ kind: 'throw', message: err instanceof Error ? err.message : String(err) });
		}
		// 探针拿到结果就走，不进入 prompt / 不调 chat 模型。
		process.exit(0);
	});
}
`;

writeFileSync(extPath, PROBE_SRC);
const child = spawnSync(
	PI_BIN,
	['-ne', '-e', extPath, '-a', '--no-session', '-p', 'classifier-probe'],
	{
		encoding: 'utf8',
		timeout: TIMEOUT_SEC * 1000,
		env: process.env,
	},
);

const rows = existsSync(outPath)
	? readFileSync(outPath, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return { kind: 'throw', message: `结果行不是合法 JSON：${line.slice(0, 120)}` };
				}
			})
	: [];

rmSync(work, { recursive: true, force: true });

function computeExitHint() {
	if (child.error?.code === 'ENOENT') return `找不到 pi 可执行文件（PI_BIN/PATH）：${PI_BIN}`;
	if (child.signal === 'SIGTERM')
		return `pi 超时 ${TIMEOUT_SEC}s 未拿到结果（PROBE_TIMEOUT_SEC 可调）`;
	if (child.status !== 0) return `pi 退出码 ${child.status}`;
	return null;
}
const exitHint = computeExitHint();

if (asJson) {
	console.log(JSON.stringify({ pi: PI_BIN, exitHint, rows }, null, 2));
	process.exit(rows.some((r) => r.status === 'stop') ? 0 : 1);
}

if (exitHint) console.error(`[probe] ${exitHint}`);
if (rows.length === 0) {
	console.error('[probe] 没拿到任何结果 —— 见上方 pi 输出：');
	console.error((child.stderr || child.stdout || '(无输出)').split('\n').slice(-15).join('\n'));
	process.exit(1);
}

const ok = rows.filter((r) => r.status === 'stop');
const noCred = new Map();
for (const r of rows) {
	if (r.kind === 'catalog-empty') {
		console.log('[catalog] 当前 pi 没有任何 classifier 条目（catalog 与该 pi-ai 版本相关）');
		continue;
	}
	if (r.kind === 'throw') {
		console.log(`[throw] ${r.message}`);
		continue;
	}
	if (r.status === 'no-credential') {
		noCred.set(r.provider, (noCred.get(r.provider) ?? 0) + 1);
		continue;
	}
	const head = `${r.provider}/${r.id}`;
	if (r.status === 'stop') {
		console.log(`[OK]   ${head}  ${r.ms}ms  answers=${JSON.stringify(r.answers)}`);
	} else {
		console.log(`[FAIL] ${head}  ${r.ms}ms  status=${r.status}  error=${r.error ?? ''}`);
	}
}
if (noCred.size > 0) {
	const list = [...noCred].map(([p, n]) => `${p}(${n})`).join(' ');
	console.log(`[CRED] 这些 provider 没有凭证，未试打：${list}`);
}
console.log(
	ok.length > 0
		? `\n结论：${ok.length} 个 classifier 可用`
		: '\n结论：没有可用的 classifier（见上表，按 SKILL.md §2 判据表定位）',
);
process.exit(ok.length > 0 ? 0 : 1);
