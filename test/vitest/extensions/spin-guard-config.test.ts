/**
 * spin-guard — 阈值来自 `@zenone/pi-config` 双层（ADR-0138 D5 / ticket 01）。
 *
 * 断言两条验收项：① 项目级 config.json 覆盖内置默认值并真正生效；
 * ② `/spin-guard status` 显示的「配置来源」是真实活动层（getActiveSource），
 * 而不是「store 是否创建成功」这种代理信号。
 *
 * 用 HOME 指到临时目录做隔离，避免读到宿主机的用户级配置。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	createSpinGuardStore,
	DEFAULT_SPIN_GUARD_CONFIG,
} from '../../../extensions/auto/spin-guard/config.js';

let root: string;
let home: string;
let project: string;
let prevHome: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'spin-guard-config-'));
	home = join(root, 'home');
	project = join(root, 'project');
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	prevHome = process.env.HOME;
	process.env.HOME = home;
});

afterEach(() => {
	if (prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = prevHome;
	rmSync(root, { recursive: true, force: true });
});

function writeProjectConfig(json: string): void {
	const dir = join(project, '.pi/extensions-data/spin-guard');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'config.json'), json, 'utf-8');
}

describe('createSpinGuardStore', () => {
	it.each([
		['{"enabled": false,', /Invalid JSON.*config\.json/],
		['[]', /Expected a JSON object/],
		['{"coverage":null}', /coverage must be an object/],
		['{"enabled":"false"}', /enabled must be a boolean/],
		['{"repeat":{"threshold":-1}}', /repeat\.threshold must be a non-negative integer/],
	])('rejects invalid configuration instead of activating defaults: %s', (json, error) => {
		writeProjectConfig(json);
		expect(() => createSpinGuardStore(project).get()).toThrow(error);
	});

	it('does not treat an unreadable project layer as absent', () => {
		mkdirSync(join(project, '.pi/extensions-data/spin-guard/config.json'), { recursive: true });
		expect(() => createSpinGuardStore(project).get()).toThrow();
	});

	it('falls back to the built-in defaults and reports source=default', () => {
		const store = createSpinGuardStore(project);
		expect(store.get()).toEqual(DEFAULT_SPIN_GUARD_CONFIG);
		expect(store.getActiveSource()).toBe('default');
	});

	it('lets a project-level config override thresholds (ticket 01 验收项)', () => {
		writeProjectConfig('{"repeat":{"threshold":1},"stall":{"threshold":9}}');
		const store = createSpinGuardStore(project);
		expect(store.get().repeat.threshold).toBe(1);
		expect(store.get().stall.threshold).toBe(9);
		expect(store.getActiveSource()).toBe('project');
	});

	it('keeps the untouched keys at their defaults when a project config is partial', () => {
		writeProjectConfig('{"coverage":{"babystepCalls":0}}');
		const store = createSpinGuardStore(project);
		expect(store.get().coverage.babystepCalls).toBe(0);
		expect(store.get().coverage.repeatThreshold).toBe(
			DEFAULT_SPIN_GUARD_CONFIG.coverage.repeatThreshold,
		);
		expect(store.get().repeat.threshold).toBe(DEFAULT_SPIN_GUARD_CONFIG.repeat.threshold);
	});
});
