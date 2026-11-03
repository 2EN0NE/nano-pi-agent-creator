/**
 * 目录级 preset 策略链测试（ADR-0071 / ADR-0072）
 *
 * 两层：
 *  - **纯函数层**：扫描 / JSONC 解析 / 逐层合并，全部不依赖 pi 运行时。
 *  - **接线层**：fake pi 驱动 presetExtension，验证启动优先级（flag > 链 > 会话记忆）、
 *    三态 `tools`、来源标记、未知项不阻塞、横幅内容。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

vi.mock('@zenone/pi-selector', () => ({
	showSelect: vi.fn(),
	showConfirm: vi.fn(),
	showConfirmDestructive: vi.fn(),
	isSelecting: () => false,
}));
vi.mock('../../../extensions/meta/preset/model.js', () => ({
	default: vi.fn(),
	registerModelApi: vi.fn(),
	pickModel: vi.fn(),
}));
// 捕获 preset 的日志：链的「未知技能」只在日志里可见（启动横幅此刻已撤），必须可断言。
const { infoSpy, warnSpy } = vi.hoisted(() => ({ infoSpy: vi.fn(), warnSpy: vi.fn() }));
vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({
		debug: () => {},
		info: infoSpy,
		warn: warnSpy,
		error: () => {},
	}),
}));

import presetExtension, {
	CHAIN_PRESET_ID,
	formatToolsField,
} from '../../../extensions/meta/preset/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import {
	applyToolEntries,
	chainDisabledByEnv,
	diffAgainstBaseline,
	displayPolicyPath,
	findPolicyFiles,
	isAbsentStatError,
	parsePolicyText,
	readChain,
	resolveChain,
	stripJsonComments,
	type PolicyFileResult,
} from '../../../extensions/meta/preset/chain.js';

const ORIGINAL_HOME = process.env.HOME;
let tmpRoot: string;
/** 本用例创建的全部临时目录（`makeTree` 与 `isolatedHome` 各造一个，都要清）。 */
const createdDirs: string[] = [];

function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
}

/** 造一个目录树：{相对路径: 内容}。 */
function makeTree(files: Record<string, string>): string {
	tmpRoot = makeTmpDir('preset-chain-');
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(tmpRoot, rel);
		mkdirSync(join(abs, '..'), { recursive: true });
		writeFileSync(abs, content, 'utf8');
	}
	return tmpRoot;
}

function policyFile(path: string, raw: string): PolicyFileResult {
	return parsePolicyText(path, raw);
}

const BASE_TOOLS = ['read', 'bash', 'edit', 'write'];
const baseOptions = { baseTools: BASE_TOOLS, baseSkills: [] };

beforeEach(() => {
	process.env.HOME = ORIGINAL_HOME;
});
afterEach(() => {
	process.env.HOME = ORIGINAL_HOME;
	// 删**全部**本用例建的目录：接线用例会先 isolatedHome() 再 makeTree()，
	// 只删最后一次的 tmpRoot 会让 /tmp/preset-chain-home-* 每次残留。
	for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	delete (globalThis as Record<string, unknown>).__toolsApi;
	delete (globalThis as Record<string, unknown>).__skillsApi;
	delete (globalThis as Record<string, unknown>).__presetGuard;
	delete (globalThis as Record<string, unknown>).__presetApi;
	delete process.env.PI_PRESET_CHAIN;
});

// ──────────────────────────────────────────────────────────────────────────────
// 纯函数层
// ──────────────────────────────────────────────────────────────────────────────

describe('stripJsonComments', () => {
	it('去掉行注释与尾随逗号', () => {
		const out = stripJsonComments('{\n  // 说明\n  "a": 1,\n}');
		expect(JSON.parse(out)).toEqual({ a: 1 });
	});

	it('去掉块注释', () => {
		const out = stripJsonComments('{ /* 段落标题 */ "a": 1 }');
		expect(JSON.parse(out)).toEqual({ a: 1 });
	});

	it('字符串里的 // 与 /* 不被当注释', () => {
		const src = '{ "instructions": "见 https://example.com/a/*b*/c // 不是注释" }';
		expect(JSON.parse(stripJsonComments(src))).toEqual({
			instructions: '见 https://example.com/a/*b*/c // 不是注释',
		});
	});

	it('字符串里的尾随逗号不被删（只在 } / ] 前删）', () => {
		const src = '{ "a": "x,", "b": [1, 2,] }';
		expect(JSON.parse(stripJsonComments(src))).toEqual({ a: 'x,', b: [1, 2] });
	});
});

