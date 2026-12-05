import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	pi.registerCommand('cc-test-session', {
		handler: async (id, ctx) => {
			if (id !== 'alpha' && id !== 'beta') throw new Error('Unknown fixture session');
			const result = await ctx.switchSession(join(ctx.cwd, `${id}.jsonl`));
			if (result.cancelled) throw new Error(`Fixture session switch cancelled: ${id}`);
		},
	});
}
