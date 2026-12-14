/**
 * trust-github-repos — 弱依赖桥的两条契约
 *
 * 1. 脱敏：桥里只放 `owner/repo`，不放 `git remote get-url` 的原文（原文常带 PAT，而消费方
 *    `/sandbox` 会把它拼进面板文本与 `log.info`）。ADR-0163 D10 要求自动信任来源可审计。
 * 2. 拉取式：桥面是 `decisionFor(cwd)`（只读、按目录），不是「生产方写一份共享状态、消费方读
 *    一次」——AGENTS.md「开发Pi插件补充信息」第 18 条：反序时后者会静默丢标注。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { default: trustExtension, TRUST_AUTO_BRIDGE } =
	await import('../../../extensions/security/trust-github-repos/index.js');

interface Decision {
	cwd: string;
	trusted: boolean;
	origins: string[];
	at: number;
}

interface Bridge {
	decisionFor: (cwd: string) => Decision | undefined;
}

function bridge(): Bridge {
	return (globalThis as Record<string, unknown>)[TRUST_AUTO_BRIDGE] as Bridge;
}

function createPi(stdout: string) {
	const handlers = new Map<string, (event: unknown) => Promise<unknown>>();
	const api = {
		on: (event: string, handler: (payload: unknown) => Promise<unknown>) =>
			handlers.set(event, handler),
		exec: async () => ({ code: 0, stdout, stderr: '' }),
	};
	trustExtension(api as never);
	return handlers;
}

afterEach(() => {
	delete (globalThis as Record<string, unknown>)[TRUST_AUTO_BRIDGE];
});

describe('自动信任判定的桥', () => {
	it('受信 owner：判定为 yes，且桥里只有 owner/repo（没有内嵌令牌）', async () => {
		const handlers = createPi('https://ghp_secrettoken@github.com/earendil-works/pi.git\n');
		const result = await handlers.get('project_trust')!({
			type: 'project_trust',
			cwd: '/work/x',
		});

		expect(result).toMatchObject({ trusted: 'yes', remember: true });
		const decision = bridge().decisionFor('/work/x');
		expect(decision?.origins).toEqual(['earendil-works/pi']);
		expect(JSON.stringify(decision)).not.toContain('ghp_secrettoken');
		// 拉取式：读不消费，再拉一次仍拿得到（否则第二次 `/sandbox` 就丢标注）。
		expect(bridge().decisionFor('/work/x')?.trusted).toBe(true);
		// 按目录隔离：别的目录不会被误标成「自动信任」。
		expect(bridge().decisionFor('/work/y')).toBeUndefined();
	});

	it('非受信 owner：判定 undecided，桥里同样不留 remote 原文', async () => {
		const handlers = createPi('https://token@github.com/someone-else/repo.git\n');
		const result = await handlers.get('project_trust')!({
			type: 'project_trust',
			cwd: '/work/x',
		});

		expect(result).toMatchObject({ trusted: 'undecided' });
		const decision = bridge().decisionFor('/work/x');
		expect(JSON.stringify(decision)).not.toContain('token@');
		expect(decision?.trusted).toBe(false);
	});
});
