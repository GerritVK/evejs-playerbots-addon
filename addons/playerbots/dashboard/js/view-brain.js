// Brain: the optional LLM container that writes bot chat and suggests work.
// Shows whether it is up, what it said and decided lately, who the bots
// hold grudges against, and a pause switch.

import { getJSON, postJSON } from "./api.js";
import { $, esc, icon, num, pageHead, emptyState, notice, stat, rel } from "./ui.js";

const panel = (iconName, title, text, body) =>
  `<div class="panel"><div class="panel-head"><h2>${icon(iconName)}${esc(title)}</h2><p>${esc(text)}</p></div>${body}</div>`;

let cached = null;
let cachedAt = 0;

function statusText(data) {
  if (!data.configured && data.configured !== undefined) return ["Not configured", "Set EVEJS_PLAYER_BOTS_BRAIN_URL=http://playerbots-brain:26010 in .env to turn it on, then pick a model server here."];
  if (data.reachable === false) return ["Unreachable", `The brain container did not answer: ${data.error || "no response"}.`];
  if (!data.modelReady) return ["Starting", `Waiting for ${data.model} on the ${data.mode === "remote" ? "remote" : "local"} Ollama (${data.ollama})${data.lastError ? `: ${data.lastError}` : ""}.`];
  if (data.paused) return ["Paused", data.pausedBy === "dashboard" ? "Paused here. Bots use their built-in lines." : `Paused because ${data.pausedBy || "another model"} is loaded on the GPU. Bots use their built-in lines.`];
  return ["Online", `Decisions by ${data.model}; chat by ${data.chatModel}.`];
}

function linesTable(rows) {
  if (!rows || !rows.length) return emptyState("brain", "No lines yet", "Bots ask the brain when a player attacks, speaks or comes near.");
  return `<div class="table-wrap"><table><thead><tr><th>When</th><th>Pilot</th><th>Kind</th><th>Line</th></tr></thead><tbody>${rows.map((row) =>
    `<tr><td>${esc(rel(row.at))}</td><td>${esc(row.name || row.characterID)}</td><td>${esc(row.kind)}</td><td>${esc(row.text)}</td></tr>`).join("")}</tbody></table></div>`;
}

function decisionsTable(rows) {
  if (!rows || !rows.length) return emptyState("brain", "No decisions yet", "Job picks run every few minutes for bots near players; corp strategy every 15 minutes.");
  return `<div class="table-wrap"><table><thead><tr><th>When</th><th>Decision</th><th>Detail</th></tr></thead><tbody>${rows.map((row) =>
    `<tr><td>${esc(rel(row.at))}</td><td>${esc(row.type)}</td><td>${row.type === "assign"
      ? `pilot ${esc(row.characterID)} → ${esc(row.kind)}`
      : `corp ${esc(row.corporationID)} → ${esc((row.priorityIDs || []).join(", "))}`}</td></tr>`).join("")}</tbody></table></div>`;
}

function grudgesTable(rows) {
  if (!rows || !rows.length) return emptyState("shield", "No grudges", "Bots remember pilots who attack or kill them.");
  return `<div class="table-wrap"><table><thead><tr><th>Bot</th><th>Pilot</th><th>Attacks</th><th>Killed the bot</th><th>Bot's kills</th><th>Last</th></tr></thead><tbody>${rows.map((row) =>
    `<tr><td>${esc(row.botID)}</td><td>${esc(row.playerName || row.playerID)}</td><td>${num(row.attacks)}</td><td>${num(row.killedBy)}</td><td>${num(row.kills)}</td><td>${esc(row.lastAt ? rel(new Date(row.lastAt).toISOString()) : "")}</td></tr>`).join("")}</tbody></table></div>`;
}

// Model server: the local Ollama container or a remote Ollama / Open WebUI.
let serverSettings = null;
let testedModels = [];

function modelOptions(current) {
  const names = [...new Set([...(testedModels || []), current].filter(Boolean))];
  return names.map((name) => `<option value="${esc(name)}"${name === current ? " selected" : ""}>${esc(name)}</option>`).join("");
}

