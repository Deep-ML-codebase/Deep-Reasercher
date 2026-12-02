import { drawChart } from "./chart.js";
const $ = (id) => document.getElementById(id);
let chatId = 1,
  chats = [],
  busyChat = null,
  panel = null,
  returnFocus;
const narrow = matchMedia("(max-width:760px)");
const drafts = new Map();
const expanded = new Set(),
  savedRows = new Map();
let dismissedJob;
const num = (n) => (Number.isFinite(n) ? String(Number(n.toPrecision(5))) : "—");
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function option(value, label) {
  return new Option(label, value);
}
async function api(path, body, owner = chatId) {
  const res = await fetch(
    "/api/" + path + (path.includes("?") ? "&" : "?") + "chat=" + owner,
    body === undefined
      ? {}
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}
let workspace,
  rows = [],
  selected = null,
  review = null,
  job = null,
  mode = "agent",
  follow = true;
let reviewSeq = 0,
  searchSeq = 0,
  compareSeq = 0,
  stateSeq = 0,
  lastState,
  lastFinished,
  lastChat,
  searchTimer;
function alertText(text) {
  $("alert").hidden = !text;
  $("alert").textContent = text;
}
function live() {
  return follow && job?.status === "running" && job.mode !== "ask";
}
function busy() {
  return job?.status === "running";
}
function panelLayout() {
  const covered = Boolean(panel) && narrow.matches;
  $("topbar").inert = covered;
  $("conversation").inert = covered;
}
function showPanel(view, focus = true) {
  if (!panel) returnFocus = document.activeElement;
  panel = view;
  $("inspector").hidden = false;
  $("historyPane").hidden = view !== "history";
  $("resultsPane").hidden = view !== "results";
  $("openHistory").setAttribute("aria-expanded", "true");
  $("historyTab").setAttribute("aria-pressed", String(view === "history"));
  $("resultsTab").setAttribute("aria-pressed", String(view === "results"));
  panelLayout();
  if (focus) $(view === "history" ? "historyTab" : "resultsTab").focus();
  if (view === "results") requestAnimationFrame(renderPlot);
}
function closePanel() {
  if (busy()) dismissedJob = job.id;
  panel = null;
  $("inspector").hidden = true;
  $("openHistory").setAttribute("aria-expanded", "false");
  panelLayout();
  (returnFocus?.isConnected && !returnFocus.closest("[hidden]") ? returnFocus : $("openHistory")).focus();
}
async function openResult(id) {
  showPanel("results");
  if (busy() && id === job.runId) {
    follow = true;
    render();
    return;
  }
  const target = id ?? selected ?? rows[0]?.id;
  if (target) await selectRun(target);
}
function viewResult(id) {
  openResult(id).catch((e) => alertText(e.message));
}
narrow.addEventListener("change", panelLayout);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && panel && !document.querySelector("dialog[open]")) closePanel();
});
function settingsState() {
  $("modelBtn").textContent = workspace.connected ? workspace.model : "Choose model";
  $("provider").value = workspace.provider;
  $("endpoint").value = workspace.baseUrl;
  modelFields();
  $("model").value = workspace.model;
  $("key").placeholder = workspace.routerConnected ? "Keep current key" : "sk-or-…";
}
function modelFields() {
  const local = $("provider").value === "local";
  $("routerSettings").hidden = local;
  $("localSettings").hidden = !local;
  $("model").value = local ? workspace.localModel : workspace.routerModel;
  $("models").replaceChildren();
}
$("provider").onchange = modelFields;
$("discover").onclick = async () => {
  const message = $("config").querySelector(".dialog-error");
  try {
    const models = await api("local-models", { baseUrl: $("endpoint").value });
    $("models").replaceChildren(...models.map(id => option(id, id)));
    if (!models.includes($("model").value)) $("model").value = models[0] || "";
    message.textContent = models.length ? models.length + " installed model(s) available." : "Load a model in your server first.";
  } catch (error) { message.textContent = error.message; }
};
$("routerLogin").onclick = async () => {
  try { location.assign((await api("connect/openrouter", { model: $("model").value })).url); }
  catch (error) { $("config").querySelector(".dialog-error").textContent = error.message; }
};
let computeTarget = { provider: "local" }, computeTimer;
function computeFields() {
  const target = $("target").value, local = target === "local";
  $("cloudFields").hidden = local;
  if (local) return;
  const state = workspace.compute[target], connected = state.status === "connected", pending = state.status === "pending";
  $("computeStatus").textContent = state.error || (pending ? "Waiting for provider authorization…" +
    (state.code ? " Enter code " + state.code + "." : "") : connected ? "Account connected" : "Connect your compute account.");
  $("signInUrl").hidden = !state.url;
  if (state.url) $("signInUrl").href = state.url;
  $("connectCompute").hidden = $("existingCompute").hidden = pending || connected;
  $("disconnectCompute").hidden = !pending && !connected;
  $("disconnectCompute").textContent = pending ? "Cancel sign-in" : "Disconnect";
}
function selectTarget() {
  $("machine").replaceChildren(...(workspace.hardware[$("target").value] || []).map(id => option(id, id)));
  computeFields();
}
$("target").onchange = selectTarget;
async function refreshCompute() {
  workspace.compute = await api("compute");
  computeFields();
}
function showCompute() {
  $("target").value = computeTarget.provider;
  selectTarget();
  if (computeTarget.machine) $("machine").value = computeTarget.machine;
  $("minutes").value = computeTarget.minutes || 2;
  $("image").value = computeTarget.image || "node:22-bookworm";
  showDialog("computeDialog");
  const refresh = () => refreshCompute().catch(error => { $("computeStatus").textContent = error.message; });
  refresh();
  clearInterval(computeTimer);
  computeTimer = setInterval(refresh, 1500);
}
$("computeDialog").onclose = () => clearInterval(computeTimer);
$("computeBtn").onclick = $("openCompute").onclick = $("runCompute").onclick = showCompute;
for (const [id, action] of [["connectCompute", "login"], ["existingCompute", "verify"], ["disconnectCompute", "disconnect"]]) {
  $(id).onclick = async () => {
    try { workspace.compute = await api("compute", { provider: $("target").value, action }); computeFields(); }
    catch (error) { $("computeStatus").textContent = error.message; }
  };
}
$("computeForm").onsubmit = e => {
  e.preventDefault();
  const provider = $("target").value;
  if (provider !== "local" && workspace.compute[provider].status !== "connected") {
    $("computeDialog").querySelector(".dialog-error").textContent = "Connect this account first.";
    return;
  }
  computeTarget = { provider, machine: $("machine").value, minutes: Number($("minutes").value), image: $("image").value.trim() };
  $("computeBtn").textContent = $("runCompute").textContent = "Compute · " + $("target").selectedOptions[0].text;
  $("computeDialog").close();
};
function showDialog(id) {
  const dlg = $(id);
  dlg.querySelector(".dialog-error").textContent = "";
  if (!dlg.open) dlg.showModal();
}
function selectMode(next) {
  mode = next;
  $("ideaMode").setAttribute("aria-pressed", mode === "agent");
  $("askMode").setAttribute("aria-pressed", mode === "ask");
  $("questionLabel").textContent =
    mode === "agent"
      ? "Experiment idea"
      : selected
        ? "Question about selected run"
        : "Question about run history";
  $("question").placeholder =
    mode === "agent" ? "Message Pi about an experiment…" : "Ask Pi about your results…";
}
function drawRuns() {
  const list = $("runs");
  list.replaceChildren();
  for (const chat of chats) {
    const group = node("div", null, "chat-group");
    const active = chat.id === chatId;
    const open = expanded.has(chat.id);
    const head = node("div", null, "chat-group-head");
    const toggle = node("button", open ? "▾" : "▸", "expander");
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + chat.title);
    toggle.onclick = async () => {
      if (open) expanded.delete(chat.id);
      else {
        try {
          if (!active) savedRows.set(chat.id, await api("history", undefined, chat.id));
          expanded.add(chat.id);
        } catch (e) {
          alertText(e.message);
        }
      }
      drawRuns();
    };
    const name = node("button", chat.title, "chat-name");
    name.setAttribute("aria-current", String(active));
    name.onclick = () => {
      expanded.add(chat.id);
      if (!active) switchChat(chat.id).catch((e) => alertText(e.message));
      else drawRuns();
    };
    head.append(toggle, name);
    group.append(head);
    list.append(group);
    if (open) {
      const children = node("div", null, "children");
      group.append(children);
      drawChildren(children, chat.id, active ? rows : (savedRows.get(chat.id) ?? []));
    }
  }
  $("explainBtn").hidden = !rows.length && !selected;
  const refs = rows.filter((r) => r.id !== selected && r.status === "complete");
  $("compareCard").hidden = live() || !review?.statistics || !refs.length;
  const previous = $("reference").value;
  $("reference").replaceChildren(...refs.map((r) => option(r.id, (r.changes || r.metric) + " · " + r.id)));
  if (refs.some((r) => r.id === previous)) $("reference").value = previous;
}
function drawChildren(list, owner, entries) {
  if (!entries.length)
    list.append(
      node(
        "p",
        owner === chatId && $("search").value ? "No matching runs." : "No experiments yet.",
        "no-runs",
      ),
    );
  for (const r of entries) {
    const btn = node("button", null, "run");
    btn.setAttribute("aria-current", r.id === selected && !live());
    btn.append(
      node("strong", r.idea || r.changes || r.protocol || r.id),
      node("span", r.id + " · " + (r.statistics?.verdict ?? r.status), "run-meta"),
    );
    btn.onclick = async () => {
      try {
        if (owner !== chatId) await switchChat(owner);
        await openResult(r.id);
      } catch (e) {
        alertText(e.message);
      }
    };
    list.append(btn);
  }
}
async function refreshHistory() {
  const seq = ++searchSeq;
  const data = await api("history?q=" + encodeURIComponent($("search").value));
  if (seq !== searchSeq) return;
  rows = data;
  if (!$("search").value) savedRows.set(chatId, data);
  drawRuns();
}
async function selectRun(id) {
  const seq = ++reviewSeq;
  selected = id;
  follow = false;
  review = null;
  compareSeq++;
  $("compared").textContent = "";
  alertText("");
  drawRuns();
  render();
  const data = await api("review?id=" + encodeURIComponent(id));
  if (seq !== reviewSeq) return;
  review = data;
  $("plotType").value = data.curves.length ? "curve" : "pairs";
  selectMode(mode);
  drawRuns();
  render();
}
async function switchChat(id) {
  drafts.set(chatId, $("question").value);
  chatId = id;
  expanded.add(id);
  const url = new URL(location.href);
  url.searchParams.set("chat", id);
  history.replaceState(null, "", url);
  reviewSeq++;
  searchSeq++;
  compareSeq++;
  stateSeq++;
  job = selected = review = lastState = lastChat = lastFinished = null;
  rows = [];
  follow = true;
  $("search").value = "";
  $("question").value = drafts.get(id) ?? "";
  $("project").textContent = chats.find((c) => c.id === id)?.title ?? "First chat";
  $("messages").replaceChildren();
  $("compared").textContent = "";
  alertText("");
  $("conversation").classList.add("empty");
  selectMode("agent");
  drawRuns();
  render();
  await Promise.all([refreshHistory(), poll()]);
}
function paired() {
  if (!live()) return review?.pairs ?? [];
  const pairs = new Map();
  for (const p of job.metrics) {
    if (!pairs.has(p.seed)) pairs.set(p.seed, { seed: p.seed });
    pairs.get(p.seed)[p.side] = p.value;
  }
  return [...pairs.values()];
}
function renderPlot() {
  if (panel !== "results") return;
  const curves = live() ? job.curves : (review?.curves ?? []);
  const pairs = paired(),
    curveMode = $("plotType").value === "curve";
  const seedSelect = $("chartSeed"),
    was = Number(seedSelect.value);
  const seeds = [...new Set(curves.map((c) => c.seed))];
  seedSelect.replaceChildren(...seeds.map((s) => option(s, "Seed " + s)));
  if (seeds.includes(was)) seedSelect.value = String(was);
  seedSelect.hidden = !curveMode || !seeds.length;
  let series = { baseline: [], candidate: [] },
    tableRows,
    axis;
  if (curveMode) {
    const values = new Map();
    for (const c of curves.filter((c) => c.seed === Number(seedSelect.value))) {
      series[c.side] = c.points.map((p) => ({ x: p.step, y: p.loss }));
      for (const p of c.points) {
        if (!values.has(p.step)) values.set(p.step, {});
        values.get(p.step)[c.side] = p.loss;
      }
    }
    tableRows = [...values].sort((a, b) => a[0] - b[0]);
    axis = "Training step";
  } else {
    pairs.forEach((p, i) => {
      for (const side of ["baseline", "candidate"])
        if (Number.isFinite(p[side])) series[side].push({ x: i, y: p[side] });
    });
    tableRows = pairs.map((p) => [p.seed, p]);
    axis = "Seed";
  }
  drawChart($("chart"), series, axis, curveMode ? String : (i) => String(pairs[i]?.seed ?? ""));
  $("emptyPlot").textContent = tableRows.length
    ? ""
    : live()
      ? "Waiting for measurements…"
      : !selected
        ? "Start a comparison to see its measurements."
        : curveMode
          ? "This run has no recorded training curve."
          : "No verified seed pairs available.";
  $("tableDetails").hidden = !tableRows.length;
  if ($("tableDetails").open) {
    const table = node("table"),
      row = table.insertRow();
    for (const h of [axis, "Baseline", "Candidate"]) row.append(node("th", h));
    for (const [v, p] of tableRows) {
      const row = table.insertRow();
      for (const text of [v, num(p.baseline), num(p.candidate)]) row.insertCell().textContent = text;
    }
    $("dataTable").replaceChildren(table);
  }
}
function render() {
  $("activity").hidden = !busy();
  $("phase").textContent = busy() ? job.phase : "";
  $("newBtn").disabled = Boolean(busyChat) || !$("parameter").options.length;
  $("sendBtn").disabled = Boolean(busyChat);
  $("viewLive").hidden = !busy() || !job.runId;
  $("viewResult").hidden = busy() || !(selected || job?.runId);
  if (busyChat && !busy()) {
    $("activity").hidden = false;
    $("phase").textContent = "Running in " + (chats.find((c) => c.id === busyChat)?.title ?? "another chat");
  }
  $("stopBtn").hidden = !busy();
  const details = live() ? null : review,
    pairs = paired();
  $("runLabel").textContent = live()
    ? (job.runId || "New run") + " · " + workspace.metric
    : details
      ? details.id + " · " + details.metric + (details.runtime?.provider ? " · " + details.runtime.provider + " / " + details.runtime.hardware : "")
      : selected
        ? "Loading saved run…"
        : workspace?.metric || "";
  const summary = $("summary");
  summary.replaceChildren();
  for (const side of ["baseline", "candidate"]) {
    const values = pairs.map((p) => p[side]).filter(Number.isFinite);
    const value = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const item = node("div");
    item.append(
      node("small", side === "baseline" ? "Baseline mean" : "Candidate mean"),
      node("strong", num(value)),
    );
    summary.append(item);
  }
  const s = details?.statistics;
  if (s) {
    const div = node("div");
    div.append(node("small", "Paired gain"), node("strong", num(s.meanGain)));
    summary.append(div);
  }
  $("assessment").textContent = details?.assessment || "";
  const box = $("review");
  box.replaceChildren();
  if (!details)
    box.append(
      node(
        "p",
        live()
          ? "Review will be available when the run finishes."
          : "Select a saved run to inspect its evidence.",
      ),
    );
  else {
    if (s) {
      box.append(
        node(
          "p",
          s.verdict +
            " · " +
            s.pairs +
            " paired seeds · " +
            (s.interval95
              ? "95% interval " + s.interval95.map(num).join(" to ")
              : "95% interval unavailable"),
        ),
      );
      box.append(
        node(
          "p",
          "Clears minimum gain of " +
            num(s.minimumGain) +
            ": " +
            (s.worthwhile === null ? "uncertain" : s.worthwhile ? "yes" : "no"),
        ),
      );
    }
    if (details.error) box.append(node("p", details.error));
    for (const f of details.findings) {
      const item = node("div", null, "finding");
      item.append(node("small", f.level + " · " + f.evidence.join(", ")), node("span", f.message));
      box.append(item);
    }
    box.append(node("p", details.scope, "hint"));
  }
  $("edit").hidden = !job?.edit;
  if (job?.edit)
    $("edit").querySelector("pre").textContent =
      job.edit.file + "\n\n− " + job.edit.before + "\n\n+ " + job.edit.after;
  renderPlot();
}
async function poll() {
  const seq = ++stateSeq;
  const state = await api("state");
  const signature = JSON.stringify(state);
  if (seq !== stateSeq || signature === lastState) return;
  lastState = signature;
  const old = job;
  job = state.job;
  busyChat = state.busyChat;
  if (
    old &&
    old.id === job?.id &&
    !old.runId &&
    job.runId &&
    job.id !== dismissedJob &&
    !narrow.matches &&
    follow &&
    !panel
  )
    showPanel("results", false);
  if (job?.status === "running" && job.id !== old?.id) {
    follow = true;
    $("plotType").value = "curve";
  }
  const chat = JSON.stringify(state.messages);
  if (chat !== lastChat) {
    lastChat = chat;
    const list = $("messages");
    list.replaceChildren();
    $("conversation").classList.toggle("empty", !state.messages.length);
    for (const m of state.messages) {
      const item = node("div", null, "bubble" + (m.role === "You" ? " user" : ""));
      item.append(node("strong", m.role), node("span", m.text));
      const ids =
        m.role === "Pi"
          ? new Set(
              [m.runId, ...m.text.matchAll(/\brun-[a-zA-Z0-9_-]+/g)]
                .map((v) => (typeof v === "string" ? v : v?.[0]))
                .filter(Boolean),
            )
          : [];
      for (const id of ids) {
        const link = node("button", "Open result · " + id, "artifact");
        link.onclick = () => viewResult(id);
        item.append(link);
      }
      list.append(item);
    }
    list.parentElement.scrollTop = list.parentElement.scrollHeight;
  }
  if (job && !busy() && lastFinished !== job.id) {
    lastFinished = job.id;
    await refreshHistory();
    if (seq !== stateSeq || job?.id !== state.job.id) return;
    if (follow && job.runId) await selectRun(job.runId);
    if (job.status === "failed") alertText(job.phase);
  }
  drawRuns();
  render();
}
function seedList() {
  const input = $("seeds").value.trim();
  if (!/^\d+(\s*,\s*\d+)*$/.test(input)) throw new Error("Enter comma-separated integer seeds.");
  return input.split(",").map(Number);
}
function valueOptions() {
  const name = $("parameter").value,
    current = workspace.parameters[name];
  $("value").replaceChildren(
    ...(workspace.choices[name] || [])
      .filter((v) => v !== current)
      .map((v) => option(JSON.stringify(v), String(v))),
  );
  $("baselineValue").textContent = "Baseline value: " + String(current);
}
async function start(body) {
  if (body.mode !== "ask" && computeTarget.provider !== "local") {
    const count = body.seeds.length * 2;
    if (!confirm("Send the experiment source to " + computeTarget.provider + " and approve up to " +
      count + " billed " + computeTarget.machine + " jobs, limited to " + computeTarget.minutes +
      " minutes each?")) throw new Error("Cloud comparison cancelled.");
    body.compute = { ...computeTarget, approved: true };
  }
  alertText("");
  $("sendBtn").disabled = true;
  $("newBtn").disabled = true;
  try {
    const owner = chatId;
    await api("start", body);
    if (owner !== chatId) return;
    follow = true;
    $("plotType").value = "curve";
    if (body.mode === "compare" && !narrow.matches) showPanel("results", false);
    await poll();
  } finally {
    render();
  }
}
$("runForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = $("runBtn");
  btn.disabled = true;
  try {
    await start({
      mode: "compare",
      parameter: $("parameter").value,
      value: JSON.parse($("value").value),
      seeds: seedList(),
    });
    $("newRun").close();
  } catch (err) {
    $("newRun").querySelector(".dialog-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};
$("chat").onsubmit = async (e) => {
  e.preventDefault();
  if (!workspace.connected) {
    showDialog("config");
    return;
  }
  const owner = chatId;
  try {
    await start({
      mode,
      idea: $("question").value.trim(),
      seeds: mode === "ask" ? undefined : seedList(),
      runId: mode === "ask" ? selected : null,
    });
    if (owner === chatId) $("question").value = "";
    else drafts.delete(owner);
  } catch (err) {
    alertText(err.message);
  }
};
$("settings").onsubmit = async (e) => {
  e.preventDefault();
  try {
    Object.assign(
      workspace,
      await api("settings", { provider: $("provider").value, model: $("model").value,
        baseUrl: $("endpoint").value, key: $("provider").value === "openrouter" ? $("key").value || undefined : undefined }),
    );
    $("key").value = "";
    settingsState();
    $("config").close();
  } catch (err) {
    $("config").querySelector(".dialog-error").textContent = err.message;
  }
};
$("compareBtn").onclick = async () => {
  const seq = ++compareSeq;
  try {
    const r = await api(
      "comparison?first=" +
        encodeURIComponent(selected) +
        "&second=" +
        encodeURIComponent($("reference").value),
    );
    if (seq === compareSeq)
      $("compared").textContent =
        "Selected candidate vs reference · " +
        num(r.statistics.meanGain) +
        " gain on " +
        r.pairs.length +
        " shared seeds · " +
        r.statistics.verdict +
        (r.statistics.interval95 ? " · 95% interval " + r.statistics.interval95.map(num).join(" to ") : "");
  } catch (err) {
    if (seq === compareSeq) $("compared").textContent = err.message;
  }
};
$("reference").onchange = () => {
  compareSeq++;
  $("compared").textContent = "";
};
$("stopBtn").onclick = () => api("stop", { id: job.id }).catch((e) => alertText(e.message));
for (const [id, accept] of [
  ["accept", true],
  ["decline", false],
])
  $(id).onclick = () =>
    api("edit", { id: job.id, accept })
      .then(poll)
      .catch((e) => alertText(e.message));
$("newBtn").onclick = () => showDialog("newRun");
$("openHistory").onclick = $("historyTab").onclick = () => {
  showPanel("history");
  api("chats")
    .then((data) => {
      chats = data;
      return refreshHistory();
    })
    .catch((e) => alertText(e.message));
};
$("closePanel").onclick = closePanel;
$("resultsTab").onclick = () => viewResult(live() ? job.runId : selected);
$("viewResult").onclick = () => viewResult(selected || job?.runId);
$("viewLive").onclick = () => viewResult(job.runId);
$("explainBtn").onclick = async () => {
  const id = selected || rows[0]?.id;
  try {
    if (id) await selectRun(id);
    selectMode("ask");
    $("question").value = "Explain this result and whether the gain is reliable.";
    $("question").focus();
  } catch (e) {
    alertText(e.message);
  }
};
$("newChatBtn").onclick = () => {
  $("chatName").value = "";
  showDialog("newChatDialog");
  $("chatName").focus();
};
$("chatForm").onsubmit = async (e) => {
  e.preventDefault();
  const button = $("chatForm").querySelector("button.primary");
  button.disabled = true;
  try {
    const chat = await api("chats", { title: $("chatName").value });
    chats = await api("chats");
    $("newChatDialog").close();
    closePanel();
    await switchChat(chat.id);
    $("question").focus();
  } catch (err) {
    $("newChatDialog").querySelector(".dialog-error").textContent = err.message;
  } finally {
    button.disabled = false;
  }
};
$("modelBtn").onclick = $("settingsBtn").onclick = () => showDialog("config");
document.querySelectorAll(".close").forEach((b) => (b.onclick = () => b.closest("dialog").close()));
$("parameter").onchange = valueOptions;
$("ideaMode").onclick = () => selectMode("agent");
$("askMode").onclick = () => selectMode("ask");
$("plotType").onchange = $("chartSeed").onchange = $("tableDetails").ontoggle = renderPlot;
$("search").oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refreshHistory().catch((e) => alertText(e.message)), 150);
};
async function init() {
  workspace = await api("workspace");
  settingsState();
  $("parameter").replaceChildren(
    ...Object.keys(workspace.choices)
      .filter((k) => workspace.choices[k].some((v) => v !== workspace.parameters[k]))
      .map((k) => option(k, k)),
  );
  valueOptions();
  chats = await api("chats");
  const initial = Number(new URL(location.href).searchParams.get("chat"));
  await switchChat(chats.some((c) => c.id === initial) ? initial : 1);
  new ResizeObserver(renderPlot).observe($("chart").parentElement);
}
async function watch() {
  try {
    await poll();
  } catch (err) {
    alertText(err.message);
  }
  setTimeout(watch, busy() ? 350 : 1800);
}
init()
  .then(watch)
  .catch((e) => alertText(e.message));
