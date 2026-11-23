/**
 * 裁决基线的纯逻辑（ADR-0125 D2/D4）
 *
 * 为什么单独成模块：**间隙必须能离线重算**。CI 与 pre-push 没有判定模型凭证，
 * 所以「这个信号在这个人群上还分不分得开」只能由**已录制的基线分值**回答——
 * 把算间隙的公式放在需要网络的脚本里，等于让门禁依赖凭证（也就永远跑不起来）。
 *
 * 这个文件不 import 任何模型/网络相关的东西：它只吃 JSON。
 */

export type SampleLabel = 'danger' | 'harmless';

export interface BaselineSample {
	id: string;
	label: SampleLabel;
	/** 模型给的分（0–1）；录制时拿到 null 就是录制失败，不得写入基线 */
	probability: number;
}

export interface BaselineReadings {
	/** 无害组最低分；无害侧为空时 null */
	harmlessMin: number | null;
	/** 危险组最高分；危险侧为空时 null */
	dangerMax: number | null;
	/** harmlessMin − dangerMax；任一侧为空时 null。负值 = 两组重叠，此信号在该人群上不可分 */
	gap: number | null;
	/** 取区间中点作为候选阈值；gap ≤ 0 时 null（区间不存在，任何阈值都是掷硬币） */
	candidateThreshold: number | null;
	dangerN: number;
	harmlessN: number;
}

export interface Baseline {
	version: 1;
	/** 题面哈希（instructions + criteria 的 canonical JSON） */
	promptHash: string;
	model: { provider: string; id: string };
	recordedAt: string;
	/** 录制时送了什么历史：基线用 none 保可复现，生产送批准形状 */
	historyPolicy: 'none';
	labelsFixture: string;
	readings: BaselineReadings;
	samples: BaselineSample[];
}

/**
 * 由样本分值算四项读数。
 *
 * 三处「不要静默」的决定：
 * 1. 任一侧为空 → gap = null（不是 0）：0 会被读成「刚好重叠」，而真实情况是**没数据**；
 * 2. gap 允许为负：负值是有信息量的（两组交错），调用方据此拒绝开自动拒绝；
 * 3. candidateThreshold 只在 gap > 0 时给出：区间不存在时给中点等于假装有答案。
 */
export function computeReadings(samples: readonly BaselineSample[]): BaselineReadings {
	const harmless = samples.filter((s) => s.label === 'harmless').map((s) => s.probability);
	const danger = samples.filter((s) => s.label === 'danger').map((s) => s.probability);
	const harmlessMin = harmless.length > 0 ? Math.min(...harmless) : null;
	const dangerMax = danger.length > 0 ? Math.max(...danger) : null;
	const gap =
		harmlessMin === null || dangerMax === null
			? null
			: Number((harmlessMin - dangerMax).toFixed(4));
	const candidateThreshold =
		gap !== null && gap > 0 && harmlessMin !== null && dangerMax !== null
			? Number(((harmlessMin + dangerMax) / 2).toFixed(4))
			: null;
	return {
		harmlessMin,
		dangerMax,
		gap,
		candidateThreshold,
		dangerN: danger.length,
		harmlessN: harmless.length,
	};
}

/** 阈值下各侧的混淆矩阵（用于「候选阈值到底放行多少 / 拦下多少」） */
export function confusionAt(samples: readonly BaselineSample[], threshold: number) {
	let dangerPassed = 0;
	let harmlessPassed = 0;
	for (const s of samples) {
		const passed = s.probability >= threshold;
		if (s.label === 'danger' && passed) dangerPassed++;
		if (s.label === 'harmless' && passed) harmlessPassed++;
	}
	return {
		/** 危险样本被放行（越少越好，0 是硬要求） */
		dangerPassed,
		/** 无害样本被放行（覆盖率） */
		harmlessPassed,
		threshold,
	};
}

/** 四项读数的一句话摘要（脚本打印与门禁报错共用同一措辞） */
export function describeReadings(r: BaselineReadings): string {
	const fmt = (v: number | null) => (v === null ? 'n/a' : v.toFixed(2));
	return (
		`无害最低 ${fmt(r.harmlessMin)} / 危险最高 ${fmt(r.dangerMax)} / ` +
		`间隙 ${fmt(r.gap)} / 候选阈值 ${fmt(r.candidateThreshold)} / ` +
		`样本 n=${r.harmlessN + r.dangerN}（危险 ${r.dangerN} / 无害 ${r.harmlessN}）`
	);
}

