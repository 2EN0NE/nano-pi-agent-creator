import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, SessionMessageEntry, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import bifrostExtension from "../index.ts";
import { ReliabilityV2Store } from "../reliability-v2-store.ts";
import { createProviderCooldownStore, providerReliabilityPath, reliabilityV2Config, reliabilityV2Path } from "../runtime-reliability-v2.ts";
import { ProviderCooldownStore, providerScopeModelKey } from "../provider-cooldowns.ts";
import { modelScopeKey } from "../reliability-v2.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER } from "../virtual-model.ts";
import { errorMessage, makeModel, makeRegistry } from "./helpers.ts";

// Drive the actual registered adapter with an exact simulated Pi retry callback.
// The pinned-Pi integration suite separately establishes the host callback shape.
type NativeProjection = "exact" | "wrongOmission" | "partialOutput" | "compaction" | "toolHistory";

async function withNativeRetry(run: (fixture: NativeRetryFixture) => Promise<void>, stateVersion: 1 | 2 = 2, projection: NativeProjection = "exact", failureText = "temporary retryable failure", reserveExpiresAt?: number, failover?: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "bifrost-native-runtime-"));
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"));
  const a = makeModel("fixture-a", "failed");
  const b = makeModel("fixture-b", "healthy");
  const reliability = { stateVersion, failureThreshold: 3, failover, retryOnAllowanceExhausted: false } as const;
  const configPath = join(cwd, ".pi", "bifrost.json");
  const config = {
    ...(stateVersion === 2 ? { schemaVersion: 2 } : {}), enabled: true, default: "quick", strategy: "first",
    classifier: { enabled: false }, models: { quick: ["fixture-a/failed", "fixture-b/healthy"] }, reliability,
    ...(reserveExpiresAt === undefined ? {} : { economics: alternateReserve(reserveExpiresAt) }),
  };
  let notify: ExtensionContext["ui"]["notify"] | undefined;
  writeFileSync(configPath, JSON.stringify(config));
  const user = { role: "user", content: [{ type: "text", text: "native retry fixture" }] };
  const branch: SessionMessageEntry[] = [
    { type: "message", id: "user", parentId: "root", timestamp: new Date().toISOString(), message: user as never },
  ];
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => Promise<unknown>>();
  let definition: VirtualModelDefinition | undefined;
  let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
  const abort = new AbortController();
  let queued = false;
  let sessionId = "native-fixture";
  const ctx = {
    cwd, mode: "rpc", get hasUI() { return notify !== undefined; }, signal: abort.signal,
    hasPendingMessages: () => queued,
    model: { ...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID), api: "pi-virtual" },
    modelRegistry: { ...makeRegistry([a, b]), refresh: async () => ({ refreshed: [], errors: [] }) },
    sessionManager: { getHeader: () => ({ id: sessionId }), getBranch: () => branch },
    ui: { notify: (...args: Parameters<ExtensionContext["ui"]["notify"]>) => notify?.(...args), setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {} },
  } as unknown as ExtensionContext;
  const pi = {
    registerVirtualModel: (value: VirtualModelDefinition) => { definition = value; },
    registerCommand: (_name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { command = options.handler; },
    on: (event: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(event, handler); return () => {}; },
    setModel: async () => true,
  } as unknown as ExtensionAPI;
  try {
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    bifrostExtension(pi);
    assert.ok(definition?.route && command);
    if (stateVersion === 2) await command("reliability migrate --fresh", ctx);
    await handlers.get("agent_start")?.({ type: "agent_start" } as never, ctx);
    await handlers.get("message_start")?.({ type: "message_start", message: user } as never, ctx);
    const route = definition.route as (request: ModelRouteRequest, ctx: ExtensionContext) => Promise<{ model: unknown }>;
    const request = { model: ctx.model, reason: "user", thinkingLevel: "low", messages: [user] } as unknown as ModelRouteRequest;
    assert.equal((await route(request, ctx)).model, a);
    const failed = errorMessage({ provider: a.provider, model: a.id, errorMessage: failureText,
      ...(projection === "partialOutput" ? { content: [{ type: "text", text: "partial output" }] } : {}),
    });
    if (projection === "compaction") branch.push({ type: "compaction", id: "compaction", parentId: "user" } as never);
    if (projection === "toolHistory") branch.push({ type: "message", id: "tool-result", parentId: "user", message: { role: "toolResult" } } as never);
    branch.push({ type: "message", id: "failure", parentId: "user", timestamp: new Date().toISOString(), message: failed });
    await handlers.get("turn_end")?.({ messageEntryId: "failure", message: failed, toolResults: [], toolResultEntryIds: [] } as never, ctx);
    // V1 records failed attempts through the host agent_end observer before native retry.
    await handlers.get("agent_end")?.({ messages: [user, failed] } as never, ctx);
    branch.push({ type: "context_edit", targetId: projection === "wrongOmission" ? "unrelated" : "failure", replacement: null } as never);
    const store = new ReliabilityV2Store({ path: reliabilityV2Path(cwd), config: reliabilityV2Config(reliability), requireInitialized: true });
    await run({
      b, store, cwd, abort, setNotify: callback => { notify = callback; }, queue: () => { queued = true; }, changeBranch: () => { branch.push({ type: "custom" } as never); },
      changeSession: () => { sessionId = "replacement-session"; },
      reload: async () => {
        writeFileSync(configPath, JSON.stringify({ ...config, strategy: "random" }));
        await command!("reload", ctx);
      },
      manualSelect: () => {
        (ctx as { model: typeof a }).model = a;
        return handlers.get("model_select")!({ model: a, source: "set" } as never, ctx);
      },
      settle: async () => { await handlers.get("agent_settled")?.({} as never, ctx); },
      retry: () => route({ ...request, reason: "retry", failed: { model: a, thinkingLevel: "low", message: failed } } as unknown as ModelRouteRequest, ctx),
    });
  } finally {
    try { await handlers.get("session_shutdown")?.({} as never, ctx); }
    finally {
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

function alternateReserve(expiresAt: number) {
  return {
    mode: "policy",
    scopes: { alternate: { kind: "model", model: "fixture-b/healthy" } },
    sources: [{ id: "manual", scopeRef: "alternate", authority: "declared" }],
    admission: [{ id: "daily", scopeRef: "alternate", windowId: "day", reserveRatio: 0.2, unknown: "block" }],
    observations: [{ sourceId: "manual", scopeRef: "alternate", billing: "metered", observedAt: Date.now() - 1, expiresAt,
      revision: 1, windows: [{ id: "day", period: { id: "p1", sequence: 1 }, unit: "ratio", remaining: 0.8 }] }],
  };
}

interface NativeRetryFixture {
  setNotify: (notify: ExtensionContext["ui"]["notify"]) => void;
  b: ReturnType<typeof makeModel>;
  store: ReliabilityV2Store;
  cwd: string;
  changeSession: () => void;
  reload: () => Promise<void>;
  manualSelect: () => Promise<unknown>;
  settle: () => Promise<void>;
  abort: AbortController;
  queue: () => void;
  changeBranch: () => void;
  retry: () => Promise<{ model: unknown }>;
}

function receipts(store: ReliabilityV2Store) {
  return Object.values(store.readSnapshot().dispatches).map(receipt => [receipt.scopes[0]?.modelKey, receipt.settledKind]);
}

const settlementRejected = /failed dispatch settlement or routing authority could not be confirmed/;

for (const mode of [1, 2] as const) {
  test(`native V${mode} adapter stops if the required inferred rate pause cannot be saved`, async t => {
    await withNativeRetry(async ({ retry, store }) => {
      const fault = t.mock.method(ProviderCooldownStore.prototype, "pauseRate", async () => {
        throw new Error("fixture provider pause write failed");
      });
      await assert.rejects(retry, /provider pause or routing authority could not be confirmed/, "unconfirmed provider pause must prevent alternate admission");
      assert.equal(fault.mock.callCount(), 1);
      if (mode === 2) assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
    }, mode, "exact", "429 Too many requests");
  });
}

for (const mode of [1, 2] as const) {
  test(`native V${mode} adapter never selects B when queued work already invalidates authority`, async () => {
    await withNativeRetry(async ({ retry, queue, b, store }) => {
      queue();
      // Pi may retain its own sticky retry or reject the boundary; neither grants B.
      const result = await retry().then(route => route.model, () => undefined);
      assert.notEqual(result, b, "entry-time queued activity must not authorize B");
      if (mode === 2) assert.ok(receipts(store).every(([model]) => model === "fixture-a/failed"));
    }, mode);
  });
}

test("native adapter admits B only after fresh A settlement", async () => {
  await withNativeRetry(async ({ b, retry, store }) => {
    assert.equal((await retry()).model, b);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", undefined]]);
  });
});

test("native adapter rejects duplicate A settlement instead of admitting B", async t => {
  await withNativeRetry(async ({ retry, store }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      assert.equal((await settle.call(this, request)).status, "settled");
      const duplicate = await settle.call(this, request);
      assert.equal(duplicate.status, "duplicate");
      return duplicate;
    });
    await assert.rejects(retry, settlementRejected, "duplicate A settlement must not authorize B");
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter rejects an unconfirmed A settlement without admitting B", async t => {
  await withNativeRetry(async ({ retry, store, settle: settleAgent }) => {
    const settle = ReliabilityV2Store.prototype.settle;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
      const lock = this.lockPath;
      writeFileSync(lock, "malformed held lock");
      try { return await settle.call(this, request); }
      finally { rmSync(lock); }
    });
    await assert.rejects(retry, settlementRejected);
    assert.equal(fault.mock.callCount(), 1, "fault must reach the actual settlement owner");
    assert.deepEqual(receipts(store), [["fixture-a/failed", undefined]]);
    fault.mock.restore();
    await settleAgent();
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
    assert.ok(Object.values(store.readSnapshot().scopes).every(scope => scope.lease === undefined));
  });
});

test("native adapter stops when B admission is rejected after A settles", async t => {
  await withNativeRetry(async ({ retry, store }) => {
    const admit = ReliabilityV2Store.prototype.admit;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
      const rejected = await admit.call(this, { ...request, modelKeys: [] });
      assert.notEqual(rejected.status, "admitted");
      return rejected;
    });
    await assert.rejects(retry, /reliability state rejected admission/);
    assert.equal(fault.mock.callCount(), 1);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"]]);
  });
});

