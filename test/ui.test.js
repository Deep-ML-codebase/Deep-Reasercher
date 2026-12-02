import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { startWorkspace } from "../src/ui-server.js";
import { searchHistory } from "../src/history.js";

test("OpenRouter PKCE keeps its key on the server and rejects a replay", async t => {
  let verifier;
  const { origin, get, post } = await fixture(t, undefined, { exchange: async (url, init) => {
    assert.equal(url, "https://openrouter.ai/api/v1/auth/keys");
    verifier = JSON.parse(init.body).code_verifier;
    return Response.json({ key: "router-secret" });
  } });
  const { url } = await (await post("/api/connect/openrouter", { model: "custom/model" })).json();
  const params = new URL(url).searchParams;
  const callback = new URL(params.get("callback_url"));
  const visit = state => fetch(callback.href + "?code=abc&state=" + state, { redirect: "manual" });
  assert.equal((await visit("wrong")).status, 400);
  const ok = await visit(params.get("state"));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), origin + "/?chat=1");
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), params.get("code_challenge"));
  const state = await get("/api/workspace");
  assert.equal(state.model, "custom/model");
  assert.equal(state.connected, true);
  assert.ok(!JSON.stringify(state).includes("router-secret"));
  assert.equal((await visit(params.get("state"))).status, 400);
});

test("Pi streams from a local model and uses its tools without sending a router credential", async t => {
  const calls = [];
  const local = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ data: [{ id: "test-local" }] }));
    }
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer local");
    let data = "";
    for await (const chunk of req) data += chunk;
    const input = JSON.parse(data);
    calls.push(input);
    const first = calls.length === 1;
    const delta = first ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: "test_parameter", arguments: JSON.stringify({ name: "degree", value: 2 }) } }] } :
      { role: "assistant", content: "The paired run is complete." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [part, finish_reason] of [[delta, null], [{}, first ? "tool_calls" : "stop"]])
      res.write("data: " + JSON.stringify({ id: "local-id", model: "test-local", object: "chat.completion.chunk",
        created: 10, choices: [{ index: 0, delta: part, finish_reason }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => local.listen(0, "127.0.0.1", resolve));
  t.after(() => local.close());
  const baseUrl = "http://127.0.0.1:" + local.address().port + "/v1";
  const { get, post, until } = await fixture(t);
  await post("/api/settings", { key: "router-only", model: "custom/model" });
  assert.equal((await post("/api/local-models", { baseUrl: "https://example.com/v1" })).status, 400);
  assert.deepEqual(await (await post("/api/local-models", { baseUrl })).json(), ["test-local"]);
  assert.equal((await post("/api/settings", { provider: "local", model: "missing", baseUrl })).status, 400);
  assert.equal((await post("/api/settings", { provider: "local", model: "test-local", baseUrl })).status, 200);
  assert.equal((await post("/api/start", { mode: "agent", idea: "Test degree 2", seeds: [1] })).status, 202);
  const { job } = await until(s => s.job.status !== "running");
  assert.equal(job.status, "complete", job.phase);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.model === "test-local"));
  assert.equal((await get("/api/review?id=" + job.runId)).pairs.length, 1);
});

test("both cloud targets require connection and approval and return verifiable worker logs", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = [];
  function spawnBridge(action, provider) {
    // Replace the provider allocation with a local process running the exact uploaded command.
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), kill() {} });
    const close = code => { child.stdout.end(); child.stderr.end(); child.emit("close", code); };
    if (action !== "run") setImmediate(() => close(0));
    else child.stdin.once("data", bytes => {
      const plan = JSON.parse(bytes);
      plans.push({ provider, plan });
      const proc = spawn(process.execPath, plan.command.slice(1), {
        env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir }, windowsHide: true });
      proc.stdout.pipe(child.stdout, { end: false });
      proc.stderr.pipe(child.stderr, { end: false });
      proc.on("close", close);
    });
    return child;
  }
  const { post, get, until } = await fixture(t, undefined, { spawnBridge });
  for (const [provider, machine] of [["modal", "T4"], ["huggingface", "t4-small"]]) {
    const compute = { provider, machine, minutes: 2, image: "node:22-bookworm", approved: true };
    const body = { mode: "compare", seeds: [2], parameter: "degree", value: 2, compute };
    assert.equal((await post("/api/start", body)).status, 400);
    await post("/api/compute", { provider, action: "login" });
    for (let i = 0; i < 20 && (await get("/api/compute"))[provider].status !== "connected"; i++) await wait(10);
    assert.equal((await post("/api/start", { ...body, compute: { ...compute, approved: false } })).status, 400);
    const before = plans.length;
    assert.equal((await post("/api/start", body)).status, 202);
    const { job } = await until(s => s.job.status !== "running");
    assert.equal(job.status, "complete", job.phase);
    const result = await get("/api/review?id=" + job.runId);
    assert.equal(result.runtime.provider, provider);
    assert.equal(result.pairs.length, 1);
    assert.equal(result.curves.length, 2);
    assert.equal(plans.length - before, 2);
    assert.equal(plans.at(-1).plan.seconds, 120);
    await post("/api/compute", { provider, action: "disconnect" });
    assert.equal((await get("/api/compute"))[provider].status, "disconnected");
  }
});

async function fixture(t, streamFn, options) {
  const output = await mkdtemp(path.join(tmpdir(), "research-ui-"));
  const server = await startWorkspace({ output, port: 0, streamFn, ...options });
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

test("chats retain separate transcripts, runs and evidence across a server restart", async (t) => {
  const output = await mkdtemp(path.join(tmpdir(), "research-chats-"));
  let server = await startWorkspace({ output, port: 0 });
  t.after(async () => {
    await server.shutdown();
    await rm(output, { recursive: true, force: true });
  });
  async function request(route, body) {
    const origin = "http://127.0.0.1:" + server.address().port;
    return fetch(
      origin + "/api/" + route,
      body && {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }
  const { id } = await (await request("chats", { title: "Wider mixer" })).json();
  for (const owner of [1, id]) {
    assert.equal(
      (await request("start?chat=" + owner, { mode: "compare", parameter: "degree", value: 2, seeds: [11] }))
        .status,
      202,
    );
    for (let i = 0; i < 240; i++) {
      const state = await (await request("state?chat=" + owner)).json();
      if (state.job.status !== "running") {
        assert.equal(state.job.status, "complete");
        break;
      }
      await wait(25);
    }
  }
  await server.shutdown();
  server = await startWorkspace({ output, port: 0 });
  assert.deepEqual(
    (await (await request("chats")).json()).map((c) => c.title),
    ["First chat", "Wider mixer"],
  );
  const [first] = await (await request("history?chat=1")).json();
  const other = await (await request("history?chat=" + id)).json();
  assert.equal(other.length, 1);
  assert.notEqual(first.id, other[0].id);
  const transcript = (await (await request("state?chat=" + id)).json()).messages;
  assert.equal(transcript.length, 2);
  assert.equal(transcript[1].runId, other[0].id);
  assert.equal((await request("review?chat=" + id + "&id=" + first.id)).ok, false);
  assert.equal((await request("comparison?chat=1&first=" + first.id + "&second=" + other[0].id)).ok, false);
  assert.equal((await searchHistory({ output: path.join(output, "chats", String(id)) }))[0].id, other[0].id);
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
