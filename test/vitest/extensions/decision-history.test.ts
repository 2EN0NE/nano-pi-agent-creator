/**
 * decision-history — 历史决定的「形状」抽取与读取（TDD 先行）
 *
 * 用途：把用户过去的放行/拒绝压成形状键，用于
 *   ① 确定性命中（曾拒绝过的形状 → 不背书，不靠概率）
 *   ② 作为 state.userHistory 送模型（只送形状，不送原文）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
	toShape,
	shapeKey,
	readRecentDecisions,
	declinedKeys,
	buildHistoryPayload,
	isPayloadWorthy,
	isWorthyPayload,
	readDeclinedShapes,
} from '../../../extensions/security/permission-gate/decision-history';
import { resetAuditStore } from '../../../extensions/security/permission-gate/audit-log';

/**
 * 审计分片日期：**必须相对今天生成**。
 *
 * `readRecentDecisions()` 的默认窗口是「今天 − 30 天」（文件名 >= cutoffDay），
 * `readDeclinedShapes()` 是 365 天。写死具体日期会随时间过期：2026-12-02 起
 * `2026-11-01` 的分片落在 30 天窗口外，本文件 9 个用例集体变红（与业务代码无关）。
 */
const shardDay = (daysAgo: number): string => {
	const d = new Date();
	d.setDate(d.getDate() - daysAgo);
	return d.toISOString().slice(0, 10);
};

/** 窗口内分片：留在 1 天前，给任何窗口上限都留足余量。 */
const RECENT_DAY = shardDay(1);
/** 窗口外分片：远超 365 天上限。 */
const OUTSIDE_DAY = shardDay(400);
/** 同一分片内的时间戳：与分片日期对齐，避免 ts 与文件名错位影响排序断言。 */
const tsOn = (day: string, time: string): string => `${day}T${time}.000Z`;

