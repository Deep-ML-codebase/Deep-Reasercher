import path from "node:path";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { readProject } from "./project.js";

export const defaultStore = ".deep-reasercher";
const runPattern = /^run-[A-Za-z0-9_-]+$/;
const statuses = ["running", "complete", "failed", "unreadable"];

export function changesBetween(baseline, candidate) {
  const a = baseline.spec.parameters ?? {}, b = candidate.spec.parameters ?? {};
  const parameters = [];
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!isDeepStrictEqual(a[name], b[name])) parameters.push({ name, before: a[name], after: b[name] });
  }
  const files = [];
  for (const name of new Set([...baseline.files.keys(), ...candidate.files.keys()])) {
    const before = baseline.files.get(name), after = candidate.files.get(name);
    if (!before || !after || !before.equals(after)) files.push(name);
  }
  return { parameters, files };
}

export async function openRun(id, output = defaultStore) {
  if (!runPattern.test(id)) throw new Error("Expected a run ID from history.");
  const root = await realpath(output);
  const dir = path.join(root, id);
  if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a saved run directory.");
  const file = path.join(dir, "report.json");
  if (!(await lstat(file)).isFile()) throw new Error("Expected a regular report.json.");
  const report = JSON.parse(await readFile(file, "utf8"));
  if (report?.format !== 1 || !statuses.slice(0, 3).includes(report.status) ||
      !Array.isArray(report.pairs) || !Array.isArray(report.seeds)) throw new Error("Unrecognized run report.");
  return { dir, report };
}

export async function readSide(dir, side) {
  const folder = path.join(dir, side);
  if (!(await lstat(folder)).isDirectory()) throw new Error("Missing or linked " + side + " snapshot.");
  return readProject(folder);
}

function describeChanges(changes) {
  return [...changes.parameters.map(p => p.name + " " + JSON.stringify(p.before) + " → " + JSON.stringify(p.after)), ...changes.files].join(", ");
}

async function historyEntry(id, output) {
  const { report, dir } = await openRun(id, output);
  let changes = report.changes;
  if (!changes) {
    try {
      changes = changesBetween(await readSide(dir, "baseline"), await readSide(dir, "candidate"));
    } catch { /* Failed or in-flight runs may not have both snapshots yet. */ }
  }
  return { id, startedAt: report.startedAt, status: report.status, protocol: report.protocol, metric: report.metric,
    idea: report.origin?.idea, model: report.origin?.model, replayOf: report.origin?.replayOf,
    changes: changes ? describeChanges(changes) : undefined, revisions: report.revisions,
    pairs: report.pairs.length, planned: report.seeds.length, seeds: report.seeds, statistics: report.statistics, error: report.error };
}

export async function* storedRuns(output) {
  let entries;
  try { entries = await readdir(output, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !runPattern.test(entry.name)) continue;
    let row;
    try { row = await historyEntry(entry.name, output); }
    catch (error) { row = { id: entry.name, status: "unreadable", error: error.message }; }
    yield row;
  }
}

export async function searchHistory({ output = defaultStore, query = "", status, limit = 20 } = {}) {
  if (status && !statuses.includes(status)) throw new Error("Unknown history status: " + status);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("limit must be between 1 and 500.");
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  for await (const row of storedRuns(output)) {
    const haystack = JSON.stringify(Object.values(row)).toLowerCase();
    if ((!status || row.status === status) && words.every(word => haystack.includes(word))) rows.push(row);
  }
  rows.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.id.localeCompare(b.id));
  return rows.slice(0, limit);
}
