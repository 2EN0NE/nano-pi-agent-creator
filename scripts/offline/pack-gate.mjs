#!/usr/bin/env node
/**
 * 离线包打包侧门禁（pack 的最后一道 fail-fast，ADR 见 docs/adr）。
 *
 * 产物坏了必须拦在出厂前（离线机没有修复通道）。检查项：
 *  1. catalog 与 manifest 一一对应、catalog 哈希一致、每个条目目录与入口存在
 *  2. 产物不含平铺受管源码（<payload>/source 只有 themes）
 *  3. settings 派生结果无内嵌密钥、无本地路径包声明（本地声明只能由 catalog 重建）
 *  4. extensions-data 只有已发布单元的 config.json，无会话级/备份/历史文件
 *  5. verify-offline 对物化包与依赖快照做文件完整性（截断）检查
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
	configDirForUnit,
	findSecretKeys,
	NON_LOCAL_SOURCE,
	SESSION_FILE,
} from './config-policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--payload') out.payload = argv[++i];
		else if (a === '--manifest') out.manifest = argv[++i];
		else throw new Error(`未知参数：${a}`);
	}
	return out;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (!args.payload || !args.manifest)
		throw new Error('用法：pack-gate.mjs --payload <payloadDir> --manifest <manifest.json>');
	const payload = path.resolve(args.payload);
	const manifest = JSON.parse(fs.readFileSync(path.resolve(args.manifest), 'utf8'));
	const problems = [];
	const fail = (msg) => problems.push(msg);

	if (manifest.schemaVersion !== 2)
		fail(`manifest.schemaVersion 应为 2，实际 ${manifest.schemaVersion}`);
	const namespace = manifest.namespace;
	if (typeof namespace !== 'string' || !/^[\w][\w.-]*$/.test(namespace))
		fail('manifest.namespace 缺失或非法');
	const targetRoot = path.join(payload, namespace);
	const catalogPath = path.join(targetRoot, 'catalog.json');
	if (!fs.existsSync(catalogPath)) {
		fail(`物化包缺少 catalog.json：${catalogPath}`);
	} else {
		const bytes = fs.readFileSync(catalogPath);
		const sha = createHash('sha256').update(bytes).digest('hex');
		if (sha !== manifest.catalogSha256)
			fail(`catalog 哈希不一致：manifest=${manifest.catalogSha256} 实际=${sha}`);
		let catalog;
		try {
			catalog = JSON.parse(bytes.toString('utf8'));
		} catch (err) {
			fail(`catalog.json 不是合法 JSON：${err.message}`);
		}
		if (catalog) {
			const declared = new Map((manifest.packages ?? []).map((p) => [p.id, p]));
			if (catalog.items.length !== declared.size)
				fail(
					`manifest.packages 数量(${declared.size})与 catalog(${catalog.items.length})不一致`,
				);
			for (const item of catalog.items) {
				const listed = declared.get(item.id);
				if (!listed) {
					fail(`catalog 条目不在 manifest.packages：${item.id}`);
					continue;
				}
				if (listed.kind !== item.kind || listed.version !== item.version)
					fail(`manifest 与 catalog 元数据不符：${item.id}`);
				if (listed.sha256 !== item.sha256)
					fail(`manifest 与 catalog sha256 不符：${item.id}`);
				const dir = path.join(targetRoot, item.id);
				if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
					fail(`物化条目缺目录：${item.id}`);
				if (item.loaded && item.entry && !fs.existsSync(path.resolve(dir, item.entry)))
					fail(`物化条目入口缺失：${item.id} → ${item.entry}`);
			}
		}
	}

	// 2. 不再混入平铺受管源码
	for (const forbidden of [
		path.join(payload, 'source', 'extensions'),
		path.join(payload, 'source', 'skills'),
		path.join(payload, 'source', 'prompts'),
	]) {
		if (fs.existsSync(forbidden)) fail(`产物含平铺受管源码：${forbidden}`);
	}
	if (manifest.extensions || manifest.zenoneLinks)
		fail('manifest 仍带平铺字段（extensions / zenoneLinks）');

	// 3. settings 脱敏与包声明边界
	const settingsPath = path.join(payload, 'config', 'settings.json');
	if (!fs.existsSync(settingsPath)) {
		fail('产物缺少 config/settings.json');
	} else {
		let settings;
		try {
			settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
		} catch (err) {
			fail(`config/settings.json 不是合法 JSON：${err.message}`);
		}
		if (settings) {
			const leaks = findSecretKeys(settings);
			if (leaks.length) fail(`config/settings.json 仍含内嵌密钥字段：${leaks.join(', ')}`);
			for (const entry of settings.packages ?? []) {
				const source = typeof entry === 'string' ? entry : entry?.source;
				if (typeof source !== 'string') {
					fail('settings.packages 含无 source 的条目');
					continue;
				}
				if (!NON_LOCAL_SOURCE.test(source.trim()))
					fail(`settings.packages 含本地路径声明（目标机会悬空）：${source}`);
			}
		}
	}

	// 4. extensions-data 作用域
	const configRoot = path.join(payload, 'config', 'extensions-data');
	if (fs.existsSync(configRoot)) {
		const allowedDirs = new Set(
			(manifest.packages ?? [])
				.filter((p) => p.kind === 'extension')
				.map((p) => configDirForUnit(p.id)),
		);
		for (const dir of fs.readdirSync(configRoot)) {
			const full = path.join(configRoot, dir);
			if (!fs.statSync(full).isDirectory()) {
				fail(`extensions-data 顶层出现文件：${dir}`);
				continue;
			}
			if (!allowedDirs.has(dir))
				fail(`extensions-data 含未发布/未映射插件的配置目录：${dir}`);
			for (const name of fs.readdirSync(full)) {
				const p = path.join(full, name);
				if (!fs.statSync(p).isFile()) {
					fail(`extensions-data 含历史子目录：${dir}/${name}`);
					continue;
				}
				if (name !== 'config.json' || SESSION_FILE.test(name))
					fail(`extensions-data 含非便携配置：${dir}/${name}`);
			}
		}
	}

	// 5. 文件完整性（截断）检查：物化包树 + 依赖快照树
	const verify = path.join(HERE, 'verify-offline.mjs');
	const trees = [
		targetRoot,
		path.join(payload, 'deps', 'npm', 'node_modules'),
		path.join(payload, 'deps', 'node_modules'),
		path.join(payload, 'deps', 'git'),
	].filter((p) => fs.existsSync(p));
	const verifyArgs = [verify, '--agent-dir', payload];
	for (const tree of trees) verifyArgs.push('--tree', tree);
	const res = spawnSync(process.execPath, verifyArgs, { encoding: 'utf8' });
	if (res.status === 1) {
		const detail = `${res.stdout ?? ''}${res.stderr ?? ''}`
			.split('\n')
			.filter((l) => l.includes('[ERROR]'))
			.slice(0, 10)
			.join(' | ');
		fail(`物化包/依赖树存在被截断的打包资源：${detail || '(明细见 verify-offline)'}`);
	} else if (res.status !== 0) {
		fail(
			`verify-offline 未正常完成（退出码 ${res.status}）：${(res.stderr || '').slice(0, 400)}`,
		);
	}

	if (problems.length) {
		for (const p of problems) process.stderr.write(`[pack-gate] ${p}\n`);
		process.stderr.write(`[pack-gate] 打包门禁失败：${problems.length} 项\n`);
		process.exit(1);
	}
	process.stdout.write(
		`[pack-gate] 通过：${manifest.packages?.length ?? 0} 个单元，${manifest.themes?.length ?? 0} 个主题\n`,
	);
}

try {
	main();
} catch (err) {
	process.stderr.write(`[pack-gate] ${err?.stack ?? err}\n`);
	process.exit(1);
}
