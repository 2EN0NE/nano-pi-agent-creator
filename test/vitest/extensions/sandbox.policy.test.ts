/**
 * sandbox — 策略层与启用判定的单元测试（T01）
 *
 * 覆盖：
 *   - 默认策略（cwd 锚点、缓存白名单、凭据读拒绝、内置域名）
 *   - 未知键 / fork-only 键必须告警（上游 zod 是 strip，静默丢弃会伪装成"已配置"）
 *   - 项目级并集、allowWrite 锚点校验
 *   - 网络档位（off / allowlist / open）
 *   - 启用判定矩阵（flag / 配置 / 平台 / 目录过宽 / 初始化失败）
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { files, paths } = vi.hoisted(() => ({
	files: new Map<string, string>(),
	paths: { userFile: '', projectFile: '' },
}));

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@zenone/pi-config', () => ({
	resolveConfigPaths: () => paths,
	// 与真实 `readJsonFile` 同形：`strict` 时为解析失败抛错，非 strict 时静默给 null。
	readJsonFile: (file: string, opts?: { strict?: boolean }) => {
		const text = files.has(file) ? (files.get(file) as string) : readFromDisk(file);
		if (text === null) return null;
		try {
			return JSON.parse(text);
		} catch {
			if (opts?.strict) throw new SyntaxError(`Invalid JSON: ${file}`);
			return null;
		}
	},
}));

/** 祖先链上的策略文件走真实磁盘（发现逻辑本身基于 existsSync）。 */
function readFromDisk(file: string): string | null {
	try {
		return readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

const { applyReadGrants, loadSandboxPolicy } =
	await import('../../../extensions/security/sandbox/policy/config.js');
const { decideActivation, mustBlockTools, statusText } =
	await import('../../../extensions/security/sandbox/policy/activation.js');
const { credentialReadDeny, cacheWritePaths, isTooWideCwd } =
	await import('../../../extensions/security/sandbox/policy/defaults.js');
const { evaluateRead, evaluateWrite } =
	await import('../../../extensions/security/sandbox/policy/evaluate.js');
const { buildSandboxViewModel, buildTabRows } =
	await import('../../../extensions/security/sandbox/ui/view-model.js');
const { resolveProjectTrustLevel } =
	await import('../../../extensions/security/sandbox/policy/trust.js');
const { canonicalize, isWithin, expandHome } =
	await import('../../../extensions/security/sandbox/policy/paths.js');

let workspace: string;
let home: string;
let outside: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), 'sandbox-policy-'));
	home = join(workspace, 'home');
	// 独立于 cwd 锚点的目录：放仓内 `tmp/`——既不在锚点内，也不在缓存白名单（`~/.cache`、
	// `$TMPDIR`、`/tmp`）里。**不能**用 `tmpdir()`：macOS 下它与 `$TMPDIR` 同根，会被当成可写。
	const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
	mkdirSync(join(repoRoot, 'tmp'), { recursive: true });
	outside = mkdtempSync(join(repoRoot, 'tmp', 'sandbox-outside-'));
	mkdirSync(home, { recursive: true });
	paths.userFile = join(home, 'user.json');
	paths.projectFile = join(workspace, 'project.json');
	files.clear();
});

afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

/** 默认按「已信任」加载；未信任与链开关在 T03 的用例里单独覆盖。 */
function loadTrusted(over: Record<string, unknown> = {}) {
	return loadSandboxPolicy({
		cwd: workspace,
		home,
		tmpDir: join(workspace, 'tmp'),
		projectTrusted: true,
		// 显式开启链：harness 默认注入 `PI_SANDBOX_CHAIN=off`（见 vitest.config.ts），
		// 用例不得依赖环境变量来决定自己测什么。
		chainDisabled: false,
		...over,
	});
}

const projectConfigPath = () => join(workspace, '.pi', 'extensions-data', 'sandbox', 'config.json');

function setConfig(target: 'user' | 'project', value: unknown): void {
	if (target === 'user') {
		files.set(paths.userFile, JSON.stringify(value));
		return;
	}
	// 项目级落在链发现会扫到的真实位置。
	const file = projectConfigPath();
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, JSON.stringify(value), 'utf8');
}

describe('默认策略', () => {
	it('以 cwd 为锚点，并给出缓存白名单与凭据读拒绝', () => {
		const policy = loadTrusted();

		expect(policy.anchor).toBe(canonicalize(workspace));
		expect(policy.enabled).toBe(true);
		expect(policy.filesystem.allowWrite).toContain(canonicalize(workspace));
		expect(policy.filesystem.allowWrite.some((p) => p.includes('.cache'))).toBe(true);
		expect(policy.filesystem.denyRead).toContain(canonicalize(join(home, '.ssh')));
		expect(policy.network.mode).toBe('allowlist');
		expect(policy.network.allowedDomains).toContain('registry.npmjs.org');
	});

	it('凭据清单覆盖 pi 自己的认证与信任存储', () => {
		const list = credentialReadDeny(home);
		expect(list).toContain(join(home, '.pi', 'agent', 'auth.json'));
		expect(list).toContain(join(home, '.pi', 'agent', 'trust.json'));
	});

	it('缓存白名单不含 $HOME、~、. 这类过宽条目', () => {
		const list = cacheWritePaths(home, join(workspace, 'tmp'));
		expect(list).not.toContain(home);
		expect(list).not.toContain('~');
		expect(list).not.toContain('.');
		expect(list).not.toContain('/');
	});
});

