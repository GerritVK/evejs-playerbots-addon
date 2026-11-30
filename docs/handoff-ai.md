# HANDOFF (AI-readable, compressed) — EveJS Playerbots, 2026-11-29 23:10 America/Denver

## 0. Read first
- User: Indra (Bowers Creative, San Diego). Tone: terse, no filler. Grill (AskUserQuestion, ≤4 Qs, recommended option first) BEFORE non-trivial behavior changes; pure bug fixes/logging may proceed. User rebuilds/restarts themselves.
- HARD RULES: do NOT use computer-use/screen ("don't use my pc"). device_bash file access to C:\EVE is OK. Never commit API keys. No slur prompts; never remove slur filter. Posts/PRs only when asked. Minimize tokens. Docs → offer Word/PDF (pandoc→docx→soffice). Prefs mention a Claudette folder (ABOUT ME/, OUTPUTS/<project>) — not connected in these sessions.
- Code changes need a rebuild: user runs `C:\EVE\evejs-261126.2\RebuildPlayerbots.bat` (code baked into `evejs-local` image). Territory-map add-on serves files live (no rebuild).
- Logs: user runs `PlayerbotsLogs.bat` → `_local\playerbots-logs.txt` (2h warnings/errors + last 400 server lines + brain/add-on). NEW: perf record `_local\playerbots-perf\perf-YYYY-MM-DD.jsonl` (1 JSON line/min) + `profile-*.json|.cpuprofile` — readable directly via device_bash; no user action needed.

## 1. Locations
- Repo: /home/claude/evejs-playerbots-addon, branch `industry-chains`, remotes origin=ubermidas/evejs-playerbots-addon (push), upstream=kroryan/evejs-playerbots-addon. HEAD 6ecc2d0. Version 0.2.152 (Windows pkg 0.2.152.18).
- Territory map add-on: /home/claude/evejs-territory-map v0.5.0 (commit 4d9d3fb; "Simulated" map mode).
- Base server for tests: EVEJS_ROOT=/home/claude/combined261126; compat tree /home/claude/untrusted/z261126/tree.
- Live install (device): C:\EVE\evejs-261126.2 = `$HOME/mnt/EVE/evejs-261126.2` in device_bash. Updates staged in C:\EVE\_updates\261125.3\.
- gh: GraphQL blocked; REST to kroryan repo blocked (no add_repo). Use `git fetch https://github.com/kroryan/evejs-playerbots-addon.git pull/N/head:prN` to read PRs.

