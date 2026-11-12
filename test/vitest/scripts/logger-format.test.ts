/**
 * pi-logger 的 `%` 占位符白名单门禁。
 *
 * 事故背景：`log.info('... prob=%.2f threshold=%.2f ms=%d tokens=%s', ...)` 里的
 * `%.2f` 不被支持（只支持 %s/%d/%j/%o/%O/%%），于是占位符原样落进日志、
 * 后续参数整体错位——
 *   `endorsement PASS typesafe/jev-latest prob=%.2f threshold=%.2f ms=0.92 tokens=0.8`
 * 其中 `ms=0.92` 其实是概率、`tokens=0.8` 其实是阈值。分数读不出来，
 * 排查时会把 0.92 当耗时。
 *
 * 小数必须先 toFixed 再当 %s 传。本测试扫描 extensions/ 下所有日志调用，拦截这类写法。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');
const EXT_DIR = join(ROOT, 'extensions');
const ALLOWED = new Set(['s', 'd', 'j', 'o', 'O', '%']);
/** `log.info(` / `log.error(` … 之后的这段窗口里可能放着格式化字符串 */
const LOG_CALL = /\blog\.(trace|debug|info|warn|error)\s*\(/;

/** 返回该文件里所有不支持的占位符（含行号） */
export function findBadLogSpecifiers(source: string): string[] {
	const found: string[] = [];
	const lines = source.split('\n');
	lines.forEach((line, i) => {
		if (!LOG_CALL.test(line)) return;
		// 格式化串通常就在本行或紧随其后几行（多行拼接时）
		const window = [line, ...lines.slice(i + 1, i + 12)].join('\n');
		// 用 `%(.)` 而不是 `%([^%])`：后者在 `%%` 上会在**第二个** % 处匹配到
		// 后面的字符（如 `%%'` → 误报 `%'`），把合法转义判成违例。
		for (const m of window.matchAll(/%(.)/g)) {
			const ch = m[1] ?? '';
			if (ch === '%' || ALLOWED.has(ch)) continue;
			// 只有「像占位符」的才判违例：`% `、`%）`、`100%` 这类是自然语言里的百分号
			if (!/[.\dA-Za-z]/.test(ch)) continue;
			found.push(`第 ${i + 1} 行附近: %${ch}`);
		}
	});
	return found;
}

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === 'dist') continue;
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (p.endsWith('.ts')) out.push(p);
	}
	return out;
}

describe('日志占位符白名单（%.2f 事故回归）', () => {
	it('能识别出 %.2f / %f / %x 这类不支持的写法', () => {
		expect(findBadLogSpecifiers("log.info('prob=%.2f', 0.9)")).toEqual(['第 1 行附近: %.']);
		expect(findBadLogSpecifiers("log.warn('x %f', 1)")).toEqual(['第 1 行附近: %f']);
		expect(findBadLogSpecifiers("log.info('a %s b %d c %j d %%', 1, 2, 3)")).toEqual([]);
	});

	it('extensions/ 下所有日志调用只使用受支持的占位符', () => {
		const violations: string[] = [];
		for (const file of walk(EXT_DIR)) {
			const bad = findBadLogSpecifiers(readFileSync(file, 'utf8'));
			for (const b of bad) violations.push(`${relative(ROOT, file)} ${b}`);
		}
		expect(violations).toEqual([]);
	});
});
