import { searchHistory } from "./history.js";
import { reviewRun } from "./review.js";

const textResult = data => ({ content: [{ type: "text", text: JSON.stringify(data) }], details: {} });

export function memoryTools(output, onRead = () => {}) {
  return [
    { name: "search_history", label: "Search saved runs",
      description: "Search one local results folder. Use distinctive terms (parameter, protocol, idea, metric, revision, or status). Empty query lists recent runs. Inspect a specific result with review_run.",
      parameters: { type: "object", additionalProperties: false, properties: { query: { type: "string" },
        status: { type: "string", enum: ["running", "complete", "failed", "unreadable"] } } },
      async execute(_id, args) {
        const rows = await searchHistory({ output, ...args, limit: 12 });
        onRead();
        return textResult(rows);
      } },
    { name: "review_run", label: "Review saved evidence",
      description: "Read-only audit of one run found in history. Check the snapshots, logs, seed-level measurements, uncertainty, and possible confounds. Cite the supplied run ID and evidence paths.",
      parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", pattern: "^run-[A-Za-z0-9_-]+$" } } },
      async execute(_id, { id }) {
        const review = await reviewRun(id, { output });
        onRead();
        delete review.excerpts;
        return textResult(review);
      } }
  ];
}
