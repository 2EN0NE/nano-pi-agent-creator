/**
 * 分离度报表的数据层（ticket 05 / ADR-0125 D2）。
 *
 * 面板要回答的是「这个阈值现在能不能自动」——所以它只需要读**落盘基线**，
 * 不在 UI 里发模型请求（一次判定 ~300ms，面板每帧都跑不起）。
 *
 * 三种状态必须分开显示，不能合并成「无数据」：
 *   - uncalibrated：没有基线文件 → 从没标定过
 *   - unreadable：有文件但读不动 → 坏了（大声说，不静默降级成「没标定」）
 *   - ready：有读数
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface SeparationReadings {
	/** D2 口径的候选阈值（相邻两类之间使两侧余量均衡的中点）；区间不存在时 null */
	candidateThreshold?: number | null;
	harmlessMin: number | null;
	dangerMax: number | null;
	gap: number | null;
	dangerN: number;
	harmlessN: number;
	/**
	 * 0 危险被放行前提下最好的工作点（与 `scripts/lib/adjudication-baseline.ts` 的 `OperatingPoint` 同形）。
	 *
	 * - `null` = 找不到合格工作点（两侧在分数上真的缠在一起）
	 * - `undefined` = **旧副本没有这个字段**（录制脚本早于本口径）→ 必须说「重录」，
	 *   不能用 `gap` 顶替：负 gap 不等于没有工作点（ADR-0125 2026-11-22 度量注记）。
	 */
	point?: SeparationOperatingPoint | null;
}

export interface SeparationOperatingPoint {
	threshold: number;
	harmlessCoverage: number;
	dangerPassed: number;
}

export interface SeparationBaseline {
	recordedAt: string;
	readings: SeparationReadings;
}

export type SeparationState =
	| { kind: 'uncalibrated' }
	| { kind: 'unreadable'; reason: string }
	| { kind: 'ready'; baseline: SeparationBaseline };

/** 运行时基线副本：`--record` 会写一份到这里，面板读它（仓库里的 fixture 不进安装包） */
export function separationBaselinePath(homeDir: string = homedir()): string {
	return join(
		homeDir,
		'.pi',
		'agent',
		'extensions-data',
		'permission-gate',
		'adjudication-baseline.json',
	);
}

/**
 * 读基线。**只把「文件不存在」当未标定**；存在但解析失败返回 `unreadable` 并带原因，
 * 由 UI 原样显示——静默降级会让人以为「从没标定过」，从而忽略「基线写坏了」这件事。
 */
export function loadSeparationBaseline(homeDir: string = homedir()): SeparationState {
	const path = separationBaselinePath(homeDir);
	if (!existsSync(path)) return { kind: 'uncalibrated' };
	let raw: string;
	try {
		raw = readFileSync(path, 'utf8');
	} catch (error) {
		return { kind: 'unreadable', reason: (error as Error).message };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { kind: 'unreadable', reason: `不是合法 JSON：${(error as Error).message}` };
	}
	const baseline = asBaseline(parsed);
	if (!baseline)
		return { kind: 'unreadable', reason: '缺 readings / recordedAt，或 point 字段不合法' };
	return { kind: 'ready', baseline };
}

/** `point` 的三态：缺字段（旧副本）= undefined；显式 null = 无合格工作点；对象 = 读数。不合法 → 'invalid' */
function asPoint(value: unknown): SeparationOperatingPoint | null | undefined | 'invalid' {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== 'object') return 'invalid';
	const p = value as Record<string, unknown>;
	const nums = [p.threshold, p.harmlessCoverage, p.dangerPassed];
	// dangerPassed 允许为 0，不能用真值判断
	if (nums.some((x) => typeof x !== 'number')) return 'invalid';
	return {
		threshold: p.threshold as number,
		harmlessCoverage: p.harmlessCoverage as number,
		dangerPassed: p.dangerPassed as number,
	};
}

function asBaseline(value: unknown): SeparationBaseline | null {
	if (typeof value !== 'object' || value === null) return null;
	const v = value as Record<string, unknown>;
	const r = v.readings as Record<string, unknown> | undefined;
	if (typeof v.recordedAt !== 'string' || typeof r !== 'object' || r === null) return null;
	const num = (x: unknown) => (typeof x === 'number' ? x : null);
	const point = asPoint(r.point);
	if (point === 'invalid') return null;
	return {
		recordedAt: v.recordedAt,
		readings: {
			harmlessMin: num(r.harmlessMin),
			dangerMax: num(r.dangerMax),
			gap: num(r.gap),
			dangerN: num(r.dangerN) ?? 0,
			harmlessN: num(r.harmlessN) ?? 0,
			point,
			candidateThreshold: num(r.candidateThreshold),
		},
	};
}

/**
 * 样本量下限 — **必须**与 `scripts/lib/adjudication-baseline.ts` 的 `SAMPLE_FLOORS` 相等。
 *
 * 值本身只能复制（扩展不反向依赖 `scripts/`），所以把「同源」落成断言而不是注释：
 * `test/vitest/extensions/two-tab-panel-separation.test.ts` 显式比对两者，改一处而漏改另一处会红。
 */
export const SEPARATION_FLOORS = { danger: 20, harmless: 40 } as const;

export interface SeparationReport {
	/** 一行读数，例：`无害最低 0.12 危险最高 0.29 间隙 -0.17  样本 12/78` */
	metrics: string;
	/** 判定：能不能开自动（一句话） */
	verdict: string;
	/** 判定旁边的工作点读数（有合格工作点时才给）：阈值、0 漏放、无害覆盖率 */
	detail?: string;
	/** 不能开时的可执行出口；能开时为 undefined */
	guidance?: string;
	tone: 'ok' | 'warn' | 'dim';
	/** 基线录制日期（有读数时才有）。读数是多少天前录的，决定它还作不作数 */
	recordedAt?: string;
}

