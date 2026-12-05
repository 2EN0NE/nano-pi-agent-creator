import { randomUUID } from 'node:crypto';
import { stripTerminalSequences } from '@earendil-works/pi-tui';

const TTL_MS = 5 * 60_000;
const BARE_METHOD_ID = /^[A-Za-z0-9_.-]+$/;
export type MethodScope = 'user' | 'project';

function formatMethodId(id: string): string {
	return BARE_METHOD_ID.test(id)
		? id
		: JSON.stringify(id).replace(
				/[\u007f-\u009f\u2028\u2029]/g,
				(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
			);
}

export function deleteMethodCommand(scope: MethodScope, methodId: string): string {
	return `/custom-compaction-setting delete-method --scope ${scope} --id ${formatMethodId(methodId)}`;
}

export function parseDeleteMethodArgs(args: string) {
	const match = /^--scope\s+(user|project)\s+--id\s+(.+)$/.exec(args.trim());
	if (!match) return;
	const [, scope, id] = match;
	if (BARE_METHOD_ID.test(id)) return { scope: scope as MethodScope, methodId: id };
	if (!id.startsWith('"')) return;
	try {
		const methodId: unknown = JSON.parse(id);
		if (typeof methodId === 'string') return { scope: scope as MethodScope, methodId };
	} catch (error) {
		// Invalid user-supplied quoting: the command handler reports usage without executing.
		if (!(error instanceof SyntaxError)) throw error;
	}
}

export function createDeleteMethodMenu(now = Date.now) {
	const displays = new Map<string, { id: string; owner: string; expires: number }>();
	return {
		show(owner: string, scope: MethodScope, methodId: string, label: string) {
			const command = deleteMethodCommand(scope, methodId);
			const id = randomUUID();
			const time = now();
			for (const [key, display] of displays) {
				if (display.expires <= time) displays.delete(key);
			}
			displays.set(command, { id, owner, expires: time + TTL_MS });
			return `custom-compaction · ${scope === 'project' ? '项目级' : '用户级'} · ${stripTerminalSequences(label).replace(/\s+/g, ' ')} (${formatMethodId(methodId)})\n展示：${id}\n1. 发起删除方法（执行前仍需确认）`;
		},
		resolve(owner: string, id: string, number: string) {
			if (number !== '1') return;
			for (const [command, display] of displays) {
				if (display.id === id && display.owner === owner && display.expires > now())
					return command;
			}
		},
		clear() {
			displays.clear();
		},
	};
}