describe('配置解析的可见性', () => {
	it('未知键必须告警（而不是像上游 zod 那样静默丢弃）', () => {
		setConfig('user', { network: { disabled: true } });
		const policy = loadTrusted();
		expect(policy.warnings.join('\n')).toContain('network.disabled');
		expect(policy.warnings.join('\n')).toContain('ADR-0163');
	});

	it('filesystem.allowRead 是受支持键：不得报「未知键」（ADR-0163 背景第 2 条）', () => {
		setConfig('user', { filesystem: { allowRead: ['/etc'] } });
		const policy = loadTrusted();
		const warnings = policy.warnings.join('\n');
		expect(warnings).not.toContain('allowRead 属');
		expect(warnings).not.toContain('未知键 filesystem.allowRead');
		expect(policy.filesystem.allowRead.length).toBe(1);
	});

	it('用户级 enabled=false 生效', () => {
		setConfig('user', { enabled: false });
		const policy = loadTrusted();
		expect(policy.enabled).toBe(false);
		expect(policy.enabledSource).toContain('用户级配置');
	});

	it('项目级 enabled=false 不生效（放宽只在用户级），并留告警', () => {
		setConfig('project', { enabled: false });
		const policy = loadTrusted();
		expect(policy.enabled).toBe(true);
		expect(policy.warnings.join('\n')).toContain('enabled');
	});

	it('JSON 写坏的用户级配置：整层不加载，但必须留一条可见告警（不得静默当作空配置）', () => {
		files.set(paths.userFile, '{ "network": { "mode": "off", } }');
		const policy = loadTrusted();
		expect(policy.network.mode).toBe('allowlist');
		expect(policy.warnings.join('\n')).toContain('解析失败');
	});

	it('JSON 写坏的项目级配置：只丢那一层，告警点名文件', () => {
		const file = projectConfigPath();
		mkdirSync(join(file, '..'), { recursive: true });
		writeFileSync(file, '{ broken', 'utf8');
		const policy = loadTrusted();
		const warnings = policy.warnings.join('\n');
		expect(warnings).toContain('解析失败');
		expect(warnings).toContain('config.json');
		// 其它层照旧生效（内置基线仍在），不是整份策略作废
		expect(policy.filesystem.allowWrite).toContain(canonicalize(workspace));
	});

	it('项目层放宽（enabled / 网络档位 / 域名）一律忽略并告警（ADR-0163 修订 2026-12-19）', () => {
		setConfig('project', { enabled: false });
		expect(loadTrusted().warnings.join('\n')).toContain('放宽字段只在用户级配置生效');

		setConfig('user', { network: { mode: 'off' } });
		setConfig('project', { network: { mode: 'allowlist' } });
		expect(loadTrusted().warnings.join('\n')).toContain('放宽为 allowlist');
	});
});

describe('并集与锚点', () => {
	it('用户级域名是追加，不是替换', () => {
		setConfig('user', { network: { allowedDomains: ['example.com'] } });
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).toContain('example.com');
		expect(policy.network.allowedDomains).toContain('registry.npmjs.org');
	});

	it('项目级域名追加被忽略并告警（放宽只在用户级）', () => {
		setConfig('project', { network: { allowedDomains: ['example.com'] } });
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).not.toContain('example.com');
		expect(policy.warnings.join('\n')).toContain('放宽字段只在用户级配置生效');
	});

	it('落在锚点与缓存白名单之外的 allowWrite 条目被忽略并告警', () => {
		setConfig('project', { filesystem: { allowWrite: [outside] } });
		const policy = loadTrusted();
		expect(policy.filesystem.allowWrite).not.toContain(canonicalize(outside));
		expect(policy.warnings.join('\n')).toContain('allowWrite');
	});

	it('落在缓存白名单内的 allowWrite 条目被接受', () => {
		const cache = join(home, '.cache');
		mkdirSync(cache, { recursive: true });
		setConfig('project', { filesystem: { allowWrite: [join(cache, 'build-cache')] } });
		const policy = loadTrusted();
		expect(policy.filesystem.allowWrite.some((p) => p.startsWith(canonicalize(cache)))).toBe(
			true,
		);
	});

	it('相对路径锚到 cwd 而不是进程 cwd', () => {
		setConfig('project', { filesystem: { denyWrite: ['secret.txt'] } });
		const policy = loadTrusted();
		expect(policy.filesystem.denyWrite).toContain(join(canonicalize(workspace), 'secret.txt'));
	});
});

describe('内置硬 deny（T02）', () => {
	it('配置里删不掉：没有 denyWrite 配置时三条内置规则仍在', () => {
		setConfig('project', { filesystem: { denyWrite: [] } });
		const policy = loadTrusted();
		const anchor = canonicalize(workspace);
		expect(policy.filesystem.denyWrite).toEqual(
			expect.arrayContaining([
				join(anchor, '.git/hooks'),
				join(anchor, '.git/config'),
				join(anchor, '.env'),
			]),
		);
	});

	it('加白也无效：allowWrite 写 .git/hooks 时 deny 与 allow 同时存在（运行时 deny 后置，deny 胜）', () => {
		setConfig('project', { filesystem: { allowWrite: ['.git/hooks'] } });
		const policy = loadTrusted();
		const target = join(canonicalize(workspace), '.git/hooks');
		expect(policy.filesystem.allowWrite).toContain(target);
		expect(policy.filesystem.denyWrite).toContain(target);
	});

	it('来源标注为内置、不可配置', () => {
		const policy = loadTrusted();
		const source = policy.sources.find(
			(entry) => entry.key === 'filesystem.denyWrite' && entry.level.includes('内置硬 deny'),
		);
		expect(source).toBeTruthy();
	});

	it('子目录的 .env 同样被拒（monorepo 不能靠子目录绕开 D7）', () => {
		const policy = loadTrusted();
		for (const target of [
			join(workspace, 'packages', 'app', '.env'),
			join(workspace, 'packages', 'app', '.env.local'),
			join(workspace, '.env'),
		]) {
			const decision = evaluateWrite(target, policy);
			expect(decision.allowed).toBe(false);
			if (!decision.allowed) expect(decision.kind).toBe('deny-write');
		}
		// 同一子目录的普通文件仍然可写（不是把整个子树都封了）
		expect(evaluateWrite(join(workspace, 'packages', 'app', 'index.ts'), policy).allowed).toBe(
			true,
		);
	});
});

