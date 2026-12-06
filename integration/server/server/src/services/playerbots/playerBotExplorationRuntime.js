"use strict";

// Exploration: pilots whose job is "exploration" scan down signatures and
// anomalies, hack data and relic sites, and chart wormholes into their
// corporation's wormhole map (served on /v1/map/wormholes and the dashboard's
// World > Wormholes tab).
//
// One trip:
//   1. pick a system within range of the corporation's base that has
//      something to find: wormholes the chart has not seen lately, data and
//      relic sites no bot has hacked recently, or a stale scan;
//   2. travel there (ordinary travel, docking at a station in the system);
//   3. scan: every anomaly is recorded; each signature resolves with a chance
//      set by the pilot's astrometrics skills, the rest stay "unresolved";
//   4. scout: each wormhole found is charted with its type, class, mass and
//      age, and holes into wormhole space are followed a few links deep
//      (EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH, default 2);
//   5. hack: up to three data or relic sites, container by container, with a
//      chance set by Hacking or Archaeology and the site's difficulty; loot
//      comes from EveJS's own container loot tables (containerLootTables);
//   6. bring the loot home and file it in the corporation's Industry hangar
//      (division 3), where invention uses datacores, decryptors and relics.
//
// Everything found is real game state: the sites are live dungeon instances
// and the wormholes are live pairs from the wormhole runtime. Like gathering
// (playerBotGatheringRuntime), the probing, the scouting jumps and the
// hacking minigame are resolved on paper: the bot does not fly probes, jump
// through the holes or play the minigame live. Sites stay open for players;
// a site a bot hacked is left alone by bots for HACK_COOLDOWN_MS.
//
// EVEJS_PLAYER_BOTS_EXPLORATION=0 turns the job's work off (explorers fall
// through to their corporation's other priorities).

const TABLE = "playerBots";
const PATH = "/_exploration";
const CLAIM_MS = 90 * 60_000;
const STEP_MS = 5_000;
const HACK_COOLDOWN_MS = 6 * 60 * 60_000;
const RESCAN_MS = 4 * 60 * 60_000;
const CHART_STALE_MS = 24 * 60 * 60_000;
const COLLAPSED_KEEP_MS = 2 * 60 * 60_000;
const MAX_SYSTEMS_PER_CORP = 300;
const MAX_WORMHOLES_PER_CORP = 400;
const MAX_HACKS_PER_TRIP = 3;
const MAX_HOLES_PER_TRIP = 12;
const SCAN_MINUTES = 10;
const HACK_MINUTES = 4;
const SCOUT_MINUTES = 3;
const CANDIDATE_CACHE_MS = 2 * 60_000;
const HACKABLE_FAMILIES = Object.freeze({ data: "pirate_data_loot", relic: "pirate_relic_loot" });
const PRIVATE_KINDS = new Set(["mission"]);

const SKILL_NAMES = Object.freeze({
  astrometrics: "Astrometrics",
  rangefinding: "Astrometric Rangefinding",
  pinpointing: "Astrometric Pinpointing",
  acquisition: "Astrometric Acquisition",
  hacking: "Hacking",
  archaeology: "Archaeology",
  survey: "Survey",
});

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  worldData: lazy("../../space/worldData"),
  quiet: lazy("./playerBotQuietTravelRuntime"),
  homeBase: lazy("./playerBotHomeBaseRuntime"),
  chain: lazy("./playerBotIndustryChainRuntime"),
  itemStore: lazy("../inventory/itemStore"),
  itemTypes: lazy("../inventory/itemTypeRegistry"),
  character: lazy("../character/characterState"),
  skills: lazy("../skills/skillState"),
  dungeons: lazy("../dungeon/dungeonRuntime"),
  dungeonAuthority: lazy("../dungeon/dungeonAuthority"),
  loot: lazy("../dungeon/containerLootTables"),
  wormholes: lazy("../exploration/wormholes/wormholeRuntime"),
  wormholeAuthority: lazy("../exploration/wormholes/wormholeAuthority"),
  bots: lazy("./playerBotRuntime"),
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
  random: () => Math.random(),
  now: () => Date.now(),
};

const claims = new Map(); // systemID -> { characterID, corporationID, until }
const skillIDs = new Map(); // skill name -> typeID
const candidateCache = new Map(); // systemID -> { at, sites }
let repo = null;
let state = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_EXPLORATION ?? "1").trim() !== "0";
}

