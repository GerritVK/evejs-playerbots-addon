"use strict";

// Fighting back, the way a player does.
//
// When a pilot attacks a bot, the bot:
//   - marks the attacker's corporation hostile (playerBotGrievanceRuntime:
//     one incident is enough now),
//   - speaks up in local: calls its corpmates for help and talks back
//     (playerBotChatRuntime, model-written lines when the brain add-on runs),
//   - fights with everything it has when it is a security or piracy pilot, or
//     an armed miner (the rest still run): locks the attacker,
//     launches and engages its drones, fires every gun and launcher, and
//     orbits at its weapons' range (or drone range) instead of sitting still,
//   - and its corporation's security pilots in the system come to help
//     (playerBotLocalDefenseAdapter, now on everywhere).
// An unarmed or badly damaged ship still runs, as before.
//
// Intruders: every few seconds the director's pass checks where real players
// are. A player in a system a bot corporation claims, or a pilot of a
// corporation a bot corporation holds hostile, is engaged by the armed bots
// of that corporation in the system; the security pilots among them hunt.
//
// EVEJS_PLAYER_BOTS_FIGHT_BACK=0 turns all of this off.

const SCAN_MS = 8_000;
const ENGAGE_REFRESH_MS = 6_000;
const DEFAULT_ORBIT_METERS = 9_000;
const MAX_HUNTERS_PER_INTRUDER = 6;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  spaceRuntime: lazy("../../space/runtime"),
  combat: lazy("./playerBotCombatRuntime"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  drones: lazy("../drone/droneRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  bots: lazy("./playerBotRuntime"),
  grievance: lazy("./playerBotGrievanceRuntime"),
  claims: lazy("./playerBotTerritoryClaimsRuntime"),
  sessions: lazy("../chat/sessionRegistry"),
  characters: lazy("../character/characterState"),
  chat: lazy("./playerBotChatRuntime"),
  itemStore: lazy("../inventory/itemStore"),
  fitting: lazy("../fitting/liveFittingState"),
};

const lastEngage = new Map(); // `${botID}:${targetID}` -> ms
let lastScanAt = 0;

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_FIGHT_BACK || "1").trim() !== "0";
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

// Shield or armor left: a ship this healthy stands and fights.
function healthy(entity) {
  const condition = (entity && entity.conditionState) || {};
  const shield = Number(condition.shieldCharge ?? 1);
  const armorLeft = 1 - Number(condition.armorDamage ?? 0);
  return shield > 0.25 || armorLeft > 0.5;
}

function armament(bot, attached) {
  const shipID = positive(attached.entity.itemID);
  const items = deps.itemStore().listCharacterItems(bot.characterID, { locationID: shipID });
  const weapons = deps.fleet()._combatKit.weaponModules(items).length;
  const dronesInSpace = deps.combat().getControlledDrones(attached.scene, shipID).length;
  const dronesInBay = items.filter((item) => Number(item.flagID) === Number(deps.itemStore().ITEM_FLAGS.DRONE_BAY)).length;
  return { weapons, drones: dronesInSpace + dronesInBay, armed: weapons + dronesInSpace + dronesInBay > 0 };
}

// Lock, drones, guns and an orbit at fighting range. Returns what was used.
function engage(bot, targetEntityID, options = {}) {
  const targetID = positive(targetEntityID);
  if (!enabled() || !bot || !targetID) return { engaged: false, reason: "disabled-or-no-target" };
  const key = `${bot.characterID}:${targetID}`;
  if (!options.force && Date.now() - Number(lastEngage.get(key) || 0) < ENGAGE_REFRESH_MS) return { engaged: true, refreshed: false };
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return { engaged: false, reason: "not-in-space" }; }
  if (!attached || !attached.scene || !attached.entity) return { engaged: false, reason: "not-in-space" };
  const target = attached.scene.getEntityByID(targetID);
  if (!target) return { engaged: false, reason: "target-not-in-system" };
  const kit = armament(bot, attached);
  if (!kit.armed) return { engaged: false, reason: "unarmed" };
  lastEngage.set(key, Date.now());
  const session = attached.session;
  try { deps.space().lockTarget(bot, targetID); } catch (_) { /* a lock may already be running */ }
  let drones = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
  if (!drones.length && kit.drones) {
    try {
      const launched = deps.combat().launchDrones(bot, session, attached.scene, attached.entity.itemID);
      if (launched && launched.success) drones = launched.drones;
    } catch (_) { /* bay empty or out of bandwidth */ }
  }
  if (drones.length) {
    try { deps.drones().commandEngage(session, drones.map((drone) => Number(drone.itemID)), targetID); } catch (_) { /* retried */ }
  }
  let weapons = 0;
  try { weapons = deps.fleet()._combatKit.fireWeapons(bot, attached, targetID); } catch (_) { weapons = 0; }
  // Evasive: orbit at weapons range (or drone control range) rather than sit.
  const reach = Number(deps.fleet()._combatKit.weaponReach(bot, attached.entity.itemID)) || 0;
  const range = Math.max(2_500, Math.min(60_000, reach ? reach * 0.8 : DEFAULT_ORBIT_METERS));
  try { deps.spaceRuntime().orbit(session, targetID, range); } catch (_) { /* movement is best effort */ }
  return { engaged: true, drones: drones.length, weapons, orbitMeters: Math.round(range) };
}

function corporationOf(characterID) {
  const record = deps.characters().getCharacterRecord(positive(characterID)) || {};
  return { corporationID: positive(record.corporationID), allianceID: positive(record.allianceID) };
}