describe('parsePolicyText', () => {
	it('解析完整策略', () => {
		const r = policyFile(
			'/x/.agents/preset.jsonc',
			`{
				// 项目默认
				"name": "repo",
				"tools": ["-write", "+grep"],
				"skills": ["alpha"],
				"provider": "p",
				"model": "m",
				"thinkingLevel": "high",
				"instructions": "只读"
			}`,
		);
		expect(r.error).toBeUndefined();
		expect(r.policy).toEqual({
			name: 'repo',
			tools: ['-write', '+grep'],
			skills: ['alpha'],
			provider: 'p',
			model: 'm',
			thinkingLevel: 'high',
			instructions: '只读',
		});
	});

	it('未知顶层字段 → 记录但不影响其他字段', () => {
		const r = policyFile('/x', '{"tool": ["read"], "tools": ["read"]}');
		expect(r.error).toBeUndefined();
		expect(r.unknownKeys).toEqual(['tool']);
		expect(r.policy?.tools).toEqual(['read']);
	});

	it('类型/取值非法 → 该字段被忽略并记录', () => {
		const r = policyFile(
			'/x',
			'{"tools": "read", "skills": [1], "thinkingLevel": "ultra", "instructions": 3}',
		);
		expect(r.policy).toEqual({});
		expect(r.invalidKeys.sort()).toEqual(
			['instructions', 'skills', 'thinkingLevel', 'tools'].sort(),
		);
	});

	it('null 等于「无规则」（ADR-0071）', () => {
		const r = policyFile('/x', '{"tools": null, "skills": null}');
		expect(r.policy).toEqual({});
		expect(r.invalidKeys).toEqual([]);
	});

	it('空字符串条目按非法值可见上报，而不是静默变空集', () => {
		// 整字段只有空条目：整字段非法并丢弃（= 无规则）。若落成 `[]`，ADR-0071 会读成「全禁」。
		const r = parsePolicyText('/a/.agents/preset.jsonc', '{"tools": [""]}');
		expect(r.policy?.tools).toBeUndefined();
		expect(r.invalidKeys).toContain('tools');
		// 合法条目照常保留，同时提示存在空条目
		const mixed = parsePolicyText('/a/.agents/preset.jsonc', '{"tools": ["read", "  "]}');
		expect(mixed.policy?.tools).toEqual(['read']);
		expect(mixed.invalidKeys).toContain('tools');
		// 原始空数组仍是空集（ADR-0071），与「全空条目」不同
		expect(parsePolicyText('/a/.agents/preset.jsonc', '{"tools": []}').policy?.tools).toEqual(
			[],
		);
	});

	it('空文件 → error（顶层不是对象）', () => {
		expect(policyFile('/x', '   ').policy).toBeUndefined();
		expect(policyFile('/x', '   ').error).toBeTruthy();
	});

	it('语法错误 → error，且不抛', () => {
		const r = policyFile('/x', '{"tools": [}');
		expect(r.policy).toBeUndefined();
		expect(r.error).toBeTruthy();
	});

	it('顶层不是对象 → error', () => {
		expect(policyFile('/x', '[1,2]').error).toBe('顶层必须是对象');
	});
});

describe('findPolicyFiles', () => {
	// 注意：链扫到文件系统根，临时目录的祖先（`/tmp`、`~`）在开发机上可能有
	// `.agents/preset.jsonc`（本特性的推荐用法）。故断言只覆盖**本树内**的路径。
	const under = (root: string, files: string[]) => files.filter((p) => p.startsWith(root + '/'));

	it('从 cwd 向上收集，远 → 近', () => {
		const root = makeTree({
			'.agents/preset.jsonc': '{}',
			'a/.agents/preset.jsonc': '{}',
			'a/b/.agents/preset.jsonc': '{}',
		});
		const files = findPolicyFiles(join(root, 'a', 'b'));
		expect(under(root, files)).toEqual([
			join(root, '.agents', 'preset.jsonc'),
			join(root, 'a', '.agents', 'preset.jsonc'),
			join(root, 'a', 'b', '.agents', 'preset.jsonc'),
		]);
	});

	it('无文件 → 本树内为空', () => {
		const root = makeTree({ 'a/keep.txt': '' });
		expect(under(root, findPolicyFiles(join(root, 'a')))).toEqual([]);
	});

	it('readChain 保留解析失败的文件（错误可见）', () => {
		const root = makeTree({ '.agents/preset.jsonc': '{oops' });
		const chain = readChain(root).filter((f) => f.path.startsWith(root + '/'));
		expect(chain).toHaveLength(1);
		expect(chain[0].error).toBeTruthy();
	});

	it('preset.jsonc 是目录 → 当作「这一层没有策略文件」', () => {
		const root = makeTree({ 'a/keep.txt': '' });
		mkdirSync(join(root, '.agents', 'preset.jsonc'), { recursive: true });
		expect(under(root, findPolicyFiles(root))).toEqual([]);
	});

	it('stat 错误分类：ENOENT/ENOTDIR 才算「不存在」，权限等必须可见', () => {
		expect(isAbsentStatError('ENOENT')).toBe(true);
		expect(isAbsentStatError('ENOTDIR')).toBe(true);
		expect(isAbsentStatError('EACCES')).toBe(false);
		expect(isAbsentStatError('EIO')).toBe(false);
		expect(isAbsentStatError(undefined)).toBe(false);
	});
});

describe('applyToolEntries（与 pi defaultTools 同语义）', () => {
	it('纯名列表整体替换', () => {
		expect(applyToolEntries(['read', 'bash'], ['read', 'grep'])).toEqual(['read', 'grep']);
	});

	it('仅修饰项 → 在当前结果上增减', () => {
		expect(applyToolEntries(['read', 'bash'], ['-bash', '+grep'])).toEqual(['read', 'grep']);
	});

	it('空数组 → 空集（ADR-0071）', () => {
		expect(applyToolEntries(['read', 'bash'], [])).toEqual([]);
	});
});

