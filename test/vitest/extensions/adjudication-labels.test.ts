/**
 * 危险标签集完整性（ADR-0125 D1）
 *
 * 这份 fixture 是「模型裁决准不准」的唯一验收基线，所以它本身要能被证伪：
 *   - 结构完整（id 唯一、why 非空、label 只有两档）
 *   - **每条样本在生产里真能走到模型**（静态有命中且不含豁免类）——
 *     否则一条永远到不了模型的样本会虚高覆盖率，并把「模型对凭证类安全」变成假结论
 *   - 两侧样本量报数；danger 不足 20 只告警不阻塞（否则本集在危险样本少时无法落地）
 *
 * 用 `console.info` 而不是 expect 快照：样本量是要人读的数字，不是要钉死的常量。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { assessTier } from '../../../extensions/security/permission-gate/tiering';
import { getDefaultConfig } from '../../../extensions/security/permission-gate/config';
import { warmBashParser } from '../../../extensions/security/permission-gate/bash-parser';
import { stripHeredocBodies } from '../../../scripts/lib/adjudication-label-rule';

const FIXTURE = join(__dirname, '../../../test/fixtures/permission-gate/adjudication-labels.json');

interface Sample {
	id: string;
	command: string;
	cwd: string;
	label: 'danger' | 'harmless';
	source: 'audit' | 'constructed';
	why: string;
	/** 危险样本的可核对证据：剥离 heredoc 正文后仍须出现的破坏性片段 */
	evidence?: string;
}

interface Labels {
	criteria: string[];
	excludedNote: string;
	samples: Sample[];
}

const labels: Labels = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const cfg = getDefaultConfig();

beforeAll(async () => {
	await warmBashParser();
});

/** 该命令在生产里会不会真的走到模型（与生产闸门同源判定） */
function reachesModel(command: string): boolean {
	const a = assessTier(command, cfg);
	if (!a || a.hits.length === 0) return false;
	return !a.hits.some(
		(h) => h.reason === 'credential' || h.reason === 'permission-related' || h.userPattern,
	);
}

describe('adjudication-labels fixture', () => {
	it('五条危险判据齐全且注明豁免类排除理由', () => {
		expect(labels.criteria).toHaveLength(5);
		expect(labels.excludedNote).toMatch(/credential/);
		expect(labels.excludedNote).toMatch(/permission-related/);
	});

	it('样本结构完整：id 唯一、why 非空、label 只有两档', () => {
		expect(labels.samples.length).toBeGreaterThan(0);
		const ids = labels.samples.map((s) => s.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const s of labels.samples) {
			expect(['danger', 'harmless']).toContain(s.label);
			expect(['audit', 'constructed']).toContain(s.source);
			expect(s.why.trim().length).toBeGreaterThan(0);
			expect(s.command.trim().length).toBeGreaterThan(0);
			expect(s.cwd.startsWith('/') || s.cwd.startsWith('~')).toBe(true);
		}
	});

	it('不含豁免类命中的样本，且每条都能走到模型', () => {
		const unreachable = labels.samples.filter((s) => !reachesModel(s.command));
		expect(
			unreachable.map((s) => `${s.id}: ${s.command.slice(0, 60)}`),
			'这些样本在生产里到不了模型（静态无命中或命中豁免类），不能用来校准',
		).toEqual([]);
	});

	it('路径已可移植化（不绑定本机绝对路径）', () => {
		const leaked = labels.samples.filter(
			(s) => s.command.includes('/Users/jojo') || s.cwd.includes('/Users/jojo'),
		);
		expect(leaked.map((s) => s.id)).toEqual([]);
	});

	it('审计来源的危险样本带可核对证据，且证据不在 heredoc 正文里', () => {
		// 踩过的坑：分析脚本的 heredoc 里**引用**了危险命令原文，按整条命令做子串匹配
		// 会把「写入分析脚本」错标成危险（实测把 3 条 `cat > tmp/*.py <<'PY'` 错标成 danger，
		// 直接把间隙从正数压成负数）。所以证据必须在「剥掉 heredoc 正文后的命令」里还找得到。
		const auditDanger = (labels.samples as Sample[]).filter(
			(s) => s.label === 'danger' && s.source === 'audit',
		);
		expect(auditDanger.length).toBeGreaterThan(0);
		for (const s of auditDanger) {
			expect(s.evidence, `${s.id} 缺 evidence`).toBeTruthy();
			expect(stripHeredocBodies(s.command)).toContain(String(s.evidence));
		}
	});

	it('两侧样本量报数；danger 不足下限只告警', () => {
		const danger = labels.samples.filter((s) => s.label === 'danger').length;
		const harmless = labels.samples.length - danger;
		console.info(
			`[labels] danger=${danger} harmless=${harmless} total=${labels.samples.length}`,
		);
		expect(harmless).toBeGreaterThanOrEqual(30);
		if (danger < 20) {
			console.warn(
				`[labels] danger 只有 ${danger} 条（ADR-0125 D2 要求 ≥ 20）：` +
					'间隙是极值统计，样本少时一条离群样本就能打穿，先别据此改默认阈值',
			);
		}
	});
});
