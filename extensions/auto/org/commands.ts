/**
 * `/org` 的公开命令声明表 —— 面板内帮助（`?`）与 `/org` 文本帮助的**唯一来源**
 * （ADR-0139 D6：帮助从同源声明列出全部公开命令、参数、用法及说明）。
 *
 * 只列真正的命令；纯 TUI 操作（看板里的 `Space`/`w`/`x` 等）不伪装成命令，
 * 它们出现在看板 footer 与各页说明里。
 */
export type OrgCommand = { usage: string; description: string; lead?: string; draft?: string };

export const orgCommands: readonly OrgCommand[] = [
	{ usage: '/org', description: '打开任务看板（人类操作台；非交互终端显示本帮助）' },
	{
		usage: '/org on',
		description: '上岗（先 /control on 建好控制 socket）',
	},
	{ usage: '/org off', description: '离岗' },
	{
		usage: '/org wake <成员名> [org名]',
		description: '叫醒睡眠成员（看板当面按 w 不受门禁）',
	},
	{
		usage: '/org abort <成员名> [org名]',
		description: '中断其当前轮（看板按 x 同款）',
	},
	{
		usage: '/org urgent <成员名> <内容|任务号> [--hard]',
		description: '把紧急事项插给在岗成员（--hard 先中断）',
	},
	{
		usage: '/org retry <任务编号> [成员名]',
		description: '重新投递给尚未交付的参与者',
	},
	{ usage: '/org orgs', description: '列出本机全部组织及我所属' },
	{
		usage: '/org list [org名]',
		description: '列出组织概览；指定 org 时列出成员与任务清单',
	},
	{ usage: '/org create <org名>', description: '创建组织（登记本目录为负责人）' },
	{
		usage: '/org join <org名> [--inherit|--fresh|--exit]',
		description: '加入组织（历史同名回归需三选一）',
	},
	{ usage: '/org leave <org名> [--confirm]', description: '退出组织（确认后离开）' },
	{
		usage: '/org kick <成员名> [org名] [--confirm]',
		description: '踢退成员（保留历史档案；负责人不可踢）',
	},
	{
		usage: '/org transfer <新负责人名> [org名] [--confirm]',
		description: '转移负责人（需 --confirm；原负责人降为普通成员）',
	},
	{ usage: '/org delete <org名>', description: '删除组织（先归档，人类操作）' },
	{ usage: '/org rename <旧名> <新名>', description: '公司改名（目录与账本同步迁移）' },
	{
		usage: '/org status|fleet [org]',
		description: '组织视角：状态 / 成员清单',
		lead: '组织视角：',
		// `status|fleet` 是互斥二选一，回填整段会得到不可执行的命令 → 只回填可继续编辑的其一
		draft: '/org status ',
	},
	{
		usage: '/org health [org]',
		description: '配置检查（缺失项 + 怎么补）',
		lead: '组织视角：',
	},
	{
		usage: '/org settings [org]',
		description: '查看组织设置（背景/策略/自动唤醒/词表/成员信息）',
		lead: '组织视角：',
	},
	{
		usage: '/org set <键> <值…> [--org <org名>]',
		description:
			'改设置：auto-wake|background|policy|tags|member-tags|launch-args|profile|territory|tag-mode|route-mode|advisor-model|min-confidence',
	},
	{ usage: '/org tasks [org]', description: '组织视角：任务清单', lead: '组织视角：' },
	{ usage: '/org my-tasks [org]', description: '组织视角：我参与的任务', lead: '组织视角：' },
	{
		usage: '/org task|show <任务号> [org名]',
		description: '查看任务详情（子任务/交付/验收/动态）',
		lead: '组织视角：',
	},
	{
		usage: '/org dispatch <标题> --to <成员>:<描述> [--item <清单项>]… [--bg <背景>] [--due <时间>] [--org <org名>]',
		description: '创建并派发任务（负责人单方生效；非负责人走握手）',
		lead: '派发人侧：',
	},
	{ usage: '/org reconcile [org]', description: '补投影 + 完成未交付提醒 + 超期弱提示' },
	{ usage: '/org accept <任务号> <子任务号>', description: '握手同意', lead: '处理人侧：' },
	{
		usage: '/org reject <任务号> <子任务号> <原因>',
		description: '拒绝子任务',
		lead: '处理人侧：',
	},
	{ usage: '/org claim <任务号> <子任务号>', description: '认领子任务', lead: '处理人侧：' },
	{
		usage: '/org report <任务号> <子任务号> <摘要> [--file 路径[:行]]',
		description: '汇报交付',
		lead: '处理人侧：',
	},
	{ usage: '/org approve <任务号> [说明]', description: '验收通过', lead: '派发人侧：' },
	{ usage: '/org return <任务号> <原因>', description: '打回', lead: '派发人侧：' },
	{ usage: '/org cancel <任务号>', description: '取消任务', lead: '派发人侧：' },
	{
		usage: '/org reassign <任务号> <子任务号> <agent> [--replace]',
		description: '改派',
		lead: '派发人侧：',
	},
	{ usage: '/org consent-cancel <任务号>', description: '处理人同意取消' },
	{ usage: '/org help', description: '打印这份文本帮助（与面板内 `?` 帮助同源）' },
];

/** `/org` 文本帮助（非交互终端 / 打印模式）——与面板帮助同源 */
export function renderOrgHelpText(): string {
	const lines = ['## /org（agent 组织）'];
	for (const command of orgCommands)
		lines.push(`- \`${command.usage}\` ${command.lead ?? ''}${command.description}`);
	return lines.join('\n');
}
