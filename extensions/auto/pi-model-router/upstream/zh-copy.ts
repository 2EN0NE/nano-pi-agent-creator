/**
 * [pi-model-router patch-58] 中文文案词典层（ADR-0195 D1/D3）。
 *
 * 单一事实源：术语对齐 GLOSSARY.md「pi-model-router」表（能力档 / 模型池 / 档位判定 /
 * 池内选模 / 派发 / 接管 / 退避 / 钉住 / 决策记录 / 池健康 / 健康熔断 / 亲和 / 成本记账），
 * 禁用词（禁止「转发」「候选列表」「模型等级」）。所有格式化按本机时区。
 */
import { logWarn } from './logging.ts';

/** 规范术语（与 GLOSSARY.md 对齐） */
export const ZH_TERMS = {
  modelRouter: '模型路由',
  tier: '能力档',
  pool: '模型池',
  strategy: '选择策略',
  classificationChain: '分类链',
  tierClassification: '档位判定',
  poolSelection: '池内选模',
  dispatch: '派发',
  takeover: '接管',
  backoff: '退避',
  pin: '钉住',
  decisionRecord: '决策记录',
  poolHealth: '池健康',
  reliability: '健康熔断',
  affinity: '亲和',
  costAccounting: '成本记账',
} as const;

/** 本机时区时间格式（YYYY-MM-DD HH:mm） */
export function formatLocalTime(value: number | string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 本机时区的自然日键（YYYY-MM-DD），用于预算按日切分（不使用 UTC 日期） */
export function localDayKey(now: number | Date = Date.now()): string {
  const date = now instanceof Date ? now : new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const BIFROST_PREFIX = /^Bifrost(?::|\s+)/;

/** 逐条文案翻译规则（精确/正则）；未命中时仅做品牌名与安全回退 */
const RULES: Array<[RegExp, string | ((m: RegExpMatchArray) => string)]> = [
  [/^Bifrost auto: (.+?) → (.+?) \((.+)\)$/u, (m) => `模型路由：${m[1]} → ${m[2]}（${m[3]}）`],
  [/^Bifrost classifier time budget expired\. (.+)$/u, (m) => `模型路由：档位判定超出总时限。${zhRouteMessage(m[1])}`],
  [/^Bifrost: (\S+) classifier recovered(?: \((.+?)\))?\.$/u, (m) => `模型路由：${m[1]} 档位判定已恢复${m[2] ? `（${m[2]}）` : ''}。`],
  [
    /^Bifrost: (\S+) classifier (.+?)(?: \((.+?)\))?\. (.+)$/u,
    (m) => {
      const model = m[3] ? `（${m[3]}）` : '';
      return `模型路由：${m[1]} 档位判定${zhOutcomePhrase(m[2])}${model}。${zhRouteMessage(m[4])}`;
    },
  ],
  [/^(.+?) classifier did not meet its confidence threshold(.*)$/u, (m) => `档位判定置信度未达阈值${m[2] ?? ''}`],
  // 仅匹配上游 “<backend> classifier <已知结果>” 句式（排除状态栏 `| ...` 结构）；
  // 未知的含 classifier 英文句子走通用兜底并留痕，避免把任意英文半翻译成「档位判定：…」。
  [
    /^(?!\| )([\w.-]+) classifier (did not meet its confidence threshold|could not connect|timed out|was rejected by authentication|was rate limited|returned an HTTP error|returned an invalid response|has no configured credential|has no available classifier model|is unsupported in this environment|is temporarily disabled by its circuit breaker|was cancelled|was denied before sending|completed successfully)(.*)$/u,
    (m) => `档位判定：${m[1]} ${zhOutcomePhrase(m[2])}${m[3] ?? ''}`,
  ],
  [/^Bifrost: routing authority changed during pool selection; no model was dispatched\.$/u, '模型路由：池内选模期间路由权威已变化，未派发任何模型。'],
  [/^Bifrost using (.+?)\.\.\.$/u, (m) => `模型路由正在使用 ${m[1]}…`],
  [/^Bifrost classifying\.\.\.$/u, '模型路由正在判定能力档…'],
  [/^Bifrost routing to (.+?)\.\.\.$/u, (m) => `模型路由正在派发到 ${m[1]}…`],
  [/^Classifying preview prompt\.\.\.$/u, '正在判定预览提示词的档位…'],
  [/^Probing (\d+) models?\.\.\.$/u, (m) => `正在探测 ${m[1]} 个模型…`],
  [/^Loading providers\.\.\.$/u, '正在加载供应商…'],
  [/^Refreshing Pi's model catalog\.\.\.$/u, '正在刷新 Pi 的模型目录…'],
  [/^Refreshing (.+?) model catalog\.\.\.$/u, (m) => `正在刷新 ${m[1]} 的模型目录…`],
  [/^Testing classifier backend\.\.\.$/u, '正在测试判定后端…'],
  [/^Bifrost: Pi has no available chat models\..*$/u, '模型路由：Pi 没有可用的对话模型，请登录供应商或刷新模型目录；可运行 /model-router init 刷新模型清单。'],
  [/^The recent health report found no usable models; automatic probing is paused\..*$/u, '最近的健康报告未发现可用模型；已暂停自动探测。请检查供应商访问权限后运行 /model-router init -f 重试。'],
  [/^Bifrost loaded (\d+) provisional chat model\(s\) into in-memory pools; checking model access in the background\.$/u, (m) => `模型路由已临时加载 ${m[1]} 个对话模型到内存模型池，正在后台检查模型访问权限。`],
  [/^Bifrost could not safely save the detected pools to project config; routing continues with in-memory pools\.$/u, '模型路由无法安全地把检测到的模型池保存到项目配置；将继续使用内存模型池。'],
  [/^Bifrost saved the detected starter pools to project config at (.+)\.$/u, (m) => `模型路由已将检测到的初始模型池保存到项目配置：${m[1]}。`],
  [/^No catalog models are currently eligible for background checks; existing provider and model pauses remain in force\.$/u, '当前没有可用于后台检查的模型目录项；既有的供应商与模型暂停仍然生效。'],
  [/^Bifrost paused provider (.+?) for (\d+) seconds: rate limit inferred from (?:probe )?error text(?: \(until (.+?)\))?\.$/u, (m) => `模型路由已暂停供应商 ${m[1]} ${m[2]} 秒：根据错误文本推断为限流${m[3] ? `（至 ${zhLocalStamp(m[3])}）` : ''}。`],
  [/^Bifrost could not confirm the current model catalog after background checks; no starter config was saved\.$/u, '模型路由在后台检查后无法确认当前模型目录；未保存初始配置。'],
  [/^No catalog models passed the background health check; starter config was not saved\..*$/u, '没有模型通过后台健康检查；未保存初始配置。请检查供应商访问权限后运行 /model-router init。'],
  [/^Bifrost could not finish its background health check; provisional pools remain available and no config was saved\.$/u, '模型路由未能完成后台健康检查；临时模型池仍可用，未保存配置。'],
  [/^Bifrost: (.+?) returned a billing or usage limit\. Terminal allowance retry requires reliability and allowance cooldowns to be enabled\.$/u, (m) => `模型路由：${m[1]} 返回了账单或用量限额。要启用终端额度重试，需先开启健康熔断与额度冷却。`],
  [/^Bifrost: (.+?) returned a billing or usage limit; no active cooldown was confirmed\.$/u, (m) => `模型路由：${m[1]} 返回了账单或用量限额；未确认有生效中的冷却。`],
  [/^Bifrost: (.+?) returned a billing or usage limit\.$/u, (m) => `模型路由：${m[1]} 返回了账单或用量限额。`],
  [/^(provider \S+|\S+) paused until (.+)\.$/u, (m) => `${m[1]} 已暂停至 ${zhCooldownDisplay(m[2])}。`],
  [/^Bifrost cooldown; provider reset time not confirmed\.$/u, '模型路由冷却中；供应商重置时间尚未确认。'],
  [/^Bifrost: provider (\S+) admission could not be confirmed; the turn was not sent\.(?: Run \/model-router inspect\.)?$/u, (m) => `模型路由：无法确认供应商 ${m[1]} 的准入状态；本次回合未发送。运行 /model-router inspect 查看详情。`],
  [/^Bifrost reliability v2 could not confirm receipt release \((.+?)\); inspect local reliability state\.$/u, (m) => `模型路由：v2 健康熔断无法确认凭据释放（${m[1]}）；请检查本地健康熔断状态。`],
  [/^Bifrost reliability v2 could not confirm receipt settlement \((.+?)\); inspect local reliability state\.$/u, (m) => `模型路由：v2 健康熔断无法确认凭据结算（${m[1]}）；请检查本地健康熔断状态。`],
  [/^Bifrost reliability v2 could not confirm receipt settlement; inspect local reliability state\.$/u, '模型路由：v2 健康熔断无法确认凭据结算；请检查本地健康熔断状态。'],
  [/^Bifrost provider recovery trial could not renew its lease; the active turn was stopped\.$/u, '模型路由：供应商恢复试验无法续租；当前回合已停止。'],
  [/^Bifrost reliability v2 lease renewal failed; this Auto turn will stop before another provider request\.$/u, '模型路由：v2 健康熔断租约续期失败；本次 Auto 回合将在下一次供应商请求前停止。'],
  [/^Bifrost could not save the inferred provider cooldown; routing is blocked\.$/u, '模型路由无法保存推断出的供应商冷却；路由已阻塞。'],
  [/^Bifrost: no healthy physical model to fall back to; configure a default-tier model or select one in \/model$/u, '模型路由：没有可用的健康物理模型可回退；请配置默认能力档模型或在 /model 中选择'],
  [/^Bifrost Auto selected; routing each prompt to a physical model$/u, '模型路由已开启自动：每个提示词将路由到物理模型'],
  [/^Bifrost: no tier matched — using default model$/u, '模型路由：没有匹配的能力档——使用默认模型'],
  [/^Bifrost: virtual auto is disabled or pinned; select a physical model$/u, '模型路由：虚拟自动已关闭或被钉住；请选择物理模型'],
  [/^Bifrost: (billing was denied for|usage limit reached for) (.+?)\. No eligible configured alternative is available for (.+?); no retry was sent\. Run \/model-router inspect before resubmitting\.$/u, (m) => `模型路由：${zhFailureLabel(m[1])} ${m[2]}。能力档 ${m[3]} 没有可用的已配置备选；未发送重试。提交前请运行 /model-router inspect 检查。`],
  [/^Bifrost: (billing was denied|usage limit reached) for (.+?); retrying once with (.+?) \((.+?)\)\.$/u, (m) => `模型路由：${m[2]} ${zhFailureLabel(m[1])}；将使用 ${m[3]}（能力档 ${m[4]}）重试一次。`],
  [/^Bifrost: Pi retry selected (.+?) after (.+?) failed\.$/u, (m) => `模型路由：Pi 重试在 ${m[2]} 失败后选择了 ${m[1]}。`],
  [/^Bifrost: keeping (.+?) \(last dispatched\) — (.+)$/u, (m) => `模型路由：保留 ${m[1]}（上次派发）——${m[2]}`],
  [/^Bifrost: no API key for (.+)$/u, (m) => `模型路由：${m[1]} 没有可用的 API 密钥`],
  [/^Bifrost: failed to activate (.+?); select a physical model in \/model$/u, (m) => `模型路由：无法激活 ${m[1]}；请在 /model 中选择物理模型`],
  [/^Bifrost: cannot activate (.+)$/u, (m) => `模型路由：无法激活 ${m[1]}`],
  [/^Bifrost: tier "(.+?)" matched but no (.+?) model available(.*)$/u, (m) => `模型路由：能力档 "${m[1]}" 已匹配，但没有可用的 ${m[2]} 模型${m[3]}。`],
  [/^Bifrost: (.+?) → (.+?) \((.+)\)$/u, (m) => `模型路由：${m[1]} → ${m[2]}（${m[3]}）`],
  [/^Bifrost: Dimout routing became stale; the turn was not sent\.$/u, '模型路由：Dimout 路由已过期；本次回合未发送。'],
  [/^Bifrost: pool selection authorization changed before dispatch\.$/u, '模型路由：池内选模授权在派发前发生变化。'],
  [/^Bifrost: provider (\S+) (.+?); no configured route can handle this turn\. Run \/model-router inspect\.$/u, (m) => `模型路由：供应商 ${m[1]} ${m[2]}；没有已配置的路由可以处理本次回合。运行 /model-router inspect 查看详情。`],
  [/^Bifrost configuration changed during routing; the turn was not sent\. Resubmit after repair\.$/u, '模型路由配置在路由期间发生变化；本次回合未发送。请修复后重新提交。'],
  [/^Bifrost could not release an unused provider recovery trial; the turn was not sent\.$/u, '模型路由无法释放未使用的供应商恢复试验；本次回合未发送。'],
  [/^Bifrost provider cooldown state is unavailable; the turn was not sent\.$/u, '模型路由供应商冷却状态不可用；本次回合未发送。'],
  [/^Bifrost routing became stale before provider admission; the turn was not sent\.$/u, '模型路由在供应商准入前已过期；本次回合未发送。'],
  [/^Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run \/model-router reload\.$/u, '路由被无效的路由或经济策略配置阻塞；请修复配置后运行 /model-router reload。'],
  [/^Bifrost routing policy could not resolve a tier; the turn was not sent\. Configure a default tier or classify the request, then resubmit\.$/u, '路由策略无法解析能力档；本次回合未发送。请配置默认能力档或判定请求后重新提交。'],
  [/^Bifrost routing was cancelled; the turn was not sent\. Resubmit after repair\.$/u, '模型路由已取消；本次回合未发送。请修复后重新提交。'],
  [/^Bifrost strict routing failed; the turn was not sent\. Resubmit after repair\.$/u, '模型路由严格路由失败；本次回合未发送。请修复后重新提交。'],
  [/^Bifrost strict route could not activate (.+?); the turn was not sent\. Resubmit after repair\.$/u, (m) => `模型路由严格路由无法激活 ${m[1]}；本次回合未发送。请修复后重新提交。`],
  [/^Bifrost strict route for tier "(.+?)" has no (.+?) model; the turn was not sent\. Resubmit after repair\.$/u, (m) => `模型路由严格路由的能力档 "${m[1]}" 没有可用的 ${m[2]} 模型；本次回合未发送。请修复后重新提交。`],
  [/^Bifrost (\S+) is supported for Auto user turns only;.*$/u, (m) => `模型路由 ${m[1]} 仅支持 Auto 用户回合；请切换到 bifrost/auto 或使用 observe 模式后再试，本次回合未发送。`],
  [/^Bifrost could not confirm recovery-trial (release|settlement) for provider (.+?)\.$/u, (m) => `模型路由无法确认供应商 ${m[2]} 的恢复试验${m[1] === 'release' ? '释放' : '结算'}。`],
  [/^Classifier settings changed during routing; the turn was not sent\. Resubmit after repair\.$/u, '判定设置已在路由期间发生变化；本次回合未发送。请修复后重新提交。'],
  [/^Classifier is paused because (.+?) is unreadable or invalid\. Repair it as a JSON object with boolean enabled and classifierEnabled fields if present, then run \/model-router reload\.$/u, (m) => `档位判定已暂停：${m[1]} 不可读或无效。请把它修复为 JSON 对象（存在时含布尔字段 enabled 与 classifierEnabled），然后运行 /model-router reload。`],
  [/^Classifier paused: legacy classifierEnabled=false conflicts with classifier\.enabled=true\. \/model-router classifier on or off affects only this session\. To resume configured behavior after restart, back up (.+?), remove only classifierEnabled, then run \/model-router reload\.$/u, (m) => `档位判定已暂停：遗留字段 classifierEnabled=false 与 classifier.enabled=true 冲突。/model-router classifier on 或 off 仅影响本会话。要在重启后恢复配置行为，请先备份 ${m[1]}，只删除 classifierEnabled 字段，然后运行 /model-router reload。`],
  [/^Classifier stays disabled: classifier\.enabled=false overrides legacy classifierEnabled=true\. Run \/model-router classifier on only if you want to enable it for this session\.$/u, '档位判定保持关闭：classifier.enabled=false 覆盖了遗留的 classifierEnabled=true。只有想为本会话启用时才运行 /model-router classifier on。'],
  [/^Routing settings changed; the turn was not sent\. Resubmit after repair\.$/u, '路由设置已在路由期间发生变化；本次回合未发送。请修复后重新提交。'],
  [/^Model manually changed to (.+?); Bifrost pinned\.$/u, (m) => `模型已手动切换为 ${m[1]}；模型路由已钉住。`],
  [/^Dimout protection inactive for (.+)$/u, (m) => `Dimout 保护未生效：${m[1]}`],
  [/^(.+?)\s+Normal routing continues\.$/u, (m) => `${m[1]} 正常路由继续。`],
  [/^partial results were not saved\.$/u, '部分结果未保存。'],
  [/^Init$/u, '初始化'],
  [/^Provider cooldown could not be saved; routing is blocked\.$/u, '无法保存供应商冷却状态；路由已阻塞。'],
  [/^Provider cooldown state is unavailable\.$/u, '供应商冷却状态不可用。'],
  [/^provider trial settlement was not confirmed$/u, '供应商试验结算未确认。'],
  [/^Bifrost: half-open trial unavailable for (.+)$/u, (m) => `模型路由：${m[1]} 的半开恢复试用不可用。`],
  [/^Bifrost: the configuration changed while provider sign-in was being resolved, so this turn was not dispatched without a completed check\. Retry the turn\.$/u, '模型路由：解析供应商登录状态期间配置发生变化，未完成检查，因此本回合未派发。请重试本回合。'],
  [/^Bifrost: native failover reserve evidence no longer admits the alternate; no alternate was dispatched\.$/u, '模型路由：原生故障转移的预留证据不再允许该备选模型；未派发备选。'],
  [/^Bifrost: native failover authority or projection changed; no alternate was dispatched\.$/u, '模型路由：原生故障转移的授权或投影已变化；未派发备选。'],
  [/^Bifrost reliability v2 config is invalid; fix it and run \/model-router reload\.$/u, '模型路由：v2 健康熔断配置无效；请修复后运行 /model-router reload。'],
  [/^Bifrost reliability v2 is unavailable; run \/model-router reliability migrate \[--fresh\] after reviewing the v2 config\.$/u, '模型路由：v2 健康熔断不可用；请检查 v2 配置后运行 /model-router reliability migrate [--fresh]。'],
  [/^Bifrost reliability v2 state is missing or unavailable; run \/model-router reliability migrate \[--fresh\] or repair the sidecar before routing\.$/u, '模型路由：v2 健康熔断状态缺失或不可用；请运行 /model-router reliability migrate [--fresh] 或在路由前修复附属状态文件。'],
  [/^Bifrost Auto is disabled or pinned; turn it on or select Auto again before routing\.$/u, '模型路由：Auto 已关闭或被钉住；请在路由前开启或重新选择 Auto。'],
  [/^Bifrost reliability v2 could not prove this Auto request belongs to one persisted user turn; the turn was not sent\.$/u, '模型路由：v2 健康熔断无法证明本次 Auto 请求属于同一个已持久化的用户回合；本次回合未发送。'],
  [/^Bifrost reliability v2 already owns this user turn; it will not create a second dispatch receipt\.$/u, '模型路由：v2 健康熔断已接管本用户回合；不会创建第二张派发凭据。'],
  [/^Bifrost reliability v2 routing boundary changed; resubmit the turn\.$/u, '模型路由：v2 健康熔断的路由边界已变化；请重新提交本回合。'],
  [/^Bifrost reliability v2 has no owned receipt for this continuation or retry; it will not dispatch without one\.$/u, '模型路由：v2 健康熔断没有用于本次续写或重试的自有凭据；没有凭据不派发。'],
  [/^Bifrost reliability v2 receipt is stale or expired; this continuation was not sent\. Start a new user turn\.$/u, '模型路由：v2 健康熔断凭据已陈旧或过期；本次续写未发送。请开始新的用户回合。'],
  [/^Bifrost reliability v2 receipt is no longer valid; the continuation was not sent\.$/u, '模型路由：v2 健康熔断凭据已不再有效；本次续写未发送。'],
  [/^Bifrost classifier context changed; the turn was not sent\.$/u, '模型路由：档位判定上下文已变化；本次回合未发送。'],
  [/^Bifrost classifier settings changed before dispatch; no model was sent\. Resubmit after repair\.$/u, '模型路由：档位判定设置在派发前发生变化；未发送任何模型。请修复后重新提交。'],
  [/^Bifrost reliability v2 could not bind the selected model to a configured tier\.$/u, '模型路由：v2 健康熔断无法将所选模型绑定到已配置的能力档。'],
  [/^Bifrost reliability v2 blocked (.+?): (.+?)\. No provider request was sent\.$/u, (m) => `模型路由：v2 健康熔断已阻断 ${m[1]}：${m[2]}。未向供应商发送请求。`],
  [/^Bifrost Auto boundary or configuration changed during admission; the turn was not sent\.$/u, '模型路由：Auto 边界或配置在准入期间发生变化；本次回合未发送。'],
  [/^Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched\.$/u, '模型路由：已准备的用量限额重试因回合变化而取消；未派发任何模型。'],
  [/^Bifrost provider recovery-trial renewal failed; the continuation was not sent\.$/u, '模型路由：供应商恢复试验续租失败；本次续写未发送。'],
  [/^Bifrost reliability v2 could not renew this turn's lease; the continuation was not sent\.$/u, '模型路由：v2 健康熔断无法为本回合续租；本次续写未发送。'],
  [/^Bifrost: native failover stopped; failed dispatch settlement or routing authority could not be confirmed\.$/u, '模型路由：原生故障转移已停止；无法确认失败派发的结算或路由授权。'],
  [/^Bifrost: native failover stopped; provider pause or routing authority could not be confirmed\.$/u, '模型路由：原生故障转移已停止；无法确认供应商暂停或路由授权。'],
  [/^Bifrost: No other eligible model for this turn\. No alternate was sent for this retry\. Review the failed turn\. Run \/model-router inspect before resubmitting\.$/u, '模型路由：本回合没有其他可用模型，本次重试未发送备选模型。请检查失败回合，在重新提交前运行 /model-router inspect。'],
  [/^Bifrost: the prepared usage-limit retry was cancelled because the requested tier changed; no model was dispatched\.$/u, '模型路由：已准备的用量限额重试因请求的能力档变化而取消；未派发任何模型。'],
  [/^Bifrost: virtual auto was disabled or pinned during routing; select a physical model$/u, '模型路由：虚拟自动在路由期间被关闭或钉住；请选择物理模型'],
  [/^Bifrost: route aborted$/u, '模型路由：路由已中止'],
  [/^Bifrost: model registry refresh aborted$/u, '模型路由：模型注册表刷新已中止'],
  [/^Bifrost classifier settings changed during routing; no model was dispatched\. Resubmit after repair\.$/u, '模型路由：档位判定设置在路由期间发生变化；未派发任何模型。请修复后重新提交。'],
  [/^Bifrost: configuration changed during routing; retry the turn$/u, '模型路由：配置在路由期间发生变化；请重试本回合'],
  [/^Bifrost: no configured tier for virtual request$/u, '模型路由：虚拟请求没有已配置的能力档'],
  [/^Bifrost: the prepared usage-limit retry has no eligible configured model now; no model was dispatched\. The failed turn was not replayed\.$/u, '模型路由：已准备的用量限额重试当前没有可用的已配置模型；未派发任何模型，未重放失败回合。'],
  [/^Bifrost reliability v2 requires a proven Auto user-turn receipt; direct dispatch is unsupported\.$/u, '模型路由：v2 健康熔断要求已证明的 Auto 用户回合凭据；不支持直接派发。'],
  [/^Bifrost Auto boundary changed before admission; the turn was not sent\.$/u, '模型路由：Auto 边界在准入前发生变化；本次回合未发送。'],
  [/^Refusing to replace symlink managed file: (.+)$/u, (m) => `拒绝替换符号链接托管文件：${m[1]}`],
  [/^Managed file target is not a regular file: (.+)$/u, (m) => `托管文件目标不是普通文件：${m[1]}`],
  [/^The effective rule policy exceeds a host limit; fix the reported source\.$/u, '生效的规则策略超出宿主限制；请修复已报告的来源。'],
  [/^invalid config root$/u, '无效的配置根'],
  [/^invalid config object$/u, '无效的配置对象'],
  [/^unsafe source$/u, '不安全的来源'],
  [/^unsafe inherited config$/u, '不安全的继承配置'],
  [/^invalid inherited config$/u, '无效的继承配置'],
  [/^source too large$/u, '来源超出大小上限'],
  [/^source changed$/u, '来源在读取期间发生变化'],
  [/^source exceeds reconciliation bounds$/u, '来源超出对账边界'],
  [/^Bifrost preparing model pools\.\.\.$/u, '模型路由正在准备模型池…'],
  [/^Checking models: (\d+)\/(\d+)$/u, (m) => `正在检查模型：${m[1]}/${m[2]}`],
  [/^(\s*)passed: (\d+)$/u, (m) => `${m[1]}通过：${m[2]}`],
  [/^TypeSafe credential missing; use ~\/\.pi\/agent\/auth\.json or (.+)$/u, (m) => `缺少 TypeSafe 凭据；请配置 ~/.pi/agent/auth.json 或环境变量 ${m[1]}`],
  [/^Bifrost: (.+)$/u, (m) => `模型路由：${zhMessageCore(m[1])}`],
  [/^Bifrost (.+)$/u, (m) => `模型路由：${zhMessageCore(m[1])}`],
];

/** ISO 时间戳（上游 toISOString）转本机时区显示；非 ISO 原样返回 */
function zhLocalStamp(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? formatLocalTime(parsed) : value;
}

const EN_MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

/** 冷却展示串（上游 cooldownDisplay 的英文时长/12 小时制时间）转为本机时区中文短句 */
function zhCooldownDisplay(text: string): string {
  let out = text.replace(/\(in ((?:\d+ hr)?(?: ?\d+ min)?)\)/u, (_all, duration: string) => `（${zhDuration(duration.trim())}后）`);
  out = out.replace(/\b(\d{1,2}):(\d{2})\s*(AM|PM)\b/u, (_all, hour: string, minute: string, suffix: string) => {
    let h = Number(hour) % 12;
    if (suffix === 'PM') h += 12;
    return `${String(h).padStart(2, '0')}:${minute}`;
  });
  out = out.replace(/\b(\d{1,2})\s+([A-Z][a-z]{2})(?:,?\s+(\d{4}))?/gu, (all, day: string, monthName: string, year?: string) => {
    const month = EN_MONTHS[monthName];
    if (!month) return all;
    return `${year ? `${year}年` : ''}${month}月${Number(day)}日`;
  });
  return out;
}

function zhFailureLabel(label: string): string {
  const map: Record<string, string> = {
    'billing was denied for': '计费被拒绝：',
    'usage limit reached for': '用量达到上限：',
    'billing was denied': '计费被拒绝',
    'usage limit reached': '用量达到上限',
  };
  return map[label] ?? label;
}

function zhFallbackLabel(label: string): string {
  const trimmed = label.trim();
  const prompt = /^the prompt classifier(?: \((.+?)\))?$/u.exec(trimmed);
  if (prompt) return `提示词判定后端${prompt[1] ? `（${prompt[1]}）` : ''}`;
  const map: Record<string, string> = {
    'the configured default tier': '已配置的默认能力档',
    'local routing': '本地路由',
    'regex routing': '正则路由',
    'regex fallback': '正则回退',
    'no configured tier matched': '未匹配到任何能力档',
  };
  return map[trimmed] ?? trimmed;
}

function zhDuration(text: string): string {
  const hours = /(\d+) hr/u.exec(text)?.[1];
  const minutes = /(\d+) min/u.exec(text)?.[1];
  const parts: string[] = [];
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分钟`);
  return parts.length > 0 ? parts.join(' ') : text;
}

/** 分类器结果短句映射（用于组合型告警正文中） */
function zhOutcomePhrase(text: string): string {
  const map: Record<string, string> = {
    'did not meet its confidence threshold': '置信度未达阈值',
    'timed out': '超时',
    timed_out: '超时',
    timeout: '超时',
    'could not connect': '无法连接',
    'was rejected by authentication': '鉴权被拒绝',
    'was rate limited': '被限流',
    'returned an HTTP error': '返回 HTTP 错误',
    'returned an invalid response': '返回无效响应',
    'has no configured credential': '未配置凭据',
    'has no available classifier model': '没有可用的判定模型',
    'is unsupported in this environment': '当前环境不支持',
    'is temporarily disabled by its circuit breaker': '因健康熔断暂时禁用',
    'was cancelled': '已取消',
    'was denied before sending': '发送前被拒绝',
    'completed successfully': '成功完成',
  };
  return map[text] ?? text;
}

/** 路由动作短句映射（用于组合型告警正文中） */
function zhRouteMessage(text: string): string {
  const map: Record<string, string> = {
    'No tier was selected; select a tier/model or adjust routing rules.': '未选择任何能力档；请选择能力档/模型或调整路由规则。',
    'Using the configured default tier. Routing is still active.': '使用已配置的默认能力档，路由仍在生效。',
    'Using local routing. Routing is still active.': '使用本地路由，路由仍在生效。',
    'Using regex fallback. Routing is still active.': '使用正则回退，路由仍在生效。',
    'No tier was selected; regex fallback. Select a tier/model or adjust routing rules.': '未选择任何能力档（正则回退）；请选择能力档/模型或调整路由规则。',
    ' The total classifier time budget expired.': '档位判定总时限已超。',
    ' Its model-only circuit is open until .': '其模型级健康熔断已打开至 。',
  };
  if (map[text]) return map[text];
  return text
    .replace(/ The total classifier time budget expired\./g, ' 档位判定总时限已超。')
    .replace(/ Its model-only circuit is open until (.+)\./gu, (_all, raw: string) => ` 其模型级健康熔断已打开至 ${zhLocalStamp(raw)}。`)
    .replace(/No tier was selected; (.+?)\. Select a tier\/model or adjust routing rules\./gu, (_all, label: string) => `未选择任何能力档（${zhFallbackLabel(label)}）；请选择能力档/模型或调整路由规则。`)
    .replace(/Using (.+?)\. Routing is still active\./gu, (_all, label: string) => `使用${zhFallbackLabel(label)}，路由仍在生效。`);
}

function zhMessageCore(text: string): string {
  return zhRouteMessage(text.replace(/^routing authority changed during pool selection; no model was dispatched\.$/u, '池内选模期间路由权威已变化，未派发任何模型。'));
}

/** 未翻译英文告警去重（有界）：同一文案只记一次，避免状态刷新刷屏日志 */
const warnedUntranslated = new Set<string>();
const MAX_WARNED_UNTRANSLATED = 200;

/** 将运行期英文提示转成规范中文；已知规则未命中时做品牌名替换与安全回退 */
export function zhMessage(message: string): string {
  // 状态栏文本由 zh-wiring 的 zhStatus 专责翻译（它是 `| <key>:值` 结构，
  // 混进通用规则会破坏 `| ` 前缀）。这里原样透传且不告警。
  if (message.startsWith('| ')) return message;
  // 多行告警（如 allowancePauseNotice）逐行翻译后再拼回：`^...$` 规则对整串会失配。
  if (message.includes('\n')) {
    return message
      .split('\n')
      .map((line) => zhMessageSingle(line))
      .join('\n');
  }
  return zhMessageSingle(message);
}

const UNTRANSLATED_PREFIX = '模型路由：未完成本地化的运行期提示（原文）：';

/** 是否仍像英文句子（剥离命令、路径、模型键与占位符等技术 token 后判断） */
function looksLikeEnglishSentence(text: string): boolean {
  const stripped = text
    .replace(/`[^`]*`/gu, ' ')
    .replace(/\/model-router(?:\s+[A-Za-z0-9<>=_.-]+)*/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\b[A-Za-z0-9_.-]*[\/._:\d][A-Za-z0-9_./:-]*\b/gu, ' ');
  // 含中文字符的行是已本地化文案（可能夹带英文 prompt / 模型名），不判为未翻译英文句子。
  if (/[\u4e00-\u9fff]/u.test(stripped)) return false;
  if (/[A-Za-z]{2,}(?:[ \t]+[A-Za-z]{1,}){2,}/u.test(stripped)) return true;
  return /[A-Za-z]{3,}/.test(stripped);
}

function brandReplace(text: string): string {
  let out = text;
  if (BIFROST_PREFIX.test(out)) out = `模型路由：${out.replace(BIFROST_PREFIX, '')}`;
  else if (out.startsWith('Bifrost')) out = `模型路由${out.slice('Bifrost'.length)}`;
  // ADR-0195 D1 判据：TUI 不得出现 Bifrost 产品名（含残余在行内的引用）。
  return out.replace(/\bBifrost\b/g, '模型路由');
}

/** 仅当已登记规则命中时返回译文；未命中原样返回，供结构化输出使用 */
function ruleMatch(message: string): string | undefined {
  for (const [pattern, replacement] of RULES) {
    const match = message.match(pattern);
    if (!match) continue;
    const out = typeof replacement === 'function' ? replacement(match) : replacement;
    return brandReplace(out);
  }
  return undefined;
}

/** 只翻译已登记规则的文案，未命中原样透传：用于 setWidget 行等结构化输出 */
export function zhMessageKnown(message: string): string {
  if (message.startsWith('| ')) return message;
  if (message.includes('\n')) {
    return message
      .split('\n')
      .map((line) => ruleMatch(line) ?? line)
      .join('\n');
  }
  return ruleMatch(message) ?? message;
}

function zhMessageSingle(message: string): string {
  const matched = ruleMatch(message);
  if (matched !== undefined) return matched;
  const out = brandReplace(message);
  // 未命中规则且仍像英文句子时保留原文（错误码/路径/修复建议可操作），只加未本地化标注并留痕。
  // 判定用原文而非 brandReplace 后的 out：品牌替换会注入中文「模型路由」，掩盖英文句。
  if (looksLikeEnglishSentence(message)) {
    if (!warnedUntranslated.has(message) && warnedUntranslated.size < MAX_WARNED_UNTRANSLATED) {
      warnedUntranslated.add(message);
      logWarn('[pi-model-router] untranslated TUI message kept verbatim under zh fallback prefix', { message });
    }
    return `${UNTRANSLATED_PREFIX}${out}`;
  }
  return out;
}
