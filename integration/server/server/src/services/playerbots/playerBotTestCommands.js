"use strict";

// In-game test commands (staff only): /playerbots test <diag|say|spawn|clear>
//
//   diag            what the bots in your system are doing and why: presence,
//                   simulation, jobs, the reaction loop, chat and brain state
//   say             the nearest bot speaks in local (tests the chat path)
//   spawn <role>    a bot of that role is outfitted (GM, charged ISK),
//                   brought to you and attacks you. Roles: brawler, sniper,
//                   kiter, tackle, drone, logi (a logistics pilot and a
//                   corpmate to repair), miner (a miner at your position)
//   doctrine [role] what the doctrine list produced (security, piracy, logistics)
//   clear           stop the test bots' fights and send them home

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  catalog: lazy("./playerBotFitCatalogRuntime"),
  gm: lazy("./playerBotGmOutfitRuntime"),
  fidelity: lazy("./playerBotFidelityRuntime"),
  fightBack: lazy("./playerBotFightBackRuntime"),
  chat: lazy("./playerBotChatRuntime"),
  bridge: lazy("./playerBotBrainBridge"),
  loop: lazy("./playerBotReactionLoop"),
  characters: lazy("../character/characterState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  fitting: lazy("../fitting/liveFittingState"),
  transport: lazy("../chat/commands/transport"),
};

const ROLES = ["brawler", "sniper", "kiter", "tackle", "drone", "logi", "miner"];
const pending = new Map(); // botID -> { role, playerID, until, attack }
let poller = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || "");
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

function playerSystem(session) {
  return positive(session && (session.solarsystemid2 || session.solarsystemid));
}

