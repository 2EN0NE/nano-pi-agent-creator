import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import {
	abSummaryLines,
	collectTuningSuggestions,
	confirmSuggestion,
	dismissSuggestion,
	loadTuningState,
	markApplied,
	markUndone,
	previewSuggestion,
	rememberPendingSuggestions,
	saveTuningState,
	tuningSuggestionLines,
	undoSuggestion,
} from "../../../ab-insights.ts";
import type { TuningTarget } from "../../../ab-insights.ts";
import { loadConfigForReload } from "../../../config-load.ts";
import { modelProfilesPath, validateModelProfiles } from "../../../model-profiles.ts";
import { routerConfigFiles } from "../../../router-paths.ts";
import { reloadBifrostConfig } from "../../../commands.ts";
import type { BifrostState } from "../state.ts";
import { panelConfigError, projectShadowedPaths, restoreFile } from "./panel-config.ts";
import { uiBusy, uiDone, uiResult } from "./host-ops.ts";
import { formatLocalTime } from "../../../zh-copy.ts";

// Pi adapter handler for /model-router ab: read-only A/B summary via pi-lab
// public ExperimentAPI (weak dependency; degrades gracefully when absent) and
// human-confirmed tuning suggestions (apply / dismiss / undo).
// 写入合同与面板「配置」视图一致：项目级遮蔽检查 → 原子写 → 校验 → reload，失败恢复原文件。

type JsonDoc = Record<string, unknown>;

function isPlainRecord(value: unknown): value is JsonDoc {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readJsonDocForCheck(path: string): JsonDoc {
	if (!existsSync(path)) return {};
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isPlainRecord(parsed)) throw new Error("目标文件不是 JSON 对象");
	return parsed;
}

