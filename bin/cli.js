#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { compare, readProject, replay, withParameter } from "../src/compare.js";
import { searchHistory } from "../src/history.js";
import { reviewRun } from "../src/review.js";
const help = `Deep-Reasercher
  deep-reasercher ui [experiment-folder] [--port 4317] [--output <directory>]
  deep-reasercher demo [--seeds 11,22,33,44,55]
  deep-reasercher compare <baseline-folder> <candidate-folder> [--seeds 1,2,3]
  deep-reasercher agent <experiment-folder> --idea "..." --model <openrouter-model> [--seeds 1,2,3]
  deep-reasercher replay <saved-run-folder>
  deep-reasercher history [search terms] [--status complete|running|failed|unreadable] [--limit 20] [--json]
  deep-reasercher review <run-id-or-folder> [--json] [--model <openrouter-model>]
  deep-reasercher ask "What did we learn?" --model <openrouter-model>

Use --output <directory> to choose where to save the report, sources and logs.
For agent, ask and review, use --local-url <http://127.0.0.1:11434/v1> with --model <installed-id> for local inference.
History and review read saved runs offline. Add --model to review for an independent Pi critique.`;

function showHistory(rows) {
  if (!rows.length) { console.log("No matching saved runs."); return; }
  for (const row of rows) {
    console.log("%s · %s · %s · %s", row.id, row.startedAt ?? "unknown date", row.status, row.metric ?? "");
    if (row.protocol) console.log("  %s · %s/%s paired seeds", row.protocol, row.pairs, row.planned);
    if (row.idea || row.changes) console.log("  " + [row.idea, row.changes].filter(Boolean).join(" · "));
    if (row.statistics) console.log("  %s · recorded gain %s · 95%% interval %s", row.statistics.verdict,
      concise(row.statistics.meanGain), interval(row.statistics));
    if (row.revisions) console.log("  baseline %s → candidate %s", row.revisions.baseline?.slice(0, 12), row.revisions.candidate?.slice(0, 12));
    if (row.error) console.log("  " + row.error);
  }
}

function concise(value) { return Number.isFinite(value) ? Number(value.toPrecision(6)) : "unavailable"; }
function interval(s) { return s.interval95?.map(concise).join(" to ") ?? "unavailable"; }