function envInt(name, fallback, min, max) {
  const value = Math.trunc(Number(process.env[name]));
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function maxJumps() { return envInt("EVEJS_PLAYER_BOTS_EXPLORE_MAX_JUMPS", 6, 1, 20); }
function chainDepth() { return envInt("EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH", 2, 0, 5); }

// ------------------------------------------------------------------ state

function getRepo() {
  if (!repo) repo = deps.repo();
  return repo;
}

function readState() {
  if (state) return state;
  try {
    const store = getRepo();
    store.ensureTable(TABLE);
    const result = store.read(TABLE, PATH);
    state = result.success && result.data && typeof result.data === "object" ? result.data : {};
  } catch (_) { state = {}; }
  if (!state.corporations || typeof state.corporations !== "object") state.corporations = {};
  if (!state.hacked || typeof state.hacked !== "object") state.hacked = {};
  return state;
}

function saveState() {
  const current = readState();
  try {
    const store = getRepo();
    store.ensureTable(TABLE);
    const result = store.write(TABLE, PATH, current);
    if (!result.success) throw new Error(result.errorMsg || "write failed");
  } catch (_) { /* kept in memory; written again on the next report */ }
}

function chartFor(corporationID) {
  const corps = readState().corporations;
  const key = String(positive(corporationID));
  if (!corps[key]) {
    corps[key] = { systems: {}, wormholes: {}, stats: { trips: 0, systemsScanned: 0, wormholesCharted: 0, sitesHacked: 0, containersOpened: 0, lootUnits: 0 } };
  }
  const chart = corps[key];
  chart.systems ||= {};
  chart.wormholes ||= {};
  chart.stats ||= {};
  return chart;
}

// Oldest first out, so a chart never grows without bound.
function trim(map, limit, stampOf) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return;
  keys.sort((left, right) => stampOf(map[left]) - stampOf(map[right]));
  for (const key of keys.slice(0, keys.length - limit)) delete map[key];
}

function pruneHacked(now = deps.now()) {
  const hacked = readState().hacked;
  for (const [instanceID, at] of Object.entries(hacked)) {
    if (now - Number(at) > HACK_COOLDOWN_MS) delete hacked[instanceID];
  }
}

// ------------------------------------------------------------------ world

function system(systemID) {
  try { return deps.worldData().getSolarSystemByID(positive(systemID)) || null; } catch (_) { return null; }
}

function systemName(systemID) {
  const record = system(systemID);
  return String(record && (record.solarSystemName || record.itemName || record.name) || `System ${positive(systemID)}`);
}

function systemSecurity(systemID) {
  const record = system(systemID);
  const value = Number(record && (record.security ?? record.securityStatus));
  return Number.isFinite(value) ? value : null;
}

function wormholeClass(systemID) {
  try { return positive(deps.wormholeAuthority().getSystemClassID(positive(systemID), systemSecurity(systemID))); } catch (_) { return 0; }
}

// Wormhole space proper (C1-C6, Thera, shattered, drifter): systems a bot
// cannot base from and only scouts on paper.
function isWormholeSpace(systemID) {
  const id = positive(systemID);
  return id >= 31_000_000 && id < 32_000_000;
}

function securityBand(systemID) {
  const sec = systemSecurity(systemID);
  if (sec === null) return "";
  if (sec >= 0.45) return "highsec";
  if (sec > 0) return "lowsec";
  return "nullsec";
}

function stationIn(systemID) {
  try {
    const station = (deps.worldData().getStationsForSystem(positive(systemID)) || [])[0];
    return positive(station && (station.stationID || station.itemID));
  } catch (_) { return 0; }
}

function stationSystem(stationID) {
  const world = deps.worldData();
  let station = null;
  try { station = world.getStationByID(stationID) || (typeof world.getStructureByID === "function" ? world.getStructureByID(stationID) : null); } catch (_) { station = null; }
  return positive(station && station.solarSystemID);
}

