/**
 * 内置默认值：基线策略、缓存白名单、凭据读拒绝、内置域名白名单。
 *
 * 这些是「新会话默认策略」的实体（ADR-0163 D6）。白名单只涵盖**缓存与临时**目录；
 * 不得出现 `$HOME`、`~`、`.`，也不得把凭据路径的祖先放进白名单。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { canonicalize } from './paths.js';

/** 默认放行的域名：装包与拉代码所需的最小集合，其余一律默认拒绝。 */
export const BUILTIN_ALLOWED_DOMAINS = [
	'registry.npmjs.org',
	'npmjs.org',
	'*.npmjs.org',
	'registry.yarnpkg.com',
	'pypi.org',
	'*.pypi.org',
	'files.pythonhosted.org',
	'github.com',
	'*.github.com',
	'api.github.com',
	'codeload.github.com',
	'raw.githubusercontent.com',
	'objects.githubusercontent.com',
];

/**
 * 缓存与临时目录白名单（可写）。
 *
 * 为什么必须有：cwd-only 写会让 `npm install` / `cargo` / `uv` 等一切构建缓存失败，
 * 策略随之被用户整体绕过（ADR-0163 D6 的验收要求「`npm install` 能成功」）。
 */
export function cacheWritePaths(home: string = homedir(), tmpDir?: string): string[] {
	const tmp = tmpDir ?? process.env.TMPDIR ?? '/tmp';
	return [
		join(home, '.cache'),
		join(home, '.npm'),
		join(home, '.pnpm-store'),
		join(home, '.local', 'share', 'pnpm'),
		join(home, '.bun', 'install', 'cache'),
		join(home, '.gradle', 'caches'),
		join(home, '.m2', 'repository'),
		join(home, '.cargo', 'registry'),
		join(home, '.rustup'),
		join(home, 'Library', 'Caches'),
		'/tmp',
		'/private/tmp',
		tmp,
	];
}

/**
 * 凭据路径：**读也拒绝**（ADR-0163 D6）。
 *
 * 读凭证即泄露，不存在「安全的读 `.env`」；这些路径是提示注入后外传的主要窃取面。
 */
export function credentialReadDeny(home: string = homedir()): string[] {
	return [
		join(home, '.ssh'),
		join(home, '.aws'),
		join(home, '.gnupg'),
		join(home, '.netrc'),
		join(home, '.pgpass'),
		join(home, '.npmrc'),
		join(home, '.git-credentials'),
		join(home, '.docker', 'config.json'),
		join(home, '.kube'),
		join(home, '.config', 'gh'),
		join(home, '.config', 'gcloud'),
		join(home, '.config', 'rclone'),
		join(home, '.cargo', 'credentials.toml'),
		join(home, '.claude', '.credentials.json'),
		join(home, '.claude.json'),
		join(home, '.codex', 'auth.json'),
		// pi 自己的认证与信任存储：模型可读就等于可把令牌带去网络侧
		join(home, '.pi', 'agent', 'auth.json'),
		join(home, '.pi', 'agent', 'trust.json'),
	];
}

/**
 * 内置硬 deny（ADR-0163 D7）：不可配置、加白无效、命中不弹确认。
 *
 * 为什么是这三条：`.git/hooks` 与 `.git/config` 是「现在没后果、下次 git 命令才执行」的
 * 提权跳板（hooks / core.hooksPath / fsmonitor）；`.env*` 是凭据。`node_modules` 刻意**不** deny，
 * 否则装包即废。
 *
 * 锚定在 cwd 根：`.git/hooks` / `.git/config` / `.env` 是**字面路径**，任何平台的内核都认得；
 * `.env.*` 含通配，Linux 侧后端会按「跳过 glob」丢弃它（`getFsWriteConfig` + `containsGlobChars`），
 * 所以 Linux 上除锚点根的 `.env` 外，`.env.local` 这类变体只由应用层守卫拦（README「已知边界」有登记）。
 * 保留它是因为 macOS 的 SBPL 支持 glob，能让根级变体也进内核。
 */
export const BUILTIN_HARD_DENY_ANCHORED = ['.git/hooks', '.git/config', '.env', '.env.*'];

/**
 * 需要**任意深度**生效的硬 deny，写法是锚点下的深度通配（`**` + 一个目录分隔符）。
 *
 * 为什么不复用锚定字面路径：`packages/app/.env` 与 `<anchor>/.env` 一样是凭据，D7 的理由与
 * 文件在第几层子目录无关。`.git` 那两条不列在这里 —— `@anthropic-ai/sandbox-runtime` 自己就把
 * 深度通配的 `.git` hooks 与 config 写进 mandatory deny（macOS 走 SBPL regex，Linux 用 ripgrep
 * 在 cwd 内按 `mandatoryDenySearchDepth` 扫），而 `.env` 不在上游的 DANGEROUS_FILES 里。
 *
 * 已知代价（README「已知边界」有登记）：Linux 侧后端会丢弃带通配符的 deny 条目（bwrap 只能
 * bind 具体路径），所以这条在 Linux 上只由应用层守卫兑现，经 bash 的写不受它约束。
 */
export const BUILTIN_HARD_DENY_ANY_DEPTH = ['**/.env*'];

/** 配置文件的合法键（未知键必须报出来，见 ADR-0163「背景·依赖库行为事实」）。 */
export const KNOWN_KEYS = {
	root: ['enabled', 'network', 'filesystem', 'cwdOverrides'],
	network: ['mode', 'allowedDomains', 'deniedDomains'],
	filesystem: ['denyRead', 'allowRead', 'allowWrite', 'denyWrite'],
} as const;

/**
 * carderne fork 特有、本仓 0.0.26 **不存在**的键。
 *
 * `@anthropic-ai/sandbox-runtime` 的 zod schema 是 `strip`：未知键被静默丢弃，用户会以为
 * 配上了。这里显式报错并指向 ADR，避免「无声越权」。
 */
export const FORK_ONLY_KEYS = {
	'network.disabled': '用 network.mode = "off" 表达全禁（ADR-0163 D2）',
} satisfies Record<string, string>;

/** 查 fork-only 键的说明。用查表函数而非直接下标：字面量键类型不外泄。 */
export function forkOnlyHint(fullKey: string): string | undefined {
	return (FORK_ONLY_KEYS as Record<string, string | undefined>)[fullKey];
}

/**
 * 启动目录过宽时拒绝启用：`/` 与 `$HOME` 无法作为放权锚点（ADR-0163 D5）。
 *
 * 两侧都走 `canonicalize`：调用方给的是 `canonicalize(cwd)` 与**原始** `process.env.HOME`，
 * 尾斜杠（`HOME=/Users/x/`）或 home 被符号链接时直接字符串比较会不相等，这条 fail-closed
 * 门禁就静默失效——于是整个 home 变成写白名单（denyWrite 只有 `.git/*` 与 `.env*`）。
 */
export function isTooWideCwd(cwd: string, home: string = homedir()): boolean {
	if (!cwd || !home) return false;
	const anchor = canonicalize(cwd);
	return anchor === canonicalize('/') || anchor === canonicalize(home);
}
