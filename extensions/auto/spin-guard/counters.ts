import { createHmac, randomBytes } from 'node:crypto';
import type {
	BlockRecord,
	CounterKind,
	Decision,
	ReadInterval,
	SpinGuardConfig,
	ToolCallView,
} from './types.js';

const fingerprintKey = randomBytes(32);
const NO_BLOCK: Decision = { block: false };
const MAX_TRACKED = 512;

interface ReadProgress {
	intervals: ReadInterval[];
	fileRevision?: string;
	eof?: number;
	repeatStreak: number;
	babystepStreak: number;
}

interface RepeatProgress {
	call: ToolCallView;
	digest: string;
	isError: boolean;
	count: number;
}

export function createState() {
	return {
		repeat: undefined as RepeatProgress | undefined,
		reads: new Map<string, ReadProgress>(),
		blocked: new Map<string, { record: BlockRecord; fileKey?: string }>(),
		stallStreak: 0,
		blockCount: 0,
		lastBlock: undefined as BlockRecord | undefined,
	};
}

type State = ReturnType<typeof createState>;

/** Stable key order without rewriting shell syntax or dropping meaningful arguments. */
export function fingerprintOf(toolName: string, args: Record<string, unknown>): string {
	const serialized = JSON.stringify([toolName, args], (_key, value: unknown) => {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
		return Object.fromEntries(
			Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
	});
	return createHmac('sha256', fingerprintKey).update(serialized).digest('hex');
}

function addedLines(intervals: ReadInterval[], { start, end }: ReadInterval): number {
	let remaining = end - start;
	for (const iv of intervals)
		remaining -= Math.max(0, Math.min(iv.end, end) - Math.max(iv.start, start));
	return remaining;
}

function unionInterval(intervals: ReadInterval[], window: ReadInterval): ReadInterval[] {
	const out: ReadInterval[] = [];
	for (const iv of [...intervals, window].sort((a, b) => a.start - b.start)) {
		const last = out.at(-1);
		if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
		else out.push({ ...iv });
	}
	return out;
}

function block(
	state: State,
	call: ToolCallView,
	counter: CounterKind,
	count: number,
	threshold: number,
	shape: BlockRecord['shape'],
): Decision {
	const record = {
		counter,
		toolName: call.toolName,
		fingerprint: call.fingerprint,
		count,
		threshold,
		shape,
	};
	const terminate = counter !== 'stall';
	if (terminate) {
		state.blocked.set(call.fingerprint, {
			record,
			fileKey: call.read ? call.fileKey : undefined,
		});
	}
	return noteBlock(state, record, terminate);
}

function noteBlock(state: State, record: BlockRecord, terminate: boolean): Decision {
	state.blockCount++;
	state.lastBlock = record;
	return { block: true, record, terminate };
}

function coverageBlock(
	state: State,
	call: ToolCallView,
	cfg: SpinGuardConfig,
): Decision | undefined {
	if (!call.fileKey || !call.read) return;
	const progress = state.reads.get(call.fileKey);
	if (!progress) return;
	const end = Math.min(call.read.end, progress.eof ?? call.read.end);
	// An out-of-bounds offset is not a confirmed read; let the tool report it.
	if (end <= call.read.start) return;
	const growth = addedLines(progress.intervals, { start: call.read.start, end });
	const { repeatThreshold, babystepCalls, babystepMaxNewLines } = cfg.coverage;
	const repeats = progress.repeatStreak + 1;
	if (growth === 0 && repeatThreshold > 0 && repeats >= repeatThreshold) {
		return block(state, call, 'coverage:repeat', repeats, repeatThreshold, 'C');
	}
	const babysteps = progress.babystepStreak + 1;
	if (
		growth > 0 &&
		growth <= babystepMaxNewLines &&
		babystepCalls > 0 &&
		babysteps >= babystepCalls
	) {
		return block(state, call, 'coverage:babystep', babysteps, babystepCalls, 'C');
	}
}

function invalidateOldRevision(state: State, call: ToolCallView): void {
	if (!call.read || !call.fileKey) return;
	const revision =
		state.reads.get(call.fileKey)?.fileRevision ??
		(state.repeat?.call.read && state.repeat.call.fileKey === call.fileKey
			? state.repeat.call.fileRevision
			: undefined);
	if (revision !== undefined && revision !== call.fileRevision)
		invalidateFile(state, call.fileKey);
}

/** Preflight predicts from confirmed history only; it never records requested lines. */
export function observeToolCall(
	state: State,
	call: ToolCallView,
	cfg: SpinGuardConfig,
	canRepeat = true,
): Decision {
	if (!cfg.enabled) return NO_BLOCK;
	invalidateOldRevision(state, call);
	const frozen = state.blocked.get(call.fingerprint);
	if (frozen) return noteBlock(state, frozen.record, true);

	const coverage = coverageBlock(state, call, cfg);
	if (coverage) return coverage;

	const repeat = state.repeat;
	if (
		canRepeat &&
		cfg.repeat.threshold > 0 &&
		repeat?.call.fingerprint === call.fingerprint &&
		repeat.count >= cfg.repeat.threshold
	) {
		return block(
			state,
			call,
			'repeat',
			repeat.count,
			cfg.repeat.threshold,
			repeat.isError ? 'B' : 'C',
		);
	}

	if (cfg.stall.threshold > 0 && state.stallStreak >= cfg.stall.threshold) {
		const count = state.stallStreak;
		state.stallStreak = 0;
		return block(state, call, 'stall', count, cfg.stall.threshold, 'D');
	}
	return NO_BLOCK;
}

export function invalidateFile(state: State, fileKey: string): void {
	state.reads.delete(fileKey);
	if (state.repeat?.call.read && state.repeat.call.fileKey === fileKey) state.repeat = undefined;
	for (const [fp, entry] of state.blocked) {
		if (entry.fileKey === fileKey) state.blocked.delete(fp);
	}
}

/** The result was missing, refused, or otherwise unsuitable as progress evidence. */
export function discardOutcome(state: State, call?: ToolCallView): void {
	state.repeat = undefined;
	if (call) state.blocked.delete(call.fingerprint);
	if (call?.read && call.fileKey) invalidateFile(state, call.fileKey);
}

export function recordOutcome(
	state: State,
	call: ToolCallView,
	outcome: { digest: string; isError: boolean; read?: ReadInterval },
	cfg: SpinGuardConfig,
): void {
	const { digest, isError, read } = outcome;
	if (!digest) {
		discardOutcome(state, call);
		return;
	}
	if (call.read && call.fileKey) {
		if (read) {
			const tracked = state.reads.get(call.fileKey);
			const previous = tracked?.fileRevision === call.fileRevision ? tracked : undefined;
			const growth = previous ? addedLines(previous.intervals, read) : undefined;
			const intervals = unionInterval(previous?.intervals ?? [], read);
			state.reads.set(call.fileKey, {
				// Excessively fragmented reads lose old evidence, never invent coverage.
				intervals: intervals.length > MAX_TRACKED ? [read] : intervals,
				fileRevision: call.fileRevision,
				// An untruncated text read shorter than its window reached EOF.
				eof: read.end < call.read.end ? read.end : previous?.eof,
				repeatStreak: growth === 0 ? (previous?.repeatStreak ?? 0) + 1 : 0,
				babystepStreak:
					growth !== undefined && growth > 0 && growth <= cfg.coverage.babystepMaxNewLines
						? (previous?.babystepStreak ?? 0) + 1
						: 0,
			});
			if (state.reads.size > MAX_TRACKED) {
				const oldest = state.reads.keys().next();
				if (!oldest.done) state.reads.delete(oldest.value);
			}
		} else {
			// An executed read failure supplies repeat evidence, but no reliable coverage.
			state.reads.delete(call.fileKey);
		}
	}
	const previous = state.repeat;
	const same =
		previous?.call.fingerprint === call.fingerprint &&
		previous.digest === digest &&
		previous.isError === isError;
	state.repeat = { call, digest, isError, count: same ? previous.count + 1 : 1 };
}

export function releaseRunScope(state: State): void {
	state.repeat = undefined;
	state.reads.clear();
	state.blocked.clear();
}

export function observeTurnEnd(state: State, executed: boolean): void {
	state.stallStreak = executed ? 0 : state.stallStreak + 1;
}

export function snapshot(state: State) {
	let coverageRepeat = 0;
	let coverageBabystep = 0;
	for (const progress of state.reads.values()) {
		coverageRepeat = Math.max(coverageRepeat, progress.repeatStreak);
		coverageBabystep = Math.max(coverageBabystep, progress.babystepStreak);
	}
	return {
		repeatStreak: state.repeat?.count ?? 0,
		coverageRepeat,
		coverageBabystep,
		stallStreak: state.stallStreak,
		blockCount: state.blockCount,
		lastBlock: state.lastBlock,
	};
}

export type CounterSnapshot = ReturnType<typeof snapshot>;