describe('resolveChain', () => {
	const two = (far: string, near: string): PolicyFileResult[] => [
		policyFile('/far/.agents/preset.jsonc', far),
		policyFile('/near/.agents/preset.jsonc', near),
	];

	it('单层：纯名替换基线', () => {
		const r = resolveChain(
			[policyFile('/near/.agents/preset.jsonc', '{"tools": ["read","grep"]}')],
			baseOptions,
		);
		expect(r.active).toBe(true);
		expect(r.policy.tools).toEqual(['read', 'grep']);
	});

	it('修饰项作用在默认工具选择上', () => {
		const r = resolveChain(
			[policyFile('/near/.agents/preset.jsonc', '{"tools": ["-write","+grep"]}')],
			baseOptions,
		);
		expect(r.policy.tools).toEqual(['read', 'bash', 'edit', 'grep']);
	});

	it('逐层累加：远 `-write` + 近 `-bash` + 最近 `+grep`', () => {
		const r = resolveChain(
			[
				policyFile('/a/.agents/preset.jsonc', '{"tools": ["-write"]}'),
				policyFile('/a/b/.agents/preset.jsonc', '{"tools": ["-bash"]}'),
				policyFile('/a/b/c/.agents/preset.jsonc', '{"tools": ["+grep"]}'),
			],
			baseOptions,
		);
		expect(r.policy.tools).toEqual(['read', 'edit', 'grep']);
	});

	it('近层纯名列表可以整体中和远端约束', () => {
		const r = resolveChain(
			two('{"tools": ["-write","-bash"]}', '{"tools": ["read","write"]}'),
			{
				...baseOptions,
			},
		);
		expect(r.policy.tools).toEqual(['read', 'write']);
	});

	it('空集是真实断言，不是「无规则」', () => {
		const r = resolveChain([policyFile('/near/.agents/preset.jsonc', '{"tools": []}')], {
			...baseOptions,
		});
		expect(r.policy.tools).toEqual([]);
	});

	it('字段缺失 = 无规则（不会把 tools 变成 undefined 之外的形态）', () => {
		const r = resolveChain([policyFile('/near/.agents/preset.jsonc', '{"instructions":"x"}')], {
			...baseOptions,
		});
		expect(r.policy.tools).toBeUndefined();
		expect(r.policy.instructions).toBe('x');
	});

	it('skills 同样支持修饰项，基线 = 本机已知技能', () => {
		const r = resolveChain(
			[
				policyFile('/a/.agents/preset.jsonc', '{"skills": ["+beta"]}'),
				policyFile('/a/b/.agents/preset.jsonc', '{"skills": ["-alpha"]}'),
			],
			{ ...baseOptions, baseSkills: ['alpha', 'gamma'] },
		);
		expect(r.policy.skills).toEqual(['gamma', 'beta']);
	});

	it('skills 修饰项在基线未加载时不会被当成空集（不反转成全禁/单元素白名单）', () => {
		const files = [
			policyFile('/a/.agents/preset.jsonc', '{"skills": ["+beta"]}'),
			policyFile('/a/b/.agents/preset.jsonc', '{"skills": ["-alpha"]}'),
		];
		const { baseSkills: _unused, ...noSkillsBaseline } = baseOptions;
		const r = resolveChain(files, noSkillsBaseline);
		// 基线未知 ⇒ 无法确定「删一个/加一个」的结果，不能施加上去。
		expect(r.policy.skills).toBeUndefined();
		expect(r.skillsDeferred).toHaveLength(2);
	});

	it('基线未加载时纯白名单 / 空集仍然可以确定施加', () => {
		const { baseSkills: _unused, ...noSkillsBaseline } = baseOptions;
		expect(
			resolveChain([policyFile('/a/.agents/preset.jsonc', '{"skills": ["beta"]}')], {
				...noSkillsBaseline,
			}).policy.skills,
		).toEqual(['beta']);
		expect(
			resolveChain([policyFile('/a/.agents/preset.jsonc', '{"skills": []}')], {
				...noSkillsBaseline,
			}).policy.skills,
		).toEqual([]);
	});

	it('instructions 远 → 近拼接', () => {
		const r = resolveChain(
			two('{"instructions":"远端"}', '{"instructions":"近端"}'),
			baseOptions,
		);
		expect(r.policy.instructions).toBe('远端\n\n近端');
	});

	it('标量近者覆盖', () => {
		const r = resolveChain(
			two(
				'{"provider":"p1","model":"m1","thinkingLevel":"low"}',
				'{"model":"m2","thinkingLevel":"high"}',
			),
			baseOptions,
		);
		expect(r.policy.provider).toBe('p1');
		expect(r.policy.model).toBe('m2');
		expect(r.policy.thinkingLevel).toBe('high');
	});

	it('name 取最近一层声明；没声明则用最近一层所在目录名', () => {
		expect(resolveChain(two('{"name":"far"}', '{"name":"near"}'), baseOptions).name).toBe(
			'near',
		);
		expect(
			resolveChain([policyFile('/x/proj/.agents/preset.jsonc', '{"tools":["read"]}')], {
				...baseOptions,
			}).name,
		).toBe('proj');
	});

	it('解析失败的层不参与合并，但仍出现在报告里', () => {
		const r = resolveChain(
			[
				policyFile('/a/.agents/preset.jsonc', '{oops'),
				policyFile('/b/.agents/preset.jsonc', '{"tools":["read"]}'),
			],
			baseOptions,
		);
		expect(r.active).toBe(true);
		expect(r.layers).toHaveLength(2);
		expect(r.layers[0].error).toBeTruthy();
		expect(r.policy.tools).toEqual(['read']);
	});

	it('全部解析失败 → active=false（不干预启动状态）', () => {
		const r = resolveChain([policyFile('/a/.agents/preset.jsonc', '{oops')], baseOptions);
		expect(r.active).toBe(false);
	});

	it('确定性：同样输入两次结果完全一致', () => {
		const files = two('{"tools":["-write"]}', '{"skills":["+beta"]}');
		const a = resolveChain(files, { ...baseOptions, baseSkills: ['alpha'] });
		const b = resolveChain(files, { ...baseOptions, baseSkills: ['alpha'] });
		expect(a).toEqual(b);
	});
});