## 2. Build / test / deploy (exact)
```
cd /home/claude/evejs-playerbots-addon
python3 tools/playerbots/build-addon-package.py --compat-root /home/claude/untrusted/z261126/tree   # updates integration/manifest.json (run first if files added/deleted)
python3 tools/playerbots/build-windows-native.py
EVEJS_ROOT=/home/claude/combined261126 timeout 500 node --test tests/*.test.cjs    # last: 309 pass 0 fail
```
Deploy: copy changed files (integration/server/server/* → server/*; addons/* → addons/*; NEVER copy repo-root compose.override.yaml to the install root — Docker auto-loads it; only addons/playerbots/compose.override.yaml) into /tmp/rX, `tar -czf /mnt/user-data/outputs/rX.tgz -C /tmp/rX .`, device_commit_files → C:\EVE\_updates\261125.3\rX.tgz, device_bash: extract to _rX, `cp -r . $HOME/mnt/EVE/evejs-261126.2/`, then update `.playerbots-install-state.json` (installedSha256[relpath]=sha256, add to managedFiles). Script pattern used each time (python walk + hashlib). Last deploy r_merge (48 files) = HEAD 6ecc2d0. A stray root compose file was moved to `_to_delete\compose.override.yaml.from-update` (user may delete).
Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` + `Claude-Session: https://claude.ai/code/session_01Ekah76DZMeuoRuqvPECNTP` (new session will get its own).

## 3. Live state (as of 22:28 logs, before latest 3 rebuild-pending changes)
- Roster 5000. ~1200 online, ~600 working + ~600 travelling. Main-thread lag p50≈2 s (scheduler IPC round trips 1.7–6 s, exec 0.01 ms). Director working cap pinned at floor 1000 (lag > lag limit 1000 ms; grows only < 400 ms). Scheduler 24/24 dispatch, step start delay p95 ≈335 s. Space ticks 1–2.4 s in ~13/3743 ticks, 75–95 systems with bots, mostly 0 humans. Director pass idle avg 9.6 s (mostly lag waits). Upkeep cycle 460 bots/18 min. autonomy.chunk.global 102–153 s. Startup 268 s for 5000 bots (53.7 s/1000) → 15-min lease covers ~16k bots; 25k needs ~30 min lease or faster startup.
- User has NOT yet confirmed rebuild with: perf record, quiet-from-space, upkeep groups, director index cache, PR #34/#35 merge. NEXT ACTION: after user rebuilds and ~30 min runtime, read `_local/playerbots-perf/*.jsonl` + profiles; find real main-thread hogs; grill; fix.
- Possible saved dashboard "Work slots"=5000 overriding new 25000 default (tell user to raise in Settings).

## 4. Architecture (what exists now)
- Director process (playerBotDirectorProcess.worker.js + Planner + ProcessRuntime): snapshot every 5 s; pace = idle/180 per tick (min 5, max 120); batch halves if its OWN main-thread time >3 s (wall−parked−waits), →2 if >8 s; even specialty mix; retry 90 s doubling ≤30 min; cap = lag-based (−10%/30 s if lag>limit; +10%+20 if <40% limit; floor setting; ceiling = Work slots/maxConcurrentWork); headroom = cap − working. Fallback when nothing fits: haul / T1 rat / log off. Process down → no new jobs. Holding watchdog: same reason 20 min → stop (25/tick; cycles via stopCycle; running builds skipped; refused stops back off 20 min).
- Online/sessions: "online means working" via priorityOnly connection plan. Groups: human-controlled, admitted(10-min TTL), test, fleet, humanCorp, bots in PLAYER'S OWN system, LIVE work, 1–3 jump ring (ring new sessions ≤400/30 s, 200 if lag>limit/2, 50 if >limit). Dormancy (playerBotDormancyRuntime): docked pilot whose work is simulated (simTrip/simSite/simCollect/simHop/quiet trip), manufacturing (wake at job endDate), or holding (wake 10 min) → unregistered session between steps; step job scheduled at wake; arrival watcher (5 s) wakes jobs where a player arrives (wakeIndustryCycleStep→wakeEarlier) + triggers reconcile. Sleeping bots shown online (onlineStatusRuntime.isCharacterOnline → space.isShownOnline; logoff notify suppressed while working). Director page "Working offline".
- Limits: roster/maxOnline/Work slots up to 25,000 (MAX_ROSTER/MAX_ONLINE/HARD_MAX_CONNECTED); compose MAX_ONLINE 5000, MAX_CONCURRENT_WORK 25000, MAX_PER_SYSTEM 100, lease EVEJS_PERSISTENCE_OWNER_LEASE_MS=900000; old global work cap no longer pauses work in process mode. Seeding unchanged (5/15 s; user chose keep).
- Upkeep (add-on cycle): industry/trade/planetary + queued resource owners; offline upkeep pilots check in ~every 4 h (spread over 4 h after restart, ≤500 admits/cycle); NOW 25 pilots per step (cycle.groups leader→members; runAutonomyChunk memberIDs).
- Simulation (out of sight = no player within 3 jumps): mining, patrols/anomalies, piracy/escort/gate-camp/war/null roams (camps/roams earn 0), missions (security site paper, objective marked before pay), PI collect, local hop 60 s, quiet travel 45 s/jump (now ALSO from space: jump-dock unseen in current system then paper trip; drones out → stays live; EVEJS_PLAYER_BOTS_QUIET_FROM_SPACE=0 off). Calibration per kind:band (+ mission per level l1–l4), 70% pay until 5 live runs; live learning counts pending bounties (bounties pay every 20 min). paperLoss: killmail with full items (hull+fit+cargo), pilot charged up to balance, corp refund capped at charge (chargedFor(killID)). Paper bot wars: 10 s rounds, retreat at ≤2/3 strength or outgunned 2:1; victims' patrols end (go home); all fights resolved before awaits.
- Missions: L1–L4 by standings (server canCharacterUseAgent) and ship tier (LEVEL_BY_TIER [1,1,2,3,3,4]; haulers/miners any level else ≤2); live limit 12 only for missions near players; live fights use shared combat step first, PR#35 tactical engine fallback, drones last.
- Combat: shared combat step (playerBotCombatStepRuntime) leads all fights (roles from fit, movement, focus/doomed switching, logi, tackle); fires via fleet kit fireWeapons → PR#35 tactical engine (noManeuver) when smart AI on (active tank, cap, EWAR, charges); our pickAmmo skipped when smart AI on. Patrol sustained/opening & fleet attack: our gunSupport first, tactical engine fallback.
- Doctrines: ours (FitALL catalog, tiers 1–5, 8 families, market-stocked, rejects, GM outfit, implants) first: catalog rung leads matchingRoleRungs; doctrineStep before PR#35 selectPilotLadder. PR#35 ladders/module substitution as fallback. Skill profile v22 kept (need-based; trims >300 skills, 200/pass).
- Brain (playerbots-brain container, Ollama qwen2.5:14b decisions / 27B chat): bridge REQUEST 20 s, line wait 30 s, poll 2 s, last 8 local lines context, botsInSystem index 5 s; slur filter.
- Perf tooling: playerBotPerfLogRuntime (minute JSONL: telemetry snapshot + sessions + work split + director + steps by kind/stage + upkeep parts + assign.<kind> own times + 20 slowest steps; keep 3 days; EVEJS_PLAYER_BOTS_PERF_DIR=/var/lib/evejs-playerbots-perf bound to ./_local/playerbots-perf; EVEJS_PLAYER_BOTS_PERF_LOG=0 off). playerBotProfilerRuntime (inspector CPU profile; `/playerbots test profile [s]`; auto 60 s when lag>limit 5 min, ≤ every 30 min; logs WARN "Profile …" lines; saves summary+raw). Startup log "Startup timing: N bots … s per 1,000".
- Merged upstream PRs (bigbang20061, open, unmerged upstream): #34 perf (durable flushes, indexed task/roster/market, route memo frozen routes, gate-jump shaper 4/100 ms & 2 arrivals/system, compute worker pool EVEJS_PLAYERBOTS_COMPUTE_WORKERS=0 off, stalled-route release 1 h); #35 (5-doctrine ladders, tactical AI, skill injectors from market — default ON, capitals default OFF, director self-healing, operation history retention). Settings toggles: smartAiEnabled, skillInjectorsEnabled, capitalShipsEnabled (+ ours gmAssistEnabled, directorProcessEnabled). Our crowded-system rule kept over PR's residentOverLimit. peekOperation = PR's (raw record).

## 5. Open items / risks (prioritized)
1. Read perf record after rebuild → identify main-thread hogs (scheduler 24 slots saturated; IPC under lag; upkeep; director; space ticks). Scheduler slots: user chose WAIT for data before raising from 24.
2. Verify dormancy actually lowers Online vs Working (earlier 1200 online ≈ working suggested little sleeping; quiet-from-space should cut in-space travellers).
3. 25k scale: startup ~22 min at 25k > 15-min lease; skills table rows; actorSessions objects kept for whole roster (memory).
4. Navigation quiet rechecks every 30 s (many navigation.step jobs ~4.7/s) — candidate to lengthen (needs user OK: promotion latency).
5. Known gaps: live mining/mission losses not detected (priors stay); out-of-sight jump time flat 45 s all hulls (user declined per-ship); stopOperation by name; implant names unverified; base server has 132 full-session scans (sessionless design avoids growth).
6. Skill injectors default on (bots spend surplus ISK) — user informed.

## 6. Docs
- docs/patch-notes-ai.md — AI-readable full patch notes source (for later Discord post; style ref docs/patch-notes-discord.md). Update it with each change. Needs PR #34/#35 merge section added if not present (CHANGELOG has it).
- CHANGELOG.md (Unreleased section, newest first), GUIDE.md (env docs).

## 7. Commit trail (this session, newest first)
6ecc2d0 combat-step leads/tactical fires · 1278541 merge PR#35 · 924bbab rebuild · (merge PR#34) · 18ac26a perf record, quiet-from-space, upkeep groups, index cache · 3391070 profiler, batch own-time, no think jobs · b34f02d sessionless/25k/missions L1-4/paper war retreat/watchdog · 8810b43 mission pay order + patch notes · 2075330 and earlier: director process, sim jobs, brain timing, etc. (range from 6a6b01d).