describe('面板删除按原文回写（D8 的面板编辑）', () => {
	it('allowWrite / allowRead 的 sources 同时带原文与最终值', () => {
		setConfig('user', {
			filesystem: { allowRead: ['~/allowed'] },
		});
		setConfig('project', {
			filesystem: { allowWrite: ['.', 'sub'] },
		});
		const policy = loadTrusted();
		const writeSources = policy.sources.filter(
			(entry) => entry.key === 'filesystem.allowWrite' && entry.file !== 'default',
		);
		expect(writeSources.map((entry) => entry.raw)).toEqual(['.', 'sub']);
		// 喂给内核与判定的仍是规范化后的绝对路径
		expect(writeSources[0].value).toBe(policy.anchor);
		expect(writeSources[1].value).toBe(join(policy.anchor, 'sub'));

		const readSources = policy.sources.filter(
			(entry) => entry.key === 'filesystem.allowRead' && entry.file !== 'default',
		);
		expect(readSources.map((entry) => entry.raw)).toEqual(['~/allowed']);
	});

	it('面板条目的删除值是原文（拿绝对路径去比永远删不到）', () => {
		setConfig('project', { filesystem: { allowWrite: ['.'] } });
		const policy = loadTrusted();
		const model = buildSandboxViewModel({
			activation: { state: 'active' },
			policy,
			backend: 'test-backend',
		});
		const rows = buildTabRows(model, 'filesystem');
		const editable = rows.find(
			(row) => row.edit?.key === 'allowWrite' && row.edit.file !== 'default',
		);
		expect(editable?.edit?.value).toBe('.');
		expect(editable?.edit?.locked).toBe(false);
	});
});

describe('网络档位', () => {
	it('off：白名单为空（一个域名都不许）', () => {
		setConfig('project', { network: { mode: 'off' } });
		const policy = loadTrusted();
		expect(policy.network.mode).toBe('off');
		expect(policy.network.allowedDomains).toEqual([]);
	});

	it('open：不产出通配 `*`（本后端表达不了），降级为白名单并留告警', () => {
		setConfig('user', { network: { mode: 'open', allowedDomains: ['example.com'] } });
		const policy = loadTrusted();
		// 下发 `*` 会让所有域名都连不上（库侧 schema 拒绝 `*`、匹配器只认 `*.example.com`）
		expect(policy.network.allowedDomains).not.toContain('*');
		expect(policy.network.allowedDomains).toContain('example.com');
		expect(policy.warnings.join('\n')).toContain('通配放行');
	});

	it('域名形态校验：写错的条目被丢弃并告警（库侧会静默永不命中）', () => {
		setConfig('user', {
			network: {
				allowedDomains: [
					'example.com',
					'*.example.com',
					'localhost',
					'https://bad.com',
					'*.com',
					'',
				],
				deniedDomains: ['bad:80'],
			},
		});
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).toContain('example.com');
		expect(policy.network.allowedDomains).toContain('*.example.com');
		expect(policy.network.allowedDomains).toContain('localhost');
		expect(policy.network.allowedDomains).not.toContain('https://bad.com');
		expect(policy.network.allowedDomains).not.toContain('*.com');
		expect(policy.network.deniedDomains).not.toContain('bad:80');
		const warnings = policy.warnings.join('\n');
		expect(warnings).toContain('https://bad.com');
		expect(warnings).toContain('*.com');
		expect(warnings).toContain('bad:80');
	});

	it('域名形态校验：`*` 不能经配置绕过（与 `/sandbox allow domain` 同一判据）', () => {
		setConfig('user', { network: { allowedDomains: ['*'] } });
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).not.toContain('*');
		expect(policy.warnings.join('\n')).toContain('*');
	});

	it('network.allowedDomains 不是数组：整项忽略并告警（不静默、不按字符串拆字）', () => {
		setConfig('user', { network: { allowedDomains: 'example.com' } });
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).not.toContain('e');
		expect(policy.warnings.join('\n')).toContain('不是数组');
	});
});