function settingsPanel(cfg) {
  if (!cfg || cfg.configured === false) return "";
  if (cfg.reachable === false) return panel("settings", "Model server", "Where the brain's Ollama runs.", notice(`The brain did not answer: ${esc(cfg.error || "no response")}.`));
  const remote = cfg.mode === "remote";
  const body = `<form id="brain-server" class="panel-body" autocomplete="off">
    <div class="form-grid">
      <label class="check"><input type="radio" name="mode" value="local"${remote ? "" : " checked"}> <span><strong>Local Ollama container</strong><br><small>Runs in this compose project. Add <code>COMPOSE_PROFILES=local-brain</code> (CPU) or <code>local-brain-gpu</code> (NVIDIA GPU) to <code>.env</code> and rebuild once. Missing models are pulled into its volume.</small></span></label>
      <label class="check"><input type="radio" name="mode" value="remote"${remote ? " checked" : ""}> <span><strong>Remote Ollama</strong><br><small>An Ollama (<code>http://host:11434</code>) or Open WebUI (<code>http://host:3000/ollama</code>, with its API key) on another machine.</small></span></label>
    </div>
    <div class="form-grid" id="brain-remote" style="margin-top:14px${remote ? "" : ";display:none"}">
      <label>Address<input class="field" name="remoteUrl" type="url" placeholder="http://192.168.1.20:11434" value="${esc(cfg.remoteUrl || "")}"><small>Kept in the brain's own volume, not in the add-on.</small></label>
      <label>API key<input class="field" name="apiKey" type="password" placeholder="${cfg.apiKey ? "saved (leave as is to keep it)" : "only for Open WebUI"}" value="${esc(cfg.apiKey || "")}"><small>Never shown again once saved.</small></label>
    </div>
    <div class="form-grid" style="margin-top:14px">
      <label>Decision model<select class="field" name="model">${modelOptions(cfg.model)}</select><small>Job picks, corp strategy, personalities.</small></label>
      <label>Chat model<select class="field" name="chatModel"><option value="">Same as decisions</option>${modelOptions(cfg.chatModel)}</select><small>A second model shares the GPU and swaps in.</small></label>
      <label>Line timeout (ms)<input class="field" name="lineTimeoutMs" type="number" min="1000" max="120000" step="500" value="${esc(cfg.lineTimeoutMs)}"><small>A line later than this falls back to a built-in one.</small></label>
      <label>Lines at once<input class="field" name="concurrency" type="number" min="1" max="16" step="1" value="${esc(cfg.concurrency)}"></label>
      <label>Keep loaded for<input class="field" name="keepAlive" type="text" value="${esc(cfg.keepAlive)}"><small>Ollama keep-alive, e.g. 10m.</small></label>
      <label>Go quiet when loaded<input class="field" name="pauseWhenLoaded" type="text" value="${esc(cfg.pauseWhenLoaded)}"><small>Comma list of models that own a shared GPU.</small></label>
    </div>
    <div class="save-bar" style="margin-top:14px"><span class="muted" id="brain-server-status">Now: ${esc(cfg.mode === "remote" ? "remote Ollama" : "local Ollama container")} · ${esc(cfg.url || "")}</span>
      <span class="actions"><button type="button" class="btn ghost" id="brain-test">${icon("refresh")}<span>Test connection</span></button><button type="submit" class="btn primary" id="brain-save">${icon("check")}<span>Save</span></button></span></div>
  </form>`;
  return panel("settings", "Model server", "Where the brain's Ollama runs. Changes apply at once.", body);
}

function readServerForm(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  for (const key of ["lineTimeoutMs", "concurrency"]) data[key] = Number(data[key]);
  return data;
}