describe('chainDisabledByEnv（测试沙箱隔离开关）', () => {
	it('off / 0 / false / no（大小写、空白无关）→ 关闭', () => {
		for (const v of ['off', 'OFF', ' off ', '0', 'false', 'No']) {
			expect(chainDisabledByEnv(v)).toBe(true);
		}
	});

	it('未设置 / 其他值 → 保持启用（生产默认）', () => {
		for (const v of [undefined, '', 'on', '1', 'true', 'auto']) {
			expect(chainDisabledByEnv(v)).toBe(false);
		}
	});
});

describe('displayPolicyPath', () => {
	it('$HOME 下用 ~ 显示', () => {
		expect(displayPolicyPath('/home/u/.agents/preset.jsonc', '/home/u')).toBe(
			'~/.agents/preset.jsonc',
		);
	});
	it('$HOME 外用绝对路径', () => {
		expect(displayPolicyPath('/etc/.agents/preset.jsonc', '/home/u')).toBe(
			'/etc/.agents/preset.jsonc',
		);
	});

	it('截断按显示列而非码元数（中文目录名不超宽）', () => {
		const cjk = `/Users/jojo/项目/策略配置目录/.agents/preset.jsonc`;
		const shown = displayPolicyPath(cjk, '/home/u');
		expect(visibleWidth(shown)).toBeLessThanOrEqual(48);
		expect(shown).toContain('...');
		expect(shown.endsWith('.agents/preset.jsonc')).toBe(true);
	});

	it('过长路径从中间截断，保留目录锚点与文件名', () => {
		const long = `/very/long/path/${'x'.repeat(60)}/.agents/preset.jsonc`;
		const shown = displayPolicyPath(long, '/home/u');
		expect(shown.length).toBeLessThanOrEqual(48);
		expect(shown).toContain('...');
		expect(shown.endsWith('.agents/preset.jsonc')).toBe(true);
	});
});

// ──────────────────────────────────────────────────────────────────────────────
// 接线层（fake pi）
// ──────────────────────────────────────────────────────────────────────────────

interface FakeOpts {
	flag?: string;
	mode?: 'tui' | 'print';
	storedActiveName?: string | null;
	entries?: unknown[];
	quietStartup?: boolean;
	findModel?: (p: string, m: string) => unknown;
	/** `pi.getCommands()` 里的技能条目（模拟资源加载器清单；可在用例中途 push 模拟「稍后就绪」）。 */
	skillNames?: string[];
}

function makeFakePi(opts: FakeOpts = {}) {
	const allTools = ['read', 'bash', 'edit', 'write'];
	let active = [...allTools];
	const rec = { setActiveToolsCalls: [] as string[][], appendEntryCalls: [] as any[] };
	const handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>> = {};
	const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
	const pi = {
		on: (event: string, handler: (e: unknown, ctx: unknown) => unknown) => {
			(handlers[event] ??= []).push(handler);
		},
		registerCommand: (
			name: string,
			def: { handler: (a: string, c: unknown) => Promise<void> },
		) => {
			commands[name] = def.handler;
		},
		registerFlag: () => {},
		registerShortcut: () => {},
		getFlag: (name: string) => (name === 'preset' ? opts.flag : undefined),
		getThinkingLevel: () => 'off',
		setThinkingLevel: () => {},
		getActiveTools: () => [...active],
		setActiveTools: (tools: string[]) => {
			rec.setActiveToolsCalls.push(tools);
			active = [...tools];
		},
		getSettings: () => ({ quietStartup: opts.quietStartup ?? false }),
		// 技能清单的权威来源（ADR-0066）：直读资源加载器，不受 systemPromptOptions 就地裁剪影响。
		// ⚠ 形态必须与真 pi 一致：技能命令注册为 `skill:<name>`（只过滤 source，不去前缀）。
		// 这里若直接回裸名，`-name`/`+name` 修饰项的真实失败模式（匹配不上）就测不出来。
		getCommands: () =>
			(opts.skillNames ?? []).map((name) => ({
				name: `skill:${name}`,
				source: 'skill' as const,
				description: '',
			})),
		getAllTools: () =>
			allTools.map((name) => ({
				name,
				sourceInfo: {
					source: ['read', 'bash', 'edit', 'write'].includes(name)
						? 'builtin'
						: 'extension',
				},
			})),
		appendEntry: (type: string, data: unknown) => {
			rec.appendEntryCalls.push({ type, data });
		},
		setModel: async () => true,
		sendMessage: () => {},
	};
	const widgets: Array<{ key: string; content: string[] | undefined }> = [];
	/** 状态栏写入记录（断言展示名与身份分离用）。 */
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const ctx = {
		cwd: '',
		mode: opts.mode ?? 'print',
		hasUI: true,
		model: { provider: 'mock', id: 'm1' },
		modelRegistry: {
			getAvailable: () => [],
			find: (p: string, m: string) =>
				opts.findModel ? opts.findModel(p, m) : ({ provider: p, id: m } as unknown),
		},
		ui: {
			notify: () => {},
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			setWidget: (key: string, content: string[] | undefined) =>
				widgets.push({ key, content }),
			theme: { fg: (_c: string, t: string) => t },
			custom: async () => undefined,
			input: async () => undefined,
			editor: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => 'sess-chain',
			getEntries: () => opts.entries ?? [],
			getBranch: () => [],
		},
		getSystemPromptOptions: () => ({ skills: [] }),
		getSystemPrompt: () => '',
	};
	return { pi, rec, ctx, widgets, statuses };
}