// ------------------------------------------------------------------ diag
function diag(session) {
  const systemID = playerSystem(session);
  const lines = [`Playerbots test diag, system ${systemID || "?"}:`];
  let simulated = null;
  try { simulated = deps.fidelity().shouldSimulate(systemID, {}); } catch (error) { simulated = `error ${error.message}`; }
  lines.push(`- this system simulated (no live bots): ${simulated}`);
  const here = [];
  for (const bot of roster()) {
    const record = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
    if (positive(record.solarSystemID) !== systemID) continue;
    here.push({ bot, record });
  }
  lines.push(`- bots whose character is in this system: ${here.length}`);
  const counts = { session: 0, inSpace: 0, docked: 0, simulated: 0, noJob: 0 };
  const jobs = {};
  for (const { bot } of here) {
    let presence = null;
    try { presence = deps.space().getBotPresenceInfo(bot); } catch (_) { presence = null; }
    if (presence && presence.connected) counts.session += 1;
    if (presence && presence.inSpace) counts.inSpace += 1; else counts.docked += 1;
    const job = deps.operations().getOperation(bot.characterID);
    if (!job || !["active", "holding"].includes(job.status)) { counts.noJob += 1; continue; }
    if (String(job.stage || "").startsWith("sim-")) counts.simulated += 1;
    const key = `${job.kind}/${job.stage || "?"}`;
    jobs[key] = (jobs[key] || 0) + 1;
  }
  lines.push(`- connected ${counts.session}, in space ${counts.inSpace}, docked ${counts.docked}, simulated jobs ${counts.simulated}, no job ${counts.noJob}`);
  lines.push(`- jobs: ${Object.entries(jobs).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  try {
    const loop = deps.loop().status();
    lines.push(`- reaction loop: ${loop.running ? "running" : "NOT running"}, ticks ${loop.ticks}, last error ${loop.lastError || "none"}`);
  } catch (error) { lines.push(`- reaction loop: missing (${error.message})`); }
  try {
    const status = deps.bridge().status();
    lines.push(`- brain: configured ${status.enabled}, online ${status.online}, paused ${status.paused}, listening ${status.listening}, heard ${status.heard || 0} local line(s), sent ${status.sent || 0} event(s), last error ${status.lastError || "none"}`);
  } catch (error) { lines.push(`- brain bridge: error ${error.message}`); }
  try {
    const recent = deps.chat()._testing.recent.slice(-4);
    lines.push(`- last bot lines: ${recent.length ? recent.map((entry) => `${entry.ok ? "ok" : "FAILED"} ${entry.kind} ${entry.name}${entry.error ? ` (${entry.error})` : ""}`).join("; ") : "none yet"}`);
  } catch (_) { /* older chat runtime */ }
  return lines.join("\n");
}

// ------------------------------------------------------------------- say
function nearestBot(session, filter = () => true) {
  const systemID = playerSystem(session);
  for (const bot of roster()) {
    const record = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
    if (positive(record.solarSystemID) === systemID && filter(bot)) return bot;
  }
  return null;
}

async function say(session) {
  const bot = nearestBot(session);
  if (!bot) return "No bot is in this system.";
  const line = await deps.chat()._testing.sayNow(bot, "reply", { attacker: session.characterName || "you", heard: "test" });
  return line.ok ? `${bot.characterName} said: ${line.text}` : `${bot.characterName} could not speak: ${line.error}`;
}

// ----------------------------------------------------------------- spawn
// A catalog fit whose modules make the wanted role.
function fitForRole(role) {
  const catalog = deps.catalog();
  const roleFits = {
    brawler: (names) => /Blaster|Pulse Laser|AutoCannon|Autocannon/.test(names) && !/Warp Scrambler|Stasis Webifier/.test(names),
    sniper: (names) => /Railgun|Beam Laser|Artillery/.test(names) && !/Microwarpdrive|MicroWarpdrive/.test(names),
    kiter: (names) => /Microwarpdrive|MicroWarpdrive/.test(names) && /AutoCannon|Autocannon|Launcher/.test(names),
    tackle: (names) => /Warp Scrambler|Warp Disruptor|Stasis Webifier/.test(names),
    drone: (names, rung) => rung.weapons === 0 && rung.droneTypeIDs.length >= 4,
    logi: (names) => /Remote (Armor Repairer|Shield Booster)/.test(names),
    miner: (names) => /Miner|Mining Laser/.test(names),
  };
  const groups = {
    brawler: ["Assault Frigate", "Heavy Assault Cruiser", "Cruiser", "Destroyer"],
    sniper: ["Cruiser", "Combat Battlecruiser", "Attack Battlecruiser", "Destroyer"],
    kiter: ["Assault Frigate", "Heavy Assault Cruiser", "Cruiser", "Frigate"],
    tackle: ["Interceptor", "Frigate", "Assault Frigate", "Interdictor"],
    drone: ["Cruiser", "Heavy Assault Cruiser", "Battleship"],
    logi: ["Logistics", "Logistics Frigate"],
    miner: ["Mining Barge", "Exhumer"],
  }[role];
  const index = catalog._testing.index();
  const asRole = role === "miner" ? "mining" : role === "logi" ? "trade" : "security";
  for (const group of groups) {
    for (const entry of (index.get(group) || []).slice(0, 80)) {
      const rung = catalog._testing.rungFor(entry.index, 3, asRole);
      if (!rung) continue;
      const names = rung.moduleTypeIDs.map(typeName).join("|");
      if (roleFits[role](names, rung) && [...rung.moduleTypeIDs, ...rung.droneTypeIDs].every((id) => / II?$/.test(typeName(id)))) return rung;
    }
  }
  return null;
}

function pickBot(session, specialties, corporationID = 0) {
  const playerCorp = positive(session.corporationID || session.corpid);
  const candidates = roster().filter((bot) => specialties.includes(bot.specialty) &&
    positive(bot.corporationID) !== playerCorp && (!corporationID || positive(bot.corporationID) === corporationID) &&
    !pending.has(positive(bot.characterID)) && positive((deps.characters().getCharacterRecord(positive(bot.characterID)) || {}).stationID));
  return candidates[Math.floor(Math.random() * Math.min(candidates.length, 50))] || null;
}

async function outfitForTest(bot, role, rung) {
  const record = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
  try { deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
  const fitRole = role === "miner" ? "mining" : "security";
  const result = await deps.gm().outfit(bot, { role: fitRole, rung, stationID: positive(record.stationID), catalog: false });
  return result;
}

async function spawn(session, role, chatHub, options) {
  if (!ROLES.includes(role)) return `Roles: ${ROLES.join(", ")}.`;
  if (!session || !session._space) return "Undock first: test bots come to you in space.";
  const rung = fitForRole(role);
  if (!rung) return `No catalog fit found for ${role}.`;
  const bot = pickBot(session, role === "miner" ? ["mining"] : ["security", "piracy"]);
  if (!bot) return "No idle docked bot found to use.";
  const result = await outfitForTest(bot, role, rung);
  if (!result || !result.success) return `Outfitting ${bot.characterName} failed: ${result && result.message}`;
  pending.set(positive(bot.characterID), { role, playerID: positive(session.characterID), until: Date.now() + 10 * 60_000,
    attack: role !== "miner" && role !== "logi", hullTypeID: positive(rung.hullTypeID), chatHub, options });
  let partner = null;
  if (role === "logi") {
    // A corpmate in a brawler for the logistics pilot to repair.
    const buddyFit = fitForRole("brawler");
    partner = buddyFit && pickBot(session, ["security", "piracy"], positive(bot.corporationID));
    if (partner) {
      const buddy = await outfitForTest(partner, "brawler", buddyFit);
      if (buddy && buddy.success) pending.set(positive(partner.characterID), { role: "logi-buddy", playerID: positive(session.characterID),
        until: Date.now() + 10 * 60_000, attack: true, hullTypeID: positive(buddyFit.hullTypeID), chatHub, options });
    }
  }
  startPoller();
  return `${bot.characterName} is being outfitted as ${role} in a ${rung.name}${partner ? `, with ${partner.characterName} as the corpmate to repair (attack that one)` : ""}. It comes to you once boarded (up to 10 minutes).`;
}

// Once a test bot has boarded its fit: undock, bring it to the player, fight.
function startPoller() {
  if (poller) return;
  poller = setInterval(() => {
    for (const [botID, test] of pending) {
      if (Date.now() > test.until) { pending.delete(botID); continue; }
      const bot = deps.bots().getBotByCharacterID(botID);
      const record = deps.characters().getCharacterRecord(botID) || {};
      if (!bot || positive(record.shipTypeID) !== test.hullTypeID) continue;
      const job = deps.operations().getOperation(botID);
      if (job && ["active", "holding"].includes(job.status) && job.kind === "upgrade") continue;
      const state = deps.space().getSpaceState(bot);
      if (!state.inSpace) {
        try { deps.space().undock(bot, { allowOverCapacityDeparture: true }); } catch (_) { /* retried */ }
        continue;
      }
      const playerSession = require("../chat/sessionRegistry").findSessionByCharacterID(test.playerID);
      if (!playerSession || !playerSession._space) continue;
      if (!test.brought) {
        try { deps.transport().handleTransportCommand(playerSession, `${botID} me`, test.chatHub, test.options || {}); } catch (_) { /* retried */ }
        test.brought = true;
        continue;
      }
      if (test.attack) {
        const scene = require("../../space/runtime").getSceneForSession(playerSession);
        const ship = scene && scene.getShipEntityForSession(playerSession);
        if (ship) deps.fightBack().engage(bot, positive(ship.itemID), { force: true });
      } else if (test.role === "logi") {
        try { require("./playerBotCombatStepRuntime").step(bot, positive((deps.space().getActorSpace(bot) || {}).entity?.itemID), { force: true }); } catch (_) { /* repair step */ }
      }
    }
    if (!pending.size) { clearInterval(poller); poller = null; }
  }, 4_000);
  if (poller.unref) poller.unref();
}

function clear() {
  const count = pending.size;
  for (const botID of pending.keys()) {
    const bot = deps.bots().getBotByCharacterID(botID);
    try { if (bot) deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
  }
  pending.clear();
  return `Stopped ${count} test bot(s); they go back to work.`;
}

// What the doctrine list actually produced from the catalog, per tier and family.
function doctrine(role) {
  if (!["security", "piracy", "logistics"].includes(role)) return "Doctrine roles: security, piracy, logistics.";
  const table = deps.catalog().doctrine(role);
  const lines = [`${role} doctrine:`];
  table.forEach((row, index) => {
    const entries = Object.values(row);
    lines.push(`T${index + 1}: ${entries.length ? entries.map((rung) => {
      const cost = (() => { try { return Math.round(deps.gm().costOf(rung) / 1e6); } catch (_) { return "?"; } })();
      const ammo = rung.fitCargoPlan.map((entry) => typeName(entry.typeID)).filter(Boolean).slice(0, 3).join("/");
      return `${rung.family} ${rung.name.split(" (")[0]} ~${cost}M${ammo ? ` [${ammo}]` : ""}`;
    }).join("; ") : "NONE (hole: bots use another family or stay)"}`);
  });
  return lines.join("\n");
}

async function handle(session, argumentText, chatHub, options) {
  const [sub, ...rest] = String(argumentText || "").trim().split(/\s+/);
  if (sub === "diag") return diag(session);
  if (sub === "say") return say(session);
  if (sub === "spawn") return spawn(session, String(rest[0] || "").toLowerCase(), chatHub, options);
  if (sub === "clear") return clear();
  if (sub === "doctrine") return doctrine(String(rest[0] || "security").toLowerCase());
  return "Usage: /playerbots test <diag | say | doctrine [security|piracy|logistics] | spawn <brawler|sniper|kiter|tackle|drone|logi|miner> | clear>";
}

module.exports = { handle, _testing: { fitForRole, pending, deps } };
