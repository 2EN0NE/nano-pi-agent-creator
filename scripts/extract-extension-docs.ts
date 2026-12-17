#!/usr/bin/env node

/**
 * extract-extension-docs.ts — 静态扫描 extensions/ 下的注册代码，生成 docs/extensions-reference.md
 *
 * 扫描目标（每个扩展 .ts 文件的注册调用）：
 *   - pi.registerShortcut('键', { description })        → 直接快捷键
 *   - <hub>.register({ name, keys, description })      → leader-key 子键快捷键
 *   - pi.registerCommand('name', { description })      → 命令
 *   - pi.registerTool({ name, description })           → 工具
 *   - pi.registerFlag('name', { description })         → flag
 *
 * 实现：esbuild 把 TS → JS（剥离类型），acorn 解析 JS AST，遍历 CallExpression 提取元数据。
 * 不依赖 TypeScript compiler API（TS 7 为原生实现，不导出 JS API）。
 *
 * 用法：
 *   npx tsx scripts/extract-extension-docs.ts
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, relative, basename, extname } from 'node:path';
import { transform } from 'esbuild';
import { parse } from 'acorn';
import { format as formatWithPrettier, resolveConfig } from 'prettier';

// ═══════════════════════════════════════════════════
//  类型
// ═══════════════════════════════════════════════════

export interface ShortcutDoc {
	keys: string[];
	description: string;
	kind: 'hub' | 'direct';
}

export interface NamedDoc {
	name: string;
	description: string;
}

export interface ExtensionDoc {
	file: string;
	category: string;
	name: string;
	shortcuts: ShortcutDoc[];
	commands: NamedDoc[];
	tools: NamedDoc[];
	flags: NamedDoc[];
}

// ═══════════════════════════════════════════════════
//  常量
// ═══════════════════════════════════════════════════

const EXT_DIR = join(process.cwd(), 'extensions');
const OUT_FILE = join(process.cwd(), 'docs', 'extensions-reference.md');
// `upstream`：逐字节外部快照（ADR-0170 D1）自带完整上游扩展，不是本仓的插件单元；
// 算进来会多出一个名为 `upstream` 的伪条目，并把生成物顶出门禁。
//
// **不要**把 `tests` / `fixtures` / `__fixtures__` 加进本表：那是 `check-plugin-readme.ts` 里
// **只对 `upstream/` 子树**生效的豁免。本仓自己的扩展在 `tests/` 里注册的命令/工具仍属接口面
// （否则 README 门要求列出、而本生成物会静默漏掉它们，两个门给出相反要求）。
const SKIP_DIRS = new Set(['node_modules', 'dist', '.pi', 'upstream']);

/**
 * 逐字节上游快照（ADR-0170 D1）里的**真实插件入口**：注册代码全在 `upstream/` 内，
 * 而 `upstream/` 整体被 `SKIP_DIRS` 排除，结果这个插件在参考表里整条消失，
 * 「生成物已同步」门却照绿（跳过的目录不会被扫到，也就不会被判过期）。
 * 这里按「插件单元 → 实际入口」登记，扫出的条目归到插件单元本身（名字/路径用接线层）。
 */
const VENDORED_ENTRY_FILES: ReadonlyArray<{ unit: string; entry: string }> = [
	{
		unit: 'extensions/auto/pi-model-router/index.ts',
		entry: 'extensions/auto/pi-model-router/upstream/index.ts',
	},
];

const CATEGORY_LABELS: Record<string, string> = {
	tui: '交互界面',
	context: '上下文组装',
	security: '审计与安全',
	auto: '自动化',
	accuracy: '更精准强大信息获取与操作工具',
	verification: '验证与评估',
	meta: '元插件',
};

// ═══════════════════════════════════════════════════
//  文件收集
// ═══════════════════════════════════════════════════

export function isRegistrationSource(path: string): boolean {
	return /\.[cm]?[jt]sx?$/.test(path) && !/\.d\.[cm]?ts$/.test(path);
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			collectSourceFiles(full, out);
		} else if (isRegistrationSource(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

// ═══════════════════════════════════════════════════
//  AST 工具（acorn ESTree）
// ═══════════════════════════════════════════════════

function walk(node: unknown, fn: (n: any) => void): void {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const item of node) walk(item, fn);
		return;
	}
	const n = node as Record<string, unknown>;
	if (typeof n.type === 'string') fn(n as any);
	for (const [key, value] of Object.entries(n)) {
		if (key === 'loc' || key === 'start' || key === 'end' || key === 'parent') continue;
		walk(value, fn);
	}
}

