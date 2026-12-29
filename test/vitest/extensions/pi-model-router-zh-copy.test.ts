import { describe, it, expect } from 'vitest';
import {
	ZH_TERMS,
	formatLocalTime,
	localDayKey,
	zhMessage,
	zhMessageKnown,
} from '../../../extensions/auto/pi-model-router/upstream/zh-copy.js';
import { zhStatus, withChineseUi } from '../../../extensions/auto/pi-model-router/zh-wiring.js';

describe('pi-model-router 中文文案词典（ADR-0195）', () => {
	it('术语表与 GLOSSARY 对齐且无禁用词', () => {
		expect(ZH_TERMS.tier).toBe('能力档');
		expect(ZH_TERMS.pool).toBe('模型池');
		expect(ZH_TERMS.poolSelection).toBe('池内选模');
		expect(ZH_TERMS.decisionRecord).toBe('决策记录');
		const all = Object.values(ZH_TERMS).join('');
		for (const banned of ['转发', '候选列表', '模型等级', 'Bifrost']) {
			expect(all).not.toContain(banned);
		}
	});

	it('低置信度告警与进度文案翻译为中文并去品牌名', () => {
		const conf = zhMessage(
			'Bifrost: pi-native classifier did not meet its confidence threshold (typesafe/jev-latest). Using the configured default tier. Routing is still active.',
		);
		expect(conf).not.toContain('Bifrost');
		expect(conf).toContain('置信度');
		expect(zhMessage('Bifrost classifying...')).toBe('模型路由正在判定能力档…');
		expect(zhMessage('Bifrost routing to fixture/a...')).toContain('正在派发到 fixture/a');
		expect(zhMessage('Probing 3 models...')).toBe('正在探测 3 个模型…');
	});

	it('多行账单告警与准入告警翻译为中文且不残留 Bifrost', () => {
		const notice = zhMessage(
			'Bifrost: p/m returned a billing or usage limit.\nprovider p paused until 10:30 AM (in 5 min).\nBifrost cooldown; provider reset time not confirmed.',
		);
		expect(notice).not.toContain('Bifrost');
		expect(notice).toContain('返回了账单或用量限额');
		expect(notice).toContain('已暂停至');
		expect(notice).toContain('5 分钟后');
		expect(notice).toContain('供应商重置时间尚未确认');
		const admission = zhMessage(
			'Bifrost: provider p admission could not be confirmed; the turn was not sent. Run /model-router inspect.',
		);
		expect(admission).not.toContain('Bifrost');
		expect(admission).toContain('无法确认供应商 p 的准入状态');
		expect(admission).toContain('本次回合未发送');
	});

	it('状态栏文本走 zhStatus 专责翻译，zhMessage 不改写 \`| \` 前缀文本', () => {
		expect(zhMessage('| router:on · classifier off')).toBe('| router:on · classifier off');
		expect(zhStatus('| router:on · classifier off')).toBe('| router:开启 · 判定关闭');
		expect(zhStatus('| \x1b[2mrouter:\x1b[0m\x1b[32mon · classifier off\x1b[0m')).toBe(
			'| \x1b[2mrouter:\x1b[0m\x1b[32m开启 · 判定关闭\x1b[0m',
		);
		expect(zhStatus('| router:pinned')).toBe('| router:钉住');
		expect(zhStatus('| router:using general...')).toContain('正在使用 general…');
	});

	it('classifier 暂停/遗留字段冲突通知翻译为中文（不留英文与 Bifrost）', () => {
		const paused = zhMessage(
			'Classifier is paused because extensions-data/pi-model-router/runtime/state.json is unreadable or invalid. Repair it as a JSON object with boolean enabled and classifierEnabled fields if present, then run /model-router reload.',
		);
		expect(paused).toContain('档位判定已暂停');
		expect(paused).not.toMatch(/Classifier is paused/);
		const conflict = zhMessage(
			'Classifier paused: legacy classifierEnabled=false conflicts with classifier.enabled=true. /model-router classifier on or off affects only this session. To resume configured behavior after restart, back up extensions-data/pi-model-router/runtime/state.json, remove only classifierEnabled, then run /model-router reload.',
		);
		expect(conflict).toContain('档位判定已暂停');
		expect(conflict).not.toContain('Bifrost');
		const stays = zhMessage(
			'Classifier stays disabled: classifier.enabled=false overrides legacy classifierEnabled=true. Run /model-router classifier on only if you want to enable it for this session.',
		);
		expect(stays).toContain('档位判定保持关闭');
		expect(stays).not.toMatch(/Classifier stays disabled/);
	});

	it('本机时区格式化与自然日键', () => {
		const d = new Date(2026, 11, 27, 9, 5);
		expect(formatLocalTime(d)).toBe('2026-12-27 09:05');
		expect(localDayKey(d)).toBe('2026-12-27');
	});

	it('遗漏的日志/通知/抛错文案翻译为中文（不再透传英文）', () => {
		const manual = zhMessage('Model manually changed to fixture/a; Bifrost pinned.');
		expect(manual).toContain('模型已手动切换为 fixture/a');
		expect(manual).not.toMatch(/Model manually changed/);
		const dimout = zhMessage('Dimout protection inactive for general');
		expect(dimout).toContain('Dimout 保护未生效');
		const thrown = zhMessage(
			'Bifrost reliability v2 config is invalid; fix it and run /model-router reload.',
		);
		expect(thrown).toContain('v2 健康熔断配置无效');
		expect(thrown).not.toMatch(/reliability v2 config is invalid/);
	});

	it('未知英文提示保留原文并标注未本地化，不丢失可操作细节', () => {
		const fallback = zhMessage('Something unexpected happened on the wire.');
		expect(fallback).toContain('模型路由');
		expect(fallback).toContain('未完成本地化');
		expect(fallback).toContain('Something unexpected happened on the wire.');
		const rejection = zhMessage('模型路由配置重载被拒绝：Unknown classifier backend "foo".');
		expect(rejection).toContain('Unknown classifier backend "foo".');
		const diagnostic = zhMessage(
			'error config.schema_version_unsupported (path=schemaVersion): 将 schemaVersion 设为受支持的版本。',
		);
		expect(diagnostic).toContain('config.schema_version_unsupported');
	});

	it('zhMessageKnown 只翻译已登记规则，结构化输出行原样保留', () => {
		expect(zhMessageKnown('Checking models: 1/3')).toBe('正在检查模型：1/3');
		expect(zhMessageKnown('  0: "fix bug in parser" → "p/m"')).toBe(
			'  0: "fix bug in parser" → "p/m"',
		);
		expect(zhMessageKnown('  openai: gpt-4o, gpt-4o-mini')).toBe(
			'  openai: gpt-4o, gpt-4o-mini',
		);
	});

	it('凭据提示、准备进度与探测进度保留可操作信息并翻译为中文', () => {
		const credential = zhMessage(
			'TypeSafe credential missing; use ~/.pi/agent/auth.json or TYPESAFE_API_KEY',
		);
		expect(credential).toContain('缺少 TypeSafe 凭据');
		expect(credential).toContain('~/.pi/agent/auth.json');
		expect(credential).toContain('TYPESAFE_API_KEY');
		expect(credential).not.toMatch(/credential missing/);
		expect(zhMessage('Bifrost preparing model pools...')).toBe('模型路由正在准备模型池…');
		expect(zhMessage('Checking models: 1/3')).toBe('正在检查模型：1/3');
		expect(zhMessage('  passed: 2')).toBe('  通过：2');
	});

	it('withChineseUi 包装 ctx.ui.setWidget 文案（数组与字符串两种形态）', () => {
		const widgets: Array<[unknown, unknown]> = [];
		const commands = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			on: () => {},
			registerCommand: (
				name: string,
				options: { handler: (...args: unknown[]) => unknown },
			) => {
				commands.set(name, options.handler);
			},
			registerTool: () => {},
			appendEntry: () => {},
		};
		const wrapped = withChineseUi(fakePi as never) as unknown as {
			registerCommand: (name: string, options: Record<string, unknown>) => void;
		};
		wrapped.registerCommand('model-router', {
			handler: (_args: unknown, ctx: unknown) => {
				const ui = (ctx as { ui: { setWidget: (k: unknown, c: unknown) => void } }).ui;
				ui.setWidget('bifrost-probe', ['Checking models: 1/3', '  passed: 1']);
				ui.setWidget('bifrost-probe', 'Bifrost preparing model pools...');
				ui.setWidget('bifrost-probe', ['  0: "fix bug in parser" → "p/m"']);
				ui.setWidget('bifrost-probe', undefined);
			},
		});
		const handler = commands.get('model-router')!;
		handler('', {
			ui: {
				setWidget: (key: unknown, content: unknown) => widgets.push([key, content]),
			},
		});
		expect(widgets[0]?.[1]).toEqual(['正在检查模型：1/3', '  通过：1']);
		expect(widgets[1]?.[1]).toBe('模型路由正在准备模型池…');
		// 结构化行只译已登记规则，不得被「未完成本地化」前缀污染
		expect(widgets[2]?.[1]).toEqual(['  0: "fix bug in parser" → "p/m"']);
		expect(widgets[3]?.[1]).toBeUndefined();
	});

	it('跨年冷却日期（en-GB 无逗号年份）正确转为中文日期', () => {
		const notice = zhMessage(
			'Bifrost: p/m returned a billing or usage limit.\nprovider p paused until 27 Dec 2027, 3:30 PM (in 2 hr).\nBifrost cooldown; provider reset time not confirmed.',
		);
		expect(notice).toContain('2027年12月27日');
		expect(notice).toContain('15:30');
		expect(notice).not.toContain('2027,');
	});

	it('withChineseUi 翻译通知 entry 数据与命令抛出的错误（保留抛出语义）', () => {
		const appended: Array<[unknown, unknown]> = [];
		const commands = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			on: () => {},
			registerCommand: (
				name: string,
				options: { handler: (...args: unknown[]) => unknown },
			) => {
				commands.set(name, options.handler);
			},
			registerTool: () => {},
			appendEntry: (customType: unknown, data: unknown) => {
				appended.push([customType, data]);
			},
		};
		const wrapped = withChineseUi(fakePi as never) as unknown as {
			appendEntry: (type: unknown, data: unknown) => void;
			registerCommand: (name: string, options: Record<string, unknown>) => void;
		};
		wrapped.appendEntry('bifrost-notice', {
			title: 'Init',
			message: 'partial results were not saved.',
			level: 'warning',
		});
		expect(appended[0]?.[1]).toMatchObject({
			title: '初始化',
			message: '部分结果未保存。',
		});
		wrapped.registerCommand('model-router', {
			handler: () => {
				throw new Error(
					'Bifrost Auto is disabled or pinned; turn it on or select Auto again before routing.',
				);
			},
		});
		const handler = commands.get('model-router')!;
		expect(() => handler('', {})).toThrow(/Auto 已关闭或被钉住/);
	});
});
