const settings = '/custom-compaction-setting';
export const compactionCommands = [
	{ usage: settings, description: '打开压缩策略设置。' },
	{
		usage: `${settings} delete-method --scope <user|project> --id <方法>`,
		draft: `${settings} delete-method --scope `,
		description: '删除明确配置层中的方法；提交后仍须确认。',
	},
	{
		usage: `${settings} delete-menu --scope <user|project> --id <方法>`,
		draft: `${settings} delete-menu --scope `,
		description: '生成指定方法的编号菜单，不执行。',
	},
	{
		usage: `${settings} resolve-option <展示> <编号>`,
		draft: `${settings} resolve-option `,
		description: '解析当次展示的编号，不执行。',
	},
	{
		usage: '/custom-compact [方法名]',
		draft: '/custom-compact ',
		description: '手动触发压缩；不指定方法时打开选择器。',
	},
	{
		usage: '/custom-compaction-rule',
		draft: '/custom-compaction-rule',
		description: '为最近命中的自动规则提交明确方法反馈，或查看/采纳/撤销规则提升候选。',
	},
] as const;
