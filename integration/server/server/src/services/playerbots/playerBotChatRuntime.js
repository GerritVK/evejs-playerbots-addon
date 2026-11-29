"use strict";

// Bots talk. When a pilot attacks a bot or breaks up its work, the bot always
// says something in local: it calls its corpmates in, and it talks back to
// the attacker. Lines come from the brain add-on (a local Ollama model, see
// addons/playerbots/brain) when it is running and answers in time; the canned
// lines here are only the emergency fallback, so a bot is never silent.
//
// One line per bot per incident window keeps local readable.

const SPEAK_EVERY_MS = 45_000;
const said = new Map(); // characterID -> ms

const CANNED = Object.freeze({
  aid: [
    "{corp}, I'm tackled in {system}, need help now!",
    "Under attack by {attacker} in {system}, any {corp} in range?",
    "Hostile on me in {system}. Bring everything.",
  ],
  taunt: [
    "{attacker}, you picked the wrong miner.",
    "Bold move, {attacker}. My corp is already on the way.",
    "{attacker}, enjoy it while it lasts.",
    "That all you've got, {attacker}?",
  ],
  intruder: [
    "{attacker} is in our space. Engaging.",
    "Hostile {attacker} spotted in {system}. All hands, tackle on sight.",
    "You don't belong here, {attacker}.",
  ],
  reply: [
    "o7",
    "Busy, ask me later.",
    "Fly safe.",
    "Not now, {attacker}, I'm working.",
  ],
});
const BRAIN_OFF_NOTICE = "Brain offline. Running on autopilot until it is back.";
const BRAIN_ON_NOTICE = "Brain back online.";

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  chatHub: lazy("../chat/chatHub"),
  brain: lazy("./playerBotBrainBridge"),
  characters: lazy("../character/characterState"),
  corporations: lazy("../corporation/corporationState"),
  worldData: lazy("../../space/worldData"),
};

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function context(bot, extra = {}) {
  const character = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
  const corporation = deps.corporations().getCorporationRecord(positive(character.corporationID)) || {};
  const system = deps.worldData().getSolarSystemByID(positive(extra.systemID || character.solarSystemID)) || {};
  const attacker = extra.attackerCharacterID || extra.intruderCharacterID
    ? deps.characters().getCharacterRecord(positive(extra.attackerCharacterID || extra.intruderCharacterID)) || {}
    : {};
  return {
    name: bot.characterName,
    corp: corporation.tickerName || corporation.corporationName || "corp",
    system: system.solarSystemName || system.name || "here",
    attacker: extra.attackerName || attacker.characterName || "pilot",
    specialty: bot.specialty,
    job: extra.operationKind || null,
  };
}

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ""));
}

function canned(kind, values, seed) {
  const lines = CANNED[kind] || CANNED.taunt;
  return fill(lines[Math.abs(Math.trunc(seed)) % lines.length], values);
}

// Local, and for calls for aid the corporation channel too.
function speak(bot, text, options = {}) {
  const message = String(text || "").replace(/\s+/g, " ").trim().slice(0, 240);
  if (!message) return false;
  const session = deps.space().getActorSession(bot);
  try { deps.chatHub().joinLocalChannel(session); } catch (_) { /* already a member */ }
  deps.chatHub().broadcastLocalMessage(session, message);
  if (options.corp) {
    try {
      const chat = require("../../_secondary/chat/chatRuntime");
      const corporationID = positive(session.corporationID || session.corpid || bot.corporationID);
      if (corporationID) {
        chat.ensureCorpChannel(corporationID);
        try { chat.joinChannel(session, `corp_${corporationID}`); } catch (_) { /* already joined */ }
        chat.sendChannelMessage(session, `corp_${corporationID}`, message);
      }
    } catch (_) { /* corp chat is a bonus */ }
  }
  return true;
}

// Ask the brain for the line; fall back to the canned one in an emergency.
async function say(bot, kind, values, options = {}) {
  const id = positive(bot.characterID);
  if (Date.now() - Number(said.get(id) || 0) < SPEAK_EVERY_MS) return null;
  said.set(id, Date.now());
  let text = kind === "brain" && values && values.text ? String(values.text) : null;
  // While the brain is paused (another model owns the GPU) bots use their
  // built-in lines without asking.
  if (!text && !deps.brain().paused()) {
    try { text = await deps.brain().requestLine(bot, kind, values); } catch (_) { text = null; }
  }
  if (!text) text = canned(kind, values, id + Date.now() / 60_000);
  try { speak(bot, text, { corp: kind === "aid" || options.corp === true }); } catch (_) { return null; }
  return text;
}

function onAttacked(bot, details = {}) {
  const values = context(bot, details);
  // Two things a player would say: a call for help, then a word for the attacker.
  return say(bot, "aid", values).then((first) => {
    if (!first) return first;
    said.delete(positive(bot.characterID));
    return say(bot, "taunt", values);
  });
}

function onIntruder(bot, details = {}) {
  return say(bot, "intruder", context(bot, details), { corp: true });
}

// A player spoke in local where this bot is.
function onPlayerLocal(bot, details = {}) {
  return say(bot, "reply", { ...context(bot, { attackerCharacterID: details.authorCharacterID }), heard: String(details.message || "").slice(0, 200) });
}

// The brain went offline or came back: one bot per system with players says so.
function announceBrainState(online, bots) {
  for (const bot of bots || []) {
    try { speak(bot, online ? BRAIN_ON_NOTICE : BRAIN_OFF_NOTICE); } catch (_) { /* next system */ }
  }
}

module.exports = {
  CANNED,
  announceBrainState,
  onAttacked,
  onIntruder,
  onPlayerLocal,
  say,
  _testing: { canned, fill, said, deps },
};
