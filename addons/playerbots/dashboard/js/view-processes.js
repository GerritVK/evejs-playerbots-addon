// Processes: every process, thread and container that carries the bots, as a
// tree, refreshed every 3 s. Each box says what it is doing and why; the
// small line under it is its first number over the last two minutes.

import { getJSON } from "./api.js";
import { $, esc, icon, num, pageHead, notice, sparkline, rel } from "./ui.js";

const REFRESH_MS = 3_000;
const HISTORY = 40;
const history = new Map(); // node id -> [first metric value]
let timer = null;
let lastAt = null;

const KIND_LABEL = { process: "process", thread: "thread", container: "container", module: "part" };
const STATE_LABEL = { ok: "running", busy: "busy", idle: "idle", down: "down" };

function remember(nodes) {
  for (const item of nodes || []) {
    const first = (item.metrics || []).find((m) => Number.isFinite(Number(m.value)));
    if (first) {
      const list = history.get(item.id) || [];
      list.push(Number(first.value));
      while (list.length > HISTORY) list.shift();
      history.set(item.id, list);
    }
    remember(item.children);
  }
}

function value(m) {
  const n = Number(m.value);
  return Number.isFinite(n) ? `${num(n)}${m.unit ? `<small>${esc(m.unit)}</small>` : ""}` : esc(m.value);
}

function box(item) {
  const spark = history.get(item.id) || [];
  const first = (item.metrics || []).find((m) => Number.isFinite(Number(m.value)));
  return `<li class="ptree-item">
    <div class="ptree-box state-${esc(item.state)}">
      <div class="ptree-head"><span class="ptree-dot" aria-hidden="true"></span><strong>${esc(item.name)}</strong>
        <span class="ptree-kind">${esc(KIND_LABEL[item.kind] || item.kind)}</span><span class="ptree-state">${esc(STATE_LABEL[item.state] || item.state)}</span></div>
      <p class="ptree-why">${esc(item.why || "")}</p>
      ${(item.metrics || []).length ? `<div class="ptree-metrics">${item.metrics.map((m) => `<span><em>${esc(m.label)}</em>${value(m)}</span>`).join("")}</div>` : ""}
      ${spark.length > 1 && first ? `<div class="ptree-spark" title="${esc(first.label)}, last ${spark.length} readings">${sparkline(spark, { width: 180, height: 22 })}</div>` : ""}
    </div>
    ${(item.children || []).length ? `<ul class="ptree">${item.children.map(box).join("")}</ul>` : ""}
  </li>`;
}

function draw(data) {
  const host = $("ptree-host");
  if (!host) return false;
  if (!data || !Array.isArray(data.tree)) {
    host.innerHTML = notice("The server did not send the process view.", "");
    return true;
  }
  remember(data.tree);
  lastAt = data.at;
  host.innerHTML = `<ul class="ptree ptree-root">${data.tree.map(box).join("")}</ul>`;
  const stamp = $("ptree-stamp");
  if (stamp) stamp.textContent = `Updated ${rel(data.at)}`;
  return true;
}

async function refresh() {
  if (!$("ptree-host")) { clearInterval(timer); timer = null; return; }
  if (document.hidden) return;
  try { draw(await getJSON("/api/processes")); } catch (error) {
    const host = $("ptree-host");
    if (host) host.insertAdjacentHTML("afterbegin", notice(`Could not refresh: ${esc(error.message)}`, ""));
  }
}

export async function render(ctx) {
  ctx.setCrumbs([{ label: "Processes", href: "#processes" }]);
  $("view").innerHTML = `${pageHead("cpu", "Processes", "What is running, where, how busy, and why. Refreshes every 3 seconds.", `<span class="muted" id="ptree-stamp">${lastAt ? `Updated ${esc(rel(lastAt))}` : "Loading…"}</span>`)}
    <div class="panel"><div class="panel-body" style="padding-top:14px">
      <div class="ptree-legend"><span class="state-ok"><span class="ptree-dot"></span>running</span><span class="state-busy"><span class="ptree-dot"></span>busy</span><span class="state-idle"><span class="ptree-dot"></span>idle</span><span class="state-down"><span class="ptree-dot"></span>down</span></div>
      <div id="ptree-host">${icon("refresh")} Loading…</div>
    </div></div>`;
  await refresh();
  if (!timer) timer = setInterval(refresh, REFRESH_MS);
}