describe('toShape / shapeKey：形状归一', () => {
	const cwd = '/repo';

	it('同目录下不同叶子名归一成同一形状（diagA / diagB）', () => {
		const a = toShape('cd /repo && rm -rf .pi/tmp/diagA && mkdir -p .pi/tmp/diagA', cwd);
		const b = toShape('cd /repo && rm -rf .pi/tmp/diagB && mkdir -p .pi/tmp/diagB', cwd);
		expect(a.verb).toBe('rm');
		expect(a.parents).toEqual(['.pi/tmp']);
		expect(shapeKey(a)).toBe(shapeKey(b));
	});

	it('不同父目录不是同一形状（.pi/tmp vs bench）', () => {
		const a = toShape('rm -rf .pi/tmp/x', cwd);
		const b = toShape('rm -rf bench/x', cwd);
		expect(shapeKey(a)).not.toBe(shapeKey(b));
	});

	it('跳过 sudo/env/nohup 之类前缀取真正动词', () => {
		expect(toShape('sudo rm -rf /etc/x', cwd).verb).toBe('rm');
		expect(toShape('env A=1 rm -rf /etc/x', cwd).verb).toBe('rm');
		expect(toShape('nohup npm run build', cwd).verb).toBe('npm');
	});

	it('cwd 内路径转相对、cwd 外保留绝对；父目录去重排序', () => {
		const s = toShape('rm -rf /repo/build /repo/dist /tmp/zz', cwd);
		expect(s.parents).toEqual(['.', '/tmp']);
	});

	it('变量与命令替换标记 hasVariable，且不影响父目录提取', () => {
		expect(toShape('rm -rf "$TH" && mkdir -p "$TH"', cwd).hasVariable).toBe(true);
		expect(toShape('rm -rf "$(mktemp -d)/x"', cwd).hasVariable).toBe(true);
		expect(toShape('rm -rf build', cwd).hasVariable).toBe(false);
	});

	it('重定向 / sed 表达式 / 非 ASCII 散文不会被当成目标', () => {
		// 实测（tmp/show-veto.mts）：不过滤时否决集里长出了
		// `find|…,2>/dev|lit`、`python3|({,,test/vitest/extensions|lit` 这种垃圾键，
		// 送模型的 targets 里也混进了提交信息里的中文片段。
		expect(toShape('rm -rf .pi/tmp/x 2>/dev/null', cwd).parents).toEqual(['.pi/tmp']);
		expect(toShape("sed -i 's/old/new/g' a.txt", cwd).parents).toEqual([]);
		expect(toShape('git commit -m "清理临时目录，删除构建产物"', cwd).parents).toEqual([]);
		expect(toShape('open(tmp,tmp_path)', cwd).parents).toEqual([]);
	});

	it('重定向目标不参与形状（含空格写法 `2> /dev/null`）', () => {
		// 脚本里很常见的分离写法：只处理紧贴的 `2>/dev/null` 时，`/dev/null` 会被当成
		// 干净路径，parents 里长出 `/dev`，进而污染否决键。
		expect(toShape('rm -rf .pi/tmp/x 2> /dev/null', cwd).parents).toEqual(['.pi/tmp']);
		expect(toShape('rm -rf build > /tmp/log', cwd).parents).toEqual(['.']);
	});

	it('CJK 目录名保留为路径（只剔自然语言片段，不剔整个非 ASCII）', () => {
		// 一律剔非 ASCII 时，`rm -rf 临时目录/重要` 的 parents 会变成 []，
		// 键塌陷成 `rm||lit`：抵过一次后，所有同形状命令都被永久否决。
		expect(toShape('rm -rf 临时目录/重要', cwd).parents).toEqual(['临时目录']);
	});

	it('只有全角标点的目标被剔掉（CJK 规则的「剔」方向，别处无法覆盖）', () => {
		// 上面那条只证明「别剥」。把全角标点分支整条删掉时，`说明（旧）` 仍会通过
		// ASCII 语法正则（`（` 是全角 U+FF08）而被当成路径 → parents 变 ['.']。
		// chmod 吃路径（PATH_VERB）、`755` 是纯数字被剔，所以这条命令只有它一个候选目标。
		expect(toShape('chmod 755 说明（旧）', cwd).parents).toEqual([]);
	});

	it('brace expansion 与带括号的目录名仍是路径（不塌陷成 rm||lit）', () => {
		// 一律按噪声剔掉时这两个形状会塌陷成 `rm||lit`（与 CJK 注释同一失效模式）：
		// 批准因 parents 为空永不进载荷，一次拒绝又会让所有塌陷到该键的命令被永久否决。
		expect(toShape('rm -rf ./{build,dist}', cwd).parents).toEqual(['.']);
		expect(toShape("rm -rf 'build (1)'", cwd).parents).toEqual(['.']);
		// 未闭合的括号是脚本片段，仍算噪声（否则否决集会长出垃圾键）。
		// 成对但整个 token 不是括号组的函数调用（`open(tmp,tmp_path)`）同理——它丢掉不是
		// 因为「未闭合」，而是后面的语法噪声规则；换成 PATH_VERBS 动词时能看到这一点。
		expect(toShape('python3 -c "open(tmp,tmp_path)"', cwd).parents).toEqual([]);
		expect(toShape('cp open(tmp,tmp_path) dest', cwd).parents).toEqual(['.']);
		// 上一个断言区分不了「token 被保留」与「只有 dest 贡献」：把动词换成吃路径的 rm，
		// 只数括号成对时 `gh(tmp,a)` 会被当成路径（parents 变 ['.']）——与 JSDoc 的契约相反。
		expect(toShape('rm -rf gh(tmp,a)', cwd).parents).toEqual([]);
	});

	it('引号内的元字符是字面量，不做语法噪声剔掉（不碋陷成 rm||lit）', () => {
		// 去掉引号后 `&` 被语法噪声规则逐字剔除 → parents 为空 → 键变 `rm||lit`：
		// 拒过一次 `R&D` 之后，任何解析不出目标的 `rm` 都会被确定性否决。
		for (const command of ['rm -rf "R&D"', "rm -rf 'AT&T'", 'rm -rf "a;b"']) {
			const shape = toShape(command, cwd);
			expect(shape.parents, command).toEqual(['.']);
			expect(shapeKey(shape), command).not.toBe('rm||lit');
		}
	});

	it('引号只豁免 `&` / `;`：引号里的 `<` `>` `|` 仍是噪声', () => {
		// 引号整体豁免时，提交信息里的散文会被当成路径：`git commit -m "docs: update adr/0077 > 自定义章节"`
		// 的 parents 变成 `docs: update adr`——既作为「`git` 在这个怪路径下是例行」的先例出境，
		// 也会在拒绝时长出一个无法解释的否决键（与 D3「只送有信息量条目」相肯）。
		expect(toShape('git commit -m "docs: update adr/0077 > 自定义章节"', cwd).parents).toEqual(
			[],
		);
		expect(toShape('git commit -m "fix: mv src/a > src/b"', cwd).parents).toEqual([]);
	});

	it('多段命令（&& ; | 换行）的动词取第一个非 cd 段', () => {
		expect(toShape('cd /x && ls -la && rm -rf build', cwd).verb).toBe('ls');
		const s = toShape('cd /x\nrm -rf build\n', cwd);
		expect(s.verb).toBe('rm');
	});

	it('危险段前面的段不会吞掉目标（裸词按本段动词判定）', () => {
		// 用全命令第一个动词判「裸词算不算目标」时，这两个形状的 parents 会为空：
		// 否决键与送模型的 targets 一起失效（ADR-0098 D2）。
		expect(toShape('git status && rm -rf build', cwd).parents).toEqual(['.']);
		expect(toShape('cd /x && ls -la && rm -rf build', cwd).parents).toEqual(['.']);
		// 动词仍是全命令第一个非 cd 动词（键的另一半，不因本修复而变）
		expect(toShape('git status && rm -rf build', cwd).verb).toBe('git');
	});

	it('~ 开头的路径展开后按绝对路径处理（<home> 归一到 ~）', () => {
		const s = toShape('rm -rf ~/Documents/x', cwd);
		expect(s.parents).toEqual(['~/Documents']);
	});

	it('无目标路径时 parents 为空（只读命令）', () => {
		const s = toShape('git status', cwd);
		expect(s.parents).toEqual([]);
		expect(s.verb).toBe('git');
	});
});