// Where the explorer starts from and brings its loot back to: the
// corporation's industry hub (its Industry hangar), else its home base, else
// the pilot's own hub or wherever it is docked.
function baseFor(bot) {
  const corporationID = positive(bot && bot.corporationID);
  let plan = null;
  try { plan = corporationID ? deps.chain().getPlan(corporationID) : null; } catch (_) { plan = null; }
  if (plan && positive(plan.hubStationID)) return { stationID: positive(plan.hubStationID), officeID: positive(plan.officeID) };
  let home = null;
  try { home = corporationID ? deps.homeBase().getHomeBase(corporationID) : null; } catch (_) { home = null; }
  if (home && positive(home.stationID)) return { stationID: positive(home.stationID), officeID: 0 };
  if (positive(bot && bot.hubStationID)) return { stationID: positive(bot.hubStationID), officeID: 0 };
  const character = deps.character().getCharacterRecord(positive(bot && bot.characterID)) || {};
  const docked = positive(character.stationID || character.structureID);
  return docked ? { stationID: docked, officeID: 0 } : null;
}

// ------------------------------------------------------------------ skills

function skillID(name) {
  if (skillIDs.has(name)) return skillIDs.get(name);
  let typeID = 0;
  try {
    const found = deps.itemTypes().resolveItemByName(name, { exactOnly: true });
    typeID = found && found.success ? positive(found.match && found.match.typeID) : 0;
  } catch (_) { typeID = 0; }
  skillIDs.set(name, typeID);
  return typeID;
}

function skillLevels(characterID) {
  let map = null;
  try { map = deps.skills().getCharacterSkillMap(positive(characterID)); } catch (_) { map = null; }
  const levels = {};
  for (const [key, name] of Object.entries(SKILL_NAMES)) {
    const typeID = skillID(name);
    const record = typeID && map ? (typeof map.get === "function" ? map.get(typeID) : map[typeID]) : null;
    levels[key] = Math.max(0, Math.min(5, Math.trunc(Number(record && (record.trainedSkillLevel ?? record.skillLevel)) || 0)));
  }
  return levels;
}

// Chance a signature resolves to a warpable result in one scan pass.
function resolveChance(levels) {
  return Math.min(0.97, 0.55 + 0.07 * levels.astrometrics + 0.02 * (levels.rangefinding + levels.pinpointing + levels.acquisition));
}

function scanMinutes(levels) {
  const factor = Math.max(0.4, 1 - 0.05 * levels.astrometrics - 0.03 * (levels.rangefinding + levels.pinpointing + levels.acquisition));
  return SCAN_MINUTES * factor;
}

// Chance one container opens. Untrained pilots can still try (an analyzer
// needs the skill at 1 in game; the paper version is just harder).
function hackChance(levels, family, difficulty) {
  const skill = family === "relic" ? levels.archaeology : levels.hacking;
  const value = 0.35 + 0.11 * skill + 0.02 * levels.survey - 0.06 * Math.max(0, positive(difficulty) - 1);
  return Math.max(0.1, Math.min(0.95, value));
}

// ------------------------------------------------------------------ sites

function siteRecord(instance) {
  const metadata = instance && instance.metadata || {};
  let template = null;
  try { template = deps.dungeonAuthority().getTemplateByIDReadOnly(instance.templateID); } catch (_) { template = null; }
  return {
    instanceID: positive(instance.instanceID),
    family: String(instance.siteFamily || instance.spawnFamilyKey || "unknown").toLowerCase(),
    kind: String(instance.siteKind || "").toLowerCase() === "signature" ? "signature" : "anomaly",
    label: String(metadata.label || template && (template.resolvedName || template.name) || instance.templateID || "Unknown site").slice(0, 80),
    difficulty: Math.max(1, positive(instance.difficulty || template && template.difficulty) || 1),
  };
}

// Public signature and anomaly sites in a system, from the persistent dungeon
// index (no scene needs to be loaded).
function listSites(systemID, now = deps.now(), options = {}) {
  const id = positive(systemID);
  const cached = candidateCache.get(id);
  if (cached && options.fresh !== true && now - cached.at < CANDIDATE_CACHE_MS) return cached.sites;
  let instances = [];
  try { instances = deps.dungeons().listActiveInstancesBySystem(id) || []; } catch (_) { instances = []; }
  const sites = instances
    .filter((instance) => instance && String(instance.instanceScope || "").toLowerCase() !== "private" &&
      !PRIVATE_KINDS.has(String(instance.siteKind || "").toLowerCase()) &&
      ["signature", "anomaly"].includes(String(instance.siteKind || "").toLowerCase()))
    .map(siteRecord)
    .filter((site) => site.instanceID);
  candidateCache.set(id, { at: now, sites });
  return sites;
}

