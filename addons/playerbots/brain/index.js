"use strict";

// Playerbots brain: a small service that thinks for the bots so the EveJS
// server does not have to. It sits between the server's bridge
// (playerBotBrainBridge.js) and a local Ollama model.
//
//   POST /v1/events   { events: [...], snapshot? } ->
//                     { lines: [{ eventID, text }], commands: [...] }
//   GET  /health      liveness and model state
//
// Chat lines: each "line" event (a bot was attacked, an intruder arrived) is
// turned into one short in-character local-chat line by the model, written
// for that bot's persona. Lines that miss the deadline are simply not
// returned; the server then uses its own emergency lines.
//
// Decisions: from the snapshot of bots near real players and the "attacked"
// events, the brain sends back whitelisted commands. Deterministic rules
// pick them (armed corpmates in the same system engage an attacker; a lone
// unarmed bot under fire goes home); the model is asked only for words, the
// part rules are worst at, which keeps it fast on a CPU.
//
// Environment:
//   BRAIN_PORT (26010)  OLLAMA_URL (http://playerbots-ollama:11434)
//   BRAIN_MODEL (qwen2.5:1.5b)  BRAIN_LINE_TIMEOUT_MS (2500)
//   BRAIN_CONCURRENCY (2)  BRAIN_PULL_MODEL (1: pull the model on start)

const http = require("node:http");
const memory = require("./memory");
const prompts = require("./prompts");
const filter = require("./filter");

const PORT = Number(process.env.BRAIN_PORT) || 26010;
const OLLAMA = String(process.env.BRAIN_OLLAMA_URL || process.env.OLLAMA_URL || "http://playerbots-ollama:11434").replace(/\/+$/, "");
// Decisions (jobs, corp strategy, personas) and chat can use different models.
const MODEL = process.env.BRAIN_MODEL || "qwen2.5:14b";
const CHAT_MODEL = process.env.BRAIN_CHAT_MODEL || MODEL;
// A 27B chat model may need loading back in after decisions ran on another
// model, so a line may take several seconds.
const LINE_TIMEOUT_MS = Number(process.env.BRAIN_LINE_TIMEOUT_MS) || 8_000;
// Job picks are batched every few minutes so the GPU does not swap models
// back and forth for every snapshot.
const JOB_DECISION_MS = Number(process.env.BRAIN_JOB_DECISION_MS) || 180_000;
const DECISION_TIMEOUT_MS = Number(process.env.BRAIN_DECISION_TIMEOUT_MS) || 30_000;
// The model leaves the GPU after this long without requests.
const KEEP_ALIVE = process.env.BRAIN_KEEP_ALIVE || "10m";
// Models that, when loaded on the shared GPU, make the bots go quiet.
const PAUSE_WHEN_LOADED = String(process.env.BRAIN_PAUSE_WHEN_LOADED || "gemma4").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
const CORP_STRATEGY_MS = 15 * 60_000;
const BANTER_MS = 20 * 60_000;
const GANG_CALL_MS = 30_000;
const DECISION_BATCH = 20;
const PRIORITY_IDS = ["economy", "logistics", "planetary", "security", "patrols", "wars", "sovereignty", "stations", "ships"];
const WORK_KINDS = ["mining", "industry", "trade", "planetary", "combat"];
const CONCURRENCY = Math.max(1, Number(process.env.BRAIN_CONCURRENCY) || 2);
// Open WebUI's built-in Ollama proxy (OLLAMA_URL=http://host:3000/ollama)
// needs an Open WebUI API key; a bare Ollama needs none.
const API_KEY = String(process.env.BRAIN_OLLAMA_API_KEY || "").trim();
const HEADERS = { "content-type": "application/json", ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}) };

const state = {
  modelReady: false, pulling: false, lastSnapshot: null, served: 0, failed: 0,
  paused: false, pausedBy: null, pending: [], thinking: false,
  lastCorpStrategyAt: 0, lastJobsAt: 0, lastBanterBySystem: new Map(), lastGangCall: new Map(), decided: 0,
  manualPause: false, recentLines: [], recentDecisions: [], filtered: 0, personasPending: new Set(),
};