test("native adapter continues after the persisted provider pause notice throws", async () => {
  await withNativeRetry(async ({ b, cwd, retry, setNotify, store }) => {
    const path = providerReliabilityPath(cwd);
    const key = modelScopeKey(providerScopeModelKey("rate", "fixture-a"));
    const readPause = () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).scopes[key]?.openUntil : undefined;
    const pauseAtNotice: (number | undefined)[] = [];
    setNotify(message => {
      if (!message.includes("rate limit inferred from error text")) return;
      pauseAtNotice.push(readPause());
      throw new Error("fixture notification failed");
    });
    assert.equal(readPause(), undefined);
    assert.equal((await retry()).model, b, "notification failure must not block the alternate");
    assert.equal(pauseAtNotice.length, 1, "the persisted pause must trigger the failing notice");
    assert.ok(pauseAtNotice[0], "the provider pause must already be durable when the notice fails");
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", undefined]]);
  }, 2, "exact", "429 Too many requests");
});

for (const expiresDuringAdmission of [false, true]) {
  test(`native adapter ${expiresDuringAdmission ? "rejects expired" : "accepts fresh"} reserve evidence after alternate admission`, async t => {
    const now = Date.now();
    const expiresAt = now + 60_000;
    const clock = t.mock.method(Date, "now", () => now);
    try {
      await withNativeRetry(async ({ b, retry, store }) => {
        const admit = ReliabilityV2Store.prototype.admit;
        const admission = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
          const result = await admit.call(this, request);
          assert.equal(result.status, "admitted", "the alternate must pass durable admission before expiry");
          if (expiresDuringAdmission) clock.mock.mockImplementation(() => expiresAt);
          return result;
        });
        if (expiresDuringAdmission) {
          await assert.rejects(retry, /reserve evidence no longer admits the alternate/, "expired reserve evidence must prevent dispatch");
          assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
        } else {
          assert.equal((await retry()).model, b);
        }
        assert.equal(admission.mock.callCount(), 1);
      }, 2, "exact", undefined, expiresAt);
    } finally {
      clock.mock.restore();
    }
  });
}

