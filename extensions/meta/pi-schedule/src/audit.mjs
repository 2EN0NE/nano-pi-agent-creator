import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

/**
 * 自定义 cron 审计引擎（ADR-0187 D8）：零外部依赖、纯原生 Node 可执行。
 * 扫描任意插件体系（默认当前目录），两级报告：
 *   ERROR：绕过 pi-schedule 的自定义调度（直接 OS 命令 / plist 触发字段 / 第三方 cron 库 / 半接入）
 *   WARN ：疑似超长周期进程内定时器、5 段式 cron 字面量
 *
 * 行内豁免：`// schedule-lint-ignore: <原因>`（`#` 同样支持），空理由不生效。
 */

export const AUDIT_SKIP_DIRS = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'coverage',
	'.pi',
	'tmp',
	'temp',
	'.scratch',
	'test',
	'tests',
	'__tests__',
	'.cache',
	'.turbo',
	'.next',
	'worktrees',
]);

const CODE_EXTENSIONS = new Set([
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
	'.sh',
	'.bash',
	'.zsh',
	'.py',
]);
const SHELL_LIKE = new Set(['.sh', '.bash', '.zsh', '.py']);
const SKIP_FILE = /\.(test|spec)\.[a-z]+$/i;

export const THIRD_PARTY_CRON_LIBS = [
	'node-cron',
	'cron',
	'croner',
	'node-schedule',
	'agenda',
	'bree',
	'toad-scheduler',
	'cron-parser',
	'later',
	'node-crontab',
	'@nestjs/schedule',
];

function isPiScheduleDir(name) {
	return name === 'pi-schedule';
}