/** 提取字符串字面量（Literal / TemplateLiteral，动态部分用 … 占位） */
function stringOf(node: any): string | null {
	if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
	if (node?.type === 'TemplateLiteral') {
		const parts = node.quasis.map((q: any) => q.value.cooked ?? '');
		return parts.join('…').replace(/…+/g, '…');
	}
	return null;
}

/**
 * 收集 `export const X = [{ key: '值' }, …]` 形态的数组常量（供 staticStringOf 还原 `X[n].key`）。
 */
function collectConstants(
	ast: any,
	table: Map<string, Array<Record<string, string>>>,
	objects: Map<string, Record<string, string>>,
): void {
	for (const statement of ast.body) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type !== 'VariableDeclaration') continue;
		for (const { id, init } of declaration.declarations) {
			if (id.type !== 'Identifier' || init?.type !== 'ArrayExpression') continue;
			const items: Array<Record<string, string>> = [];
			for (const element of init.elements) {
				if (element?.type !== 'ObjectExpression') break;
				const record: Record<string, string> = {};
				for (const prop of element.properties) {
					if (prop.type !== 'Property') continue;
					const key = prop.key?.name ?? prop.key?.value;
					const value = stringOf(prop.value);
					if (typeof key === 'string' && value !== null) record[key] = value;
				}
				items.push(record);
			}
			if (items.length) table.set(id.name, items);
		}
	}
	// 对象常量：`const COMMAND = { description: '…' }` → `COMMAND.description`
	for (const statement of ast.body) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type !== 'VariableDeclaration') continue;
		for (const { id, init } of declaration.declarations) {
			if (id.type !== 'Identifier' || init?.type !== 'ObjectExpression') continue;
			const record: Record<string, string> = {};
			for (const prop of init.properties) {
				if (prop.type !== 'Property') continue;
				const key = prop.key?.name ?? prop.key?.value;
				const value = stringOf(prop.value);
				if (typeof key === 'string' && value !== null) record[key] = value;
			}
			if (Object.keys(record).length) objects.set(id.name, record);
		}
	}
}

/**
 * 文本的静态解析：字面量 / 模板串之外，再支持 `<数组常量>[<下标>].<属性>`。
 *
 * 注册处常写成 `description: compactionCommands[0].description`（数组驱动、DRY）：
 * `stringOf` 只能读字面量，解析不到就会在文档里退化成 `—`。表由当前文件的预扫描填充。
 */
let arrayConstants = new Map<string, Array<Record<string, string>>>();
let objectConstants = new Map<string, Record<string, string>>();

function staticStringOf(node: any): string | null {
	const literal = stringOf(node);
	if (literal !== null) return literal;
	// `const COMMAND = { description: '…' }` → `COMMAND.description`
	if (
		node?.type === 'MemberExpression' &&
		!node.computed &&
		node.object?.type === 'Identifier' &&
		node.property?.type === 'Identifier'
	) {
		const value = objectConstants.get(node.object.name)?.[node.property.name];
		if (typeof value === 'string') return value;
	}
	const index = node?.object;
	if (
		node?.type === 'MemberExpression' &&
		!node.computed &&
		node.property?.type === 'Identifier' &&
		index?.type === 'MemberExpression' &&
		index.computed &&
		index.object?.type === 'Identifier' &&
		index.property?.type === 'Literal' &&
		typeof index.property.value === 'number'
	) {
		const value = arrayConstants.get(index.object.name)?.[index.property.value]?.[
			node.property.name
		];
		if (typeof value === 'string') return value;
	}
	return null;
}

/** Key 修饰符映射（pi-tui Key.xxx('y') → 'ctrl+shift+y' 等） */
const KEY_MODIFIERS: Record<string, string> = {
	ctrl: 'ctrl+',
	shift: 'shift+',
	alt: 'alt+',
	meta: 'meta+',
	ctrlShift: 'ctrl+shift+',
	ctrlAlt: 'ctrl+alt+',
	shiftAlt: 'shift+alt+',
	ctrlShiftAlt: 'ctrl+shift+alt+',
};

/**
 * 提取快捷键键值：
 * - 字符串字面量 → 原值
 * - Key.xxx('y') 调用 → '修饰符+y'
 * - 变量 / 其他表达式 → null（动态键豁免，决策 #6）
 */
