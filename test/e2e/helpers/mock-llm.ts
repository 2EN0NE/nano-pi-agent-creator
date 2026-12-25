/**
 * Mock LLM Provider — 共享测试辅助扩展
 *
 * 注册虚假 LLM provider，使 pi 无需真实 API Key 即可启动，
 * 让扩展的 session_start / 命令注册等流程可以完整执行。
 *
 * 默认回复："Mock LLM is ready."
 *
 * 使用方式（在 smoke.test.sh 中）：
 *   run_pi_and_check --extensions "mock-llm,目标扩展" --prompt "hi"
 *
 * 通过在依赖列表中列出 "mock-llm" 即可自动纳入沙箱。
 * （run_pi_and_check 会从 test/e2e/helpers/ 搜索扩展文件）。
 *
 * 架构说明：
 *   registerFauxProvider() 在 pi-ai 层注册了 stream/streamSimple 函数，
 *   然后通过 pi.registerProvider() 将模型同步到 ModelRegistry，
 *   使 ctx.modelRegistry.find() 和 pi.setModel() 可以正常工作。
 */

import { registerFauxProvider } from '@earendil-works/pi-ai/compat';
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	getSystemMessageText,
} from '@earendil-works/pi-ai';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent';

const MOCK_PROVIDER = 'mock-llm';
const MOCK_MODEL_ID = 'mock-model-1';

// ── MOCK_LLM_TOOL_SCRIPT（ADR-0045 D3）：按脚本注入工具调用 ─────────────────────
//
// 多 agent 自主闭环 e2e 的外置大脑：让"两个真实 pi 进程"能各自按剧本行动
// （A 派发 → B 认领/交付 → A 验收），从而验证**机制支持 agent 自主**。
//
// 注意：本文件被 run-e2e.sh **单文件拷贝**成 `<sandbox>/.pi/extensions/mock-llm/index.ts`，
// 因此纯逻辑必须内联在此（不能拆到同目录文件）。

/** 脚本的一步：一次工具调用、一段文本，或一次**失败收尾**（注入 error / length / aborted） */
export interface ToolScriptStep {
	tool?: string;
	args?: Record<string, unknown>;
	text?: string;
	/**
	 * 注入停止原因：`error`（模型服务报错）/ `length`（输出被截断）/ `aborted`（用户中止）。
	 * 用于验证「失败落点」这类只在故障时出现的分支，不必真去打断进程。
	 */
	stopReason?: 'error' | 'length' | 'aborted';
	errorMessage?: string;
	/**
	 * 响应前挂住多少毫秒（默认 0）：制造「请求仍在途」的时间窗（如验证 Esc 取消在途的
	 * 分支总结）。期间 `signal` 中止会立刻放弃等待（与真实 provider 的流中止同形）。
	 */
	delayMs?: number;
}

/**
 * 解析 `MOCK_LLM_TOOL_SCRIPT`。空/未设置 → 空数组（不影响现有用例）。
 * 非法输入 **fail fast 并注明变量名**——静默跳过会让 e2e 变成"跑了但没验证"。
 */
