/**
 * 插件安装设计门禁的自测（SPEC-0002 C15）
 *
 * 为什么测：门禁本身如果「永远绿灯」，比没有门禁更糟——它会让人以为合规。
 * 这里对四类违规各构造一个最小仓根，断言**退出码 1 且点名到规则**：
 *   ① 相对路径逃出单元目录（跨扩展共享只能走包名）
 *   ② 引用了本仓不存在的 `@zenone/*`（幽灵依赖）
 *   ③ 会被拷进宿主 node_modules 的库没声明 `piCopySafe`（ADR-0137 D13）
 *   ④ manifest 缺 `pi.extensions`（纯库必须显式声明空数组）
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GATE = join(REPO_ROOT, 'scripts', 'check-plugin-design.mjs');

interface UnitSpec {
	pkg: unknown;
	files?: Record<string, string>;
}

function makeRepo(categories: Record<string, Record<string, UnitSpec>>): string {
	const root = mkdtempSync(join(tmpdir(), 'plugin-gate-'));
	for (const [cat, units] of Object.entries(categories)) {
		for (const [id, spec] of Object.entries(units)) {
			const dir = join(root, 'extensions', cat, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'package.json'), JSON.stringify(spec.pkg));
			for (const [name, content] of Object.entries(spec.files ?? {})) {
				mkdirSync(join(dir, name, '..'), { recursive: true });
				writeFileSync(join(dir, name), content);
			}
		}
	}
	mkdirSync(join(root, 'skills'), { recursive: true });
	return root;
}

function run(root: string): { code: number; out: string } {
	try {
		const out = execFileSync('node', [GATE, '--root=' + root, '--error'], { encoding: 'utf8' });
		return { code: 0, out };
	} catch (error) {
		const e = error as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

const okPkg = (extra: Record<string, unknown> = {}) => ({
	name: '@zenone/demo',
	version: '1.0.0',
	pi: { extensions: ['./index.ts'] },
	...extra,
});

describe('lint:plugin 门禁', () => {
	it('合规单元通过', () => {
		const root = makeRepo({
			cat: { demo: { pkg: okPkg(), files: { 'index.ts': 'export default 1;\n' } } },
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('相对路径逃出单元目录 → boundary-relative', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: {
						'index.ts': "import x from '../../other/index.ts';\nexport default x;\n",
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/boundary-relative/);
		expect(out).toMatch(/demo/);
	});

	it('引用本仓不存在的包 → closure-unresolved', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: { 'index.ts': "import x from '@zenone/ghost';\nexport default x;\n" },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/closure-unresolved/);
		expect(out).toMatch(/@zenone\/ghost/);
	});

	it('被拷贝的库未声明 piCopySafe → copy-unsafe', () => {
		const root = makeRepo({
			cat: {
				host: {
					pkg: okPkg(),
					files: {
						'index.ts': "import lib from '@zenone/liblayer';\nexport default lib;\n",
					},
				},
				liblayer: {
					pkg: { name: '@zenone/liblayer', version: '1.0.0', pi: { extensions: [] } },
					files: { 'api.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/copy-unsafe/);
		expect(out).toMatch(/@zenone\/liblayer/);
	});

	it('manifest 缺 pi.extensions → manifest-pi', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { name: '@zenone/demo', version: '1.0.0' },
					files: { 'index.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/manifest-pi/);
	});

	it('宿主提供的包写进 dependencies → manifest-host-dep', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg({ dependencies: { typebox: '1.3.27' } }),
					files: { 'index.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/manifest-host-dep/);
		expect(out).toMatch(/typebox/);
	});

	it('宿主包写进 peerDependencies 或 devDependencies → 通过', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg({
						peerDependencies: { typebox: '*', '@earendil-works/pi-coding-agent': '*' },
						devDependencies: { typebox: '1.3.27' },
					}),
					files: { 'index.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});
});

describe('资源声明门禁（ADR-0164）', () => {
	const skillMd = (fm: string) => `---\n${fm}\n---\nbody\n`;
	const promptMd = (fm: string) => `---\n${fm}\n---\nhello\n`;

	it('声明齐备且合规 → 通过', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: {
						...okPkg(),
						pi: {
							extensions: ['./index.ts'],
							skills: ['./skills'],
							prompts: ['./prompts'],
						},
					},
					files: {
						'index.ts': 'export default 1;\n',
						'skills/demo/SKILL.md': skillMd('name: demo\ndescription: demo'),
						'prompts/demo-cmd.md': promptMd('description: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('有 skills/ 目录但未声明 pi.skills → resources-undeclared', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: {
						'index.ts': 'export default 1;\n',
						'skills/demo/SKILL.md': skillMd('name: demo\ndescription: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/resources-undeclared/);
		expect(out).toMatch(/pi\.skills/);
	});

	it('有 prompts/ 目录但未声明 pi.prompts → resources-undeclared', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: {
						'index.ts': 'export default 1;\n',
						'prompts/demo-cmd.md': promptMd('description: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/resources-undeclared/);
		expect(out).toMatch(/pi\.prompts/);
	});

	it('声明了路径但无命中 → resources-declared-empty', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: { 'index.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/resources-declared-empty/);
	});

	it('内嵌技能 frontmatter 缺 description → skill-frontmatter', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: ['./skills'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'skills/demo/SKILL.md': skillMd('name: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/skill-frontmatter/);
	});

	it('prompt 文件名不合 kebab-case → prompt-filename', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'prompts/DemoCmd.md': promptMd('description: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/prompt-filename/);
	});

	it('prompt 缺 description 只 warn，不阻塞', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'prompts/demo-cmd.md': 'hello without frontmatter\n',
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toMatch(/prompt-description/);
		expect(code).toBe(0);
	});

	it('两个扩展内嵌同名资源 → resource-name-conflict', () => {
		const root = makeRepo({
			cat: {
				a: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: ['./skills'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'skills/dup/SKILL.md': skillMd('name: dup\ndescription: dup'),
					},
				},
				b: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: ['./skills'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'skills/dup/SKILL.md': skillMd('name: dup\ndescription: dup'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/resource-name-conflict/);
	});

	it('运行期贡献式（有目录 + 显式 []）→ 通过', () => {
		const root = makeRepo({
			cat: {
				org: {
					pkg: {
						...okPkg(),
						pi: { extensions: ['./index.ts'], skills: [] },
					},
					files: {
						'index.ts': "pi.on('resources_discover', () => {});\n",
						'skills/org-chief/SKILL.md': skillMd(
							'name: org-chief\ndescription: org 在岗技能',
						),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('源码提到 resources_discover 不豁免未声明（prompts/ 漏声明仍报错）', () => {
		const root = makeRepo({
			cat: {
				org: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: [] } },
					files: {
						'index.ts':
							"// 运行期用 resources_discover 贡献技能\npi.on('resources_discover', () => {});\n",
						'skills/org-chief/SKILL.md': skillMd(
							'name: org-chief\ndescription: org 在岗技能',
						),
						'prompts/org-cmd.md': promptMd('description: demo'),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/resources-undeclared/);
		expect(out).toMatch(/pi\.prompts/);
	});

	it('frontmatter 语法坏 → 单独报解析失败（而非「缺 name/description」）', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: ['./skills'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'skills/demo/SKILL.md':
							'---\nname: [unclosed\ndescription: demo\n---\nbody\n',
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/skill-frontmatter.*解析失败/);
	});
});

describe('命令面撞名门禁（ADR-0164 D6）', () => {
	const promptMd = '---\ndescription: demo\n---\nhello\n';

	it('prompt 与内建命令同名 → prompt-command-collision', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: {
						'index.ts': 'export default 1;\n',
						'prompts/reload.md': promptMd,
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/prompt-command-collision/);
		expect(out).toMatch(/内建命令/);
	});

	it('prompt 与扩展 registerCommand 同名 → prompt-command-collision', () => {
		const root = makeRepo({
			cat: {
				host: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: {
						'index.ts':
							"export default function (pi) { pi.registerCommand({ name: 'demo-cmd', handler: () => {} }); }\n",
						'prompts/demo-cmd.md': promptMd,
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/prompt-command-collision/);
		expect(out).toMatch(/host/);
	});

	it('两个扩展注册同名命令 → command-name-conflict', () => {
		const root = makeRepo({
			cat: {
				a: {
					pkg: okPkg(),
					files: {
						'index.ts':
							"export default function (pi) { pi.registerCommand({ name: 'dup', handler: () => {} }); }\n",
					},
				},
				b: {
					pkg: okPkg(),
					files: {
						'index.ts':
							"export default function (pi) { pi.registerCommand({ name: 'dup', handler: () => {} }); }\n",
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/command-name-conflict/);
	});

	it('动态拼接的命令名静态判不了 → 只 warn，不阻塞', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: {
						'index.ts':
							"export default function (pi) { const n = ['a','b'].join(''); pi.registerCommand({ name: n, handler: () => {} }); }\n",
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toMatch(/command-name-unresolved/);
		expect(code).toBe(0);
	});

	it('handler 内嵌套对象的 name 不算命令名（只取选项对象顶层字面量）', () => {
		const root = makeRepo({
			cat: {
				host: {
					pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], prompts: ['./prompts'] } },
					files: {
						'index.ts':
							"export default function (pi) { pi.registerCommand({ name: dynamicName, handler: (a, ctx) => ctx.ui.custom({ name: 'demo-cmd' }) }); }\n",
						'prompts/demo-cmd.md': promptMd,
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toMatch(/command-name-unresolved/);
		expect(out).not.toMatch(/prompt-command-collision/);
		expect(code).toBe(0);
	});
});

describe('资源声明边界（ADR-0164 审查修复）', () => {
	const promptMd = '---\ndescription: demo\n---\nhello\n';

	it('重叠声明（./prompts + ./prompts/*.md）不误报自相冲突', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: {
						...okPkg(),
						pi: {
							extensions: ['./index.ts'],
							prompts: ['./prompts', './prompts/*.md'],
						},
					},
					files: {
						'index.ts': 'export default 1;\n',
						'prompts/demo-cmd.md': promptMd,
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('声明逃出单元目录（../ 或绝对路径）→ resources-declaration', () => {
		for (const bad of ['../shared', '/abs/shared']) {
			const root = makeRepo({
				cat: {
					demo: {
						pkg: { ...okPkg(), pi: { extensions: ['./index.ts'], skills: [bad] } },
						files: { 'index.ts': 'export default 1;\n' },
					},
				},
			});
			const { code, out } = run(root);
			expect(code).toBe(1);
			expect(out).toMatch(/resources-declaration/);
			expect(out).toMatch(/单元内相对路径/);
		}
	});
});

describe('多顶层命令同前缀门禁（ADR-0191）', () => {
	const commandsSource = (names: string[]) =>
		names.map((name) => `pi.registerCommand('${name}', { handler() {} });`).join('\n') + '\n';

	it('单命令不触发同前缀规则 → 通过', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: { 'index.ts': commandsSource(['demo']) },
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('多命令共享同前缀（/demo 与 /demo-end）→ 通过', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: { 'index.ts': commandsSource(['demo', 'demo-end']) },
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('多命令异前缀（/demo 与 /other）→ command-prefix-mismatch', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: { 'index.ts': commandsSource(['demo', 'other']) },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/command-prefix-mismatch/);
		expect(out).toMatch(/demo/);
	});

	it('存量白名单命中（files: files / diff / changes）→ 通过', () => {
		const root = makeRepo({
			cat: {
				files: {
					pkg: okPkg(),
					files: { 'index.ts': commandsSource(['files', 'diff', 'changes']) },
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('存量扩展新增未登记异前缀命令 → command-prefix-mismatch', () => {
		const root = makeRepo({
			cat: {
				files: {
					pkg: okPkg(),
					files: {
						'index.ts': commandsSource(['files', 'diff', 'changes', 'secret-scan']),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/command-prefix-mismatch/);
		expect(out).toMatch(/secret-scan/);
	});

	it('存量扩展新增同前缀扩展命令（files-open 挂到已登记主命令 files 下）→ 通过', () => {
		const root = makeRepo({
			cat: {
				files: {
					pkg: okPkg(),
					files: {
						'index.ts': commandsSource(['files', 'diff', 'changes', 'files-open']),
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});
});
