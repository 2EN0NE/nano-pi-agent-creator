/** 快照指纹（共享）：同一份数据 → 同一个指纹，用于「三份产物同源」的凭据。 */

import { createHash } from 'node:crypto';

export function fingerprintOf(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
