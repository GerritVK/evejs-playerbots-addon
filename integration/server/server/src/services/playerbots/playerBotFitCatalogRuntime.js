"use strict";

// Real fits for bots: the FitALL community fittings (assets/fittings/
// fitall.json, about 5,300 fits taken from killmails, ammunition included)
// grouped by ship class. GM outfitting gives security and piracy pilots one of
// these instead of a drone-only ladder fit, so bots fly gun, missile and drone
// ships that were actually flown, with the charges they flew with.
//
// A bot's catalog fit is remembered (row _playerBotCatalogFits) so the rest of
// the add-on recognises its hull as a fit for its role (ladderRungFor).

const STORE_ROW = "/_playerBotCatalogFits";

// Ship classes per role, best first, with the anomaly tier each can run.
const CLASSES = {
  security: [
    ["Marauder", 5], ["Battleship", 5], ["Command Ship", 4], ["Heavy Assault Cruiser", 4],
    ["Strategic Cruiser", 4], ["Combat Battlecruiser", 4], ["Heavy Interdiction Cruiser", 4],
    ["Combat Recon Ship", 3], ["Attack Battlecruiser", 3], ["Cruiser", 3],
  ],
  piracy: [
    ["Heavy Assault Cruiser", 4], ["Strategic Cruiser", 4], ["Combat Recon Ship", 3],
    ["Tactical Destroyer", 3], ["Command Destroyer", 3], ["Assault Frigate", 2],
    ["Interceptor", 2], ["Attack Battlecruiser", 3], ["Destroyer", 2], ["Frigate", 1],
  ],
  // Work ships: the tier is unused.
  mining: [["Exhumer", 0], ["Mining Barge", 0]],
  "mining-command": [["Industrial Command Ship", 0], ["Capital Industrial Ship", 0]],
  trade: [["Deep Space Transport", 0], ["Blockade Runner", 0], ["Hauler", 0]],
};
const WORK_ROLES = new Set(["mining", "mining-command", "trade"]);
const MIN_WEAPONS = 2;
const MIN_COMBAT_DRONES = 4;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  fitall: () => require("../../../assets/fittings/fitall.json"),
  planner: lazy("./playerBotFitPlanner"),
  fitting: lazy("../fitting/liveFittingState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
};

