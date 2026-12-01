import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { compare, readProject, replay, withParameter } from "../src/compare.js";
import { investigate } from "../src/agent.js";
import { summarize, validateSeeds } from "../src/stats.js";

const source = fileURLToPath(new URL("../examples/regression", import.meta.url));
async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "research-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("paired intervals preserve direction, uncertainty and practical threshold", () => {
  const pairs = [1, 2, 3, 4, 5].map(baseline => ({ baseline, candidate: 0 }));
  const s = summarize(pairs, "min", 6);
  assert.equal(s.verdict, "improved");
  assert.ok(Math.abs(s.interval95[0] - 1.037) < 0.002);
  assert.equal(s.worthwhile, false);
  assert.equal(summarize(pairs, "max").verdict, "regressed");
  assert.equal(summarize(pairs.slice(0, 1), "min").verdict, "exploratory");
  assert.equal(summarize([pairs[0], pairs[0]], "min").interval95, null);
  assert.equal(summarize([{ baseline: 1, candidate: 0 }, { baseline: 0, candidate: 1 }], "min").verdict, "inconclusive");
  assert.throws(() => validateSeeds([1, 1]), /distinct/);
});

test("real runs replay identical pairs and reject mutated source and evaluator", async t => {
  const output = await temp(t);
  const baseline = await readProject(source);
  const candidate = withParameter(baseline, "degree", 2);
  const run = await compare(baseline, candidate, { output, seeds: [12, 34, 56] });
  assert.equal(run.report.status, "complete");
  const second = await replay(run.dir, { output });
  assert.deepEqual(run.report.pairs, second.report.pairs);
  assert.deepEqual(run.report.revisions, second.report.revisions);
  const snap = path.join(run.dir, "candidate", "model.mjs");
  await writeFile(snap, "// altered");
  await assert.rejects(replay(run.dir, { output }), /revision/);
  const files = new Map(candidate.files).set("train.mjs", Buffer.from("changed evaluator"));
  await assert.rejects(compare(baseline, { ...candidate, files }, { output }), /Fixed evaluation/);
});

function modelResponse(tool, args) {
  let calls = 0;
  return model => {
    const first = calls++ === 0;
    const content = first ? [{ type: "toolCall", id: "example", name: tool, arguments: args }] :
      [{ type: "text", text: "Read the measured gain in the report." }];
    const message = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
      timestamp: Date.now(), content, stopReason: first ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    return stream;
  };
}
test("Pi executes a measured comparison with a custom model ID", async t => {
  const output = await temp(t);
  const project = await readProject(source);
  const result = await investigate(project, "Add quadratic feature", { modelId: "test/local-model",
    streamFn: modelResponse("test_parameter", { name: "degree", value: 2 }), output });
  assert.equal(result.report.statistics.pairs, 1);
  assert.equal(result.report.origin.model, "test/local-model");
  assert.ok(result.report.statistics.meanGain > 0);
});

test("Pi source edits require review, preserve the baseline, and execute the accepted snapshot", async t => {
  const output = await temp(t), project = await readProject(source);
  const edit = { file: "model.mjs", before: "x ** j", after: "j === 0 ? 1 : x * x" };
  const options = { modelId: "test/custom", output };
  await assert.rejects(investigate(project, "test feature", { ...options, approveEdit: async () => false,
    streamFn: modelResponse("test_edit", edit) }), /declined/);
  const result = await investigate(project, "test feature", { ...options, approveEdit: async e => e.file === edit.file,
    streamFn: modelResponse("test_edit", edit) });
  assert.equal(result.report.pairs.length, 1);
  assert.deepEqual(result.report.origin.change, edit);
  assert.match(await readFile(path.join(result.dir, "baseline", "model.mjs"), "utf8"), /x \*\* j/);
});
