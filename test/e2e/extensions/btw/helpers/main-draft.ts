import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	pi.registerShortcut('alt+g', {
		description: 'Open BTW with a known draft still in the main editor',
		handler: (ctx) => {
			ctx.ui.setEditorText('main-draft-before-btw');
			pi.sendUserMessage('/btw', { expandPromptTemplates: true });
		},
	});
}