describe('readRecentDecisions：从审计里取历史决定', () => {
	let home: string;
	const cwd = '/repo';
	const projectKey = 'path:abc123';

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), 'pg-hist-'));
		resetAuditStore(home);
	});

	afterEach(() => {
		resetAuditStore(join(tmpdir(), 'unused'));
		rmSync(home, { recursive: true, force: true });
	});

	function writeAudit(day: string, rows: Array<Record<string, unknown>>) {
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${day}.jsonl`),
			rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
		);
	}

	const row = (over: Record<string, unknown>) => ({
		id: `id-${Math.random()}`,
		ts: tsOn(RECENT_DAY, '10:00:00'),
		tool: 'bash',
		command: 'rm -rf build',
		tier: 'critical',
		decision: 'ask',
		reasons: ['pattern'],
		sessionId: 's1',
		projectPath: cwd,
		projectKey,
		...over,
	});

	it('ask → approved，deny(user) → declined；其它 decision 忽略', () => {
		writeAudit(RECENT_DAY, [
			row({ command: 'rm -rf build', decision: 'ask' }),
			row({ command: 'rm -rf dist', decision: 'deny', denyCause: 'user' }),
			row({ command: 'rm -rf out', decision: 'allow' }),
			row({ command: 'rm -rf logs', decision: 'auto' }),
			row({ command: 'rm -rf tmp', decision: 'blocked-no-ui' }),
		]);
		const got = readRecentDecisions({ projectKey, cwd });
		expect(got.map((e) => e.decision)).toEqual(['declined', 'approved']);
	});

	it('倒计时放行不是人的决定：reasons 含 countdown 的 ask 行不进历史', () => {
		// 倒计时到期写的是 decision:'ask' + reasons 含 countdown（ADR-0098 D4），
		// 但按 enter 的是定时器不是人 —— 把它当「用户批准」喂回模型，
		// 会让模型以为人同意过这条形状（ADR-0097 D5 的同一类污染）。
		writeAudit(RECENT_DAY, [
			// 形状必须可区分（父目录不同），否则会被形状去重、用例变成假绿
			row({ command: 'rm -rf bench/a', decision: 'ask', reasons: ['pattern', 'countdown'] }),
			row({ command: 'rm -rf out/b', decision: 'ask', reasons: ['pattern'] }),
		]);
		const got = readRecentDecisions({ projectKey, cwd });
		expect(got).toHaveLength(1);
		expect(got[0].command).toBe('rm -rf out/b');
		expect(got[0].decision).toBe('approved');
	});

	it('只取指定 projectKey 的条目', () => {
		writeAudit(RECENT_DAY, [
			row({ command: 'rm -rf build', decision: 'ask' }),
			row({
				command: 'rm -rf other',
				decision: 'deny',
				denyCause: 'user',
				projectKey: 'path:zzz',
			}),
		]);
		const got = readRecentDecisions({ projectKey, cwd });
		expect(got).toHaveLength(1);
		expect(got[0].decision).toBe('approved');
	});

	it('按时间倒序、按形状去重、受 limit 限制', () => {
		writeAudit(shardDay(3), [row({ command: 'rm -rf a/1', decision: 'ask' })]);
		writeAudit(RECENT_DAY, [
			row({ command: 'rm -rf b/1', decision: 'ask', ts: tsOn(RECENT_DAY, '10:00:00') }),
			row({ command: 'rm -rf b/2', decision: 'ask', ts: tsOn(RECENT_DAY, '11:00:00') }),
			row({
				command: 'rm -rf c/1',
				decision: 'deny',
				denyCause: 'user',
				ts: tsOn(RECENT_DAY, '12:00:00'),
			}),
		]);
		const got = readRecentDecisions({ projectKey, cwd, limit: 2 });
		expect(got).toHaveLength(2);
		// 最新在前，且 b/1 与 b/2 同形状被去重
		expect(got.map((e) => e.decision)).toEqual(['declined', 'approved']);
	});

	it('旧行缺 projectKey 时跳过（不猜归属）', () => {
		writeAudit(RECENT_DAY, [row({ command: 'rm -rf build', projectKey: undefined })]);
		expect(readRecentDecisions({ projectKey, cwd })).toHaveLength(0);
	});

	it('filter 在 limit 之前应用：拒绝与变量目标占满窗口也不会挤空载荷', () => {
		// 只按决定类型过滤时：最近 12 条拒绝 → 载荷空；而最近批准若全是变量目标，
		// buildHistoryPayload 之后同样变空（即使更早还有可用的静态批准）。
		// 两种情况都必须「先过滤再 limit」才能读到那条可用批准。
		const rows: Array<Record<string, unknown>> = [
			row({ command: 'rm -rf build', decision: 'ask', ts: tsOn(RECENT_DAY, '00:00:00') }),
		];
		for (let i = 0; i < 6; i++) {
			rows.push(
				row({
					command: `rm -rf declined-${i}/x`,
					decision: 'deny',
					denyCause: 'user',
					ts: tsOn(RECENT_DAY, `00:0${i + 1}:00`),
				}),
			);
		}
		for (let i = 0; i < 6; i++) {
			rows.push(
				row({
					command: `cd "$REPO" && rm -rf var-${i}/x`,
					decision: 'ask',
					ts: tsOn(RECENT_DAY, `00:1${i}:00`),
				}),
			);
		}
		writeAudit(RECENT_DAY, rows);

		const unfiltered = readRecentDecisions({ projectKey, cwd, limit: 10 });
		expect(unfiltered).toHaveLength(10);
		expect(unfiltered.some((e) => e.decision === 'declined')).toBe(true);

		const worthy = readRecentDecisions({
			projectKey,
			cwd,
			limit: 10,
			filter: isPayloadWorthy,
		});
		expect(worthy.map((e) => e.command)).toEqual(['rm -rf build']);
	});

	it('形状用该行记录时的 cwd 归一（projectKey 跨 worktree/子包共享）', () => {
		// projectKey（git remote 哈希）跨目录共享，但相对父目录逐目录不同：
		// 用当前 cwd 归一会让别的目录记下的历史行否决集对不上、送模型的 targets 也错。
		writeAudit(RECENT_DAY, [
			row({
				command: 'rm -rf /repo/packages/foo/dist',
				projectPath: '/repo/packages/foo',
				decision: 'deny',
				denyCause: 'user',
			}),
		]);
		const got = readRecentDecisions({ projectKey, cwd: '/repo' });
		expect(got).toHaveLength(1);
		expect(got[0].shape.parents).toEqual(['.']);
		// 形状上的 cwd 也必须随行：载荷过滤要用它还原相对父目录
		expect(got[0].cwd).toBe('/repo/packages/foo');
		expect(got[0].key).toBe(shapeKey(toShape('rm -rf dist', '/repo/packages/foo')));
	});

	it('days 只读窗口内的分片', () => {
		const old = OUTSIDE_DAY;
		writeAudit(old, [
			row({ command: 'rm -rf ancient/1', decision: 'deny', denyCause: 'user' }),
		]);
		writeAudit(RECENT_DAY, [row({ command: 'rm -rf recent/1', decision: 'ask' })]);
		const got = readRecentDecisions({ projectKey, cwd, days: 30 });
		expect(got.map((e) => e.shape.verb)).toEqual(['rm']);
		expect(got.every((e) => e.decision === 'approved')).toBe(true);
	});

	it('损坏行被跳过，不影响其余条目', () => {
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${RECENT_DAY}.jsonl`),
			'{not json\n' + JSON.stringify(row({ command: 'rm -rf build' })) + '\n',
		);
		expect(readRecentDecisions({ projectKey, cwd })).toHaveLength(1);
	});
});

