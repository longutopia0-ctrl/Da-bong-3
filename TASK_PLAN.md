# TASK PLAN — Target: v0.18.5 → v0.18.6

## Scope
- **IN (Anti-Blind-Loft, Incoming-Side Interception Prediction, Unified PassStyle Card Selector & Off-Ball Running):**
  1. **Ball-Incoming-Side & Arrival-Race Interception Physics (`TacticalEvaluation.ts`, `GoalkeeperAI.ts`):** Add `evaluatePassArrivalAndIntercept` evaluating parabolic height clearance (`y(t) > 2.08m`), ground/descent corridor survival, opponent velocity predictions, behind-receiver vs incoming-side cone marking, and receiver vs enemy landing race for both teams (`findBestPassTarget`, `findBestTeamShotTeammate`, `findBestHeaderPassTarget`, `assessTeammateSafetyForGK`).
  2. **Stop Blind Lofting (`TacticalEvaluation.ts`, `OutfieldAI.ts`, `GoalkeeperAI.ts`):** Forbid forcing `THROUGH_LOB` / `HIGH_OVERHEAD` onto marked or landing-race-lost receivers just because a ground lane is covered.
  3. **Unified 7-Card PassStyle Selector (`TacticalEvaluation.ts`):** Replace brittle `if/else if` overrides in `findBestPassTarget` with a unified evaluator over all 7 `PassStyle` cards ranked by kinematic arrival/catch probability + full-pitch situation fit + Bayesian empirical `styleStats` and `PassNote` calibration.
  4. **Off-Ball Running & Give-and-Go (`TacticalEvaluation.ts`, `OutfieldAI.ts`):** Filter MF/FW attacking pockets and 1-2 follow-up runs by ball-incoming-side clearance + closing velocity, add dynamic marker peel-off escape pockets, and break stale committed `offballRun` intents when defenders close into the target spot or incoming lane.
- **OUT OF SCOPE (DO NOT TOUCH):** Referee laws, `LearningNotesStore` version (`v2`), save schema (`saveVersion: 3`), BookGame UI/docs, pitch geometry.

## Tasks
- [x] T1: Implement `evaluatePassArrivalAndIntercept` and unified 7-card `PassStyle` selector + incoming-side off-ball pockets in `src/engine/TacticalEvaluation.ts`.
- [x] T2: Upgrade `bestMateShot` loft verification, 1-2 pocket selection, and off-ball run breakout triggers in `src/engine/OutfieldAI.ts`, plus incoming-side GK safety in `src/engine/GoalkeeperAI.ts`.
- [x] T3: Add `v0.18.6` unit tests in `tests/ai_and_learning.test.ts` covering both `home` and `away` teams.
- [x] T4: Verify `npm test` (102/102 PASS), `compile_applet`, and `lint_applet`, then update `PROJECT_BIBLE.md`, `TASK_PLAN.md`, and `package.json` (`0.18.6`).

## End-of-Phase Gate
- [x] All checks verified PASS (`npm test` 102/102, `compile_applet`, `lint_applet`).
