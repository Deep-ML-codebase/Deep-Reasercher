import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { changesBetween, defaultStore, openRun, readSide, storedRuns } from "./history.js";
import { revision } from "./project.js";
import { metricFromOutput } from "./runner.js";
import { summarize, validateSeeds } from "./stats.js";

const protocolFields = ["command", "timeoutSeconds", "fixedFiles", "metric", "direction", "protocol", "minimumGain"];
const budgetTerms = /(?:epochs?|steps?|tokens?|updates?|batch.?size|train.?minutes|iterations?)/i;
const validationTerms = /\b(?:validation|held.?out|test.?set|dev.?set|x_test|y_test|x_val|y_val)\b/i;

function linesOf(bytes) {
  if (!bytes || bytes.length > 128 * 1024 || bytes.includes(0)) return [];
  return bytes.toString("utf8").split(/\r?\n/);
}

function excerpt(lines, index, file) {
  return { file, line: index + 1, text: lines.slice(index, index + 8).join("\n").slice(0, 1200) };
}

function inspectSources(base, candidate, changes, add) {
  const excerpts = [];
  for (const p of changes.parameters) {
    if (budgetTerms.test(p.name)) add("caution", "Training budget parameter changed: " + p.name +
      " (" + JSON.stringify(p.before) + " → " + JSON.stringify(p.after) + "). Verify equal work before attributing the effect to the model.",
      "baseline/experiment.json", "candidate/experiment.json");
  }
  for (const name of changes.files) {
    const before = linesOf(base.files.get(name)), after = linesOf(candidate.files.get(name));
    let i = 0;
    while (i < before.length && i < after.length && before[i] === after[i]) i++;
    let end = after.length, oldEnd = before.length;
    while (end > i && oldEnd > i && after[end - 1] === before[oldEnd - 1]) { end--; oldEnd--; }
    if (excerpts.length < 12) {
      if (before.length > i) excerpts.push(excerpt(before, i, "baseline/" + name));
      if (after.length > i) excerpts.push(excerpt(after, i, "candidate/" + name));
    }
    // Anchor heuristics to new lines; unchanged evaluation code inside a large diff is not a finding.
    const existing = new Set(before);
    const start = after.findIndex((line, j) => j >= i && j < end && !existing.has(line) && validationTerms.test(line));
    if (start !== -1) add("caution", "Changed code references held-out data. Check whether it influences fitting or model selection.",
      "candidate/" + name + ":" + (start + 1));
    const budgetLine = after.findIndex((line, j) => j >= i && j < end && !existing.has(line) &&
      /\b(?:epochs?|max_steps|training_steps|batch_size|token_budget)\s*[:=]/i.test(line));
    if (budgetLine !== -1) add("caution", "Changed code sets a training budget. Check the effective work per version.",
      "candidate/" + name + ":" + (budgetLine + 1));
  }
  // Include short evaluator excerpts for the optional critique. No raw data or binary weights.
  for (const name of Array.isArray(base.spec.fixedFiles) ? base.spec.fixedFiles : []) {
    if (excerpts.length >= 14 || !/\.(?:py|m?js|ts|r)$/i.test(name)) continue;
    const lines = linesOf(base.files.get(name));
    if (lines.length) excerpts.push(excerpt(lines, Math.max(0, lines.findIndex(l => validationTerms.test(l))), "baseline/" + name));
  }
  return excerpts;
}

