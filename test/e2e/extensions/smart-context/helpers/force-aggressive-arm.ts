/**
 * e2e 辅助：把 smart-context 的 compression-aggression 实验强制锁在 aggressive 臂。
 *
 * 为什么需要：这台 e2e 要复现的现场是「摘要器不可用 + 压缩真的在跑」。
 * 而压缩是否真的跑由臂决定 —— `balanced` 在 prompt cache 活跃时会整体让位
 * （`compressDespiteCache: false`），faux provider 会把每轮都报成 cacheWrite > 0，
 * 于是 balanced 下管线什么都不做，用例会**假绿**（看起来没占位符，其实是没压缩）。
 *
 * 必须在 pi-lab 与 smart-context 之后加载（session_start 按扩展加载顺序执行，
 * 后者才注册好实验）。
 *
 * 找不到实验时**直接抛错**，不靠 console 打一行了事：锁不上臂 ⇒ 退回 balanced ⇒ 缓存活跃下
 * 管线什么都不压 ⇒ 用例会「绿」得毫无意义（假绿）。抛错能让 e2e 当场红灯。
 */
export default function (pi: any) {
	pi.on('session_start', async () => {
		const mgr = (globalThis as any).__labApi?.getExperimentManager?.();
		const exp = mgr?.getExperiment?.('compression-aggression');
		if (!exp) {
			throw new Error(
				'force-aggressive-arm: compression-aggression 实验未注册（pi-lab 缺失或加载顺序不对）',
			);
		}
		exp.forceArm('aggressive');
	});
}
