import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	let runs = 0;
	pi.on('agent_settled', (_event, ctx) => {
		ctx.ui.notify(`SPIN_TEST_SETTLED_${++runs}`, 'info');
	});
}
