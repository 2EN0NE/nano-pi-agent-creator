import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	defaultConfig,
	loadUserConfig,
	projectConfigPath,
	saveUserConfig,
	writePrivateFile,
} from '../../../extensions/context/pi-sleep-memory/src/config.ts';
import {
	appendCapture,
	ensureStore,
	layout,
	listCandidates,
	listMemories,
} from '../../../extensions/context/pi-sleep-memory/src/store.ts';
import { migrateLegacyProjects } from '../../../extensions/context/pi-sleep-memory/src/migrate.ts';
import { resolveProjectAnchor } from '../../../extensions/context/pi-sleep-memory/src/project.ts';
import { runDoctor } from '../../../extensions/context/pi-sleep-memory/src/doctor.ts';
import { previewRun } from '../../../extensions/context/pi-sleep-memory/src/consolidate.ts';
import { runCli } from '../../../extensions/context/pi-sleep-memory/cli.ts';

const roots: string[] = [];

function tempDir(prefix = 'pi-sleep-migrate-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir: string): void {
	git(dir, ['init', '-q']);
	writeFileSync(join(dir, 'README.md'), '# migrate\n');
	git(dir, ['add', '.']);
	git(dir, ['commit', '-q', '-m', 'init']);
}

function addWorktree(repo: string, name: string): string {
	const holder = tempDir('pi-sleep-migrate-wt-');
	const wt = join(holder, name);
	git(repo, ['worktree', 'add', '-q', '-b', `wt-${name}`, wt]);
	return wt;
}

