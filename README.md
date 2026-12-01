# Deep-Reasercher

An open-source Pi research harness. Test an idea against a baseline, keep the code that produced each measurement, and replay the comparison. The CLI and the importable JavaScript API use the same runner.

## Run the example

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

Use the package via a local checkout or Git dependency. `deep-reasercher/agent` exports `investigate` for Pi-based selection and interpretation. The initial runner targets local Node hosts. Deep-ML Research integration, tinygrad.js browser execution, Hugging Face datasets and jobs, Modal and hosted storage are planned extensions.

MIT licensed.
