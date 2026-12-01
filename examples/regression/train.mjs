import { readFileSync } from "node:fs";
import { features } from "./model.mjs";
const { degree, learningRate } = JSON.parse(readFileSync("experiment.json")).parameters;
function random(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 2 ** 32; };
}
function dataset(n, seed) {
  const next = random(seed);
  return Array.from({ length: n }, () => {
    const x = 2 * next() - 1;
    return [x, 0.4 + x + 1.8 * x * x + 0.1 * (next() - 0.5)];
  });
}
const train = dataset(256, 123), validation = dataset(128, 456);
const rng = random(Number(process.env.DEEP_REASERCHER_SEED));
const weights = Array(degree + 1).fill(0);
function predict(row) { return weights.reduce((sum, w, j) => sum + w * row[j], 0); }
for (let step = 0; step < 40; step++) {
  const grad = weights.map(() => 0);
  let batchLoss = 0;
  for (let i = 0; i < 16; i++) {
    const [x, y] = train[Math.floor(rng() * train.length)];
    const row = features(x, degree);
    const error = predict(row) - y;
    batchLoss += error * error / 16;
    for (let j = 0; j < grad.length; j++) grad[j] += 2 * error * row[j] / 16;
  }
  for (let j = 0; j < weights.length; j++) weights[j] -= learningRate * grad[j];
  console.log("DEEPML_PROGRESS " + JSON.stringify({ step: step + 1, loss: batchLoss }));
}
const validation_mse = validation.reduce((s, [x, y]) => s + (predict(features(x, degree)) - y) ** 2, 0) / validation.length;
console.log("DEEPML_METRIC " + JSON.stringify({ validation_mse }));
