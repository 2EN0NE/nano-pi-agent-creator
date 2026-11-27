/**
 * README 取件门槛（`scripts/check-plugin-readme.ts`）的行为测试
 *
 * 为什么要测：这次把基线清零（`missing: []`）后，「基线只允许缩小」不再有缓冲吸收误差，
 * 两处语义必须钉住，否则门禁看起来绿、实际只校验了一半：
 *   ① 接口表与源码注册要**双向**一致 —— 只校验「README 写了的名字源码里有没有」时，
 *      源码新增一个命令而 README 没跟上，门禁照样通过（`/mode` 就是这么漏掉的）。
 *   ② `--update-baseline` 不得把新的违规**静默**写回基线（那等于一条命令放松棘轮）。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-plugin-readme.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const TSX_LOADER = new URL('../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;

const SOURCE = [
	"import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';",
	'',
	'export default function (pi: ExtensionAPI) {',
	"\tpi.registerCommand('zz-one', { handler: async () => {} });",
	"\tpi.registerCommand('zz-two', { handler: async () => {} });",
	'}',
].join('\n');

/** 接口表行：`[['命令','/zz-one'], ...]` */
function readme(rows: Array<[string, string]>): string {
	const table = rows.map(([kind, name]) => `| ${kind} | \`${name}\` | 探针 |`).join('\n');
	return [
		'# zz-probe 探针',
		'',
		'**一句话**：探针。',
		'**解决什么**：探针。',
		'**别用它**：探针。',
		'',
		'## 安装',
		'',
		'- 依赖（运行时）：无',
		'- pi 版本下限：跟随本仓基线',
		'',
		'## 接口',
		'',
		'| 类型 | 名称 | 说明 |',
		'| ---- | ---- | ---- |',
		table,
		'',
		'## 配置',
		'',
		'本插件不读 `extensions-data` 配置。',
		'',
		'## 可观测性',
		'',
		'| 想确认什么 | 看哪里 |',
		'| ---------- | ------ |',
		'| 关键动作   | 无     |',
		'',
		'## 已知边界',
		'',
		'- 探针。',
		'',
		'## 依赖与版本',
		'',
		'- 运行时依赖：无',
		'- 随包共享库：无',
		'- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）',
		'',
		'## 相关 ADR',
		'',
		'- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)',
		'',
	].join('\n');
}

/** 临时仓库：一个扩展单元 + 指定内容的 README + 指定内容的基线。 */
function makeFixture(
	interfaceRows: Array<[string, string]>,
	baseline = '{"missing":[]}\n',
): string {
	const dir = mkdtempSync(join(tmpdir(), 'readme-gate-'));
	const unit = join(dir, 'extensions', 'tmp', 'zz-probe');
	mkdirSync(unit, { recursive: true });
	writeFileSync(join(unit, 'package.json'), '{"name":"zz-probe","version":"0.0.0"}\n');
	writeFileSync(join(unit, 'index.ts'), SOURCE);
	writeFileSync(join(unit, 'README.md'), readme(interfaceRows));
	mkdirSync(join(dir, 'scripts'), { recursive: true });
	writeFileSync(join(dir, 'scripts', 'plugin-readme-baseline.json'), baseline);
	return dir;
}

