"use strict";

// Exploration pilots: choosing a system worth a trip, scanning and charting
// wormholes (following holes into wormhole space), hacking with loot from the
// engine's loot tables, filing loot at base, and the wormhole map they feed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const exploration = require(path.join(root, "playerBotExplorationRuntime.js"));
const orders = require(path.join(root, "playerBotCorpOrdersRuntime.js"));
const priorities = require(path.join(root, "playerBotWorkPriorityRuntime.js"));

const { deps } = exploration._testing;

// A small universe: 1 (base, high-sec) - 2 (low-sec) - 3 (null-sec, no station).
// Wormholes: pair 10 from system 2 into C3 system 31000001, which has a static
// (pair 11) on to C5 system 31000002, which leads on to 31000003 (pair 12).
const SYSTEMS = {
  1: { solarSystemName: "Base", security: 0.9 },
  2: { solarSystemName: "Lowton", security: 0.3 },
  3: { solarSystemName: "Nullby", security: -0.2 },
  31000001: { solarSystemName: "J100001", security: -1 },
  31000002: { solarSystemName: "J100002", security: -1 },
  31000003: { solarSystemName: "J100003", security: -1 },
};
const GATES = { 1: [2], 2: [1, 3], 3: [2] };
const STATIONS = { 1: 60001, 2: 60002 };
let pairs = [];
let instances = {};
let saved = null;
let granted = [];
let transfers = [];
let now = 1_000_000_000;

function pair(pairID, source, destination, extra = {}) {
  return {
    pairID, kind: "static", sourceSystemID: source, destinationSystemID: destination,
    sourceCode: "D845", destinationCode: "K162", destinationClassID: 3, destinationClassLabel: "Class 3",
    stabilityLabel: "Stable", ageLabel: "Fresh", maxShipJumpMassLabel: "Battleship",
    remainingMass: 5e9, totalMass: 5e9, expiresAtMs: now + 3_600_000, ...extra,
  };
}

function install(levels = { Astrometrics: 5, Hacking: 5, Archaeology: 5, Survey: 5 }) {
  exploration._testing.reset();
  saved = null;
  granted = [];
  transfers = [];
  pairs = [pair(10, 2, 31000001), pair(11, 31000001, 31000002, { destinationClassID: 5 }), pair(12, 31000002, 31000003)];
  instances = {
    2: [
      { instanceID: 501, siteKind: "signature", siteFamily: "data", difficulty: 1, metadata: { label: "Central Guristas Survey Site" } },
      { instanceID: 502, siteKind: "signature", siteFamily: "relic", difficulty: 3, metadata: { label: "Ruined Sansha Temple Site" } },
      { instanceID: 503, siteKind: "anomaly", siteFamily: "combat", difficulty: 2, metadata: { label: "Guristas Hideaway" } },
      { instanceID: 504, siteKind: "signature", siteFamily: "data", instanceScope: "private", metadata: { label: "Mission pocket" } },
    ],
    31000001: [{ instanceID: 601, siteKind: "anomaly", siteFamily: "combat", metadata: { label: "Sleeper Perimeter" } }],
  };
  const skillByName = { Astrometrics: 1, "Astrometric Rangefinding": 2, "Astrometric Pinpointing": 3, "Astrometric Acquisition": 4, Hacking: 5, Archaeology: 6, Survey: 7 };
  const skillMap = new Map(Object.entries(levels).map(([name, level]) => [skillByName[name], { trainedSkillLevel: level }]));
  Object.assign(deps, {
    worldData: () => ({
      getSolarSystemByID: (id) => SYSTEMS[id] || null,
      getStationsForSystem: (id) => (STATIONS[id] ? [{ stationID: STATIONS[id] }] : []),
      getStationByID: (id) => ({ 60001: { solarSystemID: 1 }, 60002: { solarSystemID: 2 } })[id] || null,
    }),
    quiet: () => ({ _testing: { neighbours: (id) => GATES[id] || [] } }),
    homeBase: () => ({ getHomeBase: () => null }),
    chain: () => ({ getPlan: () => ({ hubStationID: 60001, officeID: 7001 }) }),
    itemTypes: () => ({ resolveItemByName: (name) => ({ success: true, match: { typeID: skillByName[name] } }) }),
    skills: () => ({ getCharacterSkillMap: () => skillMap }),
    character: () => ({ getCharacterRecord: () => ({ shipID: 9001, corporationID: 77 }) }),
    dungeons: () => ({ listActiveInstancesBySystem: (id) => instances[id] || [] }),
    dungeonAuthority: () => ({ getTemplateByIDReadOnly: () => null }),
    loot: () => ({
      rollTieredContainerLoot: ({ profileKey }) => [{ itemType: { typeID: profileKey === "pirate_data_loot" ? 20171 : 30018 }, quantity: 2, options: null }],
    }),
    wormholes: () => ({ listPairViews: () => pairs }),
    wormholeAuthority: () => ({ getSystemClassID: (id) => (id === 31000002 ? 5 : id > 31_000_000 ? 3 : 0) }),
    bots: () => ({ listBots: () => [{ characterID: 1, characterName: "Scout One", specialty: "exploration", corporationID: 77 }] }),
    itemStore: () => ({
      ITEM_FLAGS: { HANGAR: 4 },
      grantItemsToCharacterLocation: (characterID, locationID, flag, grants) => { granted.push(...grants); return { success: true }; },
      listCharacterItems: () => granted.map((grant, index) => ({ itemID: 8000 + index, typeID: grant.itemType })),
      transferItemToOwnerLocationIdempotent: (itemID, owner, location, flag) => { transfers.push({ itemID, owner, location, flag }); return { success: true }; },
    }),
    repo: () => ({
      ensureTable() {},
      read: () => (saved ? { success: true, data: JSON.parse(JSON.stringify(saved)) } : { success: false }),
      write: (table, path, data) => { saved = JSON.parse(JSON.stringify(data)); return { success: true }; },
    }),
    random: () => 0.01,
    now: () => now,
  });
}

