import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";

function childEnvironment(seed) {
  const env = { DEEP_REASERCHER_SEED: String(seed), PYTHONHASHSEED: String(seed) };
  for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "VIRTUAL_ENV",
    "LD_LIBRARY_PATH", "CUDA_VISIBLE_DEVICES", "CUDA_HOME", "NVIDIA_VISIBLE_DEVICES", "NVIDIA_DRIVER_CAPABILITIES"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export async function measure(spec, cwd, seed, logPath, signal, onProgress) {
  signal?.throwIfAborted();
  const [program, ...args] = spec.command;
  const isWindows = process.platform === "win32";
  const child = spawn(program === "node" ? process.execPath : program, args, {
    cwd, env: childEnvironment(seed), shell: false, windowsHide: true, detached: !isWindows,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let failure, bytes = 0;
  const out = [], err = [];
  const stop = reason => {
    if (failure) return;
    failure = reason;
    if (!child.pid) return;
    if (isWindows) {
      const killer = spawn(path.join(process.env.SystemRoot, "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => child.kill());
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
    }
  };
  const abort = () => stop("Cancelled");
  const timer = setTimeout(() => stop("Timed out"), spec.timeoutSeconds * 1000);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  function collect(list, chunk) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) stop("Output exceeded 4 MiB");
    else list.push(chunk);
  }
  let pending = "";
  child.stdout.on("data", chunk => {
    collect(out, chunk);
    if (!onProgress || failure) return;
    const lines = (pending + chunk.toString()).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("DEEPML_PROGRESS ")) continue;
      let point;
      try { point = JSON.parse(line.slice("DEEPML_PROGRESS ".length)); } catch { continue; }
      if (Number.isSafeInteger(point?.step) && point.step >= 0 && Number.isFinite(point.loss))
        onProgress({ step: point.step, loss: point.loss });
    }
  });
  child.stderr.on("data", chunk => collect(err, chunk));
  child.on("error", error => { failure = error.message; });
  let code;
  try { code = await new Promise(resolve => child.once("close", resolve)); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  const stdout = Buffer.concat(out).toString();
  await writeFile(logPath, stdout + "\n--- stderr ---\n" + Buffer.concat(err).toString());
  if (failure || code !== 0) throw new Error((failure || "Exit code " + code) + " (see " + logPath + ")");
  return metricFromOutput(stdout, spec.metric, logPath);
}

export function metricFromOutput(stdout, metric, logPath) {
  const rows = stdout.split(/\r?\n/).filter(line => line.startsWith("DEEPML_METRIC "));
  if (rows.length !== 1) throw new Error("Expected one DEEPML_METRIC line in " + logPath);
  const value = JSON.parse(rows[0].slice("DEEPML_METRIC ".length))[metric];
  if (!Number.isFinite(value)) throw new Error("Missing finite metric " + metric + " in " + logPath);
  return value;
}
