/**
 * scripts/lib/package-manager.ts — npm 包依赖管理模块
 *
 * 职责：
 *   1. 扫描目标目录和源码目录的 @zenone/* 本地包
 *   2. 管理 root package.json 的 @zenone/* 依赖（增/删）
 *   3. 执行 npm install（root 级和 per-extension 级）
 *
 * 不输出日志——所有结果通过返回值传递，调用者决定如何呈现。
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	type Dirent,
} from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { execSync, exec } from 'node:child_process';
import { promisify } from 'node:util';

import { isNpmPackageDir } from './utils.js';

// ============================================================================
// Types
// ============================================================================

export interface NpmInstallResult {
	path: string;
	success: boolean;
	output: string;
}

export interface RootDependencyChange {
	added: number;
	removed: number;
	/** 当前 package.json 中的 @zenone/* 依赖总数 */
	total: number;
}

export interface ExtensionInstallSummary {
	count: number;
	skipped: number;
	failed: number;
	results: NpmInstallResult[];
}

export interface LinkReconcileSummary {
	/** 被删除的死链数（指向已消失目标的符号链接） */
	removedDead: number;
	/** 新建或改正的链接数 */
	repaired: number;
	/** 同名实体目录（非符号链接）——不擅自处理，交给 npm install */
	skippedNonLink: number;
}

export interface PackageManagerOptions {
	/** 目标根目录（如 ~/.pi/agent/ 或 ./.pi/） */
	targetDir: string;
	/** 源码项目根目录（用于扫描未同步的 @zenone/* 包） */
	projectRoot: string;
	/** 模拟模式 —— 不实际写入或安装 */
	dryRun?: boolean;
}

// ============================================================================
// ResolvedResource 类型（与 sync-to-local-pi.ts 保持一致）
// ============================================================================

export interface ResolvedResource {
	type: string;
	name: string;
	sourcePath: string;
	targetPath: string;
	isDirectory: boolean;
}

// ============================================================================
// PackageManager
// ============================================================================

export class PackageManager {
	private readonly targetDir: string;
	private readonly projectRoot: string;
	private readonly dryRun: boolean;

	constructor(opts: PackageManagerOptions) {
		this.targetDir = opts.targetDir;
		this.projectRoot = opts.projectRoot;
		this.dryRun = opts.dryRun ?? false;
	}

	// ── 包扫描 ──────────────────────────────────────────────────

	/**
	 * 扫描目标目录（已同步的扩展）和源码目录（项目中的扩展），
	 * 收集所有 @zenone/* 本地包。
	 *
	 * 目标目录中的包使用相对路径（./extensions/<name>），
	 * 源码目录中找不到的包使用绝对路径（确保 npm 解析可用）。
	 *
	 * 目标目录的包优先（保留相对路径）。
	 */
	scanLocalPackages(): Map<string, string> {
		const packages = new Map<string, string>();

		// 1. 扫目标目录的 extensions/ 下已同步的包
		const extDir = join(this.targetDir, 'extensions');
		if (existsSync(extDir)) {
			let entries: Dirent[];
			try {
				entries = readdirSync(extDir, { withFileTypes: true });
			} catch {
				entries = [];
			}

			for (const entry of entries) {
				if (entry.name.startsWith('.')) continue;
				if (entry.name === 'node_modules') continue;
				if (!entry.isDirectory()) continue;

				const pkgPath = join(extDir, entry.name, 'package.json');
				if (!existsSync(pkgPath)) continue;

				try {
					const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
					if (
						pkg.name &&
						typeof pkg.name === 'string' &&
						pkg.name.startsWith('@zenone/')
					) {
						packages.set(pkg.name, `./extensions/${entry.name}`);
					}
				} catch {
					// 跳过无效 package.json
				}
			}
		}

		// 2. 扫源码目录中未被目标覆盖的包
		const sourceExtDir = join(this.projectRoot, 'extensions');
		if (existsSync(sourceExtDir)) {
			const sourcePackages = this._findZenonePackages(sourceExtDir);
			for (const [name, absPath] of sourcePackages) {
				if (!packages.has(name)) {
					packages.set(name, absPath);
				}
			}
		}

		return packages;
	}

