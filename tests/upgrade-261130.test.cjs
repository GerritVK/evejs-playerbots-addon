"use strict";

// EveJS 261130.2: the server's heap cap comes from .env, and a save fresh from
// the schema 36 upgrade (rollback-journal mode) switches to WAL on first start
// without failing on a busy database.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const overlay = path.resolve(__dirname, "../integration/server");

test("the entrypoint passes EVEJS_SERVER_MAX_OLD_SPACE_MB to both server starts", () => {
  const text = fs.readFileSync(path.join(overlay, "docker/entrypoint.sh"), "utf8");
  assert.equal((text.match(/--max-old-space-size="\$\{EVEJS_SERVER_MAX_OLD_SPACE_MB:-8192\}"/g) || []).length, 2);
});

test("the save store retries the WAL switch while the database is busy", () => {
  const text = fs.readFileSync(path.join(overlay, "server/src/gameStore/sqliteStore.js"), "utf8");
  assert.match(text, /db\.pragma\("journal_mode = WAL"\);\s*\n?\s*break;/);
  assert.match(text, /SQLITE_BUSY/);
});
