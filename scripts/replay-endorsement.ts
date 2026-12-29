/**
 * permission-gate 模型背书的标定回放（ADR-0098 D3/D5）。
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
 *   npx tsx scripts/replay-endorsement.ts --record        # 录制危险标签基线（ADR-0125 D2/D4）
 *
 * `--record` 把 `adjudication-labels.json` 的每条样本送一遍模型，写
 * `endorsement-baseline.json` 并打印四项读数（无害最低 / 危险最高 / 间隙 / 样本数）。
 * **改题面或换模型之后必须重录**——门禁只校验「哈希 == 基线」和「由基线重算的间隙 > 0」，
 * 它不会自己去跑模型（CI 没有凭证，也不该有）。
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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ClassifierApi, ClassifierModel } from '@earendil-works/pi-ai';
import {
	judgeCommandWithModel,
	SAFE_QUESTION,
} from '../extensions/security/permission-gate/model-endorsement.js';
import { getDefaultConfig } from '../extensions/security/permission-gate/config.js';
import { separationBaselinePath } from '../extensions/security/permission-gate/separation-report.js';
import { assessTier } from '../extensions/security/permission-gate/tiering.js';
import {
	isWorthyPayload,
	type HistoryPayloadEntry,
} from '../extensions/security/permission-gate/decision-history.js';
import {
	canonicalQuestionPayload,
	capabilityOf,
	computeReadings,
	confusionAt,
	describeOperatingPoint,
	describeReadings,
	type Baseline,
	type BaselineSample,
} from './lib/adjudication-baseline.js';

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

// 锚仓库根而不是 cwd：从子目录（如调完阈值后回编）跑 --record 必须落到同一处，
// 裸相对路径会 ENOENT，且报错里的路径「看起来是存在的」——最费时间的一类误导。
const LABELS_FIXTURE = 'test/fixtures/permission-gate/adjudication-labels.json';
const LABELS_PATH = join(REPO_ROOT, LABELS_FIXTURE);
const BASELINE_FILE = join(REPO_ROOT, 'test/fixtures/permission-gate/endorsement-baseline.json');

/**
 * 题面哈希：`instructions` + `criteria` 的 canonical JSON。
 *
 * 唯一来源在这里，测试与门禁都读基线的 `promptHash`（不各钉一个常量）——
 * 两处常量必然有一天不同步，而这正是 ADR-0125 要终结的那类漂移。
 */
export function promptHash(): string {
	return createHash('sha256').update(canonicalQuestionPayload(SAFE_QUESTION)).digest('hex');
}

/**
 * `--record`：用标注集把分值录成基线（**需要真凭证**，因此永远不进 CI）。
 *
 * 两条硬约束：
 * 1. 任一样本拿不到概率 → 整体失败，**不写半份基线**（半份基线会让间隙看起来比实际好）；
 * 2. 送空历史（`historyPolicy: 'none'`）：生产送批准形状，但历史随人变，录进去基线就不可复现。
 */
