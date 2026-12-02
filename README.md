# Deep-Reasercher

An open-source Pi research harness. Test an idea against a baseline, keep the code that produced each measurement, and replay the comparison. The CLI and the importable JavaScript API use the same runner.

## Run the example

### Open the local browser workspace

From a checkout with Node.js 22.19 or later, run:

```sh
npm ci
npm run ui
```

Open **http://127.0.0.1:4317** to chat with Pi. Use **Chats & runs → New chat** for a separate investigation. Expand a chat to see its own experiments. Open a result from a message or the list to inspect charts and evidence in the right panel. Close the panel to return to the conversation. Click **New comparison**, choose a candidate parameter and matched seeds, and start the run. The bundled regression experiment works offline. Watch training loss per step or switch to held-out measurements across seeds. Select a saved run to see its confidence interval, evidence checks, and comparisons against other candidates tested from the same baseline on shared seeds.

Use **Settings → OpenRouter → Connect with OpenRouter** to authorize Pi in your browser. Enter any OpenRouter model ID. You can also enter an API key or set `OPENROUTER_API_KEY` and `OPENROUTER_MODEL` when starting the server. The local server holds the OpenRouter key in memory until it exits.

For inference on your computer, run Ollama with an installed tool-capable model (for example, download one with `ollama pull qwen3:8b`), or load a model in LM Studio and start its local server. In **Settings → Local model**, enter `http://127.0.0.1:11434/v1` for Ollama or `http://127.0.0.1:1234/v1` for LM Studio. Click **Load installed models**, choose the ID, then **Save model**. Pi sends its prompts and tool calls to that server. In the CLI, pass `--local-url http://127.0.0.1:11434/v1 --model qwen3:8b` to `agent`, `ask` or `review`.

**Test an idea** lets Pi propose one change and asks for approval before running edited source. **Ask results** reads saved evidence. Conversations persist in `chats.sqlite` in the selected output folder. Each new chat stores runs under `chats/<id>/` and Pi searches that chat’s results. The first chat uses the original output folder so older CLI and browser runs remain accessible. For CLI access to a new chat, pass its folder to `--output`.

### Connect Hugging Face or Modal compute

Local comparisons work immediately. For cloud runs, install the optional Python SDKs once from the checkout:

```sh
uv venv
uv pip install -r requirements-compute.txt
```

The workspace automatically uses the checkout’s `.venv`. You can also install the requirements in another Python environment and set `DEEP_REASERCHER_PYTHON` to its interpreter path.

1. Open **Compute · Local** next to the chat model. Select **Hugging Face Jobs** or **Modal**.
2. Select **Connect account** and finish the provider’s browser sign-in, or **Use existing CLI login** to reuse your local credentials. Hugging Face shows a device code. Modal opens its workspace authorization page. Their SDKs manage credentials on your computer. Disconnecting releases the account in this workspace session.
3. Select hardware, the maximum duration per job and a container image. The default image runs the bundled Node example. For other experiments, supply an image containing Node.js 22, your training runtime and its dependencies. For GPU training include the libraries your code requires.
4. Start a comparison or send Pi a test idea. The workspace asks you to approve sending the declared project files and the maximum job count. Each seed runs two sequential jobs, one per version. Five seeds can use ten billed jobs. The experiment command also respects its manifest timeout. Progress, logs and source snapshots go back into the active chat’s run history.

