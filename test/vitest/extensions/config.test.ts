/**
 * permission-gate — config 加载与迁移 Vitest 测试（ADR-0085 补充）
 *
 * 覆盖：loadConfig 双层合并（项目级 > 用户级 > 默认值）、scope 相对路径解析、
 * 旧版 patterns（string[]）→ 新版（PatternEntry[]）迁移。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	loadConfig,
	getDefaultConfig,
	saveConfig,
	saveModelEndorsementToUser,
	readProjectThreshold,
	scopeProvenance,
} from '../../../extensions/security/permission-gate/config';

let tmpDir: string;
let tmpHome: string;
let tmpCwd: string;

const userFile = () =>
	join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate', 'config.json');
const projectFile = () => join(tmpCwd, '.pi', 'extensions-data', 'permission-gate', 'config.json');

function writeJson(path: string, data: unknown): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, JSON.stringify(data), 'utf-8');
}

beforeEach(() => {
	tmpDir = join(tmpdir(), `pg-config-test-${randomBytes(4).toString('hex')}`);
	tmpHome = join(tmpDir, 'home');
	tmpCwd = join(tmpDir, 'cwd');
	mkdirSync(tmpHome, { recursive: true });
	mkdirSync(tmpCwd, { recursive: true });
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

describe('loadConfig — 双层合并', () => {
	it('无配置文件时返回默认值', () => {
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.enabled).toBe(true);
		expect(c.dynamicPolicyEnabled).toBe(true);
		expect(c.defaultPersistenceScope).toBe('session');
		expect(c.patterns.length).toBeGreaterThan(0);
		expect(c.dynamicPolicy.thresholds.sameCommand).toBe(2);
	});

	it('用户级覆盖默认值', () => {
		writeJson(userFile(), { enabled: false });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.enabled).toBe(false);
	});

	it('项目级覆盖用户级', () => {
		writeJson(userFile(), { enabled: false });
		writeJson(projectFile(), { enabled: true });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.enabled).toBe(true);
	});

	it('scope 相对路径解析为绝对路径（规范化为根列表）', () => {
		writeJson(projectFile(), { dynamicPolicy: { scope: './sub' } });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dynamicPolicy.scope).toEqual([{ root: resolve(tmpCwd, 'sub') }]);
	});

	it('scope 绝对路径保持不变（规范化为根列表）', () => {
		writeJson(projectFile(), { dynamicPolicy: { scope: '/abs/scope' } });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dynamicPolicy.scope).toEqual([{ root: '/abs/scope' }]);
	});
});

describe('loadConfig — 旧 patterns 迁移（string[] → PatternEntry[]）', () => {
	it('旧 string[] 迁移为 PatternEntry[]，tier 归 warning', () => {
		writeJson(projectFile(), { patterns: ['\\brm\\s', '\\bsudo\\s'] });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([
			{ pattern: '\\brm\\s', tier: 'warning' },
			{ pattern: '\\bsudo\\s', tier: 'warning' },
		]);
	});

	it('新格式 PatternEntry[] 原样保留（含 critical）', () => {
		writeJson(projectFile(), { patterns: [{ pattern: '\\brm\\s', tier: 'critical' }] });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([{ pattern: '\\brm\\s', tier: 'critical' }]);
	});

	it('旧宽泛 /dev 模式（PatternEntry）内容迁移为收窄块设备模式，保留 critical', () => {
		const devPattern = getDefaultConfig().patterns.find((p) =>
			p.pattern.startsWith('>\\s*/dev/'),
		);
		expect(devPattern).toBeDefined();
		// 模拟已通过设置面板持久化过旧宽泛模式的用户配置
		writeJson(projectFile(), { patterns: [{ pattern: '>\\s*/dev/', tier: 'critical' }] });
		const c = loadConfig(tmpCwd, tmpHome);
		// 旧宽泛模式被迁移为与默认一致的收窄模式，而非继续数组替换覆盖默认
		expect(c.patterns).toEqual([{ pattern: devPattern!.pattern, tier: 'critical' }]);
	});

	it('旧宽泛 /dev 模式（string[]）内容迁移为收窄模式，tier 归 warning', () => {
		const devPattern = getDefaultConfig().patterns.find((p) =>
			p.pattern.startsWith('>\\s*/dev/'),
		);
		expect(devPattern).toBeDefined();
		writeJson(projectFile(), { patterns: ['>\\s*/dev/'] });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([{ pattern: devPattern!.pattern, tier: 'warning' }]);
	});

	it('非法 tier 归 warning，非 string/object 条目被跳过', () => {
		writeJson(projectFile(), {
			patterns: [
				'\\brm\\s',
				{ pattern: '\\bsudo\\s', tier: 'bogus' },
				{ pattern: '\\beval\\s', tier: 'info' },
				42,
				null,
			],
		});
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([
			{ pattern: '\\brm\\s', tier: 'warning' },
			{ pattern: '\\bsudo\\s', tier: 'warning' },
			{ pattern: '\\beval\\s', tier: 'info' },
		]);
	});

	it('patterns 非数组（如字符串）→ migrate 返回 null，deepMerge 数组替换语义生效', () => {
		// 非数组 patterns 无法迁移，保持 deepMerge 的数组覆盖语义
		writeJson(projectFile(), { patterns: 'not-an-array' });
		const c = loadConfig(tmpCwd, tmpHome);
		// 默认 patterns 是 PatternEntry[]，被字符串覆盖（deepMerge 非对象直接替换）
		expect(c.patterns).toBe('not-an-array');
	});
});

