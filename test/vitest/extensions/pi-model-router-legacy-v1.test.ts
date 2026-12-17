/**
 * 票 09：旧 v1 文件只读一次 + 迁移标记 + 失败点名（`legacy-reliability-migration.ts`）。
 *
 * 这里锁住的是**判据**，不是迁移转换本身（v1→v2 的严格转换由上游 reliability-migration 用例覆盖）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	legacyV1SourcePath,
	migrationMarkerPath,
	readMigrationMarker,
	selectMigrationSource,
	writeMigrationMarker,
} from '../../../extensions/auto/pi-model-router/upstream/legacy-reliability-migration.js';

const sandboxes: string[] = [];

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), 'router-legacy-v1-'));
	sandboxes.push(dir);
	return dir;
}

function seedLegacy(cwd: string): string {
	const path = legacyV1SourcePath(cwd);
	mkdirSync(join(cwd, '.pi'), { recursive: true });
	writeFileSync(path, JSON.stringify({ version: 1, models: { 'mock-llm/a': { failures: [] } } }));
	return path;
}

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('v1 迁移来源选择', () => {
	it('新位置存在时优先用新位置，完全不看旧文件', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		seedLegacy(cwd);
		const current = join(cwd, 'current-v1.json');
		writeFileSync(current, '{"version":1,"models":{}}');

		expect(selectMigrationSource(cwd, current)).toMatchObject({
			path: current,
			kind: 'current',
		});
	});

	it('新位置不存在时读旧 cwd 文件一次（kind=legacy）', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		const legacy = seedLegacy(cwd);

		expect(selectMigrationSource(cwd, join(cwd, 'missing.json'))).toMatchObject({
			path: legacy,
			kind: 'legacy',
		});
	});

	it('有迁移标记后不再读旧文件（二次启动的唯一判据）', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		const legacy = seedLegacy(cwd);
		expect(writeMigrationMarker(cwd, { source: legacy, models: 1 })).toBe(true);

		expect(selectMigrationSource(cwd, join(cwd, 'missing.json'))).toEqual({
			reason: 'already_migrated',
		});
	});

	it('旧文件和新位置都没有时给出缺失原因，不抛错', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		expect(selectMigrationSource(cwd, join(cwd, 'missing.json'))).toEqual({
			reason: 'current_missing',
		});
	});

	it('标记落在用户级 runtime，不进 cwd', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		const marker = migrationMarkerPath(cwd);
		expect(marker.startsWith(join(cwd, 'agent'))).toBe(true);
		expect(marker.startsWith(join(cwd, '.pi'))).toBe(false);
	});

	it('标记结构不对时视为没有标记（不会误判已迁移）', () => {
		const cwd = sandbox();
		process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
		const marker = migrationMarkerPath(cwd);
		mkdirSync(join(marker, '..'), { recursive: true });
		writeFileSync(marker, JSON.stringify({ version: 2, source: 1 }));

		expect(readMigrationMarker(cwd)).toBeUndefined();
	});
});