Cloud execution currently accepts up to 96 KB of compressed, base64-encoded source per version. Use a container image for large dependencies. Provider quotas, credits, and permission to create jobs apply. [Hugging Face Jobs](https://huggingface.co/docs/hub/jobs-configuration) · [Modal Sandboxes](https://modal.com/docs/guide/sandboxes)

To use your own trusted experiment, run `npm run ui -- ./my-experiment`. The server loads its manifest and source on startup. Restart it to pick up file changes. Use `--port 4318` to change the port and `--output ./my-runs` to choose a history folder. The run continues if you refresh or close the tab while the local server is running. Stop the server with Ctrl+C.

For a live training curve, print newline-delimited progress from your own experiment (flush stdout when buffering):

```text
DEEPML_PROGRESS {"step":1,"loss":0.42}
```

Progress is optional. Continue printing the final `DEEPML_METRIC` result for each seed and version. Existing runs still display their saved held-out results.

### Run the CLI demo

Install Node.js 22.19 or later and Git. In a terminal:

```sh
git clone https://github.com/Deep-ML-codebase/Deep-Reasercher.git
cd Deep-Reasercher
npm ci
npm run demo
```

The example trains linear and quadratic regressors on the same synthetic data. Each gets 40 updates per seed and the same held-out examples. No GPU, account, network access during training, or language model key is required.

The last line prints a run folder under `.deep-reasercher/`. It contains both source snapshots, per-seed stdout/stderr logs and a machine-readable `report.json`. Reproduce it with:

```sh
node bin/cli.js replay .deep-reasercher/run-REPLACE_WITH_ID
```

## Find and review previous experiments

```sh
node bin/cli.js history
node bin/cli.js history degree --status complete
node bin/cli.js review run-REPLACE_WITH_ID
node bin/cli.js replay .deep-reasercher/run-REPLACE_WITH_ID
```

History searches saved runs from the current directory’s `.deep-reasercher/`. Use `--output <folder>` to search a different collection. Search by idea, parameter, changed filename, model, metric, protocol, verdict or revision prefix. The newest runs appear first. Use `--limit` to change the row count or `--json` for machine-readable results. Failed, running and unreadable records remain visible. Reports from the first release work without migration. Each record points to the `baseline/` and `candidate/` source snapshots in its run folder.

Review is read-only and works offline. It verifies both source revisions, fixed evaluation files, planned seeds and saved log metrics, then recalculates the interval and practical threshold. Findings cite paths relative to the run. It flags possible budget changes, references to held-out data in changed lines, and other candidates tried against the same baseline on overlapping seeds. These are leads for inspection. The checks cannot prove identical effective compute, detect every leak or establish performance on another dataset. An integrity failure produces an **unverified** assessment and CLI exit code 2. Incomplete runs have no final estimate.

For a second opinion or a question spanning runs, use your OpenRouter account:

```sh
node bin/cli.js review run-REPLACE_WITH_ID --model openai/gpt-5-mini
node bin/cli.js ask "Have we tried increasing degree? Cite the run and explain whether it helped." --model openai/gpt-5-mini
```

`ask` gives Pi only the history search and saved-run review tools. A model-backed `review` sends the local audit and bounded excerpts of changed source and evaluator code to the selected model. Ordinary `history` and `review` commands make no model requests. The experiment agent can consult the same history before running another trial. For programmatic use, import `searchHistory` from `deep-reasercher/history`, `reviewRun` from `deep-reasercher/review` or `askHistory` from `deep-reasercher/agent`.

## Test an idea with Pi and OpenRouter

Set `OPENROUTER_API_KEY` in your local environment. Choose any OpenRouter model ID that supports tool calling. Pi sees the idea, metric, protocol and allowed parameter values. The runner executes the comparison on your machine and returns the measurements to Pi. This uses your OpenRouter credits.

```sh
node bin/cli.js agent examples/regression --model openai/gpt-5-mini --idea "Test whether a quadratic feature helps" --seeds 11,22,33,44,55
```

Pi can test one parameter change or one reviewed code change per invocation. In an interactive terminal it also sees the source files you explicitly list in `editableFiles`. It shows the proposed replacement and asks before executing edited code. Use `compare` for independently edited source versions. Both paths save the same report format.

## Bring your own experiment

Use [the example manifest](examples/regression/experiment.json) as a template. Declare the source and data files to snapshot in `files`, and put the evaluator and any fixed data files in `fixedFiles`. The harness checks that these files are identical on both sides. Record the split, training budget and external data revisions in `protocol`. Both versions must share the same command, metric, direction and evaluation protocol. Experiments can read parameters from `experiment.json`.

Your command runs in a fresh temporary folder for each version and seed. It receives `DEEP_REASERCHER_SEED` and must print one line such as `DEEPML_METRIC {"validation_mse":0.125}`. Put other diagnostics on separate lines. A Python experiment can use `["python","train.py"]` with its dependencies installed in your active environment. Pin those dependencies and include their manifest among your fixed files. The local runner executes trusted code with your operating-system permissions. Inspect downloaded experiments before running them.

```sh
node bin/cli.js compare ./baseline ./candidate --seeds 11,22,33,44,55
npm test
```

### Interpret the result

Positive gain means the candidate improved the declared metric. A single pair is exploratory. For a prespecified set of 2–30 distinct seeds, the report uses a two-sided 95% paired Student-t interval on the per-seed gains. This estimates training-seed variability on the fixed evaluation split. It assumes independent seeds and reasonably normal paired differences, especially with few pairs. When all observed gains are identical, the report gives the measured gain and flags the lack of observed variation.

Choose the seed set, one primary metric, and the smallest gain worth keeping (`minimumGain`) before confirmation. Inspect the interval for the practical threshold as well as zero. After exploratory tuning, confirm the selected idea on fresh seeds and untouched data. See [NIST on paired intervals](https://itl.nist.gov/div898/handbook/prc/section3/prc312.htm).

## Embed the harness

```js
import { compare, readProject, withParameter } from "deep-reasercher";

const baseline = await readProject("./examples/regression");
const candidate = withParameter(baseline, "degree", 2);
const { report } = await compare(baseline, candidate, {
  seeds: [11, 22, 33, 44, 55],
  onEvent: event => console.log(event),
});
console.log(report.statistics);
```

Use the package via a local checkout or Git dependency. `deep-reasercher/agent` exports `investigate` for Pi-based selection and interpretation. Deep-ML Research integration, tinygrad.js browser execution, Hugging Face datasets and hosted storage are planned extensions.

MIT licensed.
