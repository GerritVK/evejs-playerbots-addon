"use strict";

// The HQ steward: one industry or trade pilot per bot corporation, kept by
// the director at the HQ; events move its next propaganda broadcast up.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const steward = require(path.join(__dirname, "../integration/server/server/src/services/playerbots/playerBotHqStewardRuntime.js"));

function stub(members) {
  const d = steward._testing.deps;
  const saved = { ...d };
  d.bots = () => ({ getPlanningRoster: () => members, getBotByCharacterID: (id) => members.find((bot) => bot.characterID === id) || null });
  d.orders = () => ({ managedSpecialty: (id) => (id === 1 ? "industry" : ""), getOrders: () => [] });
  steward._testing.reset();
  return () => Object.assign(d, saved);
}

test("one steward per bot corporation, from a job it has more than one pilot in; none for player corporations", () => {
  const members = [
    { characterID: 10, corporationID: 1, specialty: "security" },
    { characterID: 11, corporationID: 1, specialty: "industry" },
    { characterID: 12, corporationID: 1, specialty: "industry" },
    { characterID: 13, corporationID: 1, specialty: "trade" },
    { characterID: 14, corporationID: 1, specialty: "planetary" },
    ...[20, 21, 22, 23, 24].map((id) => ({ characterID: id, corporationID: 2, specialty: "industry" })),
  ];
  const restore = stub(members);
  try {
    steward._testing.choose(Date.now());
    assert.equal(steward.stewardOf(1), 11);
    assert.equal(steward.stewardOf(2), 0, "a player corporation gets no steward");
    assert.equal(steward.isSteward(11), true);
    assert.equal(steward.isSteward(13), false, "the only trader keeps trading");
  } finally { restore(); }
});

test("a kill or a war moves the next broadcast up, no sooner than five minutes after the last", () => {
  const members = [11, 12, 13, 14, 15].map((id) => ({ characterID: id, corporationID: 1, specialty: "industry" }));
  const restore = stub(members);
  try {
    steward._testing.choose(Date.now());
    const note = steward._testing.noteFor(1);
    note.spokeAt = Date.now();
    note.nextSpeakAt = Date.now() + 40 * 60_000;
    assert.equal(steward.onCorpEvent(1, "we scored a kill"), true);
    assert.ok(note.nextSpeakAt <= Date.now() + 5 * 60_000 + 50);
    assert.deepEqual(note.events, ["we scored a kill"]);
    assert.equal(steward.onCorpEvent(2, "not ours"), false);
  } finally { restore(); }
});