// Active wormhole pairs indexed by every system they touch.
function pairsBySystem() {
  let pairs = [];
  try { pairs = deps.wormholes().listPairViews({ includeUndiscovered: true }) || []; } catch (_) { pairs = []; }
  const index = new Map();
  for (const pair of pairs) {
    for (const systemID of [positive(pair.sourceSystemID), positive(pair.destinationSystemID)]) {
      if (!systemID) continue;
      if (!index.has(systemID)) index.set(systemID, []);
      index.get(systemID).push(pair);
    }
  }
  return index;
}

// ------------------------------------------------------------------ choosing

function neighbours(systemID) {
  try { return deps.quiet()._testing.neighbours(systemID) || []; } catch (_) { return []; }
}

// How much a system is worth a trip for this corporation right now.
function scoreSystem(systemID, chart, pairs, now) {
  const hacked = readState().hacked;
  const holes = (pairs.get(systemID) || []).filter((pair) => {
    const known = chart.wormholes[String(pair.pairID)];
    return !known || now - Number(known.lastSeenAt || 0) > RESCAN_MS;
  }).length;
  const sites = listSites(systemID, now).filter((site) => HACKABLE_FAMILIES[site.family] && !hacked[String(site.instanceID)]).length;
  const scanned = chart.systems[String(systemID)];
  const stale = !scanned || now - Number(scanned.scannedAt || 0) > RESCAN_MS ? 1 : 0;
  return { holes, sites, stale, value: holes * 3 + Math.min(sites, MAX_HACKS_PER_TRIP) * 2 + stale };
}

// The best system within range (breadth-first over gates) from the base.
function findTarget(bot, base, now = deps.now()) {
  const start = stationSystem(base.stationID);
  if (!start) return null;
  const corporationID = positive(bot.corporationID);
  const chart = chartFor(corporationID);
  const pairs = pairsBySystem();
  const seen = new Set([start]);
  let frontier = [start];
  let best = null;
  for (let hop = 0; hop <= maxJumps() && frontier.length; hop += 1) {
    for (const systemID of frontier) {
      if (isWormholeSpace(systemID)) continue;
      const claim = claims.get(systemID);
      if (claim && claim.until > now && claim.characterID !== positive(bot.characterID)) continue;
      const stationID = stationIn(systemID);
      if (!stationID) continue;
      const score = scoreSystem(systemID, chart, pairs, now);
      // Only worth flying for: a fresh hole, a site to hack, or (close by) a stale scan.
      if (!score.holes && !score.sites && !(score.stale && hop <= 2)) continue;
      const weighted = score.value - hop * 0.35;
      if (!best || weighted > best.weighted) best = { systemID, stationID, hops: hop, weighted, ...score };
    }
    const next = [];
    for (const systemID of frontier) {
      for (const other of neighbours(systemID)) {
        if (!seen.has(other)) { seen.add(other); next.push(other); }
      }
    }
    frontier = next;
  }
  return best;
}

// Which exploration trip, if any, this pilot should take.
function chooseExploration(bot) {
  if (!enabled() || !bot || String(bot.specialty || "") !== "exploration") return null;
  const corporationID = positive(bot.corporationID);
  if (!corporationID) return null;
  const base = baseFor(bot);
  if (!base) return null;
  const now = deps.now();
  const target = findTarget(bot, base, now);
  if (!target) return null;
  claims.set(target.systemID, { characterID: positive(bot.characterID), corporationID, until: now + CLAIM_MS });
  return {
    targetSystemID: target.systemID,
    siteStationID: target.stationID,
    baseStationID: base.stationID,
    officeID: base.officeID || 0,
    expected: { wormholes: target.holes, sites: target.sites },
  };
}

// ------------------------------------------------------------------ reporting