function remember(list, entry, limit = 40) {
  list.push({ at: new Date().toISOString(), ...entry });
  if (list.length > limit) list.splice(0, list.length - limit);
}

function isPaused() {
  return state.manualPause || state.paused;
}

const KIND_PROMPTS = {
  aid: "You were just attacked. Call your corporation mates in for help, naming the system.",
  taunt: "You were just attacked by {attacker}. Talk back to them: short, cocky, EVE Online local-chat style.",
  intruder: "{attacker} entered your corporation's space. Warn them off or call the hunt, EVE Online style.",
  reply: "{attacker} just said in local: \"{heard}\". Answer them in character, briefly.",
};

function prompt(event) {
  const c = event.context || {};
  const persona = event.persona || {};
  const task = (KIND_PROMPTS[event.kind] || KIND_PROMPTS.taunt).replace(/\{(\w+)\}/g, (_, k) => String(c[k] ?? ""));
  return [
    `You are ${persona.name || c.name || "a capsuleer"}, an EVE Online pilot (${persona.specialty || c.specialty || "pilot"}) in ${c.corp || "a corporation"}, in system ${c.system || "unknown"}.`,
    c.job ? `You were busy with: ${c.job}.` : "",
    task,
    "Reply with ONE line of local chat, under 120 characters. No quotes, no emojis, no hashtags, no slurs.",
  ].filter(Boolean).join("\n");
}

