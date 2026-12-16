import {
  BallEntity,
  BookGameConfig,
  PlayerEntity,
  TeamId,
} from '../types/game';
import {
  BOX_DEPTH,
  BOX_WIDTH,
  GOAL_HEIGHT,
  GOAL_WIDTH,
  HALF_L,
  HALF_W,
} from '../config/pitchDimensions';
import {
  clamp,
  clampFromOwn,
  dist2D,
  getTeamDir,
  moveAngleToward,
  normalizeAngle,
  pointToSegmentDist,
} from './mathUtils';
import { computeBallisticPassSpeed } from './BallPhysics';
import {
  evaluateEnemyBodyAndFootThreat,
  evaluatePassLane,
  getTeamPossessionState,
  getVisionConfidence,
  isGKStranded,
  isInsideOwnBox,
  rankDefensiveThreats,
} from './TacticalEvaluation';
import type { RandomFn } from './SeededRandom';

export interface GKHooks {
  kickBall: (
    p: PlayerEntity,
    targetX: number,
    targetZ: number,
    speed: number,
    vy: number,
    anim: PlayerEntity['animState'],
    spinY: number,
    receiver?: PlayerEntity,
    isDecisiveAssist?: boolean
  ) => void;
  onGKInterceptedBall: (gk: PlayerEntity) => void;
  onShotTouchedByGK: (gkTeam: TeamId, caughtCleanly: boolean) => void;
  setFocusSummary: (summary: string) => void;
  playSaveSound: () => void;
}

export interface GKDistributionPlan {
  target: PlayerEntity | null;
  targetSafety: 'SAFE' | 'PRESSURED' | 'DANGEROUS';
  watchedDangerousMate: { mate: PlayerEntity; marker: PlayerEntity | null; markerDist: number } | null;
  frontBlocked: boolean;
  throwMode: 'LOW_FEET' | 'HIGH_OVERHEAD' | 'FOOT_PUNT';
  mustLoftPunt: boolean;
}

function getGKVisionOfBall(
  gk: PlayerEntity,
  players: readonly PlayerEntity[],
  ball: BallEntity
): { confidence: number; screened: boolean } {
  const baseVis = getVisionConfidence(gk, ball.x, ball.z);
  let blockers = 0;
  for (const other of players) {
    if (other.id === gk.id || other.isEjected) continue;
    const seg = pointToSegmentDist(other.x, other.z, gk.x, gk.z, ball.x, ball.z);
    if (seg.t > 0.06 && seg.t < 0.94 && seg.dist < 0.62) {
      blockers++;
    }
  }
  if (blockers === 0) return { confidence: baseVis, screened: false };
  const occlusionMult = blockers === 1 ? 0.42 : 0.22;
  return { confidence: baseVis * occlusionMult, screened: true };
}

function getGKReachEnvelope(
  gk: PlayerEntity,
  ball: BallEntity,
  handReachMeters: number
): { reach: number; maxHeight: number; reachDist: number } {
  const isJumpParry = gk.animState === 'gkJumpParry';
  const isDiving = gk.animState.startsWith('gkDive');
  const isHighDive = gk.animState === 'gkDiveLeftHigh' || gk.animState === 'gkDiveRightHigh';
  const baseReach = handReachMeters * gk.heightScale;
  const reach =
    isJumpParry || isHighDive
      ? baseReach + 0.18
      : isDiving
        ? baseReach + 0.14
        : gk.animState === 'gkSpread1v1'
          ? baseReach + 0.06
          : baseReach;
  const standingHeight = isJumpParry || isHighDive ? 2.12 : isDiving ? 1.44 : 1.74;
  const maxHeight = gk.y + standingHeight;

  const handX = gk.x + Math.sin(gk.yaw) * 0.22;
  const handZ = gk.z + Math.cos(gk.yaw) * 0.22;
  const minHandY = Math.max(0.22, gk.y + 0.24);
  const bodyClampedY = clamp(ball.y, minHandY, maxHeight - 0.1);
  const reachDist = Math.hypot(ball.x - handX, ball.y - bodyClampedY, ball.z - handZ);

  return { reach, maxHeight, reachDist };
}

function canGKReachBall(
  gk: PlayerEntity,
  ball: BallEntity,
  half: 1 | 2,
  handReachMeters: number
): boolean {
  const dir = getTeamDir(gk.team, half);
  if ((ball.x - gk.x) * dir < -0.22) return false;
  const env = getGKReachEnvelope(gk, ball, handReachMeters);
  if (ball.y > env.maxHeight) return false;
  return env.reachDist <= env.reach + ball.radius * 0.5;
}