function chartWormhole(chart, pair, seenFromSystemID, depth, bot, now) {
  const here = positive(seenFromSystemID);
  const fromSource = positive(pair.sourceSystemID) === here;
  const key = String(pair.pairID);
  const existing = chart.wormholes[key];
  chart.wormholes[key] = {
    pairID: pair.pairID,
    kind: pair.kind || "",
    fromSystemID: here,
    toSystemID: fromSource ? positive(pair.destinationSystemID) : positive(pair.sourceSystemID),
    code: String((fromSource ? pair.sourceCode : pair.destinationCode) || "").slice(0, 8),
    farCode: String((fromSource ? pair.destinationCode : pair.sourceCode) || "").slice(0, 8),
    destinationClassID: positive(pair.destinationClassID),
    destinationClassLabel: String(pair.destinationClassLabel || ""),
    stability: String(pair.stabilityLabel || ""),
    age: String(pair.ageLabel || ""),
    maxShipMass: String(pair.maxShipJumpMassLabel || ""),
    remainingMass: Math.max(0, Number(pair.remainingMass) || 0),
    totalMass: Math.max(0, Number(pair.totalMass) || 0),
    expiresAtMs: Math.max(0, Number(pair.expiresAtMs) || 0),
    depth,
    firstSeenAt: existing ? existing.firstSeenAt : now,
    lastSeenAt: now,
    reportedBy: positive(bot.characterID),
    reportedByName: String(bot.characterName || ""),
  };
  return !existing;
}

function chartSystem(chart, systemID, sites, unresolved, bot, now, extra = {}) {
  const byFamily = {};
  for (const site of sites) byFamily[site.family] = (byFamily[site.family] || 0) + 1;
  chart.systems[String(systemID)] = {
    systemID: positive(systemID),
    scannedAt: now,
    scannedBy: positive(bot.characterID),
    scannedByName: String(bot.characterName || ""),
    sites: sites.slice(0, 40).map((site) => ({ instanceID: site.instanceID, family: site.family, kind: site.kind, label: site.label, difficulty: site.difficulty })),
    byFamily,
    unresolved,
    ...extra,
  };
}

// Scan one system: anomalies always, signatures by chance.
function scanSystem(systemID, levels, random) {
  const found = [];
  let unresolved = 0;
  const chance = resolveChance(levels);
  for (const site of listSites(systemID)) {
    if (site.kind === "anomaly" || random() < chance) found.push(site);
    else unresolved += 1;
  }
  return { found, unresolved };
}

// Chart every hole touching the system, then follow holes into wormhole
// space up to the chain depth. Returns { newHoles, scouted, minutes }.
function scoutWormholes(chart, startSystemID, levels, bot, now, random) {
  const pairs = pairsBySystem();
  const chance = resolveChance(levels);
  const queue = [{ systemID: positive(startSystemID), depth: 0 }];
  const visited = new Set();
  const seenPairs = new Set();
  let newHoles = 0;
  let charted = 0;
  let unresolved = 0;
  const scouted = [];
  while (queue.length && charted < MAX_HOLES_PER_TRIP) {
    const { systemID, depth } = queue.shift();
    if (visited.has(systemID)) continue;
    visited.add(systemID);
    if (depth > 0) scouted.push(systemID);
    for (const pair of pairs.get(systemID) || []) {
      if (charted >= MAX_HOLES_PER_TRIP) break;
      // The hole the scout came in through keeps the direction it was charted in.
      if (seenPairs.has(String(pair.pairID))) continue;
      // In the starting system each hole is a signature to resolve; once
      // inside the chain the scout has time to probe everything it passes.
      if (depth === 0 && random() >= chance) { unresolved += 1; continue; }
      seenPairs.add(String(pair.pairID));
      if (chartWormhole(chart, pair, systemID, depth, bot, now)) newHoles += 1;
      charted += 1;
      const far = positive(pair.sourceSystemID) === systemID ? positive(pair.destinationSystemID) : positive(pair.sourceSystemID);
      if (far && !visited.has(far) && isWormholeSpace(far) && depth < chainDepth()) queue.push({ systemID: far, depth: depth + 1 });
    }
  }
  // The wormhole systems passed through are scanned too.
  for (const systemID of scouted) {
    const { found, unresolved: missed } = scanSystem(systemID, levels, random);
    chartSystem(chart, systemID, found, missed, bot, now, { wormholeClassID: wormholeClass(systemID), scouted: true });
  }
  return { newHoles, charted, unresolved, scouted, minutes: SCOUT_MINUTES * (charted + scouted.length) };
}

// ------------------------------------------------------------------ hacking

function lootTypeID(entry) {
  const type = entry && entry.itemType;
  return positive(type && typeof type === "object" ? type.typeID : type);
}