function wireServerForm(ctx) {
  const form = document.getElementById("brain-server");
  if (!form) return;
  const status = document.getElementById("brain-server-status");
  for (const radio of form.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener("change", () => { document.getElementById("brain-remote").style.display = form.mode.value === "remote" ? "" : "none"; });
  }
  document.getElementById("brain-test").addEventListener("click", async () => {
    status.textContent = "Testing…";
    try {
      const result = await postJSON("/api/brain-test", readServerForm(form));
      if (result && result.ok) {
        testedModels = result.models || [];
        status.textContent = `Answered in ${result.ms} ms with ${testedModels.length} model(s). Pick them and save.`;
        for (const name of ["model", "chatModel"]) {
          const select = form[name];
          const current = select.value;
          select.innerHTML = `${name === "chatModel" ? '<option value="">Same as decisions</option>' : ""}${modelOptions(current)}`;
        }
      } else {
        status.textContent = `No answer: ${result && result.error || "unknown error"}`;
      }
    } catch (error) { status.textContent = `No answer: ${error.message}`; }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "Saving…";
    try {
      const result = await postJSON("/api/brain-settings", readServerForm(form));
      if (result && result.error) { status.textContent = result.error; return; }
      serverSettings = result;
      cached = null;
      status.textContent = "Saved. The brain is checking the model on the new server.";
      setTimeout(() => render({ ...ctx, fresh: true }), 1500);
    } catch (error) { status.textContent = `Not saved: ${error.message}`; }
  });
}

export async function render(ctx) {
  ctx.setCrumbs([{ label: "Brain", href: "#brain" }]);
  if (!cached || ctx.fresh || Date.now() - cachedAt > 10_000) {
    [cached, serverSettings] = await Promise.all([getJSON("/api/brain"), getJSON("/api/brain-settings").catch(() => null)]);
    cachedAt = Date.now();
  }
  const data = cached || {};
  const [label, detail] = statusText(data);
  const ready = data.configured !== false && data.reachable !== false;
  const action = ready && data.modelReady
    ? `<button class="btn" id="brain-pause" data-paused="${data.pausedBy === "dashboard" ? "1" : "0"}">${data.pausedBy === "dashboard" ? "Resume" : "Pause"}</button>`
    : "";
  const memory = data.memory || {};
  $("view").innerHTML = `${pageHead("brain", "Brain", "The LLM that writes bot chat, suggests work for bots near players, and keeps their memories.", action)}
    ${notice(`<strong>${esc(label)}.</strong> ${esc(detail)}`, label === "Online" ? "info" : "")}
    ${ready ? `<div class="stats">
      ${stat("Lines written", num(data.served), "", "", "brain")}
      ${stat("Decisions", num(data.decided), "", "", "target")}
      ${stat("Lines blocked", num(data.filtered), "by the slur filter", "", "shield")}
      ${stat("Failures", num(data.failed), "timeouts fall back to built-in lines", "", "alert")}
      ${stat("Remembered", `${num(memory.bots)} bots`, `${num(memory.players)} pilots · ${num(memory.corps)} corps`, "", "users")}
    </div>
    ${settingsPanel(serverSettings)}
    ${panel("brain", "Recent chat", "The last lines the brain wrote for bots.", linesTable(data.recentLines))}
    ${panel("target", "Recent decisions", "Work it picked for bots near players, and corporation priorities.", decisionsTable(data.recentDecisions))}
    ${panel("shield", "Grudges", "Pilots bots remember attacking or killing them. Bots are rude to these pilots and their corporations hunt the killers.", grudgesTable(data.grudges))}` : ""}`;
  if (!ready || !document.getElementById("brain-server")) {
    const host = document.getElementById("view");
    if (serverSettings && serverSettings.configured !== false && !document.getElementById("brain-server")) host.insertAdjacentHTML("beforeend", settingsPanel(serverSettings));
  }
  wireServerForm(ctx);
  const button = document.getElementById("brain-pause");
  if (button) {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try { await postJSON("/api/brain-pause", { paused: button.dataset.paused !== "1" }); } catch (_) { /* shown on refresh */ }
      cached = null;
      render({ ...ctx, fresh: true });
    });
  }
}