function executeGKSaveOrParry(
  gk: PlayerEntity,
  ball: BallEntity,
  half: 1 | 2,
  gkAI: BookGameConfig['gkAI'],
  hooks: GKHooks,
  rng: RandomFn = Math.random,
  players: readonly PlayerEntity[] = []
) {
  const dir = getTeamDir(gk.team, half);
  const ownGoalX = -dir * HALF_L;
  const ballSpeed = Math.hypot(ball.vx, ball.vy, ball.vz);
  const env = getGKReachEnvelope(gk, ball, gkAI.handReachMeters);
  const edgeStretch = env.reachDist > env.reach * 0.78;
  const dangerousCorner = Math.abs(ball.z) > GOAL_WIDTH * 0.30 || ball.y > 1.54;

  if (edgeStretch && dangerousCorner && ballSpeed >= gkAI.parryPowerThreshold + 2.8) {
    if (rng() < 0.36) {
      hooks.onShotTouchedByGK(gk.team, false);
      gk.cooldown = 0.45;
      ball.vx *= 0.88;
      ball.vz *= 0.92;
      gk.lastActionLabel = 'GK chạm đầu ngón tay không kịp!';
      return;
    }
  }

  gk.cooldown = 0.48;
  const isIllegalBackPass = Boolean(
    ball.isFootPass &&
      ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id
  );
  if (isIllegalBackPass) {
    ball.isFootPass = false;
    ball.inGKHandsId = null;
    ball.gkHoldTimer = 0;
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);

    const plan = findSafeGKDistributionPlan(gk, players, half, gkAI.safePassMinDist);
    if (plan.target && plan.targetSafety !== 'DANGEROUS') {
      const aimX = clamp(plan.target.x + plan.target.vx * 0.2, -HALF_L + 1.8, HALF_L - 1.8);
      const aimZ = clamp(plan.target.z + plan.target.vz * 0.2, -HALF_W + 1.6, HALF_W - 1.6);
      const d = Math.max(2.5, dist2D(ball.x, ball.z, aimX, aimZ));
      if (d > 10.5 || plan.throwMode === 'FOOT_PUNT') {
        const targetPeak = clamp(3.1 + d * 0.08, 3.2, 4.6);
        const { neededVy, horizSpeed } = computeBallisticPassSpeed(22.0, Math.max(0.2, ball.y), d, targetPeak, 0.94, 9.5, 15.8);
        hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0, plan.target);
      } else {
        const groundSpd = clamp(6.8 + d * 0.55, 7.2, 12.2);
        hooks.kickBall(gk, aimX, aimZ, groundSpd, 0.22, 'gkPunt', 0, plan.target);
      }
      gk.lastActionLabel = `Luật chuyền về — GK chuyền bằng chân cho #${plan.target.number}!`;
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} không bắt tay bóng chuyền về, chuyền chân cho #${plan.target.number}`);
    } else {
      const activeEnemies = players.filter((e) => e.team !== gk.team && !e.isEjected);
      const leftOpps = activeEnemies.filter((e) => e.z < 0).length;
      const rightOpps = activeEnemies.filter((e) => e.z >= 0).length;
      const wideSign = leftOpps <= rightOpps ? -1 : 1;
      const aimX = dir * 4.5;
      const aimZ = wideSign * 4.2;
      const d = Math.max(4.0, dist2D(ball.x, ball.z, aimX, aimZ));
      const { neededVy, horizSpeed } = computeBallisticPassSpeed(22.0, Math.max(0.2, ball.y), d, 4.1, 0.92, 9.6, 14.8);
      hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0);
      gk.lastActionLabel = 'Luật chuyền về — GK phá bóng bằng chân!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} phá bóng chuyền về bằng chân lên biên`);
    }
    hooks.playSaveSound();
    return;
  }

  ball.lastTouchTeam = gk.team;
  ball.lastTouchPlayerId = gk.id;
  ball.isDecisiveAssist = false;
  ball.isFootPass = false;

  const enemies = players.filter((e) => e.team !== gk.team && e.role !== 'GK' && !e.isEjected && e.stumbleTimer <= 0);
  let nearestEnemyBallDist = 99;
  let nearestEnemyGKDist = 99;
  for (const e of enemies) {
    nearestEnemyBallDist = Math.min(nearestEnemyBallDist, dist2D(e.x, e.z, ball.x, ball.z));
    nearestEnemyGKDist = Math.min(nearestEnemyGKDist, dist2D(e.x, e.z, gk.x, gk.z));
  }
  const gkVision = players.length > 0 ? getGKVisionOfBall(gk, players, ball) : { confidence: 1, screened: false };

  // Only truly uncatchable height (overhead or fast high ball) forces a parry — never punish catchable chest/waist dives!
  const tooHighToCatch =
    ball.y > 1.72 ||
    (ball.y > 1.46 && ballSpeed >= 9.5) ||
    (gk.animState === 'gkJumpParry' && ball.y > 1.42);
  // Light/moderate shots are always held cleanly unless overpowering or extreme fingertip fast stretch
  const tooFastToHold =
    ballSpeed > gkAI.parryPowerThreshold ||
    (edgeStretch && ballSpeed > Math.max(13.0, gkAI.parryPowerThreshold * 0.86));
  // Close dangerous opponent pressure (or heavily screened fast/low bounce) triggers emergency parry instead of risky catch
  const enemyDangerClose =
    players.length > 0 &&
    ((nearestEnemyBallDist < 1.85 && (ballSpeed > 7.5 || edgeStretch || gkVision.screened)) ||
      (nearestEnemyGKDist < 1.75 &&
        (ballSpeed > 8.2 || ball.y > 1.32 || ball.y < 0.28 || edgeStretch)));

  if (tooHighToCatch || tooFastToHold || enemyDangerClose) {
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);

    // Search for a safe open teammate ONLY when GK has clear sight & is not under immediate crowding/edge stretch
    let safeParryMate: PlayerEntity | null = null;
    if (!enemyDangerClose && !gkVision.screened && !edgeStretch && players.length > 0) {
      let bestMateScore = -999;
      for (const m of players) {
        if (m.team !== gk.team || m.id === gk.id || m.isEjected) continue;
        const forwardDist = (m.x - gk.x) * dir;
        const distMate = dist2D(gk.x, gk.z, m.x, m.z);
        if (forwardDist <= 0.8 || distMate > 13.5) continue;
        // Never deflect across central danger zone near own box
        if (Math.abs(m.z) < 1.6 && (m.x - ownGoalX) * dir < 7.2) continue;

        let minEnemyToMate = 99;
        for (const e of enemies) {
          minEnemyToMate = Math.min(minEnemyToMate, dist2D(m.x, m.z, e.x, e.z));
        }
        const lane = evaluatePassLane(ball.x, ball.z, m.x, m.z, enemies);
        if (minEnemyToMate >= 3.2 && lane >= 0.62) {
          const score = lane * 3.0 + Math.min(minEnemyToMate, 6.0) + Math.abs(m.z) * 0.12;
          if (score > bestMateScore) {
            bestMateScore = score;
            safeParryMate = m;
          }
        }
      }
    }

    if (safeParryMate) {
      const toMateX = safeParryMate.x - ball.x;
      const toMateZ = safeParryMate.z - ball.z;
      const len = Math.max(0.1, Math.hypot(toMateX, toMateZ));
      let nx = toMateX / len;
      let nz = toMateZ / len;
      if (nx * dir < 0.32) {
        nx = dir * 0.35;
        const rem = Math.sqrt(Math.max(0.05, 1 - nx * nx));
        nz = (Math.sign(nz) || (safeParryMate.z >= 0 ? 1 : -1)) * rem;
      }
      const controlledSpeed = clamp(ballSpeed * 0.42, 6.2, 10.8);
      ball.vx = nx * controlledSpeed;
      ball.vz = nz * controlledSpeed;
      ball.vy = tooHighToCatch ? clamp(Math.abs(ball.vy) * 0.32 + 2.2, 1.8, 4.4) : clamp(ballSpeed * 0.12, 1.2, 3.4);
      gk.lastActionLabel = `GK đẩy bóng hướng đồng đội an toàn #${safeParryMate.number}!`;
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} đẩy bóng về hướng đồng đội #${safeParryMate.number} an toàn`
      );
    } else {
      // Dangerous / screened / pressured: push firmly wide toward safest sideline/corner away from goalmouth
      let leftDanger = 0;
      let rightDanger = 0;
      for (const e of enemies) {
        const dE = dist2D(ball.x, ball.z, e.x, e.z);
        if (dE > 9.0) continue;
        const threatWeight = 1 / Math.max(0.8, dE);
        if (e.z < -0.25) leftDanger += threatWeight;
        else if (e.z > 0.25) rightDanger += threatWeight;
      }
      const naturalSide =
        ball.z === gk.z ? (ball.z >= 0 ? 1 : -1) : Math.sign(ball.z - gk.z) || (ball.z >= 0 ? 1 : -1);
      const sideSign =
        Math.abs(leftDanger - rightDanger) > 0.25
          ? leftDanger < rightDanger
            ? -1
            : 1
          : naturalSide;

      const isCloseDangerClear = enemyDangerClose || gkVision.screened;
      const rawNx = dir * (isCloseDangerClear ? 0.42 : tooHighToCatch ? 0.56 : 0.60);
      const rawNz = sideSign * (isCloseDangerClear ? 0.91 : tooHighToCatch ? 0.83 : 0.80);
      const nLen = Math.hypot(rawNx, rawNz);
      const nx = rawNx / nLen;
      const nz = rawNz / nLen;
      const reboundSpeed = clamp(
        ballSpeed * (edgeStretch ? 0.50 : 0.46),
        isCloseDangerClear ? 7.6 : 6.4,
        13.2
      );

      ball.vx = nx * reboundSpeed;
      ball.vz = nz * reboundSpeed;
      ball.vy = tooHighToCatch
        ? clamp(Math.abs(ball.vy) * 0.4 + 3.0, 2.6, 5.8)
        : clamp(Math.abs(ball.vy) * 0.36 + ballSpeed * 0.14, 1.8, 5.2);

      gk.lastActionLabel = isCloseDangerClear
        ? 'Nguy hiểm sát gôn — GK đẩy thẳng ra biên an toàn!'
        : tooHighToCatch
          ? 'GK nhảy đẩy bóng bổng ra biên!'
          : 'GK đẩy bóng mạnh ra biên an toàn!';
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} ${isCloseDangerClear ? 'đẩy thẳng ra biên tránh nguy hiểm!' : 'đẩy bóng ra biên an toàn!'}`
      );
    }

    if (tooHighToCatch && !gk.animState.startsWith('gkDive') && gk.animState !== 'gkJumpParry') {
      gk.animState = 'gkJumpParry';
      gk.vy = Math.max(gk.vy, 3.0);
      gk.y = Math.max(gk.y, 0.05);
      gk.actionDuration = 0.38;
      gk.actionTimer = 0.38;
      gk.vx = 0;
      gk.vz = 0;
    }
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    hooks.playSaveSound();
  } else {
    hooks.onShotTouchedByGK(gk.team, true);
    ball.inGKHandsId = gk.id;
    ball.gkHoldTimer = 0;
    hooks.onGKInterceptedBall(gk);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    gk.lastActionLabel = ballSpeed <= 9.5 ? 'GK bắt gọn bóng nhẹ hoàn hảo!' : 'GK bắt dính bóng an toàn!';
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} bắt dính bóng`);
    hooks.playSaveSound();
  }
}