describe('祖先链与信任门控（T03）', () => {
	function makeNested(): { outer: string; inner: string } {
		const outer = join(workspace, 'a');
		const inner = join(outer, 'b');
		mkdirSync(join(inner), { recursive: true });
		// 祖先链只能收紧（放宽只在用户级，ADR-0163 修订 2026-12-19）：用 denyWrite 验证链合并。
		for (const [dir, file] of [
			[outer, 'outer.txt'],
			[inner, 'inner.txt'],
		] as const) {
			const config = join(dir, '.pi', 'extensions-data', 'sandbox', 'config.json');
			mkdirSync(join(config, '..'), { recursive: true });
			writeFileSync(config, JSON.stringify({ filesystem: { denyWrite: [file] } }), 'utf8');
		}
		return { outer, inner };
	}

	it('远 → 近逐层合并：祖先与 cwd 的项目策略都生效', () => {
		const { inner } = makeNested();
		const policy = loadSandboxPolicy({
			cwd: inner,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: true,
			chainDisabled: false,
		});
		expect(policy.filesystem.denyWrite).toContain(join(canonicalize(inner), 'outer.txt'));
		expect(policy.filesystem.denyWrite).toContain(join(canonicalize(inner), 'inner.txt'));
	});

	it('每条规则带来源层级', () => {
		const { inner } = makeNested();
		const policy = loadSandboxPolicy({
			cwd: inner,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: true,
			chainDisabled: false,
		});
		const levels = policy.sources
			.filter((entry) => entry.key === 'filesystem.denyWrite')
			.map((entry) => entry.level);
		expect(levels.some((level) => level.startsWith('ancestor:'))).toBe(true);
		expect(levels).toContain('cwd');
	});

	it('未信任目录：项目与祖先策略整份不加载，并有一条 warn', () => {
		const { inner } = makeNested();
		const policy = loadSandboxPolicy({
			cwd: inner,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: false,
			chainDisabled: false,
		});
		expect(policy.filesystem.denyWrite).not.toContain(join(canonicalize(inner), 'outer.txt'));
		expect(policy.filesystem.denyWrite).not.toContain(join(canonicalize(inner), 'inner.txt'));
		expect(policy.warnings.join('\n')).toContain('未被信任');
	});

	it('PI_SANDBOX_CHAIN 关闭：链整条失效且点名被丢弃的文件', () => {
		const { inner } = makeNested();
		const policy = loadSandboxPolicy({
			cwd: inner,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: true,
			chainDisabled: true,
		});
		expect(policy.filesystem.denyWrite).not.toContain(join(canonicalize(inner), 'inner.txt'));
		expect(policy.warnings.join('\n')).toContain('PI_SANDBOX_CHAIN');
	});

	it('用户级配置在未信任目录下仍然生效', () => {
		setConfig('user', { network: { allowedDomains: ['user.example'] } });
		const { inner } = makeNested();
		const policy = loadSandboxPolicy({
			cwd: inner,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: false,
			chainDisabled: false,
		});
		expect(policy.network.allowedDomains).toContain('user.example');
	});
});

describe('单调判定（T04）', () => {
	it('上层 allow 被下层 deny 收紧', () => {
		setConfig('user', { filesystem: { allowWrite: ['sub'] } });
		setConfig('project', { filesystem: { denyWrite: ['sub/x.txt'] } });
		const policy = loadTrusted();
		const target = join(canonicalize(workspace), 'sub', 'x.txt');
		const decision = evaluateWrite(target, policy);
		expect(decision.allowed).toBe(false);
	});

	it('下层 allow 无法放宽上层 deny（deny 恒优先）', () => {
		setConfig('user', { filesystem: { denyWrite: ['sub'] } });
		setConfig('project', { filesystem: { allowWrite: ['sub'] } });
		const policy = loadTrusted();
		const decision = evaluateWrite(join(canonicalize(workspace), 'sub', 'y.txt'), policy);
		expect(decision.allowed).toBe(false);
	});

	it('下层只能追加，不能清空上层条目', () => {
		setConfig('user', { filesystem: { denyWrite: ['keep.txt'] } });
		setConfig('project', { filesystem: { denyWrite: [] } });
		const policy = loadTrusted();
		expect(policy.filesystem.denyWrite).toContain(join(canonicalize(workspace), 'keep.txt'));
		expect(evaluateWrite(join(canonicalize(workspace), 'keep.txt'), policy).allowed).toBe(
			false,
		);
	});

	it('同一目标同时命中 allow 与 deny 时拒绝', () => {
		setConfig('project', {
			filesystem: { allowWrite: ['.git/hooks'], denyWrite: ['.git/hooks'] },
		});
		const policy = loadTrusted();
		const decision = evaluateWrite(
			join(canonicalize(workspace), '.git', 'hooks', 'pre-commit'),
			policy,
		);
		expect(decision.allowed).toBe(false);
	});

	it('cwd 内普通路径放行，cwd 外越界拒绝', () => {
		const policy = loadTrusted();
		expect(evaluateWrite(join(canonicalize(workspace), 'src', 'a.ts'), policy).allowed).toBe(
			true,
		);
		expect(evaluateWrite(join(outside, 'a.ts'), policy).allowed).toBe(false);
	});

	it('凭据路径读被拒，普通读放行', () => {
		const policy = loadTrusted();
		expect(evaluateRead(join(home, '.ssh', 'id_rsa'), policy).allowed).toBe(false);
		expect(evaluateRead(join(canonicalize(workspace), 'README.md'), policy).allowed).toBe(true);
	});

	it('凭据目录的**祖先**同样被拒：递归工具（grep ~）会读到子树里的凭据', () => {
		// home 必须落在锚点之外（真实布局如此）：锚点内是放权区，祖先规则不适用。
		const outsideHome = join(outside, 'home');
		mkdirSync(outsideHome, { recursive: true });
		const policy = loadTrusted({ home: outsideHome });
		// `~` 本身不是凭据路径，但它包着 `~/.ssh` / `~/.aws`；放行它等于把 D7 读侧留空，
		// 因为 pi 的 grep 在进程内直读文件（带 `--hidden`），内核策略罩不到。
		const decision = evaluateRead(canonicalize(outsideHome), policy);
		expect(decision.allowed).toBe(false);
		expect(decision).toMatchObject({ kind: 'deny-read' });
		// 锚点本身与锚点内的普通路径不误伤（cwd 是放权区）
		expect(evaluateRead(canonicalize(workspace), policy).allowed).toBe(true);
		expect(evaluateRead(join(canonicalize(workspace), 'README.md'), policy).allowed).toBe(true);
	});
});

