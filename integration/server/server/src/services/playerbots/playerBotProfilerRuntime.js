"use strict";

// Where the game server's main thread spends its time: a CPU profile of the
// main thread for a while, summed by function and by file (self time), and
// written to the server log so PlayerbotsLogs.bat picks it up.
//
// Taken on request (/playerbots test profile [seconds]) and once on its own
// when tick lag stays above the director lag limit for 5 minutes (at most
// every 30 minutes). With a performance folder set, the summary and the raw
// V8 profile are saved there too.

const path = require("path");

const SAMPLE_INTERVAL_US = 5_000;
const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 600;
const AUTO_AFTER_MS = 5 * 60_000;
const AUTO_EVERY_MS = 30 * 60_000;
const CHECK_MS = 15_000;
const TOP = 25;

let running = null;
let lastAutoAt = 0;
let laggingSince = 0;
let timer = null;
let lastSummary = null;

function log(level, message) {
  try { require("../../utils/logger")[level](`[PlayerBots] ${message}`); } catch (_) { /* no logger */ }
}

function shortUrl(url) {
  const text = String(url || "").replace(/^file:\/\//, "");
  if (!text) return "(native)";
  const index = text.indexOf("/src/");
  return index >= 0 ? text.slice(index + 1) : path.basename(text);
}

// Self time per function and per file from a V8 CPU profile.
function summarize(profile, top = TOP) {
  const nodes = Array.isArray(profile && profile.nodes) ? profile.nodes : [];
  const samples = Array.isArray(profile && profile.samples) ? profile.samples : [];
  const deltas = Array.isArray(profile && profile.timeDeltas) ? profile.timeDeltas : [];
  const byNode = new Map(nodes.map((node) => [node.id, node]));
  const selfUs = new Map();
  for (let index = 0; index < samples.length; index += 1) {
    const id = samples[index];
    const delta = Math.max(0, Number(deltas[index + 1] ?? deltas[index]) || 0);
    selfUs.set(id, (selfUs.get(id) || 0) + delta);
  }
  const totalUs = [...selfUs.values()].reduce((sum, value) => sum + value, 0) || 1;
  const byFunction = new Map();
  const byFile = new Map();
  let idleUs = 0;
  let gcUs = 0;
  for (const [id, us] of selfUs) {
    const frame = (byNode.get(id) || {}).callFrame || {};
    const name = String(frame.functionName || "(anonymous)");
    if (name === "(idle)") { idleUs += us; continue; }
    if (name === "(garbage collector)") gcUs += us;
    const file = shortUrl(frame.url);
    const key = `${name} ${file}:${Number(frame.lineNumber) + 1}`;
    byFunction.set(key, (byFunction.get(key) || 0) + us);
    byFile.set(file, (byFile.get(file) || 0) + us);
  }
  // Who causes the work: each sample goes to the nearest playerbots frame on
  // its stack (the bot code that led to it), else the nearest server frame.
  const parentOf = new Map();
  for (const node of nodes) for (const child of node.children || []) parentOf.set(child, node.id);
  const ownerMemo = new Map();
  const frameKey = (frame) => `${String(frame.functionName || "(anonymous)")} ${shortUrl(frame.url)}:${Number(frame.lineNumber) + 1}`;
  const ownerOf = (id) => {
    if (ownerMemo.has(id)) return ownerMemo.get(id);
    let cursor = id;
    let fallback = null;
    let owner = null;
    for (let depth = 0; cursor !== undefined && depth < 200; depth += 1) {
      const frame = (byNode.get(cursor) || {}).callFrame || {};
      const url = String(frame.url || "");
      if (url.includes("/playerbots/")) { owner = frameKey(frame); break; }
      if (!fallback && url.includes("/src/")) fallback = frameKey(frame);
      cursor = parentOf.get(cursor);
    }
    const result = owner || fallback || "(outside server code)";
    ownerMemo.set(id, result);
    return result;
  };
  const byOwner = new Map();
  for (const [id, us] of selfUs) {
    const frame = (byNode.get(id) || {}).callFrame || {};
    if (frame.functionName === "(idle)") continue;
    const owner = ownerOf(id);
    byOwner.set(owner, (byOwner.get(owner) || 0) + us);
  }
  const rank = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, top)
    .map(([key, us]) => ({ key, ms: Math.round(us / 1000), share: Math.round((us / totalUs) * 1000) / 10 }));
  return {
    seconds: Math.round(totalUs / 1e5) / 10,
    busyShare: Math.round(((totalUs - idleUs) / totalUs) * 1000) / 10,
    gcShare: Math.round((gcUs / totalUs) * 1000) / 10,
    functions: rank(byFunction),
    files: rank(byFile),
    owners: rank(byOwner),
  };
}