	/**
	 * 根据扫描结果写入/更新 root package.json 中的 @zenone/* 依赖。
	 *
	 * - 移除目标中不再存在的 @zenone/* 条目
	 * - 添加新的 @zenone/* 条目
	 * - 保留非 @zenone/* 的依赖（如用户手动添加的）
	 *
	 * @returns 变更统计
	 */
	writeRootPackageJson(localPackages: Map<string, string>): RootDependencyChange {
		const rootPkgPath = join(this.targetDir, 'package.json');
		let rootPkg: Record<string, unknown> = {};
		if (existsSync(rootPkgPath)) {
			try {
				rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
			} catch {
				rootPkg = {};
			}
		}

		rootPkg.private = true;
		rootPkg.type = 'module';
		if (!rootPkg.dependencies) {
			rootPkg.dependencies = {} as Record<string, string>;
		}
		const deps = rootPkg.dependencies as Record<string, string>;

		let packagesAdded = 0;
		let packagesRemoved = 0;

		// Phase 1: 移除已不存在的 @zenone/* 条目
		for (const depName of Object.keys(deps)) {
			if (depName.startsWith('@zenone/') && !localPackages.has(depName)) {
				delete deps[depName];
				packagesRemoved++;
			}
		}

		// Phase 2: 添加新增的 @zenone/* 条目
		for (const [name, relPath] of localPackages) {
			if (deps[name] !== relPath) {
				deps[name] = relPath;
				packagesAdded++;
			}
		}

		if ((packagesAdded > 0 || packagesRemoved > 0) && !this.dryRun) {
			mkdirSync(this.targetDir, { recursive: true });
			writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + '\n', 'utf8');
		}

