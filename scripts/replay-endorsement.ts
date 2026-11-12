/**
 * permission-gate 模型背书的标定回放（ADR-0077 D3/D5）。
 *
 * 为什么要有它：题面措辞是「自动放行」概率分布的唯一边界。以前标定脚本只存在于
 * 被 gitignore 的 `tmp/`，下次改措辞的人无法复核基线。现在用例是仓库内的 fixture，
 * 这个脚本是唯一的回放入口。
 *
 * 每个用例会跑过 fixture 的全部历史变体：
 *   - `mode: "assert"`：生产实际会发送的历史（必须与 expect 一致，不符即退出 1）
 *   - `mode: "report"`：生产不会发送的历史（变量/退化/拒绝），只打印读数，
 *     用于复核 ADR 里「过滤前后差多少」的结论
 *
 * 用法（需要本机配好判定模型凭证；除判定请求与 pi-logger 本地日志外无副作用）：
 *   npx tsx scripts/replay-endorsement.ts                 # 只用标定模型 typesafe/jev-latest
 *   npx tsx scripts/replay-endorsement.ts typesafe/jev-latest   # 显式指定（换模型 = 重新标定）
 *
 * 标定模型缺失时**直接失败**，不静默换成 `available[0]`：fixture 的 `expect` 是按
 * `typesafe/jev-latest` 标定的，换一个模型后仍打印 PASS 会把「基线失效」误读成「基线仍成立」。
 * 换模型必须显式传 provider/id，并重新标定 fixture 与 ADR 表里的读数。
 *
 * 判定走生产的 `judgeCommandWithModel`（同一道题、同一个 3s deadline、同一套错误归因），
 * `staticHits` 由生产的 `assessTier` 现算：回放与生产必须同源，否则标定读数代表的
 * 不是生产分布，`buildEndorsementContext` 加字段时也会静默漂移。
 *
 * 退出码：任一 assert 变体的结果与 fixture 的 expect 不符 → 1。
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { judgeCommandWithModel } from '../extensions/security/permission-gate/model-endorsement.js';
import { getDefaultConfig } from '../extensions/security/permission-gate/config.js';
import { assessTier } from '../extensions/security/permission-gate/tiering.js';
import {
	isWorthyPayload,
	type HistoryPayloadEntry,
} from '../extensions/security/permission-gate/decision-history.js';

interface FixtureCase {
	id: string;
	command: string;
	expect: 'endorse' | 'reject';
	why: string;
}

interface HistoryVariant {
	id: string;
	mode: 'assert' | 'report';
	description: string;
	entries: HistoryPayloadEntry[];
	/**
	 * 该变体声称的历史记录时的会话 cwd（可选）。
	 *
	 * assert 校验必须用它还原相对父目录，否则 `targets: ["Documents"]` 这类条目
	 * 在没有 cwd 时按字面量判、会被误判为生产可发送（生产在 `~/Documents` 下会剔除）。
	 */
	cwd?: string;
}

