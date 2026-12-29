#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { describeTriggerSpec } from '@zenone/pi-schedule';
import { recordTaskRun } from '@zenone/pi-schedule';
import { loadUserConfig, defaultConfigRoot } from './src/config.ts';
import { runOnce, previewRun, recordSkip } from './src/consolidate.ts';
import { formatDoctorReport, runDoctor } from './src/doctor.ts';
import { describeAttempt, describeRunReason, formatLocalTime } from './src/format.ts';
import { buildInjectionBlock } from './src/inject.ts';
import { KEEP_DEFAULT_WEEKS } from './src/limits.ts';
import { migrateLegacySchedule } from './src/migrate.ts';
import { formatMineClues, mineClues } from './src/mine.ts';
import { recordReplayConclusion, writeReplayPlan } from './src/replay.ts';
import {
	SLEEP_TASK_ID,
	getScheduleStatus,
	loadSleepTaskEnv,
	sleepEffectiveSpec,
	sleepGateStatus,
} from './src/schedule.ts';
import {
	captureCounts,
	clearRefusal,
	deleteQuarantine,
	findCandidate,
	findMemory,
	keepCandidate,
	listCandidates,
	listMemories,
	listQuarantine,
	readState,
	refuseCandidate,
	supersedeRecords,
	withdrawMemory,
} from './src/store.ts';

export const CLI_HELP = `pi-sleep-memory — 夜间记忆整理运维入口

用法：
  pi-sleep-memory status [--json] [--root <目录>]
  pi-sleep-memory run --manual [--cwd <目录>] [--min-urgency N] [--no-doctor-gate]
  pi-sleep-memory run --scheduled [--min-urgency N] [--no-doctor-gate]
  pi-sleep-memory run --dry-run [--cwd <目录>]
  pi-sleep-memory doctor [--json]
  pi-sleep-memory refuse <id> [--note <说明>] | refuse <id> --clear
  pi-sleep-memory keep <id> [--weeks N]
  pi-sleep-memory demote <id>
  pi-sleep-memory supersede <旧> <新>
  pi-sleep-memory show <id>
  pi-sleep-memory inject [--cwd <目录>] [--query <文本>] [--topic <标签>] [--max N] [--full]
  pi-sleep-memory mine [--json]
  pi-sleep-memory replay plan | replay record <id> <helps|hurts|tie> [--note <说明>]
  pi-sleep-memory quarantine list | quarantine delete <id>
  pi-sleep-memory help

说明：
  status          查看运行、调度与计数状态（不显示记忆正文）
  run             显式执行整理（--dry-run 只预检，不发请求、不消费材料）
  doctor          只读体检：重复、矛盾、悬空指针、超窗积压、长期未重学、未服务、被服务无回应、隔离区
  refuse          拒绝判定（记可选理由；判定未解除前不能再批准；--clear 解除判定）
  keep            暂缓（默认 ${KEEP_DEFAULT_WEEKS} 周内不再被队列类提醒提名，状态与正文不变）
  demote          撤回正式记忆（记录保留，原候选回到待审）
  supersede       取代（只写生效时间窗，不改状态与正文）
  show            查看一条候选或正式记忆的全文
  inject          打印正式记忆注入块（仅供检查，不发模型）
  mine            跨会话重复偏好线索（无模型调用，只供参考）
  replay          plan 生成对照计划；record 记录人工结论
  quarantine      list / delete 隔离区脱敏摘录
  help            显示本帮助`;

const VALUE_FLAGS = new Set([
	'root',
	'cwd',
	'note',
	'weeks',
	'query',
	'topic',
	'max',
	'min-urgency',
]);

interface Parsed {
	command: string;
	positional: string[];
	flags: Set<string>;
	values: Record<string, string>;
	root: string;
	cwd: string;
	/** 是否显式传入 `--cwd`：`cwd` 有 process.cwd() 默认值，不能据此判断。 */
	cwdExplicit: boolean;
	json: boolean;
	/** 第一个缺值（位于末尾或后接 `--` flag）的取值参数名；非空时调用方必须报用法错误。 */
	missingValue?: string;
}