export async function reviewRun(id, { output = defaultStore } = {}) {
  const { dir, report } = await openRun(id, output);
  const findings = [];
  const add = (level, message, ...evidence) => findings.push({ level, message, evidence });
  let statistics = null, changes = null, excerpts = [];
  const snapshots = {};
  for (const side of ["baseline", "candidate"]) {
    try {
      const snapshot = await readSide(dir, side);
      snapshots[side] = snapshot;
      if (revision(snapshot) !== report.revisions?.[side])
        add("error", side + " snapshot does not match its recorded revision.", side + "/", "report.json#revisions");
      for (const field of ["metric", "direction", "protocol", "minimumGain"]) {
        if (snapshot.spec[field] !== report[field]) add("error", "Report disagrees with snapshot field " + field + ".",
          side + "/experiment.json", "report.json#" + field);
      }
    } catch { add("error", "Could not read the " + side + " snapshot.", side + "/"); }
  }
  const { baseline, candidate } = snapshots;
  if (baseline && candidate) {
    for (const field of protocolFields) {
      if (!isDeepStrictEqual(baseline.spec[field], candidate.spec[field])) add("error", "Evaluation field differs: " + field,
        "baseline/experiment.json", "candidate/experiment.json");
    }
    if (!Array.isArray(baseline.spec.fixedFiles) || !baseline.spec.fixedFiles.length) {
      add("error", "No fixed evaluation files declared.", "baseline/experiment.json");
    } else for (const name of baseline.spec.fixedFiles) {
      if (!baseline.files.has(name) || !candidate.files.has(name) || !baseline.files.get(name).equals(candidate.files.get(name)))
        add("error", "Fixed evaluation file differs or is missing.", "baseline/" + name, "candidate/" + name);
    }
    changes = changesBetween(baseline, candidate);
    if (report.changes && !isDeepStrictEqual(JSON.parse(JSON.stringify(changes)), report.changes))
      add("error", "Recorded changes disagree with the snapshots.", "report.json#changes", "baseline/", "candidate/");
    excerpts = inspectSources(baseline, candidate, changes, add);
  }
  if (report.status !== "complete") add("caution", "Run is " + report.status + ". A final comparison is unavailable.", "report.json#status");
  try {
    validateSeeds(report.seeds);
    if (report.pairs.length > report.seeds.length || (report.status === "complete" && report.pairs.length !== report.seeds.length))
      throw new Error("Unexpected number of seed pairs.");
    for (const [i, p] of report.pairs.entries()) {
      if (p?.seed !== report.seeds[i] || !Number.isFinite(p.baseline) || !Number.isFinite(p.candidate)) throw new Error("Invalid seed pair.");
      for (const side of ["baseline", "candidate"]) {
        const name = side + "-" + p.seed + ".log", file = path.join(dir, name);
        try {
          const stat = await lstat(file);
          if (!stat.isFile() || stat.size > 4 * 1024 * 1024 + 64) throw new Error();
          const log = await readFile(file, "utf8");
          const split = log.lastIndexOf("\n--- stderr ---\n");
          if (split < 0 || metricFromOutput(log.slice(0, split), report.metric, name) !== p[side]) throw new Error();
        } catch { add("error", "Run metric cannot be verified against the saved log.", name, "report.json#pairs"); }
      }
    }
    if (report.status === "complete") {
      statistics = summarize(report.pairs, report.direction, report.minimumGain);
      if (!isDeepStrictEqual(statistics, report.statistics)) add("error", "Recomputed paired statistics differ from the saved summary.", "report.json#pairs", "report.json#statistics");
      if (!statistics.interval95) add("caution", statistics.verdict === "exploratory" ? "One seed cannot establish a reliable effect." :
        "All observed gains match; uncertainty across seeds could not be estimated.", "report.json#pairs");
      else if (statistics.verdict === "inconclusive") add("caution", "The paired interval includes zero.", "report.json#statistics");
    }
  } catch { add("error", "Seed pairs are inconsistent with the recorded seed plan.", "report.json#seeds", "report.json#pairs"); }

  if (report.revisions?.baseline && report.status === "complete") {
    const peers = [];
    for await (const other of storedRuns(output)) {
      if (other.id !== id && other.status === "complete" && other.revisions?.baseline === report.revisions.baseline &&
          other.revisions.candidate !== report.revisions.candidate && other.seeds.some(s => report.seeds.includes(s))) peers.push(other.id);
    }
    if (peers.length) add("caution", "Other candidates used this baseline and overlapping seeds. If you selected a winner across these runs, confirm it on fresh seeds and held-out data.",
      "report.json#seeds", ...peers.slice(0, 5).map(peer => "../" + peer + "/report.json"));
  }
  const invalid = findings.some(f => f.level === "error");
  return { id, status: report.status, assessment: invalid ? "unverified" : report.status !== "complete" ? "incomplete" :
    findings.length ? "needs attention" : "checks passed", metric: report.metric, direction: report.direction, protocol: report.protocol,
    statistics: invalid ? null : statistics, pairs: invalid ? [] : report.pairs,
    revisions: report.revisions, changes, excerpts, findings,
    scope: "The interval covers training seeds on the recorded split. Source checks cannot establish data independence or equal compute." };
}
