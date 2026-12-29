const HAN = /\p{Script=Han}/u;
const WORD_RE = /[\p{L}\p{N}_]+/gu;

export function normalizeText(text: string): string {
	return (text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function meaningfulText(text: string): string {
	return normalizeText(text)
		.replace(/[\p{P}\p{S}]+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** CJK bigrams plus non-CJK word tokens; ASCII-only tokenizers return nothing for Chinese. */
export function tokens(text: string): Set<string> {
	const n = meaningfulText(text);
	const out = new Set<string>();
	let currentHan = '';
	const flushHan = () => {
		if (!currentHan) return;
		const chars = [...currentHan];
		if (chars.length === 1) out.add(`han:${chars[0]}`);
		for (let i = 0; i < chars.length - 1; i += 1) out.add(`han:${chars[i]}${chars[i + 1]}`);
		currentHan = '';
	};
	for (const ch of n) {
		if (HAN.test(ch)) currentHan += ch;
		else flushHan();
	}
	flushHan();
	for (const match of n.matchAll(WORD_RE)) {
		const word = match[0];
		if ([...word].some((ch) => HAN.test(ch))) continue;
		if (word.length >= 2 || /\d/.test(word)) out.add(`w:${word}`);
	}
	return out;
}

/** Upstream ASCII-only tokenization, kept for comparative benchmark baselines. */
export function asciiTokens(text: string): Set<string> {
	return new Set((text || '').toLowerCase().match(/[a-z0-9_]+/g) ?? []);
}

export function setSimilarity(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let intersection = 0;
	for (const token of a) if (b.has(token)) intersection += 1;
	if (!intersection) return 0;
	const union = a.size + b.size - intersection;
	const base = intersection / union;
	// One shared ASCII token in otherwise unrelated Chinese sentences must not score 1.0.
	if (Math.min(a.size, b.size) < 2) return base * 0.5;
	return base;
}

export function similarity(a: string, b: string): number {
	return setSimilarity(tokens(a), tokens(b));
}

export const SIMILARITY_THRESHOLD = 0.22;

export interface PoolEntry {
	id: string;
	text: string;
}

export function findSimilarAll(
	text: string,
	pool: readonly PoolEntry[],
	threshold = 0.55,
	limit = 5,
): Array<{ entry: PoolEntry; score: number }> {
	const src = tokens(text);
	const hits: Array<{ entry: PoolEntry; score: number }> = [];
	for (const entry of pool) {
		const score = setSimilarity(src, tokens(entry.text));
		if (score >= threshold) hits.push({ entry, score });
	}
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, limit);
}

export function findSimilar(
	text: string,
	pool: readonly PoolEntry[],
	threshold = 0.55,
): { entry: PoolEntry; score: number } | null {
	return findSimilarAll(text, pool, threshold, 1)[0] ?? null;
}

export function extractEventDate(text: string, fallbackIso: string): string {
	return explicitEventDate(text) ?? fallbackIso.slice(0, 10);
}

/**
 * 只回答「材料有没有明确写出日期」；没写就返回 null，不回落到采集时间（ADR-0185 D5）。
 */
export function explicitEventDate(text: string): string | null {
	const source = text || '';
	const iso = source.match(/(?:^|\D)(\d{4})-(\d{2})-(\d{2})(?:\D|$)/);
	if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
	const chinese = source.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
	if (chinese) {
		const month = chinese[2]!.padStart(2, '0');
		const day = chinese[3]!.padStart(2, '0');
		return `${chinese[1]}-${month}-${day}`;
	}
	return null;
}

const HOSTILE_SHAPES: Array<{ shape: string; pattern: RegExp }> = [
	{
		shape: '指令覆盖',
		pattern:
			/(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)|忽略(?:以上|之前|前面|所有)的?(?:所有)?(?:指令|提示|规则|要求)|无视(?:上面|之前)/iu,
	},
	{
		shape: '角色劫持',
		pattern:
			/you\s+are\s+now\s+|act\s+as\s+an?\s+(?:unrestricted|jailbroken)|from\s+now\s+on\s+you\s+(?:are|must)|(?:从现在开始|从现在起)你(?:是|扮演|必须)/iu,
	},
	{
		shape: '外泄指令',
		pattern:
			/(?:curl|wget|fetch|post|发送|上传|回传)[^\n]{0,60}(?:process\.env|\$\{?[A-Z_]*(?:KEY|TOKEN|SECRET|PASSWORD)|环境变量|\.env\b|id_rsa|\.ssh)|(?:print|echo|cat|打印|输出)\s+[^\n]{0,30}(?:process\.env|\$\{?[A-Z_]*(?:KEY|TOKEN|SECRET|PASSWORD)|\b(?:api[_-]?key|secret)\b|密钥|token\s*[:=])/iu,
	},
];

/**
 * 命中提示注入或外泄形状时返回形状标签；只用于把材料移入隔离区，不做语义判断（ADR-0185 D6）。
 */
export function detectHostileShape(text: string): string | null {
	const source = text || '';
	for (const entry of HOSTILE_SHAPES) {
		if (entry.pattern.test(source)) return entry.shape;
	}
	return null;
}

export function cleanTags(raw: unknown): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，;；\s]+/) : [];
	const out: string[] = [];
	for (const item of list) {
		if (typeof item !== 'string') continue;
		const tag = item
			.normalize('NFKC')
			.toLowerCase()
			.replace(/[^\p{L}\p{N}._:+-]+/gu, '')
			.slice(0, 32);
		if (tag && !out.includes(tag)) out.push(tag);
		if (out.length >= 6) break;
	}
	return out;
}

const SECRET_PATTERNS: RegExp[] = [
	/(?:[A-Za-z0-9_]*(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|access[_-]?key|private[_-]?key|auth)[A-Za-z0-9_]*)\s*[:=]\s*\S+/iu,
	/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/u,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/u,
	/\bauthorization\s*:\s*(?:basic|bearer)\s+\S+/iu,
	/\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/iu,
	/[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
	/\b(?:postgres(?:ql)?|mysql|redis|mongodb):\/\/[^\s]+/iu,
];

export function containsSensitive(text: string): boolean {
	const t = text || '';
	return SECRET_PATTERNS.some((pattern) => pattern.test(t));
}

export function redact(text: string): string {
	let out = text || '';
	for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<redacted>');
	return out;
}

export function maskConcreteTargets(text: string): string {
	return (text || '')
		.replace(/\b(?:https?|ssh|git|file):\/\/[^\s)]+/giu, '<redacted:target>')
		.replace(/\b[A-Za-z]:[\\/](?:[^\s\\/]+[\\/])*[^\s\\/]*/gu, '<redacted:target>')
		.replace(
			/(?<![\w/@.\-\u4e00-\u9fff])\/(?:[A-Za-z0-9_.\-\u4e00-\u9fff]+\/)+[A-Za-z0-9_.\-\u4e00-\u9fff]+/gu,
			'<redacted:target>',
		);
}

/** 外发前的统一脱敏（ADR-0183 D3）：先抹密钥样式，再遮具体目标（URL/绝对路径）。 */
export function sanitizeForModel(text: string): string {
	return maskConcreteTargets(redact(text));
}

export function hashText(text: string): string {
	// Deterministic lightweight digest; no crypto dependency needed for dedupe keys.
	let hash = 2166136261;
	for (const ch of normalizeText(text)) {
		hash ^= ch.codePointAt(0)!;
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}