function keyOf(node: any): string | null {
	const literal = stringOf(node);
	if (literal !== null) return literal;
	if (node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
		const obj = node.callee.object;
		const prop = node.callee.property;
		if (obj?.type === 'Identifier' && obj.name === 'Key' && prop?.type === 'Identifier') {
			const mod = KEY_MODIFIERS[prop.name];
			const arg = node.arguments[0];
			const ch = arg?.type === 'Literal' && typeof arg.value === 'string' ? arg.value : null;
			if (mod && ch) return mod + ch;
		}
	}
	return null;
}

/** 从 ObjectExpression 提取 description */
function descriptionOf(obj: any): string | null {
	if (obj?.type !== 'ObjectExpression') return null;
	for (const prop of obj.properties) {
		if (prop.type !== 'Property') continue;
		const key = prop.key?.name ?? prop.key?.value;
		if (key === 'description') return staticStringOf(prop.value);
	}
	return null;
}

/** 从 ObjectExpression 提取 name + keys + description */
function extractObject(
	obj: any,
	spreadName?: (node: any) => string | null,
): {
	name: string | null;
	keys: string[] | null;
	description: string | null;
} {
	const result = {
		name: null as string | null,
		keys: null as string[] | null,
		description: null as string | null,
	};
	if (obj?.type !== 'ObjectExpression') return result;
	for (const prop of obj.properties) {
		if (prop.type === 'SpreadElement' && spreadName) {
			result.name = spreadName(prop.argument) ?? result.name;
			continue;
		}
		if (prop.type !== 'Property') continue;
		const key = prop.key?.name ?? prop.key?.value;
		if (key === 'name') result.name = stringOf(prop.value);
		else if (key === 'description') result.description = stringOf(prop.value);
		else if (key === 'keys' && prop.value?.type === 'ArrayExpression') {
			result.keys = prop.value.elements
				.filter((e: any) => e?.type === 'Literal' && typeof e.value === 'string')
				.map((e: any) => e.value as string);
		}
	}
	return result;
}

// ═══════════════════════════════════════════════════
//  扩展名 / 分类提取
// ═══════════════════════════════════════════════════

function extName(rel: string, filePath: string): string {
	const base = basename(filePath, extname(filePath));
	if (base !== 'index') return base;
	const parts = rel.split('/');
	// index.ts → 取所在目录名（跳过通用 src/）
	for (let i = parts.length - 2; i >= 0; i--) {
		if (parts[i] !== 'src') return parts[i];
	}
	return base;
}

// ═══════════════════════════════════════════════════
//  单文件扫描
// ═══════════════════════════════════════════════════