const scout = { characterID: 1, characterName: "Scout One", specialty: "exploration", corporationID: 77 };

function kit(log) {
  return {
    inventory: { FLAG_CARGO: 5, unloadCargo: () => { log.push("unload"); } },
    travelToStation: async (operation, bot, stationID) => { log.push(`travel:${stationID}`); return null; },
    record: (operation, text) => log.push(text),
    save: () => {},
    block: () => {},
    finish: (operation, text) => { operation.status = "completed"; log.push(text); return { done: true }; },
  };
}

test("only explorers get exploration trips, and the switch turns them off", () => {
  install();
  assert.equal(exploration.chooseExploration({ ...scout, specialty: "trade" }), null);
  process.env.EVEJS_PLAYER_BOTS_EXPLORATION = "0";
  try { assert.equal(exploration.chooseExploration(scout), null); } finally { delete process.env.EVEJS_PLAYER_BOTS_EXPLORATION; }
});

test("a trip goes to the system with uncharted wormholes and sites to hack, based from a station", () => {
  install();
  const plan = exploration.chooseExploration(scout);
  assert.equal(plan.targetSystemID, 2);
  assert.equal(plan.siteStationID, 60002);
  assert.equal(plan.baseStationID, 60001);
  assert.equal(plan.officeID, 7001);
  assert.deepEqual(plan.expected, { wormholes: 1, sites: 2 });
  // Claimed for this pilot: another explorer goes elsewhere (or nowhere).
  const other = exploration.chooseExploration({ ...scout, characterID: 2 });
  assert.notEqual(other && other.targetSystemID, 2);
});

test("a scan charts the hole and follows it into wormhole space; hacking rolls loot from the loot tables", async () => {
  install();
  const plan = exploration.chooseExploration(scout);
  const operation = { operationID: "op-1", corporationID: 77, stage: "start", ...plan };
  const log = [];
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "scan");
  now += 60 * 60_000;
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "hack");
  assert.deepEqual(operation.found, { sites: 3, unresolved: 0, wormholes: 3, newWormholes: 3, scouted: 2 });
  assert.deepEqual(operation.hackable, [501, 502], "private sites are never listed");
  now += 60 * 60_000;
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "to-base");
  assert.equal(operation.hacks.length, 2);
  assert.ok(operation.hacks.every((hack) => hack.opened === hack.containers));
  assert.deepEqual(Object.keys(operation.haul).sort(), ["20171", "30018"]);
  assert.ok(granted.length > 0);
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.status, "completed");
  assert.ok(transfers.length > 0 && transfers.every((entry) => entry.owner === 77 && entry.location === 7001 && entry.flag === 117));
  // The hacked sites are left alone by the next trip.
  exploration._testing.claims.clear();
  const next = exploration.chooseExploration(scout);
  assert.ok(!next || next.expected.sites === 0);
});

test("the chain depth limits how far scouts follow holes", async () => {
  install();
  process.env.EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH = "0";
  try {
    const plan = exploration.chooseExploration(scout);
    const operation = { operationID: "op-2", corporationID: 77, stage: "start", ...plan };
    await exploration.advance(operation, scout, kit([]));
    now += 60 * 60_000;
    await exploration.advance(operation, scout, kit([]));
    assert.equal(operation.found.wormholes, 1);
    assert.equal(operation.found.scouted, 0);
  } finally { delete process.env.EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH; }
});

