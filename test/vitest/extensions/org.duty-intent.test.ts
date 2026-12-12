/**
 * 在岗意愿的持久层（ADR-0156 D1/D2）。
 *
 * 钉住的事：on 与 off **对称**落盘（只持久 on 会让「持久离岗」无法表达）；
 * `updatedBy` 只是留痕；无记录时 `undefined`（调用方回落到"只看启动 flag"的老规则）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createOrg,
	readDutyIntent,
	readOrg,
	setDutyIntent,
} from '../../../extensions/auto/org/orgstore.js';

let root = '';
let dir = '';

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-duty-'));
	process.env.ORG_ROOT = join(root, 'orgdata');
	dir = join(root, 'cwd');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'pi.agent.json'), JSON.stringify({ name: 'chief', role: 'chief' }));
	await createOrg('dev-team', { name: 'chief', dir });
});

afterEach(() => {
	delete process.env.ORG_ROOT;
	rmSync(root, { recursive: true, force: true });
});

describe('在岗意愿持久层（ADR-0156 D1/D2）', () => {
	it('无记录 → undefined（不伪造意愿，回到"只看启动 flag"）', async () => {
		expect(await readDutyIntent('dev-team', 'chief')).toBeUndefined();
	});

	it('on 与 off 对称落盘', async () => {
		await setDutyIntent('dev-team', 'chief', 'on', 'command');
		expect(await readDutyIntent('dev-team', 'chief')).toBe('on');
		await setDutyIntent('dev-team', 'chief', 'off', 'human@cwd');
		expect(await readDutyIntent('dev-team', 'chief')).toBe('off');
	});

	it('留在 org.json.settings.duty 里，带 updatedAt/updatedBy 留痕', async () => {
		await setDutyIntent('dev-team', 'chief', 'off', 'human@cwd');
		const rec = (await readOrg('dev-team')).settings?.duty?.chief;
		expect(rec?.desired).toBe('off');
		expect(rec?.updatedBy).toBe('human@cwd');
		expect(Number.isFinite(Date.parse(rec?.updatedAt ?? ''))).toBe(true);
	});

	it('多成员互不覆盖（per-org per-member）', async () => {
		await setDutyIntent('dev-team', 'chief', 'on', 'command');
		await setDutyIntent('dev-team', 'worker-a', 'off', 'command');
		expect(await readDutyIntent('dev-team', 'chief')).toBe('on');
		expect(await readDutyIntent('dev-team', 'worker-a')).toBe('off');
	});
});