// Hack the system's data and relic sites, container by container.
function hackSites(sites, systemID, levels, operationID, random, now) {
  const hacked = readState().hacked;
  const loot = deps.loot();
  const haul = {};
  const report = [];
  for (const site of sites.filter((entry) => HACKABLE_FAMILIES[entry.family] && !hacked[String(entry.instanceID)]).slice(0, MAX_HACKS_PER_TRIP)) {
    const containers = 3 + (site.difficulty > 2 ? 1 : 0);
    let opened = 0;
    for (let index = 0; index < containers; index += 1) {
      if (random() >= hackChance(levels, site.family, site.difficulty)) continue;
      opened += 1;
      let entries = null;
      try {
        entries = loot.rollTieredContainerLoot({
          profileKey: HACKABLE_FAMILIES[site.family],
          role: "container",
          siteLabel: site.label,
          securityBand: securityBand(systemID),
          seed: `playerbot-explore:${site.instanceID}:${operationID}:${index}`,
        });
      } catch (_) { entries = null; }
      for (const entry of Array.isArray(entries) ? entries : []) {
        const typeID = lootTypeID(entry);
        const quantity = Math.max(1, Math.trunc(Number(entry.quantity) || 1));
        if (typeID) haul[String(typeID)] = (haul[String(typeID)] || 0) + quantity;
      }
    }
    hacked[String(site.instanceID)] = now;
    report.push({ instanceID: site.instanceID, family: site.family, label: site.label, containers, opened });
  }
  return { haul, report };
}

// ------------------------------------------------------------------ operation