		return {
			added: packagesAdded,
			removed: packagesRemoved,
			total: localPackages.size,
		};
	}

	// ── npm install ──────────────────────────────────────────────

	/**
	 * 在目标根目录执行 npm install。
	 * 如果 node_modules 已是最新（不早于 package.json/package-lock.json）则跳过。
	 *
	 * @param force 强制安装（跳过缓存的 node_modules 检查）
	 */
	installRoot(force?: boolean): Promise<NpmInstallResult> {
		if (!force && this.dryRun) {
			return Promise.resolve({
				path: this.targetDir,
				success: true,
				output: '[dry-run] npm install would run here',
			});
		}

		if (!force && this._shouldSkipNpmInstall(this.targetDir)) {
			return Promise.resolve({
				path: this.targetDir,
				success: true,
				output: 'node_modules up-to-date, skipped',
			});
		}

		return this._runNpmInstall(this.targetDir);
	}

	/**
	 * 为指定扩展列表执行 per-extension npm install。
	 *
	 * 仅当扩展 dependencies 里存在「非 @zenone/*」的第三方 npm 包时才安装。
	 * @zenone/* 本地包由 root node_modules 统一解析（scanLocalPackages 注册 +
	 * installRoot 递归安装），devDependencies 是源码开发工具（运行时不需要），
	 * 两者均不触发本地 install。
	 *
	 * 自动跳过：
	 *   - npm 风格扩展（有 pi.extensions，其依赖由 root node_modules 解析）
	 *   - dependencies 里没有第三方包的目录
	 *   - node_modules 已是最新的目录
	 */
	async installExtensions(resources: ResolvedResource[]): Promise<ExtensionInstallSummary> {
		const tasks: Array<{ path: string; name: string }> = [];

		for (const resource of resources) {
			const checkPath = resource.isDirectory
				? resource.targetPath
				: dirname(resource.targetPath);

			// npm 风格扩展的依赖由 root node_modules 解析，跳过本地 install
			if (resource.isDirectory && isNpmPackageDir(checkPath)) {
				continue;
			}

			if (this._hasThirdPartyDependencies(checkPath)) {
				if (this._shouldSkipNpmInstall(checkPath)) {
					continue;
				}
				tasks.push({ path: checkPath, name: resource.name });
			}
		}

		if (this.dryRun) {
			return {
				count: 0,
				skipped: tasks.length,
				failed: 0,
				results: tasks.map((t) => ({
					path: t.path,
					success: true,
					output: '[dry-run] npm install would run here',
				})),
			};
		}

		const results: NpmInstallResult[] = [];
		for (const task of tasks) {
			const result = await this._runNpmInstallAsync(task.path);
			results.push(result);
		}

		return {
			count: results.filter((r) => r.success).length,
			skipped: 0,
			failed: results.filter((r) => !r.success).length,
			results,
		};
	}

	/**
	 * 判断 root package.json 是否有变更（相比当前的 @zenone/* 依赖）。
	 * 用于 installRoot() 调用前判断是否需要安装。
	 */
	hasRootDependencyChanged(localPackages: Map<string, string>): boolean {
		const rootPkgPath = join(this.targetDir, 'package.json');
		if (!existsSync(rootPkgPath)) return true;

		try {
			const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
			const deps: Record<string, string> = rootPkg.dependencies ?? {};

			// 检查是否有 @zenone/* 条目不匹配
			for (const [name, relPath] of localPackages) {
				if (deps[name] !== relPath) return true;
			}

			// 检查是否有多余的 @zenone/* 条目
			for (const depName of Object.keys(deps)) {
				if (depName.startsWith('@zenone/') && !localPackages.has(depName)) {
					return true;
				}
			}

			return false;
		} catch {
			return true;
		}
	}

	/**
	 * 校验并修复 `node_modules/@zenone/` 下的本地包链接（幂等，纯 symlink 操作，不跑 npm）。
	 *
	 * 为什么需要：`_shouldSkipNpmInstall()` 只按 mtime 判断 node_modules 是否最新，
	 * 而「package.json 没变、但链接已漂移」这种状态永远修不好——分支切换
	 * （`git reset --hard` / `git checkout`）后源码目录改名或消失，node_modules 里
	 * 就留下指向已不存在目标的死链，同时新包名的链接从未建立。表现是 pi 启动时
	 * `Cannot find module '@zenone/pi-journal'`，而 sync 一路打印 up-to-date。
	 *
	 * 安全边界：
	 *   - 只动 `@zenone/` 目录，且只删**符号链接**（实体目录不删，交给 npm install）
	 *   - 只为 `localPackages` 声明的包建链接，且目标必须真实存在（不造悬空链接）
	 *   - 已正确解析到同一目标的链接不动
	 */
	reconcileLocalPackageLinks(localPackages: Map<string, string>): LinkReconcileSummary {
		const zenoneDir = join(this.targetDir, 'node_modules', '@zenone');
		let repaired = 0;
		let skippedNonLink = 0;

		const removedDead = this._pruneDeadZenoneLinks(zenoneDir);

		for (const [pkgName, pkgPath] of localPackages) {
			if (!pkgName.startsWith('@zenone/')) continue;
			const outcome = this._ensureZenoneLink(
				zenoneDir,
				pkgName.slice('@zenone/'.length),
				resolve(this.targetDir, pkgPath),
			);
			if (outcome === 'repaired') repaired++;
			else if (outcome === 'skipped-non-link') skippedNonLink++;
		}

		return { removedDead, repaired, skippedNonLink };
	}

	// ── 内部方法 ────────────────────────────────────────────────

	/** 删除 `@zenone/` 下指向已消失目标的符号链接（实体目录不动）。返回删除数。 */
	private _pruneDeadZenoneLinks(zenoneDir: string): number {
		if (!existsSync(zenoneDir)) return 0;

		let entries: string[];
		try {
			entries = readdirSync(zenoneDir);
		} catch {
			return 0;
		}

		let removed = 0;
		for (const entry of entries) {
			const linkPath = join(zenoneDir, entry);
			if (!this._isSymlink(linkPath)) continue;
			if (existsSync(linkPath)) continue; // 目标存在 = 有效链接
			if (!this.dryRun) rmSync(linkPath, { force: true });
			removed++;
		}
		return removed;
	}

	/**
	 * 确保单个 `@zenone/*` 包在 `node_modules/@zenone/<name>` 有正确链接。
	 *
	 * 不做/不做的边界：目标不存在 → 跳过（不造悬空链接）；同名实体目录 → 跳过
	 * （可能来自 registry 安装，交给 npm install 判定）。
	 */
	private _ensureZenoneLink(
		zenoneDir: string,
		shortName: string,
		expectedTarget: string,
	): 'ok' | 'repaired' | 'skipped-non-link' {
		if (!existsSync(expectedTarget)) return 'ok';

		const linkPath = join(zenoneDir, shortName);
		const isLink = this._isSymlink(linkPath);
		if (!isLink && existsSync(linkPath)) return 'skipped-non-link';
		if (isLink && existsSync(linkPath) && this._sameRealPath(linkPath, expectedTarget)) {
			return 'ok';
		}

		if (!this.dryRun) {
			mkdirSync(zenoneDir, { recursive: true });
			if (isLink) rmSync(linkPath, { force: true });
			// Windows 上 `'dir'` 建的是真符号链接，需要 Developer Mode /
			// SeCreateSymbolicLinkPrivilege，否则 EPERM——而 sync 每次都会修链接漂移，
			// 等于 Windows 用户完全跑不通 sync（ADR-0151）。改用 `'junction'`（目录
			// 联接）：无需特权，require/import 解析行为一致，代价是目标必须绝对路径。
			if (process.platform === 'win32') symlinkSync(expectedTarget, linkPath, 'junction');
			else symlinkSync(relative(zenoneDir, expectedTarget), linkPath, 'dir');
		}
		return 'repaired';
	}

	/** 目标路径本身是否为符号链接（不跟随）。 */
	private _isSymlink(p: string): boolean {
		try {
			return lstatSync(p).isSymbolicLink();
		} catch {
			return false;
		}
	}

	/** 两个路径解析后是否指向同一实体（用于判定链接是否已正确）。 */
	private _sameRealPath(a: string, b: string): boolean {
		try {
			return realpathSync(a) === realpathSync(b);
		} catch {
			return false;
		}
	}

	/**
	 * 递归扫描目录查找 @zenone/* 包。
	 */
	private _findZenonePackages(dir: string): Map<string, string> {
		const packages = new Map<string, string>();

		const scan = (currentDir: string, depth: number) => {
			if (depth > 6) return;
			let entries: Dirent[];
			try {
				entries = readdirSync(currentDir, { withFileTypes: true });
			} catch {
				return;
			}

			for (const entry of entries) {
				if (entry.name.startsWith('.')) continue;
				if (entry.name === 'node_modules') continue;
				if (!entry.isDirectory()) continue;

				const fullPath = join(currentDir, entry.name);
				const pkgPath = join(fullPath, 'package.json');
				if (!existsSync(pkgPath)) {
					scan(fullPath, depth + 1);
					continue;
				}

				try {
					const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
					if (
						pkg.name &&
						typeof pkg.name === 'string' &&
						pkg.name.startsWith('@zenone/')
					) {
						if (!packages.has(pkg.name)) {
							packages.set(pkg.name, fullPath);
						}
					}
				} catch {
					// 跳过无效 package.json
				}
			}
		};

		scan(dir, 0);
		return packages;
	}

	/**
	 * 检查目录 dependencies 里是否有「非 @zenone/*」的第三方 npm 包需要本地 install。
	 *
	 * @zenone/* 本地包由 root node_modules 统一解析（scanLocalPackages 注册到
	 * root package.json，installRoot 递归安装），devDependencies 是源码开发工具
	 * （运行时不需要），两者都不触发 per-extension install。
	 */
	private _hasThirdPartyDependencies(dir: string): boolean {
		const pkgPath = join(dir, 'package.json');
		if (!existsSync(pkgPath)) return false;

		try {
			const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
			const deps = pkg.dependencies as Record<string, string> | undefined;
			if (!deps) return false;
			return Object.keys(deps).some((name) => !name.startsWith('@zenone/'));
		} catch {
			return false;
		}
	}

	/**
	 * 检查 node_modules 是否已是最新（跳过 npm install）。
	 * 如果 node_modules/ 存在且比 package.json（和 package-lock.json）更新，返回 true。
	 */
	private _shouldSkipNpmInstall(dir: string): boolean {
		const pkgPath = join(dir, 'package.json');
		const nodeModulesPath = join(dir, 'node_modules');
		if (!existsSync(nodeModulesPath)) return false;
		if (!existsSync(pkgPath)) return true;
		try {
			const pkgStat = statSync(pkgPath);
			const nmStat = statSync(nodeModulesPath);
			const lockPath = join(dir, 'package-lock.json');
			if (existsSync(lockPath)) {
				const lockStat = statSync(lockPath);
				return nmStat.mtimeMs >= Math.max(pkgStat.mtimeMs, lockStat.mtimeMs);
			}
			return nmStat.mtimeMs >= pkgStat.mtimeMs;
		} catch {
			return false;
		}
	}

	/**
	 * 同步执行 npm install。
	 */
	private _runNpmInstall(dir: string): Promise<NpmInstallResult> {
		if (this.dryRun) {
			return Promise.resolve({
				path: dir,
				success: true,
				output: '[dry-run] npm install would run here',
			});
		}

		try {
			const output = execSync('npm install', {
				cwd: dir,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120_000,
			});
			return Promise.resolve({ path: dir, success: true, output: output.trim() });
		} catch (err: unknown) {
			const error = err as { stdout?: string; stderr?: string; message?: string };
			const msg = error.stderr || error.stdout || error.message || 'unknown error';
			return Promise.resolve({ path: dir, success: false, output: msg });
		}
	}

	private _execPromise = promisify(exec);

	/**
	 * 异步执行 npm install（用于 per-extension 并行执行）。
	 */
	private async _runNpmInstallAsync(dir: string): Promise<NpmInstallResult> {
		if (this.dryRun) {
			return { path: dir, success: true, output: '[dry-run] npm install would run here' };
		}

		try {
			const { stdout, stderr } = await this._execPromise('npm install', {
				cwd: dir,
				encoding: 'utf8',
				timeout: 120_000,
			});
			return { path: dir, success: true, output: (stdout + stderr).trim() };
		} catch (err: unknown) {
			const error = err as {
				stdout?: string;
				stderr?: string;
				code?: number;
				message?: string;
			};
			const msg = (
				error.stderr ||
				error.stdout ||
				error.message ||
				'unknown error'
			).toString();
			return { path: dir, success: false, output: msg };
		}
	}
}
