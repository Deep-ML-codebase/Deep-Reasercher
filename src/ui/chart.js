const colors = { baseline: "#98652f", candidate: "#007366" };
export function drawChart(canvas, series, xlabel, formatX = String) {
  const { width, height } = canvas.getBoundingClientRect();
  if (width < 1 || height < 1) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const g = canvas.getContext("2d");
  g.scale(scale, scale);
  const all = Object.values(series).flat();
  if (!all.length) return;
  const xs = all.map((p) => p.x),
    ys = all.map((p) => p.y);
  const xmin = Math.min(...xs),
    xmax = Math.max(...xs);
  let low = Math.min(...ys),
    high = Math.max(...ys);
  const pad = (high - low || Math.abs(high) || 1) * 0.08;
  low = low >= 0 ? Math.max(0, low - pad) : low - pad;
  high += pad;
  const left = 60,
    right = width - 16,
    top = 10,
    bottom = height - 42;
  const x = (v) =>
    xmin === xmax ? (right + left) / 2 : left + ((v - xmin) / (xmax - xmin)) * (right - left);
  const y = (v) => bottom - ((v - low) / (high - low)) * (bottom - top);
  g.font = "11px Consolas, monospace";
  g.fillStyle = "#526560";
  g.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const v = low + ((high - low) * i) / 4;
    g.fillText(Number(v.toPrecision(3)), left - 7, y(v) + 4);
    g.strokeStyle = "#dce3d8";
    g.beginPath();
    g.moveTo(left, y(v));
    g.lineTo(right, y(v));
    g.stroke();
  }
  g.textAlign = "center";
  const ticks = [...new Set(xs)].sort((a, b) => a - b);
  const count = Math.min(ticks.length, Math.max(2, Math.floor((right - left) / 55)));
  for (let i = 0; i < count; i++) {
    const t = ticks[Math.round((i * (ticks.length - 1)) / Math.max(1, count - 1))];
    g.fillText(formatX(t), x(t), bottom + 16);
  }
  g.fillText(xlabel, (left + right) / 2, height - 4);
  for (const [side, points] of Object.entries(series)) {
    g.strokeStyle = g.fillStyle = colors[side];
    g.lineWidth = 2;
    g.setLineDash(side === "baseline" ? [6, 4] : []);
    g.beginPath();
    points.forEach((p, i) => (i ? g.lineTo(x(p.x), y(p.y)) : g.moveTo(x(p.x), y(p.y))));
    g.stroke();
    if (points.length <= 30)
      for (const p of points) {
        g.beginPath();
        g.arc(x(p.x), y(p.y), 2.8, 0, 2 * Math.PI);
        g.fill();
      }
  }
}