async function ollama(path, body, timeoutMs) {
  const response = await fetch(`${OLLAMA}${path}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`ollama ${response.status}`);
  return response.json();
}

function clean(text) {
  const line = String(text || "").split("\n").map((part) => part.trim()).find(Boolean) || "";
  return line.replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, " ").slice(0, 160);
}

// What the bot knows about the player it is talking to.
function memoryFor(event) {
  const c = event.context || {};
  const playerID = Number(c.playerID || event.playerID) || 0;
  return {
    persona: memory.persona(event.characterID),
    relation: playerID ? memory.relation(event.characterID, playerID, c.allied === true) : (c.allied ? { kind: "ally" } : null),
    conversation: playerID ? memory.conversation(event.characterID, playerID) : [],
    intel: event.persona && event.persona.corporationID ? memory.corpIntel(event.persona.corporationID, 3) : [],
  };
}

async function writeLine(event) {
  ensurePersona(event);
  const result = await ollama("/api/generate", {
    model: CHAT_MODEL,
    prompt: prompts.chatPrompt(event, memoryFor(event)),
    stream: false,
    options: { num_predict: 64, temperature: 0.95, top_p: 0.9 },
    keep_alive: KEEP_ALIVE,
  }, LINE_TIMEOUT_MS);
  const text = clean(result && result.response);
  if (!text) return "";
  if (!filter.allowed(text)) {
    state.filtered += 1;
    return "";
  }
  const c = event.context || {};
  const playerID = Number(c.playerID) || 0;
  if (playerID) {
    if (c.heard) memory.said(event.characterID, playerID, c.attacker || "them", c.heard);
    memory.said(event.characterID, playerID, "you", text);
  }
  remember(state.recentLines, { characterID: event.characterID, name: (event.persona || {}).name, kind: event.kind, text });
  return text;
}

// A personality for each bot, made once by the decision model and kept.
function ensurePersona(event) {
  const id = Number(event.characterID) || 0;
  if (!id || memory.persona(id) || state.personasPending.has(id)) return;
  state.personasPending.add(id);
  askJSON(prompts.personaPrompt(event.persona || {}), 80)
    .then((answer) => { if (answer && answer.temper) memory.setPersona(id, answer); })
    .catch(() => {})
    .finally(() => state.personasPending.delete(id));
}

// Game events the server reports: they feed memory and the threat rules.
function learn(events) {
  for (const event of events) {
    if (event.type === "attacked" && event.attackerCharacterID) memory.attacked(event.characterID, event.attackerCharacterID, event.attackerName);
    if (event.type === "loss" && event.killerCharacterID) memory.killedBy(event.characterID, event.killerCharacterID, event.killerName);
    if (event.type === "kill" && event.victimCharacterID) memory.killed(event.characterID, event.victimCharacterID, event.victimName);
    if (event.type === "sighting" && event.corporationID) memory.sighting(event.corporationID, event.playerCharacterID, event.playerName, event.systemID);
  }
}

// Run at most CONCURRENCY generations at once.
const LINE_BUDGET_MS = Number(process.env.BRAIN_LINE_BUDGET_MS) || 6_000;
const lineJobs = new Map(); // eventID -> promise
const finishedLines = []; // { eventID, text, at }
let linesRunning = 0;
const lineWaiters = [];
async function lineSlot() {
  if (linesRunning < CONCURRENCY) { linesRunning += 1; return; }
  await new Promise((resolve) => lineWaiters.push(resolve));
  linesRunning += 1;
}
function releaseLineSlot() {
  linesRunning -= 1;
  const next = lineWaiters.shift();
  if (next) next();
}
function startLine(event) {
  if (lineJobs.has(event.id)) return;
  const job = (async () => {
    await lineSlot();
    try {
      const text = await writeLine(event);
      if (text) finishedLines.push({ eventID: event.id, text, at: Date.now() });
    } catch (_) { state.failed += 1; } finally { releaseLineSlot(); lineJobs.delete(event.id); }
  })();
  lineJobs.set(event.id, job);
}

async function mapLimited(items, worker) {
  const out = [];
  let index = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      try { out.push(await worker(item)); } catch (_) { state.failed += 1; }
    }
  });
  await Promise.all(runners);
  return out.filter(Boolean);
}

// Deterministic decisions: who helps whom, who leaves.
function decide(events, snapshot) {
  const commands = [];
  if (!snapshot || !Array.isArray(snapshot.bots)) return commands;
  for (const event of events) {
    if (event.type !== "attacked" || !event.attackerCharacterID) continue;
    const victim = snapshot.bots.find((bot) => bot.characterID === event.characterID);
    const corp = victim ? victim.corporationID : 0;
    const helpers = snapshot.bots.filter((bot) => bot.characterID !== event.characterID && bot.corporationID === corp &&
      bot.systemID === event.systemID && bot.inSpace && ["security", "piracy"].includes(bot.specialty)).slice(0, 4);
    for (const helper of helpers) commands.push({ type: "engage", characterID: helper.characterID, targetCharacterID: event.attackerCharacterID });
  }
  return commands;
}

// ---------------------------------------------------------------- thinking

// Ask the model for JSON; null when it cannot answer in time or well.
async function askJSON(promptText, maxTokens) {
  if (isPaused()) return null;
  const result = await ollama("/api/generate", {
    model: MODEL, prompt: promptText, stream: false, format: "json",
    options: { num_predict: maxTokens, temperature: 0.4 }, keep_alive: KEEP_ALIVE,
  }, DECISION_TIMEOUT_MS);
  try { return JSON.parse(String(result && result.response || "")); } catch (_) { return null; }
}

// The next job for idle bots near players.
async function chooseJobs(snapshot) {
  const idle = (snapshot.bots || []).filter((bot) => bot.idle).slice(0, DECISION_BATCH * 3);
  for (let index = 0; index < idle.length; index += DECISION_BATCH) {
    const batch = idle.slice(index, index + DECISION_BATCH);
    const players = (snapshot.players || []).map((p) => `player ${p.characterID} in system ${p.systemID}`).join("; ");
    const answer = await askJSON([
      "You direct EVE Online pilots so they behave like real players. Real players are nearby: " + (players || "none") + ".",
      `For each pilot pick its next job from: ${WORK_KINDS.join(", ")}. Respect each pilot's specialty most of the time, but vary work like a real corporation would.`,
      "Pilots: " + JSON.stringify(batch.map((b) => ({ id: b.characterID, specialty: b.specialty, system: b.systemID, inSpace: b.inSpace }))),
      'Answer JSON only: {"jobs":[{"id":123,"kind":"mining"}]}',
    ].join("\n"), 400);
    for (const job of (answer && answer.jobs) || []) {
      if (WORK_KINDS.includes(String(job.kind))) {
        state.pending.push({ type: "assign", characterID: Number(job.id), kind: String(job.kind) });
        remember(state.recentDecisions, { type: "assign", characterID: Number(job.id), kind: String(job.kind) });
      }
    }
    state.decided += batch.length;
  }
}