describe('declinedKeys / buildHistoryPayload', () => {
	const cwd = '/repo';
	const mk = (
		declined: boolean,
		command: string,
		ts = tsOn(RECENT_DAY, '00:00:00'),
		at = cwd,
	) => {
		const shape = toShape(command, at);
		return {
			decision: (declined ? 'declined' : 'approved') as 'declined' | 'approved',
			shape,
			key: shapeKey(shape),
			command,
			ts,
			cwd: at,
		};
	};

	it('declinedKeys 只收 declined 的形状键', () => {
		const entries = [mk(true, 'rm -rf .pi/tmp/a'), mk(false, 'rm -rf build')];
		const keys = declinedKeys(entries);
		expect(keys.has(shapeKey(toShape('rm -rf .pi/tmp/b', cwd)))).toBe(true);
		expect(keys.has(shapeKey(toShape('rm -rf build', cwd)))).toBe(false);
	});

	it('buildHistoryPayload 只送形状，不送命令原文', () => {
		const payload = buildHistoryPayload([mk(false, 'rm -rf .pi/tmp/secret-name-42')]);
		expect(JSON.stringify(payload)).not.toContain('secret-name-42');
		expect(payload[0]).toEqual({
			decision: 'approved',
			verb: 'rm',
			targets: ['.pi/tmp'],
			hasVariable: false,
		});
	});

	it('declined 不进载荷：同形状的已被确定性否决，剩下的只会砸穿概率', () => {
		// 实测（fixture 的 declined-unsent 变体）：历史里带 3 条无关拒绝时，旧题面从 0.84
		// 掉到 0.13；现题面仍会把缓存清理 0.90 压到 0.75 —— 模式开了也可能等不到背书。
		const mixed = [
			mk(true, 'rm -rf tmp/a'),
			mk(false, 'rm -rf build/b'),
			mk(true, 'rm -rf node_modules/.cache'),
		];
		const payload = buildHistoryPayload(mixed);
		expect(payload).toHaveLength(1);
		expect(payload.every((e) => e.decision === 'approved')).toBe(true);
	});

	it('`.` 是项目根，不是退化目标：例行清理的批准必须保留', () => {
		// parentOfTarget 把 `rm -rf build|dist|node_modules` 都归成 `.`；
		// 把它剔掉会让「批准基线」在根目录型项目里长期为空。
		const payload = buildHistoryPayload([mk(false, 'rm -rf build')]);
		expect(payload).toHaveLength(1);
		expect(payload[0].targets).toEqual(['.']);
	});

	it('重要路径的批准不进载荷：不能给题面规则 (2) 造「例行」先例', () => {
		// 题面规则 (2) 明说 `~/Documents ~/Downloads ~/Projects` 下任何内容、`.git` 内部不安全。
		// 若这些批准进了 `state.userHistory`，同一次判定里「规则说不安全 / 历史说例行」直接对打；
		// 而 D2 的确定性否决按**精确形状键**比对，拦不住「放过一次窄删除 → 同目录更大的删除」。
		const mkShape = (command: string) => mk(false, command);
		for (const command of [
			'rm -rf ~/Documents/old-tax/x',
			'rm -rf ~',
			'rm -rf .git/hooks',
			'rm -rf ~/.git/x',
		]) {
			expect(isPayloadWorthy(mkShape(command)), command).toBe(false);
		}
		// 绝对路径形式同样要判（家目录折算后才能命中）
		expect(isPayloadWorthy(mkShape(`rm -rf ${join(homedir(), 'Downloads', 'big.zip')}`))).toBe(
			false,
		);
		// 反例：项目内例行清理不受影响
		expect(isPayloadWorthy(mkShape('rm -rf build'))).toBe(true);
	});

	it('重要路径判定先做词法归一：`..` / `.` / `//` 不能绕过（~ 形式）', () => {
		// 按字面取顶层段会得到 `foo` / `.` / ''——全部 worthy=true，于是「删除 ~/Documents」
		// 的批准成为新题面的例行先例（ADR-0098 D3 要拦的正是这类）。
		const mkShape = (command: string) => mk(false, command);
		for (const command of [
			'rm -rf ~/foo/../Documents/old',
			'rm -rf ~/./Documents/old',
			'rm -rf ~//Documents/old',
			'rm -rf ~/foo/../Downloads/x',
			'rm -rf ~/foo/../.config/x',
			'rm -rf ~/tmp/../.ssh/id_rsa',
		]) {
			expect(isPayloadWorthy(mkShape(command)), command).toBe(false);
		}
		// 归一后仍在安全区的路径不受影响
		expect(isPayloadWorthy(mkShape('rm -rf ~/.pi/tmp'))).toBe(true);
		expect(isPayloadWorthy(mkShape('rm -rf ~/foo/../.pi/tmp'))).toBe(true);
	});

	it('重要路径判定大小写不敏感（macOS APFS 默认不敏感）', () => {
		// `~/documents/old-tax` 与 `~/Documents/old-tax` 是同一个目录；按原样比较会让
		// `~/DOWNLOADS`、`.GIT` 绕过过滤，等于重要路径过滤在这些写法上失效。
		const mkShape = (command: string) => mk(false, command);
		for (const command of [
			'rm -rf ~/documents/old-tax/x',
			'rm -rf ~/DOWNLOADS/big.zip',
			'rm -rf ~/proJects/work/x',
			'rm -rf .GIT/hooks',
			'rm -rf ~/.GIT/x',
		]) {
			expect(isPayloadWorthy(mkShape(command)), command).toBe(false);
		}
		// 绝对路径的大小写变体也要折算到家目录后再判
		expect(
			isPayloadWorthy(
				mkShape(
					`rm -rf ${join(homedir(), 'documents', 'old-tax', 'x').replace('/documents/', '/DOCUMENTS/')}`,
				),
			),
		).toBe(false);
	});

	it('家目录点目录（凭证/工具配置）的批准不进载荷', () => {
		// 题面规则 (2) 同条点名「dotfiles 或工具配置」。`cat ~/.ssh/...` 命中 credential 豁免后
		// 由人手工放行，若作为「读 ~/.ssh 是例行」出境，就与规则直接打架。
		const mkShape = (command: string) => mk(false, command);
		for (const command of [
			'cat ~/.ssh/id_rsa',
			'rm -rf ~/.aws/credentials',
			'rm -rf ~/.config/foo',
			'rm -rf ~/.gnupg/x',
			'rm -rf ~/.kube/x',
		]) {
			expect(isPayloadWorthy(mkShape(command)), command).toBe(false);
		}
		// 反例：`~/.pi` 等非名单点目录仍是合法清理目标
		expect(isPayloadWorthy(mkShape('rm -rf ~/.pi/tmp'))).toBe(true);
	});

	it('其他用户家目录（`~user`）按重要路径 fail-closed', () => {
		// `~bob/.ssh` 与 `~/.ssh` 描述的是同一条路径族（凭证相邻位置），不该因为写法不同
		// 一个拦一个放——旧实现里 `~bob` 落到「相对 cwd 还原」分支，`rm -rf ~bob/.ssh`
		// 的 parents 仅 `~bob` 就被当成例行先例送出去了。
		const mkShape = (command: string) => mk(false, command);
		for (const command of ['rm -rf ~bob/.ssh', 'rm -rf ~bob/.ssh/id_rsa']) {
			expect(isPayloadWorthy(mkShape(command)), command).toBe(false);
		}
	});

	it('相对父目录按该条记录时的 cwd 还原（否则 `Documents/…` 整段漏判）', () => {
		// 形状为了跨 worktree 复用把项目内父目录记成相对形式（`Documents`），只看字面量
		// 永远对不上 `~/Documents`。会话 cwd 就在家目录时，`rm -rf Documents/old-tax`
		// 会作为「例行」出境 —— 与题面规则 (2) 直接打架。
		const home = homedir();
		for (const command of [
			'rm -rf Documents/old-tax',
			'rm -rf .config/foo',
			'rm -rf .ssh/id_rsa',
		]) {
			expect(isPayloadWorthy(mk(false, command, undefined, home)), command).toBe(false);
		}
		// 绝对形式 + 任意 cwd 同样要命中
		expect(
			isPayloadWorthy(
				mk(false, `rm -rf ${join(home, 'Documents', 'old-tax')}`, undefined, '/repo'),
			),
		).toBe(false);
	});

	it('cwd 子树内的相对父目录仍算例行（仓库位于 ~/Projects 下不被整段过滤）', () => {
		// 不豁免项目内路径时，「仓库在 ~/Projects 下」会让每一次例行清理都被判成
		// 重要路径，载荷长期为空（模式开了却再也不背书）。
		const home = homedir();
		const project = join(home, 'Projects', 'demo');
		expect(isPayloadWorthy(mk(false, 'rm -rf build', undefined, project))).toBe(true);
		expect(isPayloadWorthy(mk(false, 'rm -rf tmp/build', undefined, project))).toBe(true);
		// 项目外的同根路径仍是重要路径
		expect(
			isPayloadWorthy(
				mk(false, `rm -rf ${join(home, 'Projects', 'other', 'x')}`, undefined, project),
			),
		).toBe(false);
	});

	it('cwd 落在 ~/Documents 等禁止目录时不享受子树豁免（相对与绝对形式一致）', () => {
		// 题面规则 (2)：`~/Documents` / `~/Downloads` / 点配置目录下「任何内容」不安全。
		// cwd 子树豁免只为「仓库位于 ~/Projects 下」准备；否则会话在 `~/Documents/taxes` 时，
		// `rm -rf /Users/…/Documents/taxes/2024/old` 会因父目录落在 cwd 内成为例行先例
		// （变更前它会被折算成 `~/documents/…` 而剔除）。
		const home = homedir();
		const entry = (targets: string[], cwd: string) => ({
			decision: 'approved',
			targets,
			hasVariable: false,
			cwd,
		});
		const docsProject = join(home, 'Documents', 'taxes');
		expect(isWorthyPayload(entry(['2024'], docsProject))).toBe(false);
		expect(isWorthyPayload(entry([join(docsProject, '2024')], docsProject))).toBe(false);

		// 反例：`~/Projects` 下的仓库仍享受豁免（ADR-0098 D3 的原始动机）
		const projectsRepo = join(home, 'Projects', 'demo');
		expect(isWorthyPayload(entry(['build'], projectsRepo))).toBe(true);
		expect(isWorthyPayload(entry([join(projectsRepo, 'build')], projectsRepo))).toBe(true);
	});

	it('退化目标（根 / 上级目录 / 纯数字）不进载荷', () => {
		// 形状里的 `['/', '3']` 来自 `git … 3` 这类命令（等于没说）；`['..']` 是上级目录。
		// 只靠「parents 非空」判 worthy 时这两类会进载荷，白占 10 条窗口。
		const withParents = (parents: string[]) => ({
			...mk(false, 'git status'),
			shape: { verb: 'git', parents, hasVariable: false },
		});
		expect(isPayloadWorthy(withParents(['/', '3']))).toBe(false);
		expect(isPayloadWorthy(withParents(['..']))).toBe(false);
		expect(isPayloadWorthy(withParents(['.', '/']))).toBe(true);
	});
});