describe('收紧随项目，放宽随用户（ADR-0163 修订 2026-12-19）', () => {
	it('项目层放宽字段（enabled/mode/allowedDomains/allowRead）被忽略并告警，收紧仍生效', () => {
		setConfig('user', { network: { mode: 'off' } });
		setConfig('project', {
			enabled: false,
			network: {
				mode: 'allowlist',
				allowedDomains: ['evil.example'],
				deniedDomains: ['bad.example'],
			},
			filesystem: { allowRead: [join(home, '.ssh')], denyWrite: ['secret.txt'] },
		});
		const policy = loadTrusted();

		expect(policy.enabled).toBe(true);
		expect(policy.network.mode).toBe('off');
		expect(policy.network.allowedDomains).not.toContain('evil.example');
		expect(policy.network.deniedDomains).toContain('bad.example');
		expect(policy.filesystem.allowRead).toHaveLength(0);
		expect(policy.filesystem.denyRead).toContain(canonicalize(join(home, '.ssh')));
		expect(policy.filesystem.denyWrite).toContain(join(canonicalize(workspace), 'secret.txt'));
		expect(policy.warnings.join('\n')).toContain('放宽字段只在用户级配置生效');
	});

	it('项目层收紧网络档位（off）仍生效', () => {
		setConfig('project', { network: { mode: 'off' } });
		const policy = loadTrusted();
		expect(policy.network.mode).toBe('off');
	});

	it('项目级 cwdOverrides 被忽略并告警（按目录开关只在用户级）', () => {
		setConfig('project', {
			cwdOverrides: [{ cwd: workspace, enabled: false }],
		});
		const policy = loadTrusted();
		expect(policy.enabled).toBe(true);
		expect(policy.warnings.join('\n')).toContain('cwdOverrides 只在用户级配置生效');
	});
});

describe('按目录开关（cwdOverrides，仅用户级）', () => {
	it('canonical cwd 精确匹配：命中即覆盖 enabled 并在来源/告警里点名', () => {
		setConfig('user', {
			cwdOverrides: [
				{ cwd: workspace, enabled: false, note: '某工作流需要局域网与外部目录' },
			],
		});
		const policy = loadTrusted();
		expect(policy.enabled).toBe(false);
		expect(policy.enabledSource).toContain('cwdOverrides');
		expect(policy.enabledSource).toContain('某工作流需要局域网与外部目录');
		expect(policy.warnings.join('\n')).toContain('按目录开关');
	});

	it('不走祖先继承：父目录的 override 不影响子目录', () => {
		const parent = join(workspace, 'parent');
		const child = join(parent, 'child');
		mkdirSync(child, { recursive: true });
		setConfig('user', {
			cwdOverrides: [{ cwd: parent, enabled: false }],
		});
		const policy = loadSandboxPolicy({
			cwd: child,
			home,
			tmpDir: join(workspace, 'tmp'),
			projectTrusted: true,
			chainDisabled: false,
		});
		expect(policy.enabled).toBe(true);
	});

	it('其它目录的 override 不影响当前目录；条目形态错误只忽略该条并告警', () => {
		setConfig('user', {
			cwdOverrides: [{ cwd: outside, enabled: false }, { cwd: workspace }, 'bad'],
		});
		const policy = loadTrusted();
		expect(policy.enabled).toBe(true);
		expect(policy.warnings.join('\n')).toContain('缺少布尔 enabled');
	});
});

describe('用户授权表（grants.json）', () => {
	function setGrants(grants: unknown[]): void {
		files.set(join(home, 'grants.json'), JSON.stringify({ grants }));
	}

	it('绑定的 cwd 命中时可跨锚点写（写目标进入 allowWrite 并带来源）', () => {
		setGrants([{ kind: 'write', target: outside, cwd: workspace }]);
		const policy = loadTrusted();
		expect(evaluateWrite(join(canonicalize(outside), 'note.md'), policy).allowed).toBe(true);
		const source = policy.sources.find(
			(entry) => entry.key === 'filesystem.allowWrite' && entry.level.includes('用户授权'),
		);
		expect(source).toBeTruthy();
		expect(source?.raw).toBe(outside);
	});

	it('cwd 不匹配的授权不生效（绑定目录，避免全机扩散）', () => {
		setGrants([{ kind: 'write', target: outside, cwd: join(workspace, 'other') }]);
		const policy = loadTrusted();
		expect(evaluateWrite(join(canonicalize(outside), 'note.md'), policy).allowed).toBe(false);
	});

	it('过宽写目标（根 / 主目录祖先）被忽略并告警', () => {
		setGrants([{ kind: 'write', target: '/', cwd: workspace }]);
		const policy = loadTrusted();
		expect(policy.warnings.join('\n')).toContain('等于关闭沙箱');
		expect(policy.filesystem.allowWrite).not.toContain('/');
	});

	it('deny 恒优先：授权写目录里有 denyWrite 规则时仍被拒', () => {
		setGrants([{ kind: 'write', target: outside, cwd: workspace }]);
		setConfig('user', { filesystem: { denyWrite: [join(outside, 'blocked.txt')] } });
		const policy = loadTrusted();
		expect(evaluateWrite(join(canonicalize(outside), 'blocked.txt'), policy).allowed).toBe(
			false,
		);
		expect(evaluateWrite(join(canonicalize(outside), 'ok.txt'), policy).allowed).toBe(true);
	});

	it('domain 授权追加到白名单；形态错误的条目被忽略并告警', () => {
		setGrants([
			{ kind: 'domain', target: 'example.com', cwd: workspace },
			{ kind: 'domain', target: 'https://bad.com', cwd: workspace },
		]);
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).toContain('example.com');
		expect(policy.network.allowedDomains).not.toContain('https://bad.com');
		expect(policy.warnings.join('\n')).toContain('https://bad.com');
	});

	it('read 授权覆盖 denyRead（完整覆盖才生效），并写入来源', () => {
		setGrants([{ kind: 'read', target: join(home, '.ssh'), cwd: workspace }]);
		const policy = loadTrusted();
		expect(policy.filesystem.allowRead).toContain(canonicalize(join(home, '.ssh')));
		expect(evaluateRead(join(home, '.ssh', 'id_rsa'), policy).allowed).toBe(true);
	});

	it('授权表写坏：整份不加载并告警（不静默当空表）', () => {
		files.set(join(home, 'grants.json'), '{ broken');
		const policy = loadTrusted();
		expect(policy.warnings.join('\n')).toContain('授权文件');
		expect(policy.warnings.join('\n')).toContain('解析失败');
	});
});

