import path from "node:path";
import os from "node:os";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { readProject, revision, saveProject } from "./project.js";
import { measure } from "./runner.js";
import { summarize, validateSeeds } from "./stats.js";
import { changesBetween } from "./history.js";

export { readProject, withParameter } from "./project.js";

export async function compare(baseline, candidate, { seeds = [1], output = ".deep-reasercher",
  onEvent = () => {}, signal, origin = null, measureRun = measure, runtime } = {}) {
  validateSeeds(seeds);
  const spec = baseline.spec;
  for (const field of ["metric", "direction", "protocol", "minimumGain", "command", "timeoutSeconds", "fixedFiles"]) {
    if (!isDeepStrictEqual(spec[field], candidate.spec[field])) throw new Error("Incompatible experiment field: " + field);
  }
  if (!Array.isArray(spec.fixedFiles) || !spec.fixedFiles.length) throw new Error("Declare fixedFiles for the shared evaluator and data.");
  for (const file of spec.fixedFiles) {
    if (!baseline.files.has(file) || !candidate.files.has(file) || !baseline.files.get(file).equals(candidate.files.get(file)))
      throw new Error("Fixed evaluation file differs or is missing: " + file);
  }
  const root = path.resolve(output);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "run-"));
  const report = { format: 1, status: "running", protocol: spec.protocol, metric: spec.metric,
    direction: spec.direction, seeds: [...seeds], minimumGain: spec.minimumGain,
    revisions: { baseline: revision(baseline), candidate: revision(candidate) },
    runtime: runtime ?? { node: process.version, platform: process.platform, arch: process.arch },
    changes: changesBetween(baseline, candidate), origin, startedAt: new Date().toISOString(), pairs: [] };
  async function persist() {
    await writeFile(path.join(dir, "report.tmp"), JSON.stringify(report, null, 2) + "\n");
    await rename(path.join(dir, "report.tmp"), path.join(dir, "report.json"));
  }
  await persist();
  try {
    await saveProject(baseline, path.join(dir, "baseline"));
    await saveProject(candidate, path.join(dir, "candidate"));
    for (const seed of seeds) {
      const pair = { seed };
      for (const [side, project] of [["baseline", baseline], ["candidate", candidate]]) {
        signal?.throwIfAborted();
        const cwd = await mkdtemp(path.join(os.tmpdir(), "deep-reasercher-"));
        try {
          onEvent({ type: "start", side, seed, dir });
          await saveProject(project, cwd);
          let points = [];
          pair[side] = await measureRun(project.spec, cwd, seed, path.join(dir, side + "-" + seed + ".log"), signal, point => {
            if (points.length && point.step <= points.at(-1).step) return;
            if (points.length >= 512) points = points.filter((_, i) => i % 2 === 0);
            points.push(point);
            onEvent({ type: "progress", side, seed, point, dir });
          });
          if (points.length) {
            report.curves ??= [];
            report.curves.push({ seed, side, points });
          }
          onEvent({ type: "metric", side, seed, value: pair[side], metric: spec.metric, dir });
        } finally { await rm(cwd, { recursive: true, force: true }); }
      }
      report.pairs.push(pair);
      await persist();
    }
    report.statistics = summarize(report.pairs, spec.direction, spec.minimumGain);
    report.status = "complete";
  } catch (error) {
    report.status = "failed";
    report.error = error.message;
    throw new Error(error.message + "\nRun saved in " + dir, { cause: error });
  } finally {
    report.finishedAt = new Date().toISOString();
    await persist();
  }
  return { dir, report };
}

export async function replay(dir, options = {}) {
  const prior = JSON.parse(await readFile(path.join(dir, "report.json"), "utf8"));
  const baseline = await readProject(path.join(dir, "baseline")), candidate = await readProject(path.join(dir, "candidate"));
  if (revision(baseline) !== prior.revisions.baseline || revision(candidate) !== prior.revisions.candidate)
    throw new Error("Saved source no longer matches its recorded revision.");
  return compare(baseline, candidate, { ...options, seeds: prior.seeds, origin: { replayOf: path.basename(dir) } });
}