export function parseArgs(argv: string[]): Parsed {
	const positional: string[] = [];
	const flags = new Set<string>();
	const values: Record<string, string> = {};
	let root = defaultConfigRoot();
	let cwd = process.cwd();
	let cwdExplicit = false;
	let json = false;
	let missingValue: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (!arg) continue;
		if (arg.startsWith('--')) {
			const name = arg.slice(2);
			if (name === 'json') {
				json = true;
				continue;
			}
			if (VALUE_FLAGS.has(name)) {
				const next = argv[i + 1];
				// 缺值不能静默回退默认值：`--root` 回落会直接指向真实数据目录，
				// `--root --json` 会把下一个 flag 吃成路径。
				if (next === undefined || next.startsWith('--')) {
					missingValue ??= name;
					continue;
				}
				values[name] = argv[++i]!;
				if (name === 'root') root = resolve(values[name]!);
				if (name === 'cwd') {
					cwd = resolve(values[name]!);
					cwdExplicit = true;
				}
				continue;
			}
			flags.add(name);
			continue;
		}
		positional.push(arg);
	}
	const command = positional[0] && !positional[0].startsWith('-') ? positional[0] : 'help';
	return {
		command,
		positional: positional.slice(1),
		flags,
		values,
		root,
		cwd,
		cwdExplicit,
		json,
		...(missingValue ? { missingValue } : {}),
	};
}

export function statusSnapshot(root: string): Record<string, unknown> {
	const config = loadUserConfig(root);
	const state = readState(root);
	const candidates = listCandidates(root);
	const schedule = getScheduleStatus(config);
	const gate = sleepGateStatus();
	const spec = sleepEffectiveSpec(config);
	const doctor = runDoctor(root);
	return {
		root,
		captured: captureCounts(root).total,
		captureStats: state.captureStats ?? null,
		pendingCandidates: candidates.filter((c) => c.status === 'pending').length,
		formalMemories: listMemories(root).length,
		lastRun: state.lastRun ?? null,
		lastAttempt: state.lastAttempt ?? null,
		skipCount: state.skipCount ?? 0,
		doctor: {
			findings: doctor.findings.length,
			urgency: doctor.urgency,
			counts: doctor.counts,
		},
		replay: state.lastReplay ?? null,
		quarantine: listQuarantine(root).length,
		schedule: {
			state: schedule.state,
			loaded: schedule.loaded,
			plistExists: schedule.plistExists,
			detail: schedule.detail,
			rule: describeTriggerSpec(spec),
			gate: gate.allowed ? 'allowed' : gate.reason,
			skipUntil: gate.until ?? null,
		},
		modelConfigured: validateModel(config),
		nightlyEnabled: gate.allowed,
	};
}

function validateModel(config: ReturnType<typeof loadUserConfig>): boolean {
	return !!config.llm.endpoint && !!config.llm.model;
}

function parseMinUrgency(args: Parsed): {
	minUrgency?: number;
	doctorGate: boolean;
	error?: string;
} {
	const doctorGate = !args.flags.has('no-doctor-gate');
	const raw = args.values['min-urgency'];
	// `--min-urgency` 后不带数值会被 parseArgs 记成普通 flag：必须报错，不能静默回退默认阈值。
	if (raw === undefined) {
		if (args.flags.has('min-urgency'))
			return { doctorGate, error: '--min-urgency 需要一个数值' };
		return { doctorGate };
	}
	const value = Number(raw);
	// 非法数值必须大声失败：静默回退默认阈值会让用户以为已改掉豁免策略。
	if (!Number.isFinite(value) || value < 0)
		return { doctorGate, error: `--min-urgency 必须是非负数：${raw}` };
	return { minUrgency: value, doctorGate };
}

