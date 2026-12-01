// Two-sided 95% Student-t critical values for 1 through 29 degrees of freedom.
const critical = [null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306,
  2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093,
  2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045];

export function validateSeeds(seeds) {
  if (!Array.isArray(seeds) || seeds.length < 1 || seeds.length > 30 ||
      !seeds.every(s => Number.isSafeInteger(s) && s >= 0 && s <= 2147483647) ||
      new Set(seeds).size !== seeds.length) {
    throw new Error("Choose 1–30 distinct integer seeds from 0 through 2147483647.");
  }
}

export function summarize(pairs, direction, minimumGain = 0) {
  const gains = pairs.map(p => direction === "min" ? p.baseline - p.candidate : p.candidate - p.baseline);
  const n = gains.length;
  const meanGain = gains.reduce((a, b) => a + b, 0) / n;
  const base = { pairs: n, meanGain, minimumGain, interval95: null, verdict: "exploratory", worthwhile: null };
  if (n === 1) return base;
  const sumSquares = gains.reduce((sum, x) => sum + (x - meanGain) ** 2, 0);
  if (gains.every(x => x === gains[0])) return { ...base, verdict: "no observed variation" };
  const halfWidth = critical[n - 1] * Math.sqrt(sumSquares / (n * (n - 1)));
  const low = meanGain - halfWidth, high = meanGain + halfWidth;
  return { ...base, interval95: [low, high], verdict: low > 0 ? "improved" : high < 0 ? "regressed" : "inconclusive",
    worthwhile: low > minimumGain ? true : high < minimumGain ? false : null };
}