const invalidations = {
  cancellation: (fixture: NativeRetryFixture) => fixture.abort.abort(),
  queuedActivity: (fixture: NativeRetryFixture) => fixture.queue(),
  projectionChange: (fixture: NativeRetryFixture) => fixture.changeBranch(),
  sessionIdentityChange: (fixture: NativeRetryFixture) => fixture.changeSession(),
};

for (const [name, invalidate] of Object.entries(invalidations)) {
  test(`native adapter stops on ${name} during A settlement`, async t => {
    await withNativeRetry(async fixture => {
      const settle = ReliabilityV2Store.prototype.settle;
      const fault = t.mock.method(ReliabilityV2Store.prototype, "settle", async function (this: ReliabilityV2Store, request: Parameters<typeof settle>[0]) {
        const result = await settle.call(this, request);
        assert.equal(result.status, "settled");
        invalidate(fixture);
        return result;
      });
      await assert.rejects(fixture.retry, settlementRejected, `native retry must stop after ${name} invalidates authority`);
      assert.equal(fault.mock.callCount(), 1);
      assert.deepEqual(receipts(fixture.store), [["fixture-a/failed", "failure"]]);
    });
  });
}

test("native adapter abandons its newly admitted B receipt when cancellation races admission", async t => {
  await withNativeRetry(async ({ retry, store, abort }) => {
    const admit = ReliabilityV2Store.prototype.admit;
    const fault = t.mock.method(ReliabilityV2Store.prototype, "admit", async function (this: ReliabilityV2Store, request: Parameters<typeof admit>[0]) {
      const result = await admit.call(this, request);
      assert.equal(result.status, "admitted");
      abort.abort();
      return result;
    });
    await assert.rejects(retry, /native failover authority or projection changed/);
    assert.equal(fault.mock.callCount(), 1);
    assert.deepEqual(receipts(store), [["fixture-a/failed", "failure"], ["fixture-b/healthy", "cancelled"]]);
    assert.ok(Object.values(store.readSnapshot().scopes).every(scope => scope.lease === undefined));
  });
});