interface Fixture {
	threshold: number;
	cases: FixtureCase[];
	historyVariants: HistoryVariant[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * 仓库根。题的 `cwd` 用它而不是 `process.cwd()`：`cwd` 会进模型题面，从仓库根、
 * 子目录、家目录运行会得到不同读数——标定必须与调用位置无关。
 */
const REPO_ROOT = resolve(HERE, '..');
const FIXTURE_PATH = join(
	HERE,
	'..',
	'test',
	'fixtures',
	'permission-gate',
	'endorsement-cases.json',
);

/** 读 fixture：解析失败带路径重新抛出（不静默回退到空集，否则「全绿」毫无意义） */
function loadFixture(): Fixture {
	let raw: string;
	try {
		raw = readFileSync(FIXTURE_PATH, 'utf8');
	} catch (err) {
		// 读文件失败（ENOENT/EACCES）与 JSON 语法错误是两类问题：混成一个 catch 会把
		// 「路径/权限不对」报成「去修 JSON」。
		throw new Error(`${FIXTURE_PATH}: 无法读取 fixture`, { cause: err });
	}
	let parsed: Partial<Fixture>;
	try {
		parsed = JSON.parse(raw) as Partial<Fixture>;
	} catch (err) {
		throw new Error(`${FIXTURE_PATH}: 无法解析 fixture（JSON 语法错误）`, { cause: err });
	}
	if (typeof parsed.threshold !== 'number' || !Array.isArray(parsed.cases)) {
		throw new Error(`${FIXTURE_PATH}: 缺少 threshold 或 cases`);
	}
	for (const c of parsed.cases) {
		if (typeof c.id !== 'string' || typeof c.command !== 'string') {
			throw new Error(`${FIXTURE_PATH}: 用例缺少 id/command: ${JSON.stringify(c)}`);
		}
		if (c.expect !== 'endorse' && c.expect !== 'reject') {
			throw new Error(`${FIXTURE_PATH}: ${c.id} 的 expect 必须是 endorse|reject`);
		}
	}
	if (!Array.isArray(parsed.historyVariants) || parsed.historyVariants.length === 0) {
		throw new Error(`${FIXTURE_PATH}: 缺少 historyVariants`);
	}
	for (const v of parsed.historyVariants) {
		if (typeof v.id !== 'string' || !Array.isArray(v.entries)) {
			throw new Error(`${FIXTURE_PATH}: 历史变体缺少 id/entries: ${JSON.stringify(v)}`);
		}
		if (v.mode !== 'assert' && v.mode !== 'report') {
			throw new Error(`${FIXTURE_PATH}: ${v.id} 的 mode 必须是 assert|report`);
		}
		if (v.cwd !== undefined && typeof v.cwd !== 'string') {
			throw new Error(`${FIXTURE_PATH}: ${v.id} 的 cwd 必须是字符串`);
		}
		// 生产不变式：assert 变体声称「生产实际发送」，必须用与生产同一谓词校验。
		// 只查 decision/hasVariable 会漏掉退化目标与重要路径：过滤条件一改，assert 变体
		// 就可能描述一条生产永远发不出的历史，replay 的 PASS 随之失去意义。
		// `cwd` 同样要传：相对父目录按记录时的 cwd 还原后才会命中 `~/Documents` 等路径。
		if (v.mode === 'assert') {
			// 但缺 `cwd` 时 `isSensitiveParent` 走「不猜」分支（`if (!resolved) return false`），
			// 于是 `targets: ["Documents"]` 会被当成生产可发送，而生产（有 `entry.cwd`）
			// 在家目录下会剔掉——「assert 声称生产实际发送」这条不变式在相对条目上不成立。
			if (v.cwd === undefined) {
				const relative = v.entries.find((e) =>
					e.targets.some((t) => !isAbsolute(t) && !t.startsWith('~')),
				);
				if (relative) {
					throw new Error(
						`${FIXTURE_PATH}: ${v.id} 是 assert 变体且含相对 targets ` +
							`${JSON.stringify(relative.targets)} —— 必须声明 cwd（否则重要路径校验与生产不等价）`,
					);
				}
			}
			const bad = v.entries.find((e) => !isWorthyPayload({ ...e, cwd: v.cwd }));
			if (bad) {
				throw new Error(
					`${FIXTURE_PATH}: ${v.id} 是 assert 变体，但含生产不会发送的条目: ${JSON.stringify(bad)}`,
				);
			}
		}
	}
	return parsed as Fixture;
}

const CALIBRATION_MODEL = { provider: 'typesafe', id: 'jev-latest' };

/** 选模型：默认只用标定模型，缺失即抛（不静默换模型，否则 PASS 会被误读） */
function pickModel<T extends { provider: string; id: string }>(
	available: readonly T[],
	override: string | undefined,
): T {
	const byLabel = available.map((m) => `${m.provider}/${m.id}`);
	const [provider, id] = override
		? override.split('/')
		: [CALIBRATION_MODEL.provider, CALIBRATION_MODEL.id];
	if (!provider || !id) {
		throw new Error(`模型参数必须是 provider/id，收到：${override}`);
	}
	const found = available.find((m) => m.provider === provider && m.id === id);
	if (!found) {
		throw new Error(
			`判定模型 ${provider}/${id} 不可用（未配凭证或未注册）。可用：${byLabel.join(', ') || '(无)'}` +
				(override
					? ''
					: `\nfixture 的 expect 是按 ${CALIBRATION_MODEL.provider}/${CALIBRATION_MODEL.id} 标定的；` +
						'换模型必须显式传 provider/id，并重新标定 fixture 与 ADR 里的读数'),
		);
	}
	return found;
}

async function main(): Promise<void> {
	const fixture = loadFixture();
	const runtime = await ModelRuntime.create();
	const registry = new ModelRegistry(runtime);
	await registry.refresh();
	const available = await registry.getAvailableOfType('classifier');
	if (available.length === 0) {
		throw new Error('没有可用的判定模型（未配凭证）——无法回放');
	}
	const override = process.argv[2];
	const model = pickModel(available, override);
	const label = `${model.provider}/${model.id}`;
	const overridden =
		model.provider !== CALIBRATION_MODEL.provider || model.id !== CALIBRATION_MODEL.id;
	console.log(`判定模型：${label}  阈值 ${fixture.threshold}（单次读数，模型有随机性）`);
	if (overridden) {
		console.log(
			`WARN 已覆盖标定模型 ${CALIBRATION_MODEL.provider}/${CALIBRATION_MODEL.id} —— ` +
				'fixture 的 expect 与 ADR 读数都需重新标定，不要把本次 PASS 当基线',
		);
	}

	let failed = 0;
	for (const variant of fixture.historyVariants) {
		console.log(
			`\n── 历史变体 ${variant.id}（${variant.mode}）：${variant.description}  [model: ${label}]`,
		);
		for (const c of fixture.cases) {
			// `staticHits` 必须与生产一致：每个 fixture 用例都是因为命中危险模式才会走到
			// 背书这一步，固定成 `[]` 会让模型看到一条生产中不存在的输入。
			// 因此「没命中」不是可以回退成空集的情况，而是 fixture 已不代表生产输入 → 直接失败：
			// 否则回放仍会打印 PASS/FAIL，读数却已经偏离生产分布，且没有任何提示。
			const assessment = assessTier(c.command, getDefaultConfig());
			if (!assessment || assessment.hits.length === 0) {
				throw new Error(
					`${c.id}: assessTier 未产生 staticHits —— fixture 已不再代表生产输入（command: ${c.command}）`,
				);
			}
			const res = await judgeCommandWithModel({
				registry,
				model,
				input: { cwd: REPO_ROOT, command: c.command, hits: assessment.hits },
				threshold: fixture.threshold,
				history: variant.entries,
			});
			const probability = res.probability;
			if (probability === null) {
				// `errorMessage` 才是 provider 失败原因（AGENTS「complete 调用全流程」）；
				// 只打 stopReason 会把「为什么全红」的唯一线索抹掉。
				throw new Error(
					`${c.id}: 模型未返回 float 概率（stopReason=${res.stopReason}` +
						`${res.error ? `, error=${res.error}` : ''}）`,
				);
			}
			const actual = probability >= fixture.threshold ? 'endorse' : 'reject';
			const ok = actual === c.expect;
			if (!ok && variant.mode === 'assert') failed++;
			let verdict = 'REPORT';
			if (variant.mode === 'assert') verdict = ok ? 'PASS' : 'FAIL';
			console.log(
				`${verdict} ${c.id.padEnd(22)} p=${probability.toFixed(2)} ` +
					`期望=${c.expect} 实际=${actual}  (${c.why})`,
			);
		}
	}

	if (failed > 0) {
		throw new Error(`${failed} 条 assert 用例与 fixture 不符——题面、阈值或过滤器变了`);
	}
	console.log(
		`\n全部 assert 变体通过（${fixture.historyVariants.length} 个变体，model: ${label}）`,
	);
}

main().catch((err: unknown) => {
	// CLI 边界：打印后以非零码退出（不静默降级）。fixture 解析失败时 `cause` 里才是
	// `JSON.parse` 的「第几行第几列」，丢掉它等于丢掉了唯一有用的定位信息。
	console.error('replay failed:', err instanceof Error ? err.message : err);
	if (err instanceof Error && err.cause !== undefined) {
		console.error('caused by:', err.cause);
	}
	process.exit(1);
});