export async function scanFile(
	filePath: string,
	identity?: { rel: string; file: string },
): Promise<ExtensionDoc | null> {
	const code = readFileSync(filePath, 'utf8');
	const ext = extname(filePath);
	const loader =
		ext === '.tsx' ? 'tsx' : ext === '.jsx' ? 'jsx' : ext.endsWith('ts') ? 'ts' : 'js';
	let js: string;
	try {
		js = (
			await transform(code, {
				loader,
				format: 'esm',
				target: 'es2022',
				legalComments: 'inline',
			})
		).code;
	} catch (error) {
		throw new Error(
			`${filePath}: ${loader === 'ts' || loader === 'tsx' ? 'TypeScript' : 'JavaScript'} 转换失败`,
			{ cause: error },
		);
	}
	let ast: any;
	try {
		ast = parse(js, { ecmaVersion: 'latest', sourceType: 'module' });
	} catch (error) {
		throw new Error(`${filePath}: JavaScript 解析失败`, { cause: error });
	}

	const rel = identity?.rel ?? relative(EXT_DIR, filePath);
	const doc: ExtensionDoc = {
		file: identity?.file ?? relative(process.cwd(), filePath),
		category: rel.split('/')[0],
		name: extName(rel, filePath),
		shortcuts: [],
		commands: [],
		tools: [],
		flags: [],
	};

	const bashFactories = new Set<string>();
	walk(ast, (node) => {
		if (
			node.type !== 'ImportDeclaration' ||
			node.source.value !== '@earendil-works/pi-coding-agent'
		)
			return;
		for (const spec of node.specifiers)
			if (spec.type === 'ImportSpecifier' && spec.imported.name === 'createBashTool')
				bashFactories.add(spec.local.name);
	});
	const flagConstants = new Map<string, string>();
	for (const statement of ast.body) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const { id, init } of declaration.declarations) {
			if (
				id.type !== 'Identifier' ||
				(init?.type !== 'Literal' && init?.expressions?.length !== 0)
			)
				continue;
			const value = stringOf(init);
			if (value !== null) flagConstants.set(id.name, value);
		}
	}
	const toolDefinitions = new Map<string, ReturnType<typeof extractObject>>();
	const isBashFactory = (node: any): boolean =>
		node?.type === 'CallExpression' && bashFactories.has(node.callee?.name);
	// 数组常量预扫描：`export const X = [{ description: '…', usage: '…' }, …]`
	// 注册处写作 `description: X[0].description` 时靠它还原（见 staticStringOf）。
	arrayConstants = new Map();
	objectConstants = new Map();
	collectConstants(ast, arrayConstants, objectConstants);
	// 跨文件：`X` 常从同目录模块 import（如 custom-compaction 的 `./commands.js`），
	// 只扫本文件拿不到那些数组，描述会退化成 `—`。
	for (const statement of ast.body) {
		if (statement.type !== 'ImportDeclaration') continue;
		const source = statement.source?.value;
		if (typeof source !== 'string' || !source.startsWith('.')) continue;
		const target = `${filePath.slice(0, filePath.lastIndexOf('/') + 1)}${source.replace(/^\.\//, '').replace(/\.js$/, '.ts')}`;
		if (!existsSync(target)) continue;
		try {
			const imported = (
				await transform(readFileSync(target, 'utf8'), {
					loader: 'ts',
					format: 'esm',
					target: 'es2022',
				})
			).code;
			collectConstants(
				parse(imported, { ecmaVersion: 'latest', sourceType: 'module' }),
				arrayConstants,
				objectConstants,
			);
		} catch {
			// 辅助模块解析失败不阻断文档生成：描述退化为 `—`，但不影响其余条目。
		}
	}
	walk(ast, (node) => {
		if (
			node.type !== 'VariableDeclarator' ||
			node.id?.type !== 'Identifier' ||
			node.init?.type !== 'CallExpression'
		)
			return;
		if (node.init.callee?.name === 'defineTool')
			toolDefinitions.set(node.id.name, extractObject(node.init.arguments[0]));
		else if (isBashFactory(node.init))
			toolDefinitions.set(node.id.name, { name: 'bash', keys: null, description: null });
	});
	walk(ast, (node) => {
		if (node.type !== 'CallExpression') return;
		const callee = node.callee;
		if (callee?.type !== 'MemberExpression') return;
		const obj = callee.object;
		const prop = callee.property;
		if (obj?.type !== 'Identifier' || prop?.type !== 'Identifier') return;
		const method = prop.name;

		if (method === 'registerShortcut') {
			const key = keyOf(node.arguments[0]);
			const desc = descriptionOf(node.arguments[1]);
			// A configurable registration can declare its public default/backup keys next to the call.
			const annotation = /\/\*!\s+@doc-shortcuts\s+([^\r\n*]+?)\s*\*\/\s*$/.exec(
				js.slice(0, node.start),
			);
			const keys = key ? [key] : (annotation?.[1].split(/\s+/) ?? []);
			for (const declared of keys)
				doc.shortcuts.push({ keys: [declared], description: desc ?? '', kind: 'direct' });
		} else if (method === 'registerCommand') {
			const name = stringOf(node.arguments[0]);
			const desc = descriptionOf(node.arguments[1]);
			if (name) doc.commands.push({ name, description: desc ?? '' });
		} else if (method === 'registerFlag') {
			const arg = node.arguments[0];
			const name = arg?.type === 'Identifier' ? flagConstants.get(arg.name) : stringOf(arg);
			const desc = descriptionOf(node.arguments[1]);
			if (name) doc.flags.push({ name, description: desc ?? '' });
		} else if (method === 'registerTool') {
			const arg = node.arguments[0];
			const extracted =
				toolDefinitions.get(arg?.name) ??
				extractObject(arg, (node) =>
					isBashFactory(node) ? 'bash' : (toolDefinitions.get(node?.name)?.name ?? null),
				);
			if (extracted.name)
				doc.tools.push({ name: extracted.name, description: extracted.description ?? '' });
		} else if (method === 'register' && /hub|shortcut/i.test(obj.name)) {
			const extracted = extractObject(node.arguments[0]);
			if (extracted.name && extracted.keys && extracted.keys.length > 0) {
				doc.shortcuts.push({
					keys: extracted.keys,
					description: extracted.description ?? '',
					kind: 'hub',
				});
			}
		}
	});

	const hasAny =
		doc.shortcuts.length > 0 ||
		doc.commands.length > 0 ||
		doc.tools.length > 0 ||
		doc.flags.length > 0;
	return hasAny ? doc : null;
}

