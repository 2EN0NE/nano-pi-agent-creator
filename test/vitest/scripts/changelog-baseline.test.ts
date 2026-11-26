/**
 * changelog 基线口径门禁 — 文档层 + 执行层
 *
 * 背景（本仓库实测）：tag 一律打在 `main` 上，dev 与 main 每次发版后必然分叉
 * （`--no-ff` merge 提交只在 main 侧）。于是在 dev 上跑 `git describe --tags` 会
 * **静默偏移一个版本**：得 `v0.2.0`，真实基线是 `v0.3.0`（2026-10-30 事故）——
 * 后果是把 v0.3.0 已发布的一大段内容当新变更重写一遍。
 *
 * 本门禁钉两层：
 *   ① 文本层（永远生效）：技能第 1 步的基线命令必须锚 `origin/main`，并用
 *      「基线 tag ⇔ origin/main 的 package.json 版本」做交叉校验
 *      （`merge-base --is-ancestor` 那种恒真校验抓不到 tag 打错分支，故不采用）；
 *      AGENTS 与 README 的发版流程必须用 annotated tag 并推送（`--follow-tags`，
 *      远端的 tag 是基线的唯一来源），且在发版规则处（现为 `update-changelog` 技能的「Tag 与 changelog 基线」小节）登记基线口径。
 *   ② 执行层：在临时 Git 仓库中运行技能配方，验证分叉历史下的基线和提交数。
 *      不依赖当前 checkout 的远端缓存、标签或克隆深度，也不充当真实远端的发布门禁。
 *   ③ 防过期层：该小节只写稳定规则，不得写 tag 清单/计数
 *      （「现存 N 个 tag」「N 个 lightweight」这类说法每次发版都会失真，实测快照应留在
 *      SKILL.md 并标注为日期化快照）。
 *
 * 「校验本身没在跑」这个失效模式必须挡住 —— 2026-10-30 的版本提取只吃空格，而本仓库
 * package.json 用 tab 缩进 → `MAIN_VERSION` 恒空 → `[ -n ... ] &&` 短路成死代码，执行层
 * 仍然全绿。故：文本层禁止该短路写法，执行层补一条「基线被篡改必须 exit 1」的负向用例。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SKILL_PATH = join(REPO_ROOT, 'skills', 'development', 'update-changelog', 'SKILL.md');
const AGENTS_PATH = join(REPO_ROOT, 'AGENTS.md');
const README_PATH = join(REPO_ROOT, 'README.md');
const BASELINE_HEADING = '### 1. 确定基线版本';
const COMMITS_HEADING = '### 2. 查找 git 中的提交';
const AGENTS_RELEASE_HEADING = '### 发版流程';
const README_RELEASE_HEADING = '### 发版流程';
// 该小节已随 ADR-0119 D3 下沉到技能（AGENTS.md 只留指针）：守卫跟着内容走，
// 否则「防过期」这条保护会因为搬家而静默失效。
const SKILL_BASELINE_HEADING = '## Tag 与 changelog 基线';

/** 裸 `--abbrev=0`（后面没跟 `origin/main`）= 未锚分支的基线命令，必错。 */
const BARE_DESCRIBE = /--abbrev=0(?!\s+origin\/main)/;