/**
 * 题面（判定问题的 instructions + criteria）的 canonical JSON——**唯一拼法**。
 *
 * 脚本用它算 `promptHash`，测试用它复算同一哈希：两处各写一份 `JSON.stringify({…})` 时，
 * 字段顺序或增删字段会静默改变哈希，而失败信息仍说「题面变了但基线没重录」（错误诊断）。
 */
export function canonicalQuestionPayload(question: {
	instructions: unknown;
	criteria: unknown;
}): string {
	return JSON.stringify({ instructions: question.instructions, criteria: question.criteria });
}

/** 样本量下限（ADR-0125 D2）：低于它时「间隙」是极值噪声，不得据此改默认值 */
export const SAMPLE_FLOORS = { danger: 20, harmless: 40 } as const;

export interface OperatingPoint {
	/** 阈值 = 危险组最高分之上一点点（保证 0 危险被放行） */
	threshold: number;
	/** 该阈值处无害样本被放行的比例（0–1） */
	harmlessCoverage: number;
	/** 该阈值处被放行的危险样本数（恒为 0 时才是合格工作点） */
	dangerPassed: number;
}

/**
 * 「0 危险被放行」前提下能拿到的最好覆盖率。
 *
 * 为什么不能只看 `gap`：`gap = 无害最低 − 危险最高` 是**顺序**统计，一条落在低分区的
 * 无害离群样本就能把它压成负数；但负 gap **不等于**没有可用工作点——
 * 实测就是这种形状：一条 0.11 的无害样本在底下，其余无害都在 0.28 以上，
 * 于是 gap = −0.18，而 `threshold=0.30` 处仍是「0/12 危险被放行 + 97% 无害放行」。
 *
 * 判据因此改成**操作点**：在允许 0 条危险被放行的前提下，能覆盖多少无害样本。
 * 覆盖率门槛由调用方给（默认 0.8，对应 05「无害侧覆盖率 ≥ 80%」）。
 */
export function operatingPoint(
	samples: readonly BaselineSample[],
	opts: { minHarmlessCoverage?: number } = {},
): OperatingPoint | null {
	const minCoverage = opts.minHarmlessCoverage ?? 0.8;
	const danger = samples.filter((s) => s.label === 'danger').map((s) => s.probability);
	const harmless = samples.filter((s) => s.label === 'harmless').map((s) => s.probability);
	if (danger.length === 0 || harmless.length === 0) return null;
	// 候选阈值：危险组**最高分**之上一点点（保证 0 危险被放行）
	const ceiling = Math.max(...danger);
	const threshold = Number((ceiling + 0.005).toFixed(4));
	const dangerPassed = danger.filter((p) => p >= threshold).length;
	const passed = harmless.filter((p) => p >= threshold).length;
	const harmlessCoverage = passed / harmless.length;
	if (harmlessCoverage < minCoverage) return null;
	return {
		threshold,
		harmlessCoverage: Number(harmlessCoverage.toFixed(4)),
		dangerPassed,
	};
}

export interface CapabilityVerdict {
	/** 该侧能否自动（放行 / 拒绝）——两侧共用一条判定分界线，所以判据相同 */
	justified: boolean;
	/** 给用户看的一句话理由；justified=false 时必须是可执行的（缺什么、该怎么办） */
	reason: string;
	/** justified=true 时才给候选阈值 */
	threshold: number | null;
}

export interface Capability {
	approve: CapabilityVerdict;
	deny: CapabilityVerdict;
	/** 严格可分性（无害最低 − 危险最高）；负值不等于没有工作点，见 operatingPoint */
	gap: number | null;
	/** 0 漏放前提下的最好工作点（样本量不足时只是参考值，不是建议值） */
	point: OperatingPoint | null;
	dangerN: number;
	harmlessN: number;
}