let byClass = null; // class name -> [{ index, score, shipTypeID }]
let assignments = null; // characterID -> { index, hullTypeID, role }
const planCache = new Map(); // index -> rung | null

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function hash(value) {
  let h = 2166136261;
  for (const char of String(value)) {
    h ^= char.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function index() {
  if (byClass) return byClass;
  byClass = new Map();
  let list = [];
  try { list = deps.fitall() || []; } catch (_) { list = []; }
  list.forEach((record, position) => {
    const description = String(record && record.description || "");
    const group = (/group=(.+?) provider=/.exec(description) || [])[1];
    if (!group) return;
    const score = Number((/score=(\d+)/.exec(description) || [])[1]) || 0;
    if (!byClass.has(group)) byClass.set(group, []);
    byClass.get(group).push({ index: position, score, shipTypeID: positive(record.shipTypeID) });
  });
  for (const entries of byClass.values()) entries.sort((a, b) => b.score - a.score);
  return byClass;
}

function isWeapon(typeID) {
  const fitting = deps.fitting();
  return fitting.typeHasEffectName(typeID, "turretFitted") || fitting.typeHasEffectName(typeID, "launcherFitted");
}

function isCombatDrone(typeID) {
  const type = deps.registry().resolveItemByTypeID(typeID) || {};
  // Combat drones are category 18; mining, salvage and logistics drones are
  // excluded by their groups (101 mining, 1159 salvage, 640/639 logistics, EW 544/545/549).
  return Number(type.categoryID) === 18 && ![101, 1159, 640, 639, 544, 545, 549].includes(Number(type.groupID));
}

// Each combat drone's main damage type, as the anomaly picker wants it.
function droneDamageTypes(droneTypeIDs) {
  const fitting = deps.fitting();
  const out = {};
  for (const typeID of new Set(droneTypeIDs)) {
    if (!isCombatDrone(typeID)) continue;
    let best = null;
    let bestValue = 0;
    for (const kind of ["em", "thermal", "kinetic", "explosive"]) {
      const value = Number(fitting.getTypeAttributeValue(typeID, `${kind}Damage`)) || 0;
      if (value > bestValue) { best = kind; bestValue = value; }
    }
    if (best) out[typeID] = best;
  }
  return out;
}

// A catalog fit as an upgrade rung, or null when it is not a usable combat fit.
function isMiner(typeID) {
  return /Miner|Mining Laser|Ice Harvester|Gas Cloud/.test(String((deps.registry().resolveItemByTypeID(typeID) || {}).name || ""));
}

function rungFor(position, tier, role = "security") {
  const cacheKey = `${position}:${role}`;
  if (planCache.has(cacheKey)) return planCache.get(cacheKey);
  let rung = null;
  try {
    const record = deps.fitall()[position];
    const planned = record && deps.planner().buildFitPlan(record);
    if (planned && planned.success) {
      const plan = planned.plan;
      const weapons = plan.moduleTypeIDs.filter(isWeapon).length;
      const drones = plan.droneTypeIDs.filter(isCombatDrone).length;
      const charged = plan.cargoPlan.length > 0;
      const usable = role === "mining" ? plan.moduleTypeIDs.some(isMiner)
        : WORK_ROLES.has(role) ? true
          : (weapons >= MIN_WEAPONS && charged) || drones >= MIN_COMBAT_DRONES;
      if (usable) {
        rung = Object.freeze({
          name: `${plan.shipName} (${String(record.name || "").replace(/^FitALL \| /, "")}, community fit)`,
          hullTypeID: plan.shipTypeID,
          moduleTypeIDs: plan.moduleTypeIDs,
          droneTypeIDs: plan.droneTypeIDs,
          fighterTypeIDs: plan.fighterTypeIDs,
          fitSlotPlan: plan.fitSlotPlan,
          fitCargoPlan: plan.cargoPlan,
          cargoTypeIDs: [],
          droneDamageByName: {},
          droneDamageTypeByID: droneDamageTypes(plan.droneTypeIDs),
          maxSiteDifficulty: tier,
          maxWaveHostiles: tier * 4,
          maxWaveThreatScore: tier * 12,
          maxSiteWaves: 4 + tier * 2,
          catalogIndex: position,
          tier: 2,
          weapons: WORK_ROLES.has(role) ? 0 : weapons,
        });
      }
    }
  } catch (_) { rung = null; }
  planCache.set(cacheKey, rung);
  if (planCache.size > 4_000) planCache.delete(planCache.keys().next().value);
  return rung;
}

// A fit for a bot's role: the class is drawn by the bot's ID (best classes
// most often), the fit from the top-scored usable fits of that class.
function pick(bot, role, options = {}) {
  const accept = typeof options.accept === "function" ? options.accept : () => true;
  const classes = CLASSES[role];
  if (!bot || !classes) return null;
  const catalog = index();
  const roll = hash(`${bot.characterID}:catalog-class`) % 100;
  // Weighted toward the front of the list: half the first class, a quarter
  // the second, and so on.
  const start = Math.min(classes.length - 1, roll < 50 ? 0 : roll < 75 ? 1 : roll < 88 ? 2 : roll < 94 ? 3 : 4 + (roll % Math.max(1, classes.length - 4)));
  for (let offset = 0; offset < classes.length; offset += 1) {
    const [group, tier] = classes[(start + offset) % classes.length];
    const entries = (catalog.get(group) || []).slice(0, 40);
    if (!entries.length) continue;
    const first = hash(`${bot.characterID}:catalog-fit:${group}`) % entries.length;
    for (let tries = 0; tries < Math.min(entries.length, 12); tries += 1) {
      const entry = entries[(first + tries) % entries.length];
      const rung = rungFor(entry.index, tier, role);
      if (rung && accept(rung)) return rung;
    }
  }
  return null;
}

function load() {
  if (assignments) return assignments;
  assignments = {};
  try {
    const repo = deps.repo();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", STORE_ROW);
    if (result.success && result.data && typeof result.data === "object") assignments = result.data;
  } catch (_) { assignments = {}; }
  return assignments;
}

function remember(bot, role, rung) {
  const all = load();
  all[String(positive(bot.characterID))] = { index: rung.catalogIndex, hullTypeID: positive(rung.hullTypeID), role, tier: rung.maxSiteDifficulty };
  try { deps.repo().write("playerBots", STORE_ROW, all); } catch (_) { /* kept in memory until the next write */ }
}

// The catalog rung a bot was given, when it still flies that hull.
function ladderRungFor(bot, role, shipTypeID) {
  const entry = load()[String(positive(bot && bot.characterID))];
  if (!entry || entry.role !== role || positive(entry.hullTypeID) !== positive(shipTypeID)) return null;
  return rungFor(positive(entry.index), Number(entry.tier) || 0, role);
}

// Drop a pilot's catalog fit (it could not be restocked); the next GM pass
// picks a fresh one.
function forget(bot) {
  const all = load();
  delete all[String(positive(bot && bot.characterID))];
  try { deps.repo().write("playerBots", STORE_ROW, all); } catch (_) { /* in memory */ }
}

module.exports = {
  CLASSES,
  forget,
  ladderRungFor,
  pick,
  remember,
  _testing: { deps, index, rungFor, reset() { byClass = null; assignments = {}; planCache.clear(); } },
};