describe('loadConfig — 项目级 patterns 整体替换（不 concat）', () => {
	it('项目级 patterns 覆盖用户级 patterns（deepMerge 数组替换）', () => {
		writeJson(userFile(), { patterns: ['\\buser-only\\s'] });
		writeJson(projectFile(), { patterns: ['\\bproject-only\\s'] });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([{ pattern: '\\bproject-only\\s', tier: 'warning' }]);
	});

	it('getDefaultConfig 返回深拷贝（修改不污染默认）', () => {
		const a = getDefaultConfig();
		const b = getDefaultConfig();
		a.dynamicPolicy.thresholds.sameCommand = 999;
		expect(b.dynamicPolicy.thresholds.sameCommand).toBe(2);
	});

	it('getDefaultConfig 深拷贝 modelEndorsement 的两侧块（不共享全局默认引用）', () => {
		const a = getDefaultConfig();
		const b = getDefaultConfig();
		const { approve, deny } = a.modelEndorsement;
		// normalizeModelEndorsement 必然补齐两侧块；缺了说明默认值形态变了，直接失败
		if (!approve || !deny) throw new Error('默认配置缺少 modelEndorsement 两侧块');
		// `--no-permission-gate` 分支直接拿到这份配置：就地改写两侧块不得污染后续实例
		approve.mode = 'auto';
		deny.mode = 'countdown';
		expect(b.modelEndorsement.approve?.mode).not.toBe('auto');
		expect(b.modelEndorsement.deny?.mode).not.toBe('countdown');
	});
});

describe('defaultPersistenceScope — 手动创建策略的默认层级', () => {
	it('默认值为 session', () => {
		expect(getDefaultConfig().defaultPersistenceScope).toBe('session');
	});

	it('旧配置无 defaultPersistenceScope 时补齐默认 session', () => {
		writeJson(projectFile(), { enabled: true });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.defaultPersistenceScope).toBe('session');
	});

	it('项目级覆盖用户级 defaultPersistenceScope', () => {
		writeJson(userFile(), { defaultPersistenceScope: 'user' });
		writeJson(projectFile(), { defaultPersistenceScope: 'project' });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.defaultPersistenceScope).toBe('project');
	});
});