// Each bot corporation's priorities, every 15 minutes.
async function corpStrategy(snapshot) {
  const corporations = (snapshot.corporations || []).slice(0, 200);
  for (let index = 0; index < corporations.length; index += 25) {
    const batch = corporations.slice(index, index + 25);
    const answer = await askJSON([
      "You run EVE Online corporations like player CEOs. For each corporation choose 2 to 4 priorities, most important first.",
      `Priorities: ${PRIORITY_IDS.join(", ")}. A corporation under attack (hostile: true) should weigh security and patrols.`,
      "You may also declare war on a rival corporation (warOn: its id, from this list or the players' corporations) when it competes for space or trade or keeps killing your pilots, and say whether your capital ships should join fights near players (capitals: true or false). Leave them out when unsure.",
      "Corporations: " + JSON.stringify(batch),
      "Player corporations nearby: " + JSON.stringify([...new Set((snapshot.players || []).map((p) => p.corporationID))].slice(0, 30)),
      'Answer JSON only: {"corporations":[{"id":123,"priorities":["economy","security"],"warOn":456,"capitals":false}]}',
    ].join("\n"), 700);
    for (const corp of (answer && answer.corporations) || []) {
      if (Number(corp.warOn) > 0) {
        state.pending.push({ type: "declare-war", corporationID: Number(corp.id), targetCorporationID: Number(corp.warOn) });
        remember(state.recentDecisions, { type: "declare-war", corporationID: Number(corp.id), priorityIDs: [`war on ${corp.warOn}`] });
      }
      if (typeof corp.capitals === "boolean") {
        state.pending.push({ type: "capital-commit", corporationID: Number(corp.id), commit: corp.capitals });
      }
      const ids = (corp.priorities || []).map(String).filter((id) => PRIORITY_IDS.includes(id)).slice(0, 4);
      if (ids.length) {
        state.pending.push({ type: "corp-priorities", corporationID: Number(corp.id), priorityIDs: ids });
        remember(state.recentDecisions, { type: "corp-priorities", corporationID: Number(corp.id), priorityIDs: ids });
      }
    }
  }
}

// Gangs fighting near players: the brain may call the primary or a retreat.
async function gangCalls(snapshot) {
  for (const gang of (snapshot.gangs || []).slice(0, 6)) {
    if (!gang.enemies || !gang.enemies.length) continue;
    if (Date.now() - Number(state.lastGangCall.get(gang.id) || 0) < GANG_CALL_MS) continue;
    state.lastGangCall.set(gang.id, Date.now());
    const answer = await askJSON([
      "You are the fleet commander of a small EVE Online gang fighting players.",
      `Gang: ${JSON.stringify({ purpose: gang.purpose, members: gang.members, tank: gang.tank, losses: gang.losses, primary: gang.primary })}.`,
      `Enemies on grid: ${JSON.stringify(gang.enemies)}.`,
      "Pick the primary (an enemy entityID) and say whether to retreat (true only when losing badly).",
      'Answer JSON only: {"primary":123,"retreat":false}',
    ].join("\n"), 120);
    if (!answer) continue;
    if (Number(answer.primary) > 0 && gang.enemies.some((enemy) => enemy.entityID === Number(answer.primary))) {
      state.pending.push({ type: "gang-primary", gangID: gang.id, targetEntityID: Number(answer.primary) });
      remember(state.recentDecisions, { type: "gang-primary", corporationID: gang.corporationID, priorityIDs: [`gang ${gang.id} primary ${answer.primary}`] });
    }
    if (answer.retreat === true) {
      state.pending.push({ type: "gang-retreat", gangID: gang.id, retreat: true });
      remember(state.recentDecisions, { type: "gang-retreat", corporationID: gang.corporationID, priorityIDs: [`gang ${gang.id} retreat`] });
    }
  }
}

