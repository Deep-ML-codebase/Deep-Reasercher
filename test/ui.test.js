import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { startWorkspace } from "../src/ui-server.js";

async function fixture(t, streamFn) {
  const output = await mkdtemp(path.join(tmpdir(), "research-ui-"));
  const server = await startWorkspace({ output, port: 0, streamFn });
  t.after(async () => {
    await server.shutdown();
    await rm(output, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = async (route) => (await fetch(origin + route)).json();
  const post = (route, body, headers = {}) =>
    fetch(origin + route, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  async function until(predicate) {
    for (let i = 0; i < 240; i++) {
      const state = await get("/api/state");
      if (predicate(state)) return state;
      await wait(25);
    }
    throw new Error("Workspace task did not reach expected state.");
  }
  return { origin, post, get, until };
}

test("workspace compares two local candidates, retains curves and rejects foreign mutations", async (t) => {
  const { origin, post, get, until } = await fixture(t);
  assert.match(await (await fetch(origin)).text(), /New comparison/);
  assert.equal((await get("/api/workspace")).metric, "validation_mse");
  const action = { mode: "compare", parameter: "degree", value: 2, seeds: [12, 34] };
  assert.equal((await post("/api/start", action, { Origin: "https://example.com" })).status, 403);
  assert.equal((await post("/api/start", action)).status, 202);
  assert.equal((await post("/api/start", action)).status, 409);
  const first = (await until((s) => s.job.status === "complete")).job.runId;
  const review = await get("/api/review?id=" + first);
  assert.equal(review.curves.length, 4);
  assert.equal(review.curves[0].points.length, 40);
  assert.equal(review.statistics.pairs, 2);
  assert.equal((await post("/api/start", { ...action, parameter: "learningRate", value: 0.3 })).status, 202);
  const second = (await until((s) => s.job.status === "complete")).job.runId;
  const comparison = await get("/api/comparison?first=" + first + "&second=" + second);
  assert.equal(comparison.pairs.length, 2);
  assert.equal(comparison.pairs[0].candidate, review.pairs[0].candidate);
  assert.equal((await get("/api/history")).length, 2);
});

test("workspace preserves pending Pi edits across reads and accepts only the active task decision", async (t) => {
  let calls = 0;
  const streamFn = (model) => {
    const first = calls++ === 0;
    const content = first
      ? [
          {
            type: "toolCall",
            id: "approval",
            name: "test_edit",
            arguments: {
              file: "model.mjs",
              before: "x ** j",
              after: "j === 0 ? 1 : x * x",
            },
          },
        ]
      : [{ type: "text", text: "See the measured results." }];
    const message = {
      role: "assistant",
      model: model.id,
      api: model.api,
      provider: model.provider,
      timestamp: Date.now(),
      content,
      stopReason: first ? "toolUse" : "stop",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    return stream;
  };
  const { post, get, until } = await fixture(t, streamFn);
  await post("/api/settings", { model: "test/custom", key: "FAKE_VALUE_FOR_TEST" });
  assert.ok(!JSON.stringify(await get("/api/workspace")).includes("FAKE_VALUE_FOR_TEST"));
  await post("/api/start", { mode: "agent", idea: "Try a new feature", seeds: [1] });
  const { job } = await until((s) => s.job.edit);
  assert.equal(job.edit.file, "model.mjs");
  assert.equal((await get("/api/history")).length, 0);
  assert.equal((await post("/api/edit", { id: "wrong", accept: true })).status, 409);
  assert.equal((await post("/api/edit", { id: job.id, accept: true })).status, 200);
  const done = await until((s) => s.job.status !== "running");
  assert.equal(done.job.status, "complete");
  assert.equal(done.messages.at(-1).role, "Pi");
  assert.equal((await get("/api/history")).length, 1);
});