describe('loadConfig — 命令清单对象化 + 内置解释注入', () => {
	it('旧 string[] 命令清单迁移为 CommandEntry[]', () => {
		writeJson(projectFile(), {
			dangerCommands: ['dd', 'mkfs'],
			permissionCommands: ['sudo'],
		});
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dangerCommands.map((e) => e.command)).toEqual(['dd', 'mkfs']);
		expect(c.permissionCommands.map((e) => e.command)).toEqual(['sudo']);
	});

	it('内置命令自动注入官方解释文案（note 非空）', () => {
		const c = getDefaultConfig();
		const dd = c.dangerCommands.find((e) => e.command === 'dd');
		expect(dd?.note).toContain('覆写磁盘');
		const sudo = c.permissionCommands.find((e) => e.command === 'sudo');
		expect(sudo?.note).toContain('提权');
	});

	it('用户自写 note 不被注入覆盖', () => {
		writeJson(projectFile(), {
			dangerCommands: [{ command: 'dd', note: '我的自定义说明' }],
		});
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dangerCommands.find((e) => e.command === 'dd')?.note).toBe('我的自定义说明');
	});

	it('用户覆盖清单（丢 note）后内置命令 note 被恢复，自增命令保持无 note', () => {
		writeJson(projectFile(), {
			dangerCommands: ['dd', 'ddrescue'],
		});
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dangerCommands.find((e) => e.command === 'dd')?.note).toContain('覆写磁盘');
		expect(c.dangerCommands.find((e) => e.command === 'ddrescue')?.note).toBeUndefined();
	});

	it('默认拦截模式自动注入预填解释', () => {
		const c = getDefaultConfig();
		const rm = c.patterns.find((p) => p.pattern === '\\brm\\s+(-rf?|--recursive)');
		expect(rm?.note).toContain('递归强制删除');
	});

	it('patterns 含 note 的对象原样保留', () => {
		writeJson(projectFile(), {
			patterns: [{ pattern: '\\bmycmd\\s', tier: 'warning', note: '我的说明' }],
		});
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.patterns).toEqual([{ pattern: '\\bmycmd\\s', tier: 'warning', note: '我的说明' }]);
	});
});

describe('loadConfig — 会话级 scope 覆盖（ADR-0059：会话 > 项目 > 用户）', () => {
	const sessionFile = (sid: string) =>
		join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate', `${sid}.json`);

	it('会话级 scope 覆盖项目级与用户级', () => {
		writeJson(userFile(), { dynamicPolicy: { scope: '/user-root' } });
		writeJson(projectFile(), { dynamicPolicy: { scope: '/project-root' } });
		// 会话文件与 pi-state 状态共享：counts 等无关键必须被忽略，不能混进配置
		writeJson(sessionFile('sess-1'), {
			dynamicPolicy: { scope: '/session-root' },
			counts: { 'tool:rm': 3 },
		});
		const c = loadConfig(tmpCwd, tmpHome, 'sess-1');
		expect(c.dynamicPolicy.scope).toEqual([{ root: resolve('/session-root') }]);
	});

	it('未提供 sessionId 时不读会话层（向后兼容）', () => {
		writeJson(sessionFile('sess-1'), { dynamicPolicy: { scope: '/session-root' } });
		const c = loadConfig(tmpCwd, tmpHome);
		expect(c.dynamicPolicy.scope).toEqual([{ root: resolve(tmpCwd) }]);
	});
});

describe('scopeProvenance — 生效 scope 的来源层与遮蔽（ADR-0059 面板展示）', () => {
	const sessionFile = (sid: string) =>
		join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate', `${sid}.json`);

	it('无显式声明 → 默认', () => {
		expect(scopeProvenance(tmpCwd, null, tmpHome)).toEqual({
			source: 'default',
			shadowed: [],
		});
	});

	it('用户级声明 → 来源 user，未被遮蔽', () => {
		writeJson(userFile(), { dynamicPolicy: { scope: '/user-root' } });
		expect(scopeProvenance(tmpCwd, null, tmpHome)).toEqual({
			source: 'user',
			shadowed: [],
		});
	});

	it('项目级真实收紧遮蔽用户级', () => {
		writeJson(userFile(), { dynamicPolicy: { scope: '/user-root' } });
		writeJson(projectFile(), { dynamicPolicy: { scope: '/project-root' } });
		const p = scopeProvenance(tmpCwd, null, tmpHome);
		expect(p.source).toBe('project');
		expect(p.shadowed).toEqual(['user']);
	});

	it('会话级优先于项目/用户级，且后两者被标记为遮蔽', () => {
		writeJson(userFile(), { dynamicPolicy: { scope: '/user-root' } });
		writeJson(projectFile(), { dynamicPolicy: { scope: '/project-root' } });
		writeJson(sessionFile('sess-1'), { dynamicPolicy: { scope: '/session-root' } });
		const p = scopeProvenance(tmpCwd, 'sess-1', tmpHome);
		expect(p.source).toBe('session');
		expect(p.shadowed).toEqual(['project', 'user']);
	});

	it('下层含无条件的项目外根 → 项目级 [cwd] 是真实收紧（遮蔽用户级，fail-safe）', () => {
		writeJson(userFile(), { dynamicPolicy: { scope: '/user-root' } });
		writeJson(projectFile(), { dynamicPolicy: { scope: tmpCwd } });
		const p = scopeProvenance(tmpCwd, null, tmpHome);
		expect(p.source).toBe('project');
		expect(p.shadowed).toEqual(['user']);
	});

	it('下层只有带出处条件的项目外根 → 项目级默认值不算收紧（不遮蔽用户级）', () => {
		writeJson(userFile(), {
			dynamicPolicy: {
				scope: [{ root: tmpCwd }, { root: '/guarded', requireSessionProvenance: true }],
			},
		});
		writeJson(projectFile(), { dynamicPolicy: { scope: tmpCwd } });
		const p = scopeProvenance(tmpCwd, null, tmpHome);
		expect(p.source).toBe('user');
		expect(p.shadowed).toEqual([]);
	});
});

