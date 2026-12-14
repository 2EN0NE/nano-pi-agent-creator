/**
 * 对话框声明门禁的行为契约（ADR-0161 D5）
 *
 * 门禁的价值只在「真的会拦」——所以这里用两个夹具证明退出码：
 * 干净夹具 exit 0、违规夹具 exit≠0 并点名 file:line。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts/check-dialog-coverage.ts');
const TSX = join(process.cwd(), 'node_modules', '.bin', 'tsx');

function fixture(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), 'dialog-coverage-'));
	for (const [rel, body] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, '..'), { recursive: true });
		writeFileSync(full, body, 'utf8');
	}
	return dir;
}

function run(dir: string, extra: string[] = []): { status: number; out: string } {
	try {
		const out = execFileSync(TSX, [SCRIPT, ...extra], { cwd: dir, encoding: 'utf8' });
		return { status: 0, out };
	} catch (e) {
		const err = e as { status?: number; stdout?: string; stderr?: string };
		return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
	}
}

describe('lint:dialog', () => {
	it('干净夹具：有在场判定 → exit 0', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export function run(ctx: any) {',
				'\tif (!isAttended(ctx)) return;',
				'\treturn ctx.ui.confirm("继续？", "详情");',
				'}',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).toBe(0);
		expect(r.out).toContain('全部调用点均已声明');
	});

	it('干净夹具：声明了 noAgentDefault → exit 0', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export async function run(ctx: any, options: any) {',
				'\treturn showSelect(ctx, "标题", options, { noAgentDefault: "proceed" });',
				'}',
			].join('\n'),
		});
		expect(run(dir, ['--error']).status).toBe(0);
	});

	it('干净夹具：human 注解带理由 → exit 0', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export async function run(ctx: any) {',
				'\t// dialog-source: human 命令入口，仅人类主动调用',
				'\treturn ctx.ui.editor("编辑", "");',
				'}',
			].join('\n'),
		});
		expect(run(dir, ['--error']).status).toBe(0);
	});

	it('违规夹具：未声明 → exit≠0 且点名 file:line', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export async function run(ctx: any) {',
				'\treturn ctx.ui.confirm("无人应答怎么办？", "详情");',
				'}',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('extensions/demo/index.ts:2');
		expect(r.out).toContain('noAgentDefault');
	});

	// 泛型形式曾整类漏判（实测全仓 65 处 `ctx.ui.custom<T>(` 看不见）：
	// 这里钉住「显式类型实参不是豁免」，否则门禁的「0 处未声明」毫无意义。
	it('违规夹具：泛型调用同样被拦（ctx.ui.custom<T> / ctx.ui.input<T>）', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export async function run(ctx: any) {',
				'\treturn ctx.ui.custom<string | null>((tui: any, theme: any, kb: any, done: any) => {',
				'\t\treturn { render: () => [] };',
				'\t});',
				'}',
				'export async function run2(ctx: any) {',
				'\treturn ctx.ui.input<string>("无人应答怎么办？", "");',
				'}',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('extensions/demo/index.ts:2');
		expect(r.out).toContain('extensions/demo/index.ts:7');
	});

	// 回归（实测评审发现）：正则字面量里的引号曾被当成字符串起点，花括号配对整段错位，
	// 作用域退化成「整个文件」——于是同一文件里任意一处 `isAttended(` 都能让真正的违规点通过。
	// 本仓 `extensions/tui/files/scanner.ts`、`extensions/context/resources-tree/index.ts` 就有这类正则。
	it('违规夹具：文件里含带引号的正则字面量时，未声明调用点仍被拦下', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				"const apostrophe = /'/;",
				'export async function guarded(ctx: any) {',
				'\tif (!isAttended(ctx)) return;',
				'\treturn ctx.ui.select("有人吗", ["a"]);',
				'}',
				'export async function unguarded(ctx: any) {',
				'\treturn ctx.ui.custom<string | null>((tui: any) => ({ render: () => [] }));',
				'}',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('extensions/demo/index.ts:7');
		expect(r.out).not.toContain('extensions/demo/index.ts:4');
	});

	it('违规夹具：注解不带理由不算声明（ADR-0161 D5）', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export async function run(ctx: any) {',
				'\t// dialog-source: human',
				'\treturn ctx.ui.confirm("无人应答怎么办？", "详情");',
				'}',
			].join('\n'),
		});
		expect(run(dir, ['--error']).status).not.toBe(0);
	});

	// 回归（评审发现）：外层作用域的文本天然包含其内部的嵌套函数体，于是「同一入口函数里
	// 另一个 handler 写了 isEnabled()」会给未声明的调用点背书——门禁报绿，而 `on` 下该对话框
	// 会静默变成「跳过了但什么也没执行」。判据必须是调用点**自己的**守卫。
	it('违规夹具：同函数内另一个 handler 的 isEnabled() 不能为当前调用点背书', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export default function demo(pi: any, ctx: any) {',
				'\tif (Date.now() > 0) {',
				'\t\tawait ctx.ui.confirm("工厂级未声明", "详情");',
				'\t}',
				'\tpi.registerCommand("x", {',
				'\t\thandler: async (_a: string, c: any) => {',
				'\t\t\tif (isEnabled()) return;',
				'\t\t},',
				'\t});',
				'}',
				'declare function isEnabled(): boolean;',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('extensions/demo/index.ts:3');
	});

	// 回归（评审发现）：模板字面量里的嵌套模板（`${a ? `x` : `y`}`）曾让词法器提前收尾，
	// 之后花括号配对整段错位、外层作用域丢失——已声明的调用点被误报成「顶层作用域没有声明」
	// （实测 `extensions/meta/preset/tools.ts`）。
	it('嵌套模板字面量不破坏作用域配对：注解判据仍按作用域生效', () => {
		const dir = fixture({
			'extensions/demo/index.ts': [
				'export default function demo(pi: any) {',
				'\tpi.registerCommand("x", {',
				'\t\thandler: async (_a: string, ctx: any) => {',
				'\t\t\tconst label = `${flag ? `on` : `off`} / ${`${count}`}`;',
				'\t\t\t// dialog-source: human 命令入口，仅人类主动调用',
				'\t\t\tawait ctx.ui.confirm(label, "已声明");',
				'\t\t},',
				'\t});',
				'\tpi.registerCommand("y", {',
				'\t\thandler: async (_a: string, ctx: any) => {',
				'\t\t\tawait ctx.ui.editor("未声明", "");',
				'\t\t},',
				'\t});',
				'}',
			].join('\n'),
		});
		const r = run(dir, ['--error']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('extensions/demo/index.ts:11');
		expect(r.out).not.toContain('extensions/demo/index.ts:6');
	});

	it('告警模式：同样有违规但 exit 0（分批注解期用）', () => {
		const dir = fixture({
			'extensions/demo/index.ts': 'export const f = (ctx: any) => ctx.ui.input("问", "");\n',
		});
		expect(run(dir).status).toBe(0);
	});

	it('闸门实现自身豁免：selector/index.ts 不被自己拦', () => {
		const dir = fixture({
			'extensions/meta/selector/index.ts':
				'export const f = (ctx: any) => ctx.ui.custom(() => ({}));\n',
		});
		expect(run(dir, ['--error']).status).toBe(0);
	});
});
