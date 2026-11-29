# Playerbots brain

A language model that gives the playerbots a voice and a player's judgment,
running outside the EveJS server. The `playerbots-brain` container (part of the
playerbots add-on) talks to an Ollama model, on this machine or another one.

## What it does

- **Chat, always.** A bot that is attacked or interrupted calls for help in
  local and corp chat and talks back to the attacker. Hunters announce
  intruders in claimed space. Bots answer players who talk in local (one reply
  per system every 30 s) and banter with each other a few times an hour where
  players can hear. The model writes every line for that bot.
- **Decisions.** For bots within 3 jumps of a player the model picks the next
  job (mining, industry, trade, planetary, combat). Every 15 minutes it sets
  each bot corporation's priorities (dashboard priorities still win). Armed
  corpmates engage an attacker. The server's own rules decide whenever the
  brain is slow, paused or off.
- **Light on the server.** The server queues small JSON events and posts them
  once a second; it never waits for the brain to do game work.
- **Quiet when the GPU is busy.** When a model named in `BRAIN_PAUSE_WHEN_LOADED`
  (gemma4 by default) is loaded on the Ollama server, the brain stops sending
  work. One bot in each system with players says the brain is offline, bots
  use short built-in lines, and they say so again when it is back.

## Setup (Ollama behind Open WebUI on another machine)

In `.env` next to `compose.yaml`:

```
BRAIN_OLLAMA_URL=http://<server>:3000/ollama
BRAIN_OLLAMA_API_KEY=<Open WebUI API key>
BRAIN_MODEL=qwen2.5:14b
BRAIN_PAUSE_WHEN_LOADED=gemma4
EVEJS_PLAYER_BOTS_BRAIN_URL=http://playerbots-brain:26010
```

Create the key in Open WebUI under Settings, Account, API Keys (an admin turns
API keys on under Admin Settings, General). A bare Ollama works too:
`BRAIN_OLLAMA_URL=http://<server>:11434` and no key. The brain pulls the model
on first start if the server does not have it.

To run Ollama on this machine instead, add `addons/playerbots/brain/compose.override.yaml`
to the compose files and set `BRAIN_OLLAMA_URL=http://playerbots-ollama:11434`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `BRAIN_OLLAMA_URL` | empty | Ollama (or Open WebUI `/ollama`) address; empty leaves the brain idle |
| `BRAIN_OLLAMA_API_KEY` | empty | Open WebUI API key, when going through Open WebUI |
| `BRAIN_MODEL` | `qwen2.5:14b` | Decisions: job picks, corp strategy, personalities |
| `BRAIN_CHAT_MODEL` | `BRAIN_MODEL` | Chat lines; a different model here means two models share the GPU |
| `BRAIN_JOB_DECISION_MS` | `180000` | How often job picks run for bots near players |
| `BRAIN_MEMORY_FILE` | `/data/brain-memory.json` | Grudges, conversations, personalities and corp intel (volume `playerbots-brain-memory`) |
| `BRAIN_BLOCKLIST_FILE` | empty | Extra patterns, one per line, for the line filter |
| `BRAIN_KEEP_ALIVE` | `10m` | How long the model stays in VRAM after the last request |
| `BRAIN_PAUSE_WHEN_LOADED` | `gemma4` | Comma list of models that make the bots go quiet when loaded |
| `BRAIN_LINE_TIMEOUT_MS` | `8000` | Longest the brain waits for one chat line |
| `BRAIN_CONCURRENCY` | `2` | Chat lines written at once |
| `EVEJS_PLAYER_BOTS_BRAIN_URL` | empty | Where the server finds the brain (`http://playerbots-brain:26010`); empty turns it off |
| `EVEJS_PLAYER_BOTS_BRAIN_CHAT_WAIT_MS` | `9000` | How long a bot waits for a written line before a built-in one |

GPU use on a Titan RTX with qwen2.5:14b: about 9 GB of VRAM while active and
roughly 5 to 10 % of the GPU's time with one player online. A 27B chat model
next to a 14B decision model (about 17 GB + 9 GB) does not fit in 24 GB, so
Ollama swaps them: the first line after a decision batch can take several
seconds, and a line that misses the wait uses a built-in one. Job decisions
are batched every 3 minutes to keep swaps rare.

The dashboard's Brain page shows status, recent lines and decisions, the worst
grudges, and pauses the brain.