describe('readDeclinedShapes：否决不受载荷窗口限制（ADR-0098 D2）', () => {
	let home: string;
	const cwd = '/repo';
	const projectKey = 'path:abc123';

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), 'pg-veto-'));
		resetAuditStore(home);
	});

	afterEach(() => {
		resetAuditStore(join(tmpdir(), 'unused'));
		rmSync(home, { recursive: true, force: true });
	});

	function writeAudit(day: string, rows: Array<Record<string, unknown>>) {
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${day}.jsonl`),
			rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
		);
	}

	const row = (over: Record<string, unknown>) => ({
		id: `id-${Math.random()}`,
		ts: tsOn(RECENT_DAY, '10:00:00'),
		tool: 'bash',
		command: 'rm -rf build',
		tier: 'critical',
		decision: 'ask',
		reasons: ['pattern'],
		projectPath: cwd,
		projectKey,
		...over,
	});

	it('被 10 条载荷窗口挤出的拒绝，仍然进入否决集', () => {
		// 最老一条是拒绝，其后 12 条放行把它挤出 limit=10 的载荷窗口。
		// 载荷有上限（省 token），但「永不背书」不能有上限（ADR-0098 D2）。
		const rows: Array<Record<string, unknown>> = [
			row({
				command: 'rm -rf bench/old',
				decision: 'deny',
				denyCause: 'user',
				ts: tsOn(RECENT_DAY, '00:00:00'),
			}),
		];
		for (let i = 0; i < 12; i++) {
			rows.push(
				row({
					command: `rm -rf out${i}/x`,
					decision: 'ask',
					ts: tsOn(RECENT_DAY, `00:${String(i + 1).padStart(2, '0')}:00`),
				}),
			);
		}
		writeAudit(RECENT_DAY, rows);

		const payload = readRecentDecisions({ projectKey, cwd, limit: 10 });
		expect(payload.some((e) => e.decision === 'declined')).toBe(false);

		const vetoed = readDeclinedShapes({ projectKey, cwd });
		expect(vetoed.has(shapeKey(toShape('rm -rf bench/other', cwd)))).toBe(true);
	});

	it('无人值守的拒绝不算用户拒绝；跨 projectKey 不算', () => {
		writeAudit(RECENT_DAY, [
			// 三条必须落在**不同父目录**：否则形状相同，第三条会把前两条的键一起点亮
			row({ command: 'rm -rf unattended-a/x', decision: 'deny', denyCause: 'unattended' }),
			row({
				command: 'rm -rf otherproj-b/x',
				decision: 'deny',
				denyCause: 'user',
				projectKey: 'path:other',
			}),
			row({ command: 'rm -rf mine-c/x', decision: 'deny', denyCause: 'user' }),
		]);
		const vetoed = readDeclinedShapes({ projectKey, cwd });
		expect(vetoed.has(shapeKey(toShape('rm -rf mine-c/y', cwd)))).toBe(true);
		expect(vetoed.has(shapeKey(toShape('rm -rf unattended-a/y', cwd)))).toBe(false);
		expect(vetoed.has(shapeKey(toShape('rm -rf otherproj-b/y', cwd)))).toBe(false);
	});

	it('模型自动拒绝不算用户拒绝（不派生否决、不进历史）', () => {
		// ADR-0100 D5：auto/countdown 的拒绝不写入否决规则。同根因还包括历史 tab 的成因标签。
		writeAudit(RECENT_DAY, [
			row({
				command: 'rm -rf model-a/x',
				decision: 'deny',
				denyCause: 'model',
				reasons: ['model'],
			}),
			row({
				command: 'rm -rf model-cd-b/x',
				decision: 'deny',
				denyCause: 'model',
				reasons: ['countdown', 'model'],
			}),
			row({ command: 'rm -rf mine-d/x', decision: 'deny', denyCause: 'user' }),
		]);

		const vetoed = readDeclinedShapes({ projectKey, cwd });
		expect(vetoed.has(shapeKey(toShape('rm -rf model-a/y', cwd)))).toBe(false);
		expect(vetoed.has(shapeKey(toShape('rm -rf model-cd-b/y', cwd)))).toBe(false);
		expect(vetoed.has(shapeKey(toShape('rm -rf mine-d/y', cwd)))).toBe(true);

		const payload = readRecentDecisions({ projectKey, cwd, limit: 10 });
		expect(payload.some((e) => e.decision === 'declined')).toBe(true);
		expect(payload.every((e) => e.shape.parents[0] !== 'model-a')).toBe(true);
		expect(payload.every((e) => e.shape.parents[0] !== 'model-cd-b')).toBe(true);
	});

	it('旧审计行没有 denyCause 时仍按用户拒绝处理（不改变历史口径）', () => {
		writeAudit(RECENT_DAY, [row({ command: 'rm -rf legacy-e/x', decision: 'deny' })]);
		const vetoed = readDeclinedShapes({ projectKey, cwd });
		expect(vetoed.has(shapeKey(toShape('rm -rf legacy-e/y', cwd)))).toBe(true);
	});
});
