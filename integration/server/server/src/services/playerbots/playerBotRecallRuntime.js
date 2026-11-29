"use strict";

// Recall all bots (dashboard Settings, or /playerbots recall): a one-time
// clean start for testing. Every bot's job stops, failure cooldowns and
// "no work" waits are forgotten, the bots' own fleets and gangs break up, and
// every bot is teleported, docked, to its corporation's headquarters (or its
// own home station when the corporation has none). Ships, cargo (it travels
// in the ship), skills, wallets, standings, grudges, hunts, wars, industry
// jobs, market orders and planetary colonies are kept. The director then
// assigns work fresh, so fleets and gangs form from headquarters.

const BATCH = 40;
const BATCH_MS = 1_000;
const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  director: lazy("./playerBotDirectorRuntime"),
  fleets: lazy("./playerBotFleetCommandRuntime"),
  gangs: lazy("./playerBotGangRuntime"),
  homeBase: lazy("./playerBotHomeBaseRuntime"),
  characters: lazy("../character/characterState"),
  transitions: lazy("../../space/transitions"),
};

const state = { running: false, total: 0, done: 0, moved: 0, failed: 0, startedAt: 0, finishedAt: 0, lastError: null, timer: null };

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

function destination(bot) {
  try {
    const home = deps.homeBase().getHomeBase(positive(bot.corporationID));
    if (home && positive(home.stationID)) return positive(home.stationID);
  } catch (_) { /* no headquarters */ }
  const record = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
  return positive(record.homeStationID || record.cloneStationID || record.stationID);
}

function recallOne(bot) {
  const id = positive(bot.characterID);
  try { deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
  try { deps.director().clearAssignmentCooldowns(id); } catch (_) { /* nothing to clear */ }
  const stationID = destination(bot);
  if (!stationID) return false;
  const record = deps.characters().getCharacterRecord(id) || {};
  if (positive(record.stationID) === stationID) return true;
  const session = deps.space().getActorSession(bot);
  const result = deps.transitions().jumpSessionToStation(session, stationID);
  if (result && result.success === false) throw new Error(String(result.errorMsg || "dock refused"));
  return true;
}

function start() {
  if (state.running) return status();
  const bots = roster();
  Object.assign(state, { running: true, total: bots.length, done: 0, moved: 0, failed: 0, startedAt: Date.now(), finishedAt: 0, lastError: null });
  try { deps.fleets().disbandAllBotFleets("recall"); } catch (error) { state.lastError = `fleets: ${error.message}`; }
  try { deps.gangs().disbandAll("recall"); } catch (_) { /* no gangs */ }
  let index = 0;
  state.timer = setInterval(() => {
    const slice = bots.slice(index, index + BATCH);
    index += BATCH;
    for (const bot of slice) {
      try { if (recallOne(bot)) state.moved += 1; } catch (error) { state.failed += 1; state.lastError = String(error && error.message || error).slice(0, 160); }
      state.done += 1;
    }
    if (index >= bots.length) {
      clearInterval(state.timer);
      state.timer = null;
      state.running = false;
      state.finishedAt = Date.now();
      try { require("../../utils/logger").info(`[PlayerBots] Recall finished: ${state.moved} of ${state.total} bots home, ${state.failed} failed.`); } catch (_) { /* log */ }
    }
  }, BATCH_MS);
  if (state.timer.unref) state.timer.unref();
  return status();
}

function status() {
  return { running: state.running, total: state.total || roster().length, done: state.done, moved: state.moved, failed: state.failed,
    startedAt: state.startedAt || null, finishedAt: state.finishedAt || null, lastError: state.lastError };
}

module.exports = { start, status, _testing: { destination, recallOne, state, deps } };
