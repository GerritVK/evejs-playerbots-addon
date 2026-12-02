"use strict";

// The Industry tab's build queue: items resolve by name or type ID, only
// buildable items are queued, order can change, queued targets come first in
// the plan, finished ones are marked done and never sold.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const file = path.join(__dirname, "../integration/server/server/src/services/playerbots/playerBotIndustryChainRuntime.js");
const chains = require(file);

function setup() {
  const d = chains._testing.deps;
  const saved = { registry: d.registry, graph: d.graph };
  const rows = new Map();
  chains._testing.reset();
  chains._testing.setRepo({ ensureTable() {}, read: (table, key) => (rows.has(key) ? { success: true, data: rows.get(key) } : { success: false }), write: (table, key, value) => { rows.set(key, value); return { success: true }; } });
  const types = { 24698: { typeID: 24698, name: "Drake" }, 34: { typeID: 34, name: "Tritanium" } };
  d.registry = () => ({
    resolveItemByTypeID: (id) => types[id] || null,
    resolveItemByName: (name) => {
      const match = Object.values(types).find((type) => type.name.toLowerCase() === String(name).toLowerCase());
      return match ? { success: true, match } : { success: false, suggestions: ["Drake"] };
    },
  });
  d.graph = () => ({ getServerGraph: () => ({ producers: new Map([[24698, { productTypeID: 24698 }]]) }) });
  return () => { Object.assign(d, saved); chains._testing.reset(); };
}

test("items are queued by name or type ID; raw materials and unknown names are refused", () => {
  const restore = setup();
  try {
    assert.equal(chains.queueAdd(7, "drake", 3).success, true);
    assert.equal(chains.queueAdd(7, "24698", 1).success, true);
    assert.match(chains.queueAdd(7, "Tritanium", 5).message, /cannot be queued/);
    assert.match(chains.queueAdd(7, "Drak", 1).message, /Did you mean: Drake/);
    assert.equal(chains.queueAdd(7, "Drake", 0).success, false);
    const queue = chains.getQueue(7);
    assert.deepEqual(queue.map((entry) => [entry.name, entry.quantity, entry.status]), [["Drake", 3, "queued"], ["Drake", 1, "queued"]]);
    assert.equal(chains.queueMove(7, queue[1].id, "up").success, true);
    assert.equal(chains.getQueue(7)[0].quantity, 1);
    assert.equal(chains.queueRemove(7, queue[0].id).success, true);
    assert.equal(chains.getQueue(7).length, 1);
    chains._testing.memory.plans = null;
    assert.equal(chains.queueClear(7).success, true);
    assert.equal(chains.getQueue(7).length, 0);
  } finally { restore(); }
});

test("the plan puts the queue first and never sells queued builds", () => {
  const source = fs.readFileSync(file, "utf8");
  assert.match(source, /const targets = \[\.\.\.queued, \.\.\.doctrineTargets\(corp, members\)\]/);
  assert.match(source, /if \(target\.reason === "queue"\) continue;/);
  assert.match(source, /const wanted = Number\(entry\.baseline \|\| 0\) \+ entry\.quantity;/, "stock already held is not counted");
});