export async function runCli(
	argv: string[],
	io: { out?: (line: string) => void } = {},
): Promise<number> {
	const write = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
	const args = parseArgs(argv);
	if (args.missingValue) {
		write(`用法错误：--${args.missingValue} 缺少取值`);
		return 2;
	}
	if (args.command === 'help' || args.flags.has('help')) {
		write(CLI_HELP);
		return 0;
	}
	if (args.command === 'status') {
		const snapshot = statusSnapshot(args.root);
		if (args.json) write(JSON.stringify(snapshot, null, 2));
		else {
			const schedule = snapshot.schedule as { state: string };
			const lastAttempt = snapshot.lastAttempt as {
				at: string;
				reason: string;
			} | null;
			write(`数据目录：${args.root}`);
			write(
				`采集材料：${snapshot.captured} · 待审候选：${snapshot.pendingCandidates} · 正式记忆：${snapshot.formalMemories}`,
			);
			write(
				`调度状态：${schedule.state} · 运行状态：${snapshot.nightlyEnabled ? '已启用' : '未启用'} · 规则：${(snapshot.schedule as { rule?: string }).rule ?? '未知'}`,
			);
			write(`整理模型：${snapshot.modelConfigured ? '已配置' : '未配置'}`);
			const last = snapshot.lastRun as { at: string; status: string; reason: string } | null;
			write(
				`上次运行：${last ? `${formatLocalTime(last.at, { seconds: false })} ${last.status} (${last.reason})` : '尚无记录'}`,
			);
			write(
				`最后尝试：${lastAttempt ? describeAttempt(lastAttempt, Number(snapshot.skipCount) || 0) : '尚无记录'}`,
			);
			const doctor = snapshot.doctor as { findings: number };
			write(
				`体检：${doctor.findings} 条发现${doctor.findings ? '（运行 doctor 查看）' : ''}`,
			);
		}
		return 0;
	}
	if (args.command === 'doctor') {
		const report = runDoctor(args.root);
		if (args.json) write(JSON.stringify(report, null, 2));
		else write(formatDoctorReport(report));
		return 0;
	}
	if (args.command === 'refuse') {
		const id = args.positional[0];
		if (!id) {
			write('用法：refuse <id> [--note <说明>] | refuse <id> --clear');
			return 2;
		}
		if (args.flags.has('clear')) {
			const updated = clearRefusal(args.root, id);
			write(
				args.json
					? JSON.stringify({ id: updated.id, status: updated.status })
					: `已解除拒绝判定：${updated.id} 回到待审`,
			);
			return 0;
		}
		const updated = refuseCandidate(args.root, id, args.values.note);
		write(
			args.json
				? JSON.stringify({
						id: updated.id,
						status: updated.status,
						note: updated.note ?? null,
					})
				: `已拒绝判定：${updated.id}（判定未解除前不能再批准）`,
		);
		return 0;
	}
	if (args.command === 'keep') {
		const id = args.positional[0];
		if (!id) {
			write('用法：keep <id> [--weeks N]');
			return 2;
		}
		const weeksRaw = args.values.weeks;
		const weeks = weeksRaw === undefined ? KEEP_DEFAULT_WEEKS : Number(weeksRaw);
		const updated = keepCandidate(args.root, id, weeks);
		write(
			args.json
				? JSON.stringify({ id: updated.id, keepUntil: updated.keepUntil })
				: `已暂缓：${updated.id} 至 ${formatLocalTime(updated.keepUntil ?? '', { seconds: false })}（本地）`,
		);
		return 0;
	}
	if (args.command === 'demote') {
		const id = args.positional[0];
		if (!id) {
			write('用法：demote <id>');
			return 2;
		}
		const memory = withdrawMemory(args.root, id);
		write(
			args.json
				? JSON.stringify({ id: memory.id, retractedAt: memory.retractedAt })
				: `已撤回：${memory.id}（记录保留；原候选回到待审）`,
		);
		return 0;
	}
	if (args.command === 'supersede') {
		const [olderId, newerId] = args.positional;
		if (!olderId || !newerId) {
			write('用法：supersede <旧> <新>');
			return 2;
		}
		const result = supersedeRecords(args.root, olderId, newerId);
		write(
			args.json
				? JSON.stringify({
						older: { id: result.older.id, validUntil: result.older.validUntil },
						newer: { id: result.newer.id, validFrom: result.newer.validFrom },
					})
				: `已取代：${olderId} → ${newerId}（只写生效时间窗）`,
		);
		return 0;
	}
	if (args.command === 'show') {
		const id = args.positional[0];
		if (!id) {
			write('用法：show <id>');
			return 2;
		}
		const memory = findMemory(args.root, id);
		const candidate = memory ? undefined : findCandidate(args.root, id);
		if (!memory && !candidate) {
			write(`未找到：${id}`);
			return 1;
		}
		if (args.json) write(JSON.stringify(memory ?? candidate, null, 2));
		else if (memory) {
			write(`正式记忆 ${memory.id}（${memory.kind}）`);
			write(memory.text);
		} else if (candidate) {
			write(`候选记忆 ${candidate.id}（${candidate.kind} · ${candidate.status}）`);
			write(candidate.text);
		}
		return 0;
	}
	if (args.command === 'inject') {
		const maxRaw = args.values.max;
		const max = maxRaw === undefined ? undefined : Number(maxRaw);
		const result = buildInjectionBlock(args.root, args.cwd, {
			...(args.values.query ? { query: args.values.query } : {}),
			...(args.values.topic ? { topic: args.values.topic } : {}),
			...(max !== undefined && Number.isFinite(max) ? { max } : {}),
			full: args.flags.has('full'),
		});
		if (args.json)
			write(
				JSON.stringify(
					{ content: result?.content ?? '', count: result?.memories.length ?? 0 },
					null,
					2,
				),
			);
		else write(result ? result.content : '（当前项目没有可注入的正式记忆）');
		return 0;
	}
	if (args.command === 'mine') {
		const clues = mineClues(args.root);
		if (args.json) write(JSON.stringify({ clues }, null, 2));
		else write(formatMineClues(clues));
		return 0;
	}
	if (args.command === 'replay') {
		const sub = args.positional[0];
		if (sub === 'plan') {
			const { path, plan } = writeReplayPlan(args.root);
			write(
				args.json
					? JSON.stringify({ path, entries: plan.entries.length }, null, 2)
					: `已生成对照计划：${path}（${plan.entries.length} 条）`,
			);
			return 0;
		}
		if (sub === 'record') {
			const memoryId = args.positional[1];
			const verdict = args.positional[2] as 'helps' | 'hurts' | 'tie' | undefined;
			if (!memoryId || !verdict) {
				write('用法：replay record <id> <helps|hurts|tie> [--note <说明>]');
				return 2;
			}
			const conclusion = recordReplayConclusion(args.root, {
				memoryId,
				verdict,
				...(args.values.note ? { note: args.values.note } : {}),
			});
			write(
				args.json
					? JSON.stringify(conclusion, null, 2)
					: `已记录结论：${memoryId} = ${verdict}`,
			);
			return 0;
		}
		write('用法：replay plan | replay record <id> <helps|hurts|tie> [--note <说明>]');
		return 2;
	}
	if (args.command === 'quarantine') {
		const sub = args.positional[0] ?? 'list';
		if (sub === 'list') {
			const entries = listQuarantine(args.root);
			if (args.json) write(JSON.stringify({ entries }, null, 2));
			else if (!entries.length) write('隔离区为空');
			else
				for (const entry of entries)
					write(
						`${entry.id} · ${entry.shape} · ${formatLocalTime(entry.at)} · ${entry.excerpt}`,
					);
			return 0;
		}
		if (sub === 'delete') {
			const id = args.positional[1];
			if (!id) {
				write('用法：quarantine delete <id>');
				return 2;
			}
			const removed = deleteQuarantine(args.root, id);
			write(removed ? `已删除隔离摘录：${id}` : `未找到：${id}`);
			return removed ? 0 : 1;
		}
		write('用法：quarantine list | quarantine delete <id>');
		return 2;
	}
	if (args.command === 'run') {
		const dry = args.flags.has('dry-run');
		const scheduled = args.flags.has('scheduled');
		const manual = args.flags.has('manual');
		if (!dry && !scheduled && !manual) {
			write('run 必须显式指定 --manual / --scheduled / --dry-run');
			return 2;
		}
		const mode = dry ? 'dry-run' : scheduled ? 'scheduled' : 'manual';
		const gateArgs = parseMinUrgency(args);
		if (gateArgs.error) {
			write(`用法错误：${gateArgs.error}`);
			return 2;
		}
		const startedAt = Date.now();
		// 非只读入口（manual/scheduled）：先把旧定时配置一次性幂等迁移到 pi-schedule 控制态。
		// dry-run 保持严格只读，不触发迁移。
		if (mode !== 'dry-run') migrateLegacySchedule(args.root);
		// 夜间独立入口链路（ADR-0187 D7）：总控门 → 0600 私有调度环境 → 整理 → 运行摘要。
		let skippedReason: string | null = null;
		if (mode === 'scheduled') {
			const gate = sleepGateStatus();
			if (!gate.allowed) skippedReason = gate.reason;
			else {
				const envResult = loadSleepTaskEnv();
				if (!envResult.ok) skippedReason = envResult.reason;
				// 声明了凭证环境变量、但 0600 私有 env 文件不存在（从未同步凭证）：在入口就
				// 以 no-env-file 跳过，不让流程进入整理后落到 credential-missing（ADR-0187 D7）。
				else if (
					envResult.reason === 'no-env-file' &&
					loadUserConfig(args.root).llm.apiKeyEnv
				)
					skippedReason = 'no-env-file';
			}
		}
		const outcome = skippedReason
			? recordSkip(args.root, mode, skippedReason)
			: dry
				? await previewRun({
						root: args.root,
						// 预检与整理同范围：显式 `--cwd` 或手动模式才限定到当前/指定项目；
						// 否则（`--dry-run`/`--scheduled` 未指定 --cwd）按所有已授权项目预检。
						cwd: manual || (dry && args.cwdExplicit) ? args.cwd : undefined,
						mode: 'dry-run',
					})
				: await runOnce({
						root: args.root,
						mode,
						cwd: manual ? args.cwd : undefined,
						...gateArgs,
					});
		if (mode !== 'dry-run') {
			const result = outcome as Awaited<ReturnType<typeof runOnce>>;
			const recorded = recordTaskRun(SLEEP_TASK_ID, {
				trigger: mode === 'manual' ? 'manual' : 'scheduled',
				status: result.status,
				reason: result.reason,
				reasonText: describeRunReason(result.reason),
				durationMs: Date.now() - startedAt,
				summary: `${result.projects}项目 · ${result.records}材料 → ${result.candidates}候选`,
			});
			// 手动运行在任务尚未登记时不算异常；scheduled 入口必须留痕。
			if (!recorded.ok && !(mode === 'manual' && recorded.reason === 'task-not-registered'))
				write(`运行摘要未写入登记表：${recorded.reason}`);
		}

		if (args.json) {
			if (mode === 'dry-run')
				write(JSON.stringify({ reason: 'dry-run', ...outcome }, null, 2));
			else write(JSON.stringify(outcome, null, 2));
		} else if (mode === 'dry-run') {
			const preview = outcome as Awaited<ReturnType<typeof previewRun>>;
			write(
				`预检：项目 ${preview.projects.length} 个，材料 ${preview.records} 条，模型 ${preview.model || '未配置'}`,
			);
			write(`端点：${preview.endpointKind} (${preview.endpointReason})`);
			if (preview.recordsOutsideWindow > 0)
				write(
					`窗口外材料：${preview.recordsOutsideWindow} 条（超出本轮窗口，本次不会读到）`,
				);
			write('未发送请求，未消费材料。');
		} else {
			const result = outcome as Awaited<ReturnType<typeof runOnce>>;
			write(
				`结果：${result.status} (${result.reason}) · 项目 ${result.projects} · 材料 ${result.records} · 候选 ${result.candidates}`,
			);
			if (result.pruned)
				write(
					`归档：本轮 ${result.pruned.moved} · 累计 ${result.pruned.archived_records} · 剩余 ${result.pruned.remaining}`,
				);
			if (result.intervalWaived) write(`最小间隔已豁免：紧急度 ${result.urgency}`);
		}
		if (mode === 'dry-run') return 0;
		return (outcome as Awaited<ReturnType<typeof runOnce>>).status === 'failed' ? 1 : 0;
	}
	write(`未知命令：${args.command}\n\n${CLI_HELP}`);
	return 2;
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invoked) {
	runCli(process.argv.slice(2))
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: unknown) => {
			process.stderr.write(
				`pi-sleep-memory failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
			);
			process.exitCode = 1;
		});
}
