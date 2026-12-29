import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import path from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createLogger, noteAttendedWait } from '@zenone/pi-logger';
import { isAttended } from '@zenone/pi-selector';
import {
	createDefaultRepoProvider,
	safeCloneSessionCheckpointStorage,
	bindSessionRepo,
	getRepoDir,
	listCheckpointStorageManifests,
	purgeSessionCheckpointStorage,
	resolveSessionCheckpointStorage,
} from './engine';
import type { RepoProvider, CheckpointConfig, CheckpointEntry } from './engine';
import { loadRewindConfig, toCheckpointConfig, type RewindConfig } from './config';
import { errorMessage, isRecord } from './util';
import { extractPrompt, findLastUserEntry } from './utils/prompt';
import { registerCheckpointStorageCommand } from './commands/checkpoint';
import { registerRewind } from './commands/rewind';
import { AutoCheckpointProducer, type AutoCheckpointAssistantStopReason } from './auto-checkpoint';
import { RewindSessionRuntimeState } from './session-runtime-state';
import { getTreeEventRecord, toTreeEntryRecords } from './utils/tree-entry';
import {
	CHECKPOINT_SESSION_STORAGE_MISSING_MESSAGE,
	CHECKPOINT_STORAGE_MISSING_MESSAGE,
	buildBranchToEntry,
	clearCodeRestoreWarning,
	configureRepo,
	createAutoCheckpointProducer,
	createEventCheckpointCapturer,
	findCleanCheckpointCommit,
	findLatestBranchCheckpointFromList,
	hasCheckpointFileChanges,
	mergeCheckpointEntries,
	needsCodeSync,
	notifySafeCheckoutFailure,
	notifyUnusableResumeStorage,
	rememberCheckpointFileChanges,
	resolveBranchCodeCommit,
	resolveTreeTargetCommit,
	restoreCloneCodeState,
	restoreForkCodeState,
	safeRestoreTreeCodeState,
	showCodeRestoreWarning,
	syncCheckpointStorageManifest,
	type ForkIntent,
	type RestoreRepoResult,
} from './index-helpers';

const log = createLogger('pi-rewind');

export interface PiRewindBridge {
	/** 跳过本会话下一次 tree 导航的文件回滚（ask 提示 + always 自动恢复均跳过）。 */
	suppressTreeRestore(sessionId: string): void;
	/** 清除抑制（调用方放在 navigateTree 的 finally 里，防泄漏）。 */
	clearSuppressTreeRestore(sessionId: string): void;
}

declare global {
	// eslint-disable-next-line no-var
	var __piRewind: PiRewindBridge | undefined;
}

export function isForkIntentRecord(value: unknown): value is Record<string, unknown> {
	return isRecord(value);
}

export function isForkIntent(value: unknown): value is ForkIntent {
	if (!isForkIntentRecord(value)) return false;

	return (
		typeof value.entryId === 'string' &&
		(value.position === 'before' || value.position === 'at') &&
		(value.restoreCode === undefined || typeof value.restoreCode === 'boolean')
	);
}

export function getForkIntentPath(sessionFile: string | undefined): string {
	return path.join(getRepoDir(sessionFile), 'fork-intent.json');
}

export async function writeForkIntent(
	sessionFile: string | undefined,
	intent: ForkIntent | undefined,
): Promise<void> {
	if (!sessionFile || !intent) return;

	const intentPath = getForkIntentPath(sessionFile);
	await mkdir(path.dirname(intentPath), { recursive: true });
	await writeFile(intentPath, JSON.stringify(intent), 'utf8'); // config-exempt: fork-intent 跨事件通信，非插件配置
}

