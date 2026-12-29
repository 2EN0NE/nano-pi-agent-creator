import { MIN_INTERVAL_HOURS, MIN_RECORDS } from './limits.ts';
import type { SleepConfig } from './types.ts';

function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

/** 用户可见时间统一按本机时区显示；存储仍保留 UTC ISO。 */
export function formatLocalTime(iso: string, options: { seconds?: boolean } = {}): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const base = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
	return options.seconds === false ? base : `${base}:${pad2(date.getSeconds())}`;
}

export function formatLocalDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 本机时区的日历日（YYYY-MM-DD）：夜间窗口键按本机时间解释（ADR-0185 D7 / 平台时区约定）。 */
export function localDay(now: Date): string {
	return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function statusLabel(status: 'ok' | 'failed' | 'skipped'): string {
	if (status === 'ok') return '成功';
	if (status === 'failed') return '失败';
	return '跳过';
}

export function describeRunReason(reason: string): string {
	if (reason.startsWith('http-')) {
		const code = Number(reason.slice(5));
		if (Number.isFinite(code)) {
			if (code === 401) return '鉴权失败（401）';
			if (code === 403) return '无权限（403）';
			if (code === 404) return '端点或模型不存在（404）';
			if (code >= 500) return `整理服务错误（${code}）`;
			return `请求被拒绝（HTTP ${code}）`;
		}
	}
	if (reason.startsWith('candidates-unparseable')) return '模型返回不是候选 JSON';
	switch (reason) {
		case 'ok':
			return '整理成功';
		case 'empty-response':
			return '模型返回空正文';
		case 'invalid-response-body':
			return '响应不是有效 JSON';
		case 'timeout':
			return '请求超时';
		case 'fetch-failed':
			return '无法连接整理服务';
		case 'no-materials':
			return '没有可整理的材料';
		case 'no-candidates':
			return '本轮没有可提炼的候选';
		case 'records-exceed-input-limit':
			return '材料超过单次输入上限';
		case 'call-limit-reached':
			return '本窗口调用次数已用完';
		case 'run-locked':
			return '已有整理任务在运行';
		case 'no-authorized-projects':
			return '没有已授权且有材料的项目';
		case 'endpoint-unconfigured':
			return '整理端点未配置';
		case 'endpoint-invalid':
			return '整理端点地址无效';
		case 'model-unconfigured':
			return '整理模型未配置';
		case 'credential-missing':
			return '凭证环境变量未设置';
		case 'remote-not-authorized':
			return '远端服务未授权';
		case 'remote-requires-https':
			return '远端地址必须使用 HTTPS';
		case 'schedule-paused':
			return '夜间整理已暂停';
		case 'outside-window':
			return '不在夜间时间窗口';
		case 'already-ran-window':
			return '本窗口自动整理已执行过';
		case 'below-record-floor':
			return '待整理材料不足记录下限';
		case 'too-soon':
			return '距上次整理不足最小间隔';
		case 'schedule-gate-disabled':
			return '调度总控已禁用';
		case 'schedule-skipped-once':
			return '已设置单次跳过';
		case 'schedule-gate-unreadable':
			return '调度总控不可读取';
		case 'env-file-insecure':
			return '私有调度凭证权限过宽';
		case 'env-file-invalid':
			return '私有调度凭证格式无效';
		case 'no-env-file':
			return '未设置私有调度凭证';
		default:
			if (reason.startsWith('capture-')) return '当前项目未授权采集';
			return reason;
	}
}

/** 最后尝试的一行摘要：UTC ISO 转本地时间；只有真的发生过连锁跳过才拼「连续跳过」。 */
export function describeAttempt(attempt: { at: string; reason: string }, skipCount = 0): string {
	const when = formatLocalTime(attempt.at, { seconds: false });
	const reason = `${describeRunReason(attempt.reason)}（${attempt.reason}）`;
	return skipCount > 0 ? `${when} ${reason} · 连续跳过 ${skipCount} 次` : `${when} ${reason}`;
}

export function runFailureHint(reason: string, llm?: SleepConfig['llm'], detail?: string): string {
	if (reason.startsWith('http-')) {
		const code = Number(reason.slice(5));
		if (code === 401)
			return '服务返回 401：凭证缺失或被拒绝。检查凭证环境变量是否在当前进程设置；依赖 Pi 登录的模型不能在独立入口复用。';
		if (code === 403) return '服务返回 403：凭证已提供但无权限。检查密钥权限或所选模型。';
		if (code === 404)
			return '服务返回 404：检查端点地址是否需要包含 /v1，或模型是否存在于该服务。';
		if (Number.isFinite(code) && code >= 500)
			return `服务返回 ${code}：上游服务异常，可稍后重试或换模型。`;
	}
	if (reason.startsWith('candidates-unparseable')) {
		return '模型可访问，但返回内容无法解析为 {"candidates":[...]}；材料未被消费，可重试或换模型。';
	}
	switch (reason) {
		case 'empty-response': {
			const max = llm?.maxOutputTokens ?? 0;
			if (
				detail &&
				(detail.includes('finish=length') || detail.includes('reasoningTokens='))
			) {
				if (max <= 0) {
					return `服务返回 200 但正文为空（${detail}）：服务端默认输出上限仍被耗尽在推理上。请在设置中显式设置「输出 token 上限」为 4096 或更高后重试，或改用非推理模型。`;
				}
				if (max < 4096) {
					return `服务返回 200 但正文为空（${detail}）：推理模型可能把输出上限耗尽在推理上。请把「输出 token 上限」从 ${max} 提高到至少 4096 后重试，或改用非推理模型。`;
				}
				return `服务返回 200 但正文为空（${detail}）：当前输出上限 ${max} 仍被耗尽；请继续调高「输出 token 上限」或改用非推理模型。`;
			}
			if (max <= 0) {
				return '服务返回 200 但正文为空；检查模型名与协议，或模型是否只返回了推理内容。可在设置中显式设置「输出 token 上限」（如 4096）或改用非推理模型。';
			}
			if (max < 4096) {
				return `服务返回 200 但正文为空；检查模型名与协议，并把「输出 token 上限」提高到至少 4096（当前 ${max}）；推理模型会先把额度用于推理。`;
			}
			return `服务返回 200 但正文为空；检查模型名与协议，或改用非推理模型（当前输出上限 ${max}，推理模型仍可能耗尽）。`;
		}
		case 'invalid-response-body':
			return '服务返回 200 但响应体不是 JSON；检查端点地址与协议是否匹配，或代理是否返回了 HTML 错误页。';
		case 'timeout':
			return '请求超时；检查服务是否运行，或稍后重试（单次最长等待 60 秒）。';
		case 'fetch-failed':
			return '无法连接端点；检查地址、端口与服务状态。';
		case 'no-materials':
			return '当前项目没有待整理材料。';
		case 'records-exceed-input-limit':
			return '单条材料超过单次输入上限，未发送；可提高单次输入上限或缩短材料。';
		case 'call-limit-reached':
			return '本窗口调用次数已达上限；可等待下一个窗口，或调整每晚调用上限。';
		case 'run-locked':
			return '已有整理任务正在运行，请稍后重试。';
		case 'no-authorized-projects':
			return '没有已授权且含待整理材料的项目。';
		case 'endpoint-unconfigured':
		case 'endpoint-invalid':
		case 'model-unconfigured':
			return '请在设置 → 整理模型中完成端点、模型与协议配置。';
		case 'credential-missing':
			return `环境变量 ${llm?.apiKeyEnv || '（未填写）'} 当前未设置；独立入口与夜间调度环境都必须能访问该变量。`;
		case 'remote-not-authorized':
			return '远端服务尚未授权；请在设置中允许远端服务并保存确认。';
		case 'remote-requires-https':
			return '远端地址必须使用 HTTPS。';
		case 'schedule-paused':
			return '夜间整理已暂停；可在设置中打开夜间开关并保存。';
		case 'outside-window':
			return '当前不在夜间窗口；手动整理不受窗口限制，夜间调度只会在设置的时间窗口内运行。';
		case 'already-ran-window':
			return '本夜间窗口的自动整理已经执行过；可在面板里手动重试。';
		case 'below-record-floor':
			return `待整理材料不足记录下限（${MIN_RECORDS} 条，永不免除）：继续对话积累材料后，下一个夜间窗口再跑。`;
		case 'too-soon':
			return `距上次整理不足最小间隔（${MIN_INTERVAL_HOURS} 小时）；体检紧急度够时才豁免最小间隔，记录下限永不豁免。`;
		default:
			if (reason.startsWith('capture-'))
				return '当前项目尚未授权采集，或项目策略禁用了采集。';
			return `请求失败：${reason}`;
	}
}
