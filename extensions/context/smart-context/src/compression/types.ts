/** 替换形态计数（ADR-0103 D5）：替换成了什么，不只是省了多少字符 */
export interface ReplacementForms {
	/** 摘要 + recover 提示（高相关路径） */
	summary: number;
	/** 摘要 + recover 提示，带 low-relevance 前缀 */
	lowRelevance: number;
	/** 大工具输出裁头 + recover 提示 */
	stub: number;
	/** 确定性结构压缩（日志折叠/重复行/JSON 紧凑），只去冗余 */
	trim: number;
	/** 跨轮工具输出差量（与上一次同名调用比，含「未变」短接） */
	delta: number;
}

export interface CompressorStats {
	turnsProcessed: number;
	totalSaved: number;
	ratio: number;
	haikuCalls: number;
	haikuCacheHits: number;
	storedItems: number;
	forms: ReplacementForms;
}