export function tryGKSaveOrParry(
  gk: PlayerEntity,
  ball: BallEntity,
  half: 1 | 2,
  gkAI: BookGameConfig['gkAI'],
  hooks: GKHooks,
  rng: RandomFn = Math.random,
  players: readonly PlayerEntity[] = []
) {
  if (!isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius)) return;
  if (gk.cooldown <= 0 && canGKReachBall(gk, ball, half, gkAI.handReachMeters)) {
    executeGKSaveOrParry(gk, ball, half, gkAI, hooks, rng, players);
  }
}

function assessTeammateSafetyForGK(
  gk: PlayerEntity,
  m: PlayerEntity,
  enemies: readonly PlayerEntity[],
  mates: readonly PlayerEntity[],
  safePassMinDist: number
) {
  let marker: PlayerEntity | null = null;
  let markerDist = 99;
  let effectiveMarkerDist = 99;

  for (const e of enemies) {
    const d = dist2D(m.x, m.z, e.x, e.z);
    const toMateLen = Math.max(0.1, d);
    const closingSpeed = ((m.x - e.x) / toMateLen) * e.vx + ((m.z - e.z) / toMateLen) * e.vz;
    const effDist = d - Math.max(0, closingSpeed) * 0.42;
    if (effDist < effectiveMarkerDist) {
      effectiveMarkerDist = effDist;
      markerDist = d;
      marker = e;
    }
  }

  const distFromGK = dist2D(gk.x, gk.z, m.x, m.z);
  const laneClear = evaluatePassLane(gk.x, gk.z, m.x, m.z, enemies);
  const estPassSpeed = distFromGK < 9.5 ? 7.8 : 11.5;
  const tFlight = distFromGK / estPassSpeed;
  const estLoftFlight = distFromGK / 10.2;
  const toGKX = distFromGK > 0.1 ? (gk.x - m.x) / distFromGK : 1;
  const toGKZ = distFromGK > 0.1 ? (gk.z - m.z) / distFromGK : 0;

  let lowEnemyBlocked = false;
  let frontCloseBlocked = false;
  let incomingSideBlocked = false;
  let loftLandingLost = false;
  let interceptMargin = 9.0;

  for (const e of enemies) {
    const ed = dist2D(m.x, m.z, e.x, e.z);
    const seg = pointToSegmentDist(e.x, e.z, gk.x, gk.z, m.x, m.z);
    if (seg.t > 0.03 && seg.t < 0.92) {
      if (seg.dist < 1.55) lowEnemyBlocked = true;
      const arrivalT = seg.t * tFlight;
      interceptMargin = Math.min(interceptMargin, seg.dist - 4.4 * arrivalT);
    }
    if (dist2D(gk.x, gk.z, e.x, e.z) < 3.5 && seg.t < 0.65 && seg.dist < 1.55) {
      frontCloseBlocked = true;
    }
    const incomingDot = ed > 0.1 ? ((e.x - m.x) * toGKX + (e.z - m.z) * toGKZ) / ed : 1;
    if ((incomingDot > 0.28 && ed < 3.0 && seg.dist < 1.55) || (seg.t >= 0.56 && seg.t <= 1.06 && seg.dist < 1.48)) {
      incomingSideBlocked = true;
    }
    const enemyLandT = Math.max(0, (ed - 0.60) / 4.42);
    if (distFromGK >= 5.0 && enemyLandT + 0.08 < estLoftFlight && ed < 3.25) {
      loftLandingLost = true;
    }
  }

  let lowMateBlocked = false;
  for (const other of mates) {
    if (other.id === m.id) continue;
    const seg = pointToSegmentDist(other.x, other.z, gk.x, gk.z, m.x, m.z);
    if (seg.t > 0.05 && seg.t < 0.88 && seg.dist < 1.15) {
      lowMateBlocked = true;
      break;
    }
  }

  const minSafeThreshold = Math.max(2.65, safePassMinDist * 0.62);
  const safetyStatus: 'SAFE' | 'PRESSURED' | 'DANGEROUS' =
    markerDist < minSafeThreshold ||
    effectiveMarkerDist < 2.25 ||
    interceptMargin < 0.1 ||
    frontCloseBlocked ||
    incomingSideBlocked ||
    (loftLandingLost && markerDist < 3.15)
      ? 'DANGEROUS'
      : markerDist < 3.9 || effectiveMarkerDist < 3.4 || interceptMargin < 0.52 || laneClear < 0.56
        ? 'PRESSURED'
        : 'SAFE';

  const safetyScore =
    (safetyStatus === 'SAFE' ? 8.0 : safetyStatus === 'PRESSURED' ? 2.5 : -10.0) +
    effectiveMarkerDist * 1.45 +
    clamp(interceptMargin, -1.5, 3.0) * 1.8 +
    laneClear * 4.5 -
    (frontCloseBlocked ? 3.5 : 0) -
    (incomingSideBlocked ? 4.0 : 0);

  return {
    safetyStatus,
    marker,
    markerDist,
    effectiveMarkerDist,
    laneClear,
    interceptMargin,
    lowEnemyBlocked,
    lowMateBlocked,
    frontCloseBlocked,
    safetyScore,
  };
}

