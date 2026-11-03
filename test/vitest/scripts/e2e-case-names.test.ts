/**
 * e2e `test_it` 用例名不得含 `|`
 *
 * 背景：`run-e2e.sh` 把用例名与 body 拼成一个字符串再拆：
 *   TEST_CASES+=("$name|$body")   →   name="${case_entry%%|*}"; body="${case_entry#*|}"
 * 名字里带 `|` 时，拆分点在**名字中间**，body 从名字后半段开始 → 执行
 * `gate:on）: command not found` 之类的伪命令并让 `$VAR` 未绑定，用例恒失败
 * （实测 permission-gate 002 就是这么红的）。runner 里已有运行时 fail-fast，
 * 本门禁（`npm test` 阶段）把同样的错误挡在跑 e2e 之前。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const E2E_ROOT = join(REPO_ROOT, 'test', 'e2e');

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			walk(full, out);
		} else if (full.endsWith('.sh') || full.endsWith('.exp')) {
			out.push(full);
		}
	}
	return out;
}

interface Hit {
	file: string;
	line: number;
	name: string;
}

function findPipedCaseNames(): Hit[] {
	const hits: Hit[] = [];
	for (const file of walk(E2E_ROOT)) {
		const text = readFileSync(file, 'utf8');
		text.split('\n').forEach((line, index) => {
			const match = /^\s*test_it\s+"([^"]*)"/.exec(line);
			if (match && match[1].includes('|')) {
				hits.push({ file: relative(REPO_ROOT, file), line: index + 1, name: match[1] });
			}
		});
	}
	return hits;
}

describe('e2e 用例名', () => {
	it("不得包含 '|'（runner 用它分隔 name/body）", () => {
		const hits = findPipedCaseNames();
		expect(
			hits.map((h) => `${h.file}:${h.line} → ${h.name}`),
			'用例名含 | 会让 body 从名字后半段开始，用例恒失败',
		).toEqual([]);
	});
});
