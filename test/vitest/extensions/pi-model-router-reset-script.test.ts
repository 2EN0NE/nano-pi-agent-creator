/**
 * 票 23：用户态重置脚本（ADR-0168 D12）——归档 + 清空，保持 Pi 其它数据不动。
 */
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
const script = resolve(process.cwd(), 'scripts/reset-pi-model-router-user-state.mjs');

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('reset-pi-model-router-user-state', () => {
	it('归档 decisions/config/profiles/state/opt-in，清空后不留旧配置；不动 Pi 的 models/auth', () => {
		const agent = mkdtempSync(join(tmpdir(), 'router-reset-'));
		dirs.push(agent);
		const data = join(agent, 'extensions-data', 'pi-model-router');
		const runtime = join(data, 'runtime');
		const decisions = join(runtime, 'decisions');
		mkdirSync(decisions, { recursive: true });
		writeFileSync(
			join(data, 'config.json'),
			JSON.stringify({
				models: { general20261215: ['cli-proxy-api/x'] },
				default: 'general20261215',
				strategy: 'first',
			}),
		);
		writeFileSync(join(data, 'model-profiles.json'), '{"version":1}');
		writeFileSync(join(runtime, 'state.json'), '{"classifierEnabled":false,"unknown":"keep"}');
		writeFileSync(join(runtime, 'router-opted-in.json'), '{"version":1,"enabled":true}');
		writeFileSync(join(decisions, '2026-12-15.jsonl'), '{"kind":"dispatch"}\n');
		writeFileSync(join(runtime, 'cache.jsonl'), '');
		writeFileSync(join(agent, 'models.json'), '{"providers":{}}');
		writeFileSync(join(agent, 'auth.json'), '{}');

		const out = execFileSync(process.execPath, [script], {
			env: { ...process.env, PI_CODING_AGENT_DIR: agent },
			encoding: 'utf8',
		});
		expect(out).toContain('归档');
		expect(existsSync(join(data, 'config.json'))).toBe(false);
		expect(existsSync(join(data, 'model-profiles.json'))).toBe(false);
		expect(existsSync(join(runtime, 'state.json'))).toBe(false);
		expect(existsSync(join(runtime, 'router-opted-in.json'))).toBe(false);
		expect(existsSync(join(decisions, '2026-12-15.jsonl'))).toBe(false);
		// 其它运行态与 Pi 数据保留
		expect(existsSync(join(runtime, 'cache.jsonl'))).toBe(true);
		expect(existsSync(join(agent, 'models.json'))).toBe(true);
		expect(existsSync(join(agent, 'auth.json'))).toBe(true);
		// 归档可查
		const archiveRoot = join(runtime, 'archive');
		const stampDirs = readdirSync(archiveRoot);
		expect(stampDirs).toHaveLength(1);
		const archive = join(archiveRoot, stampDirs[0]!);
		expect(readFileSync(join(archive, 'config.json.bak'), 'utf8')).toContain('general20261215');
		expect(readFileSync(join(archive, 'state.json.bak'), 'utf8')).toContain('keep');
		expect(existsSync(join(archive, 'decisions', '2026-12-15.jsonl'))).toBe(true);
	});

	it('--dry-run 只报告不修改', () => {
		const agent = mkdtempSync(join(tmpdir(), 'router-reset-dry-'));
		dirs.push(agent);
		const data = join(agent, 'extensions-data', 'pi-model-router');
		mkdirSync(data, { recursive: true });
		writeFileSync(join(data, 'config.json'), '{}');
		const out = execFileSync(process.execPath, [script, '--dry-run'], {
			env: { ...process.env, PI_CODING_AGENT_DIR: agent },
			encoding: 'utf8',
		});
		expect(out).toContain('[dry-run]');
		expect(existsSync(join(data, 'config.json'))).toBe(true);
	});
});