function readTextOrNull(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function setAtPath(doc: JsonDoc, path: readonly string[], value: unknown): void {
	let current: JsonDoc = doc;
	for (let i = 0; i < path.length - 1; i++) {
		const key = path[i]!;
		if (!isPlainRecord(current[key])) current[key] = {};
		current = current[key] as JsonDoc;
	}
	current[path[path.length - 1]!] = value;
}

function isUserConfigTarget(file: string): boolean {
	return file === routerConfigFiles(process.cwd()).userFile;
}

/**
 * 写前遮蔽检查：项目级配置若在同一叶子路径声明了值，用户级写入会被静默压过，
 * 必须拒写并点名键（与面板写入合同一致）。
 */
function checkProjectShadow(target: TuningTarget, value: unknown): string | undefined {
	if (!isUserConfigTarget(target.file)) return undefined;
	try {
		const before = readJsonDocForCheck(target.file);
		const next = JSON.parse(JSON.stringify(before)) as JsonDoc;
		setAtPath(next, target.configPath, value);
		const shadowed = projectShadowedPaths(process.cwd(), before, next);
		if (shadowed.length > 0) {
			return `保存被拒：项目级配置声明了 ${shadowed.join("、")}，会压过用户级写入；请改项目级配置或先删掉该键`;
		}
		return undefined;
	} catch (error) {
		return `保存被拒：${errorMessage(error)}`;
	}
}

/**
 * 写后合同：配置校验 + 重载（或评分档案严格校验）；失败恢复写入前的原文并返回可展示原因。
 * 成功返回 undefined。
 */
function validateAndReloadAfterWrite(
	ctx: ExtensionContext,
	state: BifrostState,
	target: TuningTarget,
	previousContent: string | null,
): string | undefined {
	const cwd = process.cwd();
	if (target.file === modelProfilesPath(cwd)) {
		let error: string | undefined;
		try {
			error = validateModelProfiles(JSON.parse(readFileSync(target.file, "utf8")));
		} catch (parseError) {
			error = errorMessage(parseError);
		}
		if (error === undefined) return undefined;
		const restored = restoreFile(target.file, previousContent);
		return restored.ok
			? `保存被拒：评分档案校验失败（${error}）；已恢复原文件`
			: `保存被拒：评分档案校验失败（${error}）；回滚失败（${restored.message}），请手工检查 ${target.file}`;
	}
	if (!isUserConfigTarget(target.file)) {
		return `注意：目标文件 ${target.file} 不是用户级 config.json，运行中的路由配置未重载，请自行确认。`;
	}
	const configError = panelConfigError(loadConfigForReload(cwd, state.extensionDir));
	if (configError !== undefined) {
		const restored = restoreFile(target.file, previousContent);
		return restored.ok
			? `保存被拒：${configError}；已恢复原文件`
			: `保存被拒：${configError}；回滚失败（${restored.message}），请手工检查 ${target.file}`;
	}
	if (!reloadBifrostConfig(state, ctx)) {
		const restored = restoreFile(target.file, previousContent);
		return restored.ok
			? "配置未通过校验或重载失败；已恢复原文件"
			: `配置未通过校验或重载失败；回滚失败（${restored.message}），请手工检查 ${target.file}`;
	}
	return undefined;
}

async function handleAbUndo(
	ctx: ExtensionContext,
	state: BifrostState,
	tuning: ReturnType<typeof loadTuningState>,
	id: string,
): Promise<void> {
	const entry = (tuning.applied ?? []).find((item) => item.id === id);
	if (!entry) {
		await uiResult(ctx, "A/B 效果摘要", [`未找到已应用的建议 ${id}。`]);
		return;
	}
	const shadow = checkProjectShadow(entry.suggestion.target, entry.suggestion.target.previous);
	if (shadow) {
		await uiResult(ctx, "A/B 效果摘要", [shadow]);
		return;
	}
	const beforeRaw = readTextOrNull(entry.suggestion.target.file);
	const result = undoSuggestion(entry.suggestion);
	if (!result.ok) {
		await uiResult(ctx, "A/B 效果摘要", [result.message]);
		return;
	}
	const postFailure = validateAndReloadAfterWrite(ctx, state, entry.suggestion.target, beforeRaw);
	if (postFailure) {
		// 回滚已发生：只呈现失败/恢复提示，不输出与之矛盾的「已撤销」文案。
		await uiResult(ctx, "A/B 效果摘要", [postFailure]);
		return;
	}
	let recordNote = "已重载配置。";
	try {
		saveTuningState(markUndone(tuning, id));
	} catch (error) {
		recordNote = `但调优状态写入失败（${errorMessage(error)}）：已应用记录与拒绝列表未更新，请手工核对。`;
	}
	await uiResult(ctx, "A/B 效果摘要", [result.message, recordNote]);
}

async function handleAbDismiss(
	ctx: ExtensionContext,
	tuning: ReturnType<typeof loadTuningState>,
	id: string,
): Promise<void> {
	const pending = (tuning.pending ?? []).find((item) => item.id === id);
	const applied = (tuning.applied ?? []).find((item) => item.id === id);
	if (!pending && !applied) {
		await uiResult(ctx, "A/B 效果摘要", [
			`未找到建议 ${id}（请先运行 /model-router ab 查看最新候选建议）。`,
		]);
		return;
	}
	try {
		saveTuningState(dismissSuggestion(tuning, id));
	} catch (error) {
		await uiResult(ctx, "A/B 效果摘要", [
			`拒绝失败：调优状态写入失败（${errorMessage(error)}），该建议下次仍会出现。`,
		]);
		return;
	}
	await uiResult(ctx, "A/B 效果摘要", [`已拒绝建议 ${id}（同批旧证据不再重提）。`]);
}

async function handleAbApply(
	ctx: ExtensionContext,
	state: BifrostState,
	tuning: ReturnType<typeof loadTuningState>,
	id: string,
): Promise<void> {
	const suggestion = tuning.pending?.find((item) => item.id === id);
	if (!suggestion) {
		await uiResult(ctx, "A/B 效果摘要", [
			`未找到候选建议 ${id}（请先运行 /model-router ab 查看最新候选建议）。`,
		]);
		return;
	}
	const preview = previewSuggestion(suggestion);
	const lines = [
		`目标文件：${preview.targetFile}`,
		...preview.diff.map((line) => `  ${line}`),
		`证据时间窗：${preview.evidenceSince ? formatLocalTime(preview.evidenceSince) : "全部样本"}`,
	];
	const shadow = checkProjectShadow(suggestion.target, suggestion.target.value);
	if (shadow) {
		lines.push(shadow);
		await uiResult(ctx, "A/B 效果摘要", lines);
		return;
	}
	const result = confirmSuggestion(suggestion);
	if (!result.ok) {
		lines.push(result.message);
		await uiResult(ctx, "A/B 效果摘要", lines);
		return;
	}
	const postFailure = validateAndReloadAfterWrite(
		ctx,
		state,
		suggestion.target,
		result.previousContent ?? null,
	);
	if (postFailure) {
		// 校验/重载失败已恢复原文件：只输出恢复提示，不先宣布成功。
		lines.push(postFailure);
		await uiResult(ctx, "A/B 效果摘要", lines);
		return;
	}
	lines.push(result.message);
	lines.push("配置已重载生效。");
	try {
		saveTuningState(markApplied(tuning, suggestion));
		lines.push("已记录应用快照（可 /model-router ab undo 撤销，并推进证据时间窗）。");
	} catch (error) {
		lines.push(
			`建议已应用，但调优状态写入失败（${errorMessage(error)}）：撤销记录与证据时间窗未更新，请手工核对。`,
		);
	}
	await uiResult(ctx, "A/B 效果摘要", lines);
}

export async function handleAb(ctx: ExtensionContext, state: BifrostState, args = ""): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const action = tokens[0];
	const tuning = loadTuningState();
	if (action === "apply" || action === "undo" || action === "dismiss") {
		const id = tokens.slice(1).join(" ");
		if (!id) {
			await uiResult(ctx, "A/B 效果摘要", [`用法：/model-router ab ${action} <建议 id>`]);
			return;
		}
		if (action === "undo") return handleAbUndo(ctx, state, tuning, id);
		if (action === "dismiss") return handleAbDismiss(ctx, tuning, id);
		return handleAbApply(ctx, state, tuning, id);
	}
	// A/B 摘要与候选建议会跑多轮蒙特卡洛与全量模型臂，先给进度反馈。
	uiBusy(ctx, "正在加载 A/B 摘要…");
	try {
		const lines = [...(await abSummaryLines({ since: tuning.since }))];
		if (tuning.loadWarning) lines.unshift(tuning.loadWarning);
		let suggestions: Awaited<ReturnType<typeof collectTuningSuggestions>> = [];
		let suggestionsFailed = false;
		try {
			suggestions = await collectTuningSuggestions({ state: tuning });
		} catch (error) {
			// 边界：命令输出必须仍可读，配置解析失败以可见提示呈现（不静默当空配置）。
			suggestionsFailed = true;
			lines.push("", `候选建议读取失败：${errorMessage(error)}`);
		}
		const suggestionLines = tuningSuggestionLines(suggestions);
		if (suggestionLines.length > 0) lines.push("", ...suggestionLines);
		if (suggestions.length > 0) {
			try {
				// 记录本次展示的建议快照（含当时旧值），apply 时据此校验目标未陈旧
				saveTuningState(rememberPendingSuggestions(tuning, suggestions));
			} catch (error) {
				lines.push(
					"",
					`（提示：候选建议快照写入失败：${errorMessage(error)}；本次建议无法 apply，请修复后重试。）`,
				);
			}
		} else if (!suggestionsFailed && (tuning.pending?.length ?? 0) > 0) {
			// 最新摘要已无候选建议：清空旧 pending 快照，避免过期建议仍可被 apply
			// （生成失败时保留旧快照：失败不等于「已无候选建议」）
			try {
				saveTuningState(rememberPendingSuggestions(tuning, []));
			} catch (error) {
				lines.push(
					"",
					`（提示：旧候选建议快照清理失败：${errorMessage(error)}；请修复后重试。）`,
				);
			}
		}
		await uiResult(ctx, "A/B 效果摘要", lines);
	} finally {
		uiDone(ctx);
	}
}