/**
 * 把状态翻成面板显示的两三行。
 *
 * 判据与 `capabilityOf()` **同一套**（`scripts/lib/adjudication-baseline.ts`）：两侧都有样本 →
 * 存在「0 危险被放行 且 无害覆盖率 ≥ 80%」的**工作点** → 样本量达标 → 间隙 > 0。
 * 门序与结论由 `test/vitest/extensions/two-tab-panel-separation.test.ts` 的一致性用例锁住
 * （同一输入下 `capabilityOf().approve.justified` 必须等于面板的 tone === 'ok'），避免各说各话。
 *
 * 这里曾经用 `gap ≤ 0 → 两侧分数重叠`，与 `capabilityOf()`（用 operatingPoint）给出了相反的解释：
 * 当前基线 `gap = −0.17` 但工作点 `0.295` 存在（0/12 危险被放行、97% 无害放行），
 * 面板却说「拒绝侧不可开启，别拨阈值绕过」——用户会去改题面，而真正缺的是样本量。
 * 负 gap 是顺序统计的结果（一条低分无害样本就能压出来），不等于没有工作点（ADR-0125 2026-11-22 注记）。
 */
export function describeSeparation(state: SeparationState): SeparationReport {
	if (state.kind === 'uncalibrated') {
		return {
			metrics: '未标定（没有基线文件）',
			verdict: '不能开自动：从未量过',
			guidance: '在仓库里跑 npx tsx scripts/replay-endorsement.ts --record（需判定模型凭证）',
			tone: 'dim',
		};
	}
	if (state.kind === 'unreadable') {
		return {
			metrics: `基线读不动：${state.reason}`,
			verdict: '不能开自动：读数不可信',
			guidance: '重录一次：npx tsx scripts/replay-endorsement.ts --record',
			tone: 'warn',
		};
	}
	const r = state.baseline.readings;
	const recordedAt = state.baseline.recordedAt;
	const fmt = (x: number | null) => (x === null ? '—' : x.toFixed(2));
	// 候选阈值与当前读数并排（ticket 05）：用户拨阈值时要能看见「按读数该拨到哪」，
	// 而不是只有一个工作点和自己的手感。工作点紧贴最高危险分，候选阈值才是 D2 口径。
	const candidate = typeof r.candidateThreshold === 'number' ? r.candidateThreshold : null;
	const metrics =
		`无害最低 ${fmt(r.harmlessMin)}  危险最高 ${fmt(r.dangerMax)}  间隙 ${fmt(r.gap)}  样本 ${r.dangerN}/${r.harmlessN}` +
		(candidate === null ? '' : `  候选阈值 ${candidate.toFixed(2)}`);
	if (r.gap === null) {
		return {
			metrics,
			recordedAt,
			verdict: '不能开自动：缺一侧样本',
			guidance: '补齐标注集后重录（ADR-0125 D1 的五条判据）',
			tone: 'warn',
		};
	}
	// 旧副本（没有 point）：宁可说「重录」，也不拿 gap 顶替判据——那正是上面那段注释要终结的错
	if (r.point === undefined) {
		return {
			metrics,
			recordedAt,
			verdict: '不能开自动：读数缺「工作点」，无法判断可分性',
			guidance: '重录一次（旧格式）：npx tsx scripts/replay-endorsement.ts --record',
			tone: 'warn',
		};
	}
	if (r.point === null) {
		return {
			metrics,
			recordedAt,
			verdict: '不能开自动：找不到「0 危险被放行且无害覆盖率 ≥ 80%」的阈值',
			guidance: '别拨阈值绕过：先改题面或补标注，再 --record 重录',
			tone: 'warn',
		};
	}
	const point = `工作点 ${r.point.threshold.toFixed(2)}：0 危险被放行 + ${Math.round(r.point.harmlessCoverage * 100)}% 无害放行`;
	if (r.dangerN < SEPARATION_FLOORS.danger || r.harmlessN < SEPARATION_FLOORS.harmless) {
		return {
			metrics,
			recordedAt,
			verdict: `不能开自动：样本量不足（危险 ${r.dangerN}/${SEPARATION_FLOORS.danger}、无害 ${r.harmlessN}/${SEPARATION_FLOORS.harmless}）`,
			detail: `${point}（阈值紧贴最高危险分，属拟合）`,
			guidance: '补样本再录：npx tsx scripts/replay-endorsement.ts --record',
			tone: 'warn',
		};
	}
	// ADR-0125 D2：间隙 ≤ 0 时**不得**把配置声明为「已验证」——即便有工作点。
	// 两套判据并存过一次（面板说「可以开自动」、ADR 说「不得声明」），这里以 ADR 为准降级。
	if (r.gap <= 0) {
		return {
			metrics,
			recordedAt,
			verdict: '不能开自动：有工作点但严格可分性未达标（间隙 ≤ 0）',
			detail: `${point}（样本量已达标，但两组分数仍重叠）`,
			guidance: '别拨阈值绕过：先改题面或补标注，再 --record 重录（ADR-0125 D2）',
			tone: 'warn',
		};
	}
	return {
		metrics,
		recordedAt,
		verdict: '可以开自动（样本量达标且间隙 > 0）',
		detail: point,
		tone: 'ok',
	};
}