function showReview(review) {
  console.log("%s · %s · %s", review.id, review.assessment, review.metric);
  if (review.changes) {
    for (const p of review.changes.parameters) console.log("  %s: %s → %s", p.name, JSON.stringify(p.before), JSON.stringify(p.after));
    for (const file of review.changes.files) console.log("  Changed file: " + file);
  }
  const s = review.statistics;
  if (s) {
    const average = side => concise(review.pairs.reduce((sum, p) => sum + p[side], 0) / s.pairs);
    console.log("  Baseline %s → candidate %s (%s)", average("baseline"), average("candidate"), review.metric);
    console.log("  %s · %s pairs · mean gain %s · 95%% interval %s", s.verdict, s.pairs, concise(s.meanGain), interval(s));
    console.log("  Clears minimum gain of %s: %s", s.minimumGain, s.worthwhile === null ? "uncertain" : s.worthwhile ? "yes" : "no");
  }
  for (const f of review.findings) console.log("  [%s] %s (%s)", f.level, f.message, f.evidence.join(", "));
  console.log(review.scope);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    seeds: { type: "string" }, output: { type: "string" }, model: { type: "string" }, "local-url": { type: "string" },
    idea: { type: "string" }, help: { type: "boolean", short: "h" }, status: { type: "string" },
    limit: { type: "string" }, json: { type: "boolean" }, port: { type: "string" }
  } });
  const [command, ...args] = positionals;
  if (!command || values.help) { console.log(help); return; }
  if (command === "ui") {
    if (args.length > 1) throw new Error(help);
    const { startWorkspace } = await import("../src/ui-server.js");
    const server = await startWorkspace({ folder: args[0], output: values.output, port: Number(values.port ?? 4317) });
    console.log("Deep-Reasercher is running at http://127.0.0.1:" + server.address().port);
    process.once("SIGINT", () => server.shutdown());
    process.once("SIGTERM", () => server.shutdown());
    return;
  }
  if (command === "history") {
    const rows = await searchHistory({ output: values.output, query: args.join(" "), status: values.status,
      limit: values.limit === undefined ? 20 : Number(values.limit) });
    if (values.json) console.log(JSON.stringify(rows, null, 2)); else showHistory(rows);
    return;
  }
  const counts = { demo: 0, compare: 2, agent: 1, replay: 1, review: 1, ask: 1 };
  if (!Object.hasOwn(counts, command) || args.length !== counts[command]) throw new Error(help);
  if (command === "replay" && values.seeds !== undefined) throw new Error("Replay uses the original seeds.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const modelOptions = { modelId: values.model ?? process.env.OPENROUTER_MODEL, baseUrl: values["local-url"], apiKey: process.env.OPENROUTER_API_KEY,
      signal: controller.signal, output: values.output };
    if (command === "review") {
      const arg = path.normalize(args[0]), id = path.basename(arg);
      const folder = arg === id ? values.output : path.dirname(path.resolve(arg));
      const review = await reviewRun(id, { output: folder });
      if (values.model) try {
        const { askHistory } = await import("../src/agent.js");
        review.critique = await askHistory("Critique the experimental design and conclusion. Cite the supplied evidence.", { ...modelOptions, review });
      } catch (error) {
        review.critiqueError = error.message;
        process.exitCode = 1;
      }
      if (values.json) console.log(JSON.stringify(review, null, 2));
      else {
        showReview(review);
        if (review.critique) console.log("\nPi review:\n" + review.critique);
        if (review.critiqueError) console.error("Pi critique unavailable:", review.critiqueError);
      }
      if (review.assessment === "unverified") process.exitCode = 2;
      return;
    }
    if (command === "ask") {
      const { askHistory } = await import("../src/agent.js");
      console.log(await askHistory(args[0], modelOptions));
      return;
    }
    const seeds = (values.seeds ?? (command === "demo" ? "11,22,33,44,55" : "1")).split(",")
      .map(v => /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
    const options = { seeds, output: values.output, signal: controller.signal,
      onEvent(event) { if (event.type === "metric") console.log("seed %d · %s · %s = %s", event.seed, event.side, event.metric, event.value.toPrecision(6)); } };
    let result;
    switch (command) {
      case "demo": {
        const baseline = await readProject(fileURLToPath(new URL("../examples/regression/", import.meta.url)));
        result = await compare(baseline, withParameter(baseline, "degree", 2), options);
        break;
      }
      case "compare":
        result = await compare(await readProject(args[0]), await readProject(args[1]), options);
        break;
      case "agent": {
        if (!values.idea?.trim()) throw new Error("Specify --idea with the hypothesis to test.");
        const { investigate } = await import("../src/agent.js");
        const approveEdit = process.stdin.isTTY ? async ({ file, before, after }) => {
          const ui = createInterface({ input: process.stdin, output: process.stderr });
          try {
            console.error("Proposed edit to %s\nRemove: %s\nInsert: %s", file, JSON.stringify(before), JSON.stringify(after));
            return (await ui.question("Run this edited source locally? [y/N] ", { signal: controller.signal })).trim().toLowerCase() === "y";
          } finally { ui.close(); }
        } : undefined;
        result = await investigate(await readProject(args[0]), values.idea, { ...options, ...modelOptions, approveEdit });
        break;
      }
      case "replay": result = await replay(args[0], options); break;
    }
    if (!result.report) { console.log(result.explanation); return; }
    const s = result.report.statistics;
    console.log("\n%s · %d paired seed(s) · mean gain %s %s", s.verdict, s.pairs, s.meanGain.toPrecision(6), result.report.metric);
    if (s.interval95) console.log("95% paired interval [%s] · clears minimum gain of %s: %s",
      s.interval95.map(v => v.toPrecision(6)).join(", "), s.minimumGain, s.worthwhile === null ? "uncertain" : s.worthwhile ? "yes" : "no");
    if (result.explanation) console.log(result.explanation);
    console.log("Saved:", result.dir);
  } finally { process.removeListener("SIGINT", cancel); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