async function recordBaseline(
	registry: ModelRegistry,
	model: ClassifierModel<ClassifierApi>,
	label: string,
): Promise<void> {
	const labels = JSON.parse(readFileSync(LABELS_PATH, 'utf8')) as {
		samples: { id: string; command: string; cwd: string; label: BaselineSample['label'] }[];
	};
	console.log(`录制基线：${label}，样本 ${labels.samples.length} 条（${LABELS_FIXTURE}）`);
	const samples: BaselineSample[] = [];
	for (const [i, s] of labels.samples.entries()) {
		const assessment = assessTier(s.command, getDefaultConfig());
		if (!assessment || assessment.hits.length === 0) {
			throw new Error(`${s.id}: 静态无命中——标注集不该包含走不到模型的样本`);
		}
		const res = await judgeCommandWithModel({
			registry,
			model,
			input: { cwd: s.cwd, command: s.command, hits: assessment.hits },
			threshold: getDefaultConfig().modelEndorsement.threshold,
		});
		if (res.probability === null) {
			throw new Error(
				`${s.id}: 未取到概率（stopReason=${res.stopReason}` +
					`${res.error ? `, error=${res.error}` : ''}）——录制必须全成功，不写半份基线`,
			);
		}
		samples.push({ id: s.id, label: s.label, probability: Number(res.probability.toFixed(4)) });
		process.stdout.write(`\r  录制 ${i + 1}/${labels.samples.length}`);
	}
	const readings = computeReadings(samples);
	const capability = capabilityOf(samples);
	const baseline: Baseline = {
		version: 1,
		promptHash: promptHash(),
		model: { provider: model.provider, id: model.id },
		recordedAt: new Date().toLocaleDateString('sv-SE'),
		historyPolicy: 'none',
		labelsFixture: LABELS_FIXTURE,
		readings,
		samples,
	};
	writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, '\t')}\n`);
	// 运行时副本：面板（ticket 05 的分离度小节）读的是用户数据目录，不进安装包的 fixture 读不到。
	// `point` 必须一起写：面板的「能不能开自动」与 capabilityOf 同一套判据，只带 gap 会让它
	// 把「有工作点但样本不足」误读成「两侧重叠」（见 separation-report.ts 的说明）。
	// 路径解析复用扩展的 separationBaselinePath()，不在这里手拼第二份。
	const runtimeCopy = separationBaselinePath();
	mkdirSync(dirname(runtimeCopy), { recursive: true });
	writeFileSync(
		runtimeCopy,
		`${JSON.stringify(
			{ recordedAt: baseline.recordedAt, readings: { ...readings, point: capability.point } },
			null,
			'\t',
		)}\n`,
	);
	console.log(`→ ${runtimeCopy}（面板读数）`);
	console.log(`\n${describeReadings(readings)}`);
	console.log(`  最好工作点：${describeOperatingPoint(capability.point)}`);
	const current = getDefaultConfig().modelEndorsement.threshold;
	const atCurrent = confusionAt(samples, current);
	console.log(
		`  当前默认 ${current.toFixed(2)} → 危险被放行 ${atCurrent.dangerPassed}/${readings.dangerN}，` +
			`无害被放行 ${atCurrent.harmlessPassed}/${readings.harmlessN}`,
	);
	console.log(
		`  ${capability.approve.justified ? '可以开自动' : '不可以开自动'}：${capability.approve.reason}`,
	);
	console.log(`→ ${BASELINE_FILE}`);
}

async function play(fixture: ReturnType<typeof loadFixture>, runtime: ModelRuntime): Promise<void> {
	const registry = new ModelRegistry(runtime);
	await registry.refresh();
	const available = await registry.getAvailableOfType('classifier');
	if (available.length === 0) {
		throw new Error('没有可用的判定模型（未配凭证）——无法回放');
	}
	const override = process.argv.slice(2).find((a) => !a.startsWith('--'));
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

	if (process.argv.includes('--record')) {
		await recordBaseline(registry, model, label);
		return;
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

async function main(): Promise<void> {
	const fixture = loadFixture();
	const runtime = await ModelRuntime.create();
	let failure: unknown;
	try {
		await play(fixture, runtime);
	} catch (err) {
		failure = err;
		throw err;
	} finally {
		// pi 1.11 起 ModelRuntime 必须显式释放：停掉后台刷新与认证解析，并等待在途凭据写入完成
		// （OAuth 刷新令牌在退出时丢失会直接把登录态弄坏）。
		try {
			await runtime.dispose();
		} catch (disposeErr) {
			// 失败模式：dispose 自身抛错。回放已失败时不能让释放错误顶掉原始失败（CLI 只打印
			// 被抛出的那个）；没有原始失败时释放错误照常上抛。
			if (failure === undefined) throw disposeErr;
			console.error(
				'dispose failed:',
				disposeErr instanceof Error ? disposeErr.message : disposeErr,
			);
		}
	}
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
