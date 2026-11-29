"use strict";

// A steady 4-second beat for everything that must react like a player,
// independent of the director's batches: intruder and grudge scans, kill and
// loss chat (killmail polling), and the brain bridge with its chat listener.
// Before this, all of it rode on director think steps and could go quiet.

const BEAT_MS = 4_000;
const FIRST_BEAT_MS = 30_000;
const state = { running: false, ticks: 0, lastError: null, timer: null };

function beat() {
  state.ticks += 1;
  const now = Date.now();
  try { require("./playerBotBrainBridge").start(); } catch (error) { state.lastError = `bridge: ${error.message}`; }
  try { require("./playerBotFightBackRuntime").scanIntruders(now); } catch (error) { state.lastError = `scan: ${error.message}`; }
  try { require("./playerBotBrainBridge").pollKillmails(now); } catch (error) { state.lastError = `killmails: ${error.message}`; }
}

function install() {
  if (state.timer) return;
  const kick = setTimeout(() => {
    state.running = true;
    state.timer = setInterval(beat, BEAT_MS);
    if (state.timer.unref) state.timer.unref();
    beat();
  }, FIRST_BEAT_MS);
  if (kick.unref) kick.unref();
  state.timer = kick;
}

function status() {
  return { running: state.running, ticks: state.ticks, lastError: state.lastError };
}

module.exports = { install, status, _testing: { beat, state } };