export async function readForkIntent(
	sessionFile: string | undefined,
): Promise<ForkIntent | undefined> {
	if (!sessionFile) return undefined;

	try {
		const intentPath = getForkIntentPath(sessionFile);
		const raw = await readFile(intentPath, 'utf8');
		await rm(intentPath, { force: true });
		const parsed: unknown = JSON.parse(raw);
		return isForkIntent(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function isAssistantStopReason(value: unknown): value is AutoCheckpointAssistantStopReason {
	return (
		value === 'stop' ||
		value === 'length' ||
		value === 'toolUse' ||
		value === 'error' ||
		value === 'aborted'
	);
}

async function pruneExpiredStorages(
	retentionDays: number,
	activeSessionFile: string | undefined,
): Promise<number> {
	if (retentionDays <= 0) return 0;
	const manifests = await listCheckpointStorageManifests();
	const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
	let pruned = 0;
	for (const record of manifests) {
		const modifiedAt = new Date(record.modifiedAt).getTime();
		if (Number.isNaN(modifiedAt) || modifiedAt >= cutoffMs) continue;
		const result = await purgeSessionCheckpointStorage(record.repoDir, activeSessionFile);
		if (result.ok) pruned++;
	}
	return pruned;
}

/**
 * Pi extension entry point — sets up automatic per-turn checkpoints
 * and registers the `/rewind` command.
 *
 * @param pi - Extension API.
 * @param provider - Optional repo provider for testing. Defaults to a
 *   Map-backed adapter that binds repos per session id.
 */
export default function (pi: ExtensionAPI, provider?: RepoProvider) {
	const repos = provider ?? createDefaultRepoProvider();

	const runtime = new RewindSessionRuntimeState();

	globalThis.__piRewind = {
		suppressTreeRestore: (sessionId) => runtime.treeRestores.suppress(sessionId),
		clearSuppressTreeRestore: (sessionId) => runtime.treeRestores.clearSuppression(sessionId),
	};

	async function getOrCreateAutoCheckpointProducer(
		sessionId: string,
		ctx: ExtensionContext,
		config: RewindConfig,
	): Promise<AutoCheckpointProducer | undefined> {
		const existing = runtime.producers.getOrUndefined(sessionId);
		if (existing) return existing;
		/* v8 ignore next */
		if (!config.enabled || config.checkpointTrigger !== 'message') return undefined;

		const cpConfig = toCheckpointConfig(config);
		const repo = await bindSessionRepo(
			sessionId,
			ctx.sessionManager.getSessionFile(),
			ctx.cwd,
			repos,
			{ exclude: cpConfig.exclude },
		);
		configureRepo(repo, cpConfig);

		const producer = createAutoCheckpointProducer(
			repo,
			cpConfig,
			resolveBranchCodeCommit(
				ctx.sessionManager.getEntries(),
				toTreeEntryRecords(ctx.sessionManager.getBranch()),
			),
		);
		runtime.producers.set(sessionId, producer);
		return producer;
	}

	async function resolveRepoForRestore(
		sessionId: string,
		sessionFile: string | undefined,
		cwd: string,
		config: CheckpointConfig,
	): Promise<RestoreRepoResult> {
		const storage = await resolveSessionCheckpointStorage({ sessionFile, cwd });
		if (!storage.ok) return { ok: false, reason: 'not-found' };

		const repo = await bindSessionRepo(sessionId, sessionFile, cwd, repos);
		/* v8 ignore next */
		if (!repo) return { ok: false, reason: 'not-found' };

		configureRepo(repo, config);
		try {
			await repo.lockedSetExclude(config.exclude);
		} catch (error) {
			return { ok: false, reason: 'unusable', message: errorMessage(error) };
		}

		return { ok: true, repo };
	}

	async function appendCheckpoint(
		sessionId: string,
		sessionFile: string | undefined,
		cwd: string,
		entries: readonly SessionEntry[],
		entry: CheckpointEntry,
	): Promise<void> {
		if (runtime.lastCheckpointTurnIds.getOrUndefined(sessionId) === entry.turnId) return;
		runtime.lastCheckpointTurnIds.set(sessionId, entry.turnId);
		rememberCheckpointFileChanges(runtime.sessionHasCheckpointFileChanges, sessionId, [entry]);
		const checkpointEntries = runtime.sessionCheckpointEntries.get(
			sessionId,
			Array<CheckpointEntry>,
		);
		runtime.sessionCheckpointEntries.set(sessionId, [...checkpointEntries, entry]);
		runtime.sessionSyncedCodeCommits.set(sessionId, entry.afterCommit);
		pi.appendEntry('pi-checkpoint', entry);
		log.info(
			'checkpoint finalized turnId=%s before=%s after=%s files=%d',
			entry.turnId,
			entry.beforeCommit,
			entry.afterCommit,
			entry.fileCount,
		);
		await syncCheckpointStorageManifest(sessionFile, sessionId, cwd, entries, entry.prompt);
	}

	let pendingForkIntent: ForkIntent | undefined;

	pi.on('session_before_fork', async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		await createEventCheckpoint(sessionId, ctx, event.position === 'at' ? 'clone' : 'fork');
		const config = runtime.getSessionConfig(sessionId);
		const mode = event.position === 'at' ? config.restoreOnClone : config.restoreOnFork;
		let restoreCode = mode === 'always';
		if (
			mode === 'ask' &&
			// 在场判定（ADR-0068 D7）：远端豁免模式生效时无人应答，按不恢复处理
			isAttended(ctx) &&
			hasCheckpointFileChanges(ctx.sessionManager.getEntries())
		) {
			const choice = await ctx.ui.select('同步文件？', ['是', '否']);
			restoreCode = choice === '是';
		}
		pendingForkIntent = {
			entryId: event.entryId,
			position: event.position,
			restoreCode,
		};
	});

	pi.on('session_shutdown', async (event, ctx) => {
		await finalizeCheckpointForSession(ctx, { force: true });
		if (event.reason === 'fork') {
			await writeForkIntent(event.targetSessionFile, pendingForkIntent);
		}
		pendingForkIntent = undefined;
	});

	pi.on('session_start', async (event, ctx) => {
		const sessionFile = ctx.sessionManager.getSessionFile();
		const sessionId = ctx.sessionManager.getSessionId();

		const config = loadRewindConfig(ctx.cwd);
		runtime.sessionConfigs.set(sessionId, config);
		runtime.sessionFiles.set(sessionId, sessionFile);
		runtime.sessionCwds.set(sessionId, ctx.cwd);
		runtime.sessionNotifiers.set(sessionId, ctx.hasUI ? ctx.ui : undefined);
		clearCodeRestoreWarning(ctx.hasUI ? ctx.ui : undefined);
		log.info(
			'session_start reason=%s trigger=%s restoreOnTree=%s restoreOnFork=%s retentionDays=%d',
			event.reason,
			config.checkpointTrigger,
			config.restoreOnTree,
			config.restoreOnFork,
			config.retentionDays,
		);
		void pruneExpiredStorages(config.retentionDays, sessionFile)
			.then((pruned) => {
				if (pruned > 0) log.info('retention GC pruned %d storages', pruned);
			})
			.catch((err) => log.warn('retention GC failed: %s', errorMessage(err)));

		if (event.reason === 'fork') {
			const entries = ctx.sessionManager.getEntries();
			runtime.resetSession(sessionId, entries, ctx.sessionManager.getBranch(), false);
			const forkIntent = await readForkIntent(sessionFile);
			if (!event.previousSessionFile) return;

			const cpConfig = toCheckpointConfig(config);
			const storage = await safeCloneSessionCheckpointStorage({
				previousSessionFile: event.previousSessionFile,
				sessionFile,
				cwd: ctx.cwd,
				exclude: cpConfig.exclude,
			});

			if (!storage.ok) return;

			configureRepo(storage.repo, cpConfig);
			repos.setRepo(sessionId, storage.repo);
			runtime.producers.set(
				sessionId,
				createAutoCheckpointProducer(
					storage.repo,
					cpConfig,
					resolveBranchCodeCommit(
						entries,
						toTreeEntryRecords(ctx.sessionManager.getBranch()),
					),
				),
			);

			await syncCheckpointStorageManifest(sessionFile, sessionId, ctx.cwd, entries);
			if (forkIntent?.position === 'at') {
				if (forkIntent?.restoreCode) {
					const restoredCommit = await restoreCloneCodeState(
						storage.repo,
						entries,
						forkIntent.entryId,
						ctx.hasUI ? ctx.ui : undefined,
					);
					if (restoredCommit)
						runtime.sessionSyncedCodeCommits.set(sessionId, restoredCommit);
				}
			} else if (forkIntent?.restoreCode) {
				const restoredCommit = await restoreForkCodeState(
					storage.repo,
					entries,
					ctx.sessionManager.getBranch(),
					forkIntent?.entryId,
					ctx.hasUI ? ctx.ui : undefined,
				);
				if (restoredCommit) runtime.sessionSyncedCodeCommits.set(sessionId, restoredCommit);
			}
			return;
		}

		const sessionEntries = ctx.sessionManager.getEntries();
		runtime.resetSession(
			sessionId,
			sessionEntries,
			ctx.sessionManager.getBranch(),
			event.reason === 'resume' || event.reason === 'startup',
		);

		if (event.reason === 'resume' || event.reason === 'startup') {
			const storage = await resolveSessionCheckpointStorage({ sessionFile, cwd: ctx.cwd });
			if (!storage.ok && hasCheckpointFileChanges(sessionEntries)) {
				showCodeRestoreWarning(
					ctx.hasUI ? ctx.ui : undefined,
					CHECKPOINT_SESSION_STORAGE_MISSING_MESSAGE,
				);
			}
		}

		if ((event.reason === 'resume' || event.reason === 'startup') && config.restoreOnResume) {
			const entries = ctx.sessionManager.getEntries();
			const targetCommit = resolveTreeTargetCommit(
				entries,
				ctx.sessionManager.getBranch(),
				undefined,
			);
			if (!targetCommit) return;

			const restoreRepo = await resolveRepoForRestore(
				sessionId,
				sessionFile,
				ctx.cwd,
				toCheckpointConfig(config),
			);
			if (!restoreRepo.ok) {
				if (restoreRepo.reason === 'not-found') {
					showCodeRestoreWarning(
						ctx.hasUI ? ctx.ui : undefined,
						CHECKPOINT_STORAGE_MISSING_MESSAGE,
					);
				} else {
					notifyUnusableResumeStorage(
						ctx.hasUI ? ctx.ui : undefined,
						restoreRepo.message,
					);
				}
				return;
			}

			await syncCheckpointStorageManifest(sessionFile, sessionId, ctx.cwd, sessionEntries);

			const result = await restoreRepo.repo.safeCheckout(targetCommit);
			if (result.ok) {
				runtime.sessionSyncedCodeCommits.set(sessionId, targetCommit);
			} else {
				notifySafeCheckoutFailure(
					ctx.hasUI ? ctx.ui : undefined,
					result,
					"Skipped file restore because the workspace has changes that are not captured by this session's checkpoint history.",
					'Could not verify the workspace is clean. Clean up workspace changes before resuming checkpoint state.',
					'Resume file restore failed',
					'Resume file restore failed and rollback also failed',
				);
			}
		}
	});

	async function finalizeCheckpointForSession(
		ctx: ExtensionContext,
		options?: { readonly force?: boolean },
	): Promise<void> {
		const sessionId = ctx.sessionManager.getSessionId();
		await runtime.sessionTasks.run(sessionId, async () => {
			const producer = runtime.producers.getOrUndefined(sessionId);
			if (!producer) return;
			if (!options?.force && !producer.shouldFinalizeOnAgentEnd()) return;

			const result = await producer.finalizeRun();
			if (result.ok) {
				const sessionFile =
					runtime.sessionFiles.getOrUndefined(sessionId) ??
					ctx.sessionManager.getSessionFile?.();
				const cwd = runtime.sessionCwds.getOrUndefined(sessionId) ?? ctx.cwd;
				await appendCheckpoint(
					sessionId,
					sessionFile,
					cwd,
					ctx.sessionManager.getEntries(),
					result.entry,
				);
				return;
			}

			if (result.message && ctx.hasUI) {
				ctx.ui.notify(result.message, 'warning');
			}
		});
	}

	/** 后台 checkpoint 任务失败：记 warn，有 UI 时同时提示用户（避免快照丢失静默） */
	function reportBackgroundFailure(ctx: ExtensionContext, label: string, err: unknown): void {
		const reason = errorMessage(err);
		log.warn('%s failed: %s', label, reason);
		if (ctx.hasUI) {
			ctx.ui.notify(`pi-rewind: ${label} failed: ${reason}`, 'warning');
		}
	}

	/** 入队一个会话任务并在成功/失败时消化错误（不阻塞调用方） */
	function enqueueSessionTask(
		sessionId: string,
		label: string,
		ctx: ExtensionContext,
		task: () => Promise<void>,
	): void {
		runtime.sessionTasks.run(sessionId, task).catch((err) => {
			reportBackgroundFailure(ctx, label, err);
		});
	}

	async function startCheckpointForLatestUser(
		sessionId: string,
		ctx: ExtensionContext,
	): Promise<void> {
		await runtime.sessionTasks.run(sessionId, async () => {
			const config = runtime.getSessionConfig(sessionId);
			if (!config.enabled || config.checkpointTrigger !== 'message') return;

			const leaf = findLastUserEntry(ctx.sessionManager.getBranch());
			if (!leaf) return;

			const producer = await getOrCreateAutoCheckpointProducer(sessionId, ctx, config);
			/* c8 ignore next */
			if (!producer) return;

			const result = await producer.turnStart({
				userEntryId: leaf.id,
				prompt: extractPrompt(leaf),
			});

			if (result.ok) {
				for (const entry of result.entries) {
					await appendCheckpoint(
						sessionId,
						ctx.sessionManager.getSessionFile(),
						ctx.cwd,
						ctx.sessionManager.getEntries(),
						entry,
					);
				}
				return;
			}

			if (ctx.hasUI) {
				ctx.ui.notify(result.message, 'warning');
			}
		});
	}

	async function createEventCheckpoint(
		sessionId: string,
		ctx: ExtensionContext,
		label: string,
	): Promise<void> {
		await runtime.sessionTasks.run(sessionId, async () => {
			const config = runtime.getSessionConfig(sessionId);
			if (!config.enabled || config.checkpointTrigger !== 'event') return;

			const leaf = findLastUserEntry(ctx.sessionManager.getBranch());
			const userEntryId = leaf?.id ?? label;
			const prompt = leaf ? extractPrompt(leaf) : label;

			const cpConfig = toCheckpointConfig(config);
			const repo = await bindSessionRepo(
				sessionId,
				ctx.sessionManager.getSessionFile(),
				ctx.cwd,
				repos,
				{ exclude: cpConfig.exclude },
			);
			configureRepo(repo, cpConfig);

			const capturer = createEventCheckpointCapturer(repo, cpConfig);
			const result = await capturer.capture(userEntryId, prompt);
			if (result.ok) {
				await appendCheckpoint(
					sessionId,
					ctx.sessionManager.getSessionFile(),
					ctx.cwd,
					ctx.sessionManager.getEntries(),
					result.entry,
				);
				return;
			}

			log.warn('event checkpoint skipped: %s', result.message);
		});
	}

	pi.on('input', async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		clearCodeRestoreWarning(
			ctx.hasUI ? ctx.ui : runtime.sessionNotifiers.getOrUndefined(sessionId),
		);
	});

	pi.on('message_start', (event, ctx) => {
		if (event.message.role !== 'assistant') return;

		const sessionId = ctx.sessionManager.getSessionId();
		// 后台启动（不阻塞首字流式输出）：首次 git init + 基线 commit 耗时与模型思考并行。
		// startCheckpointForLatestUser 自身会同步入队（sessionTasks.run），这里只吞掉错误。
		// tool_call / agent_end / tree / fork / rewind 都经同一队列做屏障。
		void startCheckpointForLatestUser(sessionId, ctx).catch((err) => {
			reportBackgroundFailure(ctx, 'start checkpoint', err);
		});
	});

	pi.on('message_end', (event, ctx) => {
		if (event.message.role !== 'assistant') return;
		const stopReason = 'stopReason' in event.message ? event.message.stopReason : undefined;
		if (!isAssistantStopReason(stopReason)) return;

		const sessionId = ctx.sessionManager.getSessionId();
		// 只入队不等待：排在后台 checkpoint 之后，保证顺序，但不阻塞消息落盘。
		enqueueSessionTask(sessionId, 'record stop reason', ctx, async () => {
			const producer = runtime.producers.getOrUndefined(sessionId);
			if (!producer) return;
			producer.recordAssistantStopReason(stopReason);
		});
	});

	pi.on('turn_end', (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		enqueueSessionTask(sessionId, 'turn end', ctx, async () => {
			const producer = runtime.producers.getOrUndefined(sessionId);
			if (!producer) return;

			const leaf = findLastUserEntry(ctx.sessionManager.getBranch());
			if (!leaf) return;

			await producer.turnEnd({
				userEntryId: leaf.id,
				prompt: extractPrompt(leaf),
			});
		});
	});

	// 写前屏障：任何工具调用前先等前面已入队的 checkpoint 任务完成，
	// 保证「file-modifying tool 执行前 before 快照已就绪」。
	pi.on('tool_call', async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const startedAt = Date.now();
		await runtime.sessionTasks.run(sessionId, async () => {});
		// 等后台 checkpoint 属于约定内的交互等待（不是钩子自身开销）：
		// 上报给 pi-logger 从 hook overhead 中扣除，避免首轮工具调用误报慢钩子。
		const waitedMs = Date.now() - startedAt;
		if (waitedMs > 0) noteAttendedWait(event.toolCallId, waitedMs);
	});

	pi.on('agent_end', async (_event, ctx) => {
		await finalizeCheckpointForSession(ctx);
	});

	pi.on('session_before_tree', async (event, ctx) => {
		const treeEvent = getTreeEventRecord(event);
		const targetId = treeEvent?.targetId;
		if (!targetId) return;

		const sessionId = ctx.sessionManager.getSessionId();
		if (!runtime.startTreeNavigation(sessionId, targetId)) return;

		// Summarise or Summarize with custom prompt → behave like native /tree
		// (conversation-only navigation, no file restore).
		// When userWantsSummary is undefined (e.g. legacy pi-coding-agent),
		// treat it as "not explicitly requesting summary" so that restoreOnTree
		// settings can still apply.
		if (treeEvent.userWantsSummary === true) return;

		await finalizeCheckpointForSession(ctx, { force: true });
		await createEventCheckpoint(sessionId, ctx, 'tree');
		await runtime.planTreeCodeRestore({
			sessionId,
			targetId,
			entries: ctx.sessionManager.getEntries(),
			currentBranch: toTreeEntryRecords(ctx.sessionManager.getBranch()),
			hasUI: ctx.hasUI,
			ui: ctx.hasUI ? ctx.ui : undefined,
		});
	});

	pi.on('session_tree', async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (runtime.treeRestores.consumeSuppressedTree(sessionId)) return;

		const restoreIntent = runtime.treeRestores.consumePending(sessionId);
		const restoreUi = runtime.treeRestores.consumeNotifier(
			sessionId,
			ctx.hasUI ? ctx.ui : undefined,
			runtime.sessionNotifiers.getOrUndefined(sessionId),
		);
		const config = runtime.getSessionConfig(sessionId);
		const treeRestoreMode = runtime.getSessionTreeRestoreMode(sessionId);
		if (restoreIntent?.mode === 'Restore conversation') return;
		if (!restoreIntent && treeRestoreMode !== 'always') return;

		const entries = ctx.sessionManager.getEntries();
		const checkpoints = mergeCheckpointEntries(
			entries,
			runtime.sessionCheckpointEntries.getOrUndefined(sessionId),
		);
		const treeEvent = getTreeEventRecord(event);
		const currentBranch = toTreeEntryRecords(ctx.sessionManager.getBranch());
		const oldLeafId = treeEvent?.oldLeafId;
		const oldBranch = oldLeafId ? buildBranchToEntry(entries, oldLeafId) : currentBranch;
		const targetId = restoreIntent?.targetId;
		const targetLeafId = targetId ?? treeEvent?.newLeafId;
		const targetBranch = targetLeafId
			? buildBranchToEntry(entries, targetLeafId)
			: currentBranch;
		const targetCommit =
			restoreIntent?.targetCommit ??
			resolveTreeTargetCommit(entries, targetBranch, targetId, checkpoints);
		if (
			!needsCodeSync(runtime.sessionSyncedCodeCommits.getOrUndefined(sessionId), targetCommit)
		)
			return;

		const cwd = runtime.sessionCwds.getOrUndefined(sessionId) ?? ctx.cwd;
		const sessionFileForRestore =
			runtime.sessionFiles.getOrUndefined(sessionId) ?? ctx.sessionManager.getSessionFile();
		clearCodeRestoreWarning(restoreUi);
		const restoreRepo = await resolveRepoForRestore(
			sessionId,
			sessionFileForRestore,
			cwd,
			toCheckpointConfig(config),
		);
		if (!restoreRepo.ok) {
			if (restoreRepo.reason === 'not-found') {
				showCodeRestoreWarning(restoreUi, CHECKPOINT_STORAGE_MISSING_MESSAGE);
			} else {
				notifyUnusableResumeStorage(restoreUi, restoreRepo.message);
			}
			return;
		}
		const repo = restoreRepo.repo;

		const dirtyBaseCommit =
			treeRestoreMode === 'always'
				? undefined
				: ((await findCleanCheckpointCommit(repo, checkpoints)) ??
					findLatestBranchCheckpointFromList(checkpoints, oldBranch)?.afterCommit);

		const restored = await safeRestoreTreeCodeState(
			repo,
			targetCommit,
			dirtyBaseCommit,
			restoreUi,
		);
		if (restored && targetCommit) {
			runtime.sessionSyncedCodeCommits.set(sessionId, targetCommit);
		}
	});

	registerCheckpointStorageCommand(pi);
	registerRewind(
		pi,
		async (sessionId) => {
			const config = runtime.getSessionConfig(sessionId);
			const sessionFileForRestore = runtime.sessionFiles.getOrUndefined(sessionId);
			const cwd = runtime.sessionCwds.getOrUndefined(sessionId);
			if (!cwd) {
				return {
					ok: false,
					message: 'Checkpoint extension is not ready for this session.',
					level: 'warning',
				};
			}

			const restoreRepo = await resolveRepoForRestore(
				sessionId,
				sessionFileForRestore,
				cwd,
				toCheckpointConfig(config),
			);
			if (restoreRepo.ok) return { ok: true, repo: restoreRepo.repo };
			if (restoreRepo.reason === 'not-found') {
				return {
					ok: false,
					message:
						'Files were not restored because checkpoint storage for this session is missing. Conversation restore is still available.',
					level: 'warning',
				};
			}

			return {
				ok: false,
				message: `Checkpoint storage could not be prepared for rewind: ${restoreRepo.message}`,
				level: 'error',
			};
		},
		(sessionId) => {
			runtime.treeRestores.suppress(sessionId);
		},
		(sessionId) => {
			runtime.treeRestores.clearSuppression(sessionId);
		},
		(sessionId) => runtime.sessionSyncedCodeCommits.getOrUndefined(sessionId),
		(sessionId, commitHash) => {
			runtime.sessionSyncedCodeCommits.set(sessionId, commitHash);
		},
		async (ctx) => {
			await finalizeCheckpointForSession(ctx, { force: true });
		},
	);
}
