import http from "node:http";
import path from "node:path";
import { access, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { compare, readProject, withParameter } from "./compare.js";
import { defaultStore, openRun, searchHistory } from "./history.js";
import { reviewRun } from "./review.js";
import { summarize, validateSeeds } from "./stats.js";
import { openChats } from "./ui-chats.js";
import { localEndpoint, localModels, openRouterLogin } from "./model-connections.js";
import { cloudMeasurement, cloudPlan, computeConnections, hardware } from "./cloud.js";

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

export async function startWorkspace({ folder, output = defaultStore, port = 4317, streamFn, spawnBridge, exchange } = {}) {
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
  const chats = await openChats(storage);
  let model = process.env.OPENROUTER_MODEL || "openai/gpt-5-mini",
    key = process.env.OPENROUTER_API_KEY || "";
  let provider = "openrouter", baseUrl = "http://127.0.0.1:11434/v1", localModel = "", generation = 0;
  const login = openRouterLogin(exchange), compute = computeConnections(spawnBridge);
  function settings() {
    return { provider, model: provider === "local" ? localModel : model, routerModel: model, localModel, baseUrl,
      connected: Boolean(provider === "local" ? localModel : key || streamFn), routerConnected: Boolean(key) };
  }
  let job = null,
    controller,
    decide,
    operation;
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
  async function launch(body, chat) {
    if (job?.status === "running") throw fail("An experiment or agent request is already active.", 409);
    const { mode, idea, seeds } = body;
    if (!["compare", "agent", "ask"].includes(mode)) throw fail("Choose an experiment action.");
    if (mode !== "ask") validateSeeds(seeds);
    const candidate = mode === "compare" ? withParameter(base, body.parameter, body.value) : null;
    if (mode !== "compare" && !settings().connected)
      throw fail("Connect OpenRouter or choose a local model in Settings to use Pi.");
    const remote = mode === "ask" ? undefined : cloudPlan(body.compute, compute.status());
    if (mode !== "compare" && (typeof idea !== "string" || !idea.trim() || idea.length > 4000))
      throw fail("Enter a question or idea (up to 4,000 characters).");
    const context = chats.context(chat.id);
    controller = new AbortController();
    job = {
      id: randomUUID(),
      chatId: chat.id,
      mode,
      status: "running",
      phase: mode === "compare" ? "Starting comparison" : "Pi is thinking",
      curves: [],
      metrics: [],
      started: Date.now(),
      seeds,
      runId: null,
    };
    chats.add(
      chat.id,
      "You",
      candidate
        ? "Compare " +
            body.parameter +
            " " +
            JSON.stringify(base.spec.parameters[body.parameter]) +
            " → " +
            JSON.stringify(body.value)
        : idea,
    );
    const options = {
      output: chat.output,
      seeds,
      onEvent,
      signal: controller.signal,
      modelId: settings().model,
      apiKey: provider === "openrouter" ? key : undefined,
      baseUrl: provider === "local" ? baseUrl : undefined,
      ...(remote && { measureRun: cloudMeasurement(remote, spawnBridge), runtime: remote }),
      streamFn,
    };
    operation = (async () => {
      try {
        if (candidate) {
          const result = await compare(base, candidate, options);
          const stats = result.report.statistics;
          chats.add(
            chat.id,
            "Pi",
            "Comparison complete · " + stats.verdict + " across " + stats.pairs + " paired seed(s).",
            job.runId,
          );
        } else {
          const { investigate, askHistory } = await import("./agent.js");
          const review =
            mode === "ask" && body.runId ? await reviewRun(body.runId, { output: chat.output }) : undefined;
          const answer =
            mode === "agent"
              ? (await investigate(base, idea, { ...options, approveEdit, conversation: context }))
                  .explanation
              : await askHistory(idea, { ...options, review, conversation: context });
          if (answer || job.runId)
            chats.add(chat.id, "Pi", answer || "Comparison complete.", job.runId ?? body.runId);
        }
        job.status = "complete";
        job.phase = "Complete";
      } catch (error) {
        job.status = controller.signal.aborted ? "cancelled" : "failed";
        job.phase = job.status === "cancelled" ? "Cancelled" : error.message;
        chats.add(chat.id, "Pi", job.phase, job.runId);
      } finally {
        decide = null;
        job.edit = null;
      }
    })();
    return job.id;
  }
  async function inspect(id, output) {
    const review = await reviewRun(id, { output });
    const { report } = await openRun(id, output);
    return {
      ...review,
      runtime: report.runtime,
      error: report.error,
      startedAt: report.startedAt,
      curves: review.assessment === "unverified" ? [] : (report.curves ?? []),
    };
  }
  const server = http.createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address()?.port;
    const allowed = new Set([host, "localhost:" + server.address()?.port]);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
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
        if (url.pathname === "/auth/openrouter") {
          const version = generation;
          const auth = await login.finish("http://" + req.headers.host, url.searchParams);
          if (version !== generation) throw fail("Settings changed during sign-in. Start again.");
          key = auth.key;
          model = auth.model;
          provider = "openrouter";
          res.writeHead(303, { Location: auth.origin + "/?chat=" + auth.chat });
          return res.end();
        }
        if (assets.has(url.pathname)) {
          const [file, type] = assets.get(url.pathname);
          const data = await readFile(new URL("./ui/" + file, import.meta.url));
          res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
          res.end(data);
          return;
        }
        const chat = chats.get(url.searchParams.get("chat") ?? 1);
        switch (url.pathname) {
          case "/api/chats":
            return json(chats.list());
          case "/api/workspace":
            return json({
              project: path.basename(root),
              protocol: base.spec.protocol,
              choices: base.spec.choices ?? {},
              parameters: base.spec.parameters ?? {},
              metric: base.spec.metric,
              direction: base.spec.direction,
              ...settings(),
              compute: compute.status(), hardware,
            });
          case "/api/compute":
            return json(compute.status());
          case "/api/state":
            return json({
              job: job?.chatId === chat.id ? job : null,
              busyChat: job?.status === "running" ? job.chatId : null,
              messages: chats.messages(chat.id),
            });
          case "/api/history":
            return json(
              await searchHistory({
                output: chat.output,
                query: url.searchParams.get("q") || "",
                limit: 100,
              }),
            );
          case "/api/review":
            return json(await inspect(url.searchParams.get("id"), chat.output));
          case "/api/comparison": {
            const [a, b] = await Promise.all(
              ["first", "second"].map((k) => reviewRun(url.searchParams.get(k), { output: chat.output })),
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
        const chat = chats.get(url.searchParams.get("chat") ?? 1);
        switch (url.pathname) {
          case "/api/chats":
            if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 100)
              throw fail("Choose a chat name (up to 100 characters).");
            return json(chats.create(body.title.trim()), 201);
          case "/api/compute":
            return json(compute.connect(body.provider, body.action));
          case "/api/local-models":
            return json(await localModels(body.baseUrl));
          case "/api/connect/openrouter":
            if (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200)
              throw fail("Enter an OpenRouter model ID.");
            generation++;
            return json({ url: login.start("http://" + req.headers.host, chat.id, body.model.trim()) });
          case "/api/settings": {
            if (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200)
              throw fail("Enter a model ID.");
            if (body.provider && !["openrouter", "local"].includes(body.provider)) throw fail("Unknown model provider.");
            if (body.key !== undefined && typeof body.key !== "string") throw fail("Invalid key.");
            if (body.provider === "local") {
              const endpoint = localEndpoint(body.baseUrl);
              const ids = await localModels(endpoint);
              if (!ids.includes(body.model.trim())) throw fail("Select a model installed on this server.");
              baseUrl = endpoint;
              localModel = body.model.trim();
              provider = "local";
            } else {
              model = body.model.trim();
              if (body.key !== undefined) key = body.key.trim();
              provider = "openrouter";
            }
            generation++;
            login.reset();
            return json(settings());
          }
          case "/api/start":
            return json({ id: await launch(body, chat) }, 202);
          case "/api/stop":
            if (job?.id !== body.id || job.chatId !== chat.id || job.status !== "running")
              throw fail("This task is no longer running.", 409);
            stop();
            return json({ ok: true });
          case "/api/edit":
            if (!decide || job.id !== body.id || job.chatId !== chat.id || typeof body.accept !== "boolean")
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
    compute.close();
    server.close();
    server.closeIdleConnections();
    await operation;
    chats.close();
  };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
