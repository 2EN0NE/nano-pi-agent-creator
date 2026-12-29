/**
 * sandbox — `/sandbox` 视图与状态文案（T08，headless）
 *
 * 视图只报「实际解析到的值」：后端名、档位、锚点、每条规则的来源层级。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { resolveTrustInfo } = await import('../../../extensions/security/sandbox/index.js');
const { buildSandboxViewModel, viewModelToLines } =
	await import('../../../extensions/security/sandbox/ui/view-model.js');
const { statusText } = await import('../../../extensions/security/sandbox/policy/activation.js');

/** 与 `/sandbox` 的生产路径同源（`showStatus` 也是这两步），不再包一层只给测试用的导出。 */
function formatSandboxReport(
	activation: Parameters<typeof buildSandboxViewModel>[0]['activation'],
	policy: Parameters<typeof buildSandboxViewModel>[0]['policy'],
	backend: string,
	trust?: Parameters<typeof buildSandboxViewModel>[0]['trust'],
): string[] {
	return viewModelToLines(buildSandboxViewModel({ activation, policy, backend, trust }));
}

const policy = {
	enabled: true,
	anchor: '/work/proj',
	network: {
		mode: 'allowlist' as const,
		allowedDomains: ['registry.npmjs.org'],
		deniedDomains: ['evil.test'],
	},
	filesystem: {
		denyRead: ['/home/u/.ssh'],
		allowRead: [],
		allowWrite: ['/work/proj', '/home/u/.cache'],
		denyWrite: ['/work/proj/.git/hooks'],
	},
	warnings: ['测试告警：未知键 foo'],
	sources: [
		{
			key: 'filesystem.allowWrite',
			file: '/work/proj/.pi/extensions-data/sandbox/config.json',
			level: 'cwd',
			value: '/work/proj',
		},
		{
			key: 'filesystem.denyWrite',
			file: 'default',
			level: '内置硬 deny（不可配置）',
			value: '.git/hooks',
		},
	],
};

describe('/sandbox 视图', () => {
	it('启用态：后端、档位、锚点、来源层级都在', () => {
		const lines = formatSandboxReport({ state: 'active' }, policy, 'macos-seatbelt', {
			trusted: true,
			source: '已信任（trust.json 记录或本会话确认）',
		}).join('\n');
		expect(lines).toContain('后端：macos-seatbelt');
		expect(lines).toContain('网络档位：allowlist');
		expect(lines).toContain('锚点（cwd）：/work/proj');
		expect(lines).toContain('cwd');
		expect(lines).toContain('内置硬 deny');
		expect(lines).toContain('信任：已信任');
		expect(lines).toContain('测试告警');
	});

	it('失败态：原因必须可见', () => {
		const lines = formatSandboxReport(
			{ state: 'failed', reason: '启动目录过宽' },
			undefined,
			'macos-seatbelt',
		);
		expect(lines.join('\n')).toContain('启动目录过宽');
	});

	it('状态栏文案：active 用 拦:N，failed 用 拒:N 区分 fail-closed 连带拒绝', () => {
		expect(statusText({ state: 'active' }, 'macos-seatbelt', 2)).toBe(
			'|沙箱:macos-seatbelt 拦:2',
		);
		expect(statusText({ state: 'failed', reason: 'boom' }, 'macos-seatbelt', 2)).toBe(
			'|沙箱:失败 拒:2',
		);
		expect(statusText({ state: 'failed', reason: 'boom' }, 'macos-seatbelt', 0)).toBe(
			'|沙箱:失败',
		);
	});

	it('状态栏文案以半角 | 开头（三态各一条）', () => {
		for (const activation of [
			{ state: 'active' } as const,
			{ state: 'failed', reason: 'x' } as const,
			{ state: 'disabled', reason: 'x' } as const,
		]) {
			expect(statusText(activation, 'macos-seatbelt').startsWith('|')).toBe(true);
		}
	});

	it('未信任时明确说明策略不加载', () => {
		const info = resolveTrustInfo('/work/proj', false);
		expect(info.trusted).toBe(false);
		expect(info.source).toContain('不加载');
	});

	it('自动信任来源可标注（弱依赖桥，拉取式）', () => {
		(globalThis as Record<string, unknown>).__trustGithubRepos = {
			// 拉取式：消费方按 cwd 问，生产方按 cwd 答（不写共享的 lastDecision）。
			decisionFor: (cwd: string) =>
				cwd === '/work/proj'
					? {
							trusted: true,
							// 桥里是脱敏后的 `owner/repo`，不是 remote 原文（上游已剥掉令牌）。
							origins: ['acme/repo'],
							at: 1700000000000,
						}
					: undefined,
		};
		try {
			const info = resolveTrustInfo('/work/proj', true);
			expect(info.source).toContain('自动信任');
			expect(info.source).toContain('acme/repo');
			expect(info.decidedAt).toBe(1700000000000);
			// 别的目录没有判定 → 只报「已信任」，不猜来源。
			expect(resolveTrustInfo('/work/other', true).source).not.toContain('自动信任');
		} finally {
			delete (globalThis as Record<string, unknown>).__trustGithubRepos;
		}
	});
});
