# TASK PLAN — v0.26.0

## Objective
Fix replay freeze bug, reduce full match duration to 6 minutes (3m/half), upgrade MF recovery-bounded attack support & pass-lane screening against the unmarked opposing FW, and upgrade GK off-line stance, near-post safety margin (~1 arm span), early trajectory interception, slower dive speed/descent, and multi-angle Left/Right dive animations.

## Tasks
- [x] **T1 — Fix `Chơi lại` (Replay) Freeze Bug (`src/App.tsx`, `src/engine/FootballSimulation.ts`)**
  - Clear `isPaused` and `pausedRef.current` in `handleResetMatch()` so clicking `Chơi lại` from Pause or Fulltime never leaves the match frozen at kickoff.
  - Reset `pl.stamina = 100`, `pl.actionDuration = 0`, `delete pl.gkDiveTargetY`, and `this.ballPhysicsState.postClangCooldown = 0` inside `FootballSimulation.resetMatch()`.
- [x] **T2 — Match Duration Reduction 10m -> 6m (`src/config/bookGameDefaults.ts`, `src/components/BookGameModal.tsx`)**
  - Change `DEFAULT_BOOKGAME_CONFIG.referee.matchDurationSec` from `600` to `360` (2 halves × 180s = 3 phút/hiệp).
  - Bump `CURRENT_SAVE_VERSION` (`3 -> 4`) and migrate `prevVersion < 4 && obj.referee?.matchDurationSec === 600` to `360` in `migrateSave()`.
  - Update slider hint in `BookGameModal.tsx` and documentation strings in `BOOKGAME_DOCUMENTATION`.
- [x] **T3 — MF Tactical Marking, Recovery-Bounded Support & Pass-Lane Blocking (`src/engine/TacticalEvaluation.ts`, `src/engine/OutfieldAI.ts`)**
  - Identify opposing 2 FWs cleanly (`cbMark` vs `remainingFW`) in both `computeTeamBlockContext` / `findOpenAttackingPocket` and `getDefensiveMarkingTarget`.
  - On team possession: allow MF to push forward to support attacks dynamically **bounded by MF sprint recovery budget relative to `remainingFW`** (considering `remainingFW.x`, opponent carrier danger, and ball progression) so MF can always recover before `remainingFW` gets an open counter/assist lane.
  - Screen the **ball -> `remainingFW` passing lane** during both attack-support containment and defensive marking (`pointToSegmentDist` / line-of-pass intercept bias inside toward goal).
  - Replace hardcoded `9.5 / 9.8` MF push clamps in `OutfieldAI.ts` with the dynamic recovery-aware MF ceiling.
- [x] **T4 — GK Stance Depth, Wide-Angle Margin, Trajectory Interception & Multi-Angle Slow Dives (`src/types/game.ts`, `src/engine/BallPhysics.ts`, `src/engine/GoalkeeperAI.ts`, `src/engine/OutfieldAI.ts`, `src/engine/PlayerModel.ts`)**
  - Add 6 `PlayerAnimState` variants: `gkDiveLeftDiagLow`, `gkDiveRightDiagLow`, `gkDiveLeftMid`, `gkDiveRightMid`, `gkDiveLeftDiagHigh`, `gkDiveRightDiagHigh` (alongside `gkDiveLeftLow/High`, `gkDiveRightLow/High`, `gkJumpParry`).
  - Raise base GK off-line stance (`holdDepth`) so GK stands higher off the goal line along the straight bisector when opponents are far, and subtly steps out as opponent approaches to shrink shooting angles.
  - On wide wing angles, enforce `~1 sải tay` (`~0.75m`) buffer inside the near post (`maxNearPostZ = GOAL_WIDTH * 0.5 - clamp(handReachMeters * 0.90, 0.72, 0.85)`) instead of pinning flush to the post.
  - Add multi-sample shot trajectory preview to catch/intercept an earlier mid-flight reachable point along the curve instead of waiting solely for the terminal goal line.
  - Slow down dive horizontal speed & soften airborne gravity/fall descent (`BallPhysics.applyPlayerGravity` + `GoalkeeperAI` dive speeds/duration + `PlayerModel.ts` smoother keyframes across all 5 L/R elevation angles + overhead `gkJumpParry`).
- [x] **T5 — Tests, Docs & Full Verification (`tests/*`, `PROJECT_BIBLE.md`)**
  - Update affected assertions in `tests/goalkeeper.test.ts` & `tests/rules_save_loop.test.ts` and add dedicated `v0.26.0` tests across `tests/rules_save_loop.test.ts`, `tests/goalkeeper.test.ts`, and `tests/ai_and_learning.test.ts`.
  - Run `npx vitest run`, `npx tsc --noEmit`, `compile_applet`, and `lint_applet`.
  - Update `PROJECT_BIBLE.md` to `v0.26.0` after verification passes.
