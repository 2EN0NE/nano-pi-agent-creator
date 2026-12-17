/**
 * [pi-model-router patch-17] v1 可靠性状态的**一次性**迁移来源（票 09）。
 *
 * 背景：ADR-0172 D5 把运行态从 `cwd/.pi/bifrost-*` 搬到用户级 runtime 后，旧文件不再被读写
 * （只 warn 一次）。但可靠性 v1→v2 迁移必须**读一次**旧文件，否则升级用户的历史冷却/失败
 * 记录会静默丢失——「冷却是安全网」，丢了意味着立刻重打一个正在冷却的模型。
 *
 * 规则（与票 09 的验收一致）：
 *   1. 配置里显式给了 `reliability.path` → 只认它（用户自己指了地方，不去猜）。
 *   2. 否则先看新位置的 v1 文件；再退到旧 `cwd/.pi/bifrost-reliability.json`。
 *   3. 旧文件只在**没有迁移标记**时读一次；成功后写标记，此后永不再读。
 *   4. 失败要把文件名写进日志，不许静默丢弃。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { logInfo, logWarn } from "./logging.ts";
import { readJsonFile, resolveStoragePath, writeJsonFile } from "./storage.ts";
import { runtimeFile } from "./router-paths.ts";

export interface ReliabilityMigrationMarker {
	readonly version: 1;
	readonly migratedAt: string;
	/** 被迁移的旧文件绝对路径 */
	readonly source: string;
	/** 迁移时源文件里的模型记录数（审计用，不含任何失败原因/来源原文） */
	readonly models: number;
}

const MARKER_NAME = "reliability-v1-migrated.json";

export function legacyV1SourcePath(cwd: string): string {
	return join(cwd, ".pi", "bifrost-reliability.json");
}

/**
 * v1 可靠性文件的「当前」位置（`reliability.path` 覆盖，否则默认相对路径重定向到用户级 runtime）。
 * 票 10 删净 v1 后，`bifrost-reliability.json` 字面量只允许出现在迁移代码里——本函数是该收口点。
 */
export function v1ReliabilitySourcePath(cwd: string, configuredPath?: string): string {
	return resolveStoragePath(cwd, configuredPath, ".pi/bifrost-reliability.json");
}

export function migrationMarkerPath(cwd: string): string {
	return runtimeFile(MARKER_NAME, cwd, MARKER_NAME);
}

export function readMigrationMarker(cwd: string): ReliabilityMigrationMarker | undefined {
	const raw = readJsonFile<unknown>(migrationMarkerPath(cwd));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const marker = raw as Record<string, unknown>;
	if (marker.version !== 1 || typeof marker.source !== "string" || typeof marker.migratedAt !== "string") {
		return undefined;
	}
	return {
		version: 1,
		migratedAt: marker.migratedAt,
		source: marker.source,
		models: typeof marker.models === "number" ? marker.models : 0,
	};
}

export function writeMigrationMarker(
	cwd: string,
	input: { readonly source: string; readonly models: number; readonly now?: Date },
): boolean {
	const marker: ReliabilityMigrationMarker = {
		version: 1,
		migratedAt: (input.now ?? new Date()).toISOString(),
		source: input.source,
		models: input.models,
	};
	try {
		writeJsonFile(migrationMarkerPath(cwd), marker);
		return true;
	} catch (error) {
		logWarn(
			`[bifrost] reliability migration marker could not be written (${migrationMarkerPath(cwd)}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return false;
	}
}

export interface MigrationSourceSelection {
	/** 要读的 v1 文件；undefined = 没有可迁移的来源 */
	readonly path?: string;
	/** 该来源是「旧 cwd 文件」还是「新位置」 */
	readonly kind?: "legacy" | "current";
	/** 不迁移时的原因（用于日志，不静默） */
	readonly reason?: "configured_missing" | "current_missing" | "already_migrated" | "none";
}

/**
 * 选迁移来源。`currentPath` 由 `reliabilityPath()` 给出（可能是用户配置的绝对路径）。
 * 旧文件被读过一次后由标记挡住——这是「不再读」的唯一判据，不靠猜、不靠时间戳。
 */
export function selectMigrationSource(
	cwd: string,
	currentPath: string,
	marker: ReliabilityMigrationMarker | undefined = readMigrationMarker(cwd),
): MigrationSourceSelection {
	if (existsSync(currentPath)) return { path: currentPath, kind: "current" };
	const legacy = legacyV1SourcePath(cwd);
	if (!existsSync(legacy)) return { reason: "current_missing" };
	if (marker) {
		logInfo(
			`[bifrost] legacy reliability v1 file ${legacy} already migrated at ${marker.migratedAt}; not read again`,
		);
		return { reason: "already_migrated" };
	}
	return { path: legacy, kind: "legacy" };
}

/** 迁移成功后调用：写标记并把「读了哪个文件」记进日志（可审计）。 */
export function noteLegacyMigrationComplete(
	cwd: string,
	source: string,
	models: number,
): void {
	writeMigrationMarker(cwd, { source, models });
	logInfo(`[bifrost] migrated legacy reliability v1 state from ${source} (${models} model record(s))`);
}

/** 迁移失败时点名文件（票 09 第三条：不许静默丢弃）。 */
export function noteLegacyMigrationFailure(cwd: string, source: string, error: unknown): void {
	logWarn(
		`[bifrost] reliability v1 migration failed for ${source}; the file was left untouched: ${
			error instanceof Error ? error.message : String(error)
		} (marker ${migrationMarkerPath(cwd)} not written)`,
	);
}
