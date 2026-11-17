import { createHash } from 'node:crypto';

interface Message {
	role: string;
	content: any;
	toolCallId?: string;
	[key: string]: any;
}

/**
 * 恢复指针的登记点：由管线注入 `store.put`。
 *
 * 不注入时保持旧行为（只打标记、不给指针）——但那样 bash/grep 的原文就永久丢了，
 * 与 ADR-0103 D1「凡出现 recover_context 必可恢复」同一纪律，故管线总会注入。
 */
export interface DeltaRecovery {
	/** 登记原文，返回 id。 */
	put: (text: string) => string;
}

export function deltaCompress(
	msg: Message,
	hashStore: Map<string, string>,
	recovery?: DeltaRecovery,
): Message | null {
	const text = extractToolText(msg);
	if (!text || text.length < 200) return null;

	if (!msg.toolCallId) return null;
	const id = msg.toolCallId;
	const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);

	const previousHash = hashStore.get(`${id}:hash`);

	if (previousHash === hash) {
		const stub = withRecovery(
			`[unchanged from previous call — ${text.length} chars]`,
			text,
			recovery,
		);
		// 加指针后没有净收益就保留原文（不产出比原文更长的「压缩」）
		if (stub.length >= text.length) return null;
		return replaceContent(msg, stub);
	}

	if (previousHash) {
		const previousText = hashStore.get(`${id}:text`) ?? '';
		const diff = computeLineDiff(previousText, text);
		if (diff && diff.length < text.length * 0.5) {
			const marker = withRecovery(`[delta from previous]\n${diff}`, text, recovery);
			hashStore.set(`${id}:hash`, hash);
			hashStore.set(`${id}:text`, text);
			// 同上：加指针后不再省字符就保留原文（下一轮会命中 unchanged 分支）
			if (marker.length >= text.length) return null;
			return replaceContent(msg, marker);
		}
	}

	hashStore.set(`${id}:hash`, hash);
	hashStore.set(`${id}:text`, text);
	return null;
}

/** 标记 + 恢复指针（未注入 store 时退化为「只打标记」）。 */
function withRecovery(marker: string, text: string, recovery?: DeltaRecovery): string {
	if (!recovery) return marker;
	return `${marker}\n[full original: recover_context("${recovery.put(text)}")]`;
}

function extractToolText(msg: Message): string | null {
	if (typeof msg.content === 'string') return msg.content;
	if (Array.isArray(msg.content)) {
		const textBlock = msg.content.find((c: any) => c.type === 'text' && c.text);
		return textBlock?.text ?? null;
	}
	return null;
}

function replaceContent(msg: Message, text: string): Message {
	if (typeof msg.content === 'string') {
		return { ...msg, content: text };
	}
	return {
		...msg,
		content: msg.content.map((c: any) => (c.type === 'text' ? { ...c, text } : c)),
	};
}

function computeLineDiff(previous: string, current: string): string | null {
	if (!previous) return null;

	const prevLines = previous.split('\n');
	const currLines = current.split('\n');

	const added: string[] = [];
	const removed: string[] = [];

	const prevSet = new Set(prevLines);
	const currSet = new Set(currLines);

	for (const line of currLines) {
		if (!prevSet.has(line) && line.trim()) added.push(`+ ${line}`);
	}
	for (const line of prevLines) {
		if (!currSet.has(line) && line.trim()) removed.push(`- ${line}`);
	}

	if (added.length === 0 && removed.length === 0) return null;
	if (added.length + removed.length > currLines.length * 0.7) return null;

	return [...removed.slice(0, 10), ...added.slice(0, 10)].join('\n');
}
