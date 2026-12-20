/**
 * 用户侧授权表（ADR-0163 修订 2026-12-19）。
 *
 * 「收紧随项目走，放宽随用户走」：所有放宽（跨锚点写 / 追加域名 / 凭据读放行 / 按目录关沙箱）
 * 只在用户自己的配置与这张表里生效。项目文件里的放宽字段一律忽略并告警——被约束方不能给自己签发放宽。
 *
 * 授权表与策略配置分开存放（`~/.pi/agent/extensions-data/sandbox/grants.json`）：
 * 每条授权绑定一个 cwd（canonical 精确匹配），不写到项目里、不随仓库分发。
 */

import { dirname, join, resolve } from 'node:path';

import { readJsonFile } from '@zenone/pi-config';

import { canonicalize, isWithin } from './paths.js';

export type GrantKind = 'write' | 'domain' | 'read';

export interface GrantEntry {
	kind: GrantKind;
	/** 配置里写的原文（面板删除按它匹配）。 */
	target: string;
	/** 授权绑定的 cwd（canonical）。 */
	cwd: string;
	grantedAt?: string;
	note?: string;
}

/** 授权表文件：与用户级 config.json 同目录。 */
export function grantsFilePath(userConfigFile: string): string {
	return join(dirname(userConfigFile), 'grants.json');
}

/** 授权条目在 `/sandbox` 来源里的层级名。 */
export const GRANT_LEVEL = '用户授权（grants）';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 读授权表。写坏的 JSON / 形状错误一律**整份不加载并告警**（不静默当空表）。
 * 单条不合法只跳过该条（其余照样生效），每条都点名。
 */
export function parseGrantsFile(file: string, warnings: string[]): GrantEntry[] {
	let raw: unknown;
	try {
		raw = readJsonFile(file, { strict: true });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`用户授权文件 ${file} 解析失败，整份不加载：${message}`);
		return [];
	}
	if (raw === null || raw === undefined) return [];
	if (!isRecord(raw) || !Array.isArray(raw.grants)) {
		warnings.push(`用户授权文件 ${file} 形状错误：期望 { "grants": [...] }，整份不加载`);
		return [];
	}
	const accepted: GrantEntry[] = [];
	for (const [index, entry] of raw.grants.entries()) {
		if (!isRecord(entry)) {
			warnings.push(`用户授权文件 ${file}：第 ${index + 1} 条不是对象，已忽略`);
			continue;
		}
		const kind = entry.kind;
		const target = typeof entry.target === 'string' ? entry.target.trim() : '';
		const cwd = typeof entry.cwd === 'string' ? entry.cwd.trim() : '';
		if (kind !== 'write' && kind !== 'domain' && kind !== 'read') {
			warnings.push(
				`用户授权文件 ${file}：第 ${index + 1} 条 kind 非法（只认 write / domain / read），已忽略`,
			);
			continue;
		}
		if (!target) {
			warnings.push(`用户授权文件 ${file}：第 ${index + 1} 条缺少 target，已忽略`);
			continue;
		}
		if (!cwd) {
			warnings.push(
				`用户授权文件 ${file}：第 ${index + 1} 条缺少 cwd（授权必须绑定目录），已忽略`,
			);
			continue;
		}
		accepted.push({
			kind,
			target,
			cwd: canonicalize(resolve(cwd)),
			grantedAt: typeof entry.grantedAt === 'string' ? entry.grantedAt : undefined,
			note: typeof entry.note === 'string' ? entry.note : undefined,
		});
	}
	return accepted;
}

/**
 * 跨锚点写授权的目标校验（配置层、会话弹框、面板三处同一套）：
 * 目标是 `/` 或包含 `$HOME` 的祖先 = 等于关掉沙箱，直接拒绝；其余交给 deny 恒优先（`evaluateWrite`）。
 */
export function grantWriteRejection(absolute: string, home: string): string | undefined {
	const target = canonicalize(absolute);
	if (target === '/') {
		return '目标是根目录 /：等于关闭沙箱，拒绝（请给出具体目录）';
	}
	if (home) {
		const homeCanonical = canonicalize(home);
		if (isWithin(homeCanonical, target)) {
			return `目标 ${target} 包含主目录 ${homeCanonical}：等于关闭沙箱，拒绝（请给出具体目录）`;
		}
	}
	return undefined;
}

/** 授权文件里新增一条（纯数据操作，落盘由调用方做）。 */
export function withGrant(
	existing: GrantEntry[],
	entry: GrantEntry,
): { grants: GrantEntry[]; added: boolean } {
	const duplicate = existing.some(
		(grant) =>
			grant.kind === entry.kind &&
			grant.cwd === entry.cwd &&
			grant.target.trim().toLowerCase() === entry.target.trim().toLowerCase(),
	);
	if (duplicate) return { grants: existing, added: false };
	return { grants: [...existing, entry], added: true };
}