// A bot was hit by a pilot. Returns true when it stands and fights (the
// caller then does not send it home).
function respond(bot, attacker, scene, operation) {
  if (!enabled() || !bot || !attacker) return false;
  const attackerCharacterID = positive(attacker.session && (attacker.session.characterID || attacker.session.charid));
  try {
    deps.chat().onAttacked(bot, {
      attackerCharacterID,
      attackerName: String(attacker.session && attacker.session.characterName || attacker.itemName || "").slice(0, 80),
      systemID: positive(scene && scene.systemID),
      operationKind: operation && operation.kind,
    });
  } catch (_) { /* chat never blocks combat */ }
  try {
    require("./playerBotBrainBridge").noteEvent("attacked", {
      characterID: positive(bot.characterID), attackerCharacterID, systemID: positive(scene && scene.systemID),
      job: operation ? operation.kind : null,
    });
  } catch (_) { /* the brain is optional for decisions */ }
  const fighter = ["security", "piracy"].includes(bot.specialty) ||
    (operation && (operation.kind === "combat" || operation.kind === "mine"));
  if (!fighter) return false;
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return false; }
  if (!attached || !attached.entity || !healthy(attached.entity)) return false;
  const result = engage(bot, positive(attacker.itemID), { force: true });
  return result.engaged === true;
}

// ---------------------------------------------------------------- intruders

function systemOwners() {
  const owners = new Map();
  try {
    const claims = deps.claims().getClaims() || {};
    for (const [corporationID, systems] of Object.entries(claims)) {
      for (const systemID of systems || []) {
        const id = positive(systemID);
        if (!owners.has(id)) owners.set(id, new Set());
        owners.get(id).add(positive(corporationID));
      }
    }
  } catch (_) { /* no claims */ }
  return owners;
}

function security(systemID) {
  const system = require("../../space/worldData").getSolarSystemByID(systemID) || {};
  return Number(system.security);
}

function isNullsec(systemID) {
  return security(systemID) <= 0;
}

// Bots open fire first only in low and null security; highsec attacks are
// still answered (respond) but never started.
function isLowOrNull(systemID) {
  return security(systemID) < 0.45;
}

// Real players bots should go after, with the corporations that want them.
function findIntruders() {
  const owners = systemOwners();
  const out = [];
  for (const session of deps.sessions().getSessions()) {
    if (!session || session._playerBotActor === true || !session._space) continue;
    const characterID = positive(session.characterID || session.charid);
    const systemID = positive(session.solarsystemid2 || session.solarsystemid);
    if (!characterID || !systemID) continue;
    const scene = deps.spaceRuntime().getSceneForSession(session);
    const ship = scene && scene.getShipEntityForSession(session);
    if (!ship) continue;
    const player = corporationOf(characterID);
    const hunters = new Set();
    // Claimed nullsec: the owners hunt anyone not their own.
    if (isNullsec(systemID)) {
      for (const corporationID of owners.get(systemID) || []) {
        if (corporationID !== player.corporationID) hunters.add(corporationID);
      }
    }
    out.push({ characterID, systemID, scene, shipID: positive(ship.itemID), player, ownerCorporations: hunters, openFire: isLowOrNull(systemID) });
  }
  return out;
}

function scanIntruders(now = Date.now()) {
  if (!enabled() || now - lastScanAt < SCAN_MS) return 0;
  lastScanAt = now;
  const intruders = findIntruders();
  if (!intruders.length) return 0;
  const bySystem = new Map();
  for (const intruder of intruders) {
    if (!bySystem.has(intruder.systemID)) bySystem.set(intruder.systemID, []);
    bySystem.get(intruder.systemID).push(intruder);
  }
  let engaged = 0;
  for (const bot of roster()) {
    if (!bot || bot.status === "paused" || bot.autonomyPaused === true) continue;
    const presence = deps.space().getBotPresenceInfo(bot);
    if (!presence || !presence.inSpace) continue;
    const here = bySystem.get(positive(presence.solarSystemID));
    if (!here) continue;
    const corporationID = positive(bot.corporationID);
    for (const intruder of here) {
      const owner = intruder.ownerCorporations.has(corporationID);
      let hostile = false;
      if (intruder.openFire) {
        try { hostile = deps.grievance().isHostileCorporation(corporationID, intruder.player.corporationID); } catch (_) { hostile = false; }
      }
      if (!owner && !hostile) continue;
      intruder.hunters = Number(intruder.hunters || 0);
      if (intruder.hunters >= MAX_HUNTERS_PER_INTRUDER) continue;
      // Only fighting pilots go hunting: security, piracy and armed miners.
      if (!["security", "piracy"].includes(bot.specialty)) {
        const job = deps.operations().getOperation(bot.characterID);
        if (!job || job.kind !== "mine") continue;
      }
      const result = engage(bot, intruder.shipID);
      if (!result.engaged) continue;
      intruder.hunters += 1;
      engaged += 1;
      try { deps.operations().setDefensiveCombatTarget(bot.characterID, intruder.shipID, owner ? "intruder in claimed space" : "hostile pilot"); } catch (_) { /* non-combat jobs keep working */ }
      if (intruder.hunters === 1) {
        try { deps.chat().onIntruder(bot, { intruderCharacterID: intruder.characterID, systemID: intruder.systemID, claimed: owner }); } catch (_) { /* chat is best effort */ }
      }
      break;
    }
  }
  return engaged;
}

module.exports = {
  engage,
  respond,
  scanIntruders,
  _testing: { healthy, findIntruders, systemOwners, reset() { lastEngage.clear(); lastScanAt = 0; }, deps },
};
