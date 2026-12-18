import {
  BallEntity,
  BookGameConfig,
  GKSkillCategory,
  PlayerAnimState,
  PlayerEntity,
  TeamId,
} from '../types/game';
import type { LearningNotesStore } from './LearningNotesStore';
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
import {
  AIR_DRAG_RATE,
  AIR_VY_DRAG_RATE,
  BALL_BOUNCE_MIN_VY,
  computeAirDragFactor,
  computeBallisticPassSpeed,
} from './BallPhysics';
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
  onGKSaveOutcome?: (
    gk: PlayerEntity,
    category: GKSkillCategory,
    saved: boolean,
    hasCurve: boolean,
    rush1v1: boolean,
    reason: string
  ) => void;
  onGKDistribution?: (gk: PlayerEntity, isLong: boolean) => void;
  setFocusSummary: (summary: string) => void;
  playSaveSound: () => void;
}

export function classifyGKShotCategory(
  ball: Pick<BallEntity, 'x' | 'y' | 'z' | 'spinY'>,
  gk: Pick<PlayerEntity, 'x' | 'z' | 'animState'>,
  ownGoalX: number,
  dir: number,
  isRush1v1 = false
): GKSkillCategory {
  if (Math.abs(ball.spinY) >= 0.75) return 'SAVE_FAR_CURVE';
  if (ball.y >= 1.42) return 'SAVE_HIGH_TOP_A';
  if (isRush1v1 || gk.animState === 'gkSpread1v1' || ((gk.x - ownGoalX) * dir > 2.2 && dist2D(gk.x, gk.z, ball.x, ball.z) < 2.8)) {
    return 'CLOSE_1V1';
  }
  if (Math.abs(ball.z - gk.z) > 0.72 && Math.abs(ball.z) > GOAL_WIDTH * 0.25) {
    return 'SAVE_FAR_CURVE';
  }
  return 'SAVE_NEAR_LOW';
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

interface BallPreviewState {
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  spinY: number;
}

function stepBallPreview(
  s: BallPreviewState,
  radius: number,
  gravity: number,
  turfFriction: number,
  ballRestitution: number,
  subDt: number
): void {
  if (Math.hypot(s.vx, s.vz) > 1.8 && Math.abs(s.spinY) > 0.01) {
    const magnusFactor = 0.165;
    s.vx += -s.vz * s.spinY * magnusFactor * subDt;
    s.vz += s.vx * s.spinY * magnusFactor * subDt;
  }
  s.vy -= gravity * subDt;
  s.px += s.vx * subDt;
  s.py += s.vy * subDt;
  s.pz += s.vz * subDt;
  if (s.py <= radius) {
    s.py = radius;
    s.vy = s.vy < -BALL_BOUNCE_MIN_VY ? -s.vy * ballRestitution * (Math.abs(s.vy) < 1.8 ? 0.88 : 1.0) : 0;
    const groundDamp = Math.pow(turfFriction, subDt * 60);
    s.vx *= groundDamp;
    s.vz *= groundDamp;
    s.spinY *= Math.pow(0.94, subDt * 60);
  } else {
    const airDamp = computeAirDragFactor(s.vx, s.vz, subDt);
    s.vx *= airDamp;
    s.vz *= airDamp;
    s.vy *= Math.exp(-AIR_VY_DRAG_RATE * subDt);
    s.spinY *= Math.pow(0.992, subDt * 60);
  }
}

export function pickSafestSidelineSign(
  ballX: number,
  ballZ: number,
  ownGoalX: number,
  dir: number,
  enemies: readonly PlayerEntity[],
  fallbackSide: number
): number {
  let leftDanger = 0;
  let rightDanger = 0;
  let minLeftDist = Infinity;
  let minRightDist = Infinity;
  const targetX = clamp(ballX + dir * 3.8, -HALF_L + 1.0, HALF_L - 1.0);
  const leftZ = -HALF_W + 0.8;
  const rightZ = HALF_W - 0.8;

  for (const e of enemies) {
    if (e.role === 'GK' || e.isEjected || e.stumbleTimer > 0) continue;
    const dE = dist2D(ballX, ballZ, e.x, e.z);
    const forwardOfGoal = (e.x - ownGoalX) * dir > 0.25;
    const invSq = (1 / Math.pow(Math.max(0.55, dE), 2)) * (forwardOfGoal ? 1.35 : 0.75);
    if (e.z < -0.05) {
      leftDanger += invSq;
      minLeftDist = Math.min(minLeftDist, dE);
    } else if (e.z > 0.05) {
      rightDanger += invSq;
      minRightDist = Math.min(minRightDist, dE);
    }
    if (dE < 10.5) {
      const segL = pointToSegmentDist(e.x, e.z, ballX, ballZ, targetX, leftZ);
      if (segL.t > 0.05 && segL.t < 0.95 && segL.dist < 2.6) {
        leftDanger += (2.6 - segL.dist) * (1.2 / Math.max(0.9, dE));
      }
      const segR = pointToSegmentDist(e.x, e.z, ballX, ballZ, targetX, rightZ);
      if (segR.t > 0.05 && segR.t < 0.95 && segR.dist < 2.6) {
        rightDanger += (2.6 - segR.dist) * (1.2 / Math.max(0.9, dE));
      }
    }
  }

  if (Math.abs(leftDanger - rightDanger) > 0.04) {
    return leftDanger < rightDanger ? -1 : 1;
  }
  if (Math.abs(minLeftDist - minRightDist) > 0.65 && (Number.isFinite(minLeftDist) || Number.isFinite(minRightDist))) {
    return minLeftDist > minRightDist ? -1 : 1;
  }
  return fallbackSide < 0 ? -1 : 1;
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

  const s: BallPreviewState = {
    px: ball.x,
    py: ball.y,
    pz: ball.z,
    vx: ball.vx,
    vy: ball.vy,
    vz: ball.vz,
    spinY: ball.spinY,
  };
  let t = 0;
  const subDt = 0.02;
  const maxSteps = 75;

  for (let i = 0; i < maxSteps; i++) {
    const prevX = s.px;
    const prevY = s.py;
    const prevZ = s.pz;
    stepBallPreview(s, ball.radius, gravity, turfFriction, ballRestitution, subDt);
    t += subDt;

    if ((s.px - targetX) * dir <= 0) {
      const prevGap = (prevX - targetX) * dir;
      const stepDelta = Math.max(1e-4, (prevX - s.px) * dir);
      const frac = clamp(prevGap / stepDelta, 0, 1);
      const predZ = prevZ + (s.pz - prevZ) * frac;
      const predY = Math.max(ball.radius, prevY + (s.py - prevY) * frac);
      const exactT = Math.max(0.01, t - subDt + subDt * frac);
      return { predZ, predY, timeToPlane: exactT, straightPredZ };
    }
    if (s.vx * dir >= -0.2) break;
  }

  return {
    predZ: s.pz,
    predY: Math.max(ball.radius, s.py),
    timeToPlane: t,
    straightPredZ,
  };
}

function getGKDiveElevationTier(animState: PlayerAnimState): 0 | 1 | 2 | 3 | 4 {
  if (animState.endsWith('High') && !animState.includes('DiagHigh')) return 4;
  if (animState.includes('DiagHigh')) return 3;
  if (animState.endsWith('Mid')) return 2;
  if (animState.includes('DiagLow')) return 1;
  return 0;
}

export function selectGKDiveAnimState(
  isLeftRelativeToGK: boolean,
  predY: number
): { animState: PlayerAnimState; elevTier: 0 | 1 | 2 | 3 | 4; label: string } {
  if (predY <= 0.52) {
    return {
      animState: isLeftRelativeToGK ? 'gkDiveLeftLow' : 'gkDiveRightLow',
      elevTier: 0,
      label: 'Bóng sệt góc xa — GK lăn xả hai tay thẳng cản phá!',
    };
  }
  if (predY <= 0.92) {
    return {
      animState: isLeftRelativeToGK ? 'gkDiveLeftDiagLow' : 'gkDiveRightDiagLow',
      elevTier: 1,
      label: 'Bóng tầm thấp-chéo — GK bay xéo xuống cản phá!',
    };
  }
  if (predY <= 1.32) {
    return {
      animState: isLeftRelativeToGK ? 'gkDiveLeftMid' : 'gkDiveRightMid',
      elevTier: 2,
      label: 'Bóng tầm ngang — GK bay ngang người hết tầm cản phá!',
    };
  }
  if (predY <= 1.66) {
    return {
      animState: isLeftRelativeToGK ? 'gkDiveLeftDiagHigh' : 'gkDiveRightDiagHigh',
      elevTier: 3,
      label: 'Bóng tầm cao chéo — GK bay xéo lên cản phá!',
    };
  }
  return {
    animState: isLeftRelativeToGK ? 'gkDiveLeftHigh' : 'gkDiveRightHigh',
    elevTier: 4,
    label: 'Bóng góc cao chữ A — GK bay vươn tay góc cao cứu thua!',
  };
}

export function sampleTrajectoryInterceptPoint(
  ball: Pick<BallEntity, 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz' | 'spinY' | 'radius'>,
  gk: PlayerEntity,
  ownGoalX: number,
  dir: number,
  gravity: number,
  turfFriction: number,
  ballRestitution: number,
  planePred: { predZ: number; predY: number; timeToPlane: number; straightPredZ: number }
): {
  predX: number;
  predY: number;
  predZ: number;
  straightPredZ: number;
  timeToPlane: number;
  usingEarlierIntercept: boolean;
} {
  const planeX = (ball.x - gk.x) * dir > 0.15 ? gk.x : ownGoalX;
  const hasSpin = Math.abs(ball.spinY) >= 0.75;
  const baseDistToGoal = Math.max(0.75, (gk.x - ownGoalX) * dir);
  const maxMeetDistFromGoal = Math.min(BOX_DEPTH - 0.25, baseDistToGoal + (hasSpin ? 2.35 : 1.45));
  const minMeetDistFromGoal = Math.max(0.65, baseDistToGoal - 0.45);

  const scorePoint = (px: number, py: number, pz: number, t: number): number => {
    const latDist = Math.abs(pz - gk.z);
    const heightPenalty =
      py > 1.48 ? (py - 1.48) * 1.85 : py < 0.28 ? (0.28 - py) * 0.95 : 0;
    const fwdShift = Math.abs(px - gk.x) * (hasSpin ? 0.16 : 0.24);
    const earlyInterceptFrac = t / Math.max(0.24, planePred.timeToPlane);
    const straightAtT = ball.z + ball.vz * t;
    const lateCurveDriftPenalty = hasSpin ? Math.abs(pz - straightAtT) * 0.65 : 0;
    return latDist * 1.35 + heightPenalty + fwdShift + earlyInterceptFrac * (hasSpin ? 0.95 : 0.18) + lateCurveDriftPenalty;
  };

  let bestScore = scorePoint(planeX, planePred.predY, planePred.predZ, planePred.timeToPlane);
  let best = {
    predX: planeX,
    predY: planePred.predY,
    predZ: planePred.predZ,
    straightPredZ: planePred.straightPredZ,
    timeToPlane: planePred.timeToPlane,
    usingEarlierIntercept: false,
  };

  if ((ball.x - planeX) * dir <= 0 || ball.vx * dir >= -0.35) {
    return best;
  }
  if (hasSpin && Math.abs(planePred.predZ) > GOAL_WIDTH / 2 + 1.65) {
    return best;
  }

  const s: BallPreviewState = {
    px: ball.x,
    py: ball.y,
    pz: ball.z,
    vx: ball.vx,
    vy: ball.vy,
    vz: ball.vz,
    spinY: ball.spinY,
  };
  let t = 0;
  const subDt = 0.02;
  const maxSteps = 75;
  const maxCorridorZ = GOAL_WIDTH / 2 + (hasSpin ? 1.35 : 0.85);
  const stepSpeed = hasSpin ? 5.15 : 4.85;
  const minImprove = hasSpin ? 0.06 : 0.14;

  for (let i = 0; i < maxSteps; i++) {
    stepBallPreview(s, ball.radius, gravity, turfFriction, ballRestitution, subDt);
    t += subDt;
    if ((s.px - ownGoalX) * dir < minMeetDistFromGoal || s.vx * dir >= -0.2) break;

    const fromGoal = (s.px - ownGoalX) * dir;
    if (
      t >= 0.04 &&
      t <= planePred.timeToPlane * (hasSpin ? 0.92 : 1.0) &&
      fromGoal >= minMeetDistFromGoal &&
      fromGoal <= maxMeetDistFromGoal &&
      Math.abs(s.pz) <= maxCorridorZ &&
      s.py <= GOAL_HEIGHT + 0.65
    ) {
      const travelNeeded = Math.hypot((s.px - gk.x) * 0.88, Math.max(0, Math.abs(s.pz - gk.z) - 0.35));
      const gkStepReachable = travelNeeded / stepSpeed <= t * 0.98;
      const shrinksLateralGap = Math.abs(s.pz - gk.z) < Math.abs(planePred.predZ - gk.z) - (hasSpin ? 0.10 : 0.20);
      if (gkStepReachable || shrinksLateralGap) {
        const ptScore = scorePoint(s.px, s.py, s.pz, t);
        if (ptScore < bestScore - minImprove) {
          bestScore = ptScore;
          best = {
            predX: s.px,
            predY: Math.max(ball.radius, s.py),
            predZ: s.pz,
            straightPredZ: ball.z + ball.vz * t,
            timeToPlane: t,
            usingEarlierIntercept: true,
          };
        }
      }
    }
  }

  return best;
}

interface GKReachCheck {
  hitZone: 'NONE' | 'GLOVE' | 'BODY' | 'LEG';
  edgeStretch: boolean;
  reachRatio: number;
  isLying: boolean;
}

function distPointToSegment3D(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number
): { dist: number; t: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  const t = lenSq > 1e-6 ? clamp(((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq, 0, 1) : 0;
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const cz = az + abz * t;
  return { dist: Math.hypot(px - cx, py - cy, pz - cz), t };
}

function checkGKPhysicalContact(
  gk: PlayerEntity,
  ball: BallEntity,
  handReachMeters: number
): GKReachCheck {
  const h = gk.heightScale;
  const handScale = clamp(handReachMeters / 0.74, 0.76, 1.32);
  const isJumpParry = gk.animState === 'gkJumpParry';
  const isDiving = gk.animState.startsWith('gkDive');
  const diveTier = isDiving ? getGKDiveElevationTier(gk.animState) : 0;
  const isHighDive = diveTier >= 3;
  const isLeftDive = gk.animState.includes('Left');
  const isSpread = gk.animState === 'gkSpread1v1';
  const isLegSave = gk.animState === 'gkLegSave';
  const p = gk.actionDuration > 0 ? clamp(1 - gk.actionTimer / gk.actionDuration, 0, 1) : 0;

  const fwdX = Math.sin(gk.yaw);
  const fwdZ = Math.cos(gk.yaw);
  const leftX = Math.cos(gk.yaw);
  const leftZ = -Math.sin(gk.yaw);
  const diveSign = isLeftDive ? 1 : -1;
  const rawSideX = leftX * diveSign + fwdX * 0.16;
  const rawSideZ = leftZ * diveSign + fwdZ * 0.16;
  const sideLen = Math.max(1e-4, Math.hypot(rawSideX, rawSideZ));
  const sideX = rawSideX / sideLen;
  const sideZ = rawSideZ / sideLen;

  // 1. Lying on turf (post-flight slide/push-up p > 0.58 or gkFall): strictly ground-level body only, NEVER swat high balls!
  if ((isDiving && p > 0.58) || gk.animState === 'gkFall') {
    const maxHeight = gk.y + (gk.animState === 'gkFall' ? 0.52 : 0.56) * h;
    if (ball.y > maxHeight + ball.radius * 0.30) {
      return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: true };
    }
    const dirX = gk.animState === 'gkFall' ? -fwdX : sideX;
    const dirZ = gk.animState === 'gkFall' ? -fwdZ : sideZ;
    const bodySeg = distPointToSegment3D(
      ball.x,
      ball.y,
      ball.z,
      gk.x - dirX * 0.34,
      gk.y + 0.22,
      gk.z - dirZ * 0.34,
      gk.x + dirX * 0.54 * h,
      gk.y + 0.26,
      gk.z + dirZ * 0.54 * h
    );
    const bodyRadius = 0.21 + ball.radius * 0.55;
    if (bodySeg.dist <= bodyRadius) {
      return {
        hitZone: 'BODY',
        edgeStretch: bodySeg.dist > bodyRadius * 0.72,
        reachRatio: bodySeg.dist / bodyRadius,
        isLying: true,
      };
    }
    return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: true };
  }

  // 2. Active dive flight (p <= 0.58): realistic outstretched arm + body capsule across 5 elevation zones
  if (isDiving) {
    const maxHeightsByTier = [0.96, 1.24, 1.54, 1.88, 2.12];
    const minGloveByTier = [0.16, 0.35, 0.68, 0.85, 0.98];
    const maxGloveByTier = [1.02, 1.22, 1.52, 1.86, 2.08];
    const maxHeight = gk.y + maxHeightsByTier[diveTier] * h;
    if (ball.y > maxHeight + ball.radius * 0.45) {
      return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
    }
    const worldMinGloveY = gk.y + minGloveByTier[diveTier] * h;
    const worldMaxGloveY = gk.y + (maxGloveByTier[diveTier] + (isHighDive ? 0.16 * handScale : 0.04)) * h;
    const timedY = gk.gkDiveTargetY ?? clamp(ball.y, 0.25, GOAL_HEIGHT + 0.35);
    const hipY = gk.y + (diveTier >= 3 ? 0.56 : diveTier === 2 ? 0.38 : 0.28) * h;
    const gloveY = clamp(
      timedY * 0.55 + clamp(ball.y, worldMinGloveY, worldMaxGloveY) * 0.45,
      worldMinGloveY,
      worldMaxGloveY
    );
    const shoY = isHighDive
      ? clamp(
          Math.max(gloveY * 0.86, gk.y + (diveTier === 4 ? 1.22 : 1.02) * h),
          gk.y + 0.96 * h,
          gk.y + 1.48 * h
        )
      : diveTier === 2
        ? clamp(Math.max(gloveY * 0.84, gk.y + 0.62 * h), gk.y + 0.54 * h, gk.y + 1.04 * h)
        : clamp(gloveY * 0.82, gk.y + 0.24 * h, gk.y + 0.78 * h);

    const shoX = gk.x + fwdX * 0.16 + sideX * (isHighDive ? 0.16 : 0.34) * h;
    const shoZ = gk.z + fwdZ * 0.16 + sideZ * (isHighDive ? 0.16 : 0.34) * h;
    const gloveLen = (isHighDive ? 0.68 : 0.65) * handScale * h;
    const gloveX = shoX + fwdX * 0.04 + sideX * gloveLen;
    const gloveZ = shoZ + fwdZ * 0.04 + sideZ * gloveLen;

    const gloveSeg = distPointToSegment3D(ball.x, ball.y, ball.z, shoX, shoY, shoZ, gloveX, gloveY, gloveZ);
    const gloveRadius = (isHighDive ? 0.22 : 0.19) * handScale + ball.radius * 0.66;
    if (gloveSeg.dist <= gloveRadius) {
      const ratio = gloveSeg.dist / gloveRadius;
      return {
        hitZone: 'GLOVE',
        edgeStretch: gloveSeg.t > 0.72 || ratio > 0.76,
        reachRatio: ratio,
        isLying: false,
      };
    }

    const bodySeg = distPointToSegment3D(
      ball.x,
      ball.y,
      ball.z,
      gk.x - sideX * 0.22,
      hipY,
      gk.z - sideZ * 0.22,
      shoX,
      shoY,
      shoZ
    );
    const bodyRadius = 0.21 + ball.radius * 0.55;
    if (bodySeg.dist <= bodyRadius) {
      return {
        hitZone: 'BODY',
        edgeStretch: false,
        reachRatio: bodySeg.dist / bodyRadius,
        isLying: false,
      };
    }
    return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
  }

  // 3. Jump parry (overhead leap p <= 0.74)
  if (isJumpParry && p <= 0.74) {
    const maxHeight = gk.y + (2.26 + 0.16 * handScale) * h;
    if (ball.y > maxHeight + ball.radius * 0.35) {
      return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
    }
    const gloveSeg = distPointToSegment3D(
      ball.x,
      ball.y,
      ball.z,
      gk.x + fwdX * 0.14,
      gk.y + 1.40 * h,
      gk.z + fwdZ * 0.14,
      gk.x + fwdX * 0.20,
      gk.y + (2.18 + 0.16 * handScale) * h,
      gk.z + fwdZ * 0.20
    );
    const gloveRadius = 0.28 * handScale + ball.radius * 0.65;
    if (gloveSeg.dist <= gloveRadius) {
      const ratio = gloveSeg.dist / gloveRadius;
      return {
        hitZone: 'GLOVE',
        edgeStretch: gloveSeg.t > 0.72 || ratio > 0.76,
        reachRatio: ratio,
        isLying: false,
      };
    }
    const bodySeg = distPointToSegment3D(
      ball.x,
      ball.y,
      ball.z,
      gk.x,
      gk.y + 0.60 * h,
      gk.z,
      gk.x + fwdX * 0.12,
      gk.y + 1.44 * h,
      gk.z + fwdZ * 0.12
    );
    const bodyRadius = 0.21 + ball.radius * 0.55;
    if (bodySeg.dist <= bodyRadius) {
      return {
        hitZone: 'BODY',
        edgeStretch: false,
        reachRatio: bodySeg.dist / bodyRadius,
        isLying: false,
      };
    }
    return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
  }

  // 4. Standing / Ready / 1v1 Spread / Footwork: compact torso + realistic front arm span
  const maxHeight = gk.y + (isSpread ? 1.50 : 1.72) * h;
  if (ball.y > maxHeight + ball.radius * 0.35) {
    return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
  }

  const armHalfSpan = (isSpread ? 0.58 : 0.42) * handScale * h;
  const handY = clamp(ball.y, gk.y + (isSpread ? 0.36 : 0.56) * h, gk.y + (isSpread ? 1.46 : 1.66) * h);
  const handCenterX = gk.x + fwdX * 0.22;
  const handCenterZ = gk.z + fwdZ * 0.22;
  const gloveSeg = distPointToSegment3D(
    ball.x,
    ball.y,
    ball.z,
    handCenterX - leftX * armHalfSpan,
    handY,
    handCenterZ - leftZ * armHalfSpan,
    handCenterX + leftX * armHalfSpan,
    handY,
    handCenterZ + leftZ * armHalfSpan
  );
  const gloveRadius = 0.16 * handScale + ball.radius * 0.65;
  if (gloveSeg.dist <= gloveRadius) {
    const lateralEdge = Math.abs(gloveSeg.t - 0.5) * 2 > 0.86;
    const ratio = gloveSeg.dist / gloveRadius;
    return {
      hitZone: 'GLOVE',
      edgeStretch: lateralEdge || ratio > 0.78,
      reachRatio: ratio,
      isLying: false,
    };
  }

  const bodySeg = distPointToSegment3D(
    ball.x,
    ball.y,
    ball.z,
    gk.x,
    gk.y + 0.16,
    gk.z,
    gk.x,
    gk.y + (isSpread ? 1.38 : 1.62) * h,
    gk.z
  );
  const bodyRadius = (isSpread ? 0.27 : 0.22) + ball.radius * 0.55;
  if (bodySeg.dist <= bodyRadius) {
    return {
      hitZone: 'BODY',
      edgeStretch: false,
      reachRatio: bodySeg.dist / bodyRadius,
      isLying: false,
    };
  }

  // Extended foot / leg blocking sweep on low shots inside realistic kicking reach
  if (ball.y <= 0.54 * h + ball.radius * 0.40) {
    const legHalfSpan = (isSpread ? 0.84 : isLegSave ? 0.80 : 0.68) * h;
    const legX = gk.x + fwdX * 0.14;
    const legZ = gk.z + fwdZ * 0.14;
    const legY = gk.y + 0.15 * h;
    const legSeg = distPointToSegment3D(
      ball.x,
      ball.y,
      ball.z,
      legX - leftX * legHalfSpan,
      legY,
      legZ - leftZ * legHalfSpan,
      legX + leftX * legHalfSpan,
      legY,
      legZ + leftZ * legHalfSpan
    );
    const legRadius = 0.15 + ball.radius * 0.55;
    if (legSeg.dist <= legRadius) {
      const ratio = legSeg.dist / legRadius;
      return {
        hitZone: 'LEG',
        edgeStretch: Math.abs(legSeg.t - 0.5) * 2 > 0.72 || ratio > 0.78,
        reachRatio: ratio,
        isLying: false,
      };
    }
  }

  return { hitZone: 'NONE', edgeStretch: false, reachRatio: 9, isLying: false };
}

function canGKReachBall(
  gk: PlayerEntity,
  ball: BallEntity,
  half: 1 | 2,
  handReachMeters: number
): boolean {
  const dir = getTeamDir(gk.team, half);
  const ownGoalX = -dir * HALF_L;
  const nearGoalLine = (ball.x - ownGoalX) * dir <= 2.2 && Math.abs(ball.z) <= GOAL_WIDTH * 0.62;
  const backReachMargin = gk.animState === 'gkJumpParry' || ball.y > 1.35 ? -0.72 : nearGoalLine ? -0.48 : -0.28;
  if ((ball.x - gk.x) * dir < backReachMargin) return false;
  return checkGKPhysicalContact(gk, ball, handReachMeters).hitZone !== 'NONE';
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
  const contact = checkGKPhysicalContact(gk, ball, gkAI.handReachMeters);
  const edgeStretch = contact.edgeStretch;
  const isTopACornerShot =
    Math.abs(ball.z) > GOAL_WIDTH * 0.29 && Math.abs(ball.z) <= GOAL_WIDTH * 0.54 && ball.y > 1.50;
  const isExtremeFarCorner =
    Math.abs(ball.z) > GOAL_WIDTH * 0.34 && Math.abs(ball.z) <= GOAL_WIDTH * 0.56 && Math.abs(ball.z - gk.z) > 0.42;
  const isFriendlyPass = Boolean(
    ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id
  );

  const handScale = clamp(gkAI.handReachMeters / 0.74, 0.76, 1.32);
  const isIncomingCornerDefend = Boolean(
    ball.cornerCrossTimer &&
      ball.cornerCrossTimer > 0 &&
      ball.cornerAttackTeam &&
      ball.cornerAttackTeam !== gk.team
  );
  const maxCornerHugY = gk.y + (2.18 + 0.14 * handScale) * gk.heightScale + ball.radius * 0.35;
  const isCornerCatchable = Boolean(isIncomingCornerDefend && ball.y <= maxCornerHugY && ballSpeed < 19.5);

  if (!isCornerCatchable && isTopACornerShot && (edgeStretch || contact.reachRatio > 0.68) && ballSpeed >= 12.8) {
    if (rng() < 0.24) {
      hooks.onShotTouchedByGK(gk.team, false);
      gk.cooldown = 0.45;
      delete gk.gkShotRead;
      ball.vx *= 0.90;
      ball.vz *= 0.94;
      gk.lastActionLabel = 'Góc chữ A quá hiểm — GK chạm đầu ngón tay không kịp!';
      return;
    }
  } else if (!isCornerCatchable && !isFriendlyPass && isExtremeFarCorner && edgeStretch && ballSpeed >= 16.0) {
    if (rng() < 0.18) {
      hooks.onShotTouchedByGK(gk.team, false);
      gk.cooldown = 0.45;
      delete gk.gkShotRead;
      ball.vx *= 0.91;
      ball.vz *= 0.95;
      gk.lastActionLabel = 'Cột hai quá căng — GK với hết tầm chỉ sượt đầu ngón tay!';
      return;
    }
  }

  gk.cooldown = 0.48;
  delete gk.gkShotRead;
  const insideOwnBoxNow = isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius);

  // Outside own penalty box: strictly prohibited from hands — GK clears/passes by foot only
  if (!insideOwnBoxNow) {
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
      gk.lastActionLabel = `Ngoài vòng cấm — GK chuyền bằng chân cho #${plan.target.number}!`;
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} ngoài vòng cấm chuyền chân cho #${plan.target.number}`);
    } else {
      const activeEnemies = players.filter((e) => e.team !== gk.team && !e.isEjected);
      const wideSign = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, activeEnemies, ball.z >= 0 ? -1 : 1);
      const aimX = dir * 4.5;
      const aimZ = wideSign * (HALF_W - 2.6);
      const d = Math.max(4.0, dist2D(ball.x, ball.z, aimX, aimZ));
      const { neededVy, horizSpeed } = computeBallisticPassSpeed(22.0, Math.max(0.2, ball.y), d, 4.1, 0.92, 9.6, 14.8);
      hooks.kickBall(gk, aimX, aimZ, horizSpeed, neededVy, 'gkPunt', 0);
      gk.lastActionLabel = 'Ngoài vòng cấm — GK phá bóng bằng chân!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} phá bóng ngoài vòng cấm bằng chân lên biên`);
    }
    hooks.onGKDistribution?.(gk, !plan.target || plan.targetSafety === 'DANGEROUS' || plan.throwMode === 'FOOT_PUNT' || dist2D(ball.x, ball.z, plan.target?.x ?? 0, plan.target?.z ?? 0) > 10.5);
    hooks.onGKSaveOutcome?.(
      gk,
      classifyGKShotCategory(ball, gk, ownGoalX, dir),
      true,
      Math.abs(ball.spinY) >= 0.75,
      true,
      gk.lastActionLabel
    );
    hooks.playSaveSound();
    return;
  }

  ball.lastTouchTeam = gk.team;
  ball.lastTouchPlayerId = gk.id;
  ball.isDecisiveAssist = false;
  ball.isFootPass = false;

  const gkDistFromGoal = (gk.x - ownGoalX) * dir;
  const isRetreatingOverheadRescue = Boolean(
    !isCornerCatchable &&
      gkDistFromGoal > 2.35 &&
      ball.vx * dir < -0.35 &&
      ball.y >= 1.38 &&
      (gk.vx * dir < -0.65 ||
        (ball.x - gk.x) * dir < -0.18 ||
        (gk.animState === 'gkJumpParry' && gk.vx * dir < -0.35) ||
        ball.y >= 1.86)
  );
  if (isRetreatingOverheadRescue) {
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);
    const sideSign = Math.abs(ball.z) > 0.32 ? Math.sign(ball.z) : Math.sign(ball.z - gk.z) || 1;
    ball.vx = -dir * clamp(ballSpeed * 0.42 + 2.9, 4.8, 8.8);
    ball.vz = sideSign * clamp(Math.abs(ball.vz) * 0.45 + 1.9, 1.5, 4.6);
    ball.vy = clamp(Math.abs(ball.vy) * 0.42 + 5.7, 5.5, 8.8);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;

    gk.animState = 'gkFall';
    gk.stumbleTimer = 0.62;
    gk.actionTimer = 0;
    gk.actionDuration = 0;
    gk.vx = -dir * 1.45;
    gk.vz = sideSign * 0.75;
    gk.lastActionLabel = 'GK chạy về bay đẩy bóng bổng ra biên sau khung thành và ngã sân!';
    hooks.setFocusSummary(
      `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} chạy về bay người đẩy bóng qua xà ra biên sau!`
    );
    hooks.onGKSaveOutcome?.(
      gk,
      'SAVE_HIGH_TOP_A',
      true,
      Math.abs(ball.spinY) >= 0.75,
      false,
      gk.lastActionLabel
    );
    hooks.playSaveSound();
    return;
  }

  // Grounded body collision while lying/recovering: deflect toward safest sideline, never straight into danger zone
  if (!isCornerCatchable && contact.isLying && contact.hitZone === 'BODY') {
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);
    const lyingEnemies = players.filter((e) => e.team !== gk.team && e.role !== 'GK' && !e.isEjected && e.stumbleTimer <= 0);
    const fallbackSide = Math.abs(ball.z - gk.z) > 0.08 ? Math.sign(ball.z - gk.z) : ball.z >= 0 ? 1 : -1;
    const sideSign = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, lyingEnemies, fallbackSide);
    const bounceSpd = clamp(ballSpeed * 0.42 + 2.2, 5.0, 9.2);
    ball.vx = dir * bounceSpd * 0.30;
    ball.vz = sideSign * bounceSpd * 0.95;
    ball.vy = clamp(Math.abs(ball.vy) * 0.32 + 1.4, 1.2, 3.2);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    gk.lastActionLabel = 'Bóng chạm thân GK đẩy bật ra biên an toàn!';
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} dùng thân chắn bóng bật ra biên!`);
    hooks.onGKSaveOutcome?.(
      gk,
      classifyGKShotCategory(ball, gk, ownGoalX, dir),
      true,
      Math.abs(ball.spinY) >= 0.75,
      false,
      gk.lastActionLabel
    );
    hooks.playSaveSound();
    return;
  }

  const enemies = players.filter((e) => e.team !== gk.team && e.role !== 'GK' && !e.isEjected && e.stumbleTimer <= 0);
  // Leg / foot save deflection inside box: deflect decisively wide toward safest sideline
  const leftVecX = Math.cos(gk.yaw);
  const leftVecZ = -Math.sin(gk.yaw);
  const lateralOffset = (ball.x - gk.x) * leftVecX + (ball.z - gk.z) * leftVecZ;
  if (!isCornerCatchable && contact.hitZone === 'LEG' && !isFriendlyPass && (ballSpeed >= 11.2 || (Math.abs(lateralOffset) > 0.42 && ballSpeed >= 9.0))) {
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);
    const naturalLegSide =
      Math.abs(ball.z - gk.z) > 0.06
        ? Math.sign(ball.z - gk.z)
        : Math.abs(lateralOffset) > 0.04
          ? Math.sign(lateralOffset) * dir
          : ball.z >= 0
            ? 1
            : -1;
    const sideSign = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, enemies, naturalLegSide);
    const kickClearSpd = clamp(ballSpeed * 0.54 + 4.2, 8.2, 13.8);
    ball.vx = dir * kickClearSpd * 0.28;
    ball.vz = sideSign * kickClearSpd * 0.96;
    ball.vy = clamp(ballSpeed * 0.14 + 1.25, 1.1, 2.9);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    ball.cornerCrossTimer = 0;
    ball.cornerAttackTeam = null;
    const wasSpread1v1 = gk.animState === 'gkSpread1v1';
    gk.activeFoot = lateralOffset >= 0 ? 'left' : 'right';
    gk.animState = 'gkLegSave';
    gk.actionDuration = 0.28;
    gk.actionTimer = 0.28;
    gk.lastActionLabel = 'Chân GK đẩy mạnh bóng ra biên ngoài!';
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} dùng chân đẩy bóng mạnh ra biên!`);
    hooks.onGKSaveOutcome?.(
      gk,
      classifyGKShotCategory(ball, gk, ownGoalX, dir),
      true,
      Math.abs(ball.spinY) >= 0.75,
      wasSpread1v1,
      gk.lastActionLabel
    );
    hooks.playSaveSound();
    return;
  }

  let nearestEnemyBallDist = 99;
  let nearestEnemyGKDist = 99;
  for (const e of enemies) {
    nearestEnemyBallDist = Math.min(nearestEnemyBallDist, dist2D(e.x, e.z, ball.x, ball.z));
    nearestEnemyGKDist = Math.min(nearestEnemyGKDist, dist2D(e.x, e.z, gk.x, gk.z));
  }
  const gkVision = players.length > 0 ? getGKVisionOfBall(gk, players, ball) : { confidence: 1, screened: false };

  const isAirborneSave = gk.animState.startsWith('gkDive') || gk.animState === 'gkJumpParry';
  const isSoftOrLightBall = ballSpeed <= 11.2;
  const isStretchSoftBall = ballSpeed <= 10.2;

  // 3-zone Catch vs Parry calibration (v0.28.0):
  // 1. CHEST_CENTER (planted torso/chest): hugs light, medium, AND strong straight shots (unless screened/retreating/crowded/extreme)
  // 2. ARM_COMFORT (planted comfortable hand span, !edgeStretch): hugs light & medium shots; parries fast shots wide
  // 3. ARM_STRETCH (edgeStretch, airborne dive/jump, wide reach, high balls): parries wide unless very soft
  const isChestCenter =
    !isAirborneSave &&
    Math.abs(lateralOffset) <= 0.34 &&
    ball.y >= gk.y + 0.60 * gk.heightScale &&
    ball.y <= gk.y + 1.50 * gk.heightScale;
  const isLowCenterScoop =
    !isAirborneSave &&
    !isChestCenter &&
    !edgeStretch &&
    Math.abs(lateralOffset) <= 0.34 &&
    ball.y < gk.y + 0.62 * gk.heightScale;
  const isArmComfort =
    !isAirborneSave &&
    !isChestCenter &&
    !isLowCenterScoop &&
    !edgeStretch &&
    Math.abs(lateralOffset) <= 0.44 * handScale &&
    ball.y <= gk.y + 1.48 * gk.heightScale;
  const isSideHandReach = !isChestCenter && !isLowCenterScoop && ball.y <= gk.y + 1.48 * gk.heightScale;
  const isRetreatingOffBalance = gk.vx * dir < -1.8;
  const hasHeavySpin = Math.abs(ball.spinY) >= 3.8;
  const chestHoldCap =
    !gkVision.screened && !isRetreatingOffBalance && !hasHeavySpin && contact.reachRatio <= 0.78
      ? Math.max(gkAI.parryPowerThreshold + 6.5, 24.0)
      : gkVision.screened || isRetreatingOffBalance
        ? Math.max(gkAI.parryPowerThreshold - 0.5, 16.5)
        : Math.max(gkAI.parryPowerThreshold + 3.0, 20.5);
  const armComfortHoldCap = Math.abs(ball.spinY) >= 3.0 || ball.y < 0.42 ? 14.2 : 15.8;

  const isDiveBodySmother =
    gk.animState.startsWith('gkDive') &&
    !contact.isLying &&
    contact.hitZone === 'BODY' &&
    !edgeStretch &&
    ball.y <= gk.y + 1.50 * gk.heightScale;
  const tooHighToCatch =
    !isCornerCatchable &&
    ((ball.y > 1.72 && gk.animState !== 'gkJumpParry') ||
      (gk.animState === 'gkJumpParry' && ball.y > 1.42 && ballSpeed >= 13.5) ||
      isTopACornerShot ||
      (!isFriendlyPass &&
        !isChestCenter &&
        !isDiveBodySmother &&
        gk.animState !== 'gkJumpParry' &&
        (ball.y > 1.68 || (ball.y > 1.48 && ballSpeed >= 9.6) || (ball.y > 1.40 && ballSpeed >= 10.2))));
  const tooFastToHold =
    !isFriendlyPass &&
    !isCornerCatchable &&
    (isChestCenter
      ? ballSpeed > chestHoldCap
      : isDiveBodySmother
        ? ballSpeed > 18.5
        : isLowCenterScoop
          ? ballSpeed > 16.2
          : isArmComfort
            ? ballSpeed > armComfortHoldCap
            : gk.animState === 'gkJumpParry' && !edgeStretch
              ? ballSpeed > 13.5
              : !isStretchSoftBall);
  const enemyDangerClose =
    !isFriendlyPass &&
    !isCornerCatchable &&
    players.length > 0 &&
    ((nearestEnemyBallDist < 1.58 && (ballSpeed > 9.4 || (edgeStretch && !isStretchSoftBall) || (gkVision.screened && !isSoftOrLightBall))) ||
      (nearestEnemyGKDist < 1.48 &&
        (ballSpeed > 9.8 || (ball.y > 1.46 && !isSoftOrLightBall) || (edgeStretch && !isStretchSoftBall))));

  const spillChance =
    !isFriendlyPass &&
    !isCornerCatchable &&
    !tooHighToCatch &&
    !tooFastToHold &&
    !enemyDangerClose &&
    (isChestCenter || isArmComfort || isDiveBodySmother) &&
    ((ballSpeed >= 14.5 && (gkVision.screened || hasHeavySpin || isRetreatingOffBalance)) || ballSpeed >= 18.2)
      ? clamp(
          0.06 +
            (gkVision.screened ? 0.04 : 0) +
            (hasHeavySpin ? 0.03 : 0) +
            (isRetreatingOffBalance ? 0.04 : 0) +
            (ballSpeed >= 20.5 ? 0.04 : 0),
          0,
          0.16
        )
      : 0;
  if (spillChance > 0 && rng() < spillChance) {
    // Never spill into center danger zone — deflect sharply wide toward safest sideline
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);
    const fallbackSide = Math.abs(ball.z - gk.z) > 0.05 ? Math.sign(ball.z - gk.z) : rng() < 0.5 ? -1 : 1;
    const wideSide = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, enemies, fallbackSide);
    const deflectSpd = clamp(ballSpeed * 0.44 + 3.2, 7.6, 12.2);
    ball.vx = dir * deflectSpd * 0.24;
    ball.vz = wideSide * deflectSpd * 0.97;
    ball.vy = clamp(1.5 + ballSpeed * 0.08, 1.5, 3.0);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    ball.cornerCrossTimer = 0;
    ball.cornerAttackTeam = null;
    gk.lastActionLabel = 'Bóng mạnh/xoáy — GK đấm đẩy thẳng ra biên ngoài!';
    hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} không ôm gọn được, đẩy mạnh ra biên!`);
    hooks.onGKSaveOutcome?.(
      gk,
      classifyGKShotCategory(ball, gk, ownGoalX, dir),
      true,
      Math.abs(ball.spinY) >= 0.75,
      gk.animState === 'gkSpread1v1',
      gk.lastActionLabel
    );
    hooks.playSaveSound();
    return;
  }

  if (tooHighToCatch || tooFastToHold || enemyDangerClose) {
    hooks.onShotTouchedByGK(gk.team, false);
    hooks.onGKInterceptedBall(gk);

    const isHighOrHighHardShot =
      ball.y >= 1.52 ||
      (ball.y >= 1.24 && ballSpeed >= 13.8) ||
      isTopACornerShot ||
      (tooHighToCatch && (gk.animState === 'gkJumpParry' || ball.y >= 1.38));
    const shouldTipOverEndline =
      isHighOrHighHardShot &&
      (gk.animState === 'gkJumpParry' ||
        gk.animState.startsWith('gkDive') ||
        edgeStretch ||
        isTopACornerShot ||
        ball.y >= 1.58);

    // Search for a safe WIDE-WING teammate ONLY when not diving/stretching, clear sight, uncrowded, and teammate is well outside center danger zone
    let safeParryMate: PlayerEntity | null = null;
    if (
      !shouldTipOverEndline &&
      !isAirborneSave &&
      !edgeStretch &&
      !enemyDangerClose &&
      !gkVision.screened &&
      ballSpeed <= 15.5 &&
      players.length > 0
    ) {
      let bestMateScore = -999;
      for (const m of players) {
        if (m.team !== gk.team || m.id === gk.id || m.isEjected) continue;
        const forwardDist = (m.x - gk.x) * dir;
        const distMate = dist2D(gk.x, gk.z, m.x, m.z);
        // Strictly forbid pushing into center field: must be wide toward sideline & safe distance
        if (forwardDist < 1.5 || distMate > 14.5 || Math.abs(m.z) < HALF_W * 0.46) continue;

        let minEnemyToMate = 99;
        for (const e of enemies) {
          minEnemyToMate = Math.min(minEnemyToMate, dist2D(m.x, m.z, e.x, e.z));
        }
        const lane = evaluatePassLane(ball.x, ball.z, m.x, m.z, enemies);
        if (minEnemyToMate >= 4.6 && lane >= 0.72) {
          const score = lane * 3.0 + Math.min(minEnemyToMate, 7.0) + Math.abs(m.z) * 0.22;
          if (score > bestMateScore) {
            bestMateScore = score;
            safeParryMate = m;
          }
        }
      }
    }

    const inHorizSpd = Math.max(0.1, Math.hypot(ball.vx, ball.vz));
    const inDirX = ball.vx / inHorizSpd;
    const inDirZ = ball.vz / inHorizSpd;
    const powerFactor = clamp(ballSpeed / 22.0, 0.35, 1.15);

    if (shouldTipOverEndline) {
      // Tip high or high-hard shot cleanly over/behind goal line (Corner) instead of rebounding into box
      const cornerSide = Math.abs(ball.z) > 0.28 ? Math.sign(ball.z) : Math.sign(ball.z - gk.z) || 1;
      const tipSide = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, enemies, cornerSide);
      ball.vx = -dir * clamp(ballSpeed * 0.38 + 3.1, 5.2, 9.4);
      ball.vz = tipSide * clamp(Math.abs(ball.vz) * 0.42 + 1.9, 1.8, 4.5);
      ball.vy = clamp(Math.abs(ball.vy) * 0.42 + 4.8, 4.5, 8.2);
      ball.spinY *= 0.35;
      gk.lastActionLabel = 'Sút cao/mạnh — GK hất bóng qua xà ra sau biên khung thành!';
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} bay người hất bóng cao ra sau biên khung thành!`
      );
    } else if (safeParryMate) {
      const toMateX = safeParryMate.x - ball.x;
      const toMateZ = safeParryMate.z - ball.z;
      const len = Math.max(0.1, Math.hypot(toMateX, toMateZ));
      let nx = toMateX / len;
      let nz = toMateZ / len;
      const momBlend = clamp(0.08 + (powerFactor - 0.5) * 0.06, 0.05, 0.14);
      const reflInX = Math.max(0.12, -inDirX * dir) * dir;
      nx = nx * (1 - momBlend) + reflInX * momBlend;
      nz = nz * (1 - momBlend) + inDirZ * momBlend;
      const bLen = Math.max(0.1, Math.hypot(nx, nz));
      nx /= bLen;
      nz /= bLen;
      if (nx * dir < 0.20) {
        nx = dir * 0.22;
        const rem = Math.sqrt(Math.max(0.05, 1 - nx * nx));
        nz = (Math.sign(nz) || (safeParryMate.z >= 0 ? 1 : -1)) * rem;
      }
      const controlledSpeed = clamp(ballSpeed * 0.46 + 2.4, 7.6, 12.6);
      ball.vx = nx * controlledSpeed;
      ball.vz = nz * controlledSpeed;
      ball.vy = clamp(Math.abs(ball.vy) * 0.28 + 1.8, 1.5, 3.6);
      ball.spinY *= 0.38;
      gk.lastActionLabel = `GK đẩy bóng ra cánh cho đồng đội ổn #${safeParryMate.number}!`;
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} đẩy bóng an toàn ra cánh cho #${safeParryMate.number}`
      );
    } else {
      // Default: push HARD and WIDE straight toward the safest sideline (never back into center pitch)
      const naturalSide =
        Math.abs(ball.z - gk.z) > 0.08
          ? Math.sign(ball.z - gk.z)
          : Math.abs(ball.z) > 0.35
            ? Math.sign(ball.z)
            : 1;
      const sideSign = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, enemies, naturalSide);

      const intentNx = dir * 0.22;
      const intentNz = sideSign * 0.975;
      const momBlend = clamp((edgeStretch ? 0.14 : 0.10) * powerFactor, 0.06, 0.16);
      const safeInZ = Math.sign(inDirZ) === sideSign ? inDirZ : sideSign * 0.85;
      let rawNx = intentNx * (1 - momBlend) + clamp(inDirX * dir, 0.10, 0.30) * dir * momBlend;
      let rawNz = intentNz * (1 - momBlend) + safeInZ * momBlend;
      rawNx = clamp(rawNx * dir, 0.12, 0.32) * dir;
      if (rawNz * sideSign < 0.90) rawNz = sideSign * 0.92;
      const nLen = Math.hypot(rawNx, rawNz);
      const nx = rawNx / nLen;
      const nz = rawNz / nLen;
      const reboundSpeed = clamp(ballSpeed * (edgeStretch ? 0.64 : 0.58) + 3.8, 10.2, 16.5);

      ball.vx = nx * reboundSpeed;
      ball.vz = nz * reboundSpeed;
      ball.vy = clamp(Math.abs(ball.vy) * 0.28 + ballSpeed * 0.12 + 1.8, 2.0, 4.8);
      ball.spinY *= 0.42;

      gk.lastActionLabel = edgeStretch
        ? 'Bay hết tầm tay — GK đẩy mạnh thẳng ra biên ngoài!'
        : 'GK đẩy bóng mạnh thẳng ra biên ngoài, không để bóng mồi giữa sân!';
      hooks.setFocusSummary(
        `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} đẩy mạnh bóng thẳng ra biên ngoài an toàn!`
      );
    }

    if (tooHighToCatch && ball.y >= 1.38 && !gk.animState.startsWith('gkDive') && gk.animState !== 'gkJumpParry') {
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
    ball.cornerCrossTimer = 0;
    ball.cornerAttackTeam = null;
    if (!isFriendlyPass) {
      hooks.onGKSaveOutcome?.(
        gk,
        classifyGKShotCategory(ball, gk, ownGoalX, dir),
        true,
        Math.abs(ball.spinY) >= 0.75,
        gk.animState === 'gkSpread1v1',
        gk.lastActionLabel
      );
    }
    hooks.playSaveSound();
  } else {
    hooks.onShotTouchedByGK(gk.team, true);
    ball.inGKHandsId = gk.id;
    ball.gkHoldTimer = 0;
    hooks.onGKInterceptedBall(gk);
    ball.passTargetId = null;
    ball.passProtectTimer = 0;
    ball.cornerCrossTimer = 0;
    ball.cornerAttackTeam = null;
    gk.lastActionLabel = isFriendlyPass
      ? 'GK bắt gọn bóng chuyền về trong vòng cấm!'
      : isCornerCatchable
        ? gk.animState === 'gkJumpParry' || ball.y > 1.75
          ? 'Phạt góc — GK nhảy cao bắt ôm gọn bóng vào lòng!'
          : 'Phạt góc — GK bắt ôm gọn bóng vào lòng!'
        : isChestCenter
          ? ballSpeed >= 16.5
            ? 'Sút mạnh vào ngực — GK vẫn ôm gọn chắc chắn!'
            : 'GK bắt ôm gọn bóng vào ngực!'
          : isSoftOrLightBall
            ? 'Bóng đi nhẹ — GK bắt ôm gọn vào lòng!'
            : 'GK bắt dính bóng an toàn!';
    hooks.setFocusSummary(
      isFriendlyPass
        ? `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} bắt gọn bóng chuyền về trong vòng cấm`
        : isCornerCatchable
          ? `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} bắt ôm gọn quả phạt góc vào lòng!`
          : `${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} bắt ôm gọn bóng`
    );
    if (!isFriendlyPass) {
      hooks.onGKSaveOutcome?.(
        gk,
        classifyGKShotCategory(ball, gk, ownGoalX, dir),
        true,
        Math.abs(ball.spinY) >= 0.75,
        gk.animState === 'gkSpread1v1',
        gk.lastActionLabel
      );
    }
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
  safePassMinDist: number,
  gkNotes?: LearningNotesStore
): GKDistributionPlan {
  const dir = getTeamDir(gk.team, half);
  const mates = players.filter((p) => p.team === gk.team && p.id !== gk.id && !p.isEjected);
  const enemies = players.filter((p) => p.team !== gk.team && !p.isEjected);
  const shortEmaBias = gkNotes ? ((gkNotes.getGKNote('DISTRIBUTE_SHORT')?.emaSuccessRate ?? 0.5) - 0.5) * 2.2 : 0;
  const longEmaBias = gkNotes ? ((gkNotes.getGKNote('DISTRIBUTE_LONG')?.emaSuccessRate ?? 0.5) - 0.5) * 2.2 : 0;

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
      score += 2.2 + shortEmaBias;
    } else if (mode === 'HIGH_OVERHEAD') {
      score += (m.x - gk.x) * dir * 0.14 + shortEmaBias * 0.6;
    } else {
      score += (m.x - gk.x) * dir * 0.16 - 0.5 + longEmaBias;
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
  hooks: GKHooks,
  gkNotes?: LearningNotesStore
) {
  const dir = getTeamDir(gk.team, half);
  ball.inGKHandsId = null;
  ball.gkHoldTimer = 0;
  gk.cooldown = 0.6;

  const plan = findSafeGKDistributionPlan(gk, players, half, config.gkAI.safePassMinDist, gkNotes);
  const bestMate = plan.target;
  const shortPowerMult = clamp(1 + (gkNotes?.getGKNote('DISTRIBUTE_SHORT')?.distPowerBias ?? 0), 0.88, 1.15);
  const longPowerMult = clamp(1 + (gkNotes?.getGKNote('DISTRIBUTE_LONG')?.distPowerBias ?? 0), 0.88, 1.15);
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
    const rollSpeed = clamp((4.8 + d * 0.44) * shortPowerMult, 5.0, 9.2);
    hooks.kickBall(gk, aimX, aimZ, rollSpeed, 0.35, 'gkThrow', 0, bestMate);
    hooks.onGKDistribution?.(gk, false);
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

    hooks.kickBall(gk, aimX, aimZ, clamp(horizSpeed * shortPowerMult, 5.2, 11.8), neededVy, 'gkThrow', 0, bestMate);
    hooks.onGKDistribution?.(gk, false);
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

    hooks.kickBall(gk, aimX, aimZ, clamp(horizSpeed * longPowerMult, 9.6, 18.0), neededVy, 'gkPunt', 0, bestMate);
    hooks.onGKDistribution?.(gk, true);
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
    hooks.kickBall(gk, aimX, aimZ, clamp(horizSpeed * longPowerMult, 9.2, 16.6), neededVy, 'gkPunt', 0);
    hooks.onGKDistribution?.(gk, true);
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
  rng: RandomFn = Math.random,
  gkNotes?: LearningNotesStore
) {
  if (!gk.animState.startsWith('gkDive') && gk.gkDiveTargetY !== undefined) {
    delete gk.gkDiveTargetY;
  }
  const dir = getTeamDir(gk.team, half);
  const ownGoalX = -dir * HALF_L;
  const minBoxX = dir === 1 ? -HALF_L + 0.65 : HALF_L - (BOX_DEPTH - 0.35);
  const maxBoxX = dir === 1 ? -HALF_L + (BOX_DEPTH - 0.35) : HALF_L - 0.65;

  if (ball.inGKHandsId === gk.id) {
    if (gk.gkShotRead) delete gk.gkShotRead;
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

    const safePlan = findSafeGKDistributionPlan(gk, players, half, config.gkAI.safePassMinDist, gkNotes);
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

    const readyToThrowSafe = ball.gkHoldTimer >= 0.92 && hasSafeTarget && dHold < 1.35;
    const readyToPassPressured =
      ball.gkHoldTimer >= 1.75 &&
      Boolean(safePlan.target && safePlan.targetSafety === 'PRESSURED' && safePlan.throwMode !== 'LOW_FEET');
    const mustClearUpfield = ball.gkHoldTimer >= 2.65;

    if (readyToThrowSafe || readyToPassPressured || mustClearUpfield) {
      distributeFromGK(gk, players, ball, half, config, hooks, gkNotes);
    }
    return;
  }

  const gkVision = getGKVisionOfBall(gk, players, ball);
  const ballSpeed = Math.hypot(ball.vx, ball.vy, ball.vz);
  const speedTowardThresh = ball.y > 0.85 ? 2.0 : 3.0;
  const ballMovingTowardGoal = ball.vx * dir < -speedTowardThresh;
  const distToGoalLine = Math.abs(ball.x - ownGoalX);
  const gkDistFromGoal = (gk.x - ownGoalX) * dir;
  const ballDistFromGoal = (ball.x - ownGoalX) * dir;
  const gravity = config.physics?.gravity ?? 22.0;
  const turfFriction = config.physics?.turfFriction ?? 0.985;
  const ballRestitution = config.physics?.ballRestitution ?? 0.68;
  const gkDistToBallNow = dist2D(gk.x, gk.z, ball.x, ball.z);
  const goalLineMinX = dir === 1 ? -HALF_L + 0.16 : HALF_L - (BOX_DEPTH - 0.35);
  const goalLineMaxX = dir === 1 ? -HALF_L + (BOX_DEPTH - 0.35) : HALF_L - 0.16;

  // Emergency goal-line / sensitive near-goal loose-ball rescue: NEVER stand watching a ball near the goal line!
  const activeEnemiesEarly = players.filter((e) => e.team !== gk.team && e.role !== 'GK' && !e.isEjected && e.stumbleTimer <= 0);
  const nearestEnemyBallEarly = activeEnemiesEarly.reduce((bestD, e) => Math.min(bestD, dist2D(e.x, e.z, ball.x, ball.z)), 99);
  const isSlowFriendlyBackPassEarly = Boolean(
    ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id &&
      ballSpeed < 7.5 &&
      ball.y <= 1.35
  );
  const inSensitiveGoalLineZone = Boolean(
    !ball.inGKHandsId &&
      ballDistFromGoal >= -0.05 &&
      ballDistFromGoal <= 2.65 &&
      Math.abs(ball.z) <= GOAL_WIDTH * 0.68 &&
      ball.y <= 1.85 * gk.heightScale &&
      ballSpeed < 9.2 &&
      !(isSlowFriendlyBackPassEarly && ballDistFromGoal > 1.35) &&
      !(nearestEnemyBallEarly < 0.72 && gkDistToBallNow > 2.6)
  );
  if (inSensitiveGoalLineZone) {
    const insideBoxLoose = isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius + 0.12);
    if (gkDistToBallNow <= 1.18 && ball.y <= 1.72 * gk.heightScale && gk.cooldown <= 0) {
      const mustClearImmediately =
        !insideBoxLoose ||
        nearestEnemyBallEarly < 0.95 ||
        (ballDistFromGoal < 0.55 && ball.vx * dir < -1.8);
      if (!mustClearImmediately) {
        ball.inGKHandsId = gk.id;
        ball.gkHoldTimer = 0;
        ball.passTargetId = null;
        ball.passProtectTimer = 0;
        ball.cornerCrossTimer = 0;
        ball.cornerAttackTeam = null;
        ball.isFootPass = false;
        ball.lastTouchTeam = gk.team;
        ball.lastTouchPlayerId = gk.id;
        gk.cooldown = 0.48;
        hooks.onShotTouchedByGK(gk.team, true);
        hooks.onGKInterceptedBall(gk);
        hooks.playSaveSound();
        gk.lastActionLabel = 'Bóng sát vạch vôi — GK lao tới ôm gọn cứu thua!';
        hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} lao tới ôm gọn bóng sát vạch vôi!`);
        return;
      }
      const safeSide = pickSafestSidelineSign(ball.x, ball.z, ownGoalX, dir, activeEnemiesEarly, ball.z >= 0 ? 1 : -1);
      ball.vx = dir * 5.8;
      ball.vz = safeSide * 11.4;
      ball.vy = 2.9;
      ball.passTargetId = null;
      ball.passProtectTimer = 0;
      ball.cornerCrossTimer = 0;
      ball.cornerAttackTeam = null;
      ball.isFootPass = false;
      ball.lastTouchTeam = gk.team;
      ball.lastTouchPlayerId = gk.id;
      gk.cooldown = 0.40;
      gk.animState = 'gkPunt';
      gk.actionDuration = 0.28;
      gk.actionTimer = 0.28;
      hooks.onShotTouchedByGK(gk.team, false);
      hooks.onGKInterceptedBall(gk);
      hooks.playSaveSound();
      gk.lastActionLabel = 'Bóng nguy hiểm sát vạch vôi — GK phá bóng ra biên khẩn cấp!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} phá bóng khẩn cấp ra biên ngay vạch vôi!`);
      return;
    }

    if (
      gkDistToBallNow > 0.95 &&
      gkDistToBallNow <= 2.35 &&
      ballDistFromGoal <= 0.95 &&
      ball.vx * dir < -0.55 &&
      gk.actionTimer <= 0 &&
      gk.diveCooldown <= 0
    ) {
      const diveSideZ = ball.z - gk.z;
      const isLeftRelativeToGK = (dir === 1 && diveSideZ < 0) || (dir === -1 && diveSideZ >= 0);
      gk.animState = isLeftRelativeToGK ? 'gkDiveLeftLow' : 'gkDiveRightLow';
      gk.gkDiveTargetY = clamp(ball.y, 0.20, 0.85);
      gk.actionDuration = 0.82;
      gk.actionTimer = 0.82;
      gk.diveCooldown = 1.85;
      const toLen = Math.max(0.1, gkDistToBallNow);
      gk.vx = ((ball.x - gk.x) / toLen) * 4.4;
      gk.vz = ((ball.z - gk.z) / toLen) * 4.4;
      gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
      gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11 * dt);
      gk.lastActionLabel = 'Bóng lăn sát vạch vôi — GK bay người cứu thua khẩn cấp!';
      return;
    }

    const rushX = clamp(ball.x + ball.vx * 0.08, goalLineMinX, goalLineMaxX);
    const rushZ = clamp(ball.z + ball.vz * 0.08, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
    const dRush = dist2D(gk.x, gk.z, rushX, rushZ);
    const sprintSpd = 5.65;
    if (dRush > 0.04) {
      const blendRush = 1 - Math.exp(-14 * dt);
      gk.vx += (((rushX - gk.x) / dRush) * sprintSpd - gk.vx) * blendRush;
      gk.vz += (((rushZ - gk.z) / dRush) * sprintSpd - gk.vz) * blendRush;
      gk.x = clamp(gk.x + gk.vx * dt, goalLineMinX, goalLineMaxX);
      gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
      gk.animState = 'sprint';
    }
    gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
    gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 12 * dt);
    gk.lastActionLabel = 'Bóng gần khung thành — GK lao hết tốc lực ôm/phá bóng!';
    return;
  }

  // Live airborne corner-cross interception (symmetric for both GKs):
  // - Reachable low/medium cross -> jump up and catch cleanly into hands
  // - Over-hit high cross sailing over GK toward far post (cột 2) -> sprint back & dive desperately toward cột 2
  const isIncomingCornerCross = Boolean(
    !ball.inGKHandsId &&
      ball.cornerCrossTimer &&
      ball.cornerCrossTimer > 0 &&
      ball.cornerAttackTeam &&
      ball.cornerAttackTeam !== gk.team &&
      ball.y > 0.35 &&
      ballDistFromGoal > -0.1 &&
      ballDistFromGoal < BOX_DEPTH + 4.5
  );
  if (isIncomingCornerCross) {
    if (
      canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) &&
      isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) &&
      gk.cooldown <= 0
    ) {
      executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
      return;
    }

    const cornerSideSign = (ball.cornerOriginZ ?? ball.z) >= 0 ? 1 : -1;
    const farPostSign = -cornerSideSign;
    const farPostZ = farPostSign * (GOAL_WIDTH * 0.46);
    const gkMaxJumpCatchY = 2.28 * gk.heightScale + 0.52 * clamp(config.gkAI.handReachMeters / 0.86, 0.85, 1.25);

    const preview: BallPreviewState = {
      px: ball.x,
      py: ball.y,
      pz: ball.z,
      vx: ball.vx,
      vy: ball.vy,
      vz: ball.vz,
      spinY: ball.spinY,
    };
    let bestCatch: { x: number; y: number; z: number; t: number; score: number } | null = null;
    let passedOverMidGK = false;
    let farPostSample: { y: number; z: number; t: number } | null = null;
    const subDt = 0.025;
    for (let i = 1; i <= 58; i++) {
      stepBallPreview(preview, ball.radius, gravity, turfFriction, ballRestitution, subDt);
      const t = i * subDt;
      const inBox = isInsideOwnBox(gk.team, preview.px, preview.pz, half, 0.25);
      if (Math.abs(preview.pz - gk.z) <= 1.35 && preview.py > gkMaxJumpCatchY) {
        passedOverMidGK = true;
      }
      if (
        !farPostSample &&
        preview.pz * farPostSign >= GOAL_WIDTH * 0.28 &&
        (preview.px - ownGoalX) * dir <= BOX_DEPTH + 1.2
      ) {
        farPostSample = { y: preview.py, z: preview.pz, t };
      }
      if (inBox && preview.py >= 0.45 && preview.py <= gkMaxJumpCatchY) {
        const dMeet = dist2D(gk.x, gk.z, preview.px, preview.pz);
        if (dMeet / 5.25 <= t + 0.14) {
          const score = t * 1.4 + dMeet * 0.35 + Math.abs(preview.py - 1.95) * 0.25;
          if (!bestCatch || score < bestCatch.score) {
            bestCatch = { x: preview.px, y: preview.py, z: preview.pz, t, score };
          }
        }
      }
    }

    if (
      bestCatch &&
      !(
        (passedOverMidGK || ball.y > gkMaxJumpCatchY) &&
        bestCatch.z * farPostSign >= GOAL_WIDTH * 0.28 &&
        (bestCatch.t > 0.28 || dist2D(gk.x, gk.z, bestCatch.x, bestCatch.z) > 1.25)
      )
    ) {
      const targetCX = clamp(bestCatch.x, minBoxX, maxBoxX);
      const targetCZ = clamp(bestCatch.z, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
      const dMeet = dist2D(gk.x, gk.z, targetCX, targetCZ);
      if (bestCatch.y >= 1.48 && bestCatch.t <= 0.48 && dMeet <= 1.65 && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
        gk.animState = 'gkJumpParry';
        gk.gkDiveTargetY = clamp(bestCatch.y, 1.45, 2.85);
        gk.vy = clamp(3.65 + (bestCatch.y - 1.50) * 1.45, 3.65, 5.15);
        gk.y = Math.max(gk.y, 0.06);
        gk.vx = clamp((targetCX - gk.x) / Math.max(0.18, bestCatch.t), -3.2, 3.2);
        gk.vz = clamp((targetCZ - gk.z) / Math.max(0.18, bestCatch.t), -3.2, 3.2);
        gk.actionDuration = 0.68;
        gk.actionTimer = 0.68;
        gk.diveCooldown = 1.65;
        gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
        gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11 * dt);
        gk.lastActionLabel = 'Phạt góc tầm vừa — GK bật nhảy ôm gọn bóng vào lòng!';
        return;
      }
      if (dMeet > 0.12) {
        const spd = Math.min(5.25, dMeet * 3.8);
        const blendC = 1 - Math.exp(-11 * dt);
        gk.vx += (((targetCX - gk.x) / dMeet) * spd - gk.vx) * blendC;
        gk.vz += (((targetCZ - gk.z) / dMeet) * spd - gk.vz) * blendC;
        gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
        gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
        gk.animState = 'sprint';
      } else {
        gk.animState = 'gkReady';
      }
      gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
      gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * dt);
      gk.lastActionLabel = 'Phạt góc — GK băng ra đón nhảy bắt bóng!';
      return;
    }

    const crossMovingToFarPost = ball.vz * farPostSign > 0.6 && Boolean(farPostSample);
    if (crossMovingToFarPost && (passedOverMidGK || ball.y > gkMaxJumpCatchY) && farPostSample) {
      if (
        gk.actionTimer <= 0 &&
        gk.diveCooldown <= 0 &&
        (farPostSample.t <= 0.58 || ball.z * farPostSign >= 0.45)
      ) {
        const diveDirZ = farPostZ - gk.z;
        const isLeftRelativeToGK = (dir === 1 && diveDirZ < 0) || (dir === -1 && diveDirZ > 0);
        gk.animState = isLeftRelativeToGK ? 'gkDiveLeftHigh' : 'gkDiveRightHigh';
        gk.gkDiveTargetY = clamp(Math.min(farPostSample.y, GOAL_HEIGHT + 0.12), 1.45, GOAL_HEIGHT + 0.12);
        gk.vy = 3.45;
        gk.y = Math.max(gk.y, 0.06);
        gk.vx = -dir * clamp((gkDistFromGoal - 0.85) * 1.45, 1.15, 2.85);
        gk.vz = Math.sign(diveDirZ || farPostSign) * clamp(Math.abs(diveDirZ) * 2.1, 2.8, 4.35);
        gk.actionDuration = 1.14;
        gk.actionTimer = 1.14;
        gk.diveCooldown = 2.05;
        gk.targetYaw = Math.atan2(ownGoalX - dir * 0.5 - gk.x, farPostZ - gk.z);
        gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11 * dt);
        gk.lastActionLabel = 'Phạt góc quá cao về cột 2 — GK quay người bay hết tầm cứu may rủi!';
        return;
      }
      const retreatX = clamp(ownGoalX + dir * 1.05, minBoxX, maxBoxX);
      const retreatZ = clamp(farPostZ, -GOAL_WIDTH * 0.48, GOAL_WIDTH * 0.48);
      const dRet = dist2D(gk.x, gk.z, retreatX, retreatZ);
      if (dRet > 0.08) {
        const blendR = 1 - Math.exp(-12 * dt);
        gk.vx += (((retreatX - gk.x) / dRet) * 5.45 - gk.vx) * blendR;
        gk.vz += (((retreatZ - gk.z) / dRet) * 5.45 - gk.vz) * blendR;
        gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
        gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
        gk.animState = 'sprint';
      }
      gk.targetYaw = Math.atan2(ownGoalX - gk.x, farPostZ - gk.z);
      gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * dt);
      gk.lastActionLabel = 'Phạt góc quá cao — GK quay về bọc lót cột 2!';
      return;
    }
  }

  // Intercept square cross-box passes across penalty area (e.g. 1v2 pass toward cột 2 FW)
  const isIncomingCrossBoxPass = Boolean(
    !ball.inGKHandsId &&
      !ballMovingTowardGoal &&
      ball.lastTouchTeam &&
      ball.lastTouchTeam !== gk.team &&
      ballDistFromGoal > 0.15 &&
      ballDistFromGoal < BOX_DEPTH + 1.6 &&
      Math.abs(ball.z) <= BOX_WIDTH * 0.62 &&
      Math.abs(ball.vz) >= 2.1 &&
      ballSpeed >= 3.0 &&
      ballSpeed < 19.5 &&
      ball.y <= 2.35 * gk.heightScale
  );
  if (isIncomingCrossBoxPass) {
    if (
      canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) &&
      isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) &&
      gk.cooldown <= 0
    ) {
      executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
      return;
    }
    const crossPreview: BallPreviewState = {
      px: ball.x,
      py: ball.y,
      pz: ball.z,
      vx: ball.vx,
      vy: ball.vy,
      vz: ball.vz,
      spinY: ball.spinY,
    };
    let bestCrossCut: { x: number; z: number; t: number; score: number } | null = null;
    const subDt = 0.03;
    for (let i = 1; i <= 20; i++) {
      stepBallPreview(crossPreview, ball.radius, gravity, turfFriction, ballRestitution, subDt);
      const t = i * subDt;
      if (!isInsideOwnBox(gk.team, crossPreview.px, crossPreview.pz, half, 0.2)) continue;
      if (crossPreview.py > 2.25 * gk.heightScale) continue;
      const dGK = dist2D(gk.x, gk.z, crossPreview.px, crossPreview.pz);
      let minOppT = 99;
      for (const e of activeEnemiesEarly) {
        if (e.id === ball.lastTouchPlayerId) continue;
        const tOpp = Math.max(0, (dist2D(e.x, e.z, crossPreview.px, crossPreview.pz) - 0.5) / 4.85);
        if (tOpp < minOppT) minOppT = tOpp;
      }
      const tGK = Math.max(0, (dGK - 0.55) / 5.45);
      if (tGK <= t + 0.02 && tGK <= minOppT + 0.12) {
        const sc = dGK * 0.65 + t * 0.25;
        if (!bestCrossCut || sc < bestCrossCut.score) {
          bestCrossCut = { x: crossPreview.px, z: crossPreview.pz, t, score: sc };
        }
      }
    }
    if (bestCrossCut) {
      const cutX = clamp(bestCrossCut.x, minBoxX, maxBoxX);
      const cutZ = clamp(bestCrossCut.z, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
      const dCut = dist2D(gk.x, gk.z, cutX, cutZ);
      if (dCut > 0.08) {
        const blendCut = 1 - Math.exp(-12.5 * dt);
        gk.vx += (((cutX - gk.x) / dCut) * 5.45 - gk.vx) * blendCut;
        gk.vz += (((cutZ - gk.z) / dCut) * 5.45 - gk.vz) * blendCut;
        gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
        gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
        gk.animState = 'sprint';
      } else {
        gk.animState = 'gkReady';
      }
      gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
      gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11.0 * dt);
      gk.lastActionLabel = 'Chuyền ngang cột 2 — GK băng ra bắt ngay!';
      return;
    }
  }

  // Overhead / behind-GK lob rescue: ONLY for genuine high/lobbed trajectories (never ground or low-diving shots!)
  const isBehindAndAirborne = ballDistFromGoal < gkDistFromGoal - 0.12 && ball.y >= 1.38;
  const isHighArcLob = ball.y >= 1.72 && ballDistFromGoal <= gkDistFromGoal + 5.5 && ballSpeed < 16.8;
  if (
    !ball.inGKHandsId &&
    gkDistFromGoal > 2.05 &&
    ballDistFromGoal > 0.05 &&
    ballDistFromGoal < 15.5 &&
    ball.vx * dir < -0.45 &&
    ballSpeed < 17.5 &&
    (isHighArcLob || isBehindAndAirborne)
  ) {
    const goalPlane = predictBallAtPlaneWithSpin(
      ball,
      ownGoalX,
      dir,
      config.physics.gravity,
      config.physics.turfFriction,
      config.physics.ballRestitution
    );
    const genuineLobElevation =
      isBehindAndAirborne || (ball.y >= 1.65 && ball.vy >= -4.8) || goalPlane.predY >= 1.42;
    if (
      genuineLobElevation &&
      Math.abs(goalPlane.predZ) <= GOAL_WIDTH / 2 + 1.05 &&
      goalPlane.predY >= (isBehindAndAirborne ? 0.55 : 0.65) &&
      goalPlane.predY <= GOAL_HEIGHT + 0.95 &&
      goalPlane.timeToPlane < 2.25
    ) {
      if (
        canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) &&
        isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) &&
        gk.cooldown <= 0
      ) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }

      const closeEnoughToLeap =
        ball.y >= 1.36 &&
        (dist2D(gk.x, gk.z, ball.x, ball.z) <= 2.35 ||
          (Math.abs(ballDistFromGoal - gkDistFromGoal) <= 1.85 && Math.abs(ball.z - gk.z) <= 1.25)) &&
        Math.abs(goalPlane.predZ - gk.z) <= 1.25 &&
        ballDistFromGoal <= 5.5 &&
        goalPlane.timeToPlane <= 0.48;

      if (closeEnoughToLeap && gk.actionTimer <= 0 && gk.diveCooldown <= 0) {
        gk.animState = 'gkJumpParry';
        gk.vy = clamp(4.25 + (Math.max(ball.y, goalPlane.predY) - 1.35) * 1.9, 4.25, 5.75);
        gk.y = Math.max(gk.y, 0.08);
        gk.vx = -dir * clamp((gkDistFromGoal - 0.55) * 1.65, 1.4, 3.35);
        gk.vz = clamp((goalPlane.predZ - gk.z) * 3.8, -3.5, 3.5);
        gk.actionDuration = 0.68;
        gk.actionTimer = 0.68;
        gk.diveCooldown = 2.15;
        gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
        gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * dt);
        gk.lastActionLabel = 'GK chạy về bay người đẩy bóng qua xà ra biên sau!';
        return;
      }

      const retreatX = clamp(ownGoalX + dir * 0.68, minBoxX, maxBoxX);
      const retreatZ = clamp(goalPlane.predZ, -GOAL_WIDTH * 0.48, GOAL_WIDTH * 0.48);
      const dRet = dist2D(gk.x, gk.z, retreatX, retreatZ);
      const sprintSpd = 5.45;
      if (dRet > 0.08) {
        const desVx = ((retreatX - gk.x) / dRet) * sprintSpd;
        const desVz = ((retreatZ - gk.z) / dRet) * sprintSpd;
        const blendRet = 1 - Math.exp(-12 * dt);
        gk.vx += (desVx - gk.vx) * blendRet;
        gk.vz += (desVz - gk.vz) * blendRet;
        gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
        gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.48, BOX_WIDTH * 0.48);
        gk.animState = 'sprint';
      }
      gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
      gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * dt);
      gk.lastActionLabel = 'Bóng bổng qua đầu — GK chạy nước rút về cứu thua!';
      return;
    }
  }

  const isFarOutsideBoxLongShot = distToGoalLine >= BOX_DEPTH + 3.5;
  const isLongRangeShot = distToGoalLine >= 11.0;
  const isCloseRocketShot = distToGoalLine < 8.2 && ballSpeed >= 15.5;
  const isSurpriseScreenedShot = gkVision.screened && distToGoalLine < 11.0 && ballSpeed >= 12.2;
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
  const hasNotableSpinShot = Math.abs(ball.spinY) >= 0.75;
  const reactionWindow =
    (isFarOutsideBoxLongShot ? baseReactionWindow * 1.07 : baseReactionWindow) +
    (hasNotableSpinShot ? 0.25 : 0);
  const gkSeesBall = gkVision.confidence > 0.25 || distToGoalLine < 6.75;

  // Exclude slow rolling teammate back-passes (inside OR outside box) so GK sprints to meet/hug instead of freezing on line
  const isSlowFriendlyBackPass = Boolean(
    ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id &&
      ballSpeed < 8.5 &&
      ball.y <= 1.35
  );

  if (ballMovingTowardGoal && gkSeesBall && distToGoalLine < reactionDist && !ball.inGKHandsId && !isSlowFriendlyBackPass) {
    const planePred = predictBallAtPlaneWithSpin(
      ball,
      (ball.x - gk.x) * dir > 0.15 ? gk.x : ownGoalX,
      dir,
      gravity,
      turfFriction,
      ballRestitution
    );

    const curveReadGain = clamp(gkNotes?.getGKNote('SAVE_FAR_CURVE')?.curveReadGain ?? 1.0, 0.85, 1.32);
    const highDangerBias = clamp(gkNotes?.getGKNote('SAVE_HIGH_TOP_A')?.dangerZoneBias ?? 0, -0.25, 0.25);

    // Deterministic human shot-read state: initialized once per fresh shot/deflection (never re-rolled every frame)
    const prevRead = gk.gkShotRead;
    const isFreshImpulse =
      !prevRead ||
      prevRead.shooterId !== (ball.lastTouchPlayerId ?? null) ||
      (ball.y > ball.radius + 0.04 && Math.hypot(ball.vx - prevRead.lastVx, ball.vz - prevRead.lastVz) > 3.5);
    if (isFreshImpulse) {
      const planeDzRaw = planePred.predZ - gk.z;
      const wrongFooted = Math.abs(planeDzRaw) > 0.72 && gk.vz * planeDzRaw < -1.15;
      const isCornerShot = Math.abs(planePred.predZ) > GOAL_WIDTH * 0.28;
      const delayBase = ballSpeed < 7.0 ? 0 : 0.03 + rng() * 0.04;
      const delayExtra =
        (ballSpeed >= 18.0 || hasNotableSpinShot ? 0.02 + rng() * 0.03 : 0) +
        (gkVision.screened ? 0.06 + rng() * 0.06 : 0) +
        (wrongFooted ? 0.05 + rng() * 0.05 : 0);
      const rawZSpread =
        ballSpeed < 7.0
          ? 0
          : 0.14 +
            (Math.abs(ball.spinY) >= 1.8 ? 0.18 : 0) +
            (isCornerShot ? 0.12 : 0) +
            (gkVision.screened ? 0.18 : 0) +
            (ballSpeed >= 20.0 ? 0.08 : 0);
      const zSpread = hasNotableSpinShot ? rawZSpread / curveReadGain : rawZSpread;
      const ySpread =
        ballSpeed < 7.0 ? 0 : (0.07 + (Math.abs(ball.spinY) >= 2.0 ? 0.07 : 0) + (gkVision.screened ? 0.08 : 0)) * (1 - highDangerBias * 0.35);
      gk.gkShotRead = {
        shooterId: ball.lastTouchPlayerId ?? null,
        lastVx: ball.vx,
        lastVz: ball.vz,
        delayLeft: delayBase + delayExtra,
        errZ: (rng() * 2 - 1) * zSpread,
        errY: (rng() * 2 - 1) * ySpread,
        wrongFooted,
      };
    } else if (prevRead) {
      prevRead.lastVx = ball.vx;
      prevRead.lastVz = ball.vz;
      prevRead.delayLeft = Math.max(0, prevRead.delayLeft - dt);
    }
    const shotRead = gk.gkShotRead!;
    const errDecay = clamp(planePred.timeToPlane / 0.65, 0.22, 1.0);
    const readErrZ = shotRead.errZ * errDecay;
    const readErrY = shotRead.errY * errDecay;

    const intercept = sampleTrajectoryInterceptPoint(
      ball,
      gk,
      ownGoalX,
      dir,
      gravity,
      turfFriction,
      ballRestitution,
      planePred
    );
    const timeToPlane = intercept.timeToPlane;
    if (timeToPlane < reactionWindow) {
      const hasNotableSpin = hasNotableSpinShot;
      const baseSpinBlend = hasNotableSpin
        ? isCloseRocketShot
          ? 0.92
          : 1.0
        : isFarOutsideBoxLongShot
          ? 1.0
          : isLongRangeShot
            ? 0.96
            : isCloseRocketShot
              ? 0.78
              : 0.92;
      const spinBlend = hasNotableSpin ? clamp(baseSpinBlend * curveReadGain, 0.78, 1.0) : baseSpinBlend;
      const rawPredZ = intercept.straightPredZ + (intercept.predZ - intercept.straightPredZ) * spinBlend;
      const predZ = rawPredZ + readErrZ;
      const predY = clamp(intercept.predY + readErrY, ball.radius, GOAL_HEIGHT + 0.9);
      const predX = intercept.predX;
      const planePredZPerceived = planePred.predZ + readErrZ;
      const planePredYPerceived = clamp(planePred.predY + readErrY, ball.radius, GOAL_HEIGHT + 0.9);

      const corridorLimitZ = GOAL_WIDTH / 2 + (hasNotableSpin && intercept.usingEarlierIntercept ? 1.35 : 0.95);
      const terminalOnOrNearFrame = Math.abs(planePred.predZ) <= GOAL_WIDTH / 2 + 1.65;
      if (Math.abs(rawPredZ) <= corridorLimitZ && (!hasNotableSpin || terminalOnOrNearFrame) && intercept.predY <= GOAL_HEIGHT + 0.72) {
        if (
          canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) &&
          isInsideOwnBox(gk.team, ball.x, ball.z, half, ball.radius) &&
          gk.cooldown <= 0
        ) {
          executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
          return;
        }

        const dz = predZ - gk.z;
        const absDz = Math.abs(dz);
        const planeDz = planePredZPerceived - gk.z;
        const absPlaneDz = Math.abs(planeDz);

        // During brief human reaction delay, avoid instant machine-like dive commitment (physical contact above still applies)
        if (shotRead.delayLeft > 0) {
          const preVz = clamp(dz * 1.4, -1.25, 1.25);
          gk.vx *= Math.pow(0.25, dt);
          gk.vz += (preVz - gk.vz) * (1 - Math.exp(-6 * dt));
          gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
          gk.animState = 'gkReady';
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 7.5 * dt);
          gk.lastActionLabel = shotRead.wrongFooted
            ? 'GK bị lệch trụ, phản xạ chậm một nhịp!'
            : 'GK đang nhận diện quỹ đạo cú sút!';
          return;
        }

        const spinShiftZ = intercept.predZ - intercept.straightPredZ;
        const standingArmReach = 0.66 * clamp(config.gkAI.handReachMeters / 0.80, 0.80, 1.32);
        const footStepSpeed = isLongRangeShot ? 5.25 : 4.95;
        const lateralMoveNeeded = Math.max(0, absDz - 0.36);
        const footMoveTime = 0.08 + lateralMoveNeeded / footStepSpeed;
        const isSharpCurve = Math.abs(ball.spinY) >= 1.25 && Math.abs(spinShiftZ) > 0.16;
        const isStraightOverhead = absPlaneDz <= 0.56 && planePredYPerceived > 1.56 * gk.heightScale;
        const isStraightCatchable = absPlaneDz <= standingArmReach && planePredYPerceived <= 1.60 * gk.heightScale;
        const reachableOnFoot =
          isStraightCatchable ||
          (predY <= 1.56 * gk.heightScale &&
            planePredYPerceived <= 1.60 * gk.heightScale &&
            (absDz <= standingArmReach ||
              (!isSharpCurve &&
                absPlaneDz <= standingArmReach + 0.95 &&
                footMoveTime <= timeToPlane * 0.88 &&
                ballSpeed < 15.2)));
        const isCurvingOutOfReach = isSharpCurve && !reachableOnFoot && !isStraightOverhead;
        const isOutOfReachCornerOrHigh =
          !reachableOnFoot &&
          !isStraightOverhead &&
          (absPlaneDz > 0.54 || isCurvingOutOfReach || planePredYPerceived > 1.60 * gk.heightScale);

        // Realistic human reflex limits: screened surprise shots or extreme close-range rockets (>18.5 m/s) beat dive reaction
        if (((isCloseRocketShot && ballSpeed >= 18.5) || isSurpriseScreenedShot) && planePred.timeToPlane < 0.21 && absPlaneDz > 0.62) {
          const lateFrac = clamp((planePred.timeToPlane - 0.06) / 0.16, 0.16, 0.50);
          const lateVz = clamp(planeDz * 2.4 * lateFrac, -2.2, 2.2);
          gk.vx = 0;
          gk.vz = lateVz;
          gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
          gk.animState = 'gkReady';
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 6.2 * dt);
          gk.lastActionLabel = isSurpriseScreenedShot
            ? 'Bóng bất ngờ bị che tầm nhìn — GK phản xạ không kịp!'
            : 'Sút quá nhanh & hiểm — GK phản xạ không kịp!';
          return;
        }

        // Overhead jump parry ONLY when genuinely above standing arm reach at GK plane & already airborne (never on low turf bounce!)
        if (
          ball.y >= 0.72 &&
          planePred.predY > 1.56 * gk.heightScale &&
          planePredYPerceived > 1.60 * gk.heightScale &&
          (ballSpeed >= 8.2 || planePredYPerceived > 1.72) &&
          absPlaneDz <= 0.56 &&
          planePred.timeToPlane <= 0.34 &&
          gk.actionTimer <= 0 &&
          gk.diveCooldown <= 0
        ) {
          gk.animState = 'gkJumpParry';
          gk.gkDiveTargetY = clamp(planePredYPerceived, 1.55, GOAL_HEIGHT + 0.18);
          gk.vy = clamp(3.35 + (planePredYPerceived - 1.52) * 1.45, 3.35, 4.45);
          gk.y = Math.max(gk.y, 0.06);
          gk.vz = clamp(planeDz * 3.2, -2.6, 2.6);
          gk.vx = dir * 0.08;
          gk.actionDuration = 0.68;
          gk.actionTimer = 0.68;
          gk.diveCooldown = 2.00;
          delete gk.gkShotRead;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 11.2 * dt);
          gk.lastActionLabel = 'GK bật nhảy cao đẩy bóng bổng qua xà!';
          return;
        }

        // Priority diving when shot is genuinely out of foot reach; dive against GK-plane crossing when early intercept is far ahead
        const usePlaneForDive = intercept.usingEarlierIntercept && Math.abs(predX - gk.x) > 0.55;
        const diveTime = usePlaneForDive ? planePred.timeToPlane : timeToPlane;
        const divePredZ = usePlaneForDive ? planePredZPerceived : predZ;
        const divePredY = usePlaneForDive ? planePredYPerceived : predY;
        const diveDz = divePredZ - gk.z;
        const diveAbsDz = Math.abs(diveDz);

        const isTopACorner = divePredY > 1.50 && Math.abs(divePredZ) > GOAL_WIDTH * 0.29;
        const baseDiveWindow =
          Math.abs(ball.spinY) >= 0.95
            ? clamp(0.28 + diveAbsDz * 0.13, 0.33, 0.50)
            : clamp(0.23 + diveAbsDz * 0.12, 0.29, 0.45);
        const diveWindow =
          baseDiveWindow *
          (isTopACorner && ballSpeed >= 14.5 ? 0.93 : 1.0) *
          clamp(1 + highDangerBias * 0.42, 0.88, 1.12);
        const shouldDiveNow =
          isOutOfReachCornerOrHigh &&
          diveAbsDz > 0.54 &&
          diveTime <= diveWindow &&
          gk.actionTimer <= 0 &&
          gk.diveCooldown <= 0;

        if (shouldDiveNow) {
          const diveDirZ = diveAbsDz > 0.14 ? diveDz : spinShiftZ !== 0 ? spinShiftZ : divePredZ >= 0 ? 1 : -1;
          const isLeftRelativeToGK = (dir === 1 && diveDirZ < 0) || (dir === -1 && diveDirZ > 0);
          const diveChoice = selectGKDiveAnimState(isLeftRelativeToGK, divePredY);
          gk.animState = diveChoice.animState;
          gk.gkDiveTargetY = clamp(divePredY, 0.20, GOAL_HEIGHT + 0.45);
          if (diveChoice.elevTier === 4) {
            gk.vy = clamp(3.35 + (divePredY - 1.52) * 1.25, 3.35, 4.35);
            gk.y = Math.max(gk.y, 0.06);
          } else if (diveChoice.elevTier === 3) {
            gk.vy = clamp(2.45 + (divePredY - 1.22) * 1.0, 2.45, 2.95);
            gk.y = Math.max(gk.y, 0.05);
          } else if (diveChoice.elevTier === 2) {
            gk.vy = clamp(1.65 + (divePredY - 0.80) * 0.75, 1.65, 2.15);
            gk.y = Math.max(gk.y, 0.04);
          } else if (diveChoice.elevTier === 1) {
            gk.vy = 1.05;
            gk.y = Math.max(gk.y, 0.03);
          }
          // Preserve slow airborne glide + gentle turf push-up recovery (1.14s total)
          gk.actionDuration = 1.14;
          gk.actionTimer = 1.14;
          gk.diveCooldown = 2.05;
          const wasWrongFooted = shotRead.wrongFooted;
          delete gk.gkShotRead;
          gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
          gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.2 * dt);
          const farBonus = isFarOutsideBoxLongShot ? 1.05 : 1.0;
          const wrongFootMult = wasWrongFooted ? 0.84 : 1.0;
          const rocketCap = (isTopACorner ? 5.15 : isCloseRocketShot ? 5.45 : 5.75) * wrongFootMult;
          const minLatSpeed = clamp((diveAbsDz - 0.30) * 2.2, 0.85, 2.35);
          const requiredLateralSpeed = (Math.max(0.25, diveAbsDz - 0.30) / Math.max(0.24, diveTime)) * farBonus;
          gk.vz = Math.sign(diveDirZ) * clamp(requiredLateralSpeed, minLatSpeed, rocketCap);
          gk.vx = dir * clamp(0.18 + diveAbsDz * 0.14, 0.18, 0.45);
          gk.lastActionLabel = gkVision.screened
            ? 'GK bị che tầm nhìn, bay người muộn!'
            : wasWrongFooted
              ? 'GK bị lệch trụ, cố rướn người bay cản phá!'
              : isCurvingOutOfReach
                ? 'Bóng xoáy xa tầm — GK bay người cản phá!'
                : diveChoice.label;
          return;
        }

        // Reachable on foot, straight overhead wait, or intercepting early/mid point along curving flight
        const farReflexMult = isFarOutsideBoxLongShot ? 1.07 : 1.0;
        const stepSpeedCap = (hasNotableSpin ? 5.35 : isLongRangeShot ? 5.15 : 4.90) * farReflexMult;
        const stepVxCap = hasNotableSpin ? 3.2 : 2.2;
        const trackPlaneDirectly = isStraightOverhead || isStraightCatchable;
        const stepVx = !trackPlaneDirectly && intercept.usingEarlierIntercept
          ? clamp((predX - gk.x) * (hasNotableSpin ? 4.0 : 3.2), -stepVxCap, stepVxCap)
          : 0;
        const stepTargetDz = trackPlaneDirectly ? planeDz : dz;
        const stepVz = clamp(stepTargetDz * (hasNotableSpin ? 6.8 : isLongRangeShot ? 6.2 : 5.8) * farReflexMult, -stepSpeedCap, stepSpeedCap);
        gk.vx = stepVx;
        gk.vz = stepVz;
        gk.x = clamp(gk.x + gk.vx * dt, minBoxX, maxBoxX);
        gk.z = clamp(gk.z + gk.vz * dt, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
        gk.animState = Math.hypot(stepVx, stepVz) > 0.42 ? 'run' : 'gkReady';
        gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
        gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 10.5 * farReflexMult * dt);
        gk.lastActionLabel =
          hasNotableSpin && reachableOnFoot
            ? 'GK đọc quỹ đạo xoáy di chuyển tới điểm dễ bắt ôm gọn bóng!'
            : intercept.usingEarlierIntercept && reachableOnFoot
              ? 'GK bước lên đón điểm dễ bắt trên quỹ đạo bóng!'
              : isCurvingOutOfReach
                ? 'GK đọc quỹ đạo xoáy chuẩn bị bay người!'
                : reachableOnFoot
                  ? 'Bóng trong tầm chân — GK di chuyển đón bắt gọn!'
                  : predY > 1.42 && ballSpeed >= 9.0
                    ? 'GK canh điểm rơi chuẩn bị bay xéo góc cao!'
                    : isFarOutsideBoxLongShot
                      ? 'GK phản xạ sút xa chuẩn bị cản phá!'
                      : 'GK bước đón bắt gọn bóng!';
        return;
      }
    }
  } else if (gk.gkShotRead) {
    delete gk.gkShotRead;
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
    } else if (cb && mf && enemyCarrier && !gkStranded && (enemyCarrier.x - ownGoalX) * dir < 14.5) {
      const sideThreat = threats.find(
        (t) =>
          t.id !== enemyCarrier.id &&
          ((enemyCarrier.z >= 0 && t.z < 0.25) ||
            (enemyCarrier.z < 0 && t.z > -0.25) ||
            Math.abs(t.z - enemyCarrier.z) >= 2.2) &&
          (t.x - ownGoalX) * dir < 14.5
      );
      const cbLockedTightOnCarrier = Boolean(
        dist2D(cb.x, cb.z, enemyCarrier.x, enemyCarrier.z) <= 2.35 &&
          (!sideThreat || dist2D(cb.x, cb.z, enemyCarrier.x, enemyCarrier.z) < dist2D(cb.x, cb.z, sideThreat.x, sideThreat.z))
      );
      if (sideThreat && !cbLockedTightOnCarrier) {
        // GK guards carrier's side while ordering CB to clamp the exposed wing/side threat and MF to harry the ball-carrier
        const gxCB = ownGoalX - sideThreat.x;
        const gzCB = 0 - sideThreat.z;
        const gLenCB = Math.max(0.1, Math.hypot(gxCB, gzCB));
        const cbMarkX = clampFromOwn(dir, sideThreat.x + (gxCB / gLenCB) * 1.05, 2.2, 14.0);
        const cbMarkZ = clamp(sideThreat.z + (gzCB / gLenCB) * 1.05, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
        const sideWord = sideThreat.z < 0 ? 'trái' : 'phải';
        cb.markingTargetId = sideThreat.id;
        cb.hasGKCommand = {
          targetX: cbMarkX,
          targetZ: cbMarkZ,
          ttl: 0.35,
        };
        cb.lastActionLabel = `CB kèm sát #${sideThreat.number} bên ${sideWord} theo lệnh GK!`;

        const gxMF = ownGoalX - enemyCarrier.x;
        const gzMF = 0 - enemyCarrier.z;
        const gLenMF = Math.max(0.1, Math.hypot(gxMF, gzMF));
        const carrierFoot = evaluateEnemyBodyAndFootThreat(enemyCarrier, ownGoalX, dir);
        const mfMarkX = clampFromOwn(dir, enemyCarrier.x + (gxMF / gLenMF) * 0.92 + carrierFoot.strongFootShadeX * 0.65, 3.6, 15.0);
        const mfMarkZ = clamp(enemyCarrier.z + (gzMF / gLenMF) * 0.92 + carrierFoot.strongFootShadeZ * 0.65, -HALF_W + 1.2, HALF_W - 1.2);
        mf.markingTargetId = enemyCarrier.id;
        mf.hasGKCommand = {
          targetX: mfMarkX,
          targetZ: mfMarkZ,
          ttl: 0.35,
        };
        mf.lastActionLabel = `MF bám sát làm khó người giữ bóng #${enemyCarrier.number} theo lệnh GK!`;
      } else {
        cb.hasGKCommand = null;
      }
    } else if (cb) {
      cb.hasGKCommand = null;
    }

    if (mf && !(enemyCarrier && !gkStranded && cb?.hasGKCommand && cb.markingTargetId && mf.markingTargetId === enemyCarrier.id && mf.hasGKCommand)) {
      if (isCB1v2 && secondaryThreat) {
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
      } else {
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
      (enemyCarrier.x - ownGoalX) * dir <= BOX_DEPTH + 0.15 &&
      Math.abs(enemyCarrier.z) <= BOX_WIDTH * 0.52
  );
  const carrierBallDist = enemyCarrier ? dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) : 99;
  const hasDefenderScreeningCarrier = Boolean(
    enemyCarrier &&
      [cb, mf].some((mate) => {
        if (!mate || mate.isEjected || mate.stumbleTimer > 0) return false;
        const goalSide = (mate.x - ownGoalX) * dir <= (enemyCarrier.x - ownGoalX) * dir + 0.55;
        if (!goalSide) return false;
        const seg = pointToSegmentDist(mate.x, mate.z, enemyCarrier.x, enemyCarrier.z, ownGoalX, 0);
        return dist2D(mate.x, mate.z, enemyCarrier.x, enemyCarrier.z) <= 2.35 && seg.dist <= 1.25;
      })
  );
  const enemiesFor1v2 = players.filter((e) => e.team !== gk.team && e.role !== 'GK' && !e.isEjected && e.stumbleTimer <= 0);
  const threatsFor1v2 = rankDefensiveThreats(enemiesFor1v2, ownGoalX, dir);
  const deepDanger1v2Count = threatsFor1v2.filter(
    (t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.5 || (t.x - ownGoalX) * dir < 16.5
  ).length;
  const farPostThreat1v2 = enemyCarrier
    ? threatsFor1v2.find(
        (t) => t.id !== enemyCarrier.id && (dist2D(t.x, t.z, ownGoalX, 0) < 18.0 || (t.x - ownGoalX) * dir < 17.5)
      )
    : undefined;
  const mfCoveredSecond1v2 = Boolean(
    mf && !mf.isEjected && mf.stumbleTimer <= 0 && farPostThreat1v2 && dist2D(mf.x, mf.z, farPostThreat1v2.x, farPostThreat1v2.z) <= 3.1
  );
  const fwCoveredSecond1v2 = Boolean(
    farPostThreat1v2 &&
      players.some(
        (m) =>
          m.team === gk.team &&
          !m.isEjected &&
          (m.role === 'FW_L' || m.role === 'FW_R') &&
          dist2D(m.x, m.z, farPostThreat1v2.x, farPostThreat1v2.z) <= 3.1
      )
  );
  const mfBehindBall1v2 = Boolean(
    mf && !mf.isEjected && (mf.x - ownGoalX) * dir <= (ball.x - ownGoalX) * dir + 1.2
  );
  const gkWatchFarPost1v2 = Boolean(
    enemyCarrier &&
      farPostThreat1v2 &&
      deepDanger1v2Count >= 2 &&
      !mfCoveredSecond1v2 &&
      !fwCoveredSecond1v2 &&
      !mfBehindBall1v2
  );
  const cbGoalSideOfCarrier = Boolean(
    cb &&
      !cb.isEjected &&
      enemyCarrier &&
      (cb.x - ownGoalX) * dir <= (enemyCarrier.x - ownGoalX) * dir + 0.85
  );
  const rushAggressionBias = clamp(gkNotes?.getGKNote('CLOSE_1V1')?.rushAggressionBias ?? 0, -0.95, 1.15);
  const effectiveRushTrigger = clamp(config.gkAI.rush1v1TriggerDist + rushAggressionBias, 4.5, 13.5);
  const attackerBreakaway = Boolean(
    enemyCarrier &&
      !hasDefenderScreeningCarrier &&
      !(gkWatchFarPost1v2 && cbGoalSideOfCarrier) &&
      carrierBallDist < 2.25 &&
      (carrierInsideBoxLine || ballInOwnBox) &&
      (!cb || (enemyCarrier.x - cb.x) * dir < 0.35) &&
      dist2D(ball.x, ball.z, ownGoalX, 0) < Math.min(effectiveRushTrigger, BOX_DEPTH + 0.35)
  );
  // Strict outer penalty box rule: GK only advances high to close angle once attacker enters inside the outer box line
  const enemyFWThreatClose = Boolean(
    !attackerBreakaway &&
      enemyCarrier &&
      carrierInsideBoxLine &&
      carrierBallDist < 3.4
  );

  const teamHasBall = gk.team === 'home' ? poss.homeHasBall : poss.awayHasBall;
  const enemiesAll = players.filter((e) => e.team !== gk.team && !e.isEjected && e.stumbleTimer <= 0);
  const nearestEnemyToBallDist = enemiesAll.reduce(
    (bestD, e) => Math.min(bestD, dist2D(e.x, e.z, ball.x, ball.z)),
    99
  );
  const gkDistToBall = dist2D(gk.x, gk.z, ball.x, ball.z);

  const isFriendlyBackPass = Boolean(
    !ball.inGKHandsId &&
      ball.lastTouchTeam === gk.team &&
      ball.lastTouchPlayerId &&
      ball.lastTouchPlayerId !== gk.id &&
      (ball.x - ownGoalX) * dir < BOX_DEPTH + 6.5 &&
      ball.vx * dir <= 0.65
  );
  const nearestOppOutfield = enemiesAll
    .filter((e) => e.role !== 'GK')
    .sort((a, c) => dist2D(a.x, a.z, ball.x, ball.z) - dist2D(c.x, c.z, ball.x, ball.z))[0];
  const backPassMeetT = clamp(gkDistToBall / (5.45 + Math.max(0, -ball.vx * dir)), 0.08, 0.72);
  const backPassMeetX = clamp(ball.x + ball.vx * backPassMeetT, minBoxX, maxBoxX);
  const backPassMeetZ = clamp(ball.z + ball.vz * backPassMeetT, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
  const gkTimeToBackPassMeet = Math.max(0, (dist2D(gk.x, gk.z, backPassMeetX, backPassMeetZ) - 0.55) / 5.45);
  const oppTimeToBackPassMeet = nearestOppOutfield
    ? Math.max(0, (dist2D(nearestOppOutfield.x, nearestOppOutfield.z, backPassMeetX, backPassMeetZ) - 0.55) / 4.65)
    : 99;
  const isSlowBackPassInBox = Boolean(isFriendlyBackPass && ballInOwnBox && ballSpeed < 7.5 && ball.y <= 1.35);
  // Replace passive wait-on-line: sprint immediately to meet & hug slow in-box back-pass whenever GK safely arrives first
  const canSafelyRushAndHugBackPass = Boolean(
    isSlowBackPassInBox && (gkTimeToBackPassMeet <= oppTimeToBackPassMeet + 0.14 || gkDistToBall <= 2.35)
  );
  const threateningBackPassOpps = isFriendlyBackPass
    ? enemiesAll.filter(
        (e) =>
          e.role !== 'GK' &&
          (dist2D(e.x, e.z, ball.x, ball.z) < 7.2 || (e.x - ownGoalX) * dir < BOX_DEPTH + 4.8)
      )
    : [];
  const backPassSoloOpp = threateningBackPassOpps.length === 1 ? threateningBackPassOpps[0] : null;
  const backPassOneOppSmotherDive = Boolean(
    isFriendlyBackPass &&
      backPassSoloOpp &&
      ballInOwnBox &&
      gkDistToBall <= 2.45 &&
      dist2D(backPassSoloOpp.x, backPassSoloOpp.z, ball.x, ball.z) <= 2.45 &&
      gk.diveCooldown <= 0 &&
      ball.y <= 0.95
  );
  const backPassTwoOppHold = Boolean(
    isFriendlyBackPass && !canSafelyRushAndHugBackPass && threateningBackPassOpps.length >= 2
  );
  const backPassOneOppStalk = Boolean(
    isFriendlyBackPass &&
      !canSafelyRushAndHugBackPass &&
      backPassSoloOpp &&
      !backPassOneOppSmotherDive &&
      threateningBackPassOpps.length === 1
  );
  const slowBackPassAdvance = Boolean(
    isFriendlyBackPass &&
      !canSafelyRushAndHugBackPass &&
      !backPassTwoOppHold &&
      !backPassOneOppStalk &&
      nearestEnemyToBallDist > gkDistToBall + 0.85 &&
      nearestEnemyToBallDist >= 3.0
  );

  if (enemyFWThreatClose && cb && mf && config.gkAI.allowCbCommand && !cb.hasGKCommand) {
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

  let targetX: number;
  let targetZ: number;
  let gkSetPositionBrake = false;

  if (backPassOneOppSmotherDive && backPassSoloOpp) {
    targetX = clamp(ball.x + ball.vx * 0.12, minBoxX, maxBoxX);
    targetZ = clamp(ball.z + ball.vz * 0.12, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
    if (gkDistToBall <= 1.28 && ballInOwnBox && gk.cooldown <= 0) {
      // Lunge forward-sideways with extended straight arms & curved body ("lăn xả ôm gọn bóng")
      const diveSideZ = ball.z - gk.z;
      const isLeftRelativeToGK = (dir === 1 && diveSideZ < 0) || (dir === -1 && diveSideZ >= 0);
      gk.animState = isLeftRelativeToGK ? 'gkDiveLeftLow' : 'gkDiveRightLow';
      gk.actionDuration = 0.72;
      gk.actionTimer = 0.72;
      gk.diveCooldown = 2.20;
      gk.cooldown = 0.50;
      ball.inGKHandsId = gk.id;
      ball.gkHoldTimer = 0;
      ball.passTargetId = null;
      ball.passProtectTimer = 0;
      ball.isFootPass = false;
      ball.lastTouchTeam = gk.team;
      ball.lastTouchPlayerId = gk.id;
      hooks.onShotTouchedByGK(gk.team, true);
      hooks.onGKInterceptedBall(gk);
      hooks.playSaveSound();
      gk.lastActionLabel = '1v1 bóng chuyền về — GK lao nhanh lăn xả hai tay thẳng ôm gọn bóng!';
      hooks.setFocusSummary(`${gk.team === 'home' ? 'GK Xanh' : 'GK Đỏ'} lao nhanh lăn xả ôm gọn bóng 1v1!`);
      return;
    }
    gk.lastActionLabel = '1v1 bóng chuyền về — GK lao nhanh vào tầm lăn xả ôm bóng!';
  } else if (canSafelyRushAndHugBackPass && !ball.inGKHandsId) {
    targetX = backPassMeetX;
    targetZ = backPassMeetZ;
    gk.lastActionLabel = 'Đồng đội chuyền về chậm — GK chạy nhanh lên ôm gọn bóng!';
    if (gkDistToBall <= 1.18 && ballInOwnBox && gk.cooldown <= 0 && ball.y <= 1.65 * gk.heightScale) {
      executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
      return;
    }
  } else if (backPassTwoOppHold) {
    // 2 attackers threatening back-pass: do NOT rush out recklessly — hold compact blocking depth & angle
    const holdRayDx = Math.max(1.2, (ball.x - ownGoalX) * dir);
    const holdRayDist = Math.hypot(holdRayDx, ball.z);
    targetX = clamp(ownGoalX + dir * clamp(holdRayDist * 0.34, 1.35, 2.65), minBoxX, maxBoxX);
    targetZ = clamp((ball.z / Math.max(0.5, holdRayDist)) * 1.95, -GOAL_WIDTH * 0.45, GOAL_WIDTH * 0.45);
    gk.lastActionLabel = '2 đối thủ áp sát bóng chuyền về — GK giữ khoảng cách cản phá!';
  } else if (backPassOneOppStalk && backPassSoloOpp) {
    // Opponent outside smother dive reach: stalk/close shooting lane & read 1v1 foot/stance angle
    const sDx = backPassSoloOpp.x - ownGoalX;
    const sDz = backPassSoloOpp.z;
    const sLen = Math.max(0.5, Math.hypot(sDx, sDz));
    const stalkGap = clamp(sLen - 1.95, 1.55, BOX_DEPTH - 0.55);
    const sLookDx = Math.sin(backPassSoloOpp.yaw);
    const sLookDz = Math.cos(backPassSoloOpp.yaw);
    let stalkBiasZ = 0;
    if (sLookDx * dir < -0.15) {
      const tGoal = Math.abs(ownGoalX - backPassSoloOpp.x) / Math.max(0.2, Math.abs(sLookDx));
      const aimZ = clamp(backPassSoloOpp.z + sLookDz * clamp(tGoal, 0, 10), -GOAL_WIDTH * 0.45, GOAL_WIDTH * 0.45);
      stalkBiasZ = (aimZ - (sDz / sLen) * stalkGap) * 0.28;
    }
    targetX = clamp(ownGoalX + (sDx / sLen) * stalkGap, minBoxX, maxBoxX);
    targetZ = clamp((sDz / sLen) * stalkGap + stalkBiasZ, -GOAL_WIDTH * 0.46, GOAL_WIDTH * 0.46);
    gk.lastActionLabel = 'Đối thủ ở xa tầm trượt — GK áp sát chặn lối sút & đoán hướng 1v1!';
  } else if (slowBackPassAdvance && !ball.inGKHandsId) {
    targetX = clampFromOwn(dir, ball.x + ball.vx * 0.20, 0.65, BOX_DEPTH + 2.2);
    targetZ = clamp(ball.z + ball.vz * 0.20, -BOX_WIDTH * 0.48, BOX_WIDTH * 0.48);
    gk.lastActionLabel = 'Đồng đội chuyền về — GK chủ động chạy lên đón bóng rút ngắn thời gian!';
    if (dist2D(gk.x, gk.z, ball.x, ball.z) < 1.10 && gk.cooldown <= 0) {
      if (ballInOwnBox) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }
      // Outside own box: must use feet (gkPunt)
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
        gk.lastActionLabel = `GK dâng đón bóng chuyền về ngoài vòng cấm — chuyền chân cho #${plan.target.number}!`;
      } else {
        const clearX = dir * 4.5;
        const clearZ = clamp(ball.z >= 0 ? 4.5 : -4.5, -HALF_W + 2.0, HALF_W - 2.0);
        const dClr = Math.max(4.0, dist2D(ball.x, ball.z, clearX, clearZ));
        const { neededVy, horizSpeed } = computeBallisticPassSpeed(config.physics.gravity, Math.max(0.2, ball.y), dClr, 3.8, 0.92, 9.6, 15.2);
        hooks.kickBall(gk, clearX, clearZ, horizSpeed, neededVy, 'gkPunt', 0);
        hooks.onGKInterceptedBall(gk);
        gk.lastActionLabel = 'GK dâng đón sớm phá bóng bằng chân lên thoáng!';
      }
      return;
    }
  } else if (attackerBreakaway && enemyCarrier && !ball.inGKHandsId) {
    // Open 1v1 inside outer box: stalk along true angular bisector at optimal 1.9-2.3m gap, brake into set position on shot windup,
    // and drop into gkSpread1v1 / smother on heavy touch or close proximity
    const armSpanBuffer = clamp(config.gkAI.handReachMeters * 0.86, 0.68, 0.82);
    const maxNearPostZ = Math.max(0.45, GOAL_WIDTH * 0.5 - armSpanBuffer);
    const cDx = enemyCarrier.x - ownGoalX;
    const cDz = enemyCarrier.z;
    const cDist = Math.max(0.5, Math.hypot(cDx, cDz));
    const heavyTouch = carrierBallDist >= 1.15 && ballInOwnBox && gkDistToBall < carrierBallDist + 0.55;
    if (heavyTouch) {
      targetX = clamp(ball.x + ball.vx * 0.08, minBoxX, maxBoxX);
      targetZ = clamp(ball.z + ball.vz * 0.08, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
      gk.lastActionLabel = 'FW đẩy bóng dài — GK 1v1 lao ập ôm gọn!';
      if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && gk.cooldown <= 0) {
        executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
        return;
      }
    } else {
      const stalkDepth = clamp(cDist - 2.05, 1.35, BOX_DEPTH - 0.55);
      const vLX = ownGoalX - enemyCarrier.x;
      const vLZ = -GOAL_WIDTH * 0.48 - enemyCarrier.z;
      const lenL = Math.max(0.2, Math.hypot(vLX, vLZ));
      const vRX = ownGoalX - enemyCarrier.x;
      const vRZ = GOAL_WIDTH * 0.48 - enemyCarrier.z;
      const lenR = Math.max(0.2, Math.hypot(vRX, vRZ));
      const biDx = vLX / lenL + vRX / lenR;
      const biDz = vLZ / lenL + vRZ / lenR;
      targetX = clamp(ownGoalX + dir * stalkDepth, minBoxX, maxBoxX);
      const biScale = Math.abs(biDx) > 0.08 ? (targetX - enemyCarrier.x) / biDx : 0;
      const bisectorZ =
        biScale > 0 && Math.abs(biDx) > 0.08
          ? enemyCarrier.z + biDz * biScale
          : (cDz / cDist) * stalkDepth;
      const isWide1v1 = Math.abs(enemyCarrier.z) > GOAL_WIDTH * 0.45;
      const nearGuardZ = Math.sign(enemyCarrier.z || 1) * maxNearPostZ;
      targetZ = clamp(isWide1v1 ? bisectorZ * 0.58 + nearGuardZ * 0.42 : bisectorZ, -maxNearPostZ, maxNearPostZ);

      const gkToCarrier = dist2D(gk.x, gk.z, enemyCarrier.x, enemyCarrier.z);
      const carrierFacingGoal = Math.sin(enemyCarrier.yaw) * dir < -0.55;
      const carrierCharging = ((gk.x - enemyCarrier.x) * enemyCarrier.vx + (gk.z - enemyCarrier.z) * enemyCarrier.vz) / Math.max(0.3, gkToCarrier) > 1.6;
      const spreadRange = carrierCharging ? 1.95 : 1.65;
      const nearStalkSlot = dist2D(gk.x, gk.z, targetX, targetZ) <= 0.55;
      if (
        enemyCarrier.animState === 'shoot' ||
        (carrierFacingGoal && carrierBallDist < 0.80 && gkToCarrier >= spreadRange && gkToCarrier <= 3.1 && nearStalkSlot)
      ) {
        gkSetPositionBrake = true;
      }

      if (gkToCarrier <= spreadRange || dist2D(gk.x, gk.z, ball.x, ball.z) < 1.55) {
        gk.animState = 'gkSpread1v1';
        gk.lastActionLabel = 'GK 1v1 dâng khép góc trong vạch vôi!';
        if (canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && ballInOwnBox && gk.cooldown <= 0) {
          executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
          return;
        }
      } else if (gkSetPositionBrake) {
        gk.lastActionLabel = 'GK 1v1 dâng khép góc — phanh giữ trụ thấp sẵn sàng phản xạ!';
      } else {
        gk.lastActionLabel = 'Đối thủ 1v1 — GK áp sát giữ khoảng cách & khép góc!';
      }
    }
  } else if (
    gkWatchFarPost1v2 &&
    enemyCarrier &&
    farPostThreat1v2 &&
    !ball.inGKHandsId &&
    (!carrierInsideBoxLine || hasDefenderScreeningCarrier || cbGoalSideOfCarrier)
  ) {
    // 1v2 counter with MF not back yet: GK avoids reckless rush, steps slightly up maintaining shot-reaction margin,
    // and watches the 2nd (cột 2) FW lane to intercept any square pass immediately
    const armSpanBuffer = clamp(config.gkAI.handReachMeters * 0.90, 0.72, 0.86);
    const maxNearPostZ = Math.max(0.45, GOAL_WIDTH * 0.5 - armSpanBuffer);
    const carrierDistFromOwn = Math.max(2.5, dist2D(enemyCarrier.x, enemyCarrier.z, ownGoalX, 0));
    const splitDepth = clamp(Math.min(carrierDistFromOwn * 0.34, carrierDistFromOwn - 3.6), 1.95, 2.75);
    targetX = clamp(ownGoalX + dir * splitDepth, minBoxX, maxBoxX);

    const vLX = ownGoalX - enemyCarrier.x;
    const vLZ = -GOAL_WIDTH * 0.48 - enemyCarrier.z;
    const lenL = Math.max(0.2, Math.hypot(vLX, vLZ));
    const vRX = ownGoalX - enemyCarrier.x;
    const vRZ = GOAL_WIDTH * 0.48 - enemyCarrier.z;
    const lenR = Math.max(0.2, Math.hypot(vRX, vRZ));
    const biDx = vLX / lenL + vRX / lenR;
    const biDz = vLZ / lenL + vRZ / lenR;
    const biScale = Math.abs(biDx) > 0.08 ? (-splitDepth * dir) / biDx : 0;
    const carrierBisectorZ =
      biScale > 0 && Math.abs(biDx) > 0.08
        ? enemyCarrier.z + biDz * biScale
        : (enemyCarrier.z / carrierDistFromOwn) * splitDepth;
    const farPostLaneZ = clamp(farPostThreat1v2.z * 0.78, -maxNearPostZ, maxNearPostZ);
    targetZ = clamp(carrierBisectorZ * 0.64 + farPostLaneZ * 0.36, -maxNearPostZ, maxNearPostZ);
    if (enemyCarrier.animState === 'shoot' && dist2D(gk.x, gk.z, targetX, targetZ) <= 0.55) {
      gkSetPositionBrake = true;
    }
    gk.lastActionLabel = '1v2 MF chưa về kịp — GK dâng nhẹ giữ cự ly sẵn bắt cột 2!';
  } else if (enemyFWThreatClose && enemyCarrier && !ball.inGKHandsId) {
    // Opponent entered outer box line: close angle gently (stay compact when a defender is actively screening carrier)
    const armSpanBuffer = clamp(config.gkAI.handReachMeters * 0.90, 0.72, 0.86);
    const maxNearPostZ = Math.max(0.45, GOAL_WIDTH * 0.5 - armSpanBuffer);
    const rayDx = enemyCarrier.x - ownGoalX;
    const rayDz = enemyCarrier.z;
    const rayLen = Math.max(0.5, Math.hypot(rayDx, rayDz));
    const desiredClosingGap = hasDefenderScreeningCarrier
      ? clamp(rayLen * 0.34, 1.45, 2.25)
      : clamp(rayLen - 2.05, 1.55, BOX_DEPTH - 0.55);
    const lookDx = Math.sin(enemyCarrier.yaw);
    const lookDz = Math.cos(enemyCarrier.yaw);
    let stanceBiasZ = 0;
    if (lookDx * dir < -0.15) {
      const tGoal = Math.abs(ownGoalX - enemyCarrier.x) / Math.max(0.2, Math.abs(lookDx));
      const aimAtGoalZ = clamp(enemyCarrier.z + lookDz * clamp(tGoal, 0, 10), -maxNearPostZ, maxNearPostZ);
      stanceBiasZ = (aimAtGoalZ - (rayDz / rayLen) * desiredClosingGap) * 0.25;
    }
    targetX = clamp(ownGoalX + (rayDx / rayLen) * desiredClosingGap, minBoxX, maxBoxX);
    let closeZ = (rayDz / rayLen) * desiredClosingGap + stanceBiasZ;
    if (Math.abs(enemyCarrier.z) > GOAL_WIDTH * 0.45) {
      const nearSign = Math.sign(enemyCarrier.z);
      const nearGuardZ = nearSign * maxNearPostZ;
      const tDepth = clamp(desiredClosingGap / Math.max(1.2, Math.abs(rayDx)), 0, 1);
      const nearLineZ = clamp(nearGuardZ + (enemyCarrier.z - nearGuardZ) * tDepth * 0.55, -maxNearPostZ, maxNearPostZ);
      closeZ = closeZ * 0.48 + nearLineZ * 0.52;
    }
    targetZ = clamp(closeZ, -maxNearPostZ, maxNearPostZ);
    const gkToCarrier = dist2D(gk.x, gk.z, enemyCarrier.x, enemyCarrier.z);
    if (!hasDefenderScreeningCarrier && gkToCarrier <= 2.15) {
      gk.animState = 'gkSpread1v1';
    } else if (
      enemyCarrier.animState === 'shoot' ||
      (lookDx * dir < -0.55 && carrierBallDist < 0.80 && dist2D(gk.x, gk.z, targetX, targetZ) <= 0.50)
    ) {
      gkSetPositionBrake = true;
    }
    gk.lastActionLabel = hasDefenderScreeningCarrier
      ? 'Có hậu vệ kèm — GK giữ cự ly gọn khép góc & canh cột hai!'
      : Math.abs(enemyCarrier.z) > GOAL_WIDTH * 0.45
        ? 'Đối thủ góc biên — GK dâng nhẹ khép góc cách cột 1 sải tay!'
        : 'Đối thủ vào vạch vôi ngoài — GK áp sát khép góc theo hướng đứng!';
  } else if (ballInOwnBox && !ball.inGKHandsId && (!enemyCarrier || dist2D(gk.x, gk.z, ball.x, ball.z) < dist2D(enemyCarrier.x, enemyCarrier.z, ball.x, ball.z) + 0.6)) {
    targetX = clamp(ball.x, minBoxX, maxBoxX);
    targetZ = clamp(ball.z, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);
    gk.lastActionLabel = 'GK ra bắt gọn bóng trong vạch cấm';
  } else {
    // Balanced off-line GK stance (compact ~1.40-2.05m when distant to avoid cheap lobs/arcing goals),
    // subtle advance as carrier nears, true Ball-Line bisector, and ~1 arm-span safety buffer inside near post!
    const narrow = config.gkAI.angleNarrowStrength;
    const armSpanBuffer = clamp(config.gkAI.handReachMeters * 0.90, 0.72, 0.86);
    const maxNearPostZ = Math.max(0.45, GOAL_WIDTH * 0.5 - armSpanBuffer);
    const carrierControlsBall = Boolean(enemyCarrier && carrierBallDist < 2.6);
    const refX = carrierControlsBall && enemyCarrier ? enemyCarrier.x * 0.65 + ball.x * 0.35 : ball.x;
    const refZ = carrierControlsBall && enemyCarrier ? enemyCarrier.z * 0.65 + ball.z * 0.35 : ball.z;
    const rayDx = Math.max(1.1, (refX - ownGoalX) * dir);
    const rayDist = Math.hypot(rayDx, refZ);
    const threatCloseFactor = clamp(1 - rayDist / 15.5, 0, 1);
    const isFarStance = rayDist >= 10.0;
    const isWideWingAngle = !isFarStance && Math.abs(refZ) > GOAL_WIDTH * 0.45;

    const holdDepth = teamHasBall
      ? clamp(1.45 + (dist2D(ball.x, ball.z, ownGoalX, 0) < 11.0 ? 0.45 : 0.20), 1.40, 2.05)
      : isWideWingAngle
        ? clamp(1.45 + threatCloseFactor * 0.55, 1.40, 2.05)
        : isFarStance
          ? clamp(1.45 + narrow * 0.42, 1.40, 1.95)
          : clamp(1.65 + narrow * (0.18 + threatCloseFactor * 0.55), 1.60, 2.35);
    targetX = clamp(ownGoalX + dir * holdDepth, minBoxX, maxBoxX);

    // True angular bisector of left/right goal posts from (refX, refZ)
    const vLX = ownGoalX - refX;
    const vLZ = -GOAL_WIDTH * 0.48 - refZ;
    const lenL = Math.max(0.2, Math.hypot(vLX, vLZ));
    const vRX = ownGoalX - refX;
    const vRZ = GOAL_WIDTH * 0.48 - refZ;
    const lenR = Math.max(0.2, Math.hypot(vRX, vRZ));
    const biDx = vLX / lenL + vRX / lenR;
    const biDz = vLZ / lenL + vRZ / lenR;
    const biScale = Math.abs(biDx) > 0.08 ? (-holdDepth * dir) / biDx : 0;
    const exactBisectorZ =
      biScale > 0 && Math.abs(biDx) > 0.08
        ? (refZ + biDz * biScale) * narrow
        : (refZ / rayDist) * Math.min(holdDepth * 1.12, 2.05) * narrow;

    let carrierStanceAimZ = exactBisectorZ;
    if (carrierControlsBall && enemyCarrier) {
      const lookDx = Math.sin(enemyCarrier.yaw);
      const lookDz = Math.cos(enemyCarrier.yaw);
      const footThreat = evaluateEnemyBodyAndFootThreat(enemyCarrier, ownGoalX, dir);
      let aimedGoalZ = exactBisectorZ;
      if (lookDx * dir < -0.15) {
        const tGoal = Math.abs(ownGoalX - enemyCarrier.x) / Math.max(0.2, Math.abs(lookDx));
        aimedGoalZ = clamp(enemyCarrier.z + lookDz * clamp(tGoal, 0, 14), -maxNearPostZ, maxNearPostZ);
      }
      const footLaneBias = -footThreat.strongFootShadeZ * 0.30;
      carrierStanceAimZ = aimedGoalZ * 0.38 + exactBisectorZ * 0.62 + footLaneBias;
    }

    let blendedZ: number;
    if (isWideWingAngle) {
      // Keep ~1 arm-span (~0.75m) inside near post while stepping up slightly ("không khép sát cột quá, giữ cách 1 sải tay")
      const nearSign = Math.sign(refZ);
      const nearGuardZ = nearSign * maxNearPostZ;
      const tDepth = clamp(holdDepth / rayDx, 0, 1);
      const nearPostLineZ = clamp(nearGuardZ + (refZ - nearGuardZ) * tDepth * 0.45, -maxNearPostZ, maxNearPostZ);
      blendedZ = exactBisectorZ * 0.45 + carrierStanceAimZ * 0.15 + nearPostLineZ * 0.40;
      if (Math.abs(blendedZ) > maxNearPostZ) {
        blendedZ = nearGuardZ;
      }
    } else if (isFarStance) {
      // Opponent far away -> stand straight down the Ball-Line bisector ready to scoop/catch cleanly
      blendedZ = exactBisectorZ * 0.78 + carrierStanceAimZ * 0.22;
    } else {
      const baitSign = Math.abs(refZ) < 0.05 ? -dir : refZ > 0 ? -1 : 1;
      const baitOffset = baitSign * config.gkAI.baitOpenBias * 0.28;
      blendedZ = exactBisectorZ * 0.65 + carrierStanceAimZ * 0.35 + baitOffset;
    }
    targetZ = clamp(blendedZ, -maxNearPostZ, maxNearPostZ);
    gk.lastActionLabel = teamHasBall
      ? 'GK đứng cao hợp lý trong vòng cấm an toàn'
      : isWideWingAngle
        ? 'GK dâng nhẹ giữ góc biên cách cột 1 sải tay chống mở góc xa'
        : isFarStance
          ? 'GK đứng cao vạch vôi theo góc thẳng đón bắt gọn'
          : 'GK dâng nhẹ thu hẹp khoảng cách & che góc theo người giữ bóng';
  }

  if (!ball.inGKHandsId && ballInOwnBox && canGKReachBall(gk, ball, half, config.gkAI.handReachMeters) && gk.cooldown <= 0) {
    executeGKSaveOrParry(gk, ball, half, config.gkAI, hooks, rng, players);
    return;
  }

  const d = dist2D(gk.x, gk.z, targetX, targetZ);
  const baseMaxGkSpeed = canSafelyRushAndHugBackPass
    ? 5.45
    : attackerBreakaway || slowBackPassAdvance || enemyFWThreatClose || backPassOneOppSmotherDive || backPassOneOppStalk
      ? 4.75
      : 3.75;
  const maxGkSpeed = gkSetPositionBrake ? baseMaxGkSpeed * 0.22 : baseMaxGkSpeed;
  const blend = 1 - Math.exp(-(gkSetPositionBrake ? 15.0 : canSafelyRushAndHugBackPass ? 13.0 : 9.5) * dt);
  const moveMinX = slowBackPassAdvance ? -HALF_L + 0.65 : minBoxX;
  const moveMaxX = slowBackPassAdvance ? HALF_L - 0.65 : maxBoxX;
  const moveMaxZ = BOX_WIDTH * 0.46;
  if (d > 0.12 && !gkSetPositionBrake) {
    const desiredSpd = Math.min(maxGkSpeed, d * (canSafelyRushAndHugBackPass ? 4.4 : 3.1));
    const desVx = ((targetX - gk.x) / d) * desiredSpd;
    const desVz = ((targetZ - gk.z) / d) * desiredSpd;
    gk.vx += (desVx - gk.vx) * blend;
    gk.vz += (desVz - gk.vz) * blend;
    gk.x = clamp(gk.x + gk.vx * dt, moveMinX, moveMaxX);
    gk.z = clamp(gk.z + gk.vz * dt, -moveMaxZ, moveMaxZ);
    if (gk.animState !== 'gkSpread1v1') {
      const spdNow = Math.hypot(gk.vx, gk.vz);
      gk.animState = maxGkSpeed >= 5.2 && spdNow > 2.2 ? 'sprint' : spdNow > 0.65 ? 'run' : 'gkReady';
    }
  } else {
    const damp = Math.pow(gkSetPositionBrake ? 0.01 : 0.05, dt);
    gk.vx *= damp;
    gk.vz *= damp;
    if (gk.animState !== 'gkSpread1v1') gk.animState = 'gkReady';
  }
  gk.targetYaw = Math.atan2(ball.x - gk.x, ball.z - gk.z);
  gk.yaw = moveAngleToward(gk.yaw, gk.targetYaw, 8.8 * dt);
}
