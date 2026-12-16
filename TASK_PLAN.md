# TASK PLAN — Target: v0.19.0 → v0.20.0

## Scope
- **IN (Box-Only Headers & Stamina, New Chest-to-Feet Control, 65% Dynamic Long-Shot + Wing Cross to Far Post, 20s Stamina, GK Slow Back-Pass Advance & Box/Near-Box Threat Closing + Far-Post CB/MF Sync, GK Dive Glide + 0.60s Ground Recovery, +7% Far Long-Shot GK Reflexes, Attacking-Corner Throw-In Penalty-Spot FW, Calibrated L/M/H Curved Shots, Box High Straight Rockets):**
  1. **Box-Only Headers & Header/Jump Stamina (`OutfieldAI.ts`):**
     - Remove long-range header-goal attempts & forward long-header clearances toward enemy GK; allow goal-bound headers ONLY inside box or near box line (`<= BOX_DEPTH + 3.6`), OR immediately with `HEADER_POWER` when goal mouth is wide open/empty.
     - Outside near-box range: header-pass only on clear catchable/scoring openings or head safely backward if trapped (`bí`).
     - Deduct stamina on heading (`-1.8`) and jumping (`-1.1/s`).
  2. **Chest-to-Feet Ball Control (`OutfieldAI.ts`):**
     - Replace old aerial trap with new chest-to-feet control (`Đỡ ngực xuống chân`) on incoming kicked or headed passes when front space toward GK is clear and defenders (`CB`/`MF`) are behind or unblocking ahead.
  3. **65% Dynamic Corner-Shot Gate, Best Card + Memory & Wing Fast-Dribble -> Far-Post (`cột 2`) Cross (`TacticalEvaluation.ts`, `OutfieldAI.ts`):**
     - Remove aggressive long-shot priority; shoot from afar (`>= 13.0m`) ONLY when a goal-mouth corner reaches `>= 65%` dynamic scoring probability (updating live with GK movement, angle narrowing, advancing) or goal is empty.
     - Pick highest-probability shot card and boost proven scoring situational card (`activeStyle` with `points > 0 && failStreak === 0`).
     - When far (`>= 10.5m`) and central lane is blocked or shot prob `< 65%`, fast-dribble down open wing flank and loft-cross to far-post (`cột 2`) teammate, who prioritizes `HEADER_POWER` on open crosses.
  4. **20s Stamina Lifetime (`OutfieldAI.ts`):**
     - Reduce full-sprint stamina duration from `30s` (`-3.33/s`) to `20s` (`-5.0/s`; fast-dribble `-3.5/s`) with 2 GKs exempt.
  5. **GK Slow Back-Pass Rush, Threat Closing & CB/MF Far-Post Marking (`GoalkeeperAI.ts`):**
     - On slow unthreatened friendly back-passes, GK runs out early to collect & distribute immediately instead of waiting on goal line.
     - When enemy FW threatens near ball / inside box / near outside box line (`<= BOX_DEPTH + 2.3`), GK advances to hold medium close distance directly along shooting ray to smother rising shots, while `CB`/`MF` mark the remaining off-ball runner to block `cột 2`.
  6. **GK Dive Glide + 0.60s Recovery & +7% Far Long-Shot Reflexes (`GoalkeeperAI.ts`, `OutfieldAI.ts`, `PlayerModel.ts`):**
     - Fix dive-in-place damping: preserve lateral dive glide during active lunge (`~0.30s`), then `~0.60s` prone ground lie & push-up stand-up recovery (`actionDuration = 0.90s`).
     - Add `+7%` reflex/tracking/anticipation boost strictly for shots from far outside box (`>= BOX_DEPTH + 3.5m`), NOT near box line.
  7. **Attacking-Corner Throw-In Penalty-Spot FW (`RefereeSystem.ts`, `FootballSimulation.ts`):**
     - On `THROW_IN` near opponent's goal flank (`sp.x * atkDir >= HALF_L - 8.5`), position attacking FW at penalty spot inside box ready to receive and head/shoot.
  8. **Calibrated Left/Right `FINESSE_CURVE` (Low/Mid/High) & Box High `POWER_ROCKET` (`OutfieldAI.ts`, `FootballSimulation.ts`):**
     - Calibrate `FINESSE_CURVE` with exact `BallPhysics` trajectory solver for both `LEFT` (right-to-left bend) and `RIGHT` (left-to-right bend) across `LOW`, `MID`, and `HIGH`/`TOP_A`.
     - Inside-box `HIGH`/`TOP_A` `POWER_ROCKET`: boosted velocity, straight zero-spin laser (`spinY = 0`); outside box remains straight zero-spin for `+7%` GK long-shot read.
- **OUT OF SCOPE (DO NOT TOUCH):** `LearningNotesStore` v2 schema, `saveVersion: 3`, BookGame UI/modals, pitch dimensions.

## Tasks
- [x] T1: Update GK slow back-pass advance, threat closing near/in box + CB/MF `cột 2` marking, `+7%` far long-shot reflexes, and dive glide + `0.60s` recovery (`GoalkeeperAI.ts`, `OutfieldAI.ts`, `PlayerModel.ts`).
- [x] T2: Implement box-only headers + jump/header stamina, new chest-to-feet control, `65%` dynamic long-shot gate + scored card priority, wing fast-dribble + far-post cross, and `20s` stamina (`TacticalEvaluation.ts`, `OutfieldAI.ts`).
- [x] T3: Fix attacking-corner `THROW_IN` FW penalty-spot positioning (`RefereeSystem.ts`, `FootballSimulation.ts`).
- [x] T4: Fix `FINESSE_CURVE` L/R arcs (Low/Mid/High) & inside-box high straight `POWER_ROCKET` (`OutfieldAI.ts`, `FootballSimulation.ts`).
- [x] T5: Update & add unit tests and run `npm test`, `compile_applet`, and `lint_applet`.
- [x] T6: Update `PROJECT_BIBLE.md`, `TASK_PLAN.md`, and `package.json` (`0.20.0`) after all checks pass.

## End-of-Phase Gate
- [x] All checks verified PASS (`npm test`, `compile_applet`, `lint_applet`).
