/**
 * 内置默认值（三层锚点见 ADR-0113 D5）。
 *
 * 合并顺序：内置默认 ← 用户级 ← **仓库级（锚 repoRoot）**。仓库级只用来覆盖归并策略
 * 与登记表；写入一律落用户级（见 `config/store.ts`）。
 */

export interface TimeJournalConfig {
	/** 双轨聚类的合并 gap。 */
	gaps: { humanMinutes: number; agentSeconds: number };
	/** `idle-suspect` 的区间层阈值。 */
	idleSuspectMinutes: number;
	/** 临时/测试路径的噪声规则（`$TMPDIR` 会被展开成实际临时目录）。 */
	noisePatterns: string[];
	/** 导出保留份数（两个落点各自计数）。 */
	export: { retention: number };
}

export const NOISE_BUCKET = '__noise__';
export const UNGROUPED_BUCKET = '__ungrouped__';

export const DEFAULT_CONFIG: TimeJournalConfig = {
	gaps: { humanMinutes: 10, agentSeconds: 60 },
	idleSuspectMinutes: 5,
	noisePatterns: [
		'$TMPDIR',
		'/var/folders/',
		'/private/var/',
		'/tmp/',
		'**/.pi/tmp/**',
		'**/pi-clone-test-*',
	],
	export: { retention: 20 },
};