// A short exchange between two bots where players can hear it.
async function banter(snapshot) {
  const playerSystems = new Set((snapshot.players || []).map((p) => p.systemID));
  const bySystem = new Map();
  for (const bot of snapshot.bots || []) {
    if (!playerSystems.has(bot.systemID)) continue;
    if (!bySystem.has(bot.systemID)) bySystem.set(bot.systemID, []);
    bySystem.get(bot.systemID).push(bot);
  }
  for (const [systemID, bots] of bySystem) {
    if (bots.length < 2 || Date.now() - Number(state.lastBanterBySystem.get(systemID) || 0) < BANTER_MS) continue;
    state.lastBanterBySystem.set(systemID, Date.now());
    const [a, b] = bots.sort(() => Math.random() - 0.5);
    const answer = await askJSON([
      `Two EVE Online pilots chat in local. ${a.name} (${a.specialty}, doing ${a.job ? a.job.kind : "nothing"}) and ${b.name} (${b.specialty}, doing ${b.job ? b.job.kind : "nothing"}).`,
      "Write a two-line exchange, casual player banter, under 100 characters each, no slurs.",
      'Answer JSON only: {"first":"...","second":"..."}',
    ].join("\n"), 120);
    for (const [who, text] of [[a, answer && answer.first], [b, answer && answer.second]]) {
      const line = clean(text);
      if (!line || !filter.allowed(line)) continue;
      state.pending.push({ type: "say", characterID: who.characterID, text: line });
      remember(state.recentLines, { characterID: who.characterID, name: who.name, kind: "banter", text: line });
    }
  }
}

async function think(snapshot) {
  if (state.thinking || isPaused() || !state.modelReady || !snapshot) return;
  state.thinking = true;
  try {
    if (Date.now() - state.lastJobsAt >= JOB_DECISION_MS) {
      state.lastJobsAt = Date.now();
      await chooseJobs(snapshot);
    }
    if (Date.now() - state.lastCorpStrategyAt >= CORP_STRATEGY_MS) {
      state.lastCorpStrategyAt = Date.now();
      await corpStrategy(snapshot);
    }
    await gangCalls(snapshot);
    await banter(snapshot);
  } catch (error) {
    state.failed += 1;
  } finally {
    state.thinking = false;
  }
  if (state.pending.length > 2_000) state.pending.splice(0, state.pending.length - 2_000);
}

// Go quiet while another model (gemma4 by default) is loaded on the GPU.
async function checkPause() {
  try {
    const loaded = await fetch(`${OLLAMA}/api/ps`, { headers: HEADERS, signal: AbortSignal.timeout(5_000) }).then((r) => r.json());
    const names = (loaded.models || []).map((m) => String(m.name || m.model || "").toLowerCase());
    const by = names.find((name) => PAUSE_WHEN_LOADED.some((word) => name.startsWith(word)));
    state.paused = Boolean(by);
    state.pausedBy = by || null;
  } catch (_) {
    // An unreachable server is not a reason to stop: lines just time out.
  }
}

async function handleEvents(body) {
  const events = Array.isArray(body && body.events) ? body.events.slice(0, 64) : [];
  learn(events);
  if (body && body.snapshot) {
    state.lastSnapshot = body.snapshot;
    think(body.snapshot).catch(() => {});
  }
  // Lines are written in the background, CONCURRENCY at a time. A request
  // waits up to LINE_BUDGET_MS for its own; lines that take longer are sent
  // with the next request (the server polls while it waits for one).
  if (state.modelReady && !isPaused()) {
    for (const event of events.filter((item) => item.type === "line")) startLine(event);
  }
  const own = events.filter((item) => item.type === "line").map((item) => lineJobs.get(item.id)).filter(Boolean);
  if (own.length) await Promise.race([Promise.allSettled(own), new Promise((resolve) => setTimeout(resolve, LINE_BUDGET_MS))]);
  const lines = finishedLines.splice(0).filter((line) => Date.now() - line.at < 60_000).map(({ eventID, text }) => ({ eventID, text }));
  state.served += lines.length;
  const commands = [...decide(events, state.lastSnapshot), ...state.pending.splice(0, 400)];
  return { lines, commands, brain: { online: state.modelReady && !isPaused(), pausedBy: state.manualPause ? "dashboard" : state.pausedBy } };
}