export function findSafeGKDistributionPlan(
  gk: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  safePassMinDist: number
): GKDistributionPlan {
  const dir = getTeamDir(gk.team, half);
  const mates = players.filter((p) => p.team === gk.team && p.id !== gk.id && !p.isEjected);
  const enemies = players.filter((p) => p.team !== gk.team && !p.isEjected);

  let bestMate: PlayerEntity | null = null;
  let bestSafety: 'SAFE' | 'PRESSURED' | 'DANGEROUS' = 'DANGEROUS';
  let bestScore = -999;
  let bestFrontBlocked = false;
  let bestMode: 'LOW_FEET' | 'HIGH_OVERHEAD' | 'FOOT_PUNT' = 'LOW_FEET';
  let watchedDangerousMate: { mate: PlayerEntity; marker: PlayerEntity | null; markerDist: number } | null = null;
  let closestDangerousDist = 99;

  for (const m of mates) {
    const distFromGK = dist2D(m.x, m.z, gk.x, gk.z);
    const assessment = assessTeammateSafetyForGK(gk, m, enemies, mates, safePassMinDist);

    if (assessment.safetyStatus === 'DANGEROUS') {
      if (distFromGK < closestDangerousDist) {
        closestDangerousDist = distFromGK;
        watchedDangerousMate = {
          mate: m,
          marker: assessment.marker,
          markerDist: assessment.markerDist,
        };
      }
      continue;
    }

    const withinHandThrowHalf = m.x * dir <= -1.2 && distFromGK <= 14.5;
    const canThrowLowToFeet =
      withinHandThrowHalf &&
      distFromGK < 9.5 &&
      assessment.safetyStatus === 'SAFE' &&
      !assessment.lowEnemyBlocked &&
      !assessment.lowMateBlocked &&
      !assessment.frontCloseBlocked &&
      assessment.markerDist >= 3.4;

    const mode: 'LOW_FEET' | 'HIGH_OVERHEAD' | 'FOOT_PUNT' = canThrowLowToFeet
      ? 'LOW_FEET'
      : withinHandThrowHalf
        ? 'HIGH_OVERHEAD'
        : 'FOOT_PUNT';

    let score = assessment.safetyScore;
    if (mode === 'LOW_FEET') {
      score += 2.2;
    } else if (mode === 'HIGH_OVERHEAD') {
      score += (m.x - gk.x) * dir * 0.14;
    } else {
      score += (m.x - gk.x) * dir * 0.16 - 0.5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestMate = m;
      bestSafety = assessment.safetyStatus;
      bestMode = mode;
      bestFrontBlocked =
        assessment.frontCloseBlocked ||
        (mode === 'LOW_FEET' && (assessment.lowEnemyBlocked || assessment.lowMateBlocked));
    }
  }

  return {
    target: bestMate,
    targetSafety: bestSafety,
    watchedDangerousMate,
    frontBlocked: bestFrontBlocked,
    throwMode: bestMode,
    mustLoftPunt: !bestMate || bestMode === 'FOOT_PUNT',
  };
}