async function fire(
	handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>>,
	event: string,
	ctx: unknown,
	payload: unknown = null,
): Promise<void> {
	for (const handler of handlers[event] ?? []) await handler(payload, ctx);
}

/** 每个接线用例都隔离 HOME + session 落盘，避免读到真实用户配置。 */
function isolatedHome(): void {
	tmpRoot = makeTmpDir('preset-chain-home-');
	process.env.HOME = tmpRoot;
	mkdirSync(join(tmpRoot, '.pi', 'agent', 'extensions-data', 'preset'), { recursive: true });
}

function writeStoredSession(activeName: string | null): void {
	writeFileSync(
		join(tmpRoot, '.pi', 'agent', 'extensions-data', 'preset', 'sess-chain.json'),
		JSON.stringify({ presets: {}, activeName }),
		'utf8',
	);
}

/** 在项目目录里写策略文件，并把 ctx.cwd 指过去。 */
function writePolicy(dir: string, rel: string, content: string): string {
	const abs = join(dir, rel);
	mkdirSync(join(abs, '..'), { recursive: true });
	writeFileSync(abs, content, 'utf8');
	return dir;
}

describe('接线：启动优先级（D2a）', () => {
	it('策略链生效：按净效果施加工具并落 source=cwd-chain', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "name": "repo", "tools": ["-write"] }');
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read', 'bash', 'edit']);
		expect(rec.appendEntryCalls.at(-1)?.data).toMatchObject({
			// 身份是固定值，不是链文件里的展示名 `name: "repo"`（ADR-0072 D4）
			name: CHAIN_PRESET_ID,
			source: 'cwd-chain',
		});
	});

	it('状态栏用链的展示名，身份仍是 cwd-chain（name 不当 ID）', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "name": "repo", "tools": ["read"] }');
		const { rec, ctx, handlers, statuses } = setup(proj);
		await fire(handlers, 'session_start', ctx);

		const shown = statuses.filter((s) => s.key === 'preset').at(-1)?.text ?? '';
		expect(shown).toContain('| 预设:repo(项目文件)');
		expect(shown).not.toContain(CHAIN_PRESET_ID);
		// 落盘的仍是身份：展示名不参与状态与恢复
		expect(rec.appendEntryCalls.at(-1)?.data.name).toBe(CHAIN_PRESET_ID);
	});

	it('链未声明 name → 展示名退回最近一层目录名，身份不变', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		const { rec, ctx, handlers, statuses } = setup(proj);
		await fire(handlers, 'session_start', ctx);

		const shown = statuses.filter((s) => s.key === 'preset').at(-1)?.text ?? '';
		expect(shown).toContain(`| 预设:${basename(proj)}(项目文件)`);
		expect(rec.appendEntryCalls.at(-1)?.data.name).toBe(CHAIN_PRESET_ID);
	});

	it('链名与具名 preset 同名（plan）时不会被当成该 preset 施加', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(
			proj,
			'.pi/extensions-data/preset/config.json',
			'{ "plan": { "tools": ["read", "grep"] } }',
		);
		writePolicy(proj, '.agents/preset.jsonc', '{ "name": "plan", "tools": ["read"] }');
		const { rec, ctx, handlers, statuses } = setup(proj);
		await fire(handlers, 'session_start', ctx);

		// 生效的是链的净效果（[read]），不是同名 plan preset 的 [read, grep]
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read']);
		expect(rec.appendEntryCalls.at(-1)?.data.name).toBe(CHAIN_PRESET_ID);
		expect(statuses.filter((s) => s.key === 'preset').at(-1)?.text).toContain(
			'| 预设:plan(项目文件)',
		);
	});

	it('链文件删除后 → 会话状态里的 cwd-chain 走「已不存在」分支，复位而非套用同名 preset', async () => {
		isolatedHome();
		// 上一次启动由链施加：身份固定 cwd-chain
		writeStoredSession(CHAIN_PRESET_ID);
		const proj = makeTree({});
		// 本次链文件已删除：恢复路径必须落在「已不存在的 preset」分支（清空 + 复位），
		// 而不是把身份字符串当具名 preset 去查、也不是套用某个同名的真实 preset。
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);

		// 已不存在 → 清空并落盘 name=null，工具复位到默认工具选择（四个内置工具）
		expect(rec.appendEntryCalls.at(-1)?.data).toMatchObject({ name: null, source: null });
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read', 'bash', 'edit', 'write']);
	});

	it('链压过会话记忆（续会话仍受限）', async () => {
		isolatedHome();
		writeStoredSession('implement');
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read']);
	});

	it('--preset 覆盖链（一次性）', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		writePolicy(proj, '.pi/extensions-data/preset/config.json', '{ "raw": { "tools": [] } }');
		const { rec, ctx, handlers } = setup(proj, { flag: 'raw' });
		await fire(handlers, 'session_start', ctx);
		// flag 生效：raw 的 tools: [] → 空集（而链的 read 未施加）
		expect(rec.setActiveToolsCalls.at(-1)).toEqual([]);
		expect(rec.appendEntryCalls.at(-1)?.data.source).toBe('flag');
	});

	it('会话内曾 /preset none（storedActiveName=null）→ 下次启动仍按链', async () => {
		isolatedHome();
		writeStoredSession(null);
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read']);
	});

	it('PI_PRESET_CHAIN=off → 存在的策略文件被忽略，且以 warn 点名被丢掉的链文件', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		process.env.PI_PRESET_CHAIN = 'off';
		const { rec, ctx, handlers, statuses } = setup(proj);
		await fire(handlers, 'session_start', ctx);

		// 不施加上限：既不写活动集，也不落 cwd-chain 身份，状态栏也没有项目文件标记
		expect(rec.setActiveToolsCalls).toEqual([]);
		expect(rec.appendEntryCalls.some((e) => e.data?.name === CHAIN_PRESET_ID)).toBe(false);
		expect(statuses.some((s) => (s.text ?? '').includes('项目文件'))).toBe(false);
		// 关掉是**可见**的，且真有链文件被丢弃时必须是 warn（不是 info）：
		// 「本来就没有链文件」与「有链文件却被丢弃」不能共用一条日志，后者才是策略静默失效。
		const disabledWarns = warnSpy.mock.calls.filter((c) =>
			String(c[0]).includes('disabled by PI_PRESET_CHAIN'),
		);
		expect(disabledWarns.length).toBeGreaterThan(0);
		expect(String(disabledWarns[0][0])).toContain(join('.agents', 'preset.jsonc'));
	});

	it('PI_PRESET_CHAIN=off 但当前 cwd 无链文件 → 只留 info（没有策略被丢弃）', async () => {
		isolatedHome();
		const proj = makeTree({});
		process.env.PI_PRESET_CHAIN = 'off';
		const { rec, ctx, handlers } = setup(proj);
		// spy 是模块级共享的，不清就看不到「本用例有没有新 warn」。
		infoSpy.mockClear();
		warnSpy.mockClear();
		await fire(handlers, 'session_start', ctx);

		expect(rec.setActiveToolsCalls).toEqual([]);
		expect(
			warnSpy.mock.calls.filter((c) => String(c[0]).includes('disabled by PI_PRESET_CHAIN')),
		).toEqual([]);
		expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('当前 cwd 无链文件'));
	});

	it('无策略文件 → 不干预（不会调 setActiveTools 施加链）', async () => {
		isolatedHome();
		const proj = makeTree({});
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls).toEqual([]);
	});

	it('未知工具不阻塞启动（不弹 toast）', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(
			proj,
			'.agents/preset.jsonc',
			'{ "tools": ["read", "org_whoami"], "skills": ["nope"] }',
		);
		const { rec, ctx, handlers } = setup(proj);
		await expect(fire(handlers, 'session_start', ctx)).resolves.toBeUndefined();
		// 活动集 = 声明名 ∩ 已注册工具（org_whoami 未注册 → 现在不生效，但声明仍留在 overlay
		// 里等待运行时注册，见 tools.ts 的 setOverlay 注释）
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read']);
	});

	it('语法错误的文件不阻塞启动，其余层仍生效', async () => {
		isolatedHome();
		const proj = makeTree({});
		writeFileSync(join(proj, 'keep.txt'), '', 'utf8');
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["read"] }');
		writePolicy(proj, 'sub/.agents/preset.jsonc', '{ oops');
		const { rec, ctx, handlers } = setup(join(proj, 'sub'));
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls.at(-1)).toEqual(['read']);
	});

	it('模型解析不到 → 该对不生效，其余字段照常', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(
			proj,
			'.agents/preset.jsonc',
			'{ "provider": "nope", "model": "nope", "tools": ["read"], "thinkingLevel": "high" }',
		);
		const { ctx, handlers } = setup(proj, { findModel: () => undefined });
		await fire(handlers, 'session_start', ctx);
		expect(ctx.model).toEqual({ provider: 'mock', id: 'm1' });
	});

	it('TUI 下挂启动横幅；quietStartup 时不挂', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["-write"] }');
		const tui = setup(proj, { mode: 'tui' });
		await fire(tui.handlers, 'session_start', tui.ctx);
		const banner = tui.widgets.find((w) => w.key === 'preset-chain')?.content;
		expect(banner?.join('\n')).toContain('.agents/preset.jsonc');
		expect(banner?.join('\n')).toContain('净效果');

		isolatedHome();
		const quiet = setup(proj, { mode: 'tui', quietStartup: true });
		await fire(quiet.handlers, 'session_start', quiet.ctx);
		expect(quiet.widgets.some((w) => w.key === 'preset-chain')).toBe(false);
	});

	it('首个 turn_start 清掉横幅', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": ["-write"] }');
		const tui = setup(proj, { mode: 'tui' });
		await fire(tui.handlers, 'session_start', tui.ctx);
		await fire(tui.handlers, 'turn_start', tui.ctx);
		expect(tui.widgets.at(-1)).toEqual({ key: 'preset-chain', content: undefined });
	});

	it('tools: [] 经由链 → 空集', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "tools": [] }');
		const { rec, ctx, handlers } = setup(proj);
		await fire(handlers, 'session_start', ctx);
		expect(rec.setActiveToolsCalls.at(-1)).toEqual([]);
	});

	it('skills 修饰项在技能清单就绪后补算（首个 before_agent_start）', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "skills": ["-alpha"] }');
		// 启动时清单为空（未就绪）→ 挂起；清单「稍后就绪」用 push 模拟
		const skillNames: string[] = [];
		const { ctx, handlers } = setup(proj, { skillNames });
		await fire(handlers, 'session_start', ctx);

		// 启动时基线未知 → 只挂起，未施加 overlay（否则 `-alpha` 会反转成「只留 alpha」）
		const api = (globalThis as Record<string, any>).__skillsApi;
		const setOverlay = vi.spyOn(api, 'setOverlay');
		expect(setOverlay).not.toHaveBeenCalled();
		// 「推迟补算」是正常流程的中间态：走 info，不占 warn（否则每次冷启动都像出问题）
		expect(
			infoSpy.mock.calls.some((c) => String(c[1]).includes('推迟到本会话首个回合补算')),
		).toBe(true);
		expect(warnSpy.mock.calls.some((c) => c.some((a) => String(a).includes('推迟')))).toBe(
			false,
		);

		skillNames.push('alpha', 'beta');
		await fire(handlers, 'before_agent_start', ctx, {
			systemPromptOptions: { skills: [{ name: 'alpha' }, { name: 'beta' }] },
			systemPrompt: '',
		});
		expect(setOverlay).toHaveBeenCalledWith(['beta']);
	});

	it('拼错的技能名在清单就绪后可见上报（冷启动时判定不了）', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "skills": ["e2e-tst"] }');
		const skillNames: string[] = [];
		const { ctx, handlers } = setup(proj, { skillNames });
		warnSpy.mockClear();
		await fire(handlers, 'session_start', ctx);
		// 启动时技能清单未就绪：不得误报「不存在」
		expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('不存在的技能'))).toBe(false);

		skillNames.push('alpha');
		// 事件里的 skills 故意给空数组：那是「被上游裁过的可见集」，不该拿来判存在性（ADR-0066）
		await fire(handlers, 'before_agent_start', ctx, {
			systemPromptOptions: { skills: [] },
			systemPrompt: '',
		});
		const warned = warnSpy.mock.calls
			.filter((c) => String(c[0]).includes('不存在的技能'))
			.map((c) => c.slice(1).join(' '));
		expect(warned.join(' ')).toContain('e2e-tst');
	});

	it('横幅「排除」行：补算后按补算过的链重算，且在 turn_start 清理之后重画', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "skills": ["-alpha"] }');
		// 冷启动：技能清单还没就绪（真机 pi 的清单在 before_agent_start 前才齐）→ 修饰项推迟
		const skills: string[] = [];
		const { ctx, handlers, widgets } = setup(proj, { mode: 'tui', skillNames: skills });

		await fire(handlers, 'session_start', ctx);
		const startup = widgets.at(-1)?.content?.join('\n') ?? '';
		expect(startup).toContain('排除(相对无管控)');
		expect(startup).toContain('待首轮补算');

		// 清单就绪 → 补算（overlay 变成 [beta]）
		skills.push('alpha', 'beta');
		await fire(handlers, 'before_agent_start', ctx, {
			systemPromptOptions: { skills: [{ name: 'beta' }] },
			systemPrompt: '',
		});
		// before_agent_start 里**不画**：紧随的 turn_start 会清掉横幅，画了也看不见
		expect(widgets.at(-1)?.content?.join('\n') ?? '').toContain('待首轮补算');

		await fire(handlers, 'turn_start', ctx);
		const repainted = widgets.at(-1)?.content?.join('\n') ?? '';
		expect(repainted).toContain('排除(相对无管控)');
		expect(repainted).toContain('技能: alpha'); // 具体名单，不是「待补算」
		expect(repainted).toContain('净效果  工具: 不限制 · 技能: beta');
		expect(repainted).not.toContain('待首轮补算');
		// 提示行随链一起重算：冷启动那条「推迟到首个回合补算」不该再出现
		expect(repainted).not.toContain('推迟到本会话首个回合补算');
	});

	it('skills: [] 全禁：排除行同样要补算，不能停在「待首轮补算」', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "skills": [] }');
		const skills: string[] = [];
		const { ctx, handlers, widgets } = setup(proj, { mode: 'tui', skillNames: skills });

		await fire(handlers, 'session_start', ctx);
		const startup = widgets.at(-1)?.content?.join('\n') ?? '';
		expect(startup).toContain('(全禁)');
		expect(startup).toContain('待首轮补算');

		skills.push('alpha', 'beta');
		await fire(handlers, 'before_agent_start', ctx, {
			systemPromptOptions: { skills: [] },
			systemPrompt: '',
		});
		await fire(handlers, 'turn_start', ctx);
		const repainted = widgets.at(-1)?.content?.join('\n') ?? '';
		// 空集的排除项 = 基线全量，不再是「待补算」
		expect(repainted).toContain('排除(相对无管控)');
		expect(repainted).not.toContain('待首轮补算');
		expect(repainted).toContain('alpha');
	});

	it('技能基线取 pi.getCommands()：上游裁剪 systemPromptOptions.skills 不误报、不改基线', async () => {
		isolatedHome();
		const proj = makeTree({});
		writePolicy(proj, '.agents/preset.jsonc', '{ "skills": ["-alpha"] }');
		// 清单启动时就就绪（同进程 /new 的情形）；事件里只给被裁过的 [beta]
		const { ctx, handlers } = setup(proj, { skillNames: ['alpha', 'beta'] });
		warnSpy.mockClear();

		const api = (globalThis as Record<string, any>).__skillsApi;
		const setOverlay = vi.spyOn(api, 'setOverlay');
		await fire(handlers, 'session_start', ctx);
		// 启动即以全量清单为基线：-alpha → [beta]
		expect(setOverlay).toHaveBeenCalledWith(['beta']);

		await fire(handlers, 'before_agent_start', ctx, {
			systemPromptOptions: { skills: [{ name: 'beta' }] },
			systemPrompt: '',
		});
		// 被裁掉的 alpha 是真实技能，不得被报成「不存在」
		expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('不存在的技能'))).toBe(false);
	});
});

