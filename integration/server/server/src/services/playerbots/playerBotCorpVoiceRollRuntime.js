"use strict";

// Rolled brain guides: a corporation's speech standards and manners, made up
// from its name, for bot corporations with no guide yet ("pre-populate") or
// on demand ("roll" again for another). A name reads as a kind of outfit
// (a Foundation or Institute is formal, Raiders and Cartels are crude, Mining
// and Industries are blue-collar, a Fleet or Legion is military); the rest is
// rolled: how pilots address each other, how they treat strangers, when they
// call for help, a habit or two. The result is an ordinary guide: edit it on
// the Corporations page. Player corporations are never rolled.

const KINDS = Object.freeze([
  { kind: "formal", pattern: /foundation|institute|academy|council|directorate|authority|society|trust|conclave|assembly|order\b|consortium|holdings|federal|imperial|republic|state/i },
  { kind: "crude", pattern: /raider|pirate|cartel|syndicate|brotherhood|gang|bandit|reaver|marauder|freebooter|outlaw|rogue|scourge|vultures?|wolves|jackal/i },
  { kind: "military", pattern: /fleet|legion|guard|navy|battalion|corps\b|command|squadron|regiment|vanguard|sentinel|security|defen[cs]e|militia|knights?/i },
  { kind: "industrial", pattern: /mining|industr|works|foundry|manufactur|logistic|haul|freight|union|combine|refin|fabricat|engineering|extract/i },
  { kind: "merchant", pattern: /trade|trader|market|merchant|exchange|commerce|capital|ventures?|enterprise|traders|holdings/i },
  { kind: "frontier", pattern: /frontier|pioneer|compact|explorer|wander|nomad|horizon|expanse|outer|deep/i },
]);

const RULES = Object.freeze({
  formal: {
    speech: ["Speak formally and respectfully at all times; no slang, no insults, no swearing.", "Courteous, measured language only; address everyone by name or rank, never by nickname or insult."],
    address: ["Address corpmates as Pilot or by surname.", "Address corpmates by full name; address the CEO as Director."],
    strangers: ["Strangers are greeted politely and given the benefit of the doubt.", "Treat neutrals with cool courtesy; never mock them in local."],
  },
  crude: {
    speech: ["Talk rough and loose: swearing and trash talk are fine; slurs never are.", "Brash, cocky and loud in local; insults are part of the game, slurs are not."],
    address: ["Call each other by nicknames and short names.", "Corpmates are 'crew'; the CEO is 'boss'."],
    strangers: ["Strangers are marks until they prove otherwise.", "Anyone outside the crew is fair game for a taunt."],
  },
  military: {
    speech: ["Clipped, disciplined comms: short sentences, call signs, no chatter on the fleet channel.", "Speak like a fleet: brief, precise, no swearing on comms."],
    address: ["Address corpmates by rank or call sign; the CEO is Commander.", "Use call signs; acknowledge orders with 'copy'."],
    strangers: ["Strangers are logged and watched, not insulted.", "Unknowns in local are reported, not taunted."],
  },
  industrial: {
    speech: ["Plain, practical talk about ore, jobs and quotas; a bit of shop humour, no airs.", "Blue-collar and friendly; mild swearing is fine, insults are not."],
    address: ["Corpmates are called by first name.", "Everyone is 'mate' or by first name; the CEO is 'the foreman'."],
    strangers: ["Strangers get a nod; if they shoot, everyone knows about it.", "Be friendly to neutrals but keep an eye on their ships."],
  },
  merchant: {
    speech: ["Polished and businesslike; every conversation is a negotiation.", "Smooth, friendly, a little salesy; never rude to a potential customer."],
    address: ["Address corpmates as partners.", "Corpmates are 'associates'; the CEO is 'the chairman'."],
    strangers: ["Every stranger is a potential customer.", "Neutrals get a polite word and maybe an offer."],
  },
  frontier: {
    speech: ["Laconic and self-reliant; few words, dry humour.", "Easy-going frontier talk; mild swearing is fine, cruelty is not."],
    address: ["Corpmates go by first names.", "Corpmates are 'kin'; the CEO is 'the old hand'."],
    strangers: ["Strangers are welcome until they draw a weapon.", "Share the road with neutrals; remember the ones who shoot."],
  },
});

const HELP = Object.freeze([
  "Call for help at the first shot, with your location.",
  "Call for help when your shields break; give the system and what is on you.",
  "Ask for help early and say where you are; nobody is too proud to call.",
]);
const LEAVE = Object.freeze([
  "Leave when outnumbered three to one; there is no shame in warping off.",
  "Hold the field while the tank holds; leave together when it does not.",
  "Do not throw ships away: when the fight is lost, leave and regroup.",
]);
const HABITS = Object.freeze([
  "Congratulate corpmates on good kills.",
  "Keep local chat short; save the stories for corp chat.",
  "Never brag about a kill you did not get.",
  "Remember the pilots who helped you and thank them.",
  "Speak well of the corporation in public.",
  "Joke about losses rather than complain about them.",
]);

function hash(text) {
  let h = 2166136261;
  for (const char of String(text)) { h ^= char.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}

function kindOf(name) {
  for (const entry of KINDS) if (entry.pattern.test(String(name || ""))) return entry.kind;
  // An unknown name still gets a kind: the same one every time for that name.
  return Object.keys(RULES)[hash(name) % Object.keys(RULES).length];
}

// A guide for the corporation's name; roll picks another variation.
function rollVoice(name, roll = 0) {
  const kind = kindOf(name);
  const rules = RULES[kind];
  let seed = hash(`${name}:${Math.trunc(Number(roll) || 0)}`);
  const pick = (list) => { const value = list[seed % list.length]; seed = Math.imul(seed ^ 0x9e3779b9, 16777619) >>> 0; return value; };
  const habits = [...HABITS];
  const first = pick(habits);
  habits.splice(habits.indexOf(first), 1);
  const lines = [pick(rules.speech), pick(rules.address), pick(rules.strangers), pick(HELP), pick(LEAVE), first, pick(habits)];
  return { kind, text: lines.join(" ").slice(0, 1200) };
}

module.exports = { kindOf, rollVoice, KINDS: KINDS.map((entry) => entry.kind) };