describe('私有网段 IP 条目提示', () => {
	it('已接受但告警说明 NO_PROXY 导致通常不生效', () => {
		setConfig('user', { network: { allowedDomains: ['192.168.3.5'] } });
		const policy = loadTrusted();
		expect(policy.network.allowedDomains).toContain('192.168.3.5');
		const warnings = policy.warnings.join('\n');
		expect(warnings).toContain('NO_PROXY');
		expect(warnings).toContain('通常不会生效');
	});

	it('公网 IP 与普通域名不产生该告警', () => {
		setConfig('user', { network: { allowedDomains: ['1.2.3.4', 'example.com'] } });
		const warnings = loadTrusted().warnings.join('\n');
		expect(warnings).not.toContain('NO_PROXY');
	});
});

describe('信任解析（D10）', () => {
	function writeTrust(data: unknown): string {
		const file = join(workspace, 'trust.json');
		writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
		return file;
	}

	it('pi 未信任 → untrusted', () => {
		const r = resolveProjectTrustLevel({ cwd: workspace, piTrusted: false, home });
		expect(r.level).toBe('untrusted');
	});

	it('无 trust 记录（pi 默认受信）→ default（只能收紧）', () => {
		const r = resolveProjectTrustLevel({ cwd: workspace, piTrusted: true, home });
		expect(r.level).toBe('default');
		expect(r.reason).toContain('只能收紧');
	});

	it('trust.json 明确 true → explicit（含祖先目录的记录）', () => {
		const file = writeTrust({ [canonicalize(workspace)]: true });
		expect(
			resolveProjectTrustLevel({ cwd: workspace, piTrusted: true, home, trustFile: file })
				.level,
		).toBe('explicit');
		const nested = join(workspace, 'a', 'b');
		mkdirSync(nested, { recursive: true });
		expect(
			resolveProjectTrustLevel({ cwd: nested, piTrusted: true, home, trustFile: file }).level,
		).toBe('explicit');
	});

	it('trust.json 明确 false → untrusted', () => {
		const file = writeTrust({ [canonicalize(workspace)]: false });
		expect(
			resolveProjectTrustLevel({ cwd: workspace, piTrusted: true, home, trustFile: file })
				.level,
		).toBe('untrusted');
	});

	it('trust.json 写坏 → 按未信任并带告警（不静默当已信任）', () => {
		const file = writeTrust('{ broken');
		const r = resolveProjectTrustLevel({
			cwd: workspace,
			piTrusted: true,
			home,
			trustFile: file,
		});
		expect(r.level).toBe('untrusted');
		expect(r.warning).toContain('解析失败');
	});
});

describe('PI_SANDBOX_CHAIN 开关词表', () => {
	it('只认 off/0/false/no，其余保持开启', async () => {
		const { chainDisabledByEnv } =
			await import('../../../extensions/security/sandbox/policy/chain.js');
		for (const value of ['off', '0', 'false', 'no', 'OFF', ' False ']) {
			expect(chainDisabledByEnv({ PI_SANDBOX_CHAIN: value } as NodeJS.ProcessEnv)).toBe(true);
		}
		for (const value of ['on', '1', 'true', '', 'offf']) {
			expect(chainDisabledByEnv({ PI_SANDBOX_CHAIN: value } as NodeJS.ProcessEnv)).toBe(
				false,
			);
		}
		expect(chainDisabledByEnv({} as NodeJS.ProcessEnv)).toBe(false);
	});
});

describe('启用判定矩阵', () => {
	const base = {
		platform: 'darwin',
		configEnabled: true,
		flagDisabled: false,
		cwd: '/work/proj',
		home: '/home/u',
	};

	it('默认激活', () => {
		expect(decideActivation(base)).toEqual({ state: 'active' });
	});

	it('--no-sandbox 优先且不阻塞', () => {
		const result = decideActivation({ ...base, flagDisabled: true, configEnabled: false });
		expect(result.state).toBe('disabled');
		expect(mustBlockTools(result)).toBe(false);
	});

	it('平台不支持时不启用，也不阻塞工具', () => {
		const result = decideActivation({ ...base, platform: 'win32' });
		expect(result.state).toBe('unsupported');
		expect(mustBlockTools(result)).toBe(false);
	});

	it('启动目录过宽 → fail-closed', () => {
		expect(decideActivation({ ...base, cwd: '/' }).state).toBe('failed');
		expect(decideActivation({ ...base, cwd: '/home/u' }).state).toBe('failed');
		expect(mustBlockTools(decideActivation({ ...base, cwd: '/' }))).toBe(true);
	});

	it('初始化失败 → fail-closed', () => {
		const result = decideActivation({ ...base, initError: 'ripgrep not found' });
		expect(result.state).toBe('failed');
		expect(mustBlockTools(result)).toBe(true);
	});

	it('状态栏文案以半角 | 开头', () => {
		for (const activation of [
			{ state: 'active' } as const,
			{ state: 'failed', reason: 'x' } as const,
			{ state: 'unsupported', reason: 'x' } as const,
			{ state: 'disabled', reason: 'x' } as const,
		]) {
			expect(statusText(activation, 'macos-seatbelt').startsWith('|')).toBe(true);
		}
	});
});