// ═══════════════════════════════════════════════════
//  Markdown 生成
// ═══════════════════════════════════════════════════

function fmtKeys(keys: string[]): string {
	return keys.map((k) => `\`${k}\``).join(' ');
}

function render(docs: ExtensionDoc[]): string {
	const lines: string[] = [];
	lines.push(
		'<!-- 自动生成，请勿手改：运行 `npx tsx scripts/extract-extension-docs.ts` 重新生成 -->',
	);
	lines.push('# Extensions Reference');
	lines.push('');
	lines.push('> 本文件由 `scripts/extract-extension-docs.ts` 静态扫描扩展注册代码自动生成。');
	lines.push(
		'> 快捷键体系（leader-key 子键分发）见 [docs/adr/0015-shortcut-hub-architecture.md](adr/0015-shortcut-hub-architecture.md)。',
	);
	lines.push('');

	// 按分类分组
	const byCategory = new Map<string, ExtensionDoc[]>();
	for (const doc of docs) {
		const list = byCategory.get(doc.category) ?? [];
		list.push(doc);
		byCategory.set(doc.category, list);
	}

	for (const [category, list] of [...byCategory.entries()].sort()) {
		const label = CATEGORY_LABELS[category] ?? category;
		lines.push(`## ${category}/ — ${label}`);
		lines.push('');

		for (const doc of list.sort((a, b) => a.name.localeCompare(b.name))) {
			lines.push(`### ${doc.name}`);
			lines.push('');
			lines.push(`路径: \`${doc.file}\``);
			lines.push('');

			if (doc.shortcuts.length > 0) {
				lines.push('**快捷键**');
				lines.push('');
				for (const s of doc.shortcuts) {
					const kind = s.kind === 'hub' ? '（子键）' : '（降级键）';
					const desc = s.description || '—';
					lines.push(`- ${fmtKeys(s.keys)} ${kind} — ${desc}`);
				}
				lines.push('');
			}

			if (doc.commands.length > 0) {
				lines.push('**命令**');
				lines.push('');
				for (const c of doc.commands) {
					lines.push(`- \`/${c.name}\` — ${c.description || '—'}`);
				}
				lines.push('');
			}

			if (doc.tools.length > 0) {
				lines.push('**工具**');
				lines.push('');
				for (const t of doc.tools) {
					lines.push(`- \`${t.name}\` — ${t.description || '—'}`);
				}
				lines.push('');
			}

			if (doc.flags.length > 0) {
				lines.push('**Flags**');
				lines.push('');
				for (const f of doc.flags) {
					lines.push(`- \`${f.name}\` — ${f.description || '—'}`);
				}
				lines.push('');
			}
		}
	}

	return lines.join('\n');
}

// ═══════════════════════════════════════════════════
//  main
// ═══════════════════════════════════════════════════

async function main(): Promise<void> {
	const files = collectSourceFiles(EXT_DIR);
	const docs: ExtensionDoc[] = [];
	for (const f of files) {
		const doc = await scanFile(f);
		if (doc) docs.push(doc);
	}
	// vendored 上游入口：注册在 `upstream/` 内、条目归到外层插件单元（见 VENDORED_ENTRY_FILES）
	for (const { unit, entry } of VENDORED_ENTRY_FILES) {
		const abs = join(process.cwd(), entry);
		if (!existsSync(abs)) continue;
		const doc = await scanFile(abs, {
			rel: relative(EXT_DIR, join(process.cwd(), unit)),
			file: unit,
		});
		if (doc) docs.push(doc);
	}
	docs.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));

	const md = render(docs);
	mkdirSync(join(process.cwd(), 'docs'), { recursive: true });
	// 生成后立即用仓库 prettier 配置格式化：否则按文档跑一次生成就会打红 CI 的 format job。
	const prettierConfig = await resolveConfig(OUT_FILE);
	const formatted = await formatWithPrettier(md, { ...prettierConfig, parser: 'markdown' });
	writeFileSync(OUT_FILE, formatted);
	console.log(`Generated ${OUT_FILE}: ${docs.length} extensions, ${files.length} files scanned`);
}

// 仅在作为 CLI 直接执行时生成文档；被 check-plugin-readme 导入时不产生副作用。
if (process.argv[1]?.endsWith('extract-extension-docs.ts')) void main();