describe('模型背书配置（ADR-0097）', () => {
	it('默认关闭、阈值 0.70（ADR-0100 二值分界线）', () => {
		const cfg = getDefaultConfig();
		expect(cfg.modelEndorsement).toEqual({
			enabled: false,
			mode: 'off',
			approve: { mode: 'off' },
			deny: { mode: 'off' },
			threshold: 0.7,
			countdownSeconds: 3,
			provider: undefined,
			id: undefined,
		});
	});

	it('用户级保存 → 含 modelEndorsement；项目级保存 → 不含（机器能力不落项目）', () => {
		const cfg = getDefaultConfig();
		cfg.modelEndorsement = {
			enabled: true,
			threshold: 0.85,
			provider: 'typesafe',
			id: 'jev-latest',
		};
		saveConfig(tmpCwd, cfg, 'user', tmpHome);
		saveConfig(tmpCwd, cfg, 'project', tmpHome);

		const user = JSON.parse(readFileSync(userFile(), 'utf8')) as Record<string, unknown>;
		const project = JSON.parse(readFileSync(projectFile(), 'utf8')) as Record<string, unknown>;
		expect(user.modelEndorsement).toEqual({
			enabled: true,
			threshold: 0.85,
			provider: 'typesafe',
			id: 'jev-latest',
		});
		expect(project).not.toHaveProperty('modelEndorsement');
	});

	it('项目级已有的 threshold 不被面板保存静默删除（ADR-0100 D6）', () => {
		// 用户手写项目级阈值 → 面板改任一设置会走 saveConfig(project) 整份覆盖。
		// 若这里不保留，就是「读得进、写一次就没」的静默配置丢失。
		writeJson(projectFile(), { modelEndorsement: { threshold: 0.55, deny: { mode: 'auto' } } });
		const cfg = loadConfig(tmpCwd, tmpHome);
		saveConfig(tmpCwd, cfg, 'project', tmpHome);

		const project = JSON.parse(readFileSync(projectFile(), 'utf8')) as Record<string, unknown>;
		expect(project.modelEndorsement).toEqual({ threshold: 0.55 });
		// 其余字段仍不落盘：项目文件不得替用户打开开关
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.deny?.mode).toBe('off');
	});

	// 面板读侧必须与加载器同一判据（parseThresholdInput + clampThreshold）：
	// 否则项目级声明了阈值也会被当成「未声明」→ 只写用户级 → 重启后又被项目级静默遮蔽。
	it('项目级阈值读侧归一：数字字符串也算声明（加载器明确支持）', () => {
		writeJson(projectFile(), { modelEndorsement: { threshold: '0.9' } });
		expect(readProjectThreshold(tmpCwd, tmpHome)).toBe(0.9);
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.9);
	});

	it('项目级阈值越界 → 读侧归一到闸门实际生效值（面板不得显示 0.20）', () => {
		writeJson(projectFile(), { modelEndorsement: { threshold: 0.2 } });
		expect(readProjectThreshold(tmpCwd, tmpHome)).toBe(0.5);
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.5);
	});

	it('项目级阈值非数字 → 读侧与加载器同样回落默认值（但视为已声明）', () => {
		writeJson(projectFile(), { modelEndorsement: { threshold: 'high' } });
		expect(readProjectThreshold(tmpCwd, tmpHome)).toBe(0.7);
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.7);
	});

	it('项目级块里没有 threshold → undefined（面板只写用户级）', () => {
		writeJson(projectFile(), { modelEndorsement: { deny: { mode: 'auto' } } });
		expect(readProjectThreshold(tmpCwd, tmpHome)).toBeUndefined();
	});

	it('用户级配置可被 loadConfig 读到（跨仓库共用同一份判定模型设置）', () => {
		const cfg = getDefaultConfig();
		cfg.modelEndorsement = { enabled: true, threshold: 0.75 };
		saveConfig(tmpCwd, cfg, 'user', tmpHome);
		const loaded = loadConfig(tmpCwd, tmpHome);
		expect(loaded.modelEndorsement.enabled).toBe(true);
		expect(loaded.modelEndorsement.threshold).toBe(0.75);
	});

	it('只写 modelEndorsement 时保留用户级其他字段（不整份重写）', () => {
		writeJson(userFile(), { enabled: false, defaultPersistenceScope: 'project' });
		saveModelEndorsementToUser({ enabled: true, threshold: 0.9 }, tmpCwd, tmpHome);
		const raw = JSON.parse(readFileSync(userFile(), 'utf8')) as Record<string, unknown>;
		expect(raw.enabled).toBe(false);
		expect(raw.defaultPersistenceScope).toBe('project');
		expect(raw.modelEndorsement).toEqual({ enabled: true, threshold: 0.9 });
	});

	it('用户级文件无法解析 → 报错且文件原样保留（不得静默清空其他设置）', () => {
		// 手改留下的尾逗号：readJsonFile 只在日志里 warn 并返回 null，
		// 若把它当成「文件不存在」就会把整份用户级配置覆盖成只剩 modelEndorsement。
		mkdirSync(join(userFile(), '..'), { recursive: true });
		const broken = '{ "patternColors": { "x": 1, } }';
		writeFileSync(userFile(), broken, 'utf-8');

		expect(() =>
			saveModelEndorsementToUser({ enabled: true, threshold: 0.9 }, tmpCwd, tmpHome),
		).toThrow(/无法解析/);
		expect(readFileSync(userFile(), 'utf8')).toBe(broken);
	});

	it('文件不存在时正常新建（解析失败与不存在必须区分）', () => {
		saveModelEndorsementToUser({ enabled: true, threshold: 0.8 }, tmpCwd, tmpHome);
		const raw = JSON.parse(readFileSync(userFile(), 'utf8')) as Record<string, unknown>;
		expect(raw).toEqual({ modelEndorsement: { enabled: true, threshold: 0.8 } });
	});

	// deepMerge 对叶子值只做替换、不校验类型：手改配置可把 `"enabled": "false"` 当 truthy
	// 静默开启背书（fail-open），把 `"threshold": "0.8"` 留成字符串让面板 toFixed 抛错。
	// loadConfig 归一后，决策与面板看到同一份合法值。
	// ADR-0100：两侧化。老配置零迁移，新配置两块独立。
	it('老配置 mode:auto → approve=auto、deny=off（升级后行为不变）', () => {
		writeJson(userFile(), { modelEndorsement: { mode: 'auto', threshold: 0.7 } });
		const cfg = loadConfig(tmpCwd, tmpHome).modelEndorsement;
		expect(cfg.approve?.mode).toBe('auto');
		expect(cfg.deny?.mode).toBe('off');
	});

	it('两侧独立配置：approve=countdown + deny=auto 都能读出', () => {
		writeJson(userFile(), {
			modelEndorsement: {
				approve: { mode: 'countdown' },
				deny: { mode: 'auto' },
				threshold: 0.7,
			},
		});
		const cfg = loadConfig(tmpCwd, tmpHome).modelEndorsement;
		expect(cfg.approve?.mode).toBe('countdown');
		expect(cfg.deny?.mode).toBe('auto');
		expect(cfg.enabled).toBe(true);
	});

	it('非法 side mode → off（fail-closed），不影响另一侧', () => {
		writeJson(userFile(), {
			modelEndorsement: { approve: { mode: 'yolo' }, deny: { mode: 'auto' } },
		});
		const cfg = loadConfig(tmpCwd, tmpHome).modelEndorsement;
		expect(cfg.approve?.mode).toBe('off');
		expect(cfg.deny?.mode).toBe('auto');
	});

	it('项目级只认 threshold：approve/deny/countdownSeconds 被丢弃并留痕', () => {
		writeJson(userFile(), { modelEndorsement: { approve: { mode: 'auto' }, threshold: 0.7 } });
		writeJson(projectFile(), {
			modelEndorsement: { deny: { mode: 'auto' }, countdownSeconds: 9, threshold: 0.55 },
		});
		const cfg = loadConfig(tmpCwd, tmpHome).modelEndorsement;
		expect(cfg.threshold).toBe(0.55); // 项目级阈值生效
		expect(cfg.deny?.mode).toBe('off'); // 项目级不得打开拒绝侧
		expect(cfg.approve?.mode).toBe('auto'); // 用户级仍是真相
		expect(cfg.countdownSeconds).toBe(3); // 项目级不得改执行强度
	});

	it('手写 "enabled": "false" → 视为关闭（不得 fail-open）', () => {
		writeJson(userFile(), { modelEndorsement: { enabled: 'false' } });
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.enabled).toBe(false);
	});

	it('手写 threshold 字符串 → 归一为数字（面板 toFixed 不崩）', () => {
		writeJson(userFile(), { modelEndorsement: { threshold: '0.85' } });
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.85);
	});

	it('threshold 越界/非数字 → 夹进合法区间或回落默认值', () => {
		writeJson(userFile(), { modelEndorsement: { threshold: 0.1 } });
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.5);

		writeJson(userFile(), { modelEndorsement: { threshold: 'high' } });
		expect(loadConfig(tmpCwd, tmpHome).modelEndorsement.threshold).toBe(0.7);
	});

	it('modelEndorsement 为 null / 非对象 → 回落默认值（不崩）', () => {
		writeJson(userFile(), { modelEndorsement: null });
		const cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement.enabled).toBe(false);
		expect(cfg.modelEndorsement.threshold).toBe(0.7);
	});

	// 半配置对子（只写 provider 或只写 id）会被 resolveClassifier 的 `provider && id` 当没配，
	// 于是多可用项时报「需要显式选择其一」、单可用项时静默换模型——用户看不出是自己写了一半。
	// 归一化在解码边界大声失败（log.warn）并成对置空，退成显式「自动选择」。
	it('只写 provider 或只写 id → 成对置空（显式自动选择），不静默当半配置用', () => {
		writeJson(userFile(), { modelEndorsement: { provider: 'typesafe' } });
		let cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement.provider).toBeUndefined();
		expect(cfg.modelEndorsement.id).toBeUndefined();

		writeJson(userFile(), { modelEndorsement: { id: 'jev-latest' } });
		cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement.provider).toBeUndefined();
		expect(cfg.modelEndorsement.id).toBeUndefined();
	});

	it('provider + id 成对写入 → 两个都保留', () => {
		writeJson(userFile(), {
			modelEndorsement: { provider: 'typesafe', id: 'jev-latest' },
		});
		const cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement.provider).toBe('typesafe');
		expect(cfg.modelEndorsement.id).toBe('jev-latest');
	});

	// 面板是背书的唯一开关入口，且只写用户级（saveModelEndorsementToUser）。
	// 若项目级也能覆盖该块，「关闭」只写用户级 false → 下次加载被项目级 true 重新打开，
	// 且项目级文件（其他仓库可能入库）能把阈值压低静默开启自动放行。
	it('项目级只覆盖 threshold，不覆盖开关（ADR-0100 D6）', () => {
		writeJson(userFile(), { modelEndorsement: { enabled: false, threshold: 0.9 } });
		writeJson(projectFile(), { modelEndorsement: { enabled: true, threshold: 0.5 } });
		const cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement.enabled).toBe(false); // 项目级不得替用户打开
		expect(cfg.modelEndorsement.threshold).toBe(0.5); // 阈值随仓库走
	});

	it('项目级声明 modelEndorsement 但用户级没有 → 开关仍默认关闭，只取阈值', () => {
		writeJson(projectFile(), { modelEndorsement: { enabled: true, threshold: 0.5 } });
		const cfg = loadConfig(tmpCwd, tmpHome);
		expect(cfg.modelEndorsement).toEqual({
			enabled: false,
			mode: 'off',
			approve: { mode: 'off' },
			deny: { mode: 'off' },
			threshold: 0.5,
			countdownSeconds: 3,
		});
	});
});