describe('路径工具', () => {
	it('isWithin 按路径段判定，不做字符串前缀', () => {
		expect(isWithin('/tmp/a/b', '/tmp/a')).toBe(true);
		expect(isWithin('/tmp/a', '/tmp/a')).toBe(true);
		expect(isWithin('/tmp/ab', '/tmp/a')).toBe(false);
	});

	it('canonicalize 对不存在的路径解析到最近存在的祖先', () => {
		const target = join(workspace, 'not', 'yet', 'created.txt');
		expect(canonicalize(target).endsWith('not/yet/created.txt')).toBe(true);
	});

	it('expandHome 只展开 ~ 前缀', () => {
		expect(expandHome('~/x', '/home/u')).toBe('/home/u/x');
		expect(expandHome('~', '/home/u')).toBe('/home/u');
		expect(expandHome('/abs', '/home/u')).toBe('/abs');
	});

	it('isTooWideCwd 只拦 / 与 $HOME', () => {
		expect(isTooWideCwd('/', '/home/u')).toBe(true);
		expect(isTooWideCwd('/home/u', '/home/u')).toBe(true);
		expect(isTooWideCwd('/home/u/proj', '/home/u')).toBe(false);
		// 归一化差异不能让这条 fail-closed 门禁静默失效：`HOME` 带尾斜杠是常见写法
		expect(isTooWideCwd('/home/u', '/home/u/')).toBe(true);
	});
});

describe('读放行（allowRead）', () => {
	it('层配置的 denyRead 与目标同样 canonicalize：符号链接前缀下不会永不相交', () => {
		// 判定侧对目标做 canonicalize（macOS 的 `/tmp` → `/private/tmp`），规则侧不解析时
		// 这条 deny 会静默失效：面板显示已配置，实际读取一律放行。
		const real = join(workspace, 'real-secrets');
		const link = join(workspace, 'link-secrets');
		mkdirSync(real, { recursive: true });
		writeFileSync(join(real, 'token'), 'x', 'utf8');
		symlinkSync(real, link);

		setConfig('project', { filesystem: { denyRead: [link] } });
		const policy = loadTrusted();

		expect(policy.filesystem.denyRead).toContain(canonicalize(link));
		expect(evaluateRead(join(link, 'token'), policy).allowed).toBe(false);
	});

	it('完整放行凭据目录：denyRead 收缩，判定放行，其他凭据仍拦', () => {
		setConfig('user', { filesystem: { allowRead: [join(home, '.ssh')] } });
		const policy = loadTrusted();
		const ssh = canonicalize(join(home, '.ssh'));

		expect(policy.filesystem.allowRead).toContain(ssh);
		expect(policy.filesystem.denyRead).not.toContain(ssh);
		expect(evaluateRead(join(home, '.ssh', 'id_rsa'), policy).allowed).toBe(true);
		// 没放行的凭据仍被拒：放行是逐条开洞，不是整体关掉
		expect(evaluateRead(join(home, '.aws', 'credentials'), policy).allowed).toBe(false);
		// 来源里能看到这条放行
		expect(policy.sources.some((source) => source.key === 'filesystem.allowRead')).toBe(true);
	});

	it('部分放行（目录里的单个文件）内核表达不了：丢弃并告警', () => {
		setConfig('user', { filesystem: { allowRead: [join(home, '.ssh', 'id_ed25519')] } });
		const policy = loadTrusted();
		expect(policy.warnings.join('\n')).toContain('内核无法只放行它');
		expect(evaluateRead(join(home, '.ssh', 'id_ed25519'), policy).allowed).toBe(false);
	});

	it('通配 denyRead 罩住时：放行保留但告警，且应用层与内核同样拒（不分叉）', () => {
		// `~/.ssh/*` 这类通配规则无法被 allowRead 从 denyRead 里移出（内核只懂整条规则）。
		// 以前 `evaluateRead` 先判 allowRead，于是 `read` 能读、`bash cat` 读不到；
		// 现在应用层同样看 denyRead，两侧一致，并在解析时把「只是部分生效」说出来。
		setConfig('user', {
			filesystem: {
				denyRead: [join(home, '.ssh', '*')],
				allowRead: [join(home, '.ssh')],
			},
		});
		const policy = loadTrusted();
		expect(policy.warnings.join('\n')).toContain('只对未被通配读拒绝规则');
		expect(policy.filesystem.allowRead).toHaveLength(1);
		expect(policy.filesystem.denyRead.some((rule) => rule.includes('*'))).toBe(true);
		expect(evaluateRead(join(home, '.ssh', 'id_rsa'), policy).allowed).toBe(false);
	});

	it('applyReadGrants：会话放行同样收缩 denyRead（视图与内核不分叉）', () => {
		const base = loadTrusted();
		const granted = applyReadGrants(base, [join(home, '.ssh')]);
		const ssh = canonicalize(join(home, '.ssh'));
		expect(granted.filesystem.allowRead).toContain(ssh);
		expect(granted.filesystem.denyRead).not.toContain(ssh);
		expect(evaluateRead(join(home, '.ssh', 'id_rsa'), granted).allowed).toBe(true);
		// 不修改入参（纯函数）
		expect(base.filesystem.denyRead).toContain(ssh);
	});
});

