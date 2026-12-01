import http from "node:http";
import path from "node:path";
import { access, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { compare, readProject, withParameter } from "./compare.js";
import { defaultStore, openRun, searchHistory } from "./history.js";
import { reviewRun } from "./review.js";
import { summarize, validateSeeds } from "./stats.js";

const demo = fileURLToPath(new URL("../examples/regression/", import.meta.url));
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/chart.js", ["chart.js", "text/javascript"]],
]);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

async function jsonBody(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw fail("Send JSON.", 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32000) throw fail("Request is too large.", 413);
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail("Expected a JSON object.");
  return body;
}

export async function startWorkspace({ folder, output = defaultStore, port = 4317, streamFn } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail("Invalid port.");
  if (!folder) {
    try {
      await access("experiment.json");
      folder = ".";
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      folder = demo;
    }
  }
  const root = path.resolve(folder);
  const base = await readProject(root);
  const storage = path.resolve(output);
  let model = process.env.OPENROUTER_MODEL || "openai/gpt-5-mini",
    key = process.env.OPENROUTER_API_KEY || "";
  let job = null,
    controller,
    decide,
    operation;
  const messages = [];
  function message(role, text) {
    messages.push({ role, text: text.slice(0, 12000) });
    if (messages.length > 24) messages.shift();
  }
  function stop() {
    controller?.abort();
    decide?.(false);
  }
  function approveEdit(edit) {
    if (controller.signal.aborted) return Promise.resolve(false);
    job.edit = edit;
    job.phase = "Waiting for edit review";
    return new Promise((resolve) => {
      decide = (answer) => {
        decide = null;
        job.edit = null;
        job.phase = answer ? "Testing edit" : "Edit declined";
        resolve(answer);
      };
    });
  }
  function onEvent(event) {
    job.runId = path.basename(event.dir);
    if (event.type === "start") job.phase = "Running " + event.side + " · seed " + event.seed;
    if (event.type === "metric") job.metrics.push({ seed: event.seed, side: event.side, value: event.value });
    if (event.type === "progress") {
      let curve = job.curves.find((c) => c.seed === event.seed && c.side === event.side);
      if (!curve) {
        curve = { seed: event.seed, side: event.side, points: [] };
        job.curves.push(curve);
      }
      if (curve.points.length >= 512) curve.points = curve.points.filter((_, i) => i % 2 === 0);
      curve.points.push(event.point);
    }
  }
  async function launch(body) {
    if (job?.status === "running") throw fail("An experiment or agent request is already active.", 409);
    const { mode, idea, seeds } = body;
    if (!["compare", "agent", "ask"].includes(mode)) throw fail("Choose an experiment action.");
    if (mode !== "ask") validateSeeds(seeds);
    const candidate = mode === "compare" ? withParameter(base, body.parameter, body.value) : null;
    if (mode !== "compare" && (!model || (!key && !streamFn)))
      throw fail("Connect OpenRouter in Settings to use Pi.");
    if (mode !== "compare" && (typeof idea !== "string" || !idea.trim() || idea.length > 4000))
      throw fail("Enter a question or idea (up to 4,000 characters).");
    const context = messages.slice(-6);
    controller = new AbortController();
    job = {
      id: randomUUID(),
      mode,
      status: "running",
      phase: mode === "compare" ? "Starting comparison" : "Pi is thinking",
      curves: [],
      metrics: [],
      started: Date.now(),
      seeds,
      runId: null,
    };
    if (mode !== "compare") message("You", idea);
    const options = {
      output: storage,
      seeds,
      onEvent,
      signal: controller.signal,
      modelId: model,
      apiKey: key,
      streamFn,
    };
    operation = (async () => {
      try {
        if (candidate) {
          await compare(base, candidate, options);
        } else {
          const { investigate, askHistory } = await import("./agent.js");
          const review =
            mode === "ask" && body.runId ? await reviewRun(body.runId, { output: storage }) : undefined;
          const answer =
            mode === "agent"
              ? (await investigate(base, idea, { ...options, approveEdit, conversation: context }))
                  .explanation
              : await askHistory(idea, { ...options, review, conversation: context });
          if (answer) message("Pi", answer);
        }
        job.status = "complete";
        job.phase = "Complete";
      } catch (error) {
        job.status = controller.signal.aborted ? "cancelled" : "failed";
        job.phase = job.status === "cancelled" ? "Cancelled" : error.message;
        if (mode !== "compare") message("Pi", job.phase);
      } finally {
        decide = null;
        job.edit = null;
      }
    })();
    return job.id;
  }
  async function inspect(id) {
    const review = await reviewRun(id, { output: storage });
    const { report } = await openRun(id, storage);
    return {
      ...review,
      error: report.error,
      startedAt: report.startedAt,
      curves: review.assessment === "unverified" ? [] : (report.curves ?? []),
    };
  }
  const server = http.createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address()?.port;
    const allowed = new Set([host, "localhost:" + server.address()?.port]);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    );
    function json(data, status = 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    }
    try {
      if (
        !allowed.has(req.headers.host) ||
        (req.headers.origin && req.headers.origin !== "http://" + req.headers.host)
      )
        throw fail("Local workspace requests only.", 403);
      const url = new URL(req.url, "http://" + host);
      if (req.method === "GET") {
        if (assets.has(url.pathname)) {
          const [file, type] = assets.get(url.pathname);
          const data = await readFile(new URL("./ui/" + file, import.meta.url));
          res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
          res.end(data);
          return;
        }
        switch (url.pathname) {
          case "/api/workspace":
            return json({
              project: path.basename(root),
              protocol: base.spec.protocol,
              choices: base.spec.choices ?? {},
              parameters: base.spec.parameters ?? {},
              metric: base.spec.metric,
              direction: base.spec.direction,
              model,
              connected: Boolean(key || streamFn),
            });
          case "/api/state":
            return json({ job, messages });
          case "/api/history":
            return json(
              await searchHistory({ output: storage, query: url.searchParams.get("q") || "", limit: 100 }),
            );
          case "/api/review":
            return json(await inspect(url.searchParams.get("id")));
          case "/api/comparison": {
            const [a, b] = await Promise.all(
              ["first", "second"].map((k) => reviewRun(url.searchParams.get(k), { output: storage })),
            );
            if (
              a.id === b.id ||
              !a.statistics ||
              !b.statistics ||
              a.revisions.baseline !== b.revisions.baseline
            )
              throw fail("Choose two verified, completed runs with the same baseline revision.");
            const reference = new Map(b.pairs.map((p) => [p.seed, p.candidate]));
            const pairs = a.pairs
              .filter((p) => reference.has(p.seed))
              .map((p) => ({ seed: p.seed, baseline: reference.get(p.seed), candidate: p.candidate }));
            if (!pairs.length) throw fail("These runs have no shared seeds.");
            return json({
              metric: a.metric,
              pairs,
              statistics: summarize(pairs, a.direction, a.statistics.minimumGain),
            });
          }
        }
      } else if (req.method === "POST") {
        if (req.headers.origin !== "http://" + req.headers.host)
          throw fail("Same-origin request required.", 403);
        const body = await jsonBody(req);
        switch (url.pathname) {
          case "/api/settings":
            if (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200)
              throw fail("Enter an OpenRouter model ID.");
            if (body.key !== undefined && typeof body.key !== "string") throw fail("Invalid key.");
            model = body.model.trim();
            if (body.key !== undefined) key = body.key.trim();
            return json({ model, connected: Boolean(key || streamFn) });
          case "/api/start":
            return json({ id: await launch(body) }, 202);
          case "/api/stop":
            if (job?.id !== body.id || job.status !== "running")
              throw fail("This task is no longer running.", 409);
            stop();
            return json({ ok: true });
          case "/api/edit":
            if (!decide || job.id !== body.id || typeof body.accept !== "boolean")
              throw fail("No matching edit awaits approval.", 409);
            decide(body.accept);
            return json({ ok: true });
        }
      }
      throw fail("Not found.", 404);
    } catch (error) {
      json({ error: error.message }, error.status || 400);
    }
  });
  server.shutdown = async () => {
    stop();
    server.close();
    server.closeIdleConnections();
    await operation;
  };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