function writeSummary(summary, reason) {
  lastSummary = { at: new Date().toISOString(), reason, ...summary };
  // Logged as warnings so PlayerbotsLogs.bat keeps them in its errors section.
  log("warn", `Profile (${reason}): ${summary.seconds} s sampled, main thread busy ${summary.busyShare}%, garbage collection ${summary.gcShare}%.`);
  summary.files.slice(0, 15).forEach((row, index) => log("warn", `Profile file #${index + 1}: ${row.share}% ${row.ms} ms ${row.key}`));
  summary.functions.forEach((row, index) => log("warn", `Profile function #${index + 1}: ${row.share}% ${row.ms} ms ${row.key}`));
  (summary.owners || []).forEach((row, index) => log("warn", `Profile caused by #${index + 1}: ${row.share}% ${row.ms} ms ${row.key}`));
}

// Profiles the main thread for `seconds`; resolves with the summary.
function start(seconds = DEFAULT_SECONDS, reason = "requested") {
  if (running) return { started: false, message: "A profile is already running." };
  const duration = Math.max(5, Math.min(MAX_SECONDS, Math.trunc(Number(seconds) || DEFAULT_SECONDS)));
  let inspector;
  try { inspector = require("node:inspector"); } catch (error) { return { started: false, message: `Profiler unavailable: ${error.message}` }; }
  const session = new inspector.Session();
  const post = (method, params = {}) => new Promise((resolve, reject) =>
    session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
  running = (async () => {
    try {
      session.connect();
      await post("Profiler.enable");
      await post("Profiler.setSamplingInterval", { interval: SAMPLE_INTERVAL_US });
      await post("Profiler.start");
      log("info", `Profiling the main thread for ${duration} s (${reason}).`);
      await new Promise((resolve) => { const wait = setTimeout(resolve, duration * 1000); if (wait.unref) wait.unref(); });
      const { profile } = await post("Profiler.stop");
      const summary = summarize(profile);
      writeSummary(summary, reason);
      try { require("./playerBotPerfLogRuntime").saveProfile({ at: new Date().toISOString(), reason, ...summary }, profile); } catch (_) { /* log only */ }
      return summary;
    } catch (error) {
      log("warn", `Profile failed: ${error.message}`);
      return null;
    } finally {
      try { session.disconnect(); } catch (_) { /* closed */ }
      running = null;
    }
  })();
  return { started: true, seconds: duration, message: `Profiling the main thread for ${duration} s; the result goes to the server log (run PlayerbotsLogs.bat after).` };
}

// Once tick lag has stayed above the director lag limit for 5 minutes, take
// one 60 s profile (at most every 30 minutes).
function checkLag() {
  if (running) return;
  let lag = 0;
  let limit = 1000;
  try { lag = Number(require("./playerBotLoadController").getPlayerBotLoadController().getStatus().eventLoopP95Ms) || 0; } catch (_) { return; }
  try { limit = Number(require("./playerBotConfigurationRuntime").getSettings().directorLagLimitMs) || 1000; } catch (_) { limit = 1000; }
  const now = Date.now();
  if (lag <= limit) { laggingSince = 0; return; }
  if (!laggingSince) laggingSince = now;
  if (now - laggingSince < AUTO_AFTER_MS || now - lastAutoAt < AUTO_EVERY_MS) return;
  lastAutoAt = now;
  start(DEFAULT_SECONDS, `tick lag ${Math.round(lag)} ms for 5+ minutes`);
}

function startWatch() {
  if (timer || process.env.EVEJS_PLAYER_BOTS_AUTO_PROFILE === "0") return;
  timer = setInterval(checkLag, CHECK_MS);
  if (timer.unref) timer.unref();
}

function stopWatch() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, startWatch, stopWatch, status: () => ({ running: Boolean(running), last: lastSummary }), _testing: { summarize } };
