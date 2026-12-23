# Snake Game

Three editions, picked on the pre-game screen:

- **Classic:** Snake with edges that wrap around. Grow long, climb the
  levels, add your game to the leaderboard, and play with friends,
  best on the same wifi.
- **Slither:** a big round world of glowing dots and computer snakes, after
  slither.io. Steer by pointer or finger, boost to cut others off, and anyone
  with the join code can drop in at any time, best on the same wifi.
- **Snakes & Ladders:** the board game. Roll the die and race to 100, up
  ladders and down snakes. Solo is against the computer; with two to four
  players, people join with a code, best on the same wifi, and computers take
  any seats left empty. The board is drawn in the theme's colours.

All three play offline, with a keyboard or by touch on a phone.

Live at <https://snek.uwuapps.org>.

## What runs where

| Part | Runs on |
|---|---|
| `main-site/`, the PWA and its API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `uwusnek_*` tables | The shared uwuapps Supabase project |
| Party games and Slither worlds | The players' own devices, peer to peer over WebRTC, paired through PeerJS's public broker |

The game runs entirely in the browser and needs no server. The server is
for the leaderboard and short replay links: it starts a clock when a game
begins, plays a finished game through again to score it, and stores replays.

## Layout

```
README.md
migrations/      SQL to run in the Supabase SQL editor
scripts/         pre-deploy checks and the engine's tests
main-site/       the site Vercel deploys, including api/
```

The specs in `docs/` are what this is built to:

| File | Covers |
|---|---|
| `docs/uwuapps-theme.md`, `docs/uwuapps-retrofit-time-mode.md` | The uwuapps theme system, with time-based mode |
| `docs/update-bar-spec.md` | The update prompt bar |
| `docs/edge-tray-spec.md` | The menu tray on the right edge |
| `docs/liquid-glass-spec.md` | The liquid glass on bars, buttons and panels |
| `docs/STUN-p2p-spec.md` | Party games' peer to peer pairing (the direct STUN path) |
| `docs/CFTURN-p2p-spec.md` | Cloudflare TURN relay fallback for party pairing |

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor. Never edit a file once it has been run: every change is a new
   file with the next number.
2. On the Vercel project, set `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, from
   the Supabase dashboard's Data API settings. See `main-site/.env.example`.
3. Point `snek.uwuapps.org` at the Vercel project and deploy `main-site`.

## Online matches

"Find a match" queues players of the same match size (2 to 4), by skill first
and anyone after 30 seconds, then plays as a Classic party. Skill is a
percentile from the browser's own leaderboard runs. Run
`migrations/004_uwugames_matchmaking.sql` (shared) and
`migrations/005_uwusnek_match_skill.sql` once, and add a Vercel Firewall rule
for `/api/match`: rate limit by IP, 120 requests per 60 seconds, Deny. Details
in `main-site/README.md`. If a player reloads during a match, the host reopens
the same code and the guests rejoin it as an ordinary party. Online matches are
Unranked, and say so on screen: party games never go on the leaderboard, since
the host runs the shared world.

## Live chat

Every multiplayer game has chat: Classic parties (players and watchers, online
matches included), Slither worlds and Snakes & Ladders games. It is peer to
peer only, relayed by the host over the game's existing connection, and is
never sent to or stored on any server; it is gone when the game ends.

- Free text up to 140 characters through the same word filter as
  links.gftv.asia (`js/chat-core.js`, copied unchanged between apps), plus
  one-tap quick replies.
- A player can mute someone (this device only, until the game ends) and turn
  chat off for the whole device in Settings or from the panel. Off hides the
  button, sends nothing and drops what arrives; a host still relays for others.
- The host limits each sender to 3 messages every 5 seconds, and can remove a
  player: they are told, their seat is freed and they cannot rejoin that
  game.
- Kicks also use a hidden random per-browser id, so a reload doesn't get round them. The id isn't the leaderboard key and never leaves the game connection.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks:

```
node scripts/test-rules.mjs
node scripts/test-slither.mjs
node scripts/test-ladders.mjs
node scripts/test-match.mjs
node scripts/test-chat.mjs
node scripts/check-sw.mjs
node scripts/check-precache.mjs
node scripts/check-theme.mjs
```

`test-rules.mjs` plays games with the autoplay bot and checks that each one
replays to the same result, which is what the leaderboard and every replay
link depend on. Run it after any change to `js/rules.js`, `js/bot.js`,
`js/seed.js` or `js/replay-format.js`. `test-slither.mjs` does the same for
Slither: the same world from the same inputs, a world restored from a
snapshot carrying on identically, and a tick fast enough. Run it after any
change to `js/slither-rules.js`, and bump `RULES_VERSION` there.
`test-ladders.mjs` checks Snakes & Ladders' board and rules and plays a
thousand games with a seeded die; run it after any change to
`js/ladders-rules.js`, and bump `RULES_VERSION` there: every device in a
game plays the host's rolls out with its own copy of the rules.
`bench-autoplay.mjs` is not a check: it compares Slither's autoplay with the
computer's steering, for after changing `js/slither-autoplay.js`. A change
to either edition's rules also
changes how old replay links play back, and for Slither, a device on the
old version cannot share a world with one on the new, so treat one as a new
version of the game.

## Leaderboard integrity

A browser game cannot prove its score. What this one does instead: the whole
game is a pure function of its seed, its settings and its turns
(`main-site/js/rules.js`), so the page submits the turns, not the score.
The server plays them through the same module and scores the game itself,
then refuses:

- a game that did not end where it says, or has turns out of order
- a game autoplay touched, or with anything but the player's own turns
- a game longer, in game time, than the server has known about its run, which is
  what a page with its clock sped up produces
- a seed this name already has on the board at the same settings
- a second submission of the same run, one from another browser, or one
  more than three hours old

This bounds cheating; it does not prevent it. A cheat who writes a bot of
their own and plays at real speed gets through, as they would anywhere.

Slither stays off the leaderboard altogether: its computer snakes and
everyone in a world run on players' own devices, so no server can check it.
Each device keeps its own best length.