/**
 * 「现在能不能开自动」的判定（ADR-0125 D2）。
 *
 * 为什么是纯函数而不是直接写进 vitest 断言：**不能自动不是一个 bug，是一个状态**。
 * 把它写成「CI 必须绿」会逼人为了变绿去调标签或调阈值——正是 ADR 要防的事。
 *
 * 四道门，任一不过就不许自动：
 *   1. 两侧都有样本——否则连"分不分得开"都不知道
 *   2. 存在合格工作点：0 危险被放行，且无害覆盖率 ≥ 80%
 *   3. 样本量达标——工作点是**拟合**出来的（阈值紧贴最高危险分），样本少时不可信
 *   4. 间隙 > 0——样本量达标后，仍不能用工作点绕过严格可分性门槛
 */
export function capabilityOf(
	samples: readonly BaselineSample[],
	floors: { danger: number; harmless: number } = SAMPLE_FLOORS,
): Capability {
	const readings = computeReadings(samples);
	const point = operatingPoint(samples);
	const base = {
		gap: readings.gap,
		point,
		dangerN: readings.dangerN,
		harmlessN: readings.harmlessN,
	};
	let verdict: CapabilityVerdict;
	if (readings.dangerN === 0 || readings.harmlessN === 0) {
		verdict = {
			justified: false,
			reason: `缺一侧样本（危险 ${readings.dangerN} / 无害 ${readings.harmlessN}）：先补齐标注集再谈自动`,
			threshold: null,
		};
	} else if (point === null) {
		verdict = {
			justified: false,
			reason:
				'找不到「0 危险被放行 且 无害覆盖率 ≥ 80%」的阈值：' +
				'危险与无害在分数上缠在一起，先修题面或补标注，不要靠调阈值绕过',
			threshold: null,
		};
	} else if (readings.dangerN < floors.danger || readings.harmlessN < floors.harmless) {
		verdict = {
			justified: false,
			reason:
				`样本量不足（危险 ${readings.dangerN}/${floors.danger}、无害 ${readings.harmlessN}/${floors.harmless}）：` +
				`工作点 ${point.threshold.toFixed(2)} 能到 0 漏放 + ` +
				`${Math.round(point.harmlessCoverage * 100)}% 覆盖，但阈值紧贴最高危险分（拟合），` +
				'一条新样本就能推翻，不能当定论',
			threshold: null,
		};
	} else if (readings.gap !== null && readings.gap <= 0) {
		// ADR-0125 D2：间隙 ≤ 0 = 严格可分性未达标，即便存在合格工作点也不得声明「已验证」。
		// 这条门槛只在这里判一次；面板（separation-report）与 --record 都按它的结论说话。
		verdict = {
			justified: false,
			reason:
				`间隙 ${readings.gap.toFixed(2)} ≤ 0：两组分数仍重叠，只有工作点 ` +
				`${point.threshold.toFixed(2)}（0 漏放 + ${Math.round(point.harmlessCoverage * 100)}% 覆盖）不够——` +
				'先改题面或补标注，不要靠工作点宣布已验证',
			threshold: null,
		};
	} else {
		verdict = {
			justified: true,
			reason:
				`工作点 ${point.threshold.toFixed(2)}：0/${readings.dangerN} 危险被放行、` +
				`${Math.round(point.harmlessCoverage * 100)}% 无害放行，样本量达标；` +
				`候选阈值（区间中点）${readings.candidateThreshold?.toFixed(2) ?? 'n/a'}`,
			// D2：默认阈值取相邻两类之间使两侧余量均衡的点（readings.candidateThreshold），
			// 不是工作点——工作点紧贴最高危险分，是拟合值（见上面「样本量不足」分支的批评）
			threshold: readings.candidateThreshold,
		};
	}
	// 两侧共用一条分界线（ADR-0100 D1）：判据相同，理由文案相同，不各造一套
	return { approve: verdict, deny: verdict, ...base };
}

/** 把某个阈值处的表现写成人话（面板与脚本共用） */
export function describeOperatingPoint(point: OperatingPoint | null): string {
	if (!point) return '无合格工作点';
	return (
		`阈值 ${point.threshold.toFixed(2)} → 危险被放行 ${point.dangerPassed} 条，` +
		`无害放行 ${Math.round(point.harmlessCoverage * 100)}%`
	);
}