function distributeFromGK(
  gk: PlayerEntity,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2,
  config: BookGameConfig,
  hooks: GKHooks
) {
  const dir = getTeamDir(gk.team, half);
  ball.inGKHandsId = null;
  ball.gkHoldTimer = 0;
  gk.cooldown = 0.6;

  const plan = findSafeGKDistributionPlan(gk, players, half, config.gkAI.safePassMinDist);
  const bestMate = plan.target;
  if (bestMate) {
    gk.targetYaw = Math.atan2(bestMate.x - gk.x, bestMate.z - gk.z);
    gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 0.85);
  }
  const fwdX = Math.sin(gk.yaw);
  const fwdZ = Math.cos(gk.yaw);
  ball.x = gk.x + fwdX * 0.42;
  ball.z = gk.z + fwdZ * 0.42;

  const clampToOwnHalfX = (rawX: number) =>
    dir === 1 ? clamp(rawX, -HALF_L + 1.4, -1.6) : clamp(rawX, 1.6, HALF_L - 1.4);

  if (bestMate && plan.throwMode === 'LOW_FEET' && plan.targetSafety === 'SAFE') {
    const aimX = clampToOwnHalfX(bestMate.x + bestMate.vx * 0.14);
    const aimZ = clamp(bestMate.z + bestMate.vz * 0.14, -HALF_W + 1.4, HALF_W - 1.4);
    const d = clamp(dist2D(ball.x, ball.z, aimX, aimZ), 0.5, 10.5);
    ball.y = 0.30;
    const rollSpeed = clamp(4.8 + d * 0.44, 5.2, 8.2);
    hooks.kickBall(gk, aimX, aimZ, rollSpeed, 0.35, 'gkThrow', 0, bestMate);
    gk.lastActionLabel = `GK ném nhẹ an toàn cho #${bestMate.number}`;
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} ném nhẹ an toàn cho #${bestMate.number}`);
  } else if (bestMate && plan.throwMode === 'HIGH_OVERHEAD' && plan.targetSafety !== 'DANGEROUS') {
    const rawAimX = bestMate.x + bestMate.vx * 0.28;
    const aimX = clampToOwnHalfX(rawAimX);
    const aimZ = clamp(bestMate.z + bestMate.vz * 0.28, -HALF_W + 1.5, HALF_W - 1.5);
    const d = clamp(dist2D(ball.x, ball.z, aimX, aimZ), 2.0, 14.2);

    ball.y = 1.55;
    const targetPeak = clamp(2.65 + d * 0.06, 2.8, 3.45);
    const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, ball.y, d, targetPeak, 0.94, 5.4, 10.8);

    hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkThrow', 0, bestMate);
    gk.lastActionLabel = `GK ném bổng nửa sân cho #${bestMate.number}`;
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} ném bổng an toàn cho #${bestMate.number}`);
  } else if (bestMate && plan.throwMode === 'FOOT_PUNT' && plan.targetSafety !== 'DANGEROUS') {
    const rawD = dist2D(ball.x, ball.z, bestMate.x, bestMate.z);
    const leadFactor = clamp(0.28 + rawD * 0.012, 0.28, 0.55);
    const aimX = clamp(bestMate.x + bestMate.vx * leadFactor, -HALF_L + 2.2, HALF_L - 2.2);
    const aimZ = clamp(bestMate.z + bestMate.vz * leadFactor, -HALF_W + 2.2, HALF_W - 2.2);
    const d = Math.max(4.0, dist2D(ball.x, ball.z, aimX, aimZ));

    ball.y = 0.24;
    const targetPeak = clamp(3.3 + d * 0.085, 3.5, 5.0);
    const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, ball.y, d, targetPeak, 0.95, 10.2, 16.4);

    hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0, bestMate);
    gk.lastActionLabel = `GK dùng chân phát dài cho #${bestMate.number}!`;
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} dùng chân phát bóng dài cho #${bestMate.number}`);
  } else {
    const enemies = players.filter((e) => e.team !== gk.team && !e.isEjected);
    const leftOpps = enemies.filter((e) => e.z < 0).length;
    const rightOpps = enemies.filter((e) => e.z >= 0).length;
    const wideSign = leftOpps < rightOpps ? -1 : rightOpps < leftOpps ? 1 : gk.z >= 0 ? -1 : 1;
    const aimX = dir * 4.5;
    const aimZ = wideSign * 3.8;
    const d = Math.max(4.0, dist2D(ball.x, ball.z, aimX, aimZ));
    ball.y = 0.24;
    const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, ball.y, d, 4.4, 0.92, 9.8, 15.0);
    hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0);
    gk.lastActionLabel = 'Đồng đội bị kèm chặt — GK phát dài vào khoảng trống';
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} phát dài tránh cầu thủ bị kèm`);
  }
}

export function updateGoalkeeperAI(
  gk: PlayerEntity,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2,
  config: BookGameConfig,
  dt: number,
  hooks: GKHooks,
  rng: RandomFn = Math.random
) {
  const dir = getTeamDir(gk.team, half);
  const ownGoalX = -dir * HALF_L;
  const minBoxX = dir === 1 ? -HALF_L + 0.65 : HALF_L - (BOX_DEPTH - 0.35);
  const maxBoxX = dir === 1 ? -HALF_L + (BOX_DEPTH - 0.35) : HALF_L - 0.65;

  if (ball.inGKHandsId === gk.id) {
    const ownCB = players.find((p) => p.team === gk.team && p.role === 'CB');
    const ownMF = players.find((p) => p.team === gk.team && p.role === 'MF');
    if (ownCB) ownCB.hasGKCommand = null;
    if (ownMF) ownMF.hasGKCommand = null;
    const enemies = players.filter((e) => e.team !== gk.team && !e.isEjected);
    const nearestOpp = enemies.slice().sort((a, c) => dist2D(gk.x, gk.z, a.x, a.z) - dist2D(gk.x, gk.z, c.x, c.z))[0];
    const oppDist = nearestOpp ? dist2D(gk.x, gk.z, nearestOpp.x, nearestOpp.z) : 99;

    let holdTargetX = clamp(ownGoalX + dir * 2.4, minBoxX, maxBoxX);
    let holdTargetZ = 0;
    if (nearestOpp && oppDist < 6.5) {
      const evadeSign = Math.abs(nearestOpp.z - gk.z) < 0.25 ? (gk.z >= 0 ? -1 : 1) : nearestOpp.z > gk.z ? -1 : 1;
      holdTargetX = clamp(ownGoalX + dir * 1.9, minBoxX, maxBoxX);
      holdTargetZ = clamp(evadeSign * 3.1, -BOX_WIDTH * 0.38, BOX_WIDTH * 0.38);
    }

    const dHold = dist2D(gk.x, gk.z, holdTargetX, holdTargetZ);
    const blend = 1 - Math.exp(-8 * dt);
    if (dHold > 0.22) {
      const spd = Math.min(3.4, dHold * 2.6);
      gk.vx += (((holdTargetX - gk.x) / dHold) * spd - gk.vx) * blend;
      gk.vz += (((holdTargetZ - gk.z) / dHold) * spd - gk.vz) * blend;
      gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
      gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.42, BOX_WIDTH * 0.42);
      gk.animState = 'run';
    } else {
      gk.vx *= Math.pow(0.05, dt);
      gk.vz *= Math.pow(0.05, dt);
      gk.animState = 'gkReady';
    }

    const safePlan = findSafeGKDistributionPlan(gk, players, half, config.gkAI.safePassMinDist);
    const hasSafeTarget = Boolean(
      safePlan.target &&
        safePlan.targetSafety === 'SAFE' &&
        (!safePlan.frontBlocked || safePlan.throwMode !== 'LOW_FEET')
    );

    if (hasSafeTarget && safePlan.target) {
      gk.targetYaw = Math.atan2(safePlan.target.x - gk.x, safePlan.target.z - gk.z);
    } else if (safePlan.watchedDangerousMate) {
      const dm = safePlan.watchedDangerousMate;
      const lookYawMate = Math.atan2(dm.mate.x - gk.x, dm.mate.z - gk.z);
      const scanSweep = Math.sin(ball.gkHoldTimer * 3.2) * 0.42;
      gk.targetYaw = normalizeAngle(lookYawMate + scanSweep);
    } else {
      const forwardYaw = Math.atan2(dir, 0);
      gk.targetYaw = normalizeAngle(forwardYaw + Math.sin(ball.gkHoldTimer * 3.0) * 0.52);
    }
    gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 7.2 * dt);

    if (!hasSafeTarget && safePlan.watchedDangerousMate) {
      const dm = safePlan.watchedDangerousMate;
      gk.lastActionLabel = dm.marker
        ? `GK nhìn #${dm.mate.number} đang bị #${dm.marker.number} kèm — chờ đồng đội an toàn!`
        : `GK quan sát #${dm.mate.number} nguy hiểm, chưa chuyền!`;
    } else if (safePlan.target) {
      gk.lastActionLabel =
        safePlan.throwMode === 'FOOT_PUNT'
          ? `GK dùng chân phát dài cho #${safePlan.target.number} an toàn`
          : safePlan.throwMode === 'HIGH_OVERHEAD'
            ? `GK ném bổng nửa sân cho #${safePlan.target.number} thoáng`
            : safePlan.frontBlocked
              ? 'GK di chuyển né đối thủ tìm góc chuyền!'
              : `GK ném nhẹ cho #${safePlan.target.number} an toàn nhất`;
    } else {
      gk.lastActionLabel = 'GK quan sát toàn sân — mọi đồng đội đều bị kèm!';
    }

    const readyToThrowSafe = ball.gkHoldTimer > 0.72 && hasSafeTarget && dHold < 1.35;
    const readyToPassPressured =
      ball.gkHoldTimer > 1.75 &&
      Boolean(safePlan.target && safePlan.targetSafety === 'PRESSURED' && safePlan.throwMode !== 'LOW_FEET');
    const mustClearUpfield = ball.gkHoldTimer > 2.65;

    if (readyToThrowSafe || readyToPassPressured || mustClearUpfield) {
      distributeFromGK(gk, players, ball, half, config, hooks);
    }
    return;
  }

  const gkVision = getGKVisionOfBall(gk, players, ball);
  const ballSpeed = Math.hypot(ball.vx, ball.vy, ball.vz);
  const speedTowardThresh = ball.y > 0.85 ? 2.2 : 3.2;
  const ballMovingTowardGoal = ball.vx * dir < -speedTowardThresh;
  const distToGoalLine = Math.abs(ball.x - ownGoalX);
  const reactionDist = gkVision.screened ? 9.4 : 15.3;
  const reactionWindow = gkVision.screened ? 0.58 : 1.03;
  const gkSeesBall = gkVision.confidence > 0.25 || distToGoalLine < 6.75;

  if (ballMovingTowardGoal && gkSeesBall && distToGoalLine < reactionDist && !ball.inGKHandsId) {
    const distToGKPlane = Math.max(0.2, (ball.x - gk.x) * dir);
    const timeToPlane =
      (ball.x - gk.x) * dir > 0.15
        ? distToGKPlane / Math.max(1, Math.abs(ball.vx))
        : distToGoalLine / Math.max(1, Math.abs(ball.vx));
    if (timeToPlane < reactionWindow) {
      const predZ = ball.z + ball.vz * timeToPlane;
      const predY = Math.max(0.15, ball.y + ball.vy * timeToPlane - 0.5 * config.physics.gravity * timeToPlane * timeToPlane);

      if (Math.abs(predZ) <= GOAL_WIDTH / 2 + 0.95 && predY <= GOAL_HEIGHT + 0.58) {
        const dz = predZ - gk.z;

        if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) && gk.cooldown <= 0) {
          executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
          return;
        }

        if (predY > 1.48 && (ballSpeed >= 9.2 || predY > 1.72) && Math.abs(dz) <= 1.05 && timeToPlane <= 0.34 && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
          gk.animState = 'gkJumpParry';
          gk.vy = clamp(3.1 + (predY - 1.42) * 1.8, 3.1, 4.45);
          gk.y = Math.max(gk.y, 0.05);
          gk.vz = clamp(dz * 3.6, -3.1, 3.1);
          gk.vx = 0;
          gk.actionDuration = 0.48;
          gk.actionTimer = 0.48;
          gk.diveCooldown = 0.94;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.8 * dt);
          gk.lastActionLabel = 'GK bật nhảy đẩy bóng bay bổng!';
          return;
        }

        if (Math.abs(dz) <= 0.92 || ballSpeed < 10.5 || timeToPlane > 0.34) {
          const stepVz = clamp(dz * 4.3, -4.15, 4.15);
          gk.vx = 0;
          gk.vz = stepVz;
          gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
          gk.animState = Math.abs(stepVz) > 0.45 ? 'run' : 'gkReady';
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10 * dt);
          gk.lastActionLabel = predY > 1.48 && ballSpeed >= 9.2 ? 'GK canh điểm rơi chuẩn bị nhảy đẩy bóng' : 'GK bước đón bắt gọn bóng!';
          return;
        }

        if (Math.abs(dz) > 0.92 && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
          const isLeftRelativeToGK = (dir === 1 && dz < 0) || (dir === -1 && dz > 0);
          const isHigh = predY > 1.24 && ballSpeed >= 10.5;
          gk.animState = isLeftRelativeToGK
            ? isHigh
              ? 'gkDiveLeftHigh'
              : 'gkDiveLeftLow'
            : isHigh
              ? 'gkDiveRightHigh'
              : 'gkDiveRightLow';
          if (isHigh) {
            gk.vy = clamp(2.55 + (predY - 1.2) * 1.55, 2.55, 3.9);
            gk.y = Math.max(gk.y, 0.05);
          }
          gk.actionDuration = 0.48;
          gk.actionTimer = 0.48;
          gk.diveCooldown = 1.02;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.8 * dt);
          gk.vz = Math.sign(dz) * clamp(Math.abs(dz) * 3.4, 2.6, 4.85);
          gk.vx = 0;
          gk.lastActionLabel = gkVision.screened
            ? 'GK bị che tầm nhìn, bay người muộn!'
            : isHigh
              ? 'GK bay cao cản phá!'
              : 'GK lăn xà cản phá!';
          return;
        }
      }
    }
  }

  const enemyTeam: TeamId = gk.team === 'home' ? 'away' : 'home';
  const poss = getTeamPossessionState(players, ball);
  const enemyCarrier = players
    .filter((p) => p.team === enemyTeam && p.role !== 'GK' && !p.isEjected)
    .sort((a, c) => dist2D(a.x, a.z, ball.x, ball.z) - dist2D(c.x, c.z, ball.x, ball.z))[0];
  const cb = players.find((p) => p.team === gk.team && p.role === 'CB' && !p.isEjected);
  const mf = players.find((p) => p.team === gk.team && p.role === 'MF' && !p.isEjected);
  const enemyTeamHasBall = enemyTeam === 'home' ? poss.homeHasBall : poss.awayHasBall;
  const ballInsideThreat = dist2D(ball.x, ball.z, ownGoalX, 0) < 19.2;

  const { stranded: gkStranded, recoverX, recoverZ } = isGKStranded(gk, ball, ownGoalX, dir);

  if (config.gkAI.allowCbCommand && enemyTeamHasBall && ballInsideThreat) {
    const threats = rankDefensiveThreats(
      players.filter((e) => e.team === enemyTeam && e.role !== 'GK' && !e.isEjected),
      ownGoalX,
      dir
    );

    const cbMarkedThreat =
      cb && !gkStranded && cb.markingTargetId
        ? threats.find((t) => t.id === cb.markingTargetId)
        : undefined;
    const primaryThreat =
      cbMarkedThreat &&
      threats[0] &&
      (cbMarkedThreat.id === threats[0].id ||
        dist2D(cbMarkedThreat.x, cbMarkedThreat.z, ownGoalX, 0) <=
          dist2D(threats[0].x, threats[0].z, ownGoalX, 0) + 2.5 ||
        (cb && dist2D(cb.x, cb.z, cbMarkedThreat.x, cbMarkedThreat.z) < dist2D(cb.x, cb.z, threats[0].x, threats[0].z)))
        ? cbMarkedThreat
        : threats[0];
    const secondaryThreat = threats.find((t) => !primaryThreat || t.id !== primaryThreat.id);
    const deepDangerThreats = threats.filter(
      (t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.0 || (t.x - ownGoalX) * dir < 16.5
    );
    const isCB1v2 = Boolean(
      primaryThreat &&
        secondaryThreat &&
        deepDangerThreats.length >= 2 &&
        (dist2D(secondaryThreat.x, secondaryThreat.z, ownGoalX, 0) < 17.5 ||
          (secondaryThreat.x - ownGoalX) * dir < 17.5)
    );

    if (cb && gkStranded) {
      let cbCmdZ = recoverZ;
      if (dist2D(recoverX, cbCmdZ, gk.x, gk.z) < 1.1) {
        cbCmdZ = clamp(cbCmdZ + (cbCmdZ >= gk.z ? 1.1 : -1.1), -GOAL_WIDTH * 0.42, GOAL_WIDTH * 0.42);
      }
      cb.markingTargetId = null;
      cb.lastActionLabel = 'CB chắn khung thành khi GK bị trớ!';
      cb.hasGKCommand = {
        targetX: recoverX,
        targetZ: cbCmdZ,
        ttl: 0.35,
      };
    } else if (cb) {
      cb.hasGKCommand = null;
    }

    if (mf && isCB1v2 && secondaryThreat) {
      const gx = ownGoalX - secondaryThreat.x;
      const gz = 0 - secondaryThreat.z;
      const gLen = Math.max(0.1, Math.hypot(gx, gz));
      const remFoot = evaluateEnemyBodyAndFootThreat(secondaryThreat, ownGoalX, dir);
      const insideShiftZ = Math.abs(secondaryThreat.z) > 0.35 ? -Math.sign(secondaryThreat.z) * 0.24 : 0;
      const mfCmdX = clampFromOwn(dir, secondaryThreat.x + (gx / gLen) * 0.96 + remFoot.strongFootShadeX * 0.72, 3.6, 12.5);
      let mfCmdZ = clamp(secondaryThreat.z + (gz / gLen) * 0.96 + insideShiftZ + remFoot.strongFootShadeZ * 0.72, -HALF_W + 1.2, HALF_W - 1.2);
      if (cb && dist2D(mfCmdX, mfCmdZ, cb.x, cb.z) < 2.1) {
        mfCmdZ = clamp(cb.z + (mfCmdZ >= cb.z ? 2.1 : -2.1), -HALF_W + 1.2, HALF_W - 1.2);
      }
      mf.markingTargetId = secondaryThreat.id;
      mf.hasGKCommand = {
        targetX: mfCmdX,
        targetZ: mfCmdZ,
        ttl: 0.35,
      };
      mf.lastActionLabel = `MF hỗ trợ bên trong kèm #${secondaryThreat.number} (1v2) theo lệnh GK`;
    } else if (mf) {
      const farPostSide =
        Math.abs(ball.z) > 0.35
          ? -Math.sign(ball.z)
          : primaryThreat && Math.abs(primaryThreat.z) > 0.35
            ? -Math.sign(primaryThreat.z)
            : -dir;
      const farPostX = clampFromOwn(dir, ownGoalX + dir * 6.4, 4.5, 12.5);
      const farPostZ = clamp(farPostSide * 3.15, -HALF_W + 1.8, HALF_W - 1.8);
      let mfCmdX = farPostX;
      let mfCmdZ = farPostZ;
      const threatInMidOrOwnHalf = Boolean(secondaryThreat && (secondaryThreat.x - ownGoalX) * dir < 20.5);
      if (secondaryThreat && (secondaryThreat.x - ownGoalX) * dir < 25.5) {
        const ux = secondaryThreat.x + secondaryThreat.vx * 0.18;
        const uz = secondaryThreat.z + secondaryThreat.vz * 0.18;
        const gx = ownGoalX - ux;
        const gz = 0 - uz;
        const gLen = Math.max(0.1, Math.hypot(gx, gz));
        const remFoot = evaluateEnemyBodyAndFootThreat(secondaryThreat, ownGoalX, dir);
        const markX = clampFromOwn(dir, ux + (gx / gLen) * 0.98 + remFoot.strongFootShadeX * 0.72, 4.8, 12.5);
        const markZ = clamp(uz + (gz / gLen) * 0.98 + remFoot.strongFootShadeZ * 0.72, -HALF_W + 1.2, HALF_W - 1.2);
        const threatDeep = (ux - ownGoalX) * dir < 17.5;
        mfCmdX = threatDeep ? markX : threatInMidOrOwnHalf ? farPostX * 0.20 + markX * 0.80 : farPostX * 0.35 + markX * 0.65;
        mfCmdZ = threatDeep ? markZ : threatInMidOrOwnHalf ? farPostZ * 0.22 + markZ * 0.78 : farPostZ * 0.42 + markZ * 0.58;
        mf.markingTargetId = secondaryThreat.id;
        mf.lastActionLabel = threatInMidOrOwnHalf
          ? `MF lùi sân nhà bám kèm #${secondaryThreat.number} theo lệnh GK`
          : `MF kèm cột hai & theo #${secondaryThreat.number} (1v1) theo lệnh GK`;
      } else {
        mf.markingTargetId = null;
        mf.lastActionLabel = 'MF kèm cột hai (1v1) theo lệnh GK';
      }
      if (threatInMidOrOwnHalf) {
        if (cb && dist2D(mfCmdX, mfCmdZ, cb.x, cb.z) < 2.15) {
          mfCmdZ = clamp(cb.z + (mfCmdZ >= cb.z ? 2.15 : -2.15), -HALF_W + 1.2, HALF_W - 1.2);
        }
      } else if (cb && dist2D(mfCmdX, mfCmdZ, cb.x, cb.z) < 4.3) {
        mfCmdX = clampFromOwn(dir, cb.x + dir * 4.3, 4.8, 12.5);
        mfCmdZ = clamp(farPostZ, -HALF_W + 1.4, HALF_W - 1.4);
      }
      mf.hasGKCommand = {
        targetX: mfCmdX,
        targetZ: mfCmdZ,
        ttl: 0.35,
      };
    }
  } else {
    if (cb && (!config.gkAI.allowCbCommand || !gkStranded || !enemyTeamHasBall || !ballInsideThreat)) {
      cb.hasGKCommand = null;
    }
    if (mf && (!config.gkAI.allowCbCommand || !enemyTeamHasBall || !ballInsideThreat)) {
      mf.hasGKCommand = null;
    }
  }

  const attackerBreakaway =
    enemyCarrier &&
    dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) < 1.8 &&
    (!cb || (enemyCarrier.x - cb.x) * dir < 0) &&
    dist2D(ball.x, ball.z, ownGoalX, 0) < config.gkAI.rush1v1TriggerDist;

  const teamHasBall = gk.team === 'home' ? poss.homeHasBall : poss.awayHasBall;
  const ballInOwnBox = isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius);
  const isIllegalBackPassBall = Boolean(
    ball.isFootPass &&
      ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id
  );
  const sweeperRush = Boolean(
    !ballInOwnBox &&
      !ball.inGKHandsId &&
      !teamHasBall &&
      cb &&
      (ball.x - cb.x) * dir < -0.4 &&
      dist2D(ball.x, ball.z, ownGoalX, 0) < BOX_DEPTH + 2.4 &&
      ballSpeed < 9.5 &&
      (!enemyCarrier || dist2D(gk.x, gk.z, ball.x, ball.z) + 0.45 < dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z))
  );

  let targetX: number;
  let targetZ: number;

  if (attackerBreakaway && !ball.inGKHandsId) {
    const rushRatio = 0.46;
    targetX = clamp(ownGoalX + (ball.x - ownGoalX) * rushRatio, minBoxX, maxBoxX);
    targetZ = clamp(ball.z * 0.58, -BOX_WIDTH * 0.42, BOX_WIDTH * 0.42);

    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.45) {
      gk.animState = 'gkSpread1v1';
      gk.lastActionLabel = 'GK 1v1 che thân & che háng!';
      if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && ballInOwnBox && gk.cooldown <= 0) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }
    }
  } else if (sweeperRush) {
    targetX = clampFromOwn(dir, ball.x, 1.0, BOX_DEPTH + 1.85);
    targetZ = clamp(ball.z, -BOX_WIDTH * 0.58, BOX_WIDTH * 0.58);
    gk.lastActionLabel = 'GK băng ra ngoài vòng cấm quét bóng bằng chân!';
    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.05 && gk.cooldown <= 0) {
      const clearX = dir * 4.5;
      const clearZ = clamp(ball.z >= 0 ? 4.5 : -4.5, -HALF_W + 2.0, HALF_W - 2.0);
      const dClr = Math.max(4.0, dist2D(ball.x, ball.z, clearX, clearZ));
      const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, Math.max(0.2, ball.y), dClr, 3.8, 0.92, 9.6, 15.2);
      ball.isFootPass = false;
      hooks.kickBall(gk, clearX, clearZ, horizSpeed, neededVy, 'gkPunt', 0);
      hooks.onGKInterceptedBall(gk);
      gk.lastActionLabel = 'GK quét bóng bằng chân ngoài vòng cấm!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} băng ra quét bóng ngoài vòng cấm`);
      return;
    }
  } else if (ballInOwnBox && !ball.inGKHandsId && (!enemyCarrier || dist2D(gk.x, gk.z, ball.x, ball.z) < dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) + 0.6)) {
    targetX = clamp(ball.x, minBoxX, maxBoxX);
    targetZ = clamp(ball.z, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
    gk.lastActionLabel = isIllegalBackPassBall ? 'Luật chuyền về — GK xử lý bằng chân!' : 'GK ra đón bóng trong vạch cấm';
  } else if (teamHasBall && dist2D(ball.x, ball.z, ownGoalX, 0) < 16.0) {
    targetX = clamp(ownGoalX + dir * 4.0, minBoxX, maxBoxX);
    targetZ = clamp(ball.z * 0.34, -3.0, 3.0);
    gk.lastActionLabel = 'GK dâng cao hỗ trợ trong vạch';
  } else {
    const narrow = config.gkAI.angleNarrowStrength;
    const baitSign = Math.abs(ball.z) < 0.05 ? -dir : ball.z > 0 ? -1 : 1;
    const baitOffset = baitSign * config.gkAI.baitOpenBias * 1.2;
    targetX = clamp(ownGoalX + dir * (1.15 + narrow * 1.05), minBoxX, maxBoxX);
    targetZ = clamp((ball.z / HALF_W) * (GOAL_WIDTH * 0.44 * narrow) + baitOffset, -GOAL_WIDTH * 0.48, GOAL_WIDTH * 0.48);
  }

  if (!ball.inGKHandsId && ballInOwnBox && canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && gk.cooldown <= 0) {
    executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
    return;
  }

  const d = dist2D(gk.x, gk.z, targetX, targetZ);
  const maxGkSpeed = attackerBreakaway || sweeperRush ? 4.6 : 3.6;
  const blend = 1 - Math.exp(-9 * dt);
  const moveMinX = sweeperRush ? (dir === 1 ? -HALF_L + 0.65 : HALF_L - (BOX_DEPTH + 1.85)) : minBoxX;
  const moveMaxX = sweeperRush ? (dir === 1 ? -HALF_L + (BOX_DEPTH + 1.85) : HALF_L - 0.65) : maxBoxX;
  const moveMaxZ = sweeperRush ? BOX_WIDTH * 0.62 : BOX_WIDTH * 0.45;
  if (d > 0.12) {
    const desiredSpd = Math.min(maxGkSpeed, d * 3.1);
    const desVx = ((targetX - gk.x) / d) * desiredSpd;
    const desVz = ((targetZ - gk.z) / d) * desiredSpd;
    gk.vx += (desVx - gk.vx) * blend;
    gk.vz += (desVz - gk.vz) * blend;
    gk.x = clamp(gk.x + gk.vx * dt, moveMinX, moveMaxX);
    gk.z = clamp(gk.z + gk.vz * dt, -moveMaxZ, moveMaxZ);
    if (gk.animState !== 'gkSpread1v1') {
      gk.animState = Math.hypot(gk.vx, gk.vz) > 0.65 ? 'run' : 'gkReady';
    }
  } else {
    const damp = Math.pow(0.05, dt);
    gk.vx *= damp;
    gk.vz *= damp;
    if (gk.animState !== 'gkSpread1v1') gk.animState = 'gkReady';
  }
  gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
  gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 8.6 * dt);
}