function stripComment(line, ext) {
	if (SHELL_LIKE.has(ext)) return line.replace(/(^|\s)#.*$/, '$1');
	// 保留 URL 里的 //（前面是冒号）
	return line.replace(/(^|[^:'"`])\/\/.*$/, '$1');
}

function evalConstantMs(expr) {
	const cleaned = expr.replace(/[_\s]/g, '');
	if (!cleaned || !/^[\d*+()]+$/.test(cleaned)) return null;
	let index = 0;
	const parseExpr = () => {
		let value = parseTerm();
		while (cleaned[index] === '+') {
			index += 1;
			value += parseTerm();
		}
		return value;
	};
	const parseTerm = () => {
		let value = parseFactor();
		while (cleaned[index] === '*') {
			index += 1;
			value *= parseFactor();
		}
		return value;
	};
	const parseFactor = () => {
		if (cleaned[index] === '(') {
			index += 1;
			const value = parseExpr();
			if (cleaned[index] === ')') index += 1;
			return value;
		}
		let digits = '';
		while (index < cleaned.length && /\d/.test(cleaned[index])) {
			digits += cleaned[index];
			index += 1;
		}
		return digits ? Number(digits) : 0;
	};
	const result = parseExpr();
	return Number.isFinite(result) ? result : null;
}

const THIRD_PARTY_IMPORT = new RegExp(
	`(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(\\s*)['"](${THIRD_PARTY_CRON_LIBS.map((lib) => lib.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})['"]`,
);
const CRON_FIELD = /^[0-9*,/-]+$/;

function looksLikeCronExpression(text) {
	const parts = text.trim().split(/\s+/);
	if (parts.length !== 5) return false;
	if (!parts.every((part) => CRON_FIELD.test(part))) return false;
	// 至少一个字段是纯数字或含 *（避免把 `1-2 3-4 ...` 这类普通文本误判）
	return (
		parts.every((part) => /^[\d*,/-]+$/.test(part)) &&
		parts.some((p) => /^\d+$/.test(p) || p === '*')
	);
}

function findCronLiteral(line) {
	const re = /(['"`])([^'"`]{3,80})\1/g;
	let match;
	while ((match = re.exec(line))) {
		if (looksLikeCronExpression(match[2])) return match[2];
	}
	return null;
}

function hasExemptionComment(line, ext) {
	const comment = SHELL_LIKE.has(ext)
		? line.match(/#\s*schedule-lint-ignore:\s*(.*)$/)
		: line.match(/\/\/\s*schedule-lint-ignore:\s*(.*)$/);
	if (!comment) return false;
	return comment[1].trim().length > 0;
}

function lineFindings(rawLine, ext) {
	const line = stripComment(rawLine, ext);
	const found = [];
	const trimmed = line.trim();
	if (!trimmed) return found;

	// 1) 直接调用系统调度命令
	const execCall =
		/\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|execFileSync)\s*\([^)\n]*['"`](crontab|launchctl|schtasks)\b/.exec(
			line,
		);
	const shellCommand =
		SHELL_LIKE.has(ext) && /(?:^|[;&|(]\s*)(crontab|launchctl|schtasks)\b/.exec(line);
	const systemdTimer = /\bsystemctl\b[^'"`\n]*\.timer\b/.exec(line);
	const atCommand =
		/\b(?:exec\w*|spawn\w*)\s*\(\s*['"]at['"]|\|\s*at\b/.exec(line) ??
		(SHELL_LIKE.has(ext) ? /(?:^|[;&|(]\s*)at\s+(?:now|noon|midnight|\d)/.exec(line) : null);
	if (execCall || shellCommand || systemdTimer || atCommand) {
		found.push({
			level: 'ERROR',
			rule: 'os-scheduler-command',
			message: '直接调用系统调度命令（应改用 @zenone/pi-schedule 原语）',
		});
	}

	// 2) 直接构造/读写系统调度路径或 plist 触发字段
	if (
		/Library\/LaunchAgents/.test(line) ||
		/\bStartCalendarInterval\b|\bStartInterval\b/.test(line) ||
		/\/var\/spool\/cron/.test(line) ||
		/\/etc\/cron\.(?:d|tab)/.test(line)
	) {
		found.push({
			level: 'ERROR',
			rule: 'os-scheduler-path-or-plist',
			message:
				'直接构造/读写系统调度路径或 plist 触发字段（应改用 @zenone/pi-schedule 原语）',
		});
	}

	// 3) 依赖或导入第三方 cron 调度库
	if (THIRD_PARTY_IMPORT.test(line)) {
		found.push({
			level: 'ERROR',
			rule: 'third-party-cron-library',
			message: '依赖/导入第三方 cron 调度库（应改用 @zenone/pi-schedule 原语）',
		});
	}

	// 4) WARN：疑似超长周期进程内定时器（>= 10 分钟）
	const setIntervalMatch = /\bsetInterval\s*\(/.exec(line);
	if (setIntervalMatch) {
		const tail = line.slice(setIntervalMatch.index + setIntervalMatch[0].length);
		// 取最后一个顶层逗号后的参数作为间隔表达式
		const lastComma = tail.lastIndexOf(',');
		if (lastComma >= 0) {
			const expr = tail.slice(lastComma + 1).replace(/\).*$/, '');
			const ms = evalConstantMs(expr);
			if (ms !== null && ms >= 600_000) {
				found.push({
					level: 'WARN',
					rule: 'long-interval-timer',
					message: `疑似超长周期进程内定时器（${ms}ms ≥ 10 分钟）：考虑接入 pi-schedule`,
				});
			}
		}
	}

	// 5) WARN：5 段式 cron 表达式字面量
	const cronLiteral = findCronLiteral(line);
	if (cronLiteral) {
		found.push({
			level: 'WARN',
			rule: 'cron-expression-literal',
			message: `疑似 5 段式 cron 表达式字面量 "${cronLiteral}"：考虑接入 pi-schedule`,
		});
	}

	return found;
}

export function auditSourceText(filePath, text) {
	const ext = extname(filePath).toLowerCase();
	const lines = text.split('\n');
	const suppressed = new Set();
	for (let i = 0; i < lines.length; i += 1) {
		if (hasExemptionComment(lines[i], ext)) {
			suppressed.add(i + 1);
			suppressed.add(i + 2);
		}
	}
	const findings = [];
	for (let i = 0; i < lines.length; i += 1) {
		const lineNumber = i + 1;
		if (suppressed.has(lineNumber)) continue;
		for (const item of lineFindings(lines[i], ext)) {
			if (suppressed.has(lineNumber)) continue;
			findings.push({
				...item,
				file: filePath,
				line: lineNumber,
				snippet: lines[i].trim().slice(0, 160),
			});
		}
	}
	return findings;
}

function scanFiles(root) {
	const files = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (AUDIT_SKIP_DIRS.has(entry.name) || isPiScheduleDir(entry.name)) continue;
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (SKIP_FILE.test(entry.name)) continue;
			const ext = extname(entry.name).toLowerCase();
			if (entry.name === 'package.json') {
				files.push({ path: full, ext: '.json', name: entry.name });
				continue;
			}
			if (!CODE_EXTENSIONS.has(ext)) continue;
			if (entry.name.endsWith('.d.ts')) continue;
			files.push({ path: full, ext, name: entry.name });
		}
	};
	walk(root);
	return files;
}

function thirdPartyDeps(pkgPath) {
	const deps = [];
	try {
		const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
		for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
			const map = parsed?.[section];
			if (!map || typeof map !== 'object') continue;
			for (const name of Object.keys(map)) {
				if (THIRD_PARTY_CRON_LIBS.includes(name)) deps.push(name);
			}
		}
	} catch {
		// 损坏的 package.json 不阻塞审计
		return deps;
	}
	return deps;
}

function pluginScopeDir(filePath, root) {
	let dir = dirname(filePath);
	let current = dir;
	for (;;) {
		if (existsSync(join(dir, 'package.json'))) return dir;
		const parent = dirname(dir);
		if (parent === dir || !parent.startsWith(resolve(root))) return current;
		dir = parent;
	}
}

export function runAudit(targetDir, options = {}) {
	const root = resolve(targetDir ?? process.cwd());
	const files = scanFiles(root);
	const records = [];
	const findings = [];

	for (const file of files) {
		let text;
		try {
			text = readFileSync(file.path, 'utf8');
		} catch {
			continue;
		}
		const relFile = relative(root, file.path) || basename(file.path);
		if (file.ext === '.json' && file.name === 'package.json') {
			for (const lib of thirdPartyDeps(file.path)) {
				findings.push({
					level: 'ERROR',
					rule: 'third-party-cron-library',
					file: relFile,
					line: 1,
					message: `package.json 依赖第三方 cron 调度库：${lib}`,
					snippet: lib,
				});
			}
			continue;
		}
		records.push({ relFile, absPath: file.path, text });
		for (const finding of auditSourceText(file.path, text)) {
			findings.push({ ...finding, file: relFile });
		}
	}

	// 半接入检测：响应了 pi-schedule:discover 但同一插件目录内从未校验总控门或上报运行结果
	const DISCOVER_RE = /pi-schedule:discover/;
	const INTEGRATION_RE = /\b(?:checkScheduleGate|recordTaskRun)\b/;
	for (const record of records) {
		const lines = record.text.split('\n');
		const discoverLine = lines.findIndex((line) => DISCOVER_RE.test(line));
		if (discoverLine < 0) continue;
		const scope = pluginScopeDir(record.absPath, root);
		const integrated = records.some((other) =>
			other.absPath.startsWith(scope + sep) || other.absPath === record.absPath
				? INTEGRATION_RE.test(other.text)
				: false,
		);
		if (!integrated) {
			findings.push({
				level: 'ERROR',
				rule: 'half-integrated-task',
				file: record.relFile,
				line: discoverLine + 1,
				message:
					'响应了 pi-schedule:discover 但插件内从未调用 checkScheduleGate 或 recordTaskRun（半接入）',
				snippet: lines[discoverLine].trim().slice(0, 160),
			});
		}
	}

	const errorCount = findings.filter((item) => item.level === 'ERROR').length;
	const warnCount = findings.filter((item) => item.level === 'WARN').length;
	return {
		root,
		scannedFiles: files.length,
		findings,
		errorCount,
		warnCount,
		...(options.silent ? {} : {}),
	};
}

export function formatAuditReport(result) {
	const lines = [];
	lines.push(
		`schedule 审计：扫描 ${result.scannedFiles} 个文件 · ERROR ${result.errorCount} · WARN ${result.warnCount}（${result.root}）`,
	);
	for (const item of result.findings) {
		lines.push(`  ${item.file}:${item.line} [${item.level}] ${item.rule} · ${item.message}`);
	}
	if (!result.findings.length) lines.push('  未发现绕过 pi-schedule 的自定义调度');
	return lines.join('\n');
}