function run(cwd: string, args: string[] = ['--error']): { code: number; out: string } {
	try {
		const out = execFileSync(TSX, [SCRIPT, ...args], {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { code: 0, out };
	} catch (err) {
		const e = err as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

it('即使 README 存在也拒绝缺少 manifest 的扩展入口', () => {
	const dir = makeFixture([]);
	try {
		rmSync(join(dir, 'extensions/tmp/zz-probe/package.json'));
		expect(run(dir)).toMatchObject({
			code: 1,
			out: expect.stringContaining('缺 package.json'),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it('拒绝空定位和仅有标题、分隔线或表头的章节，允许明确写无', () => {
	const dir = makeFixture([]);
	try {
		const unit = join(dir, 'extensions/tmp/zz-probe');
		const file = join(unit, 'README.md');
		rmSync(join(unit, 'index.ts'));
		const empty = readme([])
			.replace('**别用它**：探针。', '**别用它**：无。')
			.replace('本插件不读 `extensions-data` 配置。', '<!-- hidden -->\n---');
		writeFileSync(file, empty);
		const rejected = run(dir);
		expect(rejected.code).toBe(1);
		for (const issue of [
			'缺定位行 **别用它**',
			'缺「## 接口」小节内容',
			'缺「## 配置」小节内容',
		])
			expect(rejected.out).toContain(issue);
		writeFileSync(
			file,
			readme([]).replace('| 类型 | 名称 | 说明 |\n| ---- | ---- | ---- |', '无'),
		);
		expect(run(dir).code).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(['```', '~~~~'])('代码围栏 %s 内的章节和接口行不算正文', (fence) => {
	const rows: Array<[string, string]> = [
		['命令', '/zz-one'],
		['命令', '/zz-two'],
	];
	const dir = makeFixture(rows);
	try {
		const file = join(dir, 'extensions/tmp/zz-probe/README.md');
		const text = readme(rows);
		writeFileSync(file, text.replace('## 安装', `${fence}md\n## 安装`) + `${fence}\n`);
		expect(run(dir)).toMatchObject({
			code: 1,
			out: expect.stringContaining('缺小节「## 安装」'),
		});
		const fencedRows = text
			.replace('| 命令 | `/zz-one`', `${fence}text\n| 命令 | \`/zz-one\``)
			.replace('\n\n## 配置', `\n${fence}\n\n## 配置`);
		writeFileSync(file, fencedRows);
		expect(run(dir)).toMatchObject({
			code: 1,
			out: expect.stringContaining('`/zz-one` 未进接口表'),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('接口表与源码注册双向一致', () => {
	it('JavaScript 入口新增命令必须进入接口表', () => {
		const dir = makeFixture([]);
		try {
			const unit = join(dir, 'extensions/tmp/zz-probe');
			writeFileSync(
				join(unit, 'package.json'),
				'{"name":"zz-probe","version":"0.0.0","pi":{"extensions":["./index.js"]}}',
			);
			rmSync(join(unit, 'index.ts'));
			writeFileSync(
				join(unit, 'index.js'),
				"export default (pi) => pi.registerCommand('hello', { handler() {} });\n",
			);
			expect(run(dir)).toMatchObject({
				code: 1,
				out: expect.stringContaining('源码注册的命令 `/hello` 未进接口表'),
			});
			writeFileSync(join(unit, 'README.md'), readme([['命令', '/hello']]));
			expect(run(dir).code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('检查动态注册旁声明的默认键和备用键', () => {
		const dir = makeFixture([
			['命令', '/zz-one'],
			['命令', '/zz-two'],
		]);
		try {
			const unit = join(dir, 'extensions/tmp/zz-probe');
			writeFileSync(
				join(unit, 'shortcuts.ts'),
				`export default (pi, keys) => {
				for (const key of keys) {
					/*! @doc-shortcuts alt+. ctrl+shift+space */
					pi.registerShortcut(key, { description: 'leader', handler() {} });
				}
			};`,
			);
			const missing = run(dir);
			expect(missing.code).toBe(1);
			for (const key of ['alt+.', 'ctrl+shift+space'])
				expect(missing.out).toContain(`快捷键 \`${key}\``);
			writeFileSync(
				join(unit, 'README.md'),
				readme([
					['命令', '/zz-one'],
					['命令', '/zz-two'],
					['快捷键', 'alt+.'],
					['快捷键', 'ctrl+shift+space'],
				]),
			);
			expect(run(dir).code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('对用字符串常量注册的 flag 检查漏项', () => {
		const dir = makeFixture([
			['命令', '/zz-one'],
			['命令', '/zz-two'],
		]);
		try {
			const unit = join(dir, 'extensions/tmp/zz-probe');
			writeFileSync(
				join(unit, 'flags.ts'),
				`export const FLAG = 'quiet';\nexport default (pi) => pi.registerFlag(FLAG, { type: 'boolean' });\n`,
			);
			const missing = run(dir);
			expect(missing.code).toBe(1);
			expect(missing.out).toContain('源码注册的flag `--quiet` 未进接口表');
			writeFileSync(
				join(unit, 'README.md'),
				readme([
					['命令', '/zz-one'],
					['命令', '/zz-two'],
					['flag', '--quiet'],
				]),
			);
			expect(run(dir).code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('双向都齐 → 通过', () => {
		const dir = makeFixture([
			['命令', '/zz-one'],
			['命令', '/zz-two'],
		]);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('通过 1');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('正文提到接口标题不算接口表', () => {
		const dir = makeFixture([]);
		try {
			const path = join(dir, 'extensions/tmp/zz-probe/README.md');
			writeFileSync(
				path,
				readFileSync(path, 'utf8').replace(
					'## 安装',
					'详见 `## 接口`。\n| 命令 | `/zz-one` | 例子 |\n| 命令 | `/zz-two` | 例子 |\n\n## 安装',
				),
			);
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('源码注册的命令 `/zz-one` 未进接口表');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('识别通过 createBashTool 对象展开注册的 bash', () => {
		const dir = makeFixture([]);
		try {
			const unit = join(dir, 'extensions/tmp/zz-probe');
			writeFileSync(
				join(unit, 'index.ts'),
				`import { createBashTool } from '@earendil-works/pi-coding-agent';\nconst tool = createBashTool('.');\npi.registerTool({ ...tool, label: 'Bash' });`,
			);
			expect(run(dir).out).toContain('源码注册的工具 `bash` 未进接口表');
			writeFileSync(join(unit, 'README.md'), readme([['工具', 'bash']]));
			expect(run(dir).code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('源码注册了但接口表漏写 → 红（反向校验）', () => {
		const dir = makeFixture([['命令', '/zz-one']]);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('源码注册的命令 `/zz-two` 未进接口表');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('接口表写了但源码没有 → 红（正向校验仍在）', () => {
		const dir = makeFixture([
			['命令', '/zz-one'],
			['命令', '/zz-two'],
			['命令', '/zz-ghost'],
		]);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('接口表声称命令 `/zz-ghost`');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('快捷键、flag 和解析失败', () => {
	it('检查源码 flag 和快捷键双向一致', () => {
		const dir = makeFixture([
			['命令', '/zz-one'],
			['命令', '/zz-two'],
			['快捷键', 'alt+y'],
		]);
		try {
			writeFileSync(
				join(dir, 'extensions/tmp/zz-probe/index.ts'),
				SOURCE + "\npi.registerShortcut('alt+x', {}); pi.registerFlag('test-flag', {});\n",
			);
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('快捷键 `alt+y`');
			expect(out).toContain('快捷键 `alt+x` 未进接口表');
			expect(out).toContain('flag `--test-flag` 未进接口表');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('源码解析失败会点名文件并阻塞', () => {
		const dir = makeFixture([]);
		try {
			writeFileSync(join(dir, 'extensions/tmp/zz-probe/index.ts'), 'export const =');
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('index.ts: TypeScript 转换失败');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it('扫描目录时遇到 IO 错误会失败并保留路径', () => {
	const dir = makeFixture([
		['命令', '/zz-one'],
		['命令', '/zz-two'],
	]);
	try {
		const probe = join(dir, 'fault.cjs');
		writeFileSync(
			probe,
			`
const fs = require('node:fs');
const original = fs.lstatSync;
fs.lstatSync = (path, ...rest) => {
  if (String(path).endsWith('/extensions/tmp')) throw Object.assign(new Error('injected EACCES: ' + path), { code: 'EACCES' });
  return original(path, ...rest);
};
require('node:module').syncBuiltinESMExports();
`,
		);
		const { status, stderr } = spawnSync(
			process.execPath,
			['--require', probe, '--import', TSX_LOADER, SCRIPT, '--error'],
			{ cwd: dir, encoding: 'utf8' },
		);
		expect(status).toBe(1);
		expect(stderr).toMatch(/injected EACCES: .*\/extensions\/tmp/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('基线棘轮只许缩小', () => {
	it('--update-baseline 拒绝把新违规写回基线，且不动磁盘上的基线文件', () => {
		const dir = makeFixture([['命令', '/zz-one']]);
		try {
			const before = readFileSync(
				join(dir, 'scripts', 'plugin-readme-baseline.json'),
				'utf8',
			);
			const { code, out } = run(dir, ['--update-baseline']);
			expect(code).toBe(1);
			expect(out).toContain('拒绝写入基线');
			expect(out).toContain('zz-probe');
			const after = readFileSync(join(dir, 'scripts', 'plugin-readme-baseline.json'), 'utf8');
			expect(after).toBe(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('显式 --allow-baseline-growth 才写入', () => {
		const dir = makeFixture([['命令', '/zz-one']]);
		try {
			const { code, out } = run(dir, ['--update-baseline', '--allow-baseline-growth']);
			expect(code).toBe(0);
			expect(out).toContain('已写入基线');
			const written = JSON.parse(
				readFileSync(join(dir, 'scripts', 'plugin-readme-baseline.json'), 'utf8'),
			) as { missing: string[] };
			expect(written.missing).toEqual(['zz-probe']);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
