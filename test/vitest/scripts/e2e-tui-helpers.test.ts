import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function run(body: string, ...args: string[]) {
	const result = spawnSync(
		'bash',
		[
			'-eu',
			'-o',
			'pipefail',
			'-c',
			`source test/e2e/helpers/tui-functions.sh\n${body}`,
			'_',
			...args,
		],
		{ cwd: root, encoding: 'utf8' },
	);
	if (result.error) throw result.error;
	return result;
}

it('copies the ci-watch source package without a built dist', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'e2e-tui-copy-'));
	try {
		const source = 'extensions/verification/ci-watch';
		const pkg = join(fixture, source);
		mkdirSync(pkg, { recursive: true });
		for (const part of ['package.json', 'src']) {
			cpSync(join(root, source, part), join(pkg, part), { recursive: true });
		}
		mkdirSync(join(pkg, 'node_modules'));
		const result = run(
			`ROOT_DIR="$1"
			tui_copy_extensions "$1/sandbox" ci-watch
			test -f "$1/sandbox/ci-watch/package.json"
			test -f "$1/sandbox/ci-watch/src/index.ts"
			test ! -e "$1/sandbox/ci-watch/node_modules"
			mkdir "$1/extensions/verification/ci-watch/dist"
			tui_copy_extensions "$1/with-dist" ci-watch
			test -f "$1/with-dist/ci-watch/src/index.ts"
			test ! -e "$1/with-dist/ci-watch/dist"`,
			fixture,
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

it.each([
	['[Extensions]\n  demo.plus.ts, mock-llm\n', 0],
	['[Extensions]\n  mock-llm, demo.plus\n', 0],
	['[Extensions]\n  demoXplus, mock-llm\n', 1],
	['[Skills]\n  demo.plus\n[Extensions]\n  mock-llm\n', 1],
])('matches literal extension names only in the startup list: %j', (text, status) => {
	const result = run('tui_assert_extension_loaded demo.plus <(printf "%s" "$1")', text);
	expect(result.status, result.stdout + result.stderr).toBe(status);
});

it('preserves diagnostics when the visible text cannot be read', () => {
	const result = run('tui_assert_extension_loaded demo /dev/null/missing');
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('/dev/null/missing');
});