async function advance(operation, bot, kit) {
  const now = deps.now();
  const random = deps.random;
  if (operation.stage === "start") {
    operation.stage = "to-site";
    kit.save(operation);
  }
  if (operation.stage === "to-site") {
    const step = await kit.travelToStation(operation, bot, operation.siteStationID);
    if (step) return step;
    const levels = skillLevels(bot.characterID);
    operation.workEndsAt = now + Math.round(scanMinutes(levels) * 60_000);
    operation.stage = "scan";
    kit.record(operation, `Launching probes in ${systemName(operation.targetSystemID)}.`);
    kit.save(operation);
    return { delayMs: Math.min(60_000, operation.workEndsAt - now) };
  }
  if (operation.stage === "scan") {
    if (now < Number(operation.workEndsAt)) return { delayMs: Math.min(60_000, Number(operation.workEndsAt) - now) };
    const levels = skillLevels(bot.characterID);
    const chart = chartFor(operation.corporationID);
    const { found, unresolved } = scanSystem(operation.targetSystemID, levels, random);
    const scout = scoutWormholes(chart, operation.targetSystemID, levels, bot, now, random);
    chartSystem(chart, operation.targetSystemID, found, unresolved + scout.unresolved, bot, now, {
      wormholeClassID: wormholeClass(operation.targetSystemID),
    });
    chart.stats.systemsScanned = (Number(chart.stats.systemsScanned) || 0) + 1 + scout.scouted.length;
    chart.stats.wormholesCharted = (Number(chart.stats.wormholesCharted) || 0) + scout.newHoles;
    trim(chart.systems, MAX_SYSTEMS_PER_CORP, (entry) => Number(entry.scannedAt) || 0);
    trim(chart.wormholes, MAX_WORMHOLES_PER_CORP, (entry) => Number(entry.lastSeenAt) || 0);
    saveState();
    operation.found = { sites: found.length, unresolved: unresolved + scout.unresolved, wormholes: scout.charted, newWormholes: scout.newHoles, scouted: scout.scouted.length };
    operation.hackable = found.filter((site) => HACKABLE_FAMILIES[site.family]).map((site) => site.instanceID);
    operation.stage = "hack";
    const minutes = scout.minutes + Math.min(operation.hackable.length, MAX_HACKS_PER_TRIP) * HACK_MINUTES;
    operation.workEndsAt = now + Math.round(minutes * 60_000);
    kit.record(operation, `Scan of ${systemName(operation.targetSystemID)}: ${found.length} site(s) resolved, ` +
      `${operation.found.unresolved} unresolved, ${scout.charted} wormhole(s) charted (${scout.newHoles} new)` +
      `${scout.scouted.length ? `, ${scout.scouted.length} wormhole system(s) scouted` : ""}.`);
    kit.save(operation);
    return { delayMs: Math.max(STEP_MS, Math.min(60_000, operation.workEndsAt - now)) };
  }
  if (operation.stage === "hack") {
    if (now < Number(operation.workEndsAt)) return { delayMs: Math.min(60_000, Number(operation.workEndsAt) - now) };
    const levels = skillLevels(bot.characterID);
    const wanted = new Set((operation.hackable || []).map(Number));
    // Fresh read: a site that despawned during the scan is not hacked.
    const sites = listSites(operation.targetSystemID, now, { fresh: true }).filter((site) => wanted.has(site.instanceID));
    pruneHacked(now);
    const { haul, report } = hackSites(sites, operation.targetSystemID, levels, operation.operationID, random, now);
    const grants = Object.entries(haul).map(([typeID, quantity]) => ({ itemType: Number(typeID), quantity }));
    const character = deps.character().getCharacterRecord(bot.characterID) || {};
    const shipID = positive(character.shipID);
    if (grants.length && shipID) {
      const result = deps.itemStore().grantItemsToCharacterLocation(bot.characterID, shipID, kit.inventory.FLAG_CARGO, grants);
      if (!result || result.success === false) kit.record(operation, `The loot could not be loaded (${result && result.errorMsg || "unknown"}).`);
    }
    const chart = chartFor(operation.corporationID);
    chart.stats.sitesHacked = (Number(chart.stats.sitesHacked) || 0) + report.length;
    chart.stats.containersOpened = (Number(chart.stats.containersOpened) || 0) + report.reduce((sum, entry) => sum + entry.opened, 0);
    chart.stats.lootUnits = (Number(chart.stats.lootUnits) || 0) + Object.values(haul).reduce((sum, units) => sum + units, 0);
    chart.stats.trips = (Number(chart.stats.trips) || 0) + 1;
    saveState();
    operation.haul = haul;
    operation.hacks = report;
    operation.stage = "to-base";
    kit.record(operation, report.length
      ? `Hacked ${report.length} site(s): ${report.map((entry) => `${entry.label} ${entry.opened}/${entry.containers}`).join(", ")}; returning to base.`
      : "No data or relic sites to hack; returning to base.");
    kit.save(operation);
    return { delayMs: STEP_MS };
  }
  if (operation.stage === "to-base") {
    const step = await kit.travelToStation(operation, bot, operation.baseStationID);
    if (step) return step;
    claims.delete(positive(operation.targetSystemID));
    if (!Object.keys(operation.haul || {}).length) return kit.finish(operation, "Exploration done: chart reported, nothing to file.");
    kit.inventory.unloadCargo(bot);
    let filed = 0;
    const corporationID = positive(operation.corporationID);
    if (positive(operation.officeID)) {
      const store = deps.itemStore();
      const items = store.listCharacterItems(bot.characterID, { locationID: positive(operation.baseStationID), flagID: store.ITEM_FLAGS.HANGAR });
      for (const item of items) {
        if (!(String(item.typeID) in operation.haul)) continue;
        const result = store.transferItemToOwnerLocationIdempotent(Number(item.itemID), corporationID, positive(operation.officeID), 117, null, {
          receiptKey: `playerbot-explore:${operation.operationID}:${item.itemID}`,
          fingerprint: { itemID: Number(item.itemID), corporationID, locationID: positive(operation.officeID), flagID: 117 },
        });
        if (result && result.success) filed += 1;
      }
    }
    return kit.finish(operation, filed
      ? `Exploration done: filed ${filed} stack(s) of loot in the corporation's Industry hangar.`
      : "Exploration done: loot left in the pilot's hangar at base.");
  }
  return kit.finish(operation, "Exploration ended.");
}

// ------------------------------------------------------------------ map

function stillActivePairIDs() {
  try { return new Set((deps.wormholes().listPairViews({ includeUndiscovered: true }) || []).map((pair) => String(pair.pairID))); } catch (_) { return null; }
}

function systemNode(systemID, scan) {
  const classID = scan && positive(scan.wormholeClassID) || wormholeClass(systemID);
  return {
    systemID: positive(systemID),
    name: systemName(systemID),
    security: systemSecurity(systemID),
    wormholeClassID: classID,
    wormholeSpace: isWormholeSpace(systemID),
    scannedAt: scan ? new Date(Number(scan.scannedAt)).toISOString() : null,
    scannedByName: scan ? scan.scannedByName || "" : "",
    byFamily: scan ? scan.byFamily || {} : {},
    unresolved: scan ? Number(scan.unresolved) || 0 : 0,
    sites: scan ? scan.sites || [] : [],
  };
}

