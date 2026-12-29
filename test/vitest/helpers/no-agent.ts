/**
 * 免确认模式测试辅助（ADR-0161）
 *
 * 单段生效后「进入模式」不再是 `arm()`，而是「带 flag + 未 suspended」。所有用例统一走
 * `initNoAgent` + 翻 flag，保证测试与生产路径读同一个判据（`pi.getFlag` 回读）。
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { vi } from 'vitest';

type AnyFn = (...args: unknown[]) => unknown;

export const FLAG = 'no-agent-confirm';

export interface FakePi {
	pi: ExtensionAPI;
	flags: Record<string, unknown>;
	handlers: Map<string, AnyFn[]>;
	commands: Map<string, AnyFn>;
	emit(event: string, payload?: unknown, ctx?: unknown): Promise<unknown[]>;
}

export function makeFakePi(initial: Record<string, unknown> = {}): FakePi {
	const flags: Record<string, unknown> = { ...initial };
	const handlers = new Map<string, AnyFn[]>();
	const commands = new Map<string, AnyFn>();
	const pi = {
		registerFlag(name: string, opts: { default?: unknown }) {
			flags[name] ??= opts.default;
		},
		getFlag(name: string) {
			return flags[name];
		},
		registerCommand(name: string, def: { handler: AnyFn }) {
			commands.set(name, def.handler);
		},
		registerTool() {},
		on(event: string, handler: AnyFn) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		exec: async () => ({ stdout: '', stderr: '', code: 0 }),
	} as unknown as ExtensionAPI;
	return {
		pi,
		flags,
		handlers,
		commands,
		async emit(event, payload, ctx) {
			const list = handlers.get(event) ?? [];
			const out: unknown[] = [];
			for (const h of list) out.push(await h(payload ?? {}, ctx));
			return out;
		},
	};
}

/** 清空 globalThis 上的模式状态（用例间隔离；状态挂在 globalThis 是有意为之） */
export function resetNoAgentState(): void {
	const holder = globalThis as unknown as Record<string, unknown>;
	delete holder.__piNoAgentConfirmState;
	delete holder.__confirmGateApi;
	delete holder.__noAgentConfirmApi;
}

/** 假 ctx：默认 TUI 在场、ui 五方法都是可断言的桩（`confirm` 返回 true 以便区分透传与降级） */
export function makeCtx(
	opts: { ui?: Record<string, unknown>; ctx?: Record<string, unknown> } = {},
) {
	const ui: Record<string, unknown> = {
		select: async () => undefined,
		confirm: async () => true,
		input: async () => undefined,
		editor: async () => undefined,
		custom: async () => null,
		notify: vi.fn(),
		setStatus: vi.fn(),
		...opts.ui,
	};
	const ctx = {
		hasUI: true,
		mode: 'tui',
		cwd: '/tmp/project',
		...opts.ctx,
		ui,
	};
	return { ctx: ctx as unknown as ExtensionContext, ui };
}
