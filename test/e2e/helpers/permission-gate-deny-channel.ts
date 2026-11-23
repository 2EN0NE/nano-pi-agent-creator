import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** 真实外部确认 API 的测试客户端，不替换 Pi 或 permission-gate 的任何接口。 */
export default function (pi: ExtensionAPI) {
	pi.on('before_agent_start', () => {
		const api = (
			globalThis as typeof globalThis & {
				__permissionGateApi: {
					onPendingRequest(
						cb: (req: { command: string; requestId: string }) => void,
					): () => void;
					confirm(id: string, decision: 'deny'): Promise<boolean>;
				};
			}
		).__permissionGateApi;
		const unsubscribe = api.onPendingRequest((request) => {
			if (request.command !== 'rm -rf ./pg-audit-external') return;
			unsubscribe();
			// 通知是同步的；待确认请求在通知返回后才安装 resolver。
			queueMicrotask(() => void api.confirm(request.requestId, 'deny'));
		});
	});
}
