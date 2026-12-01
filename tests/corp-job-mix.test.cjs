"use strict";

// Each bot corporation keeps its own trade for most members and a share of
// them take up other jobs (security to guard its miners, haulers, builders).
// Nobody changes corporation; a pilot gets its new job's skill profile.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const mix = require(path.join(__dirname, "../integration/server/server/src/services/playerbots/playerBotCorpMixRuntime.js"));

function world(size = 100) {
  const bots = [];
  for (let i = 0; i < size; i += 1) {
    bots.push({ characterID: 1000 + i, characterName: `Pilot ${i}`, specialty: "planetary", corporationID: 98000003, specialtyCorporationID: 98000003, status: "idle", founder: i === 0 });
  }
  bots.push({ characterID: 5000, characterName: "Guard Home", specialty: "security", corporationID: 98000004, specialtyCorporationID: 98000004, status: "idle" });
  const changed = [];
  const reprofiled = [];
  const busy = new Set([1001, 1002]);
  mix._testing.setDeps({
    bots: () => ({
      getPlanningRoster: () => bots,
      setBotSpecialty: (id, specialty) => {
        const bot = bots.find((entry) => entry.characterID === id);
        changed.push([id, specialty]);
        bot.specialty = specialty;
        return { success: true, bot: { ...bot } };
      },
    }),
    corporations: () => ({ getCorporationRecord: (id) => ({
      98000003: { corporationID: 98000003, foundingOperationID: "evejs-playerbots:planetary", ceoID: 1000 },
      98000004: { corporationID: 98000004, foundingOperationID: "evejs-playerbots:security", ceoID: 5000 },
    })[id] || null }),
    characters: () => ({ getCharacterRecord: (id) => ({ stationID: busy.has(id) ? 0 : 60003760 }) }),
    operations: () => ({ getOperation: () => null }),
    cycles: () => ({ getCycle: () => null }),
    fleets: () => ({ isEnrolled: () => false }),
    provisioning: () => ({ reprofileForSpecialty: (bot) => { reprofiled.push([bot.characterID, bot.specialty]); return 3; } }),
    log: () => ({ info() {} }),
  });
  return { bots, changed, reprofiled, busy };
}

test("a planetary corporation turns a share of its pilots to security, industry and trade work", () => {
  const w = world(100);
  let total = 0;
  for (let pass = 0; pass < 5; pass += 1) total += mix.pass().changes;
  const counts = {};
  for (const bot of w.bots.filter((entry) => entry.corporationID === 98000003)) counts[bot.specialty] = (counts[bot.specialty] || 0) + 1;
  assert.equal(counts.security, 10);
  assert.equal(counts.industry, 5);
  assert.equal(counts.trade, 5);
  assert.equal(counts.planetary, 80);
  assert.equal(total, 20);
  assert.deepEqual(w.reprofiled.length, 20, "each pilot gets its new job's skills");
  // Nobody moved corporation; the CEO founder and pilots in space kept their job.
  assert.ok(w.bots.every((bot) => bot.corporationID === bot.specialtyCorporationID));
  assert.equal(w.bots[0].specialty, "planetary");
  assert.equal(w.bots[1].specialty, "planetary");
  assert.equal(w.bots[2].specialty, "planetary");
  // Done: another pass changes nothing.
  assert.equal(mix.pass().changes, 0);
  mix._testing.resetDeps();
});

test("pirate corporations take no security pilots, and lawful ones no pirates", () => {
  assert.equal(mix.MIX.piracy.security, undefined);
  for (const [specialty, shares] of Object.entries(mix.MIX)) {
    assert.equal(shares.piracy, undefined, `${specialty} takes no pirates`);
    assert.equal(shares[specialty], undefined);
  }
});
