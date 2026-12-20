import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import type { ClassifierContext, ClassifierResult, Model, Api } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { askPoolJudgment, DEFAULT_POOL_JUDGMENT_VERSION, resolvePoolJudgmentVersion } from "../pool-judgment.ts";
import { emptyProfiles } from "../model-profiles.ts";
import { readRecentDecisions } from "../router-decisions.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { makeModel, makePiClassifierModel } from "./helpers.ts";

it("explicit tier bypasses tier judgment but lets independently authorized Jev choose a model in that tier", async () => {
  const originalCwd = process.cwd();
  const originalAgent = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "router-pool-judgment-"));
  const agent = join(cwd, "agent");
  const config = join(agent, "extensions-data", "pi-model-router", "config.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({
    default: "general",
    strategy: "weighted",
    classifier: { enabled: false },
    poolSelection: { enabled: true, model: "fixture/jev", version: "v1" },
    models: { general: ["fixture/a", "fixture/b"], other: ["fixture/c"], unavailable: ["fixture/missing"] },
    reliability: { enabled: false },
  }));
  const dispatched: string[] = [];
  const requests: ClassifierContext[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  let token = "allowed";
  let allowTier = false;
  let revokeInFlight = false;
  let activate = true;
  let confidence = 0.95;
  let invalidateCandidate = false;
  let lateAnswer = false;
  let lateTier = false;
  const models = [makeModel("fixture", "a"), makeModel("fixture", "b"), makeModel("fixture", "c")];
  const jev = makePiClassifierModel("fixture", "jev");
  let virtual: VirtualModelDefinition | undefined;
  let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
  let branch: unknown[] = [];
  let input: ((event: InputEvent, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const api = {
    on: (event: string, handler: typeof input) => { if (event === "input") input = handler; },
    registerCommand: (name: string, options: { handler: typeof command }) => { if (name === "model-router") command = options.handler; },
    registerVirtualModel: (definition: VirtualModelDefinition) => { virtual = definition; },
    events: {
      on: (event: string, handler: (payload: unknown) => void) => { handlers.set(event, handler); return () => {}; },
      emit: (event: string, payload: { id?: string; begin?: () => void; reply?: (value: string | null) => void }) => {
        if (event !== "ui-decision:query") return;
        payload.begin?.();
        payload.reply?.(payload.id === "pi-model-router:pool-selection" ? token : allowTier ? "tier-token" : null);
      },
    },
    setModel: async (model: Model<Api>) => { dispatched.push(`${model.provider}/${model.id}`); return activate; },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, mode: "rpc", hasUI: false, model: makeModel("fixture", "active"), thinkingLevel: "low",
    sessionManager: { getHeader: () => ({ id: "pool-runtime" }), getBranch: () => branch },
    ui: { setWidget: () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {}, notify: () => {} },
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
      getProviderAuthStatus: () => ({ configured: true }),
      hasConfiguredAuth: () => true,
      getModelOfType: (_kind: string, provider: string, id: string) => provider === "fixture" && id === "jev" ? jev : undefined,
      getAvailableOfType: async () => [jev],
      classify: async (_model: unknown, context: ClassifierContext) => {
        requests.push(context);
        if (context.questions.tier) {
          if (lateTier) await new Promise(resolve => setTimeout(resolve, 90));
          return { api: jev.api, provider: jev.provider, model: jev.id, timestamp: 0, stopReason: "stop", answers: {
            tier: { type: "choice", choice: "general", confidence: 0.95, probabilities: { general: 0.95, other: 0.03, unavailable: 0.02 } },
          } } as ClassifierResult;
        }
        if (lateAnswer) await new Promise(resolve => setTimeout(resolve, 1_650));
        if (revokeInFlight) token = "new-generation";
        if (invalidateCandidate) models.splice(models.findIndex(model => model.id === "b"), 1);
        return { api: jev.api, provider: jev.provider, model: jev.id, timestamp: Date.now(), stopReason: "stop", answers: { model: {
          type: "choice", choice: "fixture/b", confidence, probabilities: { "fixture/a": 0.05, "fixture/b": 0.95 },
        } } } as ClassifierResult;
      },
      refresh: async () => ({ refreshed: [], errors: [] }),
    },
  } as unknown as ExtensionContext;
  try {
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = agent;
    extension(api);
    assert.ok(input);
    await input({ type: "input", text: "general implement the requested behavior", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, 1, "exactly one model-selection question");
    const question = requests[0]?.questions.model;
    assert.equal(question?.type, "choice");
    assert.deepEqual(Object.keys(question?.type === "choice" ? question.criteria : {}), ["fixture/a", "fixture/b"]);
    assert.deepEqual(dispatched, ["fixture/b"], "dispatch the locally revalidated recommendation, not weighted tie winner a");
    const capabilities: string[] = [];
    handlers.get("ui-decision:discover")?.((item: { id: string }) => capabilities.push(item.id));
    assert.deepEqual(capabilities, ["pi-model-router:classifier", "pi-model-router:pool-selection"]);
    revokeInFlight = true;
    await input({ type: "input", text: "general another request", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, 2);
    assert.deepEqual(dispatched, ["fixture/b", "fixture/a"], "a replaced authorization token cannot authorize the old answer");

    revokeInFlight = false;
    await input({ type: "input", text: "unavailable resolve via the default pool", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(dispatched.at(-1), "fixture/b");
    assert.equal(requests.at(-1)?.state.tier, "general");
    const fallbackQuestion = requests.at(-1)?.questions.model;
    assert.deepEqual(Object.keys(fallbackQuestion?.type === "choice" ? fallbackQuestion.criteria : {}), ["fixture/a", "fixture/b"]);
    const message = { role: "user" as const, content: "implement in virtual mode", timestamp: Date.now() };
    branch = [{ type: "message", id: "user-1", message }];
    const auto = { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" } as Model<Api>;
    assert.ok(virtual?.route);
    const route = virtual.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: Model<Api> }>;
    const outcome = await route({ model: auto, messages: [message], reason: "user", thinkingLevel: "low" } as ModelRouteRequest, { ...ctx, model: auto });
    assert.equal(outcome.model.id, "b", "virtual routing uses the same authorized candidate selection");
    assert.equal(requests.length, 4);
    activate = false;
    await input({ type: "input", text: "general private-sentinel", source: "interactive", streamingBehavior: "steer" }, ctx);
    const evidence = readRecentDecisions(cwd, 20);
    const pool = evidence.filter(record => record.kind === "pool-judgment");
    assert.equal(pool.filter(record => record.poolJudgment?.outcome === "accepted").length, 4);
    assert.equal(pool.filter(record => record.poolJudgment?.outcome === "rejected").length, 1);
    assert.equal(evidence.filter(record => record.kind === "dispatch" && record.model === "fixture/b").length, 3,
      "activation failure must not look like dispatch of the recommendation");
    assert.ok(pool.every(record => record.classifierCostUsd === null && record.decisionId));
    const paired = pool.filter(record => evidence.some(dispatch => dispatch.kind === "dispatch" && dispatch.decisionId === record.decisionId));
    assert.equal(paired.length, 4, "each dispatch must identify the exact decision; failed activation has no matching dispatch");
    assert.ok(!JSON.stringify(evidence).includes("private-sentinel"));
    assert.ok(pool.every(record => evidence.some(tier => tier.kind === "tier-judgment" && tier.decisionId === record.decisionId)));

    activate = true;
    confidence = 0.79;
    await input({ type: "input", text: "general low confidence", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(dispatched.at(-1), "fixture/a");
    confidence = 0.95;
    lateAnswer = true;
    await input({ type: "input", text: "general classifier timeout", source: "interactive", streamingBehavior: "steer" }, ctx);
    lateAnswer = false;
    assert.equal(dispatched.at(-1), "fixture/a");
    invalidateCandidate = true;
    await input({ type: "input", text: "general candidate disappears", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(dispatched.at(-1), "fixture/a");
    invalidateCandidate = false;
    const sent = requests.length;
    await input({ type: "input", text: "general one candidate remains", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, sent, "do not ask Jev for a singleton");
    assert.ok(readRecentDecisions(cwd, 6).some(record => record.poolJudgment?.outcome === "not-called"));

    models.push(makeModel("fixture", "b"));
    const presetGlobal = globalThis as { __presetApi?: unknown };
    const priorPreset = presetGlobal.__presetApi;
    presetGlobal.__presetApi = { getState: () => ({ name: "fixed", dimensions: { model: true } }) };
    try {
      await input({ type: "input", text: "general preset owns model", source: "interactive", streamingBehavior: "steer" }, ctx);
      assert.equal(requests.length, sent, "preset ownership prevents requests");
    } finally {
      if (priorPreset === undefined) delete presetGlobal.__presetApi;
      else presetGlobal.__presetApi = priorPreset;
    }
    assert.ok(command);
    await command("pin", ctx);
    await input({ type: "input", text: "general manually pinned", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, sent, "manual pin prevents requests");
    await command("unpin", ctx);
    allowTier = true;
    const raw = JSON.parse(readFileSync(config, "utf8"));
    raw.classifier = { enabled: true, backend: "pi-native", piNative: { model: "fixture/jev" },
      criteria: { general: "normal tasks", other: "other tasks", unavailable: "unavailable fixture" } };
    raw.cache = { enabled: false };
    writeFileSync(config, JSON.stringify(raw));
    await command("reload", ctx);
    await input({ type: "input", text: "implement a new behavior", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.deepEqual(requests.slice(sent).map(request => Object.keys(request.questions)), [["tier"], ["model"]]);
    assert.equal(dispatched.at(-1), "fixture/b");
    raw.poolSelection.version = "v2";
    writeFileSync(config, JSON.stringify(raw));
    await command("reload", ctx);
    await input({ type: "input", text: "implement a new behavior", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.deepEqual(requests.slice(sent).map(request => Object.keys(request.questions)), [["tier"], ["model"], ["tier"], ["model"]]);
    assert.deepEqual(requests[sent], requests[sent + 2], "V2 configuration cannot change the tier request");
    assert.notEqual(requests[sent + 1]?.questions.model?.instructions, requests[sent + 3]?.questions.model?.instructions);
    assert.ok(readRecentDecisions(cwd, 5).some(record => record.poolJudgment?.version === "v2"));
    raw.poolSelection.version = "v3";
    writeFileSync(config, JSON.stringify(raw));
    await command("reload", ctx);
    await input({ type: "input", text: "implement a new behavior", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.deepEqual(requests[sent], requests[sent + 4], "V3 cannot change the tier request");
    assert.equal(requests[sent + 5]?.state.repositorySummary, "未知", "non-Git cwd falls back to V2 reasoning");
    assert.equal(requests.length, sent + 6);
    assert.ok(readRecentDecisions(cwd, 5).some(record => record.poolJudgment?.version === "v3"));
    raw.poolSelection.enabled = false;
    writeFileSync(config, JSON.stringify(raw));
    await command("reload", ctx);
    await input({ type: "input", text: "implement a new behavior", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, sent + 7);
    assert.deepEqual(requests[sent + 6], requests[sent], "control sends only the same tier question");
    assert.equal(dispatched.at(-1), "fixture/a", "control uses local weighted selection");
    raw.poolSelection.enabled = true;
    raw.classifier.totalTimeoutMs = 35;
    raw.poolSelection.version = "v1";
    writeFileSync(config, JSON.stringify(raw));
    await command("reload", ctx);
    lateTier = true;
    const beforeDeadline = requests.length;
    await input({ type: "input", text: "implement despite classifier delay", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.deepEqual(requests.slice(beforeDeadline).map(request => Object.keys(request.questions)), [["tier"]]);
    assert.equal(dispatched.at(-1), "fixture/a");
    assert.ok(readRecentDecisions(cwd, 5).some(record => record.poolJudgment?.reason === "deadline"));

    models.splice(0);
    const beforeEmpty = requests.length;
    await input({ type: "input", text: "general no available model", source: "interactive", streamingBehavior: "steer" }, ctx);
    assert.equal(requests.length, beforeEmpty, "never send a pool question with zero candidates");
  } finally {
    process.chdir(originalCwd);
    if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgent;
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("V2 keeps the complete V1 request and only appends the frozen openness instruction", async () => {
  const jev = makePiClassifierModel("fixture", "jev");
  const requests: ClassifierContext[] = [];
  const registry = {
    getModelOfType: () => jev,
    getAvailableOfType: async () => [jev],
    classify: async (_model: unknown, context: ClassifierContext) => {
      requests.push(context);
      return { api: jev.api, provider: jev.provider, model: jev.id, timestamp: 0, stopReason: "stop", answers: {} } as ClassifierResult;
    },
  };
  const common = { registry, model: "fixture/jev", prompt: "trace the failure", tier: "general",
    candidates: [makeModel("fixture", "a"), makeModel("fixture", "b")],
    profiles: emptyProfiles(), signal: new AbortController().signal,
  };
  await askPoolJudgment({ ...common, version: "v1" });
  await askPoolJudgment({ ...common, version: "v2" });
  await askPoolJudgment(common);
  const [v1, v2, defaulted] = requests;
  assert.equal(requests.length, 3);
  assert.equal(DEFAULT_POOL_JUDGMENT_VERSION, "v2");
  assert.equal(resolvePoolJudgmentVersion(undefined), "v2");
  assert.equal(resolvePoolJudgmentVersion("invalid"), "v2");
  assert.deepEqual(defaulted, v2, "unversioned pool judgment must use native V2");
  const appended = "区分目标与验收是否明确，以及实现路径是否已知。若目标和路径明确，优先匹配具体执行所需的能力；若需要探索未知根因、权衡多种设计或协调跨模块变更，优先考虑推理和跨上下文整合能力。不要仅凭请求长短或用词模糊判断任务难度。";
  assert.deepEqual(v2, { ...v1, questions: { model: { ...v1!.questions.model, instructions: `${v1!.questions.model!.instructions}\n${appended}` } } });
});

it("池内选模开箱即用：未配置 poolSelection.model 时继承 classifier 判定模型", async () => {
  const originalCwd = process.cwd();
  const originalAgent = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "router-pool-model-inherit-"));
  const agent = join(cwd, "agent");
  const configPath = join(agent, "extensions-data", "pi-model-router", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    default: "general",
    strategy: "weighted",
    classifier: { enabled: false, piNative: { model: "fixture/jev" } },
    poolSelection: { enabled: true },
    models: { general: ["fixture/a", "fixture/b"] },
    reliability: { enabled: false },
  }));
  const jev = makePiClassifierModel("fixture", "jev");
  type DiscoverItem = { id: string; takeover: (ctx: ExtensionContext) => Promise<string> };
  type DiscoverReply = (item: DiscoverItem) => void;
  const discoverHandlers: ((reply: DiscoverReply) => void)[] = [];
  const api = {
    on: () => () => {},
    registerCommand: () => {},
    registerVirtualModel: () => {},
    events: {
      on: (event: string, handler: (payload: unknown) => void) => {
        if (event === "ui-decision:discover") discoverHandlers.push(handler as (reply: DiscoverReply) => void);
        return () => {};
      },
      emit: (event: string, payload: { id?: string; begin?: () => void; reply?: (value: string | null) => void }) => {
        if (event !== "ui-decision:query") return;
        payload.begin?.();
        payload.reply?.(payload.id === "pi-model-router:pool-selection" ? "token" : null);
      },
    },
    setModel: async () => true,
  } as unknown as ExtensionAPI;
  const baseCtx = {
    cwd, mode: "rpc", hasUI: false, model: makeModel("fixture", "active"), thinkingLevel: "low",
    sessionManager: { getHeader: () => ({ id: "pool-inherit" }), getBranch: () => [] },
    ui: { setWidget: () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {}, notify: () => {} },
    modelRegistry: {
      getAvailable: () => [makeModel("fixture", "a"), makeModel("fixture", "b")],
      find: (provider: string, id: string) => provider === "fixture" && (id === "a" || id === "b") ? makeModel("fixture", id) : undefined,
      getProviderAuthStatus: () => ({ configured: true }),
      hasConfiguredAuth: (model: { id?: string }) => model?.id === "jev",
      getModelOfType: (_kind: string, provider: string, id: string) => provider === "fixture" && id === "jev" ? jev : undefined,
      getAvailableOfType: async () => [jev],
      classify: async () => ({}),
    },
  } as unknown as ExtensionContext;
  try {
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = agent;
    extension(api);
    const deliverFn = discoverHandlers[0];
    if (!deliverFn) throw new Error("discover handler missing");
    const items: DiscoverItem[] = [];
    deliverFn((item: DiscoverItem) => {
      items.push(item);
    });
    const poolItem = items.find((item) => item.id === "pi-model-router:pool-selection");
    assert.ok(poolItem);
    assert.equal(await poolItem.takeover(baseCtx), "按合规候选判定",
      "poolSelection.model 缺省时继承 classifier.piNative.model");
    const missingCtx = {
      ...baseCtx,
      modelRegistry: { ...baseCtx.modelRegistry, getModelOfType: () => undefined },
    } as unknown as ExtensionContext;
    assert.equal(await poolItem.takeover(missingCtx), "模型不可用",
      "继承的模型解析不到时仍如实报不可用");
  } finally {
    process.chdir(originalCwd);
    if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgent;
    rmSync(cwd, { recursive: true, force: true });
  }
});
