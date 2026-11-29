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
  if (!data.configured && data.configured !== undefined) return ["Not configured", "Set EVEJS_PLAYER_BOTS_BRAIN_URL and BRAIN_OLLAMA_URL in .env to turn it on."];
  if (data.reachable === false) return ["Unreachable", `The brain container did not answer: ${data.error || "no response"}.`];
  if (!data.modelReady) return ["Starting", `Waiting for ${data.model} on ${data.ollama}.`];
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

export async function render(ctx) {
  ctx.setCrumbs([{ label: "Brain", href: "#brain" }]);
  if (!cached || ctx.fresh || Date.now() - cachedAt > 10_000) {
    cached = await getJSON("/api/brain");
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
    ${panel("brain", "Recent chat", "The last lines the brain wrote for bots.", linesTable(data.recentLines))}
    ${panel("target", "Recent decisions", "Work it picked for bots near players, and corporation priorities.", decisionsTable(data.recentDecisions))}
    ${panel("shield", "Grudges", "Pilots bots remember attacking or killing them. Bots are rude to these pilots and their corporations hunt the killers.", grudgesTable(data.grudges))}` : ""}`;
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
