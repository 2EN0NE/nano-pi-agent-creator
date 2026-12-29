import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	captureDecision,
	defaultConfig,
	grantProject,
	projectConfigPath,
	writePrivateFile,
} from '../../../extensions/context/pi-sleep-memory/src/config.ts';
import {
	appendCapture,
	approveCandidate,
	addCandidates,
	memoryPoolFor,
	pendingCandidateCount,
	pendingCaptureFor,
} from '../../../extensions/context/pi-sleep-memory/src/store.ts';
import {
	clearProjectAnchorCache,
	resolveProjectAnchor,
} from '../../../extensions/context/pi-sleep-memory/src/project.ts';

const roots: string[] = [];

function tempDir(prefix = 'pi-sleep-anchor-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir: string): void {
	git(dir, ['init', '-q']);
	writeFileSync(join(dir, 'README.md'), '# test\n');
	git(dir, ['add', '.']);
	git(dir, ['commit', '-q', '-m', 'init']);
}

afterEach(() => {
	clearProjectAnchorCache();
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('pi-sleep-memory 项目锚点（git 主仓库根优先）', () => {
	it('主仓、子目录、linked worktree 归一为同一锚点', () => {
		const repo = tempDir('sleep-repo-');
		initRepo(repo);
		const sub = join(repo, 'packages', 'app');
		mkdirSync(sub, { recursive: true });
		const wt = join(tempDir('sleep-wt-parent-'), 'member');
		git(repo, ['worktree', 'add', '-q', '-b', 'wt-test', wt]);

		const rootAnchor = resolveProjectAnchor(repo);
		expect(rootAnchor).toBe(realpathSync(repo));
		expect(resolveProjectAnchor(sub)).toBe(rootAnchor);
		expect(resolveProjectAnchor(wt)).toBe(rootAnchor);
	});

	it('submodule 保持独立锚点，不锚到父仓 .git/modules', () => {
		const child = tempDir('sleep-sub-child-');
		initRepo(child);
		const parent = tempDir('sleep-sub-parent-');
		initRepo(parent);
		git(parent, [
			'-c',
			'protocol.file.allow=always',
			'submodule',
			'add',
			'-q',
			child,
			'vendor',
		]);
		git(parent, ['commit', '-q', '-m', 'add submodule']);
		const subPath = join(parent, 'vendor');

		const parentAnchor = resolveProjectAnchor(parent);
		const subAnchor = resolveProjectAnchor(subPath);
		expect(parentAnchor).toBe(realpathSync(parent));
		expect(subAnchor).toBe(realpathSync(subPath));
		expect(subAnchor).not.toBe(parentAnchor);
		mkdirSync(join(subPath, 'nested'));
		expect(resolveProjectAnchor(join(subPath, 'nested'))).toBe(subAnchor);
	});

	it('非 git 目录精确匹配（解析 symlink），不向上继承父目录', () => {
		const parent = tempDir('sleep-nogit-parent-');
		const child = join(parent, 'child');
		mkdirSync(child);
		const link = join(tempDir('sleep-link-holder-'), 'link');
		symlinkSync(child, link);

		expect(resolveProjectAnchor(parent)).not.toBe(resolveProjectAnchor(child));
		expect(resolveProjectAnchor(child)).toBe(realpathSync(child));
		expect(resolveProjectAnchor(link)).toBe(resolveProjectAnchor(child));

		// 父目录授权不会让子目录自动可采
		let config = defaultConfig();
		config = grantProject(config, parent, true);
		expect(captureDecision(config, parent).allowed).toBe(true);
		expect(captureDecision(config, child)).toEqual({
			allowed: false,
			reason: 'no-user-grant',
		});
	});

	it('一个 worktree 授权后，主仓与其它 worktree 共享授权、缓冲、候选与正式记忆', () => {
		const repo = tempDir('sleep-shared-repo-');
		initRepo(repo);
		const wt = join(tempDir('sleep-shared-wt-'), 'member');
		git(repo, ['worktree', 'add', '-q', '-b', 'wt-shared', wt]);
		const root = tempDir('sleep-shared-root-');

		let config = defaultConfig();
		config = {
			...config,
			llm: { ...config.llm, endpoint: 'http://127.0.0.1:9/v1', model: 'm' },
		};
		config = grantProject(config, repo, true);
		expect(captureDecision(config, wt).allowed).toBe(true);

		appendCapture(root, { cwd: wt, text: '在 worktree 里采集的一句话内容' }, config);
		expect(pendingCaptureFor(root, repo)).toHaveLength(1);
		expect(pendingCaptureFor(root, wt)).toHaveLength(1);

		const [candidate] = addCandidates(root, [{ text: 'worktree 与主仓共享的候选记忆内容' }], {
			project: wt,
			batchId: 'b1',
		})!;
		expect(candidate).toBeTruthy();
		expect(pendingCandidateCount(root, repo)).toBe(1);
		expect(pendingCandidateCount(root, wt)).toBe(1);

		const memory = approveCandidate(root, candidate!.id, { scope: 'project' });
		expect(memory.project).toBe(resolveProjectAnchor(repo));
		expect(memoryPoolFor(root, repo).map((m) => m.id)).toContain(memory.id);
		expect(memoryPoolFor(root, wt).map((m) => m.id)).toContain(memory.id);
	});

	it('项目级 denyCapture 同时检查 cwd 与锚点，任一收紧即禁采', () => {
		const repo = tempDir('sleep-deny-repo-');
		initRepo(repo);
		const wt = join(tempDir('sleep-deny-wt-'), 'member');
		git(repo, ['worktree', 'add', '-q', '-b', 'wt-deny', wt]);
		let config = grantProject(defaultConfig(), repo, true);

		// 主仓（锚点）禁止：worktree 也不可采
		writePrivateFile(projectConfigPath(repo), JSON.stringify({ denyCapture: true }));
		expect(captureDecision(config, wt)).toEqual({
			allowed: false,
			reason: 'project-deny',
		});

		// 移除锚点策略后，单个 worktree 仍可自行收紧
		rmSync(projectConfigPath(repo));
		writePrivateFile(projectConfigPath(wt), JSON.stringify({ denyCapture: true }));
		expect(captureDecision(config, wt)).toEqual({
			allowed: false,
			reason: 'project-deny',
		});
		expect(captureDecision(config, repo).allowed).toBe(true);
	});
});