// The dashboard's view of the brain.
function overview() {
  return {
    model: MODEL, chatModel: CHAT_MODEL, ollama: OLLAMA, modelReady: state.modelReady,
    online: state.modelReady && !isPaused(), paused: isPaused(), pausedBy: state.manualPause ? "dashboard" : state.pausedBy,
    served: state.served, decided: state.decided, filtered: state.filtered, failed: state.failed, pending: state.pending.length,
    memory: memory.stats(), memoryFile: memory.FILE,
    recentLines: state.recentLines.slice(-25).reverse(),
    recentDecisions: state.recentDecisions.slice(-25).reverse(),
    grudges: memory.topGrudges(20),
  };
}


async function ensureModel() {
  if (state.pulling) return;
  state.pulling = true;
  try {
    const tags = await fetch(`${OLLAMA}/api/tags`, { headers: HEADERS, signal: AbortSignal.timeout(5_000) }).then((r) => r.json());
    for (const name of [...new Set([MODEL, CHAT_MODEL])]) {
      const have = (tags.models || []).some((m) => String(m.name || "").startsWith(name));
      if (!have && process.env.BRAIN_PULL_MODEL !== "0") {
        console.log(`[brain] pulling ${name} ...`);
        await ollama("/api/pull", { name, stream: false }, 60 * 60_000);
      }
    }
    // Warm the model so the first line is fast.
    await ollama("/api/generate", { model: MODEL, prompt: "o7", stream: false, options: { num_predict: 1 }, keep_alive: KEEP_ALIVE }, 300_000);
    state.modelReady = true;
    console.log(`[brain] model ${MODEL} ready`);
  } catch (error) {
    console.log(`[brain] model not ready yet: ${error.message}; retrying in 30 s`);
    setTimeout(() => { state.pulling = false; ensureModel(); }, 30_000).unref();
    return;
  }
  state.pulling = false;
}

const server = http.createServer((request, response) => {
  const send = (status, payload) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  };
  if (request.method === "GET" && request.url === "/health") {
    return send(200, { ok: true, model: MODEL, ollama: OLLAMA, modelReady: state.modelReady, paused: state.paused, pausedBy: state.pausedBy,
      served: state.served, decided: state.decided, pending: state.pending.length, failed: state.failed });
  }
  if (request.method === "GET" && request.url === "/v1/overview") return send(200, overview());
  if (request.method === "POST" && request.url === "/v1/pause") {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      try { state.manualPause = JSON.parse(raw || "{}").paused === true; } catch (_) { /* keep */ }
      send(200, { paused: isPaused(), manualPause: state.manualPause });
    });
    return undefined;
  }
  if (request.method === "POST" && request.url === "/v1/events") {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; if (raw.length > 2_000_000) request.destroy(); });
    request.on("end", async () => {
      try {
        send(200, await handleEvents(JSON.parse(raw || "{}")));
      } catch (error) {
        send(400, { error: String(error.message || error).slice(0, 200) });
      }
    });
    return undefined;
  }
  return send(404, { error: "not found" });
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => console.log(`[brain] listening on ${PORT}, model ${MODEL} at ${OLLAMA}`));
  memory.load();
  setInterval(() => memory.save(), 30_000).unref();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { memory.save(true); process.exit(0); });
  ensureModel();
  checkPause();
  setInterval(checkPause, 30_000).unref();
}

module.exports = { prompt, clean, decide, handleEvents, checkPause, chooseJobs, corpStrategy, banter, overview, learn, memoryFor, state };
