# Obsidian Crater Curling

[![make.fun bounty](https://make.fun/badge/best-curling-game-20261228-2125.svg)](https://make.fun/bounty/best-curling-game-20261228-2125)
[![rank](https://make.fun/badge/best-curling-game-20261228-2125/kiko719/curling-v2-kiko-20261231/rank.svg)](https://make.fun/bounty/best-curling-game-20261228-2125)
[![reward](https://make.fun/badge/best-curling-game-20261228-2125/kiko719/curling-v2-kiko-20261231/reward.svg)](https://make.fun/bounty/best-curling-game-20261228-2125)

Entry for the make.fun bounty [Make the best curling game](https://make.fun/bounty/best-curling-game-20261228-2125).

Curling on black volcanic glass. You are **Ember** (orange); the AI skip is
**Glacier** (cyan). The sheet is dark obsidian rimmed with glowing lava
cracks, ash drifts across the ice, and every stone bends late as it slows —
exactly when a sweep can still save it.

## The game

- **6 ends, 4 stones per team per end**, extra end if tied.
- **Real curling scoring**: only the team with the stone closest to the
  button scores, one point per stone closer than the opponent's best.
- **Hammer** (last stone) passes to the team that did not score; a blanked
  end keeps the hammer where it is.
- **Hog-line rule**: a stone that stops short of the hog line without
  touching a stone in play is removed. Stones out the back or off the side
  are removed too.
- **AI skip** reads the house and calls draw, guard, freeze or takeout, with
  human-sized aiming error — and sweeps its own draws.
- Big readable HUD: end, score, hammer, stones remaining, provisional
  counting score, power meter and a commentary ticker.

## Controls (keyboard + mouse)

| Input | Action |
|---|---|
| Mouse / arrow keys | Aim — the dotted preview curves with the curl |
| `Q` / `E` | Curl handle (out-turn / in-turn) |
| Hold + release `Space` or mouse | Charge power, release to throw |
| Hold `Space` / mouse while sliding | **Sweep** the ash ahead of your stone |
| `P` / `Esc` | Pause |
| `R` | Restart match |
| `M` | Mute |

The power meter is marked **GUARD / DRAW / TAKEOUT** so weight is readable
at a glance.

## Measured physics

All values in pixels and seconds, implemented in `game/src/main.js`:

- Friction deceleration **148 px/s²**; sweeping cuts it to **82 px/s²**
  (×0.55), carrying a draw-weight stone roughly 80% farther.
- Curl acceleration = `handle × 3400 / (speed + 90)`, capped at
  **34 px/s²** — the bend grows as the stone slows, and sweeping also
  multiplies curl by **×0.45**, holding the line straighter.
- Stone collisions are elastic, equal mass, restitution **0.94**.
- Draw weight (power ≈ 0.42) stops at the button; takeout weight
  (≈ 0.80) removes a stone and stays in play on a nose hit.
- Sound is synthesized live with WebAudio: throw rumble, stone click
  scaled by impact, sweep swish, score chime. No audio files, no network.

## Run / hand in

The game is static files under `game/` — serve that folder with any static
HTTP server and open `index.html`. Screenshot scenes:
`index.html?shot=start|play|end`.

Hand-in program (Node 22+, standard library only):

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
```

It copies `game/` and `screenshots/` to the output directory and writes
`dossier.json` using the vendored `vendor/makefun-game.ts` from the kit,
unchanged.

MIT licensed — see `LICENSE`.
