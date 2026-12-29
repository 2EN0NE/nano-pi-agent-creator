import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import { emptyProfiles } from "../model-profiles.ts";
import { askPoolJudgment } from "../pool-judgment.ts";
import { makeModel, makePiClassifierModel } from "./helpers.ts";
import { summarizeRepository } from "../repository-summary.ts";

it("counts only committed source and package markers, with no paths or text in the result", async () => {
  const path = mkdtempSync(join(tmpdir(), "router-summary-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { stdio: "ignore" });
  const put = (file: string, text: string) => {
    const dest = join(path, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  try {
    git("init");
    put("package.json", "{}");
    put("src/nested/package.json", "{}");
    put("src/name-with\nnewline.ts", "const privateValue = 1;\n\nexport { privateValue };\n");
    put("src/helper.py", "print(1)\n");
    put("src/empty.go", "\n");
    put("vendor/pkg/package.json", "{}");
    put("extensions/router/upstream/index.ts", "ignored third-party source");
    put("src/generated/output.ts", "ignored generated source");
    put("src/grammar.generated.ts", "ignored generated source");
    put("src/marked.ts", "ignored attributed source");
    put(".gitattributes", "src/marked.ts linguist-generated\n");
    put("node_modules/foo/index.js", "ignored dependency");
    git("add", "-f", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture");
    put("src/helper.py", "dirty source\nmore dirty source\n");
    put("src/untracked.ts", "untracked source\n");
    put(".gitattributes", "src/helper.py linguist-generated\n");
    const expected = { sourceFiles: 3, codeLines: 3, languages: { Go: 1, Python: 1, TypeScript: 1 }, packageOrModuleCount: 2 };
    assert.deepEqual(await summarizeRepository(path, new AbortController().signal), expected);
    assert.deepEqual(await summarizeRepository(path, new AbortController().signal), expected);
    assert.equal(await summarizeRepository(path, AbortSignal.abort()), "未知");
    const missing = join(path, "not-a-directory");
    assert.equal(await summarizeRepository(missing, new AbortController().signal), "未知");

    const requests: ClassifierContext[] = [];
    const jev = makePiClassifierModel("fixture", "jev");
    const registry = {
      getModelOfType: () => jev,
      getAvailableOfType: async () => [jev],
      classify: async (_model: unknown, context: ClassifierContext): Promise<ClassifierResult> => {
        requests.push(context);
        return { api: jev.api, provider: jev.provider, model: jev.id, timestamp: 0, stopReason: "stop", answers: {} };
      },
    };
    const profiles = emptyProfiles();
    profiles.models["fixture/a"] = { scores: { reasoning: 3, coding: 4, longContext: 3, contextWindow: 3, toolUse: 3, speed: 3, cost: 3 }, note: "private profile note", updatedAt: "" };
    const common = { registry, model: "fixture/jev", prompt: "Investigate the integration", tier: "general",
      candidates: [makeModel("fixture", "a"), makeModel("fixture", "b")], profiles, signal: new AbortController().signal };
    await askPoolJudgment({ ...common, version: "v2", cwd: path });
    await askPoolJudgment({ ...common, version: "v3", cwd: path });
    await askPoolJudgment({ ...common, version: "v3", cwd: missing });
    assert.equal(requests.length, 3);
    const [v2, v3, unknown] = requests;
    const appended = "把仓库聚合摘要作为辅助证据。只有任务确实涉及广泛搜索、跨模块变更或整合大量上下文时，仓库规模与结构才应影响选择。仓库大不等于任务难；数据缺失时按 V2 的规则判断。";
    assert.deepEqual(v3, { state: { ...v2!.state, repositorySummary: expected }, questions: { model: {
      ...v2!.questions.model, instructions: `${v2!.questions.model!.instructions}\n${appended}`,
    } } });
    assert.deepEqual(unknown, { ...v3, state: { ...v3!.state, repositorySummary: "未知" } });
    assert.doesNotMatch(JSON.stringify(requests), /private profile note|privateValue|name-with|vendor\/pkg|router-summary-/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
