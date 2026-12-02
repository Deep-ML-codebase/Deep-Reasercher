import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { metricFromOutput } from "./runner.js";

export const hardware = { huggingface: ["cpu-basic", "t4-small", "a10g-small", "a100-large"],
  modal: ["CPU", "T4", "L4", "A10G", "A100"] };
const helper = fileURLToPath(new URL("./cloud-provider.py", import.meta.url));
function bridge(action, provider) {
  const windows = process.platform === "win32";
  const envPython = fileURLToPath(new URL(windows ? "../.venv/Scripts/python.exe" : "../.venv/bin/python", import.meta.url));
  const python = process.env.DEEP_REASERCHER_PYTHON || (existsSync(envPython) ? envPython : windows ? "python" : "python3");
  return spawn(python, ["-u", helper, action, provider], { windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", COLUMNS: "300" }, stdio: ["pipe", "pipe", "pipe"] });
}
const installHint = provider => "Install or upgrade " + (provider === "modal" ? "modal" : "huggingface_hub") +
  " in the workspace Python environment and check your provider login.";
function closed(child, provider) {
  return new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error(installHint(provider))));
    child.once("close", code => code === 0 ? resolve() : reject(new Error(installHint(provider))));
  });
}

export function computeConnections(spawnBridge = bridge) {
  const states = new Map();
  function status() {
    return Object.fromEntries(Object.keys(hardware).map(name => [name, states.get(name)?.info ?? { status: "disconnected" }]));
  }
  function disconnect(name) {
    states.get(name)?.child?.kill();
    states.delete(name);
  }
  function connect(name, action) {
    if (!Object.hasOwn(hardware, name) || !["login", "verify", "disconnect"].includes(action))
      throw new Error("Choose a compute provider and connection action.");
    if (action === "disconnect") { disconnect(name); return status(); }
    if (states.get(name)?.info.status === "pending") return status();
    const state = { info: { status: "pending" } };
    states.set(name, state);
    async function step(method) {
      const child = spawnBridge(method, name);
      state.child = child;
      const timer = setTimeout(() => child.kill(), method === "login" ? 900000 : 20000);
      try {
        const done = closed(child, name);
        for (const stream of [child.stdout, child.stderr]) {
          createInterface({ input: stream }).on("line", line => {
            if (method !== "login") return;
            const match = line.match(/https:\/\/[^\s<>\x1b]+/);
            if (match) {
              try {
                const url = new URL(match[0]);
                if (url.hostname === (name === "modal" ? "modal.com" : "huggingface.co") && !url.username && !url.password)
                  state.info.url = url.href;
              } catch {}
            }
            const code = line.match(/(?:enter (?:the |this )?code|code:)\s*:?\s*([A-Z0-9][A-Z0-9-]{3,15})\b/i);
            if (code) state.info.code = code[1];
          });
        }
        await done;
      } finally { clearTimeout(timer); }
    }
    (async () => {
      if (action === "login") await step("login");
      if (states.get(name) !== state) return;
      await step("verify");
      state.info = { status: "connected" };
    })().catch(error => { state.info = { status: "failed", error: error.message }; });
    return status();
  }
  return { status, connect, close() { for (const name of states.keys()) disconnect(name); } };
}

export function cloudPlan(input, connections) {
  if (!input || input.provider === "local") return;
  const { provider, machine, minutes, image, approved } = input;
  if (!Object.hasOwn(hardware, provider) || connections[provider]?.status !== "connected")
    throw new Error("Connect the compute provider in Settings first.");
  if (!hardware[provider].includes(machine) || ![2, 5, 10, 30, 60].includes(minutes) ||
      typeof image !== "string" || image.length > 220 || !/^[a-z0-9][a-zA-Z0-9./:@_-]*$/.test(image))
    throw new Error("Choose hardware, a time limit and a container image.");
  if (approved !== true) throw new Error("Approve this billed comparison before starting it.");
  return { provider, hardware: machine, minutes, image };
}

export function cloudMeasurement(plan, spawnBridge = bridge) {
  return async (spec, cwd, seed, logPath, signal, onProgress) => {
    const files = Object.fromEntries(await Promise.all(spec.files.map(async name =>
      [name, (await readFile(cwd + "/" + name)).toString("base64")])));
    const runner = (await readFile(new URL("./runner.js", import.meta.url))).toString("base64");
    const worker = await readFile(new URL("./cloud-worker.mjs", import.meta.url), "utf8");
    const payload = gzipSync(JSON.stringify({ files, runner, spec, seed })).toString("base64");
    if (payload.length > 96000) throw new Error("Cloud runs support up to 96 KB of compressed, encoded source per version.");
    signal?.throwIfAborted();
    const child = spawnBridge("run", plan.provider);
    const done = closed(child, plan.provider);
    const chunks = [];
    let size = 0, complete = false, providerError, failure;
    child.stdin.on("error", () => {});
    child.stdin.write(JSON.stringify({ ...plan, seconds: plan.minutes * 60,
      command: ["node", "--input-type=module", "-e", worker, payload] }) + "\n");
    let cancelDeadline;
    const cancel = () => {
      child.stdin.end();
      // Give the bridge time to cancel the allocation, even if its log stream is stalled.
      cancelDeadline ??= setTimeout(() => child.kill(), 30000);
    };
    const timeout = setTimeout(cancel, (plan.minutes * 60 + 300) * 1000);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    createInterface({ input: child.stderr }).on("line", line => {
      if (/^Provider request failed \(\w+\)\.$/.test(line)) providerError = line;
    });
    createInterface({ input: child.stdout }).on("line", line => {
      if (!line.startsWith("DR_EVENT ") || failure) return;
      try {
        const { type, value } = JSON.parse(line.slice(9));
        if (type === "log") {
          const bytes = Buffer.from(value, "base64");
          size += bytes.length;
          if (size > 4 * 1024 * 1024 + 64) throw new Error("Remote log exceeded its size limit.");
          chunks.push(bytes);
        } else if (type === "progress" && Number.isSafeInteger(value?.step) && Number.isFinite(value.loss))
          onProgress(value);
        else if (type === "done") complete = value === true;
      } catch (error) { failure = error; cancel(); }
    });
    try {
      await done.catch(() => { throw new Error(providerError || "Cloud measurement failed. Check your provider job dashboard and Python setup."); });
      signal?.throwIfAborted();
      if (failure) throw failure;
      const log = Buffer.concat(chunks).toString();
      const end = log.lastIndexOf("\n--- stderr ---\n");
      if (!complete || end < 0) throw new Error("The cloud measurement returned incomplete evidence.");
      return metricFromOutput(log.slice(0, end), spec.metric, logPath);
    } finally {
      clearTimeout(timeout);
      clearTimeout(cancelDeadline);
      signal?.removeEventListener("abort", cancel);
      await writeFile(logPath, Buffer.concat(chunks));
    }
  };
}