test("untrained pilots resolve fewer signatures and open fewer containers", () => {
  const green = { astrometrics: 0, rangefinding: 0, pinpointing: 0, acquisition: 0, hacking: 0, archaeology: 0, survey: 0 };
  const veteran = { astrometrics: 5, rangefinding: 5, pinpointing: 5, acquisition: 5, hacking: 5, archaeology: 5, survey: 5 };
  assert.ok(exploration._testing.resolveChance(green) < exploration._testing.resolveChance(veteran));
  assert.ok(exploration._testing.scanMinutes(green) > exploration._testing.scanMinutes(veteran));
  assert.ok(exploration._testing.hackChance(green, "data", 1) < exploration._testing.hackChance(veteran, "data", 1));
  assert.ok(exploration._testing.hackChance(veteran, "relic", 4) < exploration._testing.hackChance(veteran, "relic", 1));
});

test("the wormhole map shows charted links, marks collapsed ones and drops stale ones", async () => {
  install();
  const plan = exploration.chooseExploration(scout);
  const operation = { operationID: "op-3", corporationID: 77, stage: "start", ...plan };
  await exploration.advance(operation, scout, kit([]));
  now += 60 * 60_000;
  await exploration.advance(operation, scout, kit([]));
  let map = exploration.buildWormholeMap(77);
  assert.equal(map.links.length, 3);
  assert.ok(map.links.every((link) => link.alive));
  assert.deepEqual(map.links.map((link) => [link.from, link.to]), [[2, 31000001], [31000001, 31000002], [31000002, 31000003]]);
  assert.equal(map.systems.find((system) => system.systemID === 31000002).wormholeClassID, 5);
  assert.equal(map.explorers.length, 1);
  assert.ok(saved && saved.corporations && saved.corporations["77"], "the chart is persisted");
  // Pair 12 collapses: shown dashed for a while, then dropped.
  pairs = pairs.filter((entry) => entry.pairID !== 12);
  map = exploration.buildWormholeMap(77);
  assert.equal(map.links.find((link) => link.pairID === 12).alive, false);
  now += 3 * 60 * 60_000;
  map = exploration.buildWormholeMap(77);
  assert.equal(map.links.some((link) => link.pairID === 12), false);
  now += 25 * 60 * 60_000;
  assert.equal(exploration.buildWormholeMap(77).links.length, 0, "nothing older than a day stays");
  // Another corporation sees its own chart only.
  assert.equal(exploration.buildWormholeMap(78).links.length, 0);
});

test("every corporation staffs exploration, and the explore order leans into it", () => {
  assert.ok(orders.JOBS.includes("exploration"));
  const base = orders.jobTargets(1, 60, { specialty: "trade", orders: [], priorityIDs: [] });
  assert.equal(Object.values(base).reduce((a, b) => a + b, 0), 60);
  assert.ok(base.exploration >= 1 && base.exploration < base.trade, "a small share by default");
  const leaning = orders.jobTargets(1, 60, { specialty: "trade", orders: [{ id: "explore" }], priorityIDs: [] });
  assert.ok(leaning.exploration > base.exploration);
  assert.equal(orders.classify("Scan down wormholes and hack relic sites"), "explore");
  assert.equal(priorities.primaryKind({ specialty: "exploration" }), "exploration");
});

test("the dashboard's Wormholes tab draws the charted network", async () => {
  install();
  const plan = exploration.chooseExploration(scout);
  const operation = { operationID: "op-4", corporationID: 77, stage: "start", ...plan };
  await exploration.advance(operation, scout, kit([]));
  now += 60 * 60_000;
  await exploration.advance(operation, scout, kit([]));
  const { wormholesHtml } = await import("../addons/playerbots/dashboard/js/view-world.js");
  const html = wormholesHtml(exploration.buildWormholeMap(77), [{ corporationID: 77, corporationName: "Scouts & Co", botCount: 5 }]);
  assert.match(html, /<svg[^>]+aria-label="Wormhole network map"/);
  assert.equal((html.match(/class="wh-link"/g) || []).length, 3);
  assert.equal((html.match(/class="wh-node /g) || []).length, 4);
  assert.match(html, /J100002<\/text><text class="sub"[^>]*>C5/);
  assert.match(html, /Scouts &amp; Co/, "corporation names are escaped");
  const empty = wormholesHtml({ stats: {}, links: [], systems: [], explorers: [] }, []);
  assert.match(empty, /No explorers yet/);
});
