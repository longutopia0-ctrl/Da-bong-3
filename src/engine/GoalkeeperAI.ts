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
import { AIR_DRAG_RATE, computeBallisticPassSpeed } from './BallPhysics';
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

export function predictBallAtPlaneWithSpin(
  ball: Pick<BallEntity, 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz' | 'spinY' | 'radius'>,
  targetX: number,
  dir: number,
  gravity: number,
  turfFriction = 0.985,
  ballRestitution = 0.55
): { predZ: number; predY: number; timeToPlane: number; straightPredZ: number } {
  const distToPlane = Math.max(0.1, (ball.x - targetX) * dir);
  const straightTime = distToPlane / Math.max(1.0, Math.abs(ball.vx));
  const straightPredZ = ball.z + ball.vz * straightTime;

  if ((ball.x - targetX) * dir <= 0 || ball.vx * dir >= -0.35) {
    const predY = Math.max(
      ball.radius,
      ball.y + ball.vy * straightTime - 0.5 * gravity * straightTime * straightTime
    );
    return { predZ: straightPredZ, predY, timeToPlane: straightTime, straightPredZ };
  }

  let px = ball.x;
  let py = ball.y;
  let pz = ball.z;
  let vx = ball.vx;
  let vy = ball.vy;
  let vz = ball.vz;
  let spinY = ball.spinY;
  let t = 0;
  const subDt = 0.02;
  const maxSteps = 75;

  for (let i = 0; i < maxSteps; i++) {
    const prevX = px;
    const prevY = py;
    const prevZ = pz;

    if (Math.hypot(vx, vz) > 1.8 && Math.abs(spinY) > 0.01) {
      const magnusFactor = 0.165;
      vx += -vz * spinY * magnusFactor * subDt;
      vz += vx * spinY * magnusFactor * subDt;
    }

    vy -= gravity * subDt;
    px += vx * subDt;
    py += vy * subDt;
    pz += vz * subDt;

    if (py <= ball.radius) {
      py = ball.radius;
      vy = vy < -1.1 ? -vy * ballRestitution : 0;
      const groundDamp = Math.pow(turfFriction, subDt * 60);
      vx *= groundDamp;
      vz *= groundDamp;
      spinY *= Math.pow(0.94, subDt * 60);
    } else {
      const airDamp = Math.exp(-AIR_DRAG_RATE * subDt);
      vx *= airDamp;
      vz *= airDamp;
    }

    t += subDt;

    if ((px - targetX) * dir <= 0) {
      const prevGap = (prevX - targetX) * dir;
      const stepDelta = Math.max(1e-4, (prevX - px) * dir);
      const frac = clamp(prevGap / stepDelta, 0, 1);
      const predZ = prevZ + (pz - prevZ) * frac;
      const predY = Math.max(ball.radius, prevY + (py - prevY) * frac);
      const exactT = Math.max(0.01, t - subDt + subDt * frac);
      return { predZ, predY, timeToPlane: exactT, straightPredZ };
    }
    if (vx * dir >= -0.2) break;
  }

  return {
    predZ: pz,
    predY: Math.max(ball.radius, py),
    timeToPlane: t,
    straightPredZ,
  };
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
      ? baseReach + 0.24
      : isDiving
        ? baseReach + 0.14
        : gk.animState === 'gkSpread1v1'
          ? baseReach + 0.06
          : baseReach;
  const standingHeight = isJumpParry || isHighDive ? 2.38 : isDiving ? 1.48 : 1.76;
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
      // Dangerous / screened / pressured: push HIGH & wide toward far-post ("cột 2") / safest sideline away from opponents
      let leftDanger = 0;
      let rightDanger = 0;
      for (const e of enemies) {
        const dE = dist2D(ball.x, ball.z, e.x, e.z);
        if (dE > 9.5) continue;
        const forwardOfGK = (e.x - ownGoalX) * dir > 0.3;
        const threatWeight = (1 / Math.max(0.65, dE)) * (forwardOfGK ? 1.25 : 0.75);
        if (e.z < -0.08) leftDanger += threatWeight;
        else if (e.z > 0.08) rightDanger += threatWeight;
      }
      // Prefer far-post (cột 2: opposite side of ball's entry lane) unless opponents occupy that side
      const farPostSide = Math.abs(ball.z) > 0.45 ? -Math.sign(ball.z) : Math.sign(ball.z - gk.z) || 1;
      const naturalSide =
        Math.abs(ball.z - gk.z) > 0.05 ? Math.sign(ball.z - gk.z) : farPostSide;
      const sideSign =
        Math.abs(leftDanger - rightDanger) > 0.14
          ? leftDanger < rightDanger
            ? -1
            : 1
          : Math.abs(ball.z) > 0.45
            ? farPostSide
            : naturalSide;

      const isCloseDangerClear = enemyDangerClose || gkVision.screened;
      const rawNx = dir * (isCloseDangerClear ? 0.40 : tooHighToCatch ? 0.52 : 0.56);
      const rawNz = sideSign * (isCloseDangerClear ? 0.92 : tooHighToCatch ? 0.85 : 0.83);
      const nLen = Math.hypot(rawNx, rawNz);
      const nx = rawNx / nLen;
      const nz = rawNz / nLen;
      const reboundSpeed = clamp(
        ballSpeed * (edgeStretch ? 0.52 : 0.48),
        isCloseDangerClear ? 7.8 : 6.8,
        13.5
      );

      ball.vx = nx * reboundSpeed;
      ball.vz = nz * reboundSpeed;
      // Push ball HIGH over attackers' heads toward far post / sideline
      ball.vy = tooHighToCatch
        ? clamp(Math.abs(ball.vy) * 0.45 + 4.9, 4.7, 8.2)
        : clamp(Math.abs(ball.vy) * 0.38 + ballSpeed * 0.22 + 2.4, 4.2, 7.6);

      gk.lastActionLabel = isCloseDangerClear
        ? 'Nguy hiểm sát gôn — GK đẩy thật cao ra biên cột 2!'
        : tooHighToCatch
          ? 'GK bật cao đẩy bóng bổng ra biên cột 2!'
          : 'GK đẩy bóng cao ra biên cột 2 an toàn!';
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} ${isCloseDangerClear ? 'đẩy bổng ra biên tránh đối thủ!' : 'đẩy bóng thật cao ra biên cột 2!'}`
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
  const isFarOutsideBoxLongShot = distToGoalLine >= BOX_DEPTH + 3.5;
  const isLongRangeShot = distToGoalLine >= 11.0;
  const isCloseRocketShot = distToGoalLine < 7.5 && ballSpeed >= 15.8;
  const reactionDist = gkVision.screened
    ? isFarOutsideBoxLongShot
      ? 11.6
      : 10.8
    : isFarOutsideBoxLongShot
      ? 19.0
      : 17.8;
  const baseReactionWindow = isLongRangeShot
    ? gkVision.screened
      ? 0.82
      : 1.38
    : gkVision.screened
      ? 0.58
      : 1.05;
  const reactionWindow = isFarOutsideBoxLongShot ? baseReactionWindow * 1.07 : baseReactionWindow;
  const gkSeesBall = gkVision.confidence > 0.25 || distToGoalLine < 6.75;

  if (ballMovingTowardGoal && gkSeesBall && distToGoalLine < reactionDist && !ball.inGKHandsId) {
    const planePred = predictBallAtPlaneWithSpin(
      ball,
      (ball.x - gk.x) * dir > 0.15 ? gk.x : ownGoalX,
      dir,
      config.physics.gravity,
      config.physics.turfFriction,
      config.physics.ballRestitution
    );
    const timeToPlane = planePred.timeToPlane;
    if (timeToPlane < reactionWindow) {
      // Curve-aware target prediction (+7% sharper reflex anticipation on shots far outside the box)
      const spinBlend = isFarOutsideBoxLongShot ? 1.0 : isLongRangeShot ? 0.96 : isCloseRocketShot ? 0.72 : 0.90;
      const predZ = planePred.straightPredZ + (planePred.predZ - planePred.straightPredZ) * spinBlend;
      const predY = planePred.predY;

      if (Math.abs(predZ) <= GOAL_WIDTH / 2 + 0.95 && predY <= GOAL_HEIGHT + 0.65) {
        const dz = predZ - gk.z;

        if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) && gk.cooldown <= 0) {
          executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
          return;
        }

        // Realistic close-range reflex limit: overpowering rocket from <7.5m beats dive/jump reaction latency
        if (isCloseRocketShot && timeToPlane < 0.20 && Math.abs(dz) > 0.65) {
          const lateFrac = clamp((timeToPlane - 0.06) / 0.16, 0.18, 0.55);
          const lateVz = clamp(dz * 2.2 * lateFrac, -2.1, 2.1);
          gk.vx = 0;
          gk.vz = lateVz;
          gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
          gk.animState = 'gkReady';
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 6.5 * dt);
          gk.lastActionLabel = 'Sút gần lực quá mạnh — GK phản xạ không kịp!';
          return;
        }

        if (predY > 1.42 && (ballSpeed >= 9.0 || predY > 1.65) && Math.abs(dz) <= 1.12 && timeToPlane <= 0.36 && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
          gk.animState = 'gkJumpParry';
          gk.vy = clamp(3.65 + (predY - 1.36) * 2.1, 3.65, 5.25);
          gk.y = Math.max(gk.y, 0.06);
          gk.vz = clamp(dz * 3.8, -3.3, 3.3);
          gk.vx = 0;
          gk.actionDuration = 0.50;
          gk.actionTimer = 0.50;
          gk.diveCooldown = 0.90;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11.2 * dt);
          gk.lastActionLabel = 'GK bật nhảy cao đẩy bóng bổng!';
          return;
        }

        if (Math.abs(dz) <= 0.90 || (ballSpeed < 10.5 && !isLongRangeShot) || timeToPlane > (isLongRangeShot ? 0.38 : 0.32)) {
          const farReflexMult = isFarOutsideBoxLongShot ? 1.07 : 1.0;
          const stepSpeedCap = (isLongRangeShot ? 4.45 : 4.15) * farReflexMult;
          const stepVz = clamp(dz * (isLongRangeShot ? 4.75 : 4.3) * farReflexMult, -stepSpeedCap, stepSpeedCap);
          gk.vx = 0;
          gk.vz = stepVz;
          gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
          gk.animState = Math.abs(stepVz) > 0.45 ? 'run' : 'gkReady';
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * farReflexMult * dt);
          gk.lastActionLabel =
            Math.abs(ball.spinY) > 1.2
              ? 'GK đọc độ xoáy bóng chuẩn bị bắt gọn!'
              : predY > 1.42 && ballSpeed >= 9.0
                ? 'GK canh điểm rơi chuẩn bị bật cao cản phá'
                : isFarOutsideBoxLongShot
                  ? 'GK phản xạ sút xa chuẩn bị bắt gọn!'
                  : 'GK bước đón bắt gọn bóng!';
          return;
        }

        if (Math.abs(dz) > 0.90 && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
          const isLeftRelativeToGK = (dir === 1 && dz < 0) || (dir === -1 && dz > 0);
          const isHigh = predY > 1.18 && ballSpeed >= 9.6;
          gk.animState = isLeftRelativeToGK
            ? isHigh
              ? 'gkDiveLeftHigh'
              : 'gkDiveLeftLow'
            : isHigh
              ? 'gkDiveRightHigh'
              : 'gkDiveRightLow';
          if (isHigh) {
            gk.vy = clamp(3.35 + (predY - 1.15) * 1.9, 3.35, 4.75);
            gk.y = Math.max(gk.y, 0.06);
          }
          // 0.30s active lateral glide across goal + 0.60s grounded lie & stand-up recovery
          gk.actionDuration = 0.90;
          gk.actionTimer = 0.90;
          gk.diveCooldown = 1.15;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11.0 * dt);
          const diveSpeedBoost = isFarOutsideBoxLongShot ? 1.07 : 1.0;
          gk.vz = Math.sign(dz) * clamp(Math.abs(dz) * 3.85 * diveSpeedBoost, 3.4, 5.65);
          gk.vx = dir * 0.55;
          gk.lastActionLabel = gkVision.screened
            ? 'GK bị che tầm nhìn, bay người muộn!'
            : isHigh
              ? 'GK bay cao lướt người hết tầm bắt bóng!'
              : 'GK bay người lăn xà cản phá!';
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

  const ballInOwnBox = isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius);
  const carrierInsideBoxLine = Boolean(
    enemyCarrier &&
      ((enemyCarrier.x - ownGoalX) * dir <= BOX_DEPTH + 0.35 &&
        Math.abs(enemyCarrier.z) <= BOX_WIDTH * 0.56)
  );
  const carrierNearBoxLine = Boolean(
    enemyCarrier &&
      dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) < 4.0 &&
      (enemyCarrier.x - ownGoalX) * dir <= BOX_DEPTH + 2.3 &&
      Math.abs(enemyCarrier.z) <= BOX_WIDTH * 0.72
  );
  const attackerBreakaway = Boolean(
    enemyCarrier &&
      dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) < 1.85 &&
      (carrierInsideBoxLine || ballInOwnBox) &&
      (!cb || (enemyCarrier.x - cb.x) * dir < 0.2) &&
      dist2D(ball.x, ball.z, ownGoalX, 0) < Math.min(config.gkAI.rush1v1TriggerDist, BOX_DEPTH + 0.9)
  );
  // Close FW threat inside or just outside penalty box line: GK steps forward to hold medium blocking gap directly on shot lane
  const enemyFWThreatClose = Boolean(
    !attackerBreakaway &&
      enemyCarrier &&
      (enemyCarrier.role === 'FW_L' || enemyCarrier.role === 'FW_R') &&
      carrierNearBoxLine &&
      dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) < 3.6
  );

  const teamHasBall = gk.team === 'home' ? poss.homeHasBall : poss.awayHasBall;
  const isIllegalBackPassBall = Boolean(
    ball.isFootPass &&
      ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id
  );
  const enemiesAll = players.filter((e) => e.team !== gk.team && !e.isEjected && e.stumbleTimer <= 0);
  const nearestEnemyToBallDist = enemiesAll.reduce(
    (bestD, e) => Math.min(bestD, dist2D(e.x, e.z, ball.x, ball.z)),
    99
  );
  const gkDistToBall = dist2D(gk.x, gk.z, ball.x, ball.z);

  // When a teammate passes back slowly and no enemy FW is dangerously close, GK runs up to meet the ball early instead of waiting passively
  const slowBackPassAdvance = Boolean(
    !ball.inGKHandsId &&
      ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id &&
      (ball.x - ownGoalX) * dir < 16.5 &&
      ballSpeed < 6.4 &&
      ball.vx * dir <= 0.35 &&
      nearestEnemyToBallDist > gkDistToBall + 1.0 &&
      nearestEnemyToBallDist >= 3.6
  );

  // When enemy FW threatens close on slow back-pass or inside/near box, ensure CB & MF stay glued to remaining runners to block cột 2
  if (enemyFWThreatClose && cb && mf && config.gkAI.allowCbCommand) {
    const threats = rankDefensiveThreats(
      enemiesAll.filter((e) => e.role !== 'GK'),
      ownGoalX,
      dir
    );
    const farRunner = threats.find((t) => enemyCarrier && t.id !== enemyCarrier.id);
    if (farRunner) {
      const gx = ownGoalX - farRunner.x;
      const gz = 0 - farRunner.z;
      const gLen = Math.max(0.1, Math.hypot(gx, gz));
      const farX = clampFromOwn(dir, farRunner.x + (gx / gLen) * 0.95, 2.5, 11.5);
      const farZ = clamp(farRunner.z + (gz / gLen) * 0.95, -HALF_W + 1.2, HALF_W - 1.2);
      const markerMate = dist2D(mf.x, mf.z, farX, farZ) <= dist2D(cb.x, cb.z, farX, farZ) + 1.2 ? mf : cb;
      markerMate.markingTargetId = farRunner.id;
      markerMate.hasGKCommand = {
        targetX: farX,
        targetZ: farZ,
        ttl: 0.35,
      };
      markerMate.lastActionLabel = `${markerMate.role} khóa chặt người còn lại chặn chuyền cột hai!`;
    }
  }

  const sweeperRush = Boolean(
    !ballInOwnBox &&
      !ball.inGKHandsId &&
      !teamHasBall &&
      cb &&
      (ball.x - cb.x) * dir < -0.4 &&
      (ball.x - ownGoalX) * dir < BOX_DEPTH + 1.25 &&
      Math.abs(ball.z) <= BOX_WIDTH * 0.54 &&
      ballSpeed < 8.5 &&
      (!enemyCarrier || dist2D(gk.x, gk.z, ball.x, ball.z) + 0.65 < dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z))
  );

  let targetX: number;
  let targetZ: number;

  if (slowBackPassAdvance && !ball.inGKHandsId) {
    targetX = clampFromOwn(dir, ball.x + ball.vx * 0.22, 1.4, BOX_DEPTH + 2.4);
    targetZ = clamp(ball.z + ball.vz * 0.22, -BOX_WIDTH * 0.56, BOX_WIDTH * 0.56);
    gk.lastActionLabel = 'Đồng đội chuyền về chậm — GK dâng cao đón sớm chuyền nhanh!';
    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.05 && gk.cooldown <= 0) {
      if (ballInOwnBox && !isIllegalBackPassBall) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }
      const plan = findSafeGKDistributionPlan(gk, players, half, config.gkAI.safePassMinDist);
      ball.isFootPass = false;
      if (plan.target && plan.targetSafety !== 'DANGEROUS') {
        const aimX = clamp(plan.target.x + plan.target.vx * 0.2, -HALF_L + 1.8, HALF_L - 1.8);
        const aimZ = clamp(plan.target.z + plan.target.vz * 0.2, -HALF_W + 1.6, HALF_W - 1.6);
        const dPass = Math.max(2.5, dist2D(ball.x, ball.z, aimX, aimZ));
        if (dPass > 10.0) {
          const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, Math.max(0.2, ball.y), dPass, 3.3, 0.94, 9.5, 15.6);
          hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0, plan.target);
        } else {
          hooks.kickBall(gk, aimX, aimZ, clamp(7.6 + dPass * 0.52, 7.6, 12.6), 0.20, 'gkPunt', 0, plan.target);
        }
        hooks.onGKInterceptedBall(gk);
        gk.lastActionLabel = `GK dâng đón bóng chuyền về — chuyền nhanh cho #${plan.target.number}!`;
      } else {
        const clearX = dir * 4.5;
        const clearZ = clamp(ball.z >= 0 ? 4.5 : -4.5, -HALF_W + 2.0, HALF_W - 2.0);
        const dClr = Math.max(4.0, dist2D(ball.x, ball.z, clearX, clearZ));
        const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, Math.max(0.2, ball.y), dClr, 3.8, 0.92, 9.6, 15.2);
        hooks.kickBall(gk, clearX, clearZ, horizSpeed, neededVy, 'gkPunt', 0);
        hooks.onGKInterceptedBall(gk);
        gk.lastActionLabel = 'GK dâng đón sớm phá bóng lên thoáng!';
      }
      return;
    }
  } else if (attackerBreakaway && !ball.inGKHandsId) {
    // Only advance aggressively once attacker/ball enters the box line ("trong vạch vôi")
    const rushRatio = 0.52;
    targetX = clamp(ownGoalX + (ball.x - ownGoalX) * rushRatio, minBoxX, maxBoxX);
    targetZ = clamp(ball.z * 0.64, -BOX_WIDTH * 0.42, BOX_WIDTH * 0.42);

    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.45) {
      gk.animState = 'gkSpread1v1';
      gk.lastActionLabel = 'GK 1v1 dâng khép góc trong vạch vôi!';
      if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && ballInOwnBox && gk.cooldown <= 0) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }
    } else {
      gk.lastActionLabel = 'Đối thủ vào vạch vôi — GK dâng khép góc!';
    }
  } else if (enemyFWThreatClose && enemyCarrier && !ball.inGKHandsId) {
    // Attacker is inside box or right outside near box line: hold medium close distance along shot ray to block rising shots
    const rayDx = enemyCarrier.x - ownGoalX;
    const rayDz = enemyCarrier.z;
    const rayLen = Math.max(0.5, Math.hypot(rayDx, rayDz));
    const desiredClosingGap = clamp(rayLen - 2.0, 2.2, BOX_DEPTH + 0.65);
    targetX = clampFromOwn(dir, ownGoalX + (rayDx / rayLen) * desiredClosingGap, 1.4, BOX_DEPTH + 0.65);
    targetZ = clamp((rayDz / rayLen) * desiredClosingGap, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
    if (dist2D(gk.x, gk.z, enemyCarrier.x, enemyCarrier.z) <= 2.5) {
      gk.animState = 'gkSpread1v1';
    }
    gk.lastActionLabel = 'FW đối thủ sát vạch vôi — GK dâng giữ cự ly TB chặn hướng sút!';
  } else if (sweeperRush) {
    targetX = clampFromOwn(dir, ball.x, 1.0, BOX_DEPTH + 1.15);
    targetZ = clamp(ball.z, -BOX_WIDTH * 0.52, BOX_WIDTH * 0.52);
    gk.lastActionLabel = 'GK băng ra mép vạch vôi quét bóng!';
    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.05 && gk.cooldown <= 0) {
      const clearX = dir * 4.5;
      const clearZ = clamp(ball.z >= 0 ? 4.5 : -4.5, -HALF_W + 2.0, HALF_W - 2.0);
      const dClr = Math.max(4.0, dist2D(ball.x, ball.z, clearX, clearZ));
      const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, Math.max(0.2, ball.y), dClr, 3.8, 0.92, 9.6, 15.2);
      ball.isFootPass = false;
      hooks.kickBall(gk, clearX, clearZ, horizSpeed, neededVy, 'gkPunt', 0);
      hooks.onGKInterceptedBall(gk);
      gk.lastActionLabel = 'GK quét bóng bằng chân mép vòng cấm!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} băng ra quét bóng mép vòng cấm`);
      return;
    }
  } else if (ballInOwnBox && !ball.inGKHandsId && (!enemyCarrier || dist2D(gk.x, gk.z, ball.x, ball.z) < dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) + 0.6)) {
    targetX = clamp(ball.x, minBoxX, maxBoxX);
    targetZ = clamp(ball.z, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
    gk.lastActionLabel = isIllegalBackPassBall ? 'Luật chuyền về — GK xử lý bằng chân!' : 'GK ra đón bóng trong vạch cấm';
  } else {
    // True Goal-Bisector Angle Holding ("giữ góc"): stand along ray from goal center to ball at 1.05..2.05m depth, never over-advancing outside box
    const narrow = config.gkAI.angleNarrowStrength;
    const baitSign = Math.abs(ball.z) < 0.05 ? -dir : ball.z > 0 ? -1 : 1;
    const baitOffset = baitSign * config.gkAI.baitOpenBias * 0.55;
    const rayDx = Math.max(0.9, (ball.x - ownGoalX) * dir);
    const rayDz = ball.z;
    const rayDist = Math.hypot(rayDx, rayDz);
    const threatCloseFactor = clamp(1 - rayDist / 19.5, 0, 1);
    const holdDepth = teamHasBall
      ? clamp(1.35 + (dist2D(ball.x, ball.z, ownGoalX, 0) < 12.0 ? 0.55 : 0.15), 1.25, 2.05)
      : clamp(1.08 + narrow * (0.42 + threatCloseFactor * 0.58), 1.05, 2.08);
    targetX = clamp(ownGoalX + dir * holdDepth, minBoxX, maxBoxX);
    const angleSlopeZ = rayDz / rayDx;
    const bisectorZ = angleSlopeZ * holdDepth;
    targetZ = clamp(bisectorZ + baitOffset, -GOAL_WIDTH * 0.46, GOAL_WIDTH * 0.46);
    gk.lastActionLabel = teamHasBall ? 'GK giữ vị trí khung thành an toàn' : 'GK giữ góc khung thành chuẩn xác';
  }

  if (!ball.inGKHandsId && ballInOwnBox && canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && gk.cooldown <= 0) {
    executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
    return;
  }

  const d = dist2D(gk.x, gk.z, targetX, targetZ);
  const maxGkSpeed = attackerBreakaway || sweeperRush || slowBackPassAdvance || enemyFWThreatClose ? 4.6 : 3.6;
  const blend = 1 - Math.exp(-9 * dt);
  const canStepEdge = sweeperRush || slowBackPassAdvance || enemyFWThreatClose;
  const moveMinX = canStepEdge ? (dir === 1 ? -HALF_L + 0.65 : HALF_L - (BOX_DEPTH + 2.4)) : minBoxX;
  const moveMaxX = canStepEdge ? (dir === 1 ? -HALF_L + (BOX_DEPTH + 2.4) : HALF_L - 0.65) : maxBoxX;
  const moveMaxZ = canStepEdge ? BOX_WIDTH * 0.62 : BOX_WIDTH * 0.45;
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