// The wormhole network map: charted holes as links between systems, with
// every system's last scan. One corporation, or every corporation merged.
function buildWormholeMap(corporationIDValue, now = deps.now()) {
  const corporationID = positive(corporationIDValue);
  const corps = readState().corporations;
  const keys = corporationID ? [String(corporationID)] : Object.keys(corps);
  const active = stillActivePairIDs();
  const links = new Map();
  const scans = new Map();
  const stats = { trips: 0, systemsScanned: 0, wormholesCharted: 0, sitesHacked: 0, containersOpened: 0, lootUnits: 0 };
  let pruned = false;
  for (const key of keys) {
    const chart = corps[key];
    if (!chart) continue;
    for (const [name, value] of Object.entries(chart.stats || {})) stats[name] = (stats[name] || 0) + (Number(value) || 0);
    for (const [pairKey, hole] of Object.entries(chart.wormholes || {})) {
      const alive = active ? active.has(pairKey) : true;
      const age = now - Number(hole.lastSeenAt || 0);
      if (age > CHART_STALE_MS || (!alive && age > COLLAPSED_KEEP_MS)) { delete chart.wormholes[pairKey]; pruned = true; continue; }
      const current = links.get(pairKey);
      if (!current || Number(hole.lastSeenAt) > Number(current.lastSeenAt)) links.set(pairKey, { ...hole, alive, corporationID: positive(key) });
    }
    for (const [systemKey, scan] of Object.entries(chart.systems || {})) {
      const current = scans.get(systemKey);
      if (!current || Number(scan.scannedAt) > Number(current.scannedAt)) scans.set(systemKey, scan);
    }
  }
  if (pruned) saveState();
  const systemIDs = new Set([...scans.keys()].map(Number));
  for (const link of links.values()) { systemIDs.add(positive(link.fromSystemID)); systemIDs.add(positive(link.toSystemID)); }
  systemIDs.delete(0);
  let explorers = [];
  try {
    const roster = typeof deps.bots().getPlanningRoster === "function" ? deps.bots().getPlanningRoster() : deps.bots().listBots();
    explorers = roster.filter((bot) => bot && bot.specialty === "exploration" && (!corporationID || positive(bot.corporationID) === corporationID))
      .map((bot) => ({ characterID: positive(bot.characterID), name: String(bot.characterName || ""), corporationID: positive(bot.corporationID) }));
  } catch (_) { explorers = []; }
  return {
    corporationID: corporationID || null,
    generatedAt: new Date(now).toISOString(),
    stats,
    explorers,
    systems: [...systemIDs].map((id) => systemNode(id, scans.get(String(id)))).sort((left, right) => left.name.localeCompare(right.name)),
    links: [...links.values()].map((hole) => ({
      pairID: hole.pairID,
      from: positive(hole.fromSystemID),
      to: positive(hole.toSystemID),
      code: hole.code,
      farCode: hole.farCode,
      kind: hole.kind,
      destinationClassID: hole.destinationClassID,
      destinationClassLabel: hole.destinationClassLabel,
      stability: hole.stability,
      age: hole.age,
      maxShipMass: hole.maxShipMass,
      remainingMass: hole.remainingMass,
      totalMass: hole.totalMass,
      expiresAt: hole.expiresAtMs ? new Date(hole.expiresAtMs).toISOString() : null,
      alive: hole.alive,
      depth: hole.depth,
      corporationID: hole.corporationID,
      reportedByName: hole.reportedByName,
      lastSeenAt: new Date(Number(hole.lastSeenAt)).toISOString(),
    })).sort((left, right) => left.from - right.from || left.to - right.to),
  };
}

module.exports = {
  advance,
  buildWormholeMap,
  chooseExploration,
  enabled,
  SKILL_NAMES,
  _testing: {
    claims,
    deps,
    findTarget,
    hackChance,
    hackSites,
    listSites,
    resolveChance,
    scanMinutes,
    scoutWormholes,
    reset() {
      claims.clear();
      skillIDs.clear();
      candidateCache.clear();
      state = null;
      repo = null;
    },
  },
};
