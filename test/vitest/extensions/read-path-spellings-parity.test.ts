/**
 * 两份「pi 路径拼写变体」实现的一致性护栏。
 *
 * `extensions/security/sandbox/policy/paths.ts` 的 `readPathSpellings`（读守卫逐拼写判 denyRead）
 * 与 `extensions/auto/spin-guard/index.ts` 的 `readPathCandidates`（文件身份识别）各自镜像宿主的
 * `path-utils.js` `readCandidates` / `spellings`。两者是同一算法的两份副本，必须产出同一组绝对
 * 路径：宿主调整变体形态或顺序时改漏一份，会静默产生 denyRead 绕过或文件证据丢失。
 *
 * 三层断言：两份镜像彼此一致，且都等于宿主 1.12 的 `readCandidates` 真值——只比镜像互比时，
 * 宿主换代后两份一起漂移、测试仍绿，守卫会静默失去覆盖。
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({
		trace: vi.fn(),
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	}),
}));

import { readPathCandidates } from '../../../extensions/auto/spin-guard/index.js';
import {
	readPathSpellings,
	toAbsolute,
} from '../../../extensions/security/sandbox/policy/paths.js';

const CWD = '/tmp/parity/cwd';
const HOME = '/tmp/parity/home';

/** sandbox 侧：拼写 → 绝对路径，按首次出现去重（对齐 spin-guard 的去重语义）。 */
function sandboxCandidates(input: string): string[] {
	const out: string[] = [];
	for (const spelling of readPathSpellings(input)) {
		const absolute = toAbsolute(spelling, CWD, HOME);
		if (!out.includes(absolute)) out.push(absolute);
	}
	return out;
}

/** spin-guard 侧：它自己先解 `file://`（`decodeFileUrl`），这里按同一口径喂解码后的路径。 */
function spinGuardCandidates(input: string): string[] {
	const path = input.startsWith('file://') ? fileURLToPath(input) : input;
	return readPathCandidates(path, CWD);
}

/** 宿主真值：`exports` 拦住包名深导入（`ERR_PACKAGE_PATH_NOT_EXPORTED`），改按文件路径 import。 */
const HOST_PATH_UTILS = new URL(
	'../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js',
	import.meta.url,
).href;

async function hostCandidates(input: string): Promise<string[]> {
	const mod = (await import(/* @vite-ignore */ HOST_PATH_UTILS)) as {
		readCandidates: (path: string, cwd: string) => Array<{ absolutePath: string }>;
	};
	return mod.readCandidates(input, CWD).map((candidate) => candidate.absolutePath);
}

const CASES: Array<[name: string, input: string]> = [
	['普通路径', join(CWD, 'notes', 'plain.txt')],
	['前导 @（pi 1.11 起是路径的一部分）', join(CWD, '@types', 'global.d.ts')],
	['AM/PM 窄不间断空格（U+202F）', join(CWD, 'Shot 1\u202FAM.txt')],
	['AM/PM 普通空格（宿主回退成 U+202F）', join(CWD, 'Shot 1 AM.txt')],
	['全角空格（U+3000）文件名', join(CWD, '报告\u3000终稿.txt')],
	['NFD 分解重音', join(CWD, 'Cafe\u0301.txt')],
	['NFC 组合重音', join(CWD, 'Caf\u00e9.txt')],
	['弯撇号', join(CWD, 'Capture d\u2019\u00e9cran.txt')],
	['直撇号', join(CWD, "Capture d'écran.txt")],
];

describe('sandbox 读守卫与 spin-guard 的路径拼写必须同口径', () => {
	for (const [name, input] of CASES) {
		it(name, async () => {
			expect(sandboxCandidates(input)).toEqual(readPathCandidates(input, CWD));
			expect(sandboxCandidates(input)).toEqual(spinGuardCandidates(input));
			expect(readPathCandidates(input, CWD)).toEqual(await hostCandidates(input));
		});
	}

	it('file:// URL（sandbox 自己解码，spin-guard 由 decodeFileUrl 解码）', async () => {
		for (const file of [
			join(CWD, 'Shot 1 AM.txt'),
			join(CWD, '报告\u3000终稿.txt'),
			join(CWD, '@types', 'global.d.ts'),
		]) {
			const url = pathToFileURL(file).href;
			expect(sandboxCandidates(url)).toEqual(spinGuardCandidates(url));
			expect(sandboxCandidates(url)).toEqual(await hostCandidates(url));
		}
	});
});