afterEach(() => {
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('pi-sleep-memory 存量 worktree 数据迁移', () => {
	it('把旧 worktree 授权与数据归并到主仓库根，生成备份并写事件日志，重复调用幂等', () => {
		const repo = tempDir('pi-sleep-migrate-repo-');
		initRepo(repo);
		const wtA = addWorktree(repo, 'a');
		const wtB = addWorktree(repo, 'b');
		const root = tempDir('pi-sleep-migrate-root-');
		ensureStore(root);
		const anchor = resolveProjectAnchor(repo);

		// 旧数据：config 授权按 worktree 路径，数据记录也按 worktree 路径
		const config = defaultConfig();
		config.projects[wtA] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		config.projects[wtB] = { capture: true, grantedAt: '2026-12-02T00:00:00.000Z' };
		saveUserConfig(root, config);
		// 旧格式：采集与隔离条目存的是 worktree 原始路径
		writeFileSync(
			join(layout(root).capture),
			`${JSON.stringify({ id: 'r_a', at: '2026-12-10T00:00:00.000Z', project: wtA, text: '来自 worktree A 的采集材料内容', source: 'user', kind: 'input' })}\n${JSON.stringify({ id: 'r_b', at: '2026-12-10T00:01:00.000Z', project: wtB, text: '来自 worktree B 的采集材料内容', source: 'user', kind: 'input' })}\n`,
		);
		writeFileSync(
			join(layout(root).quarantine),
			`${JSON.stringify({ id: 'q_a', at: '2026-12-10T00:00:00.000Z', project: wtA, shape: '注入', excerpt: 'x' })}\n`,
		);
		// 手工写入旧路径候选/正式记忆（模拟升级前数据）
		writeFileSync(
			join(layout(root).candidates),
			`${JSON.stringify([
				{
					id: 'c_legacy',
					text: '一条升级前来自旧 worktree 的候选内容',
					kind: 'fact',
					project: wtA,
					createdAt: '2026-12-10T00:00:00.000Z',
					batchId: 'b_old',
					status: 'pending',
				},
			])}\n`,
		);
		writeFileSync(
			join(layout(root).memories),
			`${JSON.stringify([
				{
					id: 'm_legacy',
					text: '一条升级前来自旧 worktree 的正式记忆',
					kind: 'fact',
					scope: 'project',
					project: wtB,
					approvedAt: '2026-12-10T00:00:00.000Z',
					originCandidate: 'c_old',
				},
			])}\n`,
		);

		const report = migrateLegacyProjects(root, new Date('2026-12-27T00:00:00.000Z'));
		expect(report.changed).toBe(true);
		expect(new Set(report.mappings.map((m) => `${m.from}->${m.to}`))).toEqual(
			new Set([`${wtA}->${anchor}`, `${wtB}->${anchor}`]),
		);
		expect(report.counts.config).toBe(2);
		expect(report.counts.capture).toBe(2);
		expect(report.counts.candidates).toBe(1);
		expect(report.counts.memories).toBe(1);
		expect(report.counts.quarantine).toBe(1);
		expect(report.backups.length).toBeGreaterThan(0);
		for (const path of report.backups) expect(existsSync(path)).toBe(true);

		// 授权合并为一条锚点键，grantedAt 取最早
		const merged = loadUserConfig(root);
		expect(Object.keys(merged.projects)).toEqual([anchor]);
		expect(merged.projects[anchor]).toEqual({
			capture: true,
			grantedAt: '2026-12-01T00:00:00.000Z',
		});
		expect(listCandidates(root)[0]!.project).toBe(anchor);
		expect(listMemories(root)[0]!.project).toBe(anchor);
		expect(readFileSync(layout(root).capture, 'utf8')).not.toContain(wtA);
		expect(readFileSync(layout(root).quarantine, 'utf8')).not.toContain(wtA);
		// 事件日志留痕
		expect(readFileSync(layout(root).events, 'utf8')).toContain('projects-migrated');

		// 幂等：再跑一次没有变化、不再生成新备份
		const backupsBefore = readdirSync(layout(root).root).filter((n) => n.includes('.bak.'));
		const second = migrateLegacyProjects(root, new Date('2026-12-27T01:00:00.000Z'));
		expect(second.changed).toBe(false);
		expect(second.backups).toEqual([]);
		const backupsAfter = readdirSync(layout(root).root).filter((n) => n.includes('.bak.'));
		expect(backupsAfter).toEqual(backupsBefore);
	});

	it('已不存在的旧路径原样保留，不丢数据', () => {
		const root = tempDir('pi-sleep-migrate-ghost-');
		ensureStore(root);
		const ghost = '/definitely/not/existing/worktree/path';
		let config = defaultConfig();
		config.projects[ghost] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		appendCapture(root, { cwd: ghost, text: '一条来自已删目录的采集材料内容' }, config);

		const report = migrateLegacyProjects(root, new Date('2026-12-27T00:00:00.000Z'));
		expect(report.changed).toBe(false);
		expect(loadUserConfig(root).projects[ghost]).toBeTruthy();
		expect(readFileSync(layout(root).capture, 'utf8')).toContain(ghost);
	});

	it('迁移完成后写标记，命中标记后短路不再扫描旧数据', () => {
		const repo = tempDir('pi-sleep-marker-repo-');
		initRepo(repo);
		const wt = addWorktree(repo, 'a');
		const root = tempDir('pi-sleep-marker-root-');
		ensureStore(root);
		const marker = join(layout(root).root, 'migrations.json');

		// 空库首跑：无可迁移项也写标记，后续调用 O(1) 短路。
		const first = migrateLegacyProjects(root, new Date('2026-12-27T00:00:00.000Z'));
		expect(first.changed).toBe(false);
		expect(existsSync(marker)).toBe(true);
		expect(JSON.parse(readFileSync(marker, 'utf8')).version).toBeGreaterThanOrEqual(1);

		// 标记生效后，即便库里出现旧 worktree 数据也不再迁移。
		const config = defaultConfig();
		config.projects[wt] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		const second = migrateLegacyProjects(root, new Date('2026-12-27T01:00:00.000Z'));
		expect(second.changed).toBe(false);
		expect(second.backups).toEqual([]);
		expect(Object.keys(loadUserConfig(root).projects)).toEqual([wt]);
	});

	it('迁移标记损坏时大声失败，不静默重跑或跳过', () => {
		const root = tempDir('pi-sleep-marker-broken-');
		ensureStore(root);
		const marker = join(layout(root).root, 'migrations.json');
		writeFileSync(marker, '{not json');
		expect(() => migrateLegacyProjects(root)).toThrow(/无法解析/);

		writeFileSync(marker, JSON.stringify({ migratedAt: '2026-12-27T00:00:00.000Z' }));
		expect(() => migrateLegacyProjects(root)).toThrow(/version/);
	});

	it('旧授权目录被项目级 denyCapture 收紧时，迁移后不授予锚点采集权', () => {
		const repo = tempDir('pi-sleep-deny-migrate-repo-');
		initRepo(repo);
		const wt = addWorktree(repo, 'denied');
		const root = tempDir('pi-sleep-deny-migrate-root-');
		ensureStore(root);
		const anchor = resolveProjectAnchor(repo);
		const config = defaultConfig();
		config.projects[wt] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		writeFileSync(
			join(layout(root).capture),
			`${JSON.stringify({ id: 'r_denied', at: '2026-12-10T00:00:00.000Z', project: wt, text: '来自被 deny 的 worktree 的材料', source: 'user', kind: 'input' })}\n`,
		);
		writePrivateFile(projectConfigPath(wt), JSON.stringify({ denyCapture: true }));

		const report = migrateLegacyProjects(root, new Date('2026-12-27T00:00:00.000Z'));
		expect(report.changed).toBe(true);
		expect(loadUserConfig(root).projects[anchor]).toBeUndefined();
		expect(readFileSync(layout(root).events, 'utf8')).toContain('"policyDenied":1');
	});

	it('未迁移的旧键目录 denyCapture 在夜间批量范围中同样生效', async () => {
		const repo = tempDir('pi-sleep-deny-preview-repo-');
		initRepo(repo);
		const wt = addWorktree(repo, 'denied');
		const root = tempDir('pi-sleep-deny-preview-root-');
		ensureStore(root);
		const anchor = resolveProjectAnchor(repo);
		const config = defaultConfig();
		config.llm = { ...config.llm, endpoint: 'http://127.0.0.1:9/v1', model: 'm' };
		config.projects[wt] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		writeFileSync(
			join(layout(root).capture),
			`${JSON.stringify({ id: 'r_denied', at: '2026-12-10T00:00:00.000Z', project: anchor, text: '来自被 deny 的 worktree 的材料', source: 'user', kind: 'input' })}\n`,
		);
		writePrivateFile(projectConfigPath(wt), JSON.stringify({ denyCapture: true }));

		// previewRun 不迁移，仍走旧键遍历
		const preview = await previewRun({ root, mode: 'dry-run' });
		expect(preview.projects).toEqual([]);
		expect(existsSync(join(layout(root).root, 'migrations.json'))).toBe(false);
	});
});

describe('pi-sleep-memory 只读路径不迁移不写盘', () => {
	it('doctor / status / --dry-run / previewRun 不创建备份也不改数据文件', async () => {
		const repo = tempDir('pi-sleep-readonly-repo-');
		initRepo(repo);
		const wt = addWorktree(repo, 'a');
		const root = tempDir('pi-sleep-readonly-root-');
		ensureStore(root);
		let config = defaultConfig();
		config = {
			...config,
			llm: { ...config.llm, endpoint: 'http://127.0.0.1:11434/v1', model: 'local-test' },
		};
		config.projects[wt] = { capture: true, grantedAt: '2026-12-01T00:00:00.000Z' };
		saveUserConfig(root, config);
		appendCapture(root, { cwd: wt, text: '只读路径测试用的采集材料内容' }, config);
		writeFileSync(
			join(layout(root).candidates),
			`${JSON.stringify([
				{
					id: 'c_ro',
					text: '只读路径下的一条旧候选记忆内容',
					kind: 'fact',
					project: wt,
					createdAt: '2026-12-10T00:00:00.000Z',
					batchId: 'b_old',
					status: 'pending',
				},
			])}\n`,
		);

		const rootDirFiles = () => readdirSync(root).filter((n) => n.includes('.bak.'));
		const snapshot = () =>
			['config.json', 'data/capture.jsonl', 'data/candidates.json', 'data/memories.json']
				.map((rel) => {
					const p = join(root, rel);
					return existsSync(p) ? readFileSync(p, 'utf8') : '';
				})
				.join('\n---\n');
		const before = snapshot();
		const backupsBefore = rootDirFiles();

		runDoctor(root, new Date('2026-12-27T00:00:00.000Z'));
		const lines: string[] = [];
		await runCli(['status', '--root', root, '--json'], { out: (l) => lines.push(l) });
		await previewRun({ root, mode: 'dry-run', cwd: wt });
		await runCli(['run', '--dry-run', '--root', root, '--cwd', wt, '--json'], {
			out: (l) => lines.push(l),
		});

		expect(rootDirFiles()).toEqual(backupsBefore);
		expect(snapshot()).toBe(before);

		// 未迁移也能在只读路径正确匹配（按锚点归一）
		expect(listCandidates(root)[0]!.project).toBe(wt);
	});
});