/** 建 fake pi + 把 on() 收集的 handlers 暴露出来。 */
function setup(proj: string, opts: FakeOpts = {}) {
	const handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>> = {};
	const built = makeFakePi(opts);
	const pi = built.pi as unknown as Record<string, unknown>;
	const originalOn = pi.on as (e: string, h: (ev: unknown, c: unknown) => unknown) => void;
	pi.on = (event: string, handler: (e: unknown, ctx: unknown) => unknown) => {
		(handlers[event] ??= []).push(handler);
		originalOn(event, handler);
	};
	built.ctx.cwd = proj;
	presetExtension(pi as never);
	return { ...built, handlers };
}

describe('tools 字段三态展示（ADR-0071）', () => {
	it('缺失 = 不限制；[] = 空集；非空 = 白名单', () => {
		expect(formatToolsField(undefined)).toBe('不限制');
		expect(formatToolsField(null)).toBe('不限制');
		expect(formatToolsField([])).toBe('(空集: 无工具可用)');
		expect(formatToolsField(['read', 'grep'])).toBe('read, grep');
	});
});

describe('净效果 vs 无管控的差集（横幅「排除」行）', () => {
	/** 造一个最小 ChainResult（只填 diff 关心的字段）。 */
	function chainOf(policy: Record<string, unknown>, deferred: string[] = []) {
		return {
			active: true,
			policy,
			layers: [],
			skillsDeferred: deferred,
		} as unknown as Parameters<typeof diffAgainstBaseline>[0];
	}

	it('tools 白名单：排除 = 基线 − 白名单', () => {
		const chain = chainOf({ tools: ['read', 'grep'] });
		expect(diffAgainstBaseline(chain, { baseTools: ['read', 'bash', 'edit', 'grep'] })).toEqual(
			{
				tools: ['bash', 'edit'],
				skills: [],
			},
		);
	});

	it('tools 不表态（无排除）', () => {
		const chain = chainOf({});
		expect(diffAgainstBaseline(chain, { baseTools: ['read', 'bash'] }).tools).toEqual([]);
	});

	it('skills 修饰项被推迟 → 技能排除未知（待首轮补算）', () => {
		const chain = chainOf({}, ['~/.agents/preset.jsonc']);
		expect(
			diffAgainstBaseline(chain, { baseTools: ['read'], baseSkills: ['a', 'b'] }).skills,
		).toBe(undefined);
	});

	it('skills 名单：差集正确，`+` 补回的不算排除', () => {
		const chain = chainOf({ skills: ['a', 'b'] }, ['~/.agents/preset.jsonc']);
		expect(
			diffAgainstBaseline(chain, { baseTools: [], baseSkills: ['a', 'b', 'c'] }).skills,
		).toEqual(['c']);
	});

	it('整条链不声明 skills 且无推迟层 → 该维度无排除（不显示「待补算」）', () => {
		const chain = chainOf({ tools: ['read'] });
		expect(diffAgainstBaseline(chain, { baseTools: ['read', 'bash'] }).skills).toEqual([]);
	});
});
