/**
 * spin-guard — 只读状态渲染（ticket 04）。
 *
 * 独立成纯函数的原因：它要能被 vitest 直接驱动（空/有值两种输入），不需要 ExtensionAPI。
 */
import type { CounterSnapshot } from './counters.js';
import type { ConfigSource } from '@zenone/pi-config/types';
import type { SpinGuardConfig } from './types.js';

function describeLastBlock(snap: CounterSnapshot): string {
	if (!snap.lastBlock) return '  最近拦截：(none)';
	const b = snap.lastBlock;
	return [
		`  最近拦截：${b.counter}  tool=${b.toolName}`,
		`    指纹：${b.fingerprint}`,
		`    计数/阈值：${b.count}/${b.threshold}`,
	].join('\n');
}

function threshold(name: string, value: number, condition: string): string {
	return value === 0 ? `${name}：关闭` : `${name}${condition}${value}`;
}

export function renderStatus(
	snap: CounterSnapshot,
	cfg: SpinGuardConfig,
	source: ConfigSource,
	journalEnabled = true,
): string {
	const lines: string[] = [];
	lines.push('[spin-guard] 状态');
	lines.push(`  启用：${cfg.enabled && journalEnabled ? 'yes' : 'no'}（配置来源：${source}）`);
	if (!journalEnabled) lines.push('  PI_JOURNAL=off：无法记录 hold，不执行拦截');
	const { repeatThreshold, babystepCalls, babystepMaxNewLines } = cfg.coverage;
	const babystep = threshold(
		'coverage.babystep',
		babystepMaxNewLines === 0 ? 0 : babystepCalls,
		'>=',
	);
	lines.push(
		`  阈值：${[
			threshold('repeat', cfg.repeat.threshold, '>'),
			threshold('coverage.repeat', repeatThreshold, '>='),
			babystepCalls > 0 && babystepMaxNewLines > 0
				? `${babystep}(新增<=${babystepMaxNewLines}行)`
				: babystep,
			threshold('stall', cfg.stall.threshold, '>='),
		].join(' · ')}`,
	);
	lines.push('  计数器：');
	lines.push(`    repeat 连续相同结果：${snap.repeatStreak}`);
	lines.push(
		`    coverage 最大连续次数：重复 ${snap.coverageRepeat} / 碎步 ${snap.coverageBabystep}`,
	);
	lines.push(`    stall 连续无工具轮：${snap.stallStreak}`);
	lines.push(`  本会话累计拦截：${snap.blockCount}`);
	lines.push(describeLastBlock(snap));
	return lines.join('\n');
}
