#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { compare, readProject, replay, withParameter } from "../src/compare.js";
const help = `Deep-Reasercher
  deep-reasercher demo [--seeds 11,22,33,44,55]
  deep-reasercher compare <baseline-folder> <candidate-folder> [--seeds 1,2,3]
  deep-reasercher agent <experiment-folder> --idea "..." --model <openrouter-model> [--seeds 1,2,3]
  deep-reasercher replay <saved-run-folder>

Use --output <directory> to choose where to save the report, sources and logs.
The agent reads OPENROUTER_API_KEY. Demo, compare and replay work offline.`;

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    seeds: { type: "string" }, output: { type: "string" }, model: { type: "string" },
    idea: { type: "string" }, help: { type: "boolean", short: "h" }
  } });
  const [command, ...args] = positionals;
  if (!command || values.help) { console.log(help); return; }
  const counts = { demo: 0, compare: 2, agent: 1, replay: 1 };
  if (!Object.hasOwn(counts, command) || args.length !== counts[command]) throw new Error(help);
  if (command === "replay" && values.seeds !== undefined) throw new Error("Replay uses the original seeds.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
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
        result = await investigate(await readProject(args[0]), values.idea, { ...options, approveEdit,
          modelId: values.model ?? process.env.OPENROUTER_MODEL, apiKey: process.env.OPENROUTER_API_KEY });
        break;
      }
      case "replay": result = await replay(args[0], options); break;
    }
    const s = result.report.statistics;
    console.log("\n%s · %d paired seed(s) · mean gain %s %s", s.verdict, s.pairs, s.meanGain.toPrecision(6), result.report.metric);
    if (s.interval95) console.log("95% paired interval [%s] · clears minimum gain of %s: %s",
      s.interval95.map(v => v.toPrecision(6)).join(", "), s.minimumGain, s.worthwhile === null ? "uncertain" : s.worthwhile ? "yes" : "no");
    if (result.explanation) console.log(result.explanation);
    console.log("Saved:", result.dir);
  } finally { process.removeListener("SIGINT", cancel); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