/** 取出同名标题下的小节正文（遇到同级或更高级标题即止；**跳过围栏代码块内的 `# 注释`**）。 */
function section(markdown: string, heading: string): string {
	const lines = markdown.split('\n');
	const level = (heading.match(/^#+/) ?? [''])[0].length;
	const start = lines.findIndex((line) => line.trimEnd() === heading);
	expect(start, `未找到小节：${heading}`).toBeGreaterThanOrEqual(0);

	const body: string[] = [];
	let inFence = false;
	for (const line of lines.slice(start + 1)) {
		if (line.trimStart().startsWith('```')) {
			inFence = !inFence;
		} else if (!inFence) {
			const hashes = (line.match(/^#+/) ?? [''])[0].length;
			if (hashes > 0 && hashes <= level && line[hashes] === ' ') break;
		}
		body.push(line);
	}
	return body.join('\n');
}

function bashBlock(markdown: string): string {
	const matched = markdown.match(/```bash\n([\s\S]*?)```/);
	expect(matched, '该小节下没有 bash 代码块').not.toBeNull();
	return matched?.[1] ?? '';
}

describe('changelog 基线口径（文档层）', () => {
	const skill = readFileSync(SKILL_PATH, 'utf8');
	const agents = readFileSync(AGENTS_PATH, 'utf8');
	const readme = readFileSync(README_PATH, 'utf8');

	it('技能第 1 步的基线命令锚 origin/main，并带 fetch 与版本交叉校验', () => {
		const block = bashBlock(section(skill, BASELINE_HEADING));

		expect(block).toContain('git describe --tags --abbrev=0 origin/main');
		expect(block).not.toMatch(BARE_DESCRIBE);
		expect(block).toMatch(/git fetch[^\n]*--tags/);
		// 交叉校验：基线 tag 必须等于 origin/main 上的 package.json 版本
		expect(block).toContain('origin/main:package.json');
		// 版本提取必须容错 tab 缩进（本仓库 package.json 用 tab；只吃空格 → MAIN_VERSION 恒空 → 守卫静默失效）
		expect(block).toMatch(/\^\[\[:space:\]\]\*"version"/);
		// 不许「取不到版本就跳过校验」：`-n ... &&` 会把失效藏成静默通过
		expect(block).not.toMatch(/\[ -n "\$MAIN_VERSION" \] &&/);
		// 可观测：必须打印基线与未发布提交数（数字异常即口径错）
		expect(block).toContain('未发布提交=');
	});

	it('技能第 2 步复用第 1 步的 $BASE，不再重复裸 describe', () => {
		const block = bashBlock(section(skill, COMMITS_HEADING));

		expect(block).not.toMatch(BARE_DESCRIBE);
		expect(block).toMatch(/"\$BASE"\.\.HEAD|\$\{BASE\}\.\.HEAD/);
	});

	it('AGENTS 发版流程改用 annotated tag 并推送', () => {
		const block = bashBlock(section(agents, AGENTS_RELEASE_HEADING));

		expect(block).toMatch(/git tag -a\s+"?vX\.Y\.Z/);
		expect(block).toMatch(/git push[^\n]*--follow-tags/);
	});

	it('README 发版流程同步为 annotated tag 并推送（QuickStart 不许残留 lightweight 写法）', () => {
		const block = bashBlock(section(readme, README_RELEASE_HEADING));

		expect(block).toMatch(/git tag -a\s+"?vX\.Y\.Z/);
		// `git tag vX.Y.Z` = lightweight，正是会把 describe 偏移一个版本的写法
		expect(block).not.toMatch(/git tag\s+"?vX\.Y\.Z/);
		expect(block).toMatch(/git push[^\n]*--follow-tags/);
	});

	it('技能登记「Tag 与 changelog 基线」小节（原 AGENTS 小节已下沉）', () => {
		const block = section(readFileSync(SKILL_PATH, 'utf8'), SKILL_BASELINE_HEADING);

		expect(block).toContain('origin/main');
		expect(block).toContain('package.json');
		expect(block).toContain('annotated');
		expect(block).toContain('--sort=-v:refname');
		expect(block).toContain('release: vX.Y.Z');
	});

	it('基线小节不写会随发版失真的 tag 清单/计数', () => {
		const block = section(readFileSync(SKILL_PATH, 'utf8'), SKILL_BASELINE_HEADING);

		// 「现存 17 个 tag」「其余 13 个都是 lightweight」这类说法发一次版就自相矛盾；
		// 实测快照（含日期与具体 tag 名）留在 SKILL.md 并标注为快照，AGENTS 只留规则。
		expect(block).not.toMatch(/\d+\s*个\s*tag/);
		expect(block).not.toMatch(/lightweight[^\n]*\d+\s*个/);
	});
});

describe('changelog 基线口径（执行层）', () => {
	let cwd: string;
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith('GIT_')) delete env[key];
	}
	env.GIT_CONFIG_NOSYSTEM = '1';
	env.GIT_CONFIG_GLOBAL = '/dev/null';

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), 'changelog-baseline-'));
		const git = (...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
		git('init', '-q', '-b', 'main');
		git('config', 'user.name', 'Fixture');
		git('config', 'user.email', 'fixture@example.invalid');
		const release = (version: string) => {
			writeFileSync(
				join(cwd, 'package.json'),
				JSON.stringify({ version }, null, '\t') + '\n',
			);
			git('add', 'package.json');
			git('commit', '-qm', `release: v${version}`);
			git('tag', '-a', `v${version}`, '-m', `release: v${version}`);
		};
		release('0.2.0');
		git('branch', 'dev');
		release('0.3.0');
		git('update-ref', 'refs/remotes/origin/main', 'HEAD');
		git('checkout', '-q', 'dev');
		git('commit', '--allow-empty', '-qm', 'feat: unreleased change');
	});

	afterEach(() => rmSync(cwd, { recursive: true, force: true }));

	/** 技能第 1 步的配方，剔除联网的 fetch 行后原样执行（基线计算与校验都按文档原样跑）。 */
	function recipe(): string {
		return bashBlock(section(readFileSync(SKILL_PATH, 'utf8'), BASELINE_HEADING))
			.split('\n')
			.filter((line) => !line.includes('git fetch'))
			.join('\n');
	}

	it('在 dev 上仍使用 origin/main 的发布标签，并只统计未发布提交', () => {
		const res = spawnSync('bash', ['-c', recipe()], { cwd, env, encoding: 'utf8' });

		expect(res.status, `配方执行失败：\n${res.stderr}`).toBe(0);
		expect(res.stdout).toContain('基线=v0.3.0 未发布提交=1');
	});

	// 防「守卫没在跑」：把 describe 换成错误 tag，交叉校验必须红（2026-10-30 的静默失效即此类）
	it('基线被篡改时交叉校验必须 exit 1', () => {
		const describeLine = 'git describe --tags --abbrev=0 origin/main';
		const original = recipe();
		const doctored = original.replace(describeLine, 'echo v0.0.1');
		expect(doctored, `未能在配方里定位「${describeLine}」`).not.toBe(original);

		const res = spawnSync('bash', ['-c', doctored], { cwd, env, encoding: 'utf8' });

		expect(res.status, `守卫未生效（基线篡改为 v0.0.1 仍通过）：\n${res.stdout}`).toBe(1);
		// 报文本身也必须可读：`$VAR` 后紧跟全角标点会被吞进变量名（bash 3.2，见 AGENTS.md §9），
		// 症状是 tag 值变成乱码 —— 只断言前缀会漏掉它，故连值一起断言。
		expect(res.stderr, `报文未打印被篡改的 tag 值：\n${res.stderr}`).toContain(
			'基线不可信：tag=v0.0.1',
		);
	});
});