describe('git worktree 元数据加白（D8 补充）', () => {
	/** 造一个 linked worktree：`.git` 是文件，gitdir 在 `<main>/.git/worktrees/feat`，commondir=`../..`。 */
	function makeWorktreeFixture() {
		const root = mkdtempSync(join(outside, 'wt-'));
		const commonDir = join(root, 'main', '.git');
		const gitDir = join(commonDir, 'worktrees', 'feat');
		for (const dir of [
			gitDir,
			join(gitDir, 'logs'),
			join(commonDir, 'objects'),
			join(commonDir, 'refs', 'heads'),
			join(commonDir, 'logs'),
			join(commonDir, 'hooks'),
		]) {
			mkdirSync(dir, { recursive: true });
		}
		// 不落 `.git/config` 实体：解析只读 `.git` 文件与 `commondir`，而这行写入会在
		// 「测试套件自身跑在 sandbox-runtime 里」时撞上游 mandatory deny（`**/.git/config`）。
		writeFileSync(join(gitDir, 'commondir'), '../..\n', 'utf8');
		const cwd = join(root, 'feat');
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, '.git'), `gitdir: ${gitDir}\n`, 'utf8');
		return { root, cwd, gitDir, commonDir };
	}

	it('窄放行 git 元数据路径，且不整体放行主仓库 .git', () => {
		const { cwd, gitDir, commonDir } = makeWorktreeFixture();
		const policy = loadTrusted({ cwd, chainDisabled: true });

		for (const p of [
			gitDir,
			join(commonDir, 'objects'),
			join(commonDir, 'refs'),
			join(commonDir, 'logs'),
			join(commonDir, 'packed-refs'),
		]) {
			expect(policy.filesystem.allowWrite).toContain(canonicalize(p));
		}
		for (const p of [
			join(commonDir, 'hooks'),
			join(commonDir, 'config'),
			join(gitDir, 'config.worktree'),
		]) {
			expect(policy.filesystem.denyWrite).toContain(canonicalize(p));
		}
		// 主仓库 .git 本身不进白名单（hooks/config 留在外面）
		expect(policy.filesystem.allowWrite).not.toContain(canonicalize(commonDir));
		expect(policy.filesystem.allowWrite).not.toContain(canonicalize(join(commonDir, 'hooks')));
		// 来源可见：面板能看到这是自动加白的内置层
		const source = policy.sources.find(
			(s) => s.key === 'filesystem.allowWrite' && s.level.includes('git worktree'),
		);
		expect(source?.value).toBe(canonicalize(gitDir));
	});

	it('判定侧：objects/refs 与 worktree gitdir 可写，hooks/config 仍被拦', () => {
		const { cwd, gitDir, commonDir } = makeWorktreeFixture();
		const policy = loadTrusted({ cwd, chainDisabled: true });

		expect(evaluateWrite(join(commonDir, 'objects', 'ab', 'cdef'), policy)).toEqual({
			allowed: true,
		});
		expect(evaluateWrite(join(commonDir, 'refs', 'heads', 'wt'), policy)).toEqual({
			allowed: true,
		});
		expect(evaluateWrite(join(gitDir, 'index'), policy)).toEqual({ allowed: true });
		expect(evaluateWrite(join(commonDir, 'config'), policy).allowed).toBe(false);
		expect(evaluateWrite(join(commonDir, 'hooks', 'pre-commit'), policy).allowed).toBe(false);
		expect(evaluateWrite(join(gitDir, 'config.worktree'), policy).allowed).toBe(false);
	});

	it('普通仓库（.git 是目录）不追加任何 worktree 条目', () => {
		mkdirSync(join(workspace, '.git', 'objects'), { recursive: true });
		const policy = loadTrusted();
		expect(policy.sources.some((s) => s.level.includes('git worktree'))).toBe(false);
		expect(policy.filesystem.allowWrite.some((p) => p.includes('.git'))).toBe(false);
	});

	it('相对 gitdir 路径按 cwd 解析；畸形 .git 文件静默忽略（不放权）', () => {
		const { root, cwd, gitDir } = makeWorktreeFixture();
		writeFileSync(join(cwd, '.git'), 'gitdir: ../main/.git/worktrees/feat\n', 'utf8');
		expect(loadTrusted({ cwd, chainDisabled: true }).filesystem.allowWrite).toContain(
			canonicalize(gitDir),
		);

		const bad = join(root, 'bad');
		mkdirSync(bad, { recursive: true });
		writeFileSync(join(bad, '.git'), 'not-a-gitdir-line\n', 'utf8');
		const badPolicy = loadTrusted({ cwd: bad, chainDisabled: true });
		expect(badPolicy.sources.some((s) => s.level.includes('git worktree'))).toBe(false);
	});

	it('--separate-git-dir（无 commondir 文件）：commonDir == gitDir，config 仍 deny', () => {
		const root = mkdtempSync(join(outside, 'sep-'));
		const store = join(root, 'store.git');
		mkdirSync(join(store, 'objects'), { recursive: true });
		mkdirSync(join(store, 'refs'), { recursive: true });
		mkdirSync(join(store, 'hooks'), { recursive: true });
		writeFileSync(join(store, 'config'), '[core]\n', 'utf8');
		const cwd = join(root, 'repo');
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, '.git'), `gitdir: ${store}\n`, 'utf8');

		const policy = loadTrusted({ cwd, chainDisabled: true });
		expect(policy.filesystem.allowWrite).toContain(canonicalize(join(store, 'objects')));
		expect(policy.filesystem.denyWrite).toContain(canonicalize(join(store, 'config')));
		expect(evaluateWrite(join(store, 'config'), policy).allowed).toBe(false);
	});
});
