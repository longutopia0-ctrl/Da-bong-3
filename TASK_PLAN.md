# TASK PLAN — Target: v0.23.0 → v0.24.0

## Scope
- IN:
  1. **Teammate Back-Pass Pickup vs Outside-Box Foot Law (`GoalkeeperAI.ts`, `OutfieldAI.ts`):** Allow GK to catch/hold passes from ANY player (including teammates) inside own penalty box; strictly require feet (`gkPunt`) outside own penalty box; forbid any player from tackling/stealing while GK holds the ball (`inGKHandsId`); make GK visually scan & identify teammates (`>= 0.92s`) before distributing.
  2. **Back-Pass Advance, 2v1 Hold vs 1v1 Smother Dive (`lăn xả`) & Stalking (`GoalkeeperAI.ts`):** Advance proactively upfield into the box/zone to collect friendly back-passes quickly instead of waiting on the goal line; when opponents threaten the back-pass: hold/guard distance if `>= 2` attackers threaten, rush & execute a low curved full-stretch smother dive (`lăn xả`) to hug the ball if `1` attacker is inside dive reach, or stalk/cut the shooting lane (`ám sát chặn lối sút`) & read 1v1 if too far to dive.
  3. **GK Tactical Commands for CB & MF (`GoalkeeperAI.ts`, `OutfieldAI.ts`):** Expand GK commands so when danger splits wings (e.g., ball on right, uncovered threat on left), GK focuses on the ball side while commanding CB to tightly mark the dangerous side opponent and MF to tightly press/harry the ball carrier (`bám sát làm khó người giữ banh`), alongside stranded-goal and 1v2/cột hai support.
  4. **Foot/Leg Saves, Tight Near-Post Angle, Priority Diving & Zone Catch/Push (`GoalkeeperAI.ts`):** Add realistic leg/foot physical contact capsule (`LEG` -> `gkLegSave`); clamp wide/wing angles tightly onto near post (`khép góc thật kín` with zero gap); trigger dives ONLY for wide/curving/high-corner threats out of standing arm reach (never diving for straight chest-level shots); catch chest-center balls into hands, push left/right side shots wide, and tip head/Top-A shots over/wide.
  5. **Upgraded GK Biomechanical Animations (`types/game.ts`, `PlayerModel.ts`):** Add `gkLegSave`, flatten `gkDive*Low` for fast turf dives (`lăn xả`) with straight outstretched arms & extended legs, and angle `gkDive*High` diagonally upward (`bay xéo lên góc cao`) for Top-A saves.
  6. **Project Brain & Regression Tests (`tests/goalkeeper.test.ts`, `tests/ai_and_learning.test.ts`, `src/config/bookGameDefaults.ts`, `PROJECT_BIBLE.md`):** Update docs/tests and run full verification (`npm test`, `compile_applet`, `lint_applet`).
- OUT OF SCOPE (DO NOT TOUCH):
  - BallPhysics post/net geometry, Referee set-piece walls, Outfield FW breakaway/tackling/vision logic (`v0.23.0`), HUD/BookGame React components.

## Tasks
- [x] T1: `src/types/game.ts`, `src/engine/PlayerModel.ts` — Add `'gkLegSave'` state, upgrade low turf dive (`lăn xả`) with straight arms/legs, and angle high dive diagonally toward Top-A corner.
- [x] T2: `src/engine/GoalkeeperAI.ts`, `src/engine/OutfieldAI.ts` — Back-pass box catch / outside-box foot rule, proactive back-pass advance (1v1 smother vs 2v1 hold vs stalk), GK side-split CB/MF commands, leg save physics, tight wing near-post angle, priority diving, chest/side/head catch-vs-push, and scan-before-pass cadence.
- [x] T3: `src/config/bookGameDefaults.ts`, `tests/goalkeeper.test.ts`, `tests/ai_and_learning.test.ts` — Update GK BookGame docs, align back-pass rule test, add comprehensive `v0.24.0` tests, and verify full PASS + sync `PROJECT_BIBLE.md`.
