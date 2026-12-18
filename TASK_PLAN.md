# TASK PLAN — Target: v0.29.0 → v0.30.0

## Scope
- **IN:**
  1. **HUD Cleanup & Unified Utility Menu (T1):** `src/components/MatchHUD.tsx` — Delete the status bar under the scoreboard (`refereeCall`), delete the bottom `Lực Chuyền` and `Lực Sút` HUD bars, and consolidate the 6 top-right buttons (`Vị trí`, `BookGame`, `Chơi lại`, `Tạm dừng`, `Tốc độ`, `Âm thanh`) into 1 toggleable utility menu button (`ấn hiện tất cả, ấn cái nữa ẩn`).
  2. **Unified Leg Power & 3D 4-Color Mini Overhead Bar (T2):** `src/types/game.ts`, `src/engine/PlayerModel.ts`, `src/engine/FootballSimulation.ts`, `src/App.tsx` — Unify passing & shooting leg power for outfielders (GK pass-only), completely separate from foot stamina ring; render a 4-segment (`Trắng / Vàng / Xanh lá / Đỏ`) mini billboard bar above the player's head ONLY when passing or shooting, hidden otherwise.
  3. **GK Parry Overhaul (T3):** `src/engine/GoalkeeperAI.ts` — Remove old center-field / danger-zone rebound & spill behaviors; parry strongly toward the safest sideline by default, tip high/hard shots over/behind the goal line (`Corner`), and only direct to a teammate when strictly wide & uncontested.
  4. **Smart Throw-In Anti-Trap Logic (T4):** `src/engine/FootballSimulation.ts` — Prioritize clean ground passes when unobstructed (strong ground pass to nearby GK, loft to distant GK); ONLY loft when ground lanes are blocked by opponents (loft into opponent box for header if favorable, otherwise loft to safest open teammate or GK).
  5. **8-Player Body & Arm Collision Physics + Leverage Shielding (T5):** `src/engine/OutfieldAI.ts`, `src/engine/PlayerModel.ts`, `src/types/game.ts` — Multi-pass hard body separation (`>= 0.78m`), shoulder/arm clearance (`0.98m`) with dynamic arm-tuck animation so arms/bodies never clip through each other, and weighted body leverage (`tì đè`).
  6. **Distinct Through-Ball / Through-Lob / Normal Loft Kinematics (T6):** `src/engine/BallPhysics.ts`, `src/engine/TacticalEvaluation.ts`, `src/engine/OutfieldAI.ts` — Separate `THROUGH_GROUND` (fast straight lead into runner's forward stride), `THROUGH_LOB` (lower head-height clearance, faster + subtle curve spin into creative run space), and normal loft (`HIGH_OVERHEAD`/`LONG_DIRECT`: higher arc, slightly softer pace).
  7. **Real-Time AI Skill XP & GK Notes Upgrade (T7):** `src/types/game.ts`, `src/engine/LearningNotesStore.ts`, `src/engine/GoalkeeperAI.ts`, `src/engine/OutfieldAI.ts`, `src/engine/FootballSimulation.ts`, `src/config/bookGameDefaults.ts`, `src/components/BookGameModal.tsx`, `src/App.tsx` — Upgrade notes to EMA + Skill XP + micro-calibration + delayed credit assignment (`0.9s`), add separate persistent `Home GK` and `Away GK` skill stores, and expose GK/Skill metrics cleanly in BookGame.
  8. **Tests, 20-Match Benchmark & Memory Sync (T8):** `tests/*.test.ts`, `PROJECT_BIBLE.md`, `TASK_PLAN.md`.
- **OUT OF SCOPE (DO NOT TOUCH):** Core pitch/goal dimensions, user camera-only control invariant, GK hands boundary invariant.

## Tasks
- [x] **T1:** `src/components/MatchHUD.tsx` — Remove 3 crossed-out UI panels & merge 6 top-right buttons into 1 toggle menu.
- [x] **T2:** `src/types/game.ts`, `src/engine/PlayerModel.ts`, `src/engine/FootballSimulation.ts`, `src/App.tsx` — Unified `legPowerPct`/`legPowerTimer` & 3D 4-color mini overhead bar (visible only on pass/shoot).
- [x] **T3:** `src/engine/GoalkeeperAI.ts` — Overhaul GK parry (sideline strong clear, high/hard corner tip, eliminate center-pitch danger rebounds).
- [x] **T4:** `src/engine/FootballSimulation.ts` — Smart `THROW_IN` ground-first vs blocked-lane loft / box-header / GK distance rules.
- [x] **T5:** `src/engine/OutfieldAI.ts`, `src/engine/PlayerModel.ts`, `src/types/game.ts` — Multi-pass 8-outfielder separation, arm-contact tuck pose, and shoulder leverage `tì đè`.
- [x] **T6:** `src/engine/BallPhysics.ts`, `src/engine/TacticalEvaluation.ts`, `src/engine/OutfieldAI.ts` — Distinct `THROUGH_GROUND`, `THROUGH_LOB` (low head-height, fast + curved), and normal high-slow loft.
- [x] **T7:** `src/types/game.ts`, `src/engine/LearningNotesStore.ts`, `src/engine/GoalkeeperAI.ts`, `src/engine/OutfieldAI.ts`, `src/engine/FootballSimulation.ts`, `src/config/bookGameDefaults.ts`, `src/components/BookGameModal.tsx`, `src/App.tsx` — Real-time Skill XP + EMA + micro-calibration + delayed credit + dedicated Home/Away GK Skill Notes.
- [x] **T8:** `tests/*.test.ts`, `PROJECT_BIBLE.md`, `TASK_PLAN.md` — Verify all tests, 20-match AI training benchmark, `compile_applet`, `lint_applet`.
