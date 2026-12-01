import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { compare, readProject, replay, withParameter } from "../src/compare.js";
import { investigate, askHistory } from "../src/agent.js";
import { searchHistory } from "../src/history.js";
import { reviewRun } from "../src/review.js";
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

test("catalog searches legacy snapshots, partial runs, and corrupt neighbors independently", async t => {
  const output = await temp(t), project = await readProject(source);
  const run = await compare(project, withParameter(project, "degree", 2), { output, seeds: [1, 2] });
  const file = path.join(run.dir, "report.json");
  delete run.report.changes;
  await writeFile(file, JSON.stringify(run.report));
  const [entry] = await searchHistory({ output, query: "DEGREE validation_mse", status: "complete" });
  assert.equal(entry.id, path.basename(run.dir));
  assert.equal((await reviewRun(entry.id, { output })).assessment, "checks passed");
  const bad = path.join(output, "run-broken");
  await mkdir(bad);
  await writeFile(path.join(bad, "report.json"), "{");
  assert.equal((await searchHistory({ output, status: "unreadable" }))[0].id, "run-broken");
  await writeFile(file, JSON.stringify({ ...run.report, status: "failed", statistics: undefined, pairs: [], error: "Timed out" }));
  assert.equal((await searchHistory({ output, query: "timed out", status: "failed" }))[0].id, entry.id);
  assert.equal((await reviewRun(entry.id, { output })).assessment, "incomplete");
  assert.deepEqual(await searchHistory({ output: path.join(output, "absent") }), []);
  await assert.rejects(reviewRun("../" + entry.id, { output }), /run ID/);
});

test("review rejects forged statistics, logs, and mismatched snapshots", async t => {
  const output = await temp(t), project = await readProject(source);
  const run = await compare(project, withParameter(project, "degree", 2), { output });
  const id = path.basename(run.dir);
  run.report.statistics.meanGain += 1;
  await writeFile(path.join(run.dir, "report.json"), JSON.stringify(run.report));
  await writeFile(path.join(run.dir, "candidate-1.log"), "DEEPML_METRIC {}\n--- stderr ---\n");
  await writeFile(path.join(run.dir, "candidate", "train.mjs"), "changed evaluator");
  const review = await reviewRun(id, { output });
  assert.equal(review.assessment, "unverified");
  assert.equal(review.statistics, null);
  for (const ref of ["candidate-1.log", "candidate/train.mjs", "report.json#statistics", "report.json#revisions"]) {
    assert.ok(review.findings.some(f => f.evidence.includes(ref)), ref);
  }
});

test("review cites distinct alternatives using overlapping seeds and held-out references", async t => {
  const output = await temp(t), project = await readProject(source);
  const first = await compare(project, withParameter(project, "degree", 2), { output });
  const files = new Map(project.files);
  files.set("model.mjs", Buffer.from(files.get("model.mjs") + "\n// inspect validation split\n"));
  const second = await compare(project, { ...project, files }, { output });
  const review = await reviewRun(path.basename(second.dir), { output });
  assert.equal(review.assessment, "needs attention");
  assert.ok(review.findings.some(f => f.evidence.includes("../" + path.basename(first.dir) + "/report.json")));
  assert.ok(review.findings.some(f => f.evidence.some(ref => ref.startsWith("candidate/model.mjs:"))));
  assert.ok(review.findings.some(f => f.message.includes("One seed")));
});

test("Pi can answer from history with only read tools and without launching a trial", async t => {
  const output = await temp(t), project = await readProject(source);
  const run = await compare(project, withParameter(project, "degree", 2), { output });
  const reply = modelResponse("review_run", { id: path.basename(run.dir) });
  let sawEvidence = false;
  const streamFn = (model, context) => {
    const system = context.messages.find(m => m.role === "system");
    assert.deepEqual(system.toolsAdded.map(tool => tool.name).sort(), ["review_run", "search_history"]);
    if (JSON.stringify(context.messages).includes("One seed cannot establish")) sawEvidence = true;
    return reply(model);
  };
  assert.match(await askHistory("Did it help?", { modelId: "test/model", streamFn, output }), /gain/);
  assert.ok(sawEvidence);
  const before = await readFile(path.join(run.dir, "report.json"), "utf8");
  const answer = await investigate(project, "What did we already try?", { modelId: "test/model", output,
    streamFn: modelResponse("search_history", { query: "degree" }) });
  assert.ok(answer.explanation && !answer.report);
  assert.equal((await searchHistory({ output })).length, 1);
  assert.equal(await readFile(path.join(run.dir, "report.json"), "utf8"), before);
});
