// Executed inside the selected provider image. The payload contains only declared project files.
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const data = JSON.parse(gunzipSync(Buffer.from(process.argv[1], "base64")));
const dir = await mkdtemp(path.join(tmpdir(), "research-"));
const logPath = dir + ".log";
function emit(type, value) { console.log("DR_EVENT " + JSON.stringify({ type, value })); }
for (const [name, content] of Object.entries(data.files)) {
  const dest = path.join(dir, name);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, Buffer.from(content, "base64"));
}
await writeFile(path.join(dir, "experiment.json"), JSON.stringify(data.spec));
const { measure } = await import("data:text/javascript;base64," + data.runner);
try {
  await measure(data.spec, dir, data.seed, logPath, undefined, point => emit("progress", point));
} finally {
  const log = await readFile(logPath).catch(() => Buffer.alloc(0));
  for (let offset = 0; offset < log.length; offset += 1536)
    emit("log", log.subarray(offset, offset + 1536).toString("base64"));
}
emit("done", true);