export function parseToolScript(raw: string | undefined): ToolScriptStep[] {
	if (!raw || !raw.trim()) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (e) {
		throw new Error(
			`MOCK_LLM_TOOL_SCRIPT 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`,
		);
	}
	if (!Array.isArray(parsed)) throw new Error('MOCK_LLM_TOOL_SCRIPT 必须是 JSON 数组');
	return parsed.map((el, i): ToolScriptStep => {
		if (typeof el !== 'object' || el === null) {
			throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}] 必须是对象`);
		}
		const { tool, args, text, stopReason, errorMessage, error, delayMs } = el as {
			tool?: unknown;
			args?: unknown;
			text?: unknown;
			stopReason?: unknown;
			errorMessage?: unknown;
			error?: unknown;
			delayMs?: unknown;
		};
		if (delayMs !== undefined && (typeof delayMs !== 'number' || !(delayMs >= 0))) {
			throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}].delayMs 必须是非负数字`);
		}
		const delay = delayMs as number | undefined;
		const reason = stopReason ?? (typeof error === 'string' ? 'error' : undefined);
		if (reason !== undefined) {
			if (reason !== 'error' && reason !== 'length' && reason !== 'aborted') {
				throw new Error(
					`MOCK_LLM_TOOL_SCRIPT[${i}].stopReason 只接受 error / length / aborted`,
				);
			}
			const message = errorMessage ?? error;
			if (message !== undefined && typeof message !== 'string') {
				throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}].errorMessage 必须是字符串`);
			}
			return {
				text: typeof text === 'string' ? text : '',
				stopReason: reason,
				errorMessage: message as string | undefined,
				delayMs: delay,
			};
		}
		if (text !== undefined) {
			if (typeof text !== 'string') {
				throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}].text 必须是字符串`);
			}
			return { text, delayMs: delay };
		}
		if (typeof tool !== 'string') {
			throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}] 需要 tool（字符串）或 text`);
		}
		if (args !== undefined && (typeof args !== 'object' || args === null)) {
			throw new Error(`MOCK_LLM_TOOL_SCRIPT[${i}].args 必须是对象`);
		}
		return { tool, args: (args ?? {}) as Record<string, unknown>, delayMs: delay };
	});
}

/** 等待 ms 毫秒；`signal` 中止时立刻放弃等待（模拟真实 provider 的流中止） */
function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener('abort', done, { once: true });
	});
}

/** 递归收集请求消息里的全部文本（含嵌套 content 数组） */
function collectText(value: unknown, out: string[]): void {
	if (typeof value === 'string') {
		out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const v of value) collectText(v, out);
		return;
	}
	if (value && typeof value === 'object') {
		for (const v of Object.values(value as Record<string, unknown>)) collectText(v, out);
	}
}

/**
 * 从**请求消息**里抽取运行时占位符的值。
 *
 * 任务号 `M-xxxxxx` 由 org 运行时生成，脚本无法预知，故写 `{{taskId}}` 由这里填。
 */
export function extractScriptVars(messages: unknown): Record<string, string> {
	const texts: string[] = [];
	collectText(messages, texts);
	const taskId = texts.join('\n').match(/\bM-[a-z0-9]{6,}\b/)?.[0] ?? '';
	return { taskId };
}

/** 递归替换 `{{key}}`；未知 key → 空串（不把语法泄漏给模型） */
export function applyVars(value: unknown, vars: Record<string, string>): unknown {
	if (typeof value === 'string') {
		return value.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars[k] ?? '');
	}
	if (Array.isArray(value)) return value.map((v) => applyVars(v, vars));
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = applyVars(v, vars);
		}
		return out;
	}
	return value;
}

/** 成员目录里的脚本文件名（被唤醒进程无法从 env 收脚本，改由 cwd 文件提供；shell 侧按此硬编码，见 smoke.test.sh） */
const TOOL_SCRIPT_FILE = '.mock-llm-script.json';

/**
 * 从 provider 请求里切出**模型当前可见**的技能名（`<available_skills>` 内的 `<name>`）。
 *
 * 只看 replay 后的当前 system prompt：pi 用 section patch 增量更新 system prompt，
 * 历史轮次的 patch 仍留在 messages 里，若直接扫整个 context（含历史 patch），
 * 会把「上一轮广告过、本轮已被裁掉」的技能名也算进来。
 */
function currentSystemTextOf(context: unknown): string {
	const ctx = (context ?? {}) as { messages?: unknown; systemPrompt?: unknown };
	let systemText = typeof ctx.systemPrompt === 'string' ? ctx.systemPrompt : '';
	if (Array.isArray(ctx.messages)) {
		try {
			const head = getCurrentSystemMessage(ctx.messages as never);
			if (head) systemText = getSystemMessageText(head) || systemText;
		} catch {
			// 结构异常时回落 systemPrompt 字段
		}
	}
	return systemText;
}

function advertisedSkillNamesOf(context: unknown): string[] {
	const systemText = currentSystemTextOf(context);
	const out = new Set<string>();
	for (const block of systemText.matchAll(/<available_skills>([\s\S]*?)<\/available_skills>/g)) {
		for (const m of block[1].matchAll(/<name>([^<]*)<\/name>/g)) out.add(m[1].trim());
	}
	return [...out];
}

function readCwdScriptFile(): string | undefined {
	try {
		return readFileSync(join(process.cwd(), TOOL_SCRIPT_FILE), 'utf8');
	} catch {
		return undefined;
	}
}

/** 解析 `MOCK_LLM_COST`：非法 JSON 直接炸（配置错了要立刻可见，不要静默全 0） */
function parseMockCost(
	raw: string | undefined,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
	if (!raw) return undefined;
	const parsed: unknown = JSON.parse(raw);
	const record = parsed as Record<string, unknown>;
	for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
		if (typeof record[key] !== 'number') {
			throw new Error(`MOCK_LLM_COST 缺少数字字段 ${key}：${raw}`);
		}
	}
	return record as { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export default function (pi: ExtensionAPI) {
	// MOCK_LLM_COST='{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3}'：给 mock 的用量配上价目
	// （USD per 1M tokens），并在 message_end 里按 token 数算出 `usage.cost`。
	// 为什么不用模型目录的 `cost` 字段：faux provider 在流里把 `usage.cost` 显式写成 0，
	// pi 核心不会替它重算，于是「折半」类扩展拿到的永远是 0，断言无从下手。
	const mockCost = parseMockCost(process.env.MOCK_LLM_COST);

	const faux = registerFauxProvider({
		provider: MOCK_PROVIDER,
		models: [{ id: MOCK_MODEL_ID, name: 'Mock Model' }],
	});

	// 真 provider 在响应里自带 cost；mock 在这里补齐同一件事，且本扩展先于被测扩展加载
	// （run-e2e 把 mock-llm 排在扩展列表首位）→ 被测扩展看到的是"已计价"的消息。
	if (mockCost) {
		pi.on('message_end', (event) => {
			const message = event.message as unknown as {
				role: string;
				usage?: {
					input?: number;
					output?: number;
					cacheRead?: number;
					cacheWrite?: number;
					cost?: Record<string, number>;
				};
			};
			const usage = message.usage;
			if (message.role !== 'assistant' || !usage) return;
			const cost = {
				input: ((usage.input ?? 0) * mockCost.input) / 1e6,
				output: ((usage.output ?? 0) * mockCost.output) / 1e6,
				cacheRead: ((usage.cacheRead ?? 0) * mockCost.cacheRead) / 1e6,
				cacheWrite: ((usage.cacheWrite ?? 0) * mockCost.cacheWrite) / 1e6,
			};
			return {
				message: {
					...message,
					usage: {
						...usage,
						cost: {
							...cost,
							total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite,
						},
					},
				} as never,
			};
		});
	}

	// MOCK_LLM_TOOL_CALLS=N：注入 N 个 bash 工具调用（长命令路径），
	// 使 chat 区渲染超长工具行（>91 列 → wrap），复现窄终端行定位错位。
	// MOCK_LLM_BASH_COMMAND="..."：自定义注入的 bash 命令（{i} 替换为序号）。
	// 默认仍为 pi-session-tree 的 cat 命令；bash-timeout 用它注入 sleep 验证超时。
	const toolCalls = Number.parseInt(process.env.MOCK_LLM_TOOL_CALLS ?? '0', 10);
	const bashCommand = process.env.MOCK_LLM_BASH_COMMAND ?? '';
	// MOCK_LLM_REPEAT=N：补足 N 个相同响应，用于多条消息构造稳定长树
	// （>20 节点触发面板滚动路径的 e2e 测试，避免 tool call 异步写入的时序不稳定）
	const repeat = Number.parseInt(process.env.MOCK_LLM_REPEAT ?? '0', 10);
	// MOCK_LLM_DANGEROUS_COMMAND="..."：注入危险 bash 命令触发 permission-gate 拦截
	// （树状阻断框 e2e 用）。MOCK_LLM_DANGEROUS_REPEAT=N：前 N 次 agent 请求各触发一次
	// tool call（其后无限返回 text），适配 permission-gate 确认框导致的 turn 边界变化。
	const dangerousCommand = process.env.MOCK_LLM_DANGEROUS_COMMAND;
	const dangerousRepeat = Number.parseInt(process.env.MOCK_LLM_DANGEROUS_REPEAT ?? '1', 10);
	// MOCK_LLM_RECORD_CONTEXT=1：记录每次请求的 context（provider 序列化后的
	// messages）到 stdout，供 e2e 断言"LLM 收到零文本"——invisible continue
	// marker 应已被 context hook 过滤，不出现在任何请求里。
	const recordContext = process.env.MOCK_LLM_RECORD_CONTEXT === '1';
	// MOCK_LLM_DUMP_PAYLOAD=<file>：把每次请求的 messages（JSON 一行/请求）追加到文件，
	// 供 e2e 断言「模型实际收到的内容」——例如压缩是否把长消息换成了占位符。
	// 与 MOCK_LLM_RECORD_CONTEXT 同时使用（后者负责每请求回一句文本，驱动多轮）。
	const dumpPayloadFile = process.env.MOCK_LLM_DUMP_PAYLOAD;
	// MOCK_LLM_DUMP_SYSTEM=<file>：导出每次请求**模型实际收到的 system prompt**（一行/请求）。
	// 供「指导是否真的装进了 system prompt」类用例断言——只看自家日志等于自证。
	const dumpSystemFile = process.env.MOCK_LLM_DUMP_SYSTEM;
	// MOCK_LLM_RECORD_SKILLS=1：把每次请求里**模型实际可见**的技能名导出到 stdout
	// （`[mock-llm-skills] a,b`），供 e2e 断言 preset 的 skills 白名单真的落到了
	// system prompt 上——这层由 pi 渲染，单测只能断言 options 字段，证明不了。
	const recordSkills = process.env.MOCK_LLM_RECORD_SKILLS === '1';
	const INVISIBLE_MARKER = 'custom-compaction:invisible-continue';

	/**
	 * 写一行导出记录。目录不存在时**先建目录**：调用方常写进仓库的 tmp/ 这类
	 * gitignore 目录，干净 checkout（CI）里根本不存在，而 appendFileSync 的 ENOENT
	 * 一旦被吞，就会表现为「导出的文件是空的 → 请求根本没到模型」——结论完全相反。
	 * 写失败仍不阻断请求，但必须喊出来（stderr），否则 e2e 只能看到空文件。
	 */
	const appendDump = (file: string, line: string): void => {
		try {
			mkdirSync(dirname(file), { recursive: true });
			appendFileSync(file, line);
		} catch (error) {
			console.error(`[mock-llm] 导出失败（${file}）：${String(error)}`);
		}
	};

	/**
	 * 把本次请求的 messages 追加到 `MOCK_LLM_DUMP_PAYLOAD`（一行一个请求）。
	 *
	 * 供 e2e 断言「模型实际收到了什么」。**需要导出 payload 的分支都要调**（目前是
	 * `MOCK_LLM_TOOL_SCRIPT` 与 `recordContext` 两支）——历史上它只在 recordContext 分支里，
	 * 脚本化工具调用（MOCK_LLM_TOOL_SCRIPT）的用例因此拿不到 payload，只能退回 grep
	 * 自己的日志（自证）。新增驱动分支时请在这里一并接上。
	 */
	const dumpMessages = (messages: unknown): void => {
		if (!dumpPayloadFile || !Array.isArray(messages)) return;
		appendDump(dumpPayloadFile, `${JSON.stringify(messages)}\n`);
	};

	const dumpSystem = (context: unknown): void => {
		if (!dumpSystemFile) return;
		appendDump(dumpSystemFile, `${JSON.stringify(currentSystemTextOf(context))}\n`);
	};

	// MOCK_LLM_TOOL_SCRIPT：顺序回放脚本（ADR-0045 D3）——多 agent 自主闭环的"外置大脑"。
	// 优先于其它模式（显式 opt-in）。每次 LLM 请求消费一步；用尽后回落到收尾文本，
	// 否则 agent 会因 "No more faux responses queued" 卡住。
	//
	// 回退：环境变量缺失时读 **cwd** 下的 `.mock-llm-script.json`。
	// 用途是 ADR-0048 `E1`——被「唤醒」拉起的成员进程只继承 PATH/HOME/ORG_ROOT，
	// 无法从唤醒者注入 MOCK_LLM_TOOL_SCRIPT；脚本改放成员目录，成员自己读到。
	const script = parseToolScript(process.env.MOCK_LLM_TOOL_SCRIPT ?? readCwdScriptFile());
	if (script.length > 0) {
		let cursor = 0;
		const scriptLoop = async (context: unknown, streamOptions?: { signal?: AbortSignal }) => {
			dumpMessages((context as { messages?: unknown })?.messages);
			dumpSystem(context);
			const vars = extractScriptVars((context as { messages?: unknown })?.messages);
			const step = script[cursor];
			cursor += 1;
			faux.appendResponses([scriptLoop]); // 无限链：后续请求仍有响应
			if (!step) return fauxAssistantMessage('Mock LLM script finished.');
			if (step.delayMs) await waitWithSignal(step.delayMs, streamOptions?.signal);
			if (step.stopReason) {
				return fauxAssistantMessage(applyVars(step.text ?? '', vars) as string, {
					stopReason: step.stopReason as never,
					errorMessage: step.errorMessage,
				});
			}
			if (typeof step.text === 'string') {
				return fauxAssistantMessage(applyVars(step.text, vars) as string);
			}
			// fauxToolCall 的形参类型是 ToolCall["arguments"]（JSON 值），不能直接喂 Record<string, unknown>
			const args = applyVars(step.args ?? {}, vars) as Parameters<typeof fauxToolCall>[1];
			return fauxAssistantMessage([fauxToolCall(step.tool as string, args)], {
				stopReason: 'toolUse' as never,
			});
		};
		faux.setResponses([scriptLoop]);
	} else if (dangerousCommand) {
		let toolsLeft = dangerousRepeat;
		const loop = async () => {
			faux.appendResponses([loop]);
			if (toolsLeft > 0) {
				toolsLeft--;
				return fauxAssistantMessage([fauxToolCall('bash', { command: dangerousCommand })], {
					stopReason: 'toolUse' as never,
				});
			}
			return fauxAssistantMessage('The command has been executed.');
		};
		faux.setResponses([loop]);
	} else if (recordContext) {
		// loop 无限响应：压缩 summarization 请求 + 自动继续 turn 都需要响应，
		// 否则 "No more faux responses queued" 导致 agent 卡住。
		// context 是 { messages: Message[] }（pi-ai Context），非数组。
		// 注意：convertToLlm 会把 custom 消息的 customType 丢弃、content 保留，
		// 故 marker 泄漏的可见信号是「空 user 消息」（marker content 为 []）。
		const loop = async (context: unknown, _options: unknown, state: { callCount: number }) => {
			const messages = (context as { messages?: Array<Record<string, unknown>> })?.messages;
			const hasMarker =
				Array.isArray(messages) && messages.some((m) => m.customType === INVISIBLE_MARKER);
			const emptyUser =
				Array.isArray(messages) &&
				messages.some(
					(m) =>
						m.role === 'user' &&
						(Array.isArray(m.content) ? m.content.length === 0 : !m.content),
				);
			console.log(
				`[mock-llm-context] has-invisible-marker=${hasMarker} empty-user=${emptyUser} call=${state.callCount}`,
			);
			dumpMessages(messages);
			dumpSystem(context);
			faux.appendResponses([loop]);
			// 前 toolCalls 轮返回 bash 工具调用，让 agent 执行产生多轮 entry，
			// 供压缩的 findCutPoint 在多条消息之间切分（单条超长 user 消息无法压缩）。
			if (state.callCount <= toolCalls) {
				return fauxAssistantMessage([
					fauxToolCall('bash', { command: `echo "mock tool call ${state.callCount}"` }),
					{ type: 'text', text: `Tool call ${state.callCount}.` },
				]);
			}
			return fauxAssistantMessage('Mock LLM is ready.');
		};
		faux.setResponses([loop]);
	} else if (toolCalls > 0) {
		const blocks: Parameters<typeof fauxAssistantMessage>[0] = [];
		for (let i = 0; i < toolCalls; i++) {
			const command = bashCommand
				? bashCommand.replaceAll('{i}', String(i))
				: `cat /var/folders/h3/k2s6vqq91nvgbvmxrvdrhlx00000gn/T/pi-session-tree-handoff-${i}.md`;
			blocks.push(
				fauxToolCall('bash', {
					command,
				}),
			);
		}
		blocks.push({ type: 'text', text: 'Tool calls done.' });
		// 无限响应（函数自追加）：工具结果处理后的 agent 后续请求永远返回继续，
		// 避免 "No more faux responses queued" 导致 agent 卡住
		const loop = async () => {
			faux.appendResponses([loop]);
			return fauxAssistantMessage('Continuing.');
		};
		faux.setResponses([fauxAssistantMessage(blocks), loop]);
	} else if (repeat > 0) {
		// 超长回复（>91 列）：复现窄终端 chat 区 wrap 行定位错位
		const LONG_REPLY =
			'This is a very long assistant reply that exceeds the ninety one column terminal width and wraps onto a second physical line in the chat area.';
		faux.setResponses(Array.from({ length: repeat }, () => fauxAssistantMessage(LONG_REPLY)));
	} else if (recordSkills) {
		// 每次请求导出模型可见的技能面（函数自追加 = 无限响应，避免后续请求卡在
		// "No more faux responses queued"）。断言对象是**渲染后的 system prompt**，
		// 从而覆盖 vitest 无法证明的 "options.skills → pi 渲染" 这一段。
		const loop = async (context: unknown) => {
			const names = advertisedSkillNamesOf(context);
			console.log(`[mock-llm-skills] ${names.length > 0 ? names.join(',') : '(none)'}`);
			faux.appendResponses([loop]);
			return fauxAssistantMessage('Mock LLM is ready.');
		};
		faux.setResponses([loop]);
	} else {
		faux.setResponses([fauxAssistantMessage('Mock LLM is ready.')]);
	}

	// 注册到 ModelRegistry，使 ctx.modelRegistry 能通过 find() 找到 mock 模型
	// faux.api 是 registerFauxProvider 内部生成的 UUID（如 faux:1234567890:xxxx），
	// 同时也是 pi-ai 层 stream 函数的注册 key。
	// 模型将 api 设为同一 UUID，使得 pi 调用模型时能正确找到 stream 函数。
	pi.registerProvider(MOCK_PROVIDER, {
		name: 'Mock LLM Provider',
		api: faux.api as ProviderConfig['api'],
		baseUrl: 'http://localhost:0',
		apiKey: 'mock-key-noop',
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name ?? m.id,
			api: faux.api as ProviderConfig['api'],
			provider: MOCK_PROVIDER,
			apiKey: 'mock-key-noop',
			baseUrl: 'http://localhost:0',
			input: m.input ?? (['text', 'image'] as const),
			reasoning: m.reasoning ?? false,
			cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: m.contextWindow ?? 128000,
			maxTokens: m.maxTokens ?? 16384,
		})),
	});

	pi.on('session_start', async (_event, ctx) => {
		const model = ctx.modelRegistry.find(MOCK_PROVIDER, MOCK_MODEL_ID);
		if (model) {
			const ok = await pi.setModel(model);
			if (!ok) {
				console.error('[mock-llm] FAILED to switch to mock model');
			}
		} else {
			console.error('[mock-llm] mock model not found in registry');
		}
	});
}
