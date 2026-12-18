import {
  BallEntity,
  BookGameConfig,
  DribbleStyle,
  HeaderMode,
  MatchPhase,
  PassStyle,
  PlayerEntity,
  PreferredFoot,
  ShotPowerTier,
  ShotStyle,
  TeamId,
} from '../types/game';
import {
  BOX_DEPTH,
  BOX_WIDTH,
  GOAL_HEIGHT,
  GOAL_WIDTH,
  HALF_L,
  HALF_W,
  PITCH_LENGTH,
} from '../config/pitchDimensions';
import {
  clamp,
  clampFromOwn,
  dist2D,
  getTeamDir,
  minDistToPlayers,
  moveAngleToward,
  normalizeAngle,
  pointToSegmentDist,
} from './mathUtils';
import {
  classifyDribbleSituation,
  classifyPassSituation,
  classifyShotSituation,
  LearningNotesStore,
} from './LearningNotesStore';
import {
  AIR_DRAG_RATE,
  AIR_VY_DRAG_RATE,
  BALL_BOUNCE_MIN_VY,
  computeAirDragFactor,
  computeBallisticLoftPass,
} from './BallPhysics';
import {
  ShotChanceEval,
  ShotHeightZone,
  ShotPostZone,
  computeCB1v2DelayTarget,
  computeCalibratedPassSpeed,
  computeMFRecoveryCeiling,
  computeSquareCrossSpeed,
  evaluateBestDribbleVector,
  evaluateBestShotStyle,
  evaluateEnemyBodyAndFootThreat,
  evaluatePassArrivalAndIntercept,
  evaluatePassLane,
  evaluateShotChance,
  findBestHeaderPassTarget,
  findBestPassTarget,
  findHighFarSafeHeaderTarget,
  findBestTeamShotTeammate,
  findOpenAttackingPocket,
  findSafeBackPassTarget,
  getBestCurrentPassLane,
  getDefensiveMarkingTarget,
  getMaxTeammateGoalProb,
  getTeamPossessionState,
  getVisionConfidence,
  isDefenseBreached,
  isFrontPathClearToGoal,
  isGKStranded,
  isInsideOwnBox,
  rankDefensiveThreats,
} from './TacticalEvaluation';
import type { RandomFn } from './SeededRandom';

export interface OutfieldRuntimeState {
  lastCarrierId: string | null;
  carrierTouchCount: number;
  lastPassFromId: string | null;
  lastPassSimSec: number;
  tackleEvaluated: Set<string>;
  tackleTouchedBall: Set<string>;
  shieldAppliedIds?: Set<string>;
  flaggedPlayerIds?: Set<string>;
  goalTurnState?: Record<string, { targetYaw: number; untilSec: number }>;
  giveAndGoState?: Record<
    string,
    { partnerId: string; targetX: number; targetZ: number; untilSec: number }
  >;
  exhaustedIds?: Set<string>;
  sprintRampById?: Record<string, number>;
  fastDribbleUntilById?: Record<string, number>;
  prevDesiredDirById?: Record<string, { x: number; z: number }>;
  tackleCooldownUntilById?: Record<string, number>;
  lastScanSightById?: Record<string, Record<string, number>>;
}

function isOnlyGKAheadOpenPath(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  oppGoalX: number,
  dir: number
): boolean {
  if (p.role === 'CB' || p.role === 'GK') return false;
  if (p.x * dir < -3.5) return false;
  const aimZ = clamp(p.z * 0.40, -GOAL_WIDTH * 0.45, GOAL_WIDTH * 0.45);
  for (const e of enemies) {
    if (e.role === 'GK' || e.isEjected || e.stumbleTimer > 0) continue;
    const aheadX = (e.x - p.x) * dir;
    if (aheadX > 0.35 && Math.abs(e.z - p.z) < 4.0) return false;
    if (aheadX > -0.15) {
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, oppGoalX, aimZ);
      if (seg.t > 0.02 && seg.t < 0.96 && seg.dist < 2.25) return false;
    }
  }
  return true;
}

function hasOpenForwardCorridor(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  dir: number,
  lookAheadDist = 5.5
): boolean {
  if (p.role === 'GK') return false;
  for (const e of enemies) {
    if (e.role === 'GK' || e.isEjected || e.stumbleTimer > 0) continue;
    const aheadX = (e.x - p.x) * dir;
    if (aheadX < 0.08 || aheadX > lookAheadDist) continue;
    const latLimit = aheadX < 2.2 ? 1.55 : 2.05;
    if (Math.abs(e.z - p.z) < latLimit) return false;
  }
  return true;
}

type AerialEscapeMode = 'STRAIGHT' | 'DIAG_IN' | 'FLANK' | 'NONE';

function evaluateAerialForwardLanes(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  dir: number
): {
  straightOpen: boolean;
  diagInOpen: boolean;
  flankOpen: boolean;
  hasAnyOpenLane: boolean;
  frontTightEnemyDist: number;
  behindEnemyDist: number;
  inwardSign: number;
  flankSign: number;
  bestEscapeMode: AerialEscapeMode;
} {
  const inwardSign = Math.abs(p.z) > 0.35 ? -Math.sign(p.z) : p.role === 'FW_L' ? -dir : dir;
  const flankSign = Math.abs(p.z) > 0.35 ? Math.sign(p.z) : -inwardSign;
  const diagEndX = clamp(p.x + dir * 4.4, -HALF_L + 1.4, HALF_L - 1.4);
  const diagEndZ = clamp(p.z + inwardSign * 2.4, -HALF_W + 1.3, HALF_W - 1.3);
  const flankEndX = clamp(p.x + dir * 4.4, -HALF_L + 1.4, HALF_L - 1.4);
  const flankEndZ = clamp(p.z + flankSign * 1.9, -HALF_W + 1.3, HALF_W - 1.3);

  const straightOpen = hasOpenForwardCorridor(p, enemies, dir, 5.2);
  let diagInOpen = Math.abs(p.x + dir * 2.0) < HALF_L - 0.8;
  let flankOpen = Math.abs(p.z) < HALF_W - 1.55;
  let frontTightEnemyDist = 99;
  let behindEnemyDist = 99;

  for (const e of enemies) {
    if (e.role === 'GK' || e.isEjected || e.stumbleTimer > 0) continue;
    const aheadX = (e.x - p.x) * dir;
    const d = dist2D(p.x, p.z, e.x, e.z);
    if (aheadX >= 0.10) {
      if (Math.abs(e.z - p.z) < 2.25) {
        frontTightEnemyDist = Math.min(frontTightEnemyDist, d);
      }
      if (diagInOpen && pointToSegmentDist(e.x, e.z, p.x, p.z, diagEndX, diagEndZ).dist < 1.45) {
        diagInOpen = false;
      }
      if (flankOpen && pointToSegmentDist(e.x, e.z, p.x, p.z, flankEndX, flankEndZ).dist < 1.45) {
        flankOpen = false;
      }
    } else {
      behindEnemyDist = Math.min(behindEnemyDist, d);
    }
  }

  let bestEscapeMode: AerialEscapeMode = 'NONE';
  if (diagInOpen && Math.abs(p.z) > 1.0 && frontTightEnemyDist >= 2.0) {
    bestEscapeMode = 'DIAG_IN';
  } else if (behindEnemyDist < 2.6 && flankOpen && (!straightOpen || Math.abs(p.z) <= 1.0)) {
    bestEscapeMode = 'FLANK';
  } else if (straightOpen) {
    bestEscapeMode = 'STRAIGHT';
  } else if (diagInOpen) {
    bestEscapeMode = 'DIAG_IN';
  } else if (flankOpen) {
    bestEscapeMode = 'FLANK';
  }

  return {
    straightOpen,
    diagInOpen,
    flankOpen,
    hasAnyOpenLane: straightOpen || diagInOpen || flankOpen,
    frontTightEnemyDist,
    behindEnemyDist,
    inwardSign,
    flankSign,
    bestEscapeMode,
  };
}

function scheduleGiveAndGoRun(
  passer: PlayerEntity,
  receiver: PlayerEntity,
  aimX: number,
  aimZ: number,
  dir: number,
  enemies: readonly PlayerEntity[],
  players: readonly PlayerEntity[],
  clockSec: number,
  runtime: OutfieldRuntimeState
): void {
  if (passer.role === 'GK' || passer.isEjected) return;
  // Strict CB Own-Half Lock: CB must never sprint forward on 1-2 while an opponent lurks in own half
  if (passer.role === 'CB' && enemies.some((e) => e.role !== 'GK' && !e.isEjected && e.x * dir <= 1.5)) {
    return;
  }
  if ((aimX - passer.x) * dir <= 0.8) return;
  if (passer.stamina < 26) return;

  const lateralSign = Math.abs(aimZ - passer.z) > 0.7 ? (aimZ > passer.z ? -1 : 1) : passer.z >= 0 ? -1 : 1;
  const advanceDist = passer.role === 'CB' ? 3.1 : passer.role === 'MF' ? 4.3 : 4.8;
  const clampGG = (rawX: number, rawZ: number) => {
    let tx = clamp(rawX, -HALF_L + 2.2, HALF_L - 2.2);
    const tz = clamp(rawZ, -HALF_W + 1.8, HALF_W - 1.8);
    if (passer.role === 'CB') {
      tx = clampFromOwn(dir, tx, 2.6, HALF_L * 1.5);
    } else if (passer.role === 'MF') {
      tx = clampFromOwn(dir, tx, 9.5, 8.5);
      const cb = players.find((m) => m.team === passer.team && m.role === 'CB' && !m.isEjected);
      if (cb && dist2D(tx, tz, cb.x, cb.z) < 4.4) {
        tx = clampFromOwn(dir, cb.x + dir * 4.5, 9.5, 8.5);
      }
    } else {
      tx = dir === 1 ? Math.max(1.2, tx) : Math.min(-1.2, tx);
    }
    return { x: tx, z: tz };
  };

  const ggCandidates = [
    clampGG(passer.x + dir * advanceDist, passer.z * 0.62 + aimZ * 0.38 + lateralSign * 2.5),
    clampGG(passer.x + dir * (advanceDist + 1.2), passer.z * 0.55 + aimZ * 0.45 + lateralSign * 3.8),
    clampGG(passer.x + dir * Math.max(2.2, advanceDist - 0.9), passer.z + lateralSign * 3.4),
  ];
  let bestGG = ggCandidates[0];
  let bestGGScore = -999;
  for (const c of ggCandidates) {
    const laneFromRec = evaluatePassLane(aimX, aimZ, c.x, c.z, enemies);
    let effSpace = 9.0;
    let incomingPenalty = 0;
    for (const e of enemies) {
      if (e.role === 'GK' || e.isEjected) continue;
      const ed = dist2D(c.x, c.z, e.x, e.z);
      const closing = ed > 0.08 ? ((c.x - e.x) / ed) * e.vx + ((c.z - e.z) / ed) * e.vz : 0;
      effSpace = Math.min(effSpace, ed - Math.max(0, closing) * 0.30);
      const seg = pointToSegmentDist(e.x, e.z, aimX, aimZ, c.x, c.z);
      if (seg.t >= 0.50 && seg.t <= 1.06 && seg.dist < 1.38) {
        incomingPenalty = Math.max(incomingPenalty, (1.38 - seg.dist) * 2.2);
      }
    }
    const sc = laneFromRec * 3.4 + effSpace * 1.15 - incomingPenalty;
    if (sc > bestGGScore) {
      bestGGScore = sc;
      bestGG = c;
    }
  }
  const targetX = bestGG.x;
  const targetZ = bestGG.z;

  runtime.giveAndGoState ??= {};
  runtime.giveAndGoState[passer.id] = {
    partnerId: receiver.id,
    targetX,
    targetZ,
    untilSec: clockSec + 1.65,
  };
  passer.intentX = targetX;
  passer.intentZ = targetZ;
  passer.intentTimer = 0.65;
}

export interface OutfieldHooks {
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
  shootBall: (
    p: PlayerEntity,
    targetX: number,
    targetY: number,
    targetZ: number,
    baseSpeed: number,
    accuracyScore: number,
    tier: ShotPowerTier,
    spinY?: number,
    shotStyle?: ShotStyle,
    situation?: { key: string; label: string },
    isPenalty?: boolean,
    extra?: {
      launchTargetX?: number;
      launchTargetZ?: number;
      curveDirection?: 'LEFT' | 'RIGHT' | 'NONE';
      shotHeightMode?: 'LOW' | 'MID' | 'HIGH';
      isOneTouch?: boolean;
      aimPointsExp?: number;
      bestCornerLabel?: string;
      shotCornerZone?: ShotPostZone;
      shotHeightTier?: ShotHeightZone;
      headerType?: HeaderMode;
      scatterAlreadyApplied?: boolean;
    }
  ) => void;
  onBallTouched: (byPlayer: PlayerEntity) => void;
  onStartSetPiece: (
    phase: MatchPhase,
    team: TeamId,
    x: number,
    z: number,
    label: string
  ) => void;
  onYellowCard: (playerId: string) => void;
  setFocusSummary: (summary: string) => void;
  playKickSound: (power01: number) => void;
}

function getFootWorldPos(
  p: PlayerEntity,
  foot: PreferredFoot,
  forwardReach: number,
  footY: number
): { x: number; y: number; z: number } {
  const fwdX = Math.sin(p.yaw);
  const fwdZ = Math.cos(p.yaw);
  const sideSign = foot === 'left' ? 1 : -1;
  const latOffset = sideSign * 0.12 * p.heightScale;
  const rightX = Math.cos(p.yaw);
  const rightZ = -Math.sin(p.yaw);
  return {
    x: p.x + fwdX * forwardReach + rightX * latOffset,
    y: p.y + footY * p.heightScale,
    z: p.z + fwdZ * forwardReach + rightZ * latOffset,
  };
}

function getClosestStrideFootDist3D(
  p: PlayerEntity,
  b: BallEntity
): { dist: number; foot: PreferredFoot } {
  const speed = Math.hypot(p.vx, p.vz);
  const strideShift = speed > 0.5 ? Math.sin(p.animTime * 8) * 0.24 : 0.08;
  const leftPos = getFootWorldPos(p, 'left', (0.16 + strideShift) * p.heightScale, 0.14);
  const rightPos = getFootWorldPos(p, 'right', (0.16 - strideShift) * p.heightScale, 0.14);
  const dL = Math.hypot(b.x - leftPos.x, b.y - leftPos.y, b.z - leftPos.z);
  const dR = Math.hypot(b.x - rightPos.x, b.y - rightPos.y, b.z - rightPos.z);
  return dL <= dR ? { dist: dL, foot: 'left' } : { dist: dR, foot: 'right' };
}

function triggerStandingTackle(
  p: PlayerEntity,
  targetX: number,
  targetZ: number,
  clockSec: number,
  runtime: OutfieldRuntimeState
) {
  runtime.tackleEvaluated.delete(p.id);
  runtime.tackleTouchedBall.delete(p.id);
  runtime.tackleCooldownUntilById ??= {};
  runtime.tackleCooldownUntilById[p.id] = clockSec + 0.80;
  const dx = targetX - p.x;
  const dz = targetZ - p.z;
  const d = Math.max(0.1, Math.hypot(dx, dz));
  const lungeYaw = Math.atan2(dx, dz);
  const sideDiff = normalizeAngle(lungeYaw - p.yaw);
  p.activeFoot = sideDiff > 0.12 ? 'left' : sideDiff < -0.12 ? 'right' : p.preferredFoot;
  p.vx = (dx / d) * 4.4;
  p.vz = (dz / d) * 4.4;
  p.targetYaw = lungeYaw;
  p.yaw = moveAngleToward(p.yaw, lungeYaw, 0.95);
  p.animState = 'tackle';
  p.actionDuration = 0.26;
  p.actionTimer = 0.26;
  p.cooldown = 0.45;
  p.lastActionLabel = 'Đưa chân tắc bóng trực diện!';
}

function tryStandingTackleContact(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  foulStrictness: number,
  runtime: OutfieldRuntimeState,
  hooks: OutfieldHooks,
  rng: RandomFn
) {
  if (b.inGKHandsId) return;
  const footPos = getFootWorldPos(p, p.activeFoot, 0.76 * p.heightScale, 0.18);
  const footDist = Math.hypot(b.x - footPos.x, b.y - footPos.y, b.z - footPos.z);

  if (footDist <= b.radius + 0.24 && p.cooldown <= 0.42) {
    runtime.tackleTouchedBall.add(p.id);
    runtime.tackleEvaluated.add(p.id);
    hooks.onBallTouched(p);
    const dir = getTeamDir(p.team, half);
    const pokeYaw = p.yaw + (rng() - 0.5) * 0.45;
    b.vx = Math.sin(pokeYaw) * 6.8 + dir * 2.0;
    b.vz = Math.cos(pokeYaw) * 6.8;
    b.vy = 0.45;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isFootPass = false;
    p.cooldown = 0.28;
    p.actionTimer = 0.08;
    p.lastActionLabel = 'Chân tắc trúng bóng!';
    hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} tắc bóng chuẩn xác`);
    hooks.playKickSound(0.5);
    return;
  }

  if (
    !runtime.tackleTouchedBall.has(p.id) &&
    !runtime.tackleEvaluated.has(p.id) &&
    p.actionTimer <= p.actionDuration * 0.58
  ) {
    const enemy = players.find(
      (e) =>
        e.team !== p.team &&
        e.role !== 'GK' &&
        !e.isEjected &&
        e.y < 0.4 &&
        b.lastTouchTeam === e.team &&
        dist2D(e.x, e.z, b.x, b.z) < 1.35 &&
        dist2D(footPos.x, footPos.z, e.x, e.z) < 0.36
    );
    if (enemy && footDist > b.radius + 0.42) {
      const rearDot =
        Math.sin(enemy.yaw) * (enemy.x - p.x) + Math.cos(enemy.yaw) * (enemy.z - p.z);
      runtime.tackleEvaluated.add(p.id);
      const hasCardWarning = Boolean(runtime.flaggedPlayerIds?.has(p.id));
      if ((rearDot > 0.15 && rng() < foulStrictness * 0.22) || (hasCardWarning && rearDot > 0.05)) {
        enemy.stumbleTimer = 0.7;
        if (hasCardWarning || rng() < clamp(foulStrictness * 0.55, 0.2, 0.85)) {
          hooks.onYellowCard(p.id);
        }
        const defBox = isInsideOwnBox(p.team, enemy.x, enemy.z, half);
        if (defBox) {
          const penX = -getTeamDir(p.team, half) * (HALF_L - 4.4);
          hooks.onStartSetPiece('PENALTY', enemy.team, penX, 0, 'PHẠT PENALTY! Tắc bóng phạm lỗi từ phía sau');
        } else {
          hooks.onStartSetPiece('FREE_KICK', enemy.team, enemy.x, enemy.z, 'PHẠM LỖI! Tắc từ phía sau — Đá phạt trực tiếp');
        }
      }
    }
  }
}

function triggerSlideTackle(
  p: PlayerEntity,
  targetX: number,
  targetZ: number,
  clockSec: number,
  runtime: OutfieldRuntimeState,
  hooks: OutfieldHooks
) {
  runtime.tackleEvaluated.delete(p.id);
  runtime.tackleTouchedBall.delete(p.id);
  runtime.tackleCooldownUntilById ??= {};
  runtime.tackleCooldownUntilById[p.id] = clockSec + 0.80;
  const dx = targetX - p.x;
  const dz = targetZ - p.z;
  const d = Math.max(0.1, Math.hypot(dx, dz));
  const slideYaw = Math.atan2(dx, dz);
  p.activeFoot = p.preferredFoot;
  p.vx = (dx / d) * 8.6;
  p.vz = (dz / d) * 8.6;
  p.targetYaw = slideYaw;
  p.yaw = moveAngleToward(p.yaw, slideYaw, 0.95);
  p.animState = 'slide';
  p.actionDuration = 0.52;
  p.actionTimer = 0.52;
  p.cooldown = 0.8;
  p.lastActionLabel = 'CB xoạc bóng vào chân banh!';
  hooks.setFocusSummary(`${p.team === 'home' ? 'CB Xanh' : 'CB Đỏ'} xoạc bóng quyết định!`);
}

function trySlideBallContact(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  foulStrictness: number,
  runtime: OutfieldRuntimeState,
  hooks: OutfieldHooks,
  rng: RandomFn
) {
  if (b.inGKHandsId) return;
  const slideFoot = getFootWorldPos(p, p.activeFoot, 0.96 * p.heightScale, 0.16);
  const footDist = Math.hypot(b.x - slideFoot.x, b.y - slideFoot.y, b.z - slideFoot.z);

  if (footDist <= b.radius + 0.26 && b.y < 0.85) {
    runtime.tackleTouchedBall.add(p.id);
    runtime.tackleEvaluated.add(p.id);
    hooks.onBallTouched(p);
    const dir = getTeamDir(p.team, half);
    b.vx = dir * 10.5 + (rng() - 0.5) * 4;
    b.vz = clamp((rng() - 0.5) * 7.0, -6.5, 6.5);
    b.vy = 2.0;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isFootPass = false;
    p.lastActionLabel = 'Xoạc trúng bóng sạch!';
    hooks.playKickSound(0.75);
    return;
  }

  if (
    !runtime.tackleTouchedBall.has(p.id) &&
    !runtime.tackleEvaluated.has(p.id) &&
    p.actionTimer <= p.actionDuration * 0.58
  ) {
    const enemy = players.find(
      (e) =>
        e.team !== p.team &&
        e.role !== 'GK' &&
        !e.isEjected &&
        e.y < 0.4 &&
        b.lastTouchTeam === e.team &&
        dist2D(e.x, e.z, b.x, b.z) < 1.35 &&
        dist2D(slideFoot.x, slideFoot.z, e.x, e.z) < 0.44
    );
    if (enemy && footDist > b.radius + 0.42) {
      runtime.tackleEvaluated.add(p.id);
      const hasCardWarning = Boolean(runtime.flaggedPlayerIds?.has(p.id));
      if (hasCardWarning || rng() < foulStrictness * 0.34) {
        enemy.stumbleTimer = 0.85;
        const defBox = isInsideOwnBox(p.team, enemy.x, enemy.z, half);
        hooks.onYellowCard(p.id);
        if (defBox) {
          const penX = -getTeamDir(p.team, half) * (HALF_L - 4.4);
          hooks.onStartSetPiece('PENALTY', enemy.team, penX, 0, 'PHẠT PENALTY! Xoạc bóng phạm lỗi trong vòng cấm');
        } else {
          hooks.onStartSetPiece('FREE_KICK', enemy.team, enemy.x, enemy.z, 'PHẠM LỖI! Xoạc bóng phạm lỗi — Đá phạt trực tiếp');
        }
      }
    }
  }
}

function computeCurvedLoftLaunchAim(
  px: number,
  pz: number,
  aimX: number,
  aimZ: number,
  spinY: number,
  flightTime: number
): { launchX: number; launchZ: number } {
  if (Math.abs(spinY) < 0.05) {
    return { launchX: aimX, launchZ: aimZ };
  }
  const dx = aimX - px;
  const dz = aimZ - pz;
  const dist = Math.max(0.5, Math.hypot(dx, dz));
  const ux = dx / dist;
  const uz = dz / dist;
  const perpX = -uz;
  const perpZ = ux;
  const estDrift = 0.5 * dist * spinY * 0.165 * clamp(flightTime, 0.35, 1.35);
  return {
    launchX: clamp(aimX - perpX * estDrift * 0.80, -HALF_L + 1.25, HALF_L - 1.25),
    launchZ: clamp(aimZ - perpZ * estDrift * 0.80, -HALF_W + 1.25, HALF_W - 1.25),
  };
}

export function applyPlayerSeparation(
  players: readonly PlayerEntity[],
  dt = 1 / 60,
  ball?: Pick<BallEntity, 'x' | 'z'>
) {
  const dtScale = clamp(dt * 60, 0.25, 2.0);
  const HARD_BODY_DIST = 0.78;
  const ARM_BUFFER_DIST = 0.98;

  for (let i = 0; i < players.length; i++) {
    players[i].armContactLeft = 0;
    players[i].armContactRight = 0;
  }

  // 3 positional solver passes so crowded penalty-box clusters never overlap torsos or limbs
  for (let iter = 0; iter < 3; iter++) {
    for (let i = 0; i < players.length; i++) {
      const a = players[i];
      if (a.isEjected) continue;
      for (let j = i + 1; j < players.length; j++) {
        const c = players[j];
        if (c.isEjected) continue;
        // Do not push laterally if one player is airborne well above the other (diving GK / high leap)
        if (Math.abs(a.y - c.y) > 0.72) continue;

        const dx = c.x - a.x;
        const dz = c.z - a.z;
        const rawD = Math.hypot(dx, dz);
        const d = rawD > 1e-4 ? rawD : 1e-4;
        const nx = rawD > 1e-4 ? dx / d : Math.cos(i * 1.7 + j * 0.9);
        const nz = rawD > 1e-4 ? dz / d : Math.sin(i * 1.7 + j * 0.9);

        if (iter === 0 && rawD < ARM_BUFFER_DIST) {
          const contactStrength = clamp((ARM_BUFFER_DIST - rawD) / (ARM_BUFFER_DIST - HARD_BODY_DIST * 0.92), 0, 1);
          // Local +X (player's left shoulder) = (cos(yaw), -sin(yaw))
          const aLeftX = Math.cos(a.yaw);
          const aLeftZ = -Math.sin(a.yaw);
          const aSideDot = nx * aLeftX + nz * aLeftZ;
          if (aSideDot > 0.22) {
            a.armContactLeft = Math.max(a.armContactLeft ?? 0, contactStrength);
          } else if (aSideDot < -0.22) {
            a.armContactRight = Math.max(a.armContactRight ?? 0, contactStrength);
          } else {
            a.armContactLeft = Math.max(a.armContactLeft ?? 0, contactStrength * 0.55);
            a.armContactRight = Math.max(a.armContactRight ?? 0, contactStrength * 0.55);
          }

          const cLeftX = Math.cos(c.yaw);
          const cLeftZ = -Math.sin(c.yaw);
          const cSideDot = -nx * cLeftX + -nz * cLeftZ;
          if (cSideDot > 0.22) {
            c.armContactLeft = Math.max(c.armContactLeft ?? 0, contactStrength);
          } else if (cSideDot < -0.22) {
            c.armContactRight = Math.max(c.armContactRight ?? 0, contactStrength);
          } else {
            c.armContactLeft = Math.max(c.armContactLeft ?? 0, contactStrength * 0.55);
            c.armContactRight = Math.max(c.armContactRight ?? 0, contactStrength * 0.55);
          }
        }

        if (rawD < HARD_BODY_DIST) {
          const overlap = HARD_BODY_DIST - rawD;

          // Weighted leverage ("tì đè"): ball-side shielder, taller/fresher player resists displacement
          let levA = (a.heightScale || 1) * (0.68 + clamp(a.stamina, 0, 100) / 100 * 0.32);
          let levC = (c.heightScale || 1) * (0.68 + clamp(c.stamina, 0, 100) / 100 * 0.32);
          if (a.animState === 'jockey' || a.animState === 'dribble') levA += 0.22;
          if (c.animState === 'jockey' || c.animState === 'dribble') levC += 0.22;
          levA += clamp(Math.hypot(a.vx, a.vz) / 5.5, 0, 0.20);
          levC += clamp(Math.hypot(c.vx, c.vz) / 5.5, 0, 0.20);
          if (ball && a.team !== c.team) {
            const daBall = Math.hypot(ball.x - a.x, ball.z - a.z);
            const dcBall = Math.hypot(ball.x - c.x, ball.z - c.z);
            if (daBall < dcBall - 0.12) levA += 0.24;
            else if (dcBall < daBall - 0.12) levC += 0.24;
          }
          if (a.role === 'GK') levA += 0.35;
          if (c.role === 'GK') levC += 0.35;

          const totalLev = Math.max(0.2, levA + levC);
          const shareA = levC / totalLev;
          const shareC = levA / totalLev;

          const posFactor = iter === 0 ? 0.58 : iter === 1 ? 0.78 : 0.94;
          const posPush = overlap * posFactor;
          a.x = clamp(a.x - nx * posPush * shareA, -HALF_L - 1.2, HALF_L + 1.2);
          a.z = clamp(a.z - nz * posPush * shareA, -HALF_W - 1.2, HALF_W + 1.2);
          c.x = clamp(c.x + nx * posPush * shareC, -HALF_L - 1.2, HALF_L + 1.2);
          c.z = clamp(c.z + nz * posPush * shareC, -HALF_W - 1.2, HALF_W + 1.2);

          if (iter === 0) {
            // Normal relative velocity damping + physical leverage push
            const relVn = (c.vx - a.vx) * nx + (c.vz - a.vz) * nz;
            if (relVn < 0) {
              const impulse = -relVn * 0.85;
              a.vx -= nx * impulse * shareA;
              a.vz -= nz * impulse * shareA;
              c.vx += nx * impulse * shareC;
              c.vz += nz * impulse * shareC;
            }
            const velPush = overlap * 2.4 * dtScale;
            a.vx -= nx * velPush * shareA;
            a.vz -= nz * velPush * shareA;
            c.vx += nx * velPush * shareC;
            c.vz += nz * velPush * shareC;
          }
        } else if (iter === 0 && rawD < ARM_BUFFER_DIST && a.team !== c.team) {
          // Subtle shoulder-to-shoulder leverage nudge in arm contact zone
          const softOverlap = (ARM_BUFFER_DIST - rawD) / (ARM_BUFFER_DIST - HARD_BODY_DIST);
          const levA = (a.heightScale || 1) * (0.7 + clamp(a.stamina, 0, 100) / 100 * 0.3) + (a.animState === 'jockey' || a.animState === 'dribble' ? 0.20 : 0);
          const levC = (c.heightScale || 1) * (0.7 + clamp(c.stamina, 0, 100) / 100 * 0.3) + (c.animState === 'jockey' || c.animState === 'dribble' ? 0.20 : 0);
          const totalLev = Math.max(0.2, levA + levC);
          const shareA = levC / totalLev;
          const shareC = levA / totalLev;
          const nudge = softOverlap * 0.65 * dtScale;
          a.vx -= nx * nudge * shareA;
          a.vz -= nz * nudge * shareA;
          c.vx += nx * nudge * shareC;
          c.vz += nz * nudge * shareC;
        }
      }
    }
  }
}

export function handleActiveActionTimer(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  foulStrictness: number,
  dt: number,
  runtime: OutfieldRuntimeState,
  hooks: OutfieldHooks,
  onGKSaveCheck: (gk: PlayerEntity) => void,
  rng: RandomFn = Math.random
): boolean {
  if (p.actionTimer <= 0) return false;
  p.actionTimer = Math.max(0, p.actionTimer - dt);

  if (p.animState === 'slide') {
    p.x = clamp(p.x + p.vx * dt, -HALF_L - 0.5, HALF_L + 0.5);
    p.z = clamp(p.z + p.vz * dt, -HALF_W - 0.5, HALF_W + 0.5);
    const slideDamp = Math.pow(0.18, dt);
    p.vx *= slideDamp;
    p.vz *= slideDamp;
    trySlideBallContact(p, players, b, half, foulStrictness, runtime, hooks, rng);
    return true;
  }

  if (p.animState === 'tackle') {
    p.x = clamp(p.x + p.vx * dt, -HALF_L - 0.5, HALF_L + 0.5);
    p.z = clamp(p.z + p.vz * dt, -HALF_W - 0.5, HALF_W + 0.5);
    const lungeDamp = Math.pow(0.08, dt);
    p.vx *= lungeDamp;
    p.vz *= lungeDamp;
    tryStandingTackleContact(p, players, b, half, foulStrictness, runtime, hooks, rng);
    return true;
  }

  if (p.animState.startsWith('gkDive') || p.animState === 'gkJumpParry') {
    p.x = clamp(p.x + p.vx * dt, -HALF_L + 0.3, HALF_L - 0.3);
    p.z = clamp(p.z + p.vz * dt, -GOAL_WIDTH / 2 - 1.2, GOAL_WIDTH / 2 + 1.2);
    p.targetYaw = Math.atan2(b.x - p.x, b.z - p.z);
    p.yaw = moveAngleToward(p.yaw, p.targetYaw, 8 * dt);
    const progress = p.actionDuration > 0 ? clamp(1 - p.actionTimer / p.actionDuration, 0, 1) : 1;
    // Preserve lateral airborne glide across slower arc (0..0.56), then damp softly into turf roll
    const diveDamp =
      p.animState === 'gkJumpParry'
        ? progress < 0.64
          ? Math.pow(0.74, dt)
          : Math.pow(0.08, dt)
        : progress < 0.56
          ? Math.pow(0.84, dt)
          : Math.pow(0.06, dt);
    p.vx *= diveDamp;
    p.vz *= diveDamp;
    onGKSaveCheck(p);
    if (b.inGKHandsId === p.id) {
      p.vx = 0;
      p.vz = 0;
      delete p.gkDiveTargetY;
    } else if (
      p.animState.startsWith('gkDive') &&
      progress > 0.68 &&
      !b.inGKHandsId &&
      p.actionTimer > 0.05 &&
      Math.hypot(b.vx, b.vz) < 4.5
    ) {
      const gkDir = getTeamDir(p.team, half);
      const ballFromGoal = (b.x - -gkDir * HALF_L) * gkDir;
      if (
        ballFromGoal >= -0.05 &&
        ballFromGoal <= 2.4 &&
        Math.abs(b.z) <= GOAL_WIDTH * 0.65 &&
        dist2D(p.x, p.z, b.x, b.z) <= 1.85
      ) {
        p.actionTimer = 0.05;
      }
    } else if (p.actionTimer <= 0) {
      delete p.gkDiveTargetY;
      if (
        p.animState === 'gkJumpParry' &&
        p.actionDuration >= 0.60 &&
        (Math.hypot(p.vx, p.vz) > 0.75 || p.y > 0.08)
      ) {
        p.animState = 'gkFall';
        p.stumbleTimer = 0.52;
      }
    }
    return true;
  }

  if (
    p.animState === 'pass' ||
    p.animState === 'shoot' ||
    p.animState === 'header' ||
    p.animState === 'gkLegSave' ||
    p.animState === 'gkThrow' ||
    p.animState === 'gkPunt'
  ) {
    const followDamp = Math.pow(0.12, dt);
    p.vx *= followDamp;
    p.vz *= followDamp;
    p.x = clamp(p.x + p.vx * dt, -HALF_L - 0.6, HALF_L + 0.6);
    p.z = clamp(p.z + p.vz * dt, -HALF_W - 0.6, HALF_W + 0.6);
    return true;
  }

  return false;
}

export function executeTacticalShot(
  p: PlayerEntity,
  shotEval: ShotChanceEval,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  config: BookGameConfig,
  notes: LearningNotesStore,
  nearestEnemyDist: number,
  isOneTouch: boolean,
  hooks: OutfieldHooks,
  rng: RandomFn = Math.random
) {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK' && !e.isEjected);
  const enemies = players.filter((e) => e.team !== p.team && e.role !== 'GK' && !e.isEjected);
  const sit = classifyShotSituation(p, dir, oppGK, nearestEnemyDist, b.y);
  const existingNote = notes.getShotNote(sit.key, sit.legacyKey);
  const expPoints = existingNote ? existingNote.points : 0;
  const styleResult = evaluateBestShotStyle(p, shotEval, players, b.y, half, notes, nearestEnemyDist, isOneTouch);

  let chosenStyle: ShotStyle = styleResult.bestStyle;
  if (b.y >= 0.42 && existingNote?.avoidStyles.includes('VOLLEY_HEADER') && existingNote.activeStyle !== 'VOLLEY_HEADER') {
    chosenStyle = existingNote.activeStyle;
  }

  // Never shoot a ground ball using VOLLEY_HEADER, even if loaded from legacy ground note data
  if (b.y < 0.42 && chosenStyle === 'VOLLEY_HEADER') {
    const avoid = existingNote?.avoidStyles ?? [];
    const groundPriority: ShotStyle[] =
      sit.distGoal >= 13.0
        ? ['POWER_ROCKET', 'FINESSE_CURVE', 'LOW_DRIVEN', 'PLACED_LIGHT', 'CHIP_LOB']
        : sit.isGkRushed && sit.distGoal < 11.5
          ? ['CHIP_LOB', 'FINESSE_CURVE', 'LOW_DRIVEN', 'PLACED_LIGHT', 'POWER_ROCKET']
          : Math.abs(p.z) > 2.0
            ? ['FINESSE_CURVE', 'LOW_DRIVEN', 'PLACED_LIGHT', 'POWER_ROCKET', 'CHIP_LOB']
            : ['LOW_DRIVEN', 'FINESSE_CURVE', 'PLACED_LIGHT', 'POWER_ROCKET', 'CHIP_LOB'];
    chosenStyle = groundPriority.find((s) => !avoid.includes(s)) ?? groundPriority[0];
  }

  let tier: ShotPowerTier = 'MEDIUM';
  let baseSpeed = config.physics.mediumShotSpeed;
  let targetZ = shotEval.bestZ;
  let shotHeightMode: 'LOW' | 'MID' | 'HIGH' =
    shotEval.heightZone === 'LOW' ? 'LOW' : shotEval.heightZone === 'TOP_A' ? 'HIGH' : 'MID';
  let targetY = shotEval.bestY;
  let curveSpin = 0;
  let curveDirection: 'LEFT' | 'RIGHT' | 'NONE' = 'NONE';
  let launchTargetX = oppGoalX;
  let launchTargetZ = targetZ;

  if (chosenStyle === 'LOW_DRIVEN') {
    shotHeightMode = 'LOW';
    targetY = 0.20 + rng() * 0.14;
  } else if (chosenStyle === 'CHIP_LOB') {
    shotHeightMode = 'HIGH';
    targetY = 1.68 + rng() * 0.22;
  } else if (chosenStyle === 'POWER_ROCKET') {
    if (shotEval.heightZone === 'TOP_A') {
      shotHeightMode = 'HIGH';
      targetY = 1.58 + rng() * 0.26;
    } else if (shotEval.heightZone === 'LOW') {
      shotHeightMode = 'LOW';
      targetY = 0.28 + rng() * 0.16;
    } else {
      shotHeightMode = sit.distGoal >= 13.0 ? 'HIGH' : 'MID';
      targetY = shotHeightMode === 'HIGH' ? 1.50 + rng() * 0.28 : 0.86 + rng() * 0.34;
    }
  } else if (chosenStyle === 'PLACED_LIGHT') {
    if (shotEval.heightZone === 'TOP_A' && sit.distGoal < 7.5) {
      shotHeightMode = 'MID';
      targetY = 1.05 + rng() * 0.24;
    } else if (shotEval.heightZone === 'MID' || sit.isGkRushed) {
      shotHeightMode = 'MID';
      targetY = 0.72 + rng() * 0.28;
    } else {
      shotHeightMode = 'LOW';
      targetY = 0.22 + rng() * 0.16;
    }
  } else if (chosenStyle === 'VOLLEY_HEADER') {
    shotHeightMode =
      shotEval.heightZone === 'LOW' ? 'LOW' : shotEval.heightZone === 'TOP_A' ? 'HIGH' : 'MID';
    targetY =
      shotHeightMode === 'LOW'
        ? 0.30 + rng() * 0.18
        : shotHeightMode === 'HIGH'
          ? 1.46 + rng() * 0.26
          : 0.74 + rng() * 0.40;
  }

  const simulateFinesseArc = (
    startX: number,
    startY: number,
    startZ: number,
    launchYaw: number,
    speed: number,
    targetYVal: number,
    spinYVal: number,
    goalX: number,
    goalZGuess: number,
    grav: number,
    turfFric: number,
    restit: number
  ): { endZ: number; endY: number; midX: number; midZ: number; bouncedEarly: boolean } => {
    const gDist = Math.max(0.5, Math.hypot(goalX - startX, goalZGuess - startZ));
    const dragArg = clamp(1 - (gDist * AIR_DRAG_RATE) / Math.max(6, speed), 0.24, 0.99);
    const estT = clamp(-Math.log(dragArg) / AIR_DRAG_RATE, 0.10, 1.85);
    const reqVy = (targetYVal - startY + 0.5 * grav * estT * estT) / Math.max(0.15, estT);
    const minVySim =
      startY > 0.95 && targetYVal < startY - 0.25
        ? -3.8
        : targetYVal <= 0.44
          ? targetYVal < startY
            ? -2.2
            : 0.05
          : 0.5;
    let vx = Math.sin(launchYaw) * speed;
    let vz = Math.cos(launchYaw) * speed;
    let vy = clamp(reqVy, minVySim, 11.8);
    let px = startX;
    let py = startY;
    let pz = startZ;
    let sp = spinYVal;
    let midX = startX + (goalX - startX) * 0.5;
    let midZ = startZ + (goalZGuess - startZ) * 0.5;
    let midCaptured = false;
    let bouncedEarly = false;
    const subDt = 0.015;
    const attackSign = Math.sign(goalX - startX) || 1;

    for (let step = 0; step < 120; step++) {
      const prevX = px;
      const prevZ = pz;
      const prevY = py;
      if (Math.hypot(vx, vz) > 1.8 && Math.abs(sp) > 0.01) {
        vx += -vz * sp * 0.165 * subDt;
        vz += vx * sp * 0.165 * subDt;
      }
      vy -= grav * subDt;
      px += vx * subDt;
      py += vy * subDt;
      pz += vz * subDt;

      if (py <= b.radius) {
        py = b.radius;
        if (Math.abs(px - startX) < Math.abs(goalX - startX) * 0.78) bouncedEarly = true;
        vy = vy < -BALL_BOUNCE_MIN_VY ? -vy * restit * (Math.abs(vy) < 1.8 ? 0.88 : 1.0) : 0;
        const groundDamp = Math.pow(turfFric, subDt * 60);
        vx *= groundDamp;
        vz *= groundDamp;
        sp *= Math.pow(0.94, subDt * 60);
      } else {
        const airDamp = computeAirDragFactor(vx, vz, subDt);
        vx *= airDamp;
        vz *= airDamp;
        vy *= Math.exp(-AIR_VY_DRAG_RATE * subDt);
        sp *= Math.pow(0.992, subDt * 60);
      }

      if (!midCaptured && (px - startX) * attackSign >= Math.abs(goalX - startX) * 0.5) {
        midX = px;
        midZ = pz;
        midCaptured = true;
      }
      if ((px - goalX) * attackSign >= 0) {
        const total = Math.max(1e-4, Math.abs(px - prevX));
        const frac = clamp(Math.abs(goalX - prevX) / total, 0, 1);
        return {
          endZ: prevZ + (pz - prevZ) * frac,
          endY: prevY + (py - prevY) * frac,
          midX,
          midZ,
          bouncedEarly,
        };
      }
      if (vx * attackSign <= 0.1) break;
    }
    return { endZ: pz, endY: py, midX, midZ, bouncedEarly };
  };

  const expPrecision = 1 - expPoints * 0.036;
  const distNorm = clamp((sit.distGoal - 5.0) / 14.0, 0, 1);
  let finesseLaunchYaw = Math.atan2(oppGoalX - b.x, targetZ - b.z);
  let finesseLaunchDist = Math.max(0.5, Math.hypot(oppGoalX - b.x, targetZ - b.z));
  const isInsideOrEdgeBox = sit.distGoal <= BOX_DEPTH + 1.5;

  switch (chosenStyle) {
    case 'PLACED_LIGHT':
      tier = 'LIGHT';
      baseSpeed = config.physics.lightShotSpeed * (0.94 + distNorm * 0.24);
      curveSpin = Math.sign(shotEval.bestZ || -p.z || 1) * dir * 0.45;
      break;
    case 'LOW_DRIVEN':
      tier = 'MEDIUM';
      baseSpeed =
        config.physics.mediumShotSpeed * (0.95 + distNorm * 0.18 + (nearestEnemyDist < 2.3 ? 0.06 : 0));
      curveSpin = 0;
      curveDirection = 'NONE';
      break;
    case 'POWER_ROCKET':
      tier = 'HIGH';
      // Realistic max strike speed bounded by config.physics.highShotSpeed (no 1.24x supersonic box laser cheat)
      baseSpeed =
        config.physics.highShotSpeed * (0.94 + distNorm * 0.06 + (shotEval.isLongOpenShot ? 0.02 : 0));
      curveSpin = 0;
      curveDirection = 'NONE';
      break;
    case 'CHIP_LOB':
      tier = 'LIGHT';
      baseSpeed = config.physics.lightShotSpeed * (0.86 + distNorm * 0.16);
      curveSpin = Math.sign(shotEval.bestZ || 1) * dir * 0.3;
      break;
    case 'VOLLEY_HEADER': {
      const isFootVolley = b.y >= 0.42 && b.y < 1.15;
      baseSpeed = config.physics.mediumShotSpeed * ((isFootVolley ? 0.94 : 0.88) + distNorm * (isFootVolley ? 0.18 : 0.16));
      tier = isFootVolley && baseSpeed >= config.physics.highShotSpeed * 0.82 ? 'HIGH' : 'MEDIUM';
      curveSpin = Math.sign(shotEval.bestZ || 1) * dir * (isFootVolley ? 0.48 : 0.65);
      break;
    }
    case 'FINESSE_CURVE': {
      if (sit.distGoal >= 13.0 || shotEval.gkGap >= 2.25) {
        tier = 'HIGH';
        baseSpeed = config.physics.mediumShotSpeed * (1.12 + distNorm * 0.10);
      } else if (sit.distGoal < 7.8) {
        tier = 'LIGHT';
        baseSpeed = config.physics.lightShotSpeed * (1.02 + distNorm * 0.12);
      } else {
        tier = 'MEDIUM';
        baseSpeed = config.physics.mediumShotSpeed * (0.98 + distNorm * 0.12);
      }

      if (shotEval.heightZone === 'TOP_A') {
        shotHeightMode = 'HIGH';
        targetY = 1.56 + rng() * 0.24;
      } else if (shotEval.heightZone === 'LOW') {
        shotHeightMode = 'LOW';
        targetY = 0.28 + rng() * 0.12;
      } else if (sit.isGkRushed && sit.distGoal < 10.5) {
        shotHeightMode = rng() < 0.55 ? 'LOW' : 'HIGH';
        targetY = shotHeightMode === 'LOW' ? 0.28 + rng() * 0.12 : 1.54 + rng() * 0.24;
      } else {
        shotHeightMode = 'MID';
        targetY = 0.90 + rng() * 0.28;
      }

      // Calibrate stronger visible banana curl for TOP_A/HIGH, MID, and LOW trajectories (matched to BallPhysics)
      const baseSpinMag =
        shotHeightMode === 'HIGH'
          ? clamp(6.6 + distNorm * 2.4, 6.6, 9.0)
          : shotHeightMode === 'MID'
            ? clamp(5.8 + distNorm * 2.2, 5.8, 8.2)
            : clamp(4.6 + distNorm * 1.8, 4.6, 6.6);
      const strideSpeedPre = Math.hypot(p.vx, p.vz);
      const aimYawPreF = Math.atan2(oppGoalX - b.x, shotEval.bestZ - b.z);
      const postureDeltaPreF = Math.abs(normalizeAngle(aimYawPreF - p.yaw));
      const postureAlignedPreF = postureDeltaPreF <= 0.52;
      const postureFactorPreF = postureAlignedPreF
        ? 1.07 - postureDeltaPreF * 0.16
        : config.physics.postureAlignmentWeight * clamp(0.90 - (postureDeltaPreF - 0.52) * 0.25, 0.52, 0.90);
      const footPreF: PreferredFoot =
        postureDeltaPreF < 0.5 ? p.preferredFoot : normalizeAngle(aimYawPreF - p.yaw) > 0 ? 'left' : 'right';
      const footMultPreF = footPreF !== p.preferredFoot ? Math.min(0.86, config.physics.weakFootFactor) : 1.0;
      const preCalibBase = baseSpeed * (strideSpeedPre > 3.8 || postureDeltaPreF > 0.45 ? 0.93 : 0.96);
      const staminaPreFactor = p.role === 'GK' || p.stamina >= 85 ? 1.0 : clamp(p.stamina / 85, 0, 1);
      const estLaunchSpeed = preCalibBase * postureFactorPreF * footMultPreF * (0.84 + 0.16 * staminaPreFactor);

      const cornerCandidates = [
        clamp(shotEval.bestZ, -GOAL_WIDTH * 0.41, GOAL_WIDTH * 0.41),
        clamp((p.z >= 0 ? -1 : 1) * GOAL_WIDTH * 0.37, -GOAL_WIDTH * 0.41, GOAL_WIDTH * 0.41),
        clamp((p.z >= 0 ? 1 : -1) * GOAL_WIDTH * 0.32, -GOAL_WIDTH * 0.41, GOAL_WIDTH * 0.41),
      ];

      let bestArcScore = -999;
      for (let ci = 0; ci < cornerCandidates.length; ci++) {
        const gz = cornerCandidates[ci];
        const baseDx = oppGoalX - b.x;
        const baseDz = gz - b.z;
        const baseLen = Math.max(0.5, Math.hypot(baseDx, baseDz));
        const aimYaw = Math.atan2(baseDx, baseDz);

        const dragRemain = clamp(1 - (baseLen * AIR_DRAG_RATE) / Math.max(8.0, estLaunchSpeed), 0.24, 0.98);
        const estFlight = -Math.log(dragRemain) / AIR_DRAG_RATE;
        const rawTheta0 = 0.48 * 0.165 * baseSpinMag * estFlight;
        const maxTheta0 = clamp(0.22 + distNorm * 0.16, 0.18, 0.40);
        const theta0 = clamp(rawTheta0, 0.06, maxTheta0);
        const effSpinMag = baseSpinMag * (theta0 / Math.max(0.02, rawTheta0));

        for (const dirChoice of ['LEFT', 'RIGHT'] as const) {
          // LEFT = right-to-left bend (-spinSign toward -rightPerp); RIGHT = left-to-right bend (+spinSign toward +rightPerp)
          const spinSign = dirChoice === 'LEFT' ? -1 : 1;
          const signedSpin = spinSign * effSpinMag;
          const bowSide = -spinSign;
          let launchYaw = normalizeAngle(aimYaw - bowSide * theta0);
          let simArc = simulateFinesseArc(
            b.x,
            b.y,
            b.z,
            launchYaw,
            estLaunchSpeed,
            targetY,
            signedSpin,
            oppGoalX,
            gz,
            config.physics.gravity,
            config.physics.turfFriction,
            config.physics.ballRestitution
          );
          // 2 exact physics correction iterations so L/R arcs curve cleanly onto targetZ for LOW/MID/HIGH
          for (let iter = 0; iter < 2; iter++) {
            const errZ = simArc.endZ - gz;
            if (Math.abs(errZ) < 0.025) break;
            const yawCorr = (errZ / Math.max(2.0, baseLen)) * dir;
            launchYaw = normalizeAngle(launchYaw + clamp(yawCorr, -0.18, 0.18));
            simArc = simulateFinesseArc(
              b.x,
              b.y,
              b.z,
              launchYaw,
              estLaunchSpeed,
              targetY,
              signedSpin,
              oppGoalX,
              gz,
              config.physics.gravity,
              config.physics.turfFriction,
              config.physics.ballRestitution
            );
          }

          if (Math.abs(simArc.midZ) > HALF_W - 0.35 || Math.abs(simArc.endZ - gz) > 0.65) continue;

          const seg1Clear = evaluatePassLane(b.x, b.z, simArc.midX, simArc.midZ, enemies);
          const seg2Clear = evaluatePassLane(simArc.midX, simArc.midZ, oppGoalX, gz, enemies);
          const gkClearMid = oppGK ? pointToSegmentDist(oppGK.x, oppGK.z, simArc.midX, simArc.midZ, oppGoalX, gz).dist : 3.0;
          const gkClearGoal = oppGK ? dist2D(oppGK.x, oppGK.z, oppGoalX, gz) : 3.0;
          const gkBestBonus = ci === 0 ? 0.55 : 0;

          const arcScore =
            Math.min(seg1Clear, seg2Clear) * 1.45 +
            clamp(gkClearMid / 2.2, 0, 1.2) * 1.05 +
            clamp(gkClearGoal / 2.5, 0, 1.0) * 0.55 +
            gkBestBonus;

          if (arcScore > bestArcScore) {
            bestArcScore = arcScore;
            targetZ = gz;
            curveDirection = dirChoice;
            curveSpin = signedSpin;
            launchTargetX = b.x + Math.sin(launchYaw) * baseLen;
            launchTargetZ = b.z + Math.cos(launchYaw) * baseLen;
            finesseLaunchYaw = launchYaw;
            finesseLaunchDist = baseLen;
          }
        }
      }
      break;
    }
  }

  const aimYawPre = Math.atan2(oppGoalX - b.x, targetZ - b.z);
  const prePostureDelta = Math.abs(normalizeAngle(aimYawPre - p.yaw));
  const estFoot: PreferredFoot =
    prePostureDelta < 0.5 ? p.preferredFoot : normalizeAngle(aimYawPre - p.yaw) > 0 ? 'left' : 'right';
  const isWeakFootPre = estFoot !== p.preferredFoot;
  const strideSpeed = Math.hypot(p.vx, p.vz);

  // Realistic non-"superman" gentle ~10% calibration: requires balance, preferred foot, open posture, and respects TOP_A post A risk
  const balanceScatterMult =
    1.08 +
    (strideSpeed > 3.6 ? (strideSpeed - 3.6) * 0.14 : 0) +
    (nearestEnemyDist < 2.0 ? (2.0 - nearestEnemyDist) * 0.12 : 0) +
    (isWeakFootPre ? 0.16 : 0) +
    (shotEval.heightZone === 'TOP_A' || shotHeightMode === 'HIGH' ? 0.24 : 0);
  const postureScatterMult =
    prePostureDelta <= 0.36
      ? 0.72
      : prePostureDelta <= 0.60
        ? 1.02
        : clamp(1.28 + (prePostureDelta - 0.60) * 0.68, 1.28, 2.05);
  const speedRatio = clamp(baseSpeed / config.physics.highShotSpeed, 0.40, 1.05);
  // True Power-vs-Accuracy law: LIGHT = tightest precision, MEDIUM = high precision, HIGH = wide scatter & crossbar risk
  const powerScatterCurve =
    speedRatio <= 0.56
      ? 0.24
      : speedRatio <= 0.78
        ? 0.48 + ((speedRatio - 0.56) / 0.22) * 0.22
        : 1.08 + Math.pow((speedRatio - 0.78) / 0.27, 1.25) * 0.92;
  const powerScatter =
    powerScatterCurve * expPrecision * postureScatterMult * balanceScatterMult;
  const zJitter = (rng() - 0.5) * powerScatter;
  const riskyPostAttempt =
    tier === 'HIGH' ||
    shotEval.heightZone === 'TOP_A' ||
    shotHeightMode === 'HIGH' ||
    prePostureDelta > 0.45 ||
    isWeakFootPre ||
    strideSpeed > 4.0;
  // Allow HIGH power / TOP_A / off-balance / weak-foot shots to graze posts or miss wide realistically
  const basePostSafeFrac = tier === 'HIGH' ? 0.56 : riskyPostAttempt ? 0.515 : sit.distGoal < 6.8 ? 0.46 : 0.45;
  const angleSafetyBias = existingNote?.angleSafetyBias ?? 0;
  const postSafeFrac = clamp(basePostSafeFrac - angleSafetyBias * 0.35, 0.40, 0.58);
  const finalTargetZ = clamp(targetZ + zJitter, -GOAL_WIDTH * postSafeFrac, GOAL_WIDTH * postSafeFrac);
  const yVariance =
    tier === 'HIGH'
      ? 0.54
      : shotEval.heightZone === 'TOP_A'
        ? 0.26
        : prePostureDelta > 0.52
          ? 0.24 * clamp(prePostureDelta, 0.5, 1.4)
          : 0.08;
  const finalTargetY =
    chosenStyle === 'LOW_DRIVEN'
      ? clamp(targetY + (rng() - 0.5) * 0.08, 0.16, 0.36)
      : tier === 'HIGH' || shotEval.heightZone === 'TOP_A' || prePostureDelta > 0.52
        ? clamp(
            targetY + (rng() - 0.44) * yVariance,
            0.16,
            GOAL_HEIGHT + (tier === 'HIGH' || shotEval.heightZone === 'TOP_A' || prePostureDelta > 0.7 ? 0.24 : -0.02)
          )
        : targetY;
  // Realistic strike speed calibration when off-balance or rushing + learned powerBias
  const gentlePaceCalib = strideSpeed > 3.8 || prePostureDelta > 0.45 ? 0.93 : 0.96;
  const shotPowerBiasMult = clamp(1 + (existingNote?.powerBias ?? 0), 0.88, 1.12);
  const calibratedBaseSpeed = baseSpeed * gentlePaceCalib * shotPowerBiasMult;
  let finalLaunchX = oppGoalX;
  let finalLaunchZ = finalTargetZ;
  if (chosenStyle === 'FINESSE_CURVE') {
    const jitterYaw = zJitter / Math.max(2.0, finesseLaunchDist);
    const adjYaw = normalizeAngle(finesseLaunchYaw + jitterYaw);
    finalLaunchX = b.x + Math.sin(adjYaw) * finesseLaunchDist;
    finalLaunchZ = b.z + Math.cos(adjYaw) * finesseLaunchDist;
    if (!Number.isFinite(finalLaunchX) || !Number.isFinite(finalLaunchZ)) {
      finalLaunchX = launchTargetX;
      finalLaunchZ = launchTargetZ;
    }
  }

  const actualHeightTier: ShotHeightZone =
    finalTargetY >= 1.38 ? 'TOP_A' : finalTargetY >= 0.52 ? 'MID' : 'LOW';
  const actualShotHeightMode: 'LOW' | 'MID' | 'HIGH' =
    actualHeightTier === 'TOP_A' ? 'HIGH' : actualHeightTier === 'LOW' ? 'LOW' : 'MID';
  const actualCornerZone: ShotPostZone =
    Math.abs(finalTargetZ) < 0.72
      ? 'CENTER'
      : Math.abs(p.z) >= 0.45 && Math.sign(finalTargetZ) === Math.sign(p.z)
        ? 'NEAR'
        : 'FAR';
  const actualCornerLabel =
    actualCornerZone === 'CENTER'
      ? actualHeightTier === 'TOP_A'
        ? 'Chính diện tầm cao'
        : actualHeightTier === 'LOW'
          ? 'Chính diện sệt'
          : 'Chính diện tầm trung'
      : actualCornerZone === 'NEAR'
        ? actualHeightTier === 'TOP_A'
          ? 'Góc gần chữ A'
          : actualHeightTier === 'LOW'
            ? 'Góc gần sệt'
            : 'Góc gần tầm trung'
        : actualHeightTier === 'TOP_A'
          ? 'Góc xa chữ A'
          : actualHeightTier === 'LOW'
            ? 'Góc xa sệt'
            : 'Góc xa tầm trung';

  hooks.shootBall(
    p,
    oppGoalX,
    finalTargetY,
    finalTargetZ,
    calibratedBaseSpeed,
    shotEval.goalProb,
    tier,
    curveSpin,
    chosenStyle,
    sit,
    false,
    {
      launchTargetX: finalLaunchX,
      launchTargetZ: finalLaunchZ,
      curveDirection,
      shotHeightMode: actualShotHeightMode,
      isOneTouch,
      aimPointsExp: expPoints,
      bestCornerLabel: actualCornerLabel,
      shotCornerZone: actualCornerZone,
      shotHeightTier: actualHeightTier,
      scatterAlreadyApplied: true,
    }
  );
}

function handleBallPossessionDecision(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  clockSec: number,
  dt: number,
  config: BookGameConfig,
  notes: LearningNotesStore,
  runtime: OutfieldRuntimeState,
  nearestEnemy: PlayerEntity | undefined,
  nearestEnemyDist: number,
  hooks: OutfieldHooks,
  rng: RandomFn
) {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const distGoal = dist2D(p.x, p.z, oppGoalX, 0);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  const oppGK = enemies.find((e) => e.role === 'GK');
  const nearestOutfieldEnemy = enemies
    .filter((e) => e.role !== 'GK')
    .sort((a, c) => dist2D(p.x, p.z, a.x, a.z) - dist2D(p.x, p.z, c.x, c.z))[0];
  const nearestOutfieldEnemyDist = nearestOutfieldEnemy
    ? dist2D(p.x, p.z, nearestOutfieldEnemy.x, nearestOutfieldEnemy.z)
    : 99;

  const isReceivingFriendlyPass =
    b.lastTouchTeam === p.team &&
    b.lastTouchPlayerId !== p.id &&
    runtime.lastCarrierId !== p.id;
  const isDecisiveIncoming = Boolean(b.isDecisiveAssist) && isReceivingFriendlyPass;

  hooks.onBallTouched(p);
  if (runtime.giveAndGoState) {
    delete runtime.giveAndGoState[p.id];
  }

  if (runtime.lastCarrierId === p.id) {
    runtime.carrierTouchCount += 1;
  } else {
    runtime.lastCarrierId = p.id;
    runtime.carrierTouchCount = 1;
  }

  const giveAndGoIds = new Set<string>();
  if (runtime.giveAndGoState) {
    for (const [id, gg] of Object.entries(runtime.giveAndGoState)) {
      if (clockSec <= gg.untilSec) giveAndGoIds.add(id);
    }
  }

  const bestPass = findBestPassTarget(
    p,
    players,
    half,
    clockSec,
    runtime.lastPassFromId,
    runtime.lastPassSimSec,
    config,
    notes,
    giveAndGoIds
  );
  const curBestLane = bestPass ? bestPass.laneOpen : getBestCurrentPassLane(p, enemies, players);
  const bestPassEffectiveLane = bestPass
    ? bestPass.loft
      ? Math.max(bestPass.laneOpen, bestPass.mateSpace >= 1.95 ? 0.75 : 0.62)
      : bestPass.laneOpen
    : 0;
  notes.updateActiveDribbleTouch(p.id, clockSec, curBestLane);

  if (
    nearestOutfieldEnemy &&
    nearestOutfieldEnemy.stumbleTimer <= 0
  ) {
    const nutmegSit = classifyDribbleSituation(p, dir, nearestOutfieldEnemyDist, curBestLane);
    const nutmegNote = notes.getDribbleNote(nutmegSit.key);
    const maxNutmegDist = nutmegNote?.activeStyle === 'NUTMEG_DRIBBLE' ? 1.85 : 1.5;
    if (nearestOutfieldEnemyDist < maxNutmegDist) {
      const toEnemyX = nearestOutfieldEnemy.x - p.x;
      const toEnemyZ = nearestOutfieldEnemy.z - p.z;
      const forwardDot = toEnemyX * dir;
      const baseNutmegRate = config.outfieldAI.nutmegAttemptRate;
      const effectiveNutmegRate =
        baseNutmegRate <= 0
          ? 0
          : nutmegNote?.activeStyle === 'NUTMEG_DRIBBLE'
            ? clamp(baseNutmegRate * (1.45 + nutmegNote.points * 0.08), baseNutmegRate, 0.88)
            : nutmegNote?.avoidStyles.includes('NUTMEG_DRIBBLE')
              ? baseNutmegRate * (nutmegNote.failStreak > 0 ? 0.12 : 0.25)
              : nutmegNote && nutmegNote.points >= 4 && nutmegNote.failStreak === 0
                ? baseNutmegRate * 0.6
                : baseNutmegRate;
      if (forwardDot > 0.20 && rng() < effectiveNutmegRate) {
        nearestOutfieldEnemy.stumbleTimer = 1.15;
        nearestOutfieldEnemy.animState = 'nutmegged';
        nearestOutfieldEnemy.lastActionLabel = 'Bị xỏ háng!';
        const d = Math.max(0.1, Math.hypot(toEnemyX, toEnemyZ));
        b.vx = (toEnemyX / d) * 8.4;
        b.vz = (toEnemyZ / d) * 8.4;
        b.vy = 0.1;
        b.lastTouchTeam = p.team;
        b.lastTouchPlayerId = p.id;
        b.isFootPass = false;
        p.cooldown = 0.28;
        p.animState = 'pass';
        p.actionDuration = 0.25;
        p.actionTimer = 0.25;
        p.lastActionLabel = 'Kỹ thuật xỏ háng!';
        hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} xỏ háng qua người!`);
        notes.startNutmegDribble(p, dir, clockSec, nearestOutfieldEnemyDist, curBestLane);
        hooks.playKickSound(0.4);
        return;
      }
    }
  }

  const shotEval = evaluateShotChance(p, players, half, config.gkAI.handReachMeters);
  const shotStyleCheck = evaluateBestShotStyle(p, shotEval, players, b.y, half, notes, nearestEnemyDist, false);
  const ownShotSit = classifyShotSituation(p, dir, oppGK, nearestEnemyDist, b.y);
  const ownShotNote = notes.getShotNote(ownShotSit.key, ownShotSit.legacyKey);
  const ownNoteStyleAvoided = Boolean(ownShotNote?.avoidStyles.includes(shotStyleCheck.bestStyle));
  const ownSitPriorityAdj = ownShotNote
    ? ownShotNote.points >= 4 && ownShotNote.failStreak === 0
      ? clamp(0.03 + ownShotNote.points * 0.009, 0.04, 0.11)
      : ownNoteStyleAvoided || ownShotNote.failStreak >= 2
        ? -0.14
        : ownShotNote.failStreak > 0 && ownShotNote.activeStyle !== shotStyleCheck.bestStyle
          ? -0.06
          : 0
    : 0;
  const effectiveOwnGoalProb = clamp(shotEval.goalProb + ownSitPriorityAdj, 0, 0.97);
  const preDribbleOpt = evaluateBestDribbleVector(
    p,
    enemies,
    players,
    half,
    curBestLane,
    nearestOutfieldEnemyDist,
    notes,
    config.outfieldAI.dribbleUnmarkedDist
  );

  const squareCrossBonus = config.outfieldAI.squareCrossBonus;
  const squareCrossMinGain = clamp(0.09 - squareCrossBonus * 0.27, -0.04, 0.08);
  const bestMateShot = findBestTeamShotTeammate(
    p,
    {
      ...shotEval,
      goalProb: effectiveOwnGoalProb,
    },
    players,
    half,
    config.gkAI.handReachMeters,
    notes,
    squareCrossBonus
  );
  const shotBlockedDirectly = shotEval.laneOpen < 0.46 && distGoal < 12.5;
  const gkGoldenError = shotEval.gkGap >= 1.90 && shotEval.laneOpen >= 0.60 && distGoal < 17.5;
  const gkWideOpenPunish = Boolean(
    oppGK &&
      shotEval.laneOpen >= 0.52 &&
      distGoal < 21.5 &&
      (shotEval.gkGap >= 2.15 || dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 2.45 || Math.abs(oppGK.z) > 1.28)
  );
  const canLongPunishGK =
    config.outfieldAI.dribbleToCloseShotDist === 0 && shotEval.isLongOpenShot && distGoal <= 23.0;
  const canPunishOpenGoal = Boolean(
    gkWideOpenPunish &&
      (nearestOutfieldEnemyDist >= 1.85 || shotEval.laneOpen >= 0.58) &&
      (effectiveOwnGoalProb >= 0.30 || shotStyleCheck.bestProb >= 0.35 || canLongPunishGK) &&
      shotStyleCheck.shotAngleDeg < 58 &&
      distGoal < 21.5
  );
  const gkOutOfGoalForCloseDribble = Boolean(
    oppGK &&
      shotEval.laneOpen >= 0.62 &&
      (shotEval.gkGap >= 2.55 || dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 2.6 || Math.abs(oppGK.z) > 1.35) &&
      (effectiveOwnGoalProb >= 0.32 || shotStyleCheck.bestProb >= 0.36 || canLongPunishGK)
  );
  const minShotProb = Math.max(0.41, config.outfieldAI.shotThreshold * 0.88);
  const frontPathClear = isFrontPathClearToGoal(p, enemies, oppGoalX, dir);
  const onlyGKAheadOpenSpace = isOnlyGKAheadOpenPath(p, enemies, oppGoalX, dir);
  const isFW = p.role === 'FW_L' || p.role === 'FW_R';
  const oppGKOutDist = oppGK ? dist2D(oppGK.x, oppGK.z, oppGoalX, 0) : 0;
  const oppGKDist = oppGK ? dist2D(p.x, p.z, oppGK.x, oppGK.z) : 99;
  const in1v1WithGK = Boolean(
    isFW && oppGK && frontPathClear && distGoal < 15.8 && (oppGKDist < 7.5 || oppGKOutDist > 2.25)
  );
  const openDiagonalForwardDribble =
    preDribbleOpt.clearance >= 2.10 &&
    Math.sin(preDribbleOpt.yaw) * dir >= 0.42 &&
    nearestOutfieldEnemyDist >= Math.max(2.6, config.outfieldAI.dribbleUnmarkedDist * 0.68);
  const driveInsideTargetDist =
    isFW && (frontPathClear || onlyGKAheadOpenSpace)
      ? Math.min(config.outfieldAI.dribbleToCloseShotDist, 9.2)
      : config.outfieldAI.dribbleToCloseShotDist;
  const hasOpenThroughAssist = Boolean(
    bestPass &&
      bestPass.isThrough &&
      bestPassEffectiveLane >= 0.54 &&
      bestPass.mateSpace >= 1.95 &&
      bestPass.forwardGain > 0.14
  );
  const wantsCloseDribble =
    config.outfieldAI.dribbleToCloseShotDist > 0 &&
    (p.role !== 'CB' || p.x * dir >= 4.5) &&
    distGoal > driveInsideTargetDist &&
    (onlyGKAheadOpenSpace || frontPathClear || (openDiagonalForwardDribble && !hasOpenThroughAssist)) &&
    !gkOutOfGoalForCloseDribble &&
    effectiveOwnGoalProb < (distGoal >= 13.0 ? 0.65 : 0.66) &&
    preDribbleOpt.clearance >= (onlyGKAheadOpenSpace ? 1.15 : 1.65);

  const hasBetterPassOutlet = Boolean(
    (bestMateShot && bestMateShot.goalProb >= 0.28) || (bestPass && bestPass.laneOpen >= 0.54)
  );
  const hasDribbleOpening = preDribbleOpt.clearance >= 1.85;
  const spamProneFailingShot = Boolean(
    ownShotNote &&
      ownShotNote.failStreak >= 1 &&
      !(gkWideOpenPunish && shotEval.laneOpen >= 0.56 && shotStyleCheck.shotAngleDeg < 54 && effectiveOwnGoalProb >= 0.32) &&
      (ownNoteStyleAvoided ||
        ownShotNote.failStreak >= 2 ||
        shotStyleCheck.bestProb < minShotProb + 0.02) &&
      (shotStyleCheck.bestProb < minShotProb + 0.06 ||
        (ownShotNote.failStreak >= 2 && shotEval.goalProb < 0.64))
  );
  const suppressBlindShot =
    (shotStyleCheck.isBlindTightShot || spamProneFailingShot) &&
    (hasBetterPassOutlet || hasDribbleOpening);

  const clearGoalTurn = () => {
    if (runtime.goalTurnState) delete runtime.goalTurnState[p.id];
  };

  const goalAimYaw = Math.atan2(oppGoalX - p.x, shotEval.bestZ - p.z);
  const footIdealBias = p.preferredFoot === 'left' ? -0.10 : 0.10;
  const preferredFaceYaw = normalizeAngle(goalAimYaw + footIdealBias);
  const rawGoalDelta = normalizeAngle(goalAimYaw - p.yaw);
  const shotFacingErr = Math.abs(rawGoalDelta);
  const footShiftDir = p.preferredFoot === 'left' ? 1 : -1;
  const performGoalFacingPivot = () => {
    runtime.goalTurnState ??= {};
    runtime.goalTurnState[p.id] = {
      targetYaw: preferredFaceYaw,
      untilSec: clockSec + 0.36,
    };

    // Choose gradual rotation direction; when nearly 180 deg back-to-goal, open onto preferred foot side
    const turnSign =
      shotFacingErr > 2.35
        ? -footShiftDir
        : Math.sign(normalizeAngle(preferredFaceYaw - p.yaw)) || -footShiftDir;
    const stepYaw = normalizeAngle(p.yaw + turnSign * Math.min(shotFacingErr, 0.55));
    let touchYaw = normalizeAngle(stepYaw + footShiftDir * (shotFacingErr > 0.72 ? 0.24 : 0.15));
    if (shotFacingErr <= 0.65) {
      // Final fine step nudges ball gently into the preferred-foot striking pocket ahead of the shooter
      touchYaw = normalizeAngle(goalAimYaw + footShiftDir * 0.16);
    }
    if (nearestEnemy && nearestEnemyDist < 2.3) {
      const awayFromEnemyYaw = Math.atan2(p.x - nearestEnemy.x, p.z - nearestEnemy.z);
      const sideDelta = normalizeAngle(awayFromEnemyYaw - touchYaw);
      touchYaw = normalizeAngle(touchYaw + clamp(sideDelta * 0.30, -0.45, 0.45));
    }

    const dx = Math.sin(touchYaw);
    const dz = Math.cos(touchYaw);
    const keepDist = shotFacingErr > 0.85 ? 0.28 : 0.32;
    const keepX = clamp(p.x + dx * keepDist, -HALF_L + 0.85, HALF_L - 0.85);
    const keepZ = clamp(p.z + dz * keepDist, -HALF_W + 0.85, HALF_W - 0.85);
    const pivotBallSpeed = clamp(1.55 + (1 - clamp(shotFacingErr / Math.PI, 0, 1)) * 0.75, 1.50, 2.30);
    b.x = b.x * 0.40 + keepX * 0.60;
    b.z = b.z * 0.40 + keepZ * 0.60;
    b.vx = dx * pivotBallSpeed;
    b.vz = dz * pivotBallSpeed;
    b.vy = 0;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isFootPass = false;
    p.targetYaw = preferredFaceYaw;
    // Gradual yaw nudge on touch; smooth continuous turn happens across frames at 3.5 rad/s
    p.yaw = moveAngleToward(p.yaw, preferredFaceYaw, 0.06);
    p.cooldown = 0.13;
    p.animState = 'dribble';
    p.lastActionLabel =
      shotFacingErr > 0.72
        ? 'Xoay người từ từ hướng khung thành!'
        : `Chỉnh bóng sang chân ${p.preferredFoot === 'left' ? 'trái' : 'phải'} chuẩn bị sút!`;
  };

  const maxNormalShotFacing = distGoal < 3.0 ? 0.58 : 0.44;
  const needsPreferredFootSetup =
    shotStyleCheck.bestStyle === 'FINESSE_CURVE' &&
    shotFacingErr > 0.34 &&
    nearestEnemyDist > 1.75;

  const goldenMateOverrideThreshold = clamp(0.94 - squareCrossBonus * 0.25, 0.78, 0.92);
  const instantGoldenShoot =
    !shotBlockedDirectly &&
    !suppressBlindShot &&
    effectiveOwnGoalProb >= 0.74 &&
    !(
      bestMateShot &&
      (bestMateShot.goalProb >= goldenMateOverrideThreshold ||
        (bestMateShot.goalProb >= 0.78 && bestMateShot.goalProb >= effectiveOwnGoalProb + 0.08)) &&
      effectiveOwnGoalProb < 0.84
    );

  if (instantGoldenShoot) {
    const canImmediateOneTouch =
      isDecisiveIncoming && runtime.carrierTouchCount === 1 && shotFacingErr <= 1.42;
    if (!canImmediateOneTouch && (shotFacingErr > maxNormalShotFacing || needsPreferredFootSetup)) {
      if (nearestEnemyDist < 1.45 && shotFacingErr > 1.20 && bestPass && bestPass.laneOpen >= 0.56) {
        // Lay off instead of forcing a back-to-goal turn into a tackle
      } else {
        performGoalFacingPivot();
        return;
      }
    } else {
      clearGoalTurn();
      notes.finalizeDribbleOnRelease(p, shotEval.laneOpen, true);
      const is1Touch = runtime.carrierTouchCount === 1 && (isDecisiveIncoming || gkGoldenError);
      executeTacticalShot(p, shotEval, players, b, half, config, notes, nearestEnemyDist, is1Touch, hooks, rng);
      return;
    }
  }

  const keepOpenGoalOwnShot = Boolean(
    gkWideOpenPunish &&
      !shotBlockedDirectly &&
      effectiveOwnGoalProb >= 0.42 &&
      (p.role !== 'CB' || p.x * dir >= 3.0) &&
      !(
        bestMateShot &&
        dist2D(bestMateShot.mate.x, bestMateShot.mate.z, oppGoalX, 0) < distGoal - 0.8 &&
        bestMateShot.goalProb >= Math.max(0.68, effectiveOwnGoalProb + 0.14)
      )
  );

  const gk1v1MatePriority = Boolean(
    in1v1WithGK &&
      bestMateShot &&
      bestMateShot.goalProb >= Math.max(0.45, effectiveOwnGoalProb - 0.02)
  );

  if (
    bestMateShot &&
    !keepOpenGoalOwnShot &&
    !(onlyGKAheadOpenSpace && (bestMateShot.mate.x - p.x) * dir < -0.5) &&
    (!wantsCloseDribble ||
      gk1v1MatePriority ||
      (bestMateShot.goalProb >= 0.78 &&
        dist2D(bestMateShot.mate.x, bestMateShot.mate.z, oppGoalX, 0) < distGoal - 1.2) ||
      (bestMateShot.goalProb >= 0.62 &&
        bestMateShot.goalProb > effectiveOwnGoalProb + 0.08 &&
        dist2D(bestMateShot.mate.x, bestMateShot.mate.z, oppGoalX, 0) < 12.5)) &&
    (gk1v1MatePriority ||
      bestMateShot.goalProb > effectiveOwnGoalProb + squareCrossMinGain ||
      ((shotBlockedDirectly || suppressBlindShot) && bestMateShot.goalProb >= 0.30))
  ) {
    const sqLane = bestMateShot.laneOpen;
    // Direct target on the teammate's actual spot (no empty-space forward offset)
    const aimX = clamp(
      bestMateShot.mate.x + clamp(bestMateShot.mate.vx * 0.08, -0.22, 0.22),
      -HALF_L + 1.25,
      HALF_L - 1.25
    );
    const aimZ = clamp(
      bestMateShot.mate.z + clamp(bestMateShot.mate.vz * 0.08, -0.22, 0.22),
      -HALF_W + 1.25,
      HALF_W - 1.25
    );
    const sqDist = dist2D(p.x, p.z, aimX, aimZ);
    const sqFwdGain = ((aimX - p.x) * dir) / 14;
    const sqSit = classifyPassSituation(sqDist, sqLane, nearestEnemyDist, sqFwdGain);
    const sqNote = notes.getPassNote(sqSit.key);
    const sqSpace = minDistToPlayers(aimX, aimZ, enemies, true);
    const sqFrontBlockerClose = enemies.some((e) => {
      if (e.role === 'GK') return false;
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, aimX, aimZ);
      return seg.t > 0.04 && seg.t < 0.38 && seg.dist < 1.25;
    });

    const sqGroundEval = evaluatePassArrivalAndIntercept(
      p,
      bestMateShot.mate,
      enemies,
      aimX,
      aimZ,
      distGoal < 14.5 ? computeSquareCrossSpeed(sqDist).speed : 11.0,
      false,
      b.y,
      config.physics.gravity,
      false
    );
    const sqLoftCandidate =
      sqDist >= 4.2 && (bestMateShot.loft || (sqFrontBlockerClose && sqSpace >= 2.10));
    const sqLoftEval = sqLoftCandidate
      ? evaluatePassArrivalAndIntercept(
          p,
          bestMateShot.mate,
          enemies,
          aimX,
          aimZ,
          10.0,
          true,
          b.y,
          config.physics.gravity,
          false
        )
      : null;

    let passLoft = Boolean(
      sqLoftEval &&
        !sqLoftEval.incomingSideMarked &&
        sqLoftEval.landingRaceMarginSec >= 0.08 &&
        sqLoftEval.catchSuccessProb >= Math.max(0.50, sqGroundEval.catchSuccessProb + 0.08)
    );
    let passStyle: PassStyle = passLoft
      ? 'THROUGH_LOB'
      : distGoal < 14.5
        ? 'SQUARE_CROSS'
        : 'MEDIUM_RELAY';

    let skipFailedSquareCross = false;
    if (
      (passLoft && (!sqLoftEval || sqLoftEval.incomingSideMarked || sqLoftEval.catchSuccessProb < 0.48)) ||
      (!passLoft && (sqGroundEval.frontBlockerClose || sqGroundEval.incomingSideMarked || sqGroundEval.catchSuccessProb < 0.40))
    ) {
      skipFailedSquareCross = true;
    } else if (passStyle === 'THROUGH_LOB' && sqNote?.avoidStyles.includes('THROUGH_LOB') && sqNote.activeStyle !== 'THROUGH_LOB') {
      if (sqNote.activeStyle === 'MEDIUM_RELAY' && !sqFrontBlockerClose && sqLane >= 0.52 && sqGroundEval.catchSuccessProb >= 0.46) {
        passStyle = 'MEDIUM_RELAY';
        passLoft = false;
      } else if (sqNote.activeStyle === 'SHORT_SAFE' && sqDist <= 8.5 && !sqFrontBlockerClose && sqLane >= 0.52 && sqGroundEval.catchSuccessProb >= 0.46) {
        passStyle = 'SHORT_SAFE';
        passLoft = false;
      } else if (sqNote.activeStyle === 'BACK_SHIELD_PASS' && (aimX - p.x) * dir <= 1.2 && !sqFrontBlockerClose && sqLane >= 0.56) {
        passStyle = 'BACK_SHIELD_PASS';
        passLoft = false;
      }
    } else if (passStyle === 'SQUARE_CROSS' && sqNote && sqNote.avoidStyles.includes('SQUARE_CROSS') && sqNote.activeStyle !== 'SQUARE_CROSS') {
      if (
        sqNote.activeStyle === 'THROUGH_LOB' &&
        !sqNote.avoidStyles.includes('THROUGH_LOB') &&
        sqDist >= 4.2 &&
        sqLoftEval &&
        !sqLoftEval.incomingSideMarked &&
        sqLoftEval.landingRaceMarginSec >= 0.08 &&
        sqLoftEval.catchSuccessProb >= 0.50
      ) {
        passStyle = 'THROUGH_LOB';
        passLoft = true;
      } else if (sqNote.activeStyle === 'THROUGH_GROUND' && !sqFrontBlockerClose && sqFwdGain > 0.04 && sqLane >= 0.60) {
        passStyle = 'THROUGH_GROUND';
        passLoft = false;
      } else if (sqNote.activeStyle === 'LONG_DIRECT' && !sqFrontBlockerClose && sqDist >= 10.5 && sqLane >= 0.52) {
        passStyle = 'LONG_DIRECT';
        passLoft = false;
      } else if (sqNote.activeStyle === 'SHORT_SAFE' && !sqFrontBlockerClose && sqDist <= 8.5) {
        passStyle = 'SHORT_SAFE';
      } else if (sqNote.activeStyle === 'MEDIUM_RELAY' && !sqFrontBlockerClose) {
        passStyle = 'MEDIUM_RELAY';
      } else if (sqNote.activeStyle === 'BACK_SHIELD_PASS' && !sqFrontBlockerClose && (aimX - p.x) * dir <= 1.2 && sqLane >= 0.56) {
        passStyle = 'BACK_SHIELD_PASS';
      } else if (sqNote.points === 0 && sqNote.failStreak > 0 && effectiveOwnGoalProb >= minShotProb && !shotBlockedDirectly && !suppressBlindShot) {
        skipFailedSquareCross = true;
      }
    }

    if (!skipFailedSquareCross) {
      clearGoalTurn();
      notes.finalizeDribbleOnRelease(p, sqLane, false);
      const isFarPostLoftCross =
        passLoft &&
        p.role !== 'CB' &&
        Math.abs(p.z) >= 2.9 &&
        p.x * dir >= dir * (HALF_L - BOX_DEPTH) * dir - 3.6 &&
        bestMateShot.mate.z * p.z < -0.35 &&
        (oppGoalX - bestMateShot.mate.x) * dir <= BOX_DEPTH + 4.4;
      const sqLoftPlan = passLoft
        ? computeBallisticLoftPass(
            config.physics.gravity,
            b.y,
            sqDist,
            false,
            isFarPostLoftCross ? 2.35 : undefined
          )
        : null;
      let sqSpeed = sqLoftPlan
        ? sqLoftPlan.speed
        : passStyle === 'SQUARE_CROSS'
          ? computeSquareCrossSpeed(sqDist).speed
          : computeCalibratedPassSpeed(
              config.physics.turfFriction,
              sqDist,
              false,
              sqLane,
              sqSpace,
              nearestEnemyDist,
              false,
              config.physics
            ).speed;
      if (sqNote) {
        sqSpeed = sqLoftPlan
          ? clamp(sqSpeed * clamp(sqNote.speedAdjustMult ?? 1, 0.90, 1.12), 4.2, 22.5)
          : clamp(sqSpeed * (sqNote.speedAdjustMult ?? 1), 4.8, 24.5);
      }
      const isDecisivePass = bestMateShot.goalProb >= 0.52 || passStyle === 'SQUARE_CROSS' || isFarPostLoftCross;
      const sqVy = sqLoftPlan ? sqLoftPlan.vy : passStyle === 'SQUARE_CROSS' ? 0.06 : 0.24;
      notes.startPassEvaluation(p, dir, 'PLAY', clockSec, bestMateShot.mate, passStyle, sqLane, nearestEnemyDist, aimX, aimZ, sqSpeed);
      hooks.kickBall(p, aimX, aimZ, sqSpeed, sqVy, 'pass', 0, bestMateShot.mate, isDecisivePass);
      scheduleGiveAndGoRun(p, bestMateShot.mate, aimX, aimZ, dir, enemies, players, clockSec, runtime);
      p.lastActionLabel = isFarPostLoftCross
        ? 'Tạt bổng cột 2 cho đồng đội đánh đầu!'
        : passStyle === 'SQUARE_CROSS'
          ? 'Căng ngang sệt mạnh thẳng đồng đội!'
          : 'Chuyền đồng đội tỷ lệ ghi bàn cao hơn!';
      hooks.setFocusSummary(
        isFarPostLoftCross
          ? `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} tạt bổng cột 2 cho #${bestMateShot.mate.number}`
          : `#${p.number} ${passStyle === 'SQUARE_CROSS' ? 'căng ngang sệt mạnh' : 'chuyền'} thẳng cho #${bestMateShot.mate.number} (${Math.round(bestMateShot.goalProb * 100)}% ăn bàn)`
      );
      return;
    }
  }

  const gkAdvancingForOneTouch = Boolean(oppGK && oppGKOutDist > 2.25);
  const canOneTouchDecisive =
    runtime.carrierTouchCount === 1 &&
    (isDecisiveIncoming || gkAdvancingForOneTouch) &&
    !shotBlockedDirectly &&
    distGoal < 14.8 &&
    effectiveOwnGoalProb >= (isDecisiveIncoming ? 0.34 : 0.42) &&
    shotEval.laneOpen >= 0.40;

  if (
    canOneTouchDecisive ||
    (!suppressBlindShot &&
      runtime.carrierTouchCount === 1 &&
      (isDecisiveIncoming || gkGoldenError) &&
      effectiveOwnGoalProb >= 0.46 &&
      shotEval.laneOpen >= 0.50 &&
      distGoal < 17.5)
  ) {
    const oneTouchFacingLimit = isDecisiveIncoming ? 1.50 : 0.48;
    if (shotFacingErr > oneTouchFacingLimit) {
      performGoalFacingPivot();
      return;
    }
    clearGoalTurn();
    notes.finalizeDribbleOnRelease(p, shotEval.laneOpen, true);
    executeTacticalShot(p, shotEval, players, b, half, config, notes, nearestEnemyDist, true, hooks, rng);
    return;
  }

  // Distant shot gate (>=13m): strictly shoot only when a corner achieves >= 65% goal probability (or goal is empty / slider = 0)
  const longShot65GateBlocked =
    distGoal >= 13.0 &&
    config.outfieldAI.dribbleToCloseShotDist > 0 &&
    !gkWideOpenPunish &&
    effectiveOwnGoalProb < 0.65 &&
    shotStyleCheck.bestProb < 0.65;

  // Far-post (cột 2) lofted cross when far/wide & blocked centrally with an open far-post teammate inside box
  const oppBoxLineForCrossX = dir * (HALF_L - BOX_DEPTH);
  const inWideCrossPocket =
    p.role !== 'CB' &&
    p.x * dir >= oppBoxLineForCrossX * dir - 3.6 &&
    Math.abs(p.z) >= 2.9 &&
    distGoal >= 5.2 &&
    (effectiveOwnGoalProb < 0.65 || shotBlockedDirectly || suppressBlindShot);
  const farPostCrossMate = inWideCrossPocket
    ? players
        .filter(
          (m) =>
            m.team === p.team &&
            m.id !== p.id &&
            !m.isEjected &&
            m.role !== 'GK' &&
            m.z * p.z < -0.35 &&
            (oppGoalX - m.x) * dir <= BOX_DEPTH + 4.4
        )
        .map((m) => {
          const aimX = clamp(m.x + m.vx * 0.22, -HALF_L + 1.5, HALF_L - 1.5);
          const aimZ = clamp(m.z + m.vz * 0.22, -HALF_W + 1.4, HALF_W - 1.4);
          const dCross = dist2D(p.x, p.z, aimX, aimZ);
          const mEval = evaluateShotChance(m, players, half, config.gkAI.handReachMeters);
          const loftEval = evaluatePassArrivalAndIntercept(
            p,
            m,
            enemies,
            aimX,
            aimZ,
            10.2,
            true,
            b.y,
            config.physics.gravity,
            false
          );
          return { m, aimX, aimZ, dCross, mEval, loftEval };
        })
        .filter(
          (c) =>
            c.dCross >= 4.0 &&
            !c.loftEval.incomingSideMarked &&
            !c.loftEval.enemyWinsLandingRace &&
            c.loftEval.landingRaceMarginSec >= -0.04 &&
            c.loftEval.catchSuccessProb >= 0.46 &&
            c.mEval.goalProb >= 0.34
        )
        .sort((a, c) => c.mEval.goalProb + c.loftEval.catchSuccessProb * 0.5 - (a.mEval.goalProb + a.loftEval.catchSuccessProb * 0.5))[0]
    : undefined;

  if (farPostCrossMate) {
    clearGoalTurn();
    notes.finalizeDribbleOnRelease(p, farPostCrossMate.loftEval.catchSuccessProb, false);
    const crossPlan = computeBallisticLoftPass(config.physics.gravity, b.y, farPostCrossMate.dCross, false, 2.35);
    notes.startPassEvaluation(
      p,
      dir,
      'PLAY',
      clockSec,
      farPostCrossMate.m,
      'THROUGH_LOB',
      farPostCrossMate.loftEval.catchSuccessProb,
      nearestOutfieldEnemyDist,
      farPostCrossMate.aimX,
      farPostCrossMate.aimZ,
      crossPlan.speed
    );
    hooks.kickBall(
      p,
      farPostCrossMate.aimX,
      farPostCrossMate.aimZ,
      crossPlan.speed,
      crossPlan.vy,
      'pass',
      0,
      farPostCrossMate.m,
      true
    );
    scheduleGiveAndGoRun(p, farPostCrossMate.m, farPostCrossMate.aimX, farPostCrossMate.aimZ, dir, enemies, players, clockSec, runtime);
    p.lastActionLabel = 'Tạt bổng cột 2 cho đồng đội đánh đầu!';
    hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} tạt bổng cột 2 cho #${farPostCrossMate.m.number}`);
    return;
  }

  if (
    !wantsCloseDribble &&
    !longShot65GateBlocked &&
    !shotBlockedDirectly &&
    !suppressBlindShot &&
    (((effectiveOwnGoalProb >= minShotProb || shotStyleCheck.bestProb >= minShotProb + 0.08) &&
      shotStyleCheck.bestProb >= minShotProb - 0.04 &&
      distGoal < 19.5) ||
      canLongPunishGK ||
      canPunishOpenGoal)
  ) {
    if (shotFacingErr > maxNormalShotFacing || needsPreferredFootSetup) {
      if (!(nearestOutfieldEnemyDist < 1.45 && shotFacingErr > 1.20 && bestPass && bestPass.laneOpen >= 0.56)) {
        performGoalFacingPivot();
        return;
      }
    } else {
      clearGoalTurn();
      notes.finalizeDribbleOnRelease(p, shotEval.laneOpen, true);
      executeTacticalShot(p, shotEval, players, b, half, config, notes, nearestEnemyDist, false, hooks, rng);
      return;
    }
  }

  const dribbleOpt = preDribbleOpt;
  const dribbleNote = notes.getDribbleNote(dribbleOpt.situation.key);
  const dribbleExp = dribbleNote ? dribbleNote.points : 0;
  const closeCtrlOffset = clamp(0.35 - dribbleExp * 0.008, 0.27, 0.35);
  const nearBoundary = Math.abs(p.z) > HALF_W - 2.6 || Math.abs(p.x) > HALF_L - 2.6;

  // Detect exhaustion lockout (no sprint/fast dribble until full stamina), trailing CB/MF, & close-pressing CB/MF
  const isCarrierExhausted =
    Boolean(runtime.exhaustedIds?.has(p.id)) || p.stamina <= 0.1;
  const chasingBehindCbMf = enemies.some(
    (e) =>
      (e.role === 'CB' || e.role === 'MF') &&
      !e.isEjected &&
      e.stumbleTimer <= 0 &&
      (p.x - e.x) * dir > 0.25 &&
      dist2D(p.x, p.z, e.x, e.z) < 5.8
  );
  const pressingCbMf = enemies
    .filter(
      (e) =>
        (e.role === 'CB' || e.role === 'MF') &&
        !e.isEjected &&
        e.stumbleTimer <= 0 &&
        dist2D(p.x, p.z, e.x, e.z) < 2.65 &&
        ((e.x - p.x) * dir >= -0.45 || dist2D(p.x, p.z, e.x, e.z) < 1.35)
    )
    .sort((a, c) => dist2D(p.x, p.z, a.x, a.z) - dist2D(p.x, p.z, c.x, c.z))[0];

  // Penalty box edge line ("vạch vôi") = golden FW shooting threshold
  const oppBoxLineX = dir * (HALF_L - BOX_DEPTH);
  const beforeOppBoxLine = (oppBoxLineX - p.x) * dir > 0.35;

  // Compute lateral chop away from pressing CB/MF's tackling foot & body toward a safe shooting/passing lane
  const computeOppositeChopYaw = (marker: PlayerEntity): number => {
    const footThreat = evaluateEnemyBodyAndFootThreat(marker, oppGoalX, dir);
    const threatX = marker.x + footThreat.strongFootShadeX * 0.9;
    const threatZ = marker.z + footThreat.strongFootShadeZ * 0.9;
    const goalYawBase = Math.atan2(oppGoalX - p.x, 0 - p.z);
    const toGoalX = Math.sin(goalYawBase);
    const toGoalZ = Math.cos(goalYawBase);
    const cross = toGoalX * (threatZ - p.z) - toGoalZ * (threatX - p.x);
    let awaySign = cross >= 0 ? -1 : 1;
    if (p.z > HALF_W - 2.6 && awaySign === 1) awaySign = -1;
    if (p.z < -HALF_W + 2.6 && awaySign === -1) awaySign = 1;

    const candOffsets = [awaySign * 0.78, awaySign * 1.12, awaySign * 0.48, -awaySign * 0.95];
    let bestYaw = dribbleOpt.yaw;
    let bestScore = -999;
    for (const off of candOffsets) {
      const cy = normalizeAngle(goalYawBase + off);
      const cx = Math.sin(cy);
      const cz = Math.cos(cy);
      const tx = p.x + cx * 1.45;
      const tz = p.z + cz * 1.45;
      if (Math.abs(tx) > HALF_L - 1.2 || Math.abs(tz) > HALF_W - 1.2) continue;
      const dFoot = dist2D(tx, tz, threatX, threatZ);
      const dAll = minDistToPlayers(tx, tz, enemies, true);
      const fwdGoal = Math.cos(off) * 0.35;
      const sc = dAll * 1.1 + dFoot * 0.65 + fwdGoal;
      if (sc > bestScore) {
        bestScore = sc;
        bestYaw = cy;
      }
    }
    return bestYaw;
  };

  const applyControlledDribbleTouch = (
    rawYaw: number,
    desiredSpeed: number,
    label: string,
    style: DribbleStyle,
    isFastDribble = false
  ) => {
    clearGoalTurn();
    let txYaw = normalizeAngle(rawYaw);
    let dx = Math.sin(txYaw);
    let dz = Math.cos(txYaw);
    if ((p.z > HALF_W - 2.4 && dz > 0) || (p.z < -HALF_W + 2.4 && dz < 0)) {
      txYaw = dribbleOpt.yaw;
      dx = Math.sin(txYaw);
      dz = Math.cos(txYaw);
    }
    if ((p.x > HALF_L - 2.4 && dx > 0) || (p.x < -HALF_L + 2.4 && dx < 0)) {
      txYaw = dribbleOpt.yaw;
      dx = Math.sin(txYaw);
      dz = Math.cos(txYaw);
    }
    const cappedSpeed = nearBoundary ? Math.min(desiredSpeed, 2.85) : desiredSpeed;
    const touchOffset = isFastDribble ? clamp(closeCtrlOffset + 0.30, 0.56, 0.70) : closeCtrlOffset;
    const keepCloseX = clamp(p.x + dx * touchOffset, -HALF_L + 0.9, HALF_L - 0.9);
    const keepCloseZ = clamp(p.z + dz * touchOffset, -HALF_W + 0.9, HALF_W - 0.9);
    b.x = b.x * (isFastDribble ? 0.28 : 0.42) + keepCloseX * (isFastDribble ? 0.72 : 0.58);
    b.z = b.z * (isFastDribble ? 0.28 : 0.42) + keepCloseZ * (isFastDribble ? 0.72 : 0.58);
    b.vx = dx * cappedSpeed;
    b.vz = dz * cappedSpeed;
    b.vy = 0;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isFootPass = false;
    p.targetYaw = txYaw;
    p.yaw = moveAngleToward(p.yaw, txYaw, 0.72);
    p.cooldown = isFastDribble ? 0.19 : 0.14;
    p.animState = 'dribble';
    p.lastActionLabel = label;
    if (isFastDribble) {
      runtime.fastDribbleUntilById ??= {};
      runtime.fastDribbleUntilById[p.id] = clockSec + 0.28;
      p.stamina = clamp(p.stamina - 3.5 * dt, 0, 100);
    }
    notes.beginOrContinueDribble(p, 'PLAY', clockSec, style, dribbleOpt.situation, curBestLane, dribbleOpt.bestFutureLane);
  };

  // Wing fast-dribble advance when far (>=10.2m), central lane blocked or <65% shot chance, and wide sideline lane is clear
  const wingSign = Math.abs(p.z) > 0.6 ? Math.sign(p.z) : 1;
  const wingTargetZ = wingSign * clamp(Math.max(Math.abs(p.z), 4.4), 4.2, HALF_W - 1.5);
  const wingTargetX = clamp(oppBoxLineX - dir * 1.4, -HALF_L + 2.0, HALF_L - 2.0);
  const wingAdvanceYaw = Math.atan2(wingTargetX - p.x, wingTargetZ - p.z);
  const wingClear = minDistToPlayers(
    p.x + Math.sin(wingAdvanceYaw) * 1.6,
    p.z + Math.cos(wingAdvanceYaw) * 1.6,
    enemies,
    true
  );
  const hasImmediateThroughPass = Boolean(
    bestPass &&
      bestPass.isThrough &&
      bestPassEffectiveLane >= 0.54 &&
      bestPass.mateSpace >= 1.95 &&
      bestPass.forwardGain > 0.14
  );
  const canWingFastDribble = Boolean(
    !isCarrierExhausted &&
      p.stamina > 8 &&
      p.role !== 'CB' &&
      !nearBoundary &&
      !hasImmediateThroughPass &&
      distGoal >= 10.2 &&
      (p.x * dir >= 0.5 || Math.abs(p.z) >= 2.6) &&
      (nearestOutfieldEnemyDist >= config.outfieldAI.dribbleUnmarkedDist * 0.55 ||
        shotBlockedDirectly ||
        Math.abs(p.z) >= 2.8) &&
      (!frontPathClear || effectiveOwnGoalProb < 0.65) &&
      (shotBlockedDirectly || nearestOutfieldEnemyDist < 3.6 || !frontPathClear) &&
      beforeOppBoxLine &&
      wingClear >= 2.10
  );

  // Fast Dribble (+0.26) when trailing enemy CB/MF is detected behind carrier and path toward box line is clear
  const canFastDribbleTowardBoxLine = Boolean(
    !isCarrierExhausted &&
      p.stamina > 8 &&
      p.role !== 'GK' &&
      !nearBoundary &&
      chasingBehindCbMf &&
      !pressingCbMf &&
      beforeOppBoxLine &&
      (frontPathClear || (openDiagonalForwardDribble && preDribbleOpt.clearance >= 1.95))
  );

  // Breakaway Fast Dribble when opponent half ahead has ONLY GK blocking (even with defender chasing closely behind)
  const canBreakawayFastDribble = Boolean(
    onlyGKAheadOpenSpace &&
      config.outfieldAI.dribbleToCloseShotDist > 0 &&
      !isCarrierExhausted &&
      p.stamina > 6 &&
      !nearBoundary &&
      !gkWideOpenPunish &&
      !canPunishOpenGoal &&
      !gkOutOfGoalForCloseDribble &&
      distGoal > 9.2 &&
      effectiveOwnGoalProb < 0.65
  );

  if (wantsCloseDribble || canFastDribbleTowardBoxLine || canWingFastDribble || canBreakawayFastDribble) {
    const targetBoxZ = canWingFastDribble
      ? wingTargetZ
      : canBreakawayFastDribble
        ? clamp(p.z * 0.48, -GOAL_WIDTH * 0.42, GOAL_WIDTH * 0.42)
        : clamp(p.z * 0.55, -GOAL_WIDTH * 0.45, GOAL_WIDTH * 0.45);
    const boxAimX = canWingFastDribble
      ? wingTargetX
      : canBreakawayFastDribble
        ? oppGoalX
        : canFastDribbleTowardBoxLine
          ? oppBoxLineX
          : oppGoalX;
    const goalBreakYaw = Math.atan2(boxAimX - p.x, targetBoxZ - p.z);
    const yawDiff = normalizeAngle(dribbleOpt.yaw - goalBreakYaw);

    let directGoalBreakClearance = 99;
    const gbDirX = Math.sin(goalBreakYaw);
    const gbDirZ = Math.cos(goalBreakYaw);
    for (const e of enemies) {
      if (e.isEjected || e.stumbleTimer > 0) continue;
      if (onlyGKAheadOpenSpace && e.role !== 'GK' && (e.x - p.x) * dir <= 0.35) continue;
      for (const [stepDist, tPred] of [[0.75, 0.18], [1.45, 0.30], [2.15, 0.42]] as const) {
        const qx = p.x + gbDirX * stepDist;
        const qz = p.z + gbDirZ * stepDist;
        const ex = e.x + e.vx * tPred;
        const ez = e.z + e.vz * tPred;
        directGoalBreakClearance = Math.min(directGoalBreakClearance, dist2D(qx, qz, ex, ez));
      }
    }

    const useGoalBreakLane = canBreakawayFastDribble || directGoalBreakClearance >= 1.75 || dribbleOpt.clearance < 1.55;
    const advanceYaw = useGoalBreakLane
      ? !canBreakawayFastDribble && Math.abs(yawDiff) < 0.85
        ? normalizeAngle(goalBreakYaw + yawDiff * 0.38)
        : goalBreakYaw
      : dribbleOpt.yaw;
    const avoidBreakthrough =
      !canBreakawayFastDribble &&
      dribbleNote?.avoidStyles.includes('ATTACK_BREAKTHROUGH') &&
      dribbleNote.activeStyle !== 'ATTACK_BREAKTHROUGH';
    const closeStyle: DribbleStyle = !useGoalBreakLane
      ? dribbleOpt.dribbleStyle
      : avoidBreakthrough
        ? dribbleOpt.dribbleStyle
        : 'ATTACK_BREAKTHROUGH';
    const baseCloseSpeed = clamp(3.75 + (useGoalBreakLane ? dribbleOpt.clearance : Math.max(dribbleOpt.clearance, 1.5)) * 0.1, 3.75, 4.05);
    const useFastBurst =
      canBreakawayFastDribble ||
      ((canFastDribbleTowardBoxLine || canWingFastDribble) && directGoalBreakClearance >= 1.75);
    const finalCloseSpeed = useFastBurst ? clamp(baseCloseSpeed * 1.26, 4.78, 5.18) : baseCloseSpeed;
    applyControlledDribbleTouch(
      advanceYaw,
      finalCloseSpeed,
      canBreakawayFastDribble
        ? 'Rê bóng nhanh — thoáng chỉ còn GK, rê tiến gần khung thành!'
        : canWingFastDribble && useFastBurst
          ? 'Rê bóng nhanh theo đường biên chuẩn bị tạt cột 2!'
          : useFastBurst
            ? 'Rê bóng nhanh vượt CB/MF — rê tiến gần khung thành tới vạch 16m50!'
            : useGoalBreakLane
              ? 'Phía trước thoáng — rê tiến gần khung thành dễ sút!'
              : 'Rê né đối thủ tìm khoảng trống dứt điểm!',
      closeStyle,
      useFastBurst
    );
    return;
  }

  const ENEMY_RIGHT_NEXT_DIST = 1.65;
  const forwardCorridorOpen = hasOpenForwardCorridor(p, enemies, dir, 4.8);

  if (nearestOutfieldEnemy && nearestOutfieldEnemyDist < 2.45) {
    const enemyAheadDot = (nearestOutfieldEnemy.x - p.x) * dir;
    if (enemyAheadDot > 0.08 || nearestOutfieldEnemyDist < 1.75 || nearBoundary) {
      const rawShieldYaw = Math.atan2(p.x - nearestOutfieldEnemy.x, p.z - nearestOutfieldEnemy.z);
      const rawShieldPushOut =
        (p.z > HALF_W - 2.6 && Math.cos(rawShieldYaw) > 0) ||
        (p.z < -HALF_W + 2.6 && Math.cos(rawShieldYaw) < 0) ||
        (p.x > HALF_L - 2.6 && Math.sin(rawShieldYaw) > 0) ||
        (p.x < -HALF_L + 2.6 && Math.sin(rawShieldYaw) < 0);
      const safeShieldYaw = rawShieldPushOut ? dribbleOpt.yaw : rawShieldYaw;

      const safeBackMate = onlyGKAheadOpenSpace
        ? null
        : findSafeBackPassTarget(
            p,
            enemies,
            players,
            half,
            config.physics.turfFriction,
            notes,
            nearestOutfieldEnemyDist,
            config.physics
          );
      const backSit = safeBackMate
        ? classifyPassSituation(
            dist2D(p.x, p.z, safeBackMate.player.x, safeBackMate.player.z),
            safeBackMate.laneOpen,
            nearestOutfieldEnemyDist,
            ((safeBackMate.player.x - p.x) * dir) / 14
          )
        : null;
      const backNote = backSit ? notes.getPassNote(backSit.key) : undefined;
      const prefersBackShieldNote = Boolean(
        safeBackMate &&
          backNote?.activeStyle === 'BACK_SHIELD_PASS' &&
          backNote.failStreak === 0
      );
      const canDribblePastFrontPressure = Boolean(
        !prefersBackShieldNote &&
          p.role !== 'CB' &&
          !nearBoundary &&
          (onlyGKAheadOpenSpace ||
            (forwardCorridorOpen &&
              nearestOutfieldEnemyDist >= ENEMY_RIGHT_NEXT_DIST &&
              dribbleOpt.clearance >= 1.70) ||
            (nearestOutfieldEnemyDist >= 1.95 &&
              dribbleOpt.clearance >= 2.15 &&
              Math.sin(dribbleOpt.yaw) * dir >= 0.35))
      );
      const canChopOppositeCbMf = Boolean(
        pressingCbMf &&
          !nearBoundary &&
          (p.role === 'FW_L' || p.role === 'FW_R') &&
          p.x * dir > 0 &&
          dribbleOpt.clearance >= 1.45 &&
          (!safeBackMate || minDistToPlayers(safeBackMate.player.x, safeBackMate.player.z, enemies, true) < 2.6 || dribbleOpt.clearance >= 1.68)
      );
      const mustUseBackPass = Boolean(
        !onlyGKAheadOpenSpace &&
          !(
            forwardCorridorOpen &&
            !nearBoundary &&
            nearestOutfieldEnemyDist >= ENEMY_RIGHT_NEXT_DIST &&
            dribbleOpt.clearance >= 1.65
          ) &&
          (prefersBackShieldNote ||
            (!canChopOppositeCbMf &&
              ((nearestOutfieldEnemyDist < 1.70 && dribbleOpt.clearance < 2.05) ||
                (nearBoundary && dribbleOpt.clearance < 2.05) ||
                dribbleOpt.clearance < 1.65) &&
              (!bestPass || bestPass.forwardGain <= -0.02 || bestPassEffectiveLane < 0.56)))
      );

      if (
        !prefersBackShieldNote &&
        bestPass &&
        !(onlyGKAheadOpenSpace && bestPass.forwardGain < -0.02) &&
        bestPassEffectiveLane >= 0.56 &&
        (!canDribblePastFrontPressure || (bestPass.forwardGain > 0.02 && bestPassEffectiveLane >= 0.60)) &&
        (nearBoundary || bestPass.mateSpace >= 2.8 || bestPass.passStyle !== 'BACK_SHIELD_PASS')
      ) {
        notes.finalizeDribbleOnRelease(p, bestPass.laneOpen, false);
        const errX = (rng() - 0.5) * bestPass.scatter;
        const errZ = (rng() - 0.5) * bestPass.scatter;
        const finalAimX = clamp(bestPass.aimX + errX, -HALF_L + 1.45, HALF_L - 1.45);
        const finalAimZ = clamp(bestPass.aimZ + errZ, -HALF_W + 1.35, HALF_W - 1.35);
        const pressLoft = bestPass.loft
          ? computeBallisticLoftPass(
              config.physics.gravity,
              b.y,
              dist2D(p.x, p.z, finalAimX, finalAimZ),
              bestPass.isThrough
            )
          : null;
        const pressSpeed = pressLoft ? pressLoft.speed : bestPass.speed;
        const pressIsKeyAssist = Boolean(
          bestPass.isThrough ||
            (bestPass.passStyle === 'THROUGH_LOB' && finalAimX * dir > 3.5) ||
            (finalAimX * dir > 8.0 && bestPass.laneOpen >= 0.60)
        );
        const pressSpinY = bestPass.spinY ?? 0;
        const pressLaunch = pressLoft
          ? computeCurvedLoftLaunchAim(p.x, p.z, finalAimX, finalAimZ, pressSpinY, pressLoft.flightTime)
          : { launchX: finalAimX, launchZ: finalAimZ };
        notes.startPassEvaluation(p, dir, 'PLAY', clockSec, bestPass.player, bestPass.passStyle, bestPass.laneOpen, nearestOutfieldEnemyDist, finalAimX, finalAimZ, pressSpeed);
        hooks.kickBall(p, pressLaunch.launchX, pressLaunch.launchZ, pressSpeed, pressLoft ? pressLoft.vy : 0.2, 'pass', pressSpinY, bestPass.player, pressIsKeyAssist);
        scheduleGiveAndGoRun(p, bestPass.player, finalAimX, finalAimZ, dir, enemies, players, clockSec, runtime);
        p.lastActionLabel = nearBoundary ? 'Thoát biên chuyền an toàn' : bestPass.label;
        hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} thoát ép chuyền an toàn`);
        return;
      }

      if (
        safeBackMate &&
        !onlyGKAheadOpenSpace &&
        mustUseBackPass &&
        !canDribblePastFrontPressure &&
        !canChopOppositeCbMf &&
        (prefersBackShieldNote || !bestPass || bestPassEffectiveLane < 0.64) &&
        !(backNote?.avoidStyles.includes('BACK_SHIELD_PASS') && backNote.activeStyle !== 'BACK_SHIELD_PASS' && bestPass && bestPassEffectiveLane >= 0.52)
      ) {
        notes.finalizeDribbleOnRelease(p, safeBackMate.laneOpen, false);
        const aimX = clamp(safeBackMate.player.x + safeBackMate.player.vx * 0.2, -HALF_L + 1.45, HALF_L - 1.45);
        const aimZ = clamp(safeBackMate.player.z + safeBackMate.player.vz * 0.2, -HALF_W + 1.35, HALF_W - 1.35);
        notes.startPassEvaluation(
          p,
          dir,
          'PLAY',
          clockSec,
          safeBackMate.player,
          safeBackMate.passStyle,
          safeBackMate.laneOpen,
          nearestOutfieldEnemyDist,
          aimX,
          aimZ,
          safeBackMate.speed
        );
        p.targetYaw = normalizeAngle(safeShieldYaw);
        p.yaw = moveAngleToward(p.yaw, p.targetYaw, 0.72);
        hooks.kickBall(p, aimX, aimZ, safeBackMate.speed, 0.2, 'pass', 0, safeBackMate.player, false);
        p.lastActionLabel = 'Che lưng gặt về chuyền an toàn';
        hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} che lưng chuyền về an toàn`);
        return;
      }

      if ((!bestPass || bestPassEffectiveLane < 0.60) && (dribbleOpt.clearance < 2.4 || nearBoundary)) {
        const pullYaw = nearBoundary
          ? dribbleOpt.yaw
          : pressingCbMf
            ? computeOppositeChopYaw(pressingCbMf)
            : dribbleOpt.clearance > 1.75
              ? dribbleOpt.yaw
              : safeShieldYaw;
        // Active carrier shoulder-shielding resistance when enemy closes within 1.55m
        if (nearestOutfieldEnemyDist < 1.55) {
          const carrierPower = p.heightScale * 0.72 + (p.stamina / 100) * 0.28;
          const enemyPower = nearestOutfieldEnemy.heightScale * 0.72 + (nearestOutfieldEnemy.stamina / 100) * 0.28;
          const shieldScale = clamp(carrierPower / Math.max(0.5, enemyPower), 0.75, 1.3);
          const drag = clamp(0.86 - (shieldScale - 1) * 0.12, 0.72, 0.92);
          nearestOutfieldEnemy.vx *= drag;
          nearestOutfieldEnemy.vz *= drag;
        }
        const escapeAvoided =
          dribbleNote?.avoidStyles.includes('ESCAPE_CHOP') && dribbleNote.activeStyle !== 'ESCAPE_CHOP';
        const shieldDribbleStyle: DribbleStyle = escapeAvoided
          ? dribbleOpt.dribbleStyle === 'ESCAPE_CHOP'
            ? 'SPACE_ADVANCE'
            : dribbleOpt.dribbleStyle
          : 'ESCAPE_CHOP';
        applyControlledDribbleTouch(
          pullYaw,
          pressingCbMf ? 3.55 : 3.35,
          nearBoundary
            ? 'Bị ép biên — gặt bóng vào trong tìm đồng đội!'
            : pressingCbMf
              ? 'Rê TB — gặt bóng né chân CB/MF tìm góc sút/chuyền!'
              : nearestOutfieldEnemyDist < 1.55
                ? 'Che thân tì đè giữ bóng tìm hướng thoát!'
                : 'Gặt bóng né áp sát tìm hướng an toàn',
          shieldDribbleStyle
        );
        return;
      }
    }
  }

  const unmarkedThreshold = config.outfieldAI.dribbleUnmarkedDist;
  const hasUnmarkedSpace = nearestOutfieldEnemyDist >= unmarkedThreshold;
  const maxUnmarkedTouches = clamp(Math.round(7 - unmarkedThreshold * 0.55), 2, 6);
  const calmUnpressed = hasUnmarkedSpace && dribbleOpt.clearance > 1.8 && runtime.carrierTouchCount < maxUnmarkedTouches;
  const passBlockedNeedsDribble = Boolean(!bestPass || bestPassEffectiveLane < 0.58);
  const settledEnoughToPass = runtime.carrierTouchCount >= 2 || !hasUnmarkedSpace || nearBoundary;
  const isBackwardBestPass = Boolean(bestPass && bestPass.forwardGain < -0.05);
  const avoidUnforcedBackPass = Boolean(
    bestPass &&
      ((onlyGKAheadOpenSpace && bestPass.forwardGain < -0.02) ||
        (isBackwardBestPass &&
          !giveAndGoIds.has(bestPass.player.id) &&
          p.role !== 'CB' &&
          !nearBoundary &&
          ((forwardCorridorOpen &&
            nearestOutfieldEnemyDist >= 1.75 &&
            dribbleOpt.clearance >= 1.70) ||
            (dribbleOpt.clearance >= 1.75 &&
              nearestOutfieldEnemyDist >= Math.max(2.25, unmarkedThreshold * 0.58)))))
  );
  const canOpenAdvanceInsteadOfBackPass = Boolean(
    p.role !== 'CB' &&
      !nearBoundary &&
      (onlyGKAheadOpenSpace ||
        (forwardCorridorOpen &&
          nearestOutfieldEnemyDist >= 1.75 &&
          dribbleOpt.clearance >= 1.70 &&
          Math.sin(dribbleOpt.yaw) * dir >= 0.15 &&
          (!bestPass || isBackwardBestPass)) ||
        (nearestOutfieldEnemyDist >= Math.max(2.35, unmarkedThreshold * 0.62) &&
          dribbleOpt.clearance >= 1.80 &&
          Math.sin(dribbleOpt.yaw) * dir >= 0.25 &&
          (!bestPass || isBackwardBestPass)))
  );
  const quickThroughAssist = Boolean(
    bestPass &&
      bestPass.isThrough &&
      bestPassEffectiveLane >= 0.54 &&
      bestPass.mateSpace >= 1.95 &&
      bestPass.forwardGain > 0.14
  );
  const quickOpenPass = Boolean(
    bestPass &&
      bestPassEffectiveLane >= 0.74 &&
      bestPass.mateSpace >= 2.70 &&
      bestPass.forwardGain > 0.16
  );
  const passIsClearUpgrade = Boolean(
    bestPass &&
    !avoidUnforcedBackPass &&
    (quickThroughAssist ||
      quickOpenPass ||
      (bestPassEffectiveLane >= (hasUnmarkedSpace ? 0.72 : 0.58) &&
        (settledEnoughToPass || (bestPass.isThrough && bestPass.score > 0.85))))
  );

  if (
    (calmUnpressed && !passIsClearUpgrade) ||
    canOpenAdvanceInsteadOfBackPass ||
    (passBlockedNeedsDribble && dribbleOpt.clearance > 1.35)
  ) {
    const chopAgainstCbMf = Boolean(pressingCbMf && !nearBoundary);
    const chosenYaw = chopAgainstCbMf && pressingCbMf ? computeOppositeChopYaw(pressingCbMf) : dribbleOpt.yaw;
    const touchSpeed = chopAgainstCbMf
      ? 3.55
      : clamp(3.35 + dribbleOpt.clearance * 0.12, 3.35, 4.05);
    const label = nearBoundary
      ? 'Gặt bóng vào trong tránh biên'
      : chopAgainstCbMf
        ? 'Rê TB — gặt bóng né chân CB/MF tìm góc sút/chuyền!'
        : dribbleOpt.dribbleStyle === 'FIND_PASS_SEAM'
          ? 'Rê bóng mở khe sơ hở để chuyền'
          : dribbleOpt.dribbleStyle === 'ATTACK_BREAKTHROUGH'
            ? 'Rê bóng đột phá tìm bàn thắng'
            : dribbleOpt.dribbleStyle === 'NUTMEG_DRIBBLE'
              ? 'Rê bóng kỹ thuật xỏ háng qua người'
              : dribbleOpt.dribbleStyle === 'ESCAPE_CHOP'
                ? 'Gặt bóng né áp sát giữ an toàn'
                : 'Rê bóng tìm khoảng trống toàn sân';
    const escapeBlocked =
      (nearBoundary || chopAgainstCbMf) &&
      dribbleNote?.avoidStyles.includes('ESCAPE_CHOP') &&
      dribbleNote.activeStyle !== 'ESCAPE_CHOP';
    const chosenOpenDribbleStyle: DribbleStyle =
      (nearBoundary || chopAgainstCbMf) && !escapeBlocked ? 'ESCAPE_CHOP' : dribbleOpt.dribbleStyle;
    applyControlledDribbleTouch(chosenYaw, touchSpeed, label, chosenOpenDribbleStyle);
    return;
  }

  if (
    bestPass &&
    !(onlyGKAheadOpenSpace && bestPass.forwardGain < -0.02) &&
    !(
      bestPass.forwardGain < -0.08 &&
      !giveAndGoIds.has(bestPass.player.id) &&
      p.role !== 'CB' &&
      !nearBoundary &&
      unmarkedThreshold <= 5.0 &&
      nearestOutfieldEnemyDist >= (forwardCorridorOpen ? 1.75 : 2.25) &&
      dribbleOpt.clearance >= 1.55
    )
  ) {
    clearGoalTurn();
    notes.finalizeDribbleOnRelease(p, bestPass.laneOpen, false);
    const errX = (rng() - 0.5) * bestPass.scatter;
    const errZ = (rng() - 0.5) * bestPass.scatter;
    const finalAimX = clamp(bestPass.aimX + errX, -HALF_L + 1.45, HALF_L - 1.45);
    const finalAimZ = clamp(bestPass.aimZ + errZ, -HALF_W + 1.35, HALF_W - 1.35);
    const mainLoft = bestPass.loft
      ? computeBallisticLoftPass(
          config.physics.gravity,
          b.y,
          dist2D(p.x, p.z, finalAimX, finalAimZ),
          bestPass.isThrough
        )
      : null;
    const passSpeed = mainLoft ? mainLoft.speed : bestPass.speed;
    const passVy = mainLoft ? mainLoft.vy : 0.2;

    notes.startPassEvaluation(
      p,
      dir,
      'PLAY',
      clockSec,
      bestPass.player,
      bestPass.passStyle,
      bestPass.laneOpen,
      nearestOutfieldEnemyDist,
      finalAimX,
      finalAimZ,
      passSpeed
    );
    const isKeyBoxPass =
      bestPass.isThrough ||
      (bestPass.passStyle === 'THROUGH_LOB' && finalAimX * dir > 3.5) ||
      (finalAimX * dir > 8.0 && bestPass.laneOpen >= 0.60);
    const passSpinY = bestPass.spinY ?? 0;
    const passLaunch = mainLoft
      ? computeCurvedLoftLaunchAim(p.x, p.z, finalAimX, finalAimZ, passSpinY, mainLoft.flightTime)
      : { launchX: finalAimX, launchZ: finalAimZ };
    hooks.kickBall(p, passLaunch.launchX, passLaunch.launchZ, passSpeed, passVy, 'pass', passSpinY, bestPass.player, isKeyBoxPass);
    scheduleGiveAndGoRun(p, bestPass.player, finalAimX, finalAimZ, dir, enemies, players, clockSec, runtime);
    p.lastActionLabel = bestPass.label;
    hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number}: ${bestPass.label}`);
    return;
  }

  if (shotStyleCheck.isBlindTightShot && bestPass === null && !hasDribbleOpening && nearestEnemyDist < 2.2) {
    if (shotFacingErr > 0.50) {
      if (nearestEnemyDist >= 1.35) {
        performGoalFacingPivot();
      } else {
        const blindEscapeAvoided =
          dribbleNote?.avoidStyles.includes('ESCAPE_CHOP') && dribbleNote.activeStyle !== 'ESCAPE_CHOP';
        applyControlledDribbleTouch(
          dribbleOpt.yaw,
          3.2,
          'Xoay né áp sát tìm hướng thoát',
          blindEscapeAvoided ? dribbleOpt.dribbleStyle : 'ESCAPE_CHOP'
        );
      }
      return;
    }
    clearGoalTurn();
    notes.finalizeDribbleOnRelease(p, shotEval.laneOpen, true);
    executeTacticalShot(p, shotEval, players, b, half, config, notes, nearestEnemyDist, false, hooks, rng);
    return;
  }

  applyControlledDribbleTouch(
    dribbleOpt.yaw,
    3.45,
    nearBoundary ? 'Gặt bóng vào sân giữ an toàn' : 'Giữ bóng dưới chân tìm khe chuyền',
    dribbleOpt.dribbleStyle
  );
}

export function updateOutfieldAI(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  b: BallEntity,
  half: 1 | 2,
  clockSec: number,
  config: BookGameConfig,
  notes: LearningNotesStore,
  runtime: OutfieldRuntimeState,
  dt: number,
  isPresser: boolean,
  hooks: OutfieldHooks,
  rng: RandomFn = Math.random
) {
  if (p.isEjected) {
    p.vx = 0;
    p.vz = 0;
    p.animState = 'idle';
    p.lastActionLabel = 'Thẻ đỏ — Truất quyền thi đấu';
    return;
  }

  const dir = getTeamDir(p.team, half);
  const ownGoalX = -dir * HALF_L;
  const oppGoalX = dir * HALF_L;
  const distBall = dist2D(p.x, p.z, b.x, b.z);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  runtime.lastScanSightById ??= {};
  const selfSight = (runtime.lastScanSightById[p.id] ??= {});
  for (const e of enemies) {
    if (e.role === 'GK') continue;
    if (getVisionConfidence(p, e.x, e.z) >= 0.40) {
      selfSight[e.id] = clockSec;
    }
  }
  const oppGK = enemies.find((e) => e.role === 'GK');
  const nearestEnemy = enemies.slice().sort((a, c) => dist2D(p.x, p.z, a.x, a.z) - dist2D(p.x, p.z, c.x, c.z))[0];
  const nearestEnemyDist = nearestEnemy ? dist2D(p.x, p.z, nearestEnemy.x, nearestEnemy.z) : 99;
  const nearestOutfieldEnemy = enemies
    .filter((e) => e.role !== 'GK')
    .sort((a, c) => dist2D(p.x, p.z, a.x, a.z) - dist2D(p.x, p.z, c.x, c.z))[0];
  const nearestOutfieldEnemyDist = nearestOutfieldEnemy
    ? dist2D(p.x, p.z, nearestOutfieldEnemy.x, nearestOutfieldEnemy.z)
    : 99;

  const ownGK = players.find((m) => m.team === p.team && m.role === 'GK');
  const ballSpeed2D = Math.hypot(b.vx, b.vz);
  const enemyClosestToBall = enemies
    .filter((e) => e.role !== 'GK' && e.stumbleTimer <= 0)
    .sort((a, c) => dist2D(a.x, a.z, b.x, b.z) - dist2D(c.x, c.z, b.x, b.z))[0];
  const enemyClosestToBallDist = enemyClosestToBall ? dist2D(enemyClosestToBall.x, enemyClosestToBall.z, b.x, b.z) : 99;
  const enemyNearPass = enemies.some((e) => dist2D(e.x, e.z, b.x, b.z) < 2.55);
  const ballTooSlowForProtect = ballSpeed2D < 2.1 && b.y < 0.55;
  const isProtectedPassToOther =
    Boolean(b.passTargetId) &&
    b.passProtectTimer > 0 &&
    b.lastTouchTeam === p.team &&
    p.id !== b.passTargetId &&
    !ballTooSlowForProtect &&
    !enemyNearPass;
  const isChosenReceiver = Boolean(b.passTargetId) && b.passTargetId === p.id;
  const ballOwnedByEnemy = Boolean(b.lastTouchTeam && b.lastTouchTeam !== p.team && enemyClosestToBallDist < 1.45);
  const carrierMistake = Boolean(
    enemyClosestToBall &&
      ballOwnedByEnemy &&
      (enemyClosestToBallDist > 0.64 ||
        enemyClosestToBall.stumbleTimer > 0 ||
        Math.abs(normalizeAngle(enemyClosestToBall.yaw - Math.atan2(b.x - enemyClosestToBall.x, b.z - enemyClosestToBall.z))) > 0.65)
  );
  const enemyControlsBallAtFeet = Boolean(
    b.lastTouchTeam &&
      b.lastTouchTeam !== p.team &&
      enemyClosestToBall &&
      enemyClosestToBallDist < 1.32 &&
      ballSpeed2D < 6.5 &&
      !carrierMistake
  );
  const enemyControlsAtBall = Boolean(
    enemyClosestToBall &&
      b.lastTouchTeam &&
      b.lastTouchTeam !== p.team &&
      enemyClosestToBallDist < 1.25 &&
      ballSpeed2D < 6.5 &&
      enemyClosestToBall.stumbleTimer <= 0
  );

  let closestMate: PlayerEntity | null = null;
  let closestFriendlyOutfieldDist = 99;
  for (const m of players) {
    if (m.team !== p.team || m.role === 'GK' || m.id === p.id || m.isEjected || m.stumbleTimer > 0) continue;
    const dm = dist2D(m.x, m.z, b.x, b.z);
    if (dm < closestFriendlyOutfieldDist) {
      closestFriendlyOutfieldDist = dm;
      closestMate = m;
    }
  }
  const friendlyControlsBallAtFeet = Boolean(
    !isChosenReceiver &&
      b.lastTouchTeam === p.team &&
      players.some(
        (m) =>
          m.team === p.team &&
          m.role !== 'GK' &&
          m.id !== p.id &&
          !m.isEjected &&
          m.stumbleTimer <= 0 &&
          ((m.id === b.lastTouchPlayerId && dist2D(m.x, m.z, b.x, b.z) < 1.55 && (ballSpeed2D < 4.6 || dist2D(m.x, m.z, b.x, b.z) < 0.98)) ||
            (dist2D(m.x, m.z, b.x, b.z) < 0.98 && dist2D(m.x, m.z, b.x, b.z) + 0.05 < distBall && ballSpeed2D < 5.0))
      )
  );
  const closerTeammateClaimsBall = Boolean(
    !isChosenReceiver &&
      !enemyControlsBallAtFeet &&
      !enemyControlsAtBall &&
      closestMate &&
      (closestFriendlyOutfieldDist + 0.04 < distBall ||
        (Math.abs(closestFriendlyOutfieldDist - distBall) <= 0.04 && closestMate.id < p.id)) &&
      (closestFriendlyOutfieldDist < 3.5 ||
        closestFriendlyOutfieldDist <= enemyClosestToBallDist + 0.8 ||
        b.lastTouchPlayerId === closestMate.id)
  );
  const ownGKClaimsInBox = Boolean(
    ownGK &&
      ownGK.stumbleTimer <= 0 &&
      !b.inGKHandsId &&
      !enemyControlsBallAtFeet &&
      isInsideOwnBox(p.team, b.x, b.z, half, b.radius) &&
      !isGKStranded(ownGK, b, ownGoalX, dir).stranded &&
      dist2D(ownGK.x, ownGK.z, b.x, b.z) <= distBall + 1.15 &&
      dist2D(ownGK.x, ownGK.z, b.x, b.z) <= enemyClosestToBallDist + 0.85 &&
      ballSpeed2D < 11.5
  );
  const teammateOrGKYield =
    friendlyControlsBallAtFeet ||
    ownGKClaimsInBox ||
    (closerTeammateClaimsBall && closestFriendlyOutfieldDist < 1.25);

  // 1. Aerial Ball Handling & 1-Touch Finishing on Decisive Passes
  if (
    !b.inGKHandsId &&
    !isProtectedPassToOther &&
    !teammateOrGKYield &&
    distBall < (isChosenReceiver ? 1.32 : 1.12) &&
    p.cooldown <= 0 &&
    p.actionTimer <= 0
  ) {
    const distToOppGoalNow = dist2D(p.x, p.z, oppGoalX, 0);
    const inBoxQuickFinishZone = distToOppGoalNow <= BOX_DEPTH + 1.8 && Math.abs(p.z) <= BOX_WIDTH * 0.56;
    const isFootVolleyBall = b.y >= 0.42 && b.y <= 1.15 * p.heightScale;
    if (
      (b.isDecisiveAssist || isChosenReceiver || (isFootVolleyBall && inBoxQuickFinishZone)) &&
      (b.lastTouchTeam === p.team || (isFootVolleyBall && inBoxQuickFinishZone)) &&
      b.lastTouchPlayerId !== p.id &&
      b.y >= 0 &&
      b.y <= 1.38 * p.heightScale &&
      distToOppGoalNow < 14.8
    ) {
      const oneTouchEval = evaluateShotChance(p, players, half, config.gkAI.handReachMeters);
      const oneTouchYaw = Math.atan2(oppGoalX - p.x, oneTouchEval.bestZ - p.z);
      const oneTouchFacingErr = Math.abs(normalizeAngle(oneTouchYaw - p.yaw));
      const facingGoodForOneTouch =
        oneTouchFacingErr <= (b.isDecisiveAssist || (isFootVolleyBall && inBoxQuickFinishZone) ? 1.55 : 0.72);
      if (
        facingGoodForOneTouch &&
        ((b.isDecisiveAssist &&
          oneTouchEval.goalProb >= (inBoxQuickFinishZone ? 0.28 : 0.38) &&
          oneTouchEval.laneOpen >= (inBoxQuickFinishZone ? 0.32 : 0.42)) ||
          (isFootVolleyBall &&
            inBoxQuickFinishZone &&
            oneTouchEval.goalProb >= 0.30 &&
            oneTouchEval.laneOpen >= 0.34) ||
          (oneTouchEval.gkGap >= 1.85 &&
            oneTouchEval.laneOpen >= 0.58 &&
            (distToOppGoalNow < 11.5 ||
              (oppGK && dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 2.3))))
      ) {
        hooks.onBallTouched(p);
        if (runtime.goalTurnState) delete runtime.goalTurnState[p.id];
        notes.finalizeDribbleOnRelease(p, oneTouchEval.laneOpen, true);
        executeTacticalShot(p, oneTouchEval, players, b, half, config, notes, nearestEnemyDist, true, hooks, rng);
        return;
      }
    }

    const overheadFlightBlocked =
      b.y > 2.28 * p.heightScale ||
      b.vy >= 4.4 ||
      (Boolean(b.passTargetId) && b.passProtectTimer > 0.35 && !isChosenReceiver && b.y > 2.02);
    const distGoalAerial = distToOppGoalNow;
    const NEAR_BOX_HEADER_MAX_DIST = BOX_DEPTH + 3.6; // Inside box or just outside box line (~8.3m)

    const aerialLanes = evaluateAerialForwardLanes(p, enemies, dir);
    const enemyContestDist = Math.min(nearestEnemyDist, enemyClosestToBallDist);
    const isFrontEnemyTooClose = aerialLanes.frontTightEnemyDist < 1.65;
    const isFrontPressured = aerialLanes.frontTightEnemyDist < 2.25;
    const isEnemyRightNext = isFrontEnemyTooClose;
    const isPressuredAerial = isFrontPressured || (enemyContestDist < 1.65 && !aerialLanes.hasAnyOpenLane);
    const isStandingOpenAerial = enemyContestDist >= 1.80;
    const isVeryOpenAerial = enemyContestDist >= 2.35 && ballSpeed2D < 17.5;

    const incomingFriendlyPass = b.lastTouchTeam === p.team && b.lastTouchPlayerId !== p.id;
    const onlyGKAheadAerial = p.role !== 'CB' && isOnlyGKAheadOpenPath(p, enemies, oppGoalX, dir);
    const forwardCorridorOpenAerial = aerialLanes.hasAnyOpenLane;
    const hasDribbleSpaceAerial = (aerialLanes.hasAnyOpenLane || onlyGKAheadAerial) && !isFrontEnemyTooClose;
    const frontOpenForChest = onlyGKAheadAerial || hasDribbleSpaceAerial || !isFrontEnemyTooClose;
    const enemyBehindCbMf = aerialLanes.behindEnemyDist < 7.5;
    const gkSpaceOpen = !oppGK || dist2D(p.x, p.z, oppGK.x, oppGK.z) >= 2.6;
    const oppGKWideOpenNow = Boolean(
      !oppGK || dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 2.3 || Math.abs(oppGK.z) > 1.35
    );
    const isLowFirstTouchControl = Boolean(
      p.stumbleTimer <= 0 &&
        b.vy < 4.8 &&
        b.y < 1.05 &&
        runtime.lastCarrierId !== p.id &&
        ((isChosenReceiver && b.y >= 0.42) ||
          (incomingFriendlyPass &&
            onlyGKAheadAerial &&
            !oppGKWideOpenNow &&
            distToOppGoalNow > 9.2))
    );
    const canChestControlToFeet = Boolean(
      p.stumbleTimer <= 0 &&
        b.vy < 5.2 &&
        b.y >= 1.05 &&
        b.y <= (hasDribbleSpaceAerial ? 2.24 : 1.88) * p.heightScale &&
        (incomingFriendlyPass || isVeryOpenAerial || hasDribbleSpaceAerial) &&
        frontOpenForChest &&
        gkSpaceOpen &&
        !isFrontEnemyTooClose &&
        (hasDribbleSpaceAerial || enemyBehindCbMf || aerialLanes.frontTightEnemyDist >= 1.85)
    );

    if (!overheadFlightBlocked && b.y >= 1.15 && b.y <= 2.28 * p.heightScale && p.headerCooldown <= 0 && (nearestEnemyDist < 2.8 || distBall < 1.25)) {
      const headerShotEval = evaluateShotChance(p, players, half, config.gkAI.handReachMeters);
      const headerAimYaw = Math.atan2(oppGoalX - p.x, headerShotEval.bestZ - p.z);
      const headerFacingErr = Math.abs(normalizeAngle(headerAimYaw - p.yaw));
      const headerSituation = classifyShotSituation(p, dir, oppGK, nearestEnemyDist, b.y);
      const headerNote = notes.getShotNote(headerSituation.key, headerSituation.legacyKey);
      const headerExp = headerNote ? headerNote.points : 0;
      const headerPriorityAdj = headerNote
        ? headerNote.points > 0 && headerNote.failStreak === 0
          ? clamp(0.015 + headerNote.points * 0.0085, 0.02, 0.10)
          : headerNote.avoidStyles.includes('VOLLEY_HEADER') || headerNote.failStreak >= 2
            ? -0.08
            : 0
        : 0;
      const effectiveHeaderGoalProb = clamp(headerShotEval.goalProb + headerPriorityAdj, 0, 0.96);

      // Wide-open / genuinely empty net immediate strong header override even beyond normal box line
      const gkEmptyNetHeader = Boolean(
        !oppGK ||
          (headerShotEval.laneOpen >= 0.54 &&
            distGoalAerial <= 14.5 &&
            (dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 3.0 || Math.abs(oppGK.z) > GOAL_WIDTH * 0.44))
      );
      const inBoxHeaderZone = distGoalAerial <= NEAR_BOX_HEADER_MAX_DIST || gkEmptyNetHeader;

      // Forehead 3D contact quality
      const minCleanHeadY = p.y + 1.46 * p.heightScale;
      const maxCleanHeadY = p.y + (p.y < 0.08 ? 2.08 : 1.72) * p.heightScale;
      const headErrY = b.y < minCleanHeadY ? minCleanHeadY - b.y : b.y > maxCleanHeadY ? b.y - maxCleanHeadY : 0;
      const headOffset3D = Math.hypot(b.x - p.x, b.z - p.z) + headErrY * 1.15;
      const ballSpd3D = Math.hypot(b.vx, b.vy, b.vz);
      const headContactQuality = clamp(
        1.0 -
          Math.max(0, headOffset3D - 0.22) * 0.52 -
          Math.max(0, headerFacingErr - 0.36) * 0.32 -
          Math.max(0, ballSpd3D - 11.5) * 0.022,
        0.26,
        1.0
      );
      const isStretchingHeader = headContactQuality < 0.65 || headErrY > 0.24 || headerFacingErr > 0.85;

      const highestTeamMate = getMaxTeammateGoalProb(p, players, half, config.gkAI.handReachMeters, notes);
      const isHighestGoalProbInTeam =
        effectiveHeaderGoalProb >= 0.24 &&
        (!highestTeamMate || effectiveHeaderGoalProb >= highestTeamMate.goalProb - 0.02);
      const hasHeaderFailPenalty = Boolean(headerNote && headerNote.failStreak > 0);
      const ownHeaderProbForCompare = hasHeaderFailPenalty
        ? clamp(effectiveHeaderGoalProb * 0.82, 0, 0.92)
        : effectiveHeaderGoalProb;

      const bestHeaderGoalMate = findBestTeamShotTeammate(
        p,
        {
          ...headerShotEval,
          goalProb: ownHeaderProbForCompare,
        },
        players,
        half,
        config.gkAI.handReachMeters,
        notes,
        config.outfieldAI.squareCrossBonus
      );
      const safeOpenHeaderMate =
        findBestHeaderPassTarget(p, players, half, {
          prioritizeSafeOpen: true,
          minLane: 0.44,
          minSpace: 1.80,
        }) ??
        findBestHeaderPassTarget(p, players, half, {
          prioritizeSafeOpen: true,
          minLane: 0.36,
          minSpace: 1.05,
        });

      const oppGKRushedDist = oppGK ? Math.abs(oppGoalX - oppGK.x) : 0;
      const isHeaderLob =
        !gkEmptyNetHeader &&
        (b.y >= 1.78 * p.heightScale ||
          Boolean(oppGK && oppGKRushedDist > 2.6 && distGoalAerial <= NEAR_BOX_HEADER_MAX_DIST && effectiveHeaderGoalProb < 0.68));
      const canHeaderScore =
        inBoxHeaderZone &&
        headerFacingErr <= (b.isDecisiveAssist && inBoxQuickFinishZone ? 1.55 : 1.25) &&
        headerShotEval.laneOpen >= (b.isDecisiveAssist && inBoxQuickFinishZone ? 0.26 : 0.35) &&
        (gkEmptyNetHeader ||
          (b.isDecisiveAssist && inBoxQuickFinishZone) ||
          effectiveHeaderGoalProb >= 0.34 ||
          isHeaderLob ||
          isHighestGoalProbInTeam ||
          (distGoalAerial <= NEAR_BOX_HEADER_MAX_DIST && headerShotEval.laneOpen >= 0.42));

      const shouldYieldHeaderPassToBetterScorer = Boolean(
        bestHeaderGoalMate &&
          !gkEmptyNetHeader &&
          (isPressuredAerial || !isVeryOpenAerial || b.y > 1.88 * p.heightScale || hasHeaderFailPenalty || !inBoxHeaderZone) &&
          (isPressuredAerial || !inBoxHeaderZone || effectiveHeaderGoalProb < 0.36 || hasHeaderFailPenalty) &&
          (!isHighestGoalProbInTeam || hasHeaderFailPenalty || !inBoxHeaderZone) &&
          !(effectiveHeaderGoalProb >= 0.65 && distGoalAerial < 7.0 && headerShotEval.laneOpen >= 0.55) &&
          (effectiveHeaderGoalProb > 0.30 || bestHeaderGoalMate.goalProb >= 0.42) &&
          bestHeaderGoalMate.goalProb > ownHeaderProbForCompare + (isPressuredAerial || hasHeaderFailPenalty ? 0.03 : 0.08)
      );

      // Box-only direct header finishing (or empty net immediate strong header); prefer chest control if ball at chest & far outside box
      const primeCloseHeader = distGoalAerial <= NEAR_BOX_HEADER_MAX_DIST;
      const standingOpenHeader = isStandingOpenAerial && inBoxHeaderZone;
      const topScorerHeader = isHighestGoalProbInTeam && inBoxHeaderZone && headerFacingErr <= 1.05;
      const shouldHeaderGoalNow =
        canHeaderScore &&
        !shouldYieldHeaderPassToBetterScorer &&
        (gkEmptyNetHeader || primeCloseHeader || standingOpenHeader || topScorerHeader);

      if (shouldHeaderGoalNow) {
        hooks.onBallTouched(p);
        p.headerCooldown = config.outfieldAI.headerCooldownSec;
        if (p.role !== 'GK') p.stamina = clamp(p.stamina - 1.8, 0, 100);
        p.targetYaw = headerAimYaw;
        p.yaw = moveAngleToward(p.yaw, headerAimYaw, 0.22);

        const headerMode: HeaderMode = gkEmptyNetHeader ? 'HEADER_POWER' : isHeaderLob ? 'HEADER_LOB' : 'HEADER_POWER';
        const headerJitter =
          (isStretchingHeader ? 1.18 : 0.48) * clamp(1 - headerExp * 0.04, 0.45, 1.0);
        const postRangeFrac = isStretchingHeader ? 0.56 : 0.45;
        const aimZ = clamp(
          headerShotEval.bestZ + (rng() - 0.5) * headerJitter,
          -GOAL_WIDTH * postRangeFrac,
          GOAL_WIDTH * postRangeFrac
        );

        let targetY: number;
        let hSpeed: number;
        let hTier: ShotPowerTier;
        if (headerMode === 'HEADER_LOB') {
          hTier = 'LIGHT';
          hSpeed = clamp(
            (10.8 + distGoalAerial * 0.28) * (isStretchingHeader ? 0.84 : 1.0),
            9.2,
            14.4
          );
          targetY = clamp(
            GOAL_HEIGHT - 0.30 + (isStretchingHeader ? (rng() - 0.25) * 0.55 : (rng() - 0.5) * 0.22),
            1.35,
            GOAL_HEIGHT + (isStretchingHeader ? 0.16 : -0.10)
          );
        } else {
          const wantsDownwardPower = distGoalAerial < 8.5 && headerShotEval.heightZone !== 'TOP_A' && !gkEmptyNetHeader;
          hTier = isStretchingHeader ? 'MEDIUM' : 'HIGH';
          hSpeed = isStretchingHeader
            ? config.physics.mediumShotSpeed * 0.86
            : config.physics.highShotSpeed * (0.86 + headContactQuality * 0.14);
          targetY = wantsDownwardPower
            ? 0.24 + rng() * 0.24 + (isStretchingHeader ? (rng() - 0.5) * 0.45 : 0)
            : headerShotEval.heightZone === 'LOW'
              ? 0.28 + rng() * 0.20
              : headerShotEval.heightZone === 'TOP_A'
                ? 1.50 + rng() * 0.24 + (isStretchingHeader ? 0.18 : 0)
                : clamp(0.56 + (1 - headerShotEval.goalProb) * 0.48, 0.42, 1.18);
        }

        hooks.shootBall(
          p,
          oppGoalX,
          targetY,
          aimZ,
          hSpeed,
          clamp(headerShotEval.goalProb * (isStretchingHeader ? 0.78 : 1.0), 0.15, 0.96),
          hTier,
          Math.sign(headerShotEval.bestZ || 1) * dir * 0.4,
          'VOLLEY_HEADER',
          headerSituation,
          false,
          {
            shotHeightMode: targetY > 1.35 ? 'HIGH' : targetY < 0.5 ? 'LOW' : 'MID',
            aimPointsExp: headerExp,
            bestCornerLabel: headerShotEval.bestCornerLabel,
            shotCornerZone: headerShotEval.cornerZone,
            shotHeightTier: headerShotEval.heightZone,
            headerType: headerMode,
          }
        );
        p.vy = headerMode === 'HEADER_LOB' ? 4.75 : 4.45;
        p.y = Math.max(p.y, 0.10);
        p.animState = 'header';
        p.actionDuration = 0.36;
        p.actionTimer = 0.36;
        p.cooldown = 0.44;
        p.lastActionLabel = gkEmptyNetHeader
          ? 'Khung thành trống — đánh đầu mạnh ghi bàn!'
          : isStretchingHeader
            ? 'Với đầu — đánh đầu chệch khung!'
            : headerMode === 'HEADER_LOB'
              ? 'Đánh đầu cao qua đầu thủ môn!'
              : 'Đánh đầu mạnh trong vòng cấm!';
        hooks.setFocusSummary(
          `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} ${
            gkEmptyNetHeader
              ? 'đánh đầu mạnh vào khung thành trống!'
              : headerMode === 'HEADER_LOB'
                ? 'đánh đầu cao bổng'
                : 'đánh đầu mạnh'
          } hướng ${headerShotEval.bestCornerLabel}!`
        );
        return;
      }

      const waitForOpenDropToFeet = Boolean(
        !inBoxHeaderZone &&
          hasDribbleSpaceAerial &&
          !isFrontEnemyTooClose &&
          gkSpaceOpen &&
          b.y > 2.24 * p.heightScale &&
          b.y <= 2.38 * p.heightScale
      );
      if (
        (!canChestControlToFeet && !waitForOpenDropToFeet) ||
        (hasHeaderFailPenalty && shouldYieldHeaderPassToBetterScorer && (inBoxHeaderZone || !hasDribbleSpaceAerial))
      ) {
        if (
          shouldYieldHeaderPassToBetterScorer ||
          (bestHeaderGoalMate &&
            bestHeaderGoalMate.laneOpen >= 0.52 &&
            (isPressuredAerial || !inBoxHeaderZone) &&
            (effectiveHeaderGoalProb > 0.30 || bestHeaderGoalMate.goalProb >= 0.42))
        ) {
          if (bestHeaderGoalMate) {
            hooks.onBallTouched(p);
            p.headerCooldown = config.outfieldAI.headerCooldownSec;
            if (p.role !== 'GK') p.stamina = clamp(p.stamina - 1.8, 0, 100);
            p.vy = 4.35;
            p.y = Math.max(p.y, 0.08);
            const aimX = clamp(
              bestHeaderGoalMate.mate.x + dir * 0.55 + bestHeaderGoalMate.mate.vx * 0.22,
              -HALF_L + 0.9,
              HALF_L - 0.9
            );
            const aimZ = clamp(bestHeaderGoalMate.mate.z + bestHeaderGoalMate.mate.vz * 0.22, -HALF_W + 0.9, HALF_W - 0.9);
            const hDist = dist2D(p.x, p.z, aimX, aimZ);
            const hSit = classifyPassSituation(hDist, bestHeaderGoalMate.laneOpen, nearestEnemyDist, ((aimX - p.x) * dir) / 14);
            const hNote = notes.getPassNote(hSit.key);
            let hPassStyle: PassStyle = hDist <= 8.5 ? 'SHORT_SAFE' : 'MEDIUM_RELAY';
            if (hNote) {
              if (hNote.activeStyle === 'SHORT_SAFE' || hNote.activeStyle === 'MEDIUM_RELAY' || hNote.activeStyle === 'THROUGH_LOB') {
                hPassStyle = hNote.activeStyle;
              } else if (hNote.avoidStyles.includes(hPassStyle)) {
                hPassStyle = hPassStyle === 'MEDIUM_RELAY' ? 'SHORT_SAFE' : 'MEDIUM_RELAY';
              }
            }
            const hSpeed = clamp((7.8 + hDist * 0.36) * (isStretchingHeader ? 0.86 : 1.0), 7.2, 12.2);
            notes.startPassEvaluation(
              p,
              dir,
              'PLAY',
              clockSec,
              bestHeaderGoalMate.mate,
              hPassStyle,
              bestHeaderGoalMate.laneOpen,
              nearestEnemyDist,
              aimX,
              aimZ,
              hSpeed
            );
            hooks.kickBall(
              p,
              aimX,
              aimZ,
              hSpeed,
              1.65,
              'header',
              0,
              bestHeaderGoalMate.mate,
              bestHeaderGoalMate.goalProb >= 0.50
            );
            p.animState = 'header';
            p.actionDuration = 0.34;
            p.actionTimer = 0.34;
            p.cooldown = 0.42;
            p.lastActionLabel = 'Đánh đầu chuyền đồng đội tỷ lệ cao hơn!';
            hooks.setFocusSummary(
              `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} đánh đầu kiến tạo cho #${bestHeaderGoalMate.mate.number}`
            );
            return;
          }
        }

        if (
          isPressuredAerial ||
          (!hasDribbleSpaceAerial &&
            (effectiveHeaderGoalProb <= 0.30 ||
              b.y > 1.88 * p.heightScale ||
              !isChosenReceiver ||
              !inBoxHeaderZone))
        ) {
          const safeAimX = safeOpenHeaderMate ? safeOpenHeaderMate.x + safeOpenHeaderMate.vx * 0.25 : 0;
          const safeAimZ = safeOpenHeaderMate ? safeOpenHeaderMate.z + safeOpenHeaderMate.vz * 0.25 : 0;
          const safeDist = safeOpenHeaderMate ? dist2D(p.x, p.z, safeAimX, safeAimZ) : 0;
          const safeLane = safeOpenHeaderMate ? evaluatePassLane(p.x, p.z, safeAimX, safeAimZ, enemies) : 0;
          const safeMateSpace = safeOpenHeaderMate
            ? minDistToPlayers(safeOpenHeaderMate.x, safeOpenHeaderMate.z, enemies, true)
            : 0;
          const safeMateBlockedOrTight = Boolean(
            !safeOpenHeaderMate || safeLane < 0.56 || safeMateSpace < 1.95
          );
          const highFarMate = safeMateBlockedOrTight
            ? findHighFarSafeHeaderTarget(
                p,
                players,
                half,
                safeOpenHeaderMate && safeLane < 0.56 ? safeOpenHeaderMate.id : undefined
              ) ?? findHighFarSafeHeaderTarget(p, players, half)
            : null;
          const highFarDist = highFarMate ? dist2D(p.x, p.z, highFarMate.x, highFarMate.z) : 0;
          const useHighFarLoft = Boolean(
            highFarMate &&
              (!safeOpenHeaderMate ||
                safeLane < 0.56 ||
                (safeMateSpace < 1.95 && highFarDist > safeDist + 1.5))
          );

          if (useHighFarLoft && highFarMate) {
            hooks.onBallTouched(p);
            p.headerCooldown = config.outfieldAI.headerCooldownSec;
            if (p.role !== 'GK') p.stamina = clamp(p.stamina - 2.0, 0, 100);
            p.vy = 4.45;
            p.y = Math.max(p.y, 0.08);
            p.animState = 'header';
            p.actionDuration = 0.34;
            p.actionTimer = 0.34;
            p.cooldown = 0.45;
            const aimX = clamp(highFarMate.x + highFarMate.vx * 0.25, -HALF_L + 1.2, HALF_L - 1.2);
            const aimZ = clamp(highFarMate.z + highFarMate.vz * 0.25, -HALF_W + 1.2, HALF_W - 1.2);
            const hDist = dist2D(p.x, p.z, aimX, aimZ);
            const highLoft = computeBallisticLoftPass(
              config.physics.gravity,
              Math.max(1.2, b.y),
              hDist,
              false,
              clamp(2.85 + hDist * 0.06, 2.85, 3.85)
            );
            const loftSpeed = clamp(highLoft.speed, 8.0, 15.8);
            const loftVy = clamp(highLoft.vy, 5.2, 9.2);
            const hLane = evaluatePassLane(p.x, p.z, aimX, aimZ, enemies);
            notes.startPassEvaluation(
              p,
              dir,
              'PLAY',
              clockSec,
              highFarMate,
              'THROUGH_LOB',
              Math.max(hLane, 0.62),
              nearestEnemyDist,
              aimX,
              aimZ,
              loftSpeed
            );
            hooks.kickBall(p, aimX, aimZ, loftSpeed, loftVy, 'header', 0, highFarMate);
            p.lastActionLabel = 'Bị chặn — đánh đầu chuyền cao và xa về đồng đội an toàn!';
            hooks.setFocusSummary(
              `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} đánh đầu chuyền cao xa về đồng đội an toàn`
            );
            return;
          }

          if (safeOpenHeaderMate) {
            hooks.onBallTouched(p);
            p.headerCooldown = config.outfieldAI.headerCooldownSec;
            if (p.role !== 'GK') p.stamina = clamp(p.stamina - 1.8, 0, 100);
            p.vy = 4.25;
            p.y = Math.max(p.y, 0.08);
            p.animState = 'header';
            p.actionDuration = 0.32;
            p.actionTimer = 0.32;
            p.cooldown = 0.45;
            const hSafeSit = classifyPassSituation(
              safeDist,
              safeLane,
              nearestEnemyDist,
              ((safeAimX - p.x) * dir) / 14
            );
            const hSafeNote = notes.getPassNote(hSafeSit.key);
            let hSafeStyle: PassStyle = safeDist <= 8.5 ? 'SHORT_SAFE' : 'MEDIUM_RELAY';
            if (hSafeNote) {
              if (hSafeNote.activeStyle === 'SHORT_SAFE' || hSafeNote.activeStyle === 'MEDIUM_RELAY') {
                hSafeStyle = hSafeNote.activeStyle;
              } else if (hSafeNote.avoidStyles.includes(hSafeStyle)) {
                hSafeStyle = hSafeStyle === 'SHORT_SAFE' ? 'MEDIUM_RELAY' : 'SHORT_SAFE';
              }
            }
            notes.startPassEvaluation(
              p,
              dir,
              'PLAY',
              clockSec,
              safeOpenHeaderMate,
              hSafeStyle,
              safeLane,
              nearestEnemyDist,
              safeAimX,
              safeAimZ,
              10.2
            );
            hooks.kickBall(p, safeAimX, safeAimZ, 10.2, 1.4, 'header', 0, safeOpenHeaderMate);
            p.lastActionLabel =
              effectiveHeaderGoalProb <= 0.30
                ? 'Đánh đầu chuyền an toàn cho đồng đội trống nhất'
                : 'Đánh đầu chuyền đồng đội';
            hooks.setFocusSummary(`${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} đánh đầu chuyền an toàn`);
            return;
          }
        }

        // Trapped ("bí") on aerial ball: ONLY head back/clear when tightly pressured in front or no open escape lane
        const inOwnDefBoxAerial = (p.x - ownGoalX) * dir < BOX_DEPTH + 2.2;
        if (
          isFrontEnemyTooClose ||
          (isFrontPressured && !hasDribbleSpaceAerial) ||
          (inOwnDefBoxAerial && isPressuredAerial) ||
          (!hasDribbleSpaceAerial && b.y > 1.98 * p.heightScale && !inBoxHeaderZone)
        ) {
          hooks.onBallTouched(p);
          p.headerCooldown = config.outfieldAI.headerCooldownSec;
          if (p.role !== 'GK') p.stamina = clamp(p.stamina - 1.8, 0, 100);
          p.vy = 4.25;
          p.y = Math.max(p.y, 0.08);
          p.animState = 'header';
          p.actionDuration = 0.32;
          p.actionTimer = 0.32;
          p.cooldown = 0.45;
          const inOwnDefBox = (p.x - ownGoalX) * dir < BOX_DEPTH + 2.2;
          const backMate = !inOwnDefBox
            ? findSafeBackPassTarget(p, enemies, players, half, config.physics.turfFriction, notes, nearestEnemyDist, config.physics)
            : null;
          if (backMate) {
            const aimX = clamp(backMate.player.x, -HALF_L + 1.5, HALF_L - 1.5);
            const aimZ = clamp(backMate.player.z, -HALF_W + 1.5, HALF_W - 1.5);
            hooks.kickBall(p, aimX, aimZ, 8.6, 1.6, 'header', 0, backMate.player);
            p.lastActionLabel = 'Bị kèm bí — đánh đầu chuyền về an toàn!';
          } else if (inOwnDefBox) {
            const clearX = clamp(p.x + dir * 8.5, -HALF_L + 2.0, HALF_L - 2.0);
            const sideSign = p.z >= 0 ? 1 : -1;
            const clearZ = clamp(sideSign * (HALF_W - 1.8), -HALF_W + 1.6, HALF_W - 1.6);
            hooks.kickBall(p, clearX, clearZ, 11.4, 3.6, 'header', 0);
            p.lastActionLabel = 'Đánh đầu phá bóng ra biên an toàn';
          } else {
            const backX = clamp(p.x - dir * 5.2, -HALF_L + 2.2, HALF_L - 2.2);
            const backZ = clamp(p.z * 0.5, -HALF_W + 2.0, HALF_W - 2.0);
            hooks.kickBall(p, backX, backZ, 8.2, 1.8, 'header', 0);
            p.lastActionLabel = 'Bị ép bí — đánh đầu lùi giữ bóng!';
          }
          return;
        }
      }
    }

    if (canChestControlToFeet || isLowFirstTouchControl) {
      hooks.onBallTouched(p);
      const dGoalFirstTouch = dist2D(p.x, p.z, oppGoalX, 0);
      const pickDirectionalTouch = () => {
        if (aerialLanes.bestEscapeMode === 'DIAG_IN' && !onlyGKAheadAerial) {
          const targetZ = clamp(p.z * 0.22 + aerialLanes.inwardSign * 0.45, -GOAL_WIDTH * 0.34, GOAL_WIDTH * 0.34);
          return {
            yaw: Math.atan2(oppGoalX - p.x, targetZ - p.z),
            label: 'Đỡ bóng ngoặt xéo vào trong mở góc sút!',
          };
        }
        if (aerialLanes.bestEscapeMode === 'FLANK' && !onlyGKAheadAerial) {
          const flankX = clamp(p.x + dir * 4.2, -HALF_L + 1.4, HALF_L - 1.4);
          const flankZ = clamp(p.z + aerialLanes.flankSign * 2.1, -HALF_W + 1.4, HALF_W - 1.4);
          return {
            yaw: Math.atan2(flankX - p.x, flankZ - p.z),
            label: 'Đỡ bóng giữ chắc kéo ra biên thoáng!',
          };
        }
        return {
          yaw: Math.atan2(oppGoalX - p.x, clamp(-p.z * 0.25, -GOAL_WIDTH * 0.3, GOAL_WIDTH * 0.3) - p.z),
          label:
            dGoalFirstTouch >= 18.5 || (incomingFriendlyPass && b.y > 1.88 * p.heightScale)
              ? 'Đỡ bóng cao xuống chân rê tiếp hướng sân đối thủ!'
              : isLowFirstTouchControl
                ? 'Bước 1 chạm mở bóng hướng khung thành!'
                : 'Đỡ ngực xuống chân thoát pressing hướng GK!',
        };
      };
      if (isLowFirstTouchControl && frontOpenForChest && (onlyGKAheadAerial || !isEnemyRightNext) && (onlyGKAheadAerial || forwardCorridorOpenAerial || dGoalFirstTouch < 18.5)) {
        const touch = pickDirectionalTouch();
        const touchPushSpeed = onlyGKAheadAerial && dGoalFirstTouch > 7.0 ? 3.85 : 2.85;
        b.vx = Math.sin(touch.yaw) * touchPushSpeed;
        b.vz = Math.cos(touch.yaw) * touchPushSpeed;
        b.vy = b.y > 0.28 ? -1.2 : 0;
        p.targetYaw = touch.yaw;
        p.yaw = moveAngleToward(p.yaw, touch.yaw, 0.72);
        runtime.lastCarrierId = p.id;
        runtime.carrierTouchCount = 1;
        if (onlyGKAheadAerial && dGoalFirstTouch > 7.0 && p.stamina > 10) {
          runtime.fastDribbleUntilById ??= {};
          runtime.fastDribbleUntilById[p.id] = clockSec + 0.32;
        }
        p.lastActionLabel = touch.label;
      } else if (
        canChestControlToFeet &&
        frontOpenForChest &&
        aerialLanes.bestEscapeMode !== 'NONE' &&
        (hasDribbleSpaceAerial || enemyBehindCbMf || aerialLanes.frontTightEnemyDist >= 1.85)
      ) {
        const touch = pickDirectionalTouch();
        b.vx = Math.sin(touch.yaw) * 2.75;
        b.vz = Math.cos(touch.yaw) * 2.75;
        b.vy = -1.3;
        p.targetYaw = touch.yaw;
        p.yaw = moveAngleToward(p.yaw, touch.yaw, 0.55);
        p.lastActionLabel = touch.label;
      } else {
        b.vx *= 0.20;
        b.vz *= 0.20;
        b.vy = b.y > 0.28 ? -1.5 : 0;
        p.lastActionLabel = isLowFirstTouchControl ? 'Đỡ bóng 1 chạm gọn xuống chân!' : 'Đỡ ngực xuống chân giữ bóng!';
      }
      b.y = Math.min(b.y, 0.42);
      b.lastTouchTeam = p.team;
      b.lastTouchPlayerId = p.id;
      b.isFootPass = false;
      b.passTargetId = null;
      b.passProtectTimer = 0;
      b.isDecisiveAssist = false;
      p.cooldown = 0.16;
      p.animState = 'dribble';
      hooks.setFocusSummary(
        isLowFirstTouchControl
          ? `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} đỡ 1 chạm mở bóng mượt mà`
          : `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} đỡ ngực xuống chân mượt mà`
      );
      return;
    }
  }

  const strideTouch = getClosestStrideFootDist3D(p, b);

  // Calculate alignment of chaser p relative to enemy carrier's movement/facing (behind > 0.35, level/ahead <= 0.30)
  const carrierTarget = enemyClosestToBall || nearestOutfieldEnemy || null;
  let cosBehindCarrier = 0;
  let carrierFwdX = 0;
  let carrierFwdZ = 0;
  if (carrierTarget) {
    const cSpd = Math.hypot(carrierTarget.vx, carrierTarget.vz);
    carrierFwdX = cSpd > 0.75 ? carrierTarget.vx / cSpd : Math.sin(carrierTarget.yaw);
    carrierFwdZ = cSpd > 0.75 ? carrierTarget.vz / cSpd : Math.cos(carrierTarget.yaw);
    const toBallX = b.x - p.x;
    const toBallZ = b.z - p.z;
    const toBallLen = Math.max(0.05, Math.hypot(toBallX, toBallZ));
    cosBehindCarrier = (toBallX / toBallLen) * carrierFwdX + (toBallZ / toBallLen) * carrierFwdZ;
  }
  const isTrailingFromBehind = Boolean(carrierTarget && (enemyControlsBallAtFeet || ballOwnedByEnemy) && cosBehindCarrier > 0.35);
  const carrierBodySeg = carrierTarget
    ? pointToSegmentDist(carrierTarget.x, carrierTarget.z, p.x, p.z, b.x, b.z)
    : null;
  const shieldedByCarrierBack = Boolean(
    carrierTarget &&
      (enemyControlsBallAtFeet || ballOwnedByEnemy) &&
      (isTrailingFromBehind ||
        (cosBehindCarrier > 0.12 &&
          carrierBodySeg &&
          carrierBodySeg.t > 0.05 &&
          carrierBodySeg.t < 0.94 &&
          carrierBodySeg.dist < 0.44))
  );
  const tackleCooldownReady = !(runtime.tackleCooldownUntilById && clockSec < runtime.tackleCooldownUntilById[p.id]);

  // Physical 2-way shoulder-to-shoulder body pressure (tì đè) de-duplicated per tick via runtime.shieldAppliedIds
  const applyingShoulderShieldPressure = Boolean(
    !b.inGKHandsId &&
    carrierTarget &&
    (enemyControlsBallAtFeet || ballOwnedByEnemy) &&
    (isPresser || p.role === 'CB') &&
    dist2D(p.x, p.z, carrierTarget.x, carrierTarget.z) < 1.25 &&
    p.actionTimer <= 0
  );
  const shieldPairKey = carrierTarget ? `${p.id}>${carrierTarget.id}` : '';
  if (
    applyingShoulderShieldPressure &&
    carrierTarget &&
    (!runtime.shieldAppliedIds || !runtime.shieldAppliedIds.has(shieldPairKey))
  ) {
    runtime.shieldAppliedIds?.add(shieldPairKey);
    const pPower = p.heightScale * 0.72 + (p.stamina / 100) * 0.28;
    const cPower = carrierTarget.heightScale * 0.72 + (carrierTarget.stamina / 100) * 0.28;
    const duelRatio = clamp(pPower / Math.max(0.5, cPower), 0.75, 1.32);

    if (cosBehindCarrier <= 0.48) {
      // Legal side/shoulder duel (< 75 deg): strength & stamina decide slow-down + gentle reciprocal recoil
      const bodyDamp = Math.pow(clamp(0.54 - (duelRatio - 1) * 0.18, 0.36, 0.62), dt);
      carrierTarget.vx *= bodyDamp;
      carrierTarget.vz *= bodyDamp;
      const challengerRecoil = Math.pow(clamp(0.84 + (duelRatio - 1) * 0.08, 0.76, 0.94), dt);
      p.vx *= challengerRecoil;
      p.vz *= challengerRecoil;
    } else {
      // Behind chase drag ("tì đè sau vai"): prevents full sprint breakaway; reckless rear barge risks foul
      const bodyDamp = Math.pow(0.45, dt);
      carrierTarget.vx *= bodyDamp;
      carrierTarget.vz *= bodyDamp;
      if (
        cosBehindCarrier > 0.84 &&
        Math.hypot(p.vx, p.vz) > 4.3 &&
        dist2D(p.x, p.z, carrierTarget.x, carrierTarget.z) < 0.78 &&
        rng() < config.referee.foulStrictness * 0.012
      ) {
        carrierTarget.stumbleTimer = 0.65;
        const defBox = isInsideOwnBox(p.team, carrierTarget.x, carrierTarget.z, half);
        if (defBox) {
          hooks.onStartSetPiece('PENALTY', carrierTarget.team, -dir * (HALF_L - 4.4), 0, 'PHẠT PENALTY! Đẩy người từ phía sau');
        } else {
          hooks.onStartSetPiece('FREE_KICK', carrierTarget.team, carrierTarget.x, carrierTarget.z, 'PHẠM LỖI! Tì đè đẩy người từ phía sau');
        }
        return;
      }
    }
  }

  const rankedThreats =
    p.role === 'CB'
      ? rankDefensiveThreats(
          enemies.filter((e) => e.role !== 'GK' && !e.isEjected),
          ownGoalX,
          dir
        )
      : [];
  const cbMfMate = p.role === 'CB' ? players.find((m) => m.team === p.team && m.role === 'MF' && !m.isEjected) : undefined;
  const cbSecondThreat =
    p.role === 'CB'
      ? rankedThreats.find((t) => !enemyClosestToBall || t.id !== enemyClosestToBall.id) ?? rankedThreats[1]
      : undefined;
  const cbDeepDangerCount =
    p.role === 'CB'
      ? rankedThreats.filter((t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.5 || (t.x - ownGoalX) * dir < 16.5).length
      : 0;
  const cbConfidentEngage =
    p.role === 'CB' &&
    (cbDeepDangerCount < 2 ||
      Boolean(cbMfMate && cbSecondThreat && dist2D(cbMfMate.x, cbMfMate.z, cbSecondThreat.x, cbSecondThreat.z) <= 2.95));

  // 2. Ball Interaction: Gate ONLY standing/slide tackles on tackleCooldownReady & !shieldedByCarrierBack
  if (!b.inGKHandsId && !isProtectedPassToOther && p.cooldown <= 0) {
    if (
      tackleCooldownReady &&
      !shieldedByCarrierBack &&
      (enemyControlsBallAtFeet || ballOwnedByEnemy) &&
      (isPresser || p.role === 'CB') &&
      distBall < 1.38 &&
      distBall > 0.42 &&
      p.actionTimer <= 0
    ) {
      const pokeTargetX = b.x + b.vx * 0.04;
      const pokeTargetZ = b.z + b.vz * 0.04;
      const canFrontalSlide =
        p.role === 'CB' &&
        dist2D(b.x, b.z, ownGoalX, 0) < 12.5 &&
        distBall < config.outfieldAI.cbLastManSlideDist &&
        isDefenseBreached(p, b.x, dir) &&
        (carrierMistake || dist2D(b.x, b.z, ownGoalX, 0) < 7.0);

      if (canFrontalSlide) {
        triggerSlideTackle(p, pokeTargetX, pokeTargetZ, clockSec, runtime, hooks);
        return;
      }
      const cb1v2TightWindow =
        carrierMistake || distBall < 0.88 || (b.x - ownGoalX) * dir <= BOX_DEPTH + 0.25;
      if (p.role !== 'CB' || cbConfidentEngage || cb1v2TightWindow) {
        triggerStandingTackle(p, pokeTargetX, pokeTargetZ, clockSec, runtime);
        return;
      }
    }

    const footReachedBall = strideTouch.dist <= b.radius + 0.34;
    const closeEnough = !enemyControlsBallAtFeet && distBall < 0.78 && b.y < 0.85;
    if (
      !teammateOrGKYield &&
      (footReachedBall || closeEnough) &&
      (!enemyControlsBallAtFeet || (!shieldedByCarrierBack && strideTouch.dist <= b.radius + 0.26))
    ) {
      handleBallPossessionDecision(p, players, b, half, clockSec, dt, config, notes, runtime, nearestEnemy, nearestEnemyDist, hooks, rng);
      return;
    }
  }

  // 3. Anchor-Free Fluid Tactical Movement
  let moveX = p.x;
  let moveZ = p.z;
  let moveSpeed = 4.15;
  let desiredAnim: PlayerEntity['animState'] = 'run';
  let holdWaitMode = false;
  let isUrgentSprintEligible = false;
  let faceTargetOverride: { x: number; z: number } | null = null;

  const isClosestFriendlyOutfield =
    !closerTeammateClaimsBall &&
    (distBall < closestFriendlyOutfieldDist - 0.04 ||
      (Math.abs(distBall - closestFriendlyOutfieldDist) <= 0.04 &&
        (!closestMate || p.id < closestMate.id)));
  const oppClearlyCloserAtBall = Boolean(
    !b.inGKHandsId &&
      enemyClosestToBall &&
      enemyClosestToBallDist < 2.25 &&
      enemyClosestToBallDist + 0.65 < distBall &&
      !carrierMistake
  );
  const enemyOwnsBallDropBack = Boolean(
    enemyControlsBallAtFeet || (oppClearlyCloserAtBall && b.lastTouchTeam !== p.team)
  );
  const ballWideOpenForP = Boolean(
    !b.inGKHandsId &&
      !enemyControlsBallAtFeet &&
      !oppClearlyCloserAtBall &&
      (enemyClosestToBallDist >= 2.8 || distBall <= enemyClosestToBallDist + 0.65)
  );
  const ballLooseOrMistake =
    !b.inGKHandsId && !isProtectedPassToOther && (!enemyControlsBallAtFeet || carrierMistake);
  const ownSideLooseClaim =
    b.lastTouchTeam !== p.team ||
    ballSpeed2D < 2.3 ||
    (b.lastTouchPlayerId === p.id && distBall < 3.0);

  const cbQuarterMinFromOpp = HALF_L * 1.5; // 27m from opp goal = 9m (1/4 of 36m pitch) from own goal
  const cbDeepOppHalfAvoid = p.role === 'CB' && (b.x - ownGoalX) * dir > HALF_L * 0.5 && distBall > 2.2;
  const cbFriendlyIncomingPass = Boolean(
    p.role === 'CB' &&
      !b.inGKHandsId &&
      !friendlyControlsBallAtFeet &&
      !closerTeammateClaimsBall &&
      !ownGKClaimsInBox &&
      b.lastTouchTeam === p.team &&
      b.lastTouchPlayerId !== p.id &&
      !isProtectedPassToOther &&
      (isChosenReceiver ||
        (isClosestFriendlyOutfield &&
          (b.x - ownGoalX) * dir <= HALF_L * 0.5 + 3.0 &&
          (distBall < 9.5 || dist2D(p.x, p.z, b.x + b.vx * 0.25, b.z + b.vz * 0.25) < 4.8) &&
          (distBall <= enemyClosestToBallDist + 1.35 || ballSpeed2D >= 2.5)))
  );
  const shouldCollectLooseBall =
    ballLooseOrMistake &&
    !cbDeepOppHalfAvoid &&
    !friendlyControlsBallAtFeet &&
    !closerTeammateClaimsBall &&
    !ownGKClaimsInBox &&
    isClosestFriendlyOutfield &&
    !oppClearlyCloserAtBall &&
    (ballWideOpenForP || distBall < Math.min(enemyClosestToBallDist + 0.95, 7.8) || ownSideLooseClaim);
  const cbShouldCollectLooseBall = p.role === 'CB' && (shouldCollectLooseBall || cbFriendlyIncomingPass);

  const ownGKHoldsBall = Boolean(ownGK && b.inGKHandsId === ownGK.id);
  const poss = getTeamPossessionState(players, b);
  const teamHasBall = (p.team === 'home' ? poss.homeHasBall : poss.awayHasBall) || ownGKHoldsBall || ownGKClaimsInBox;
  const ballDeepOwnHalf = (b.x - ownGoalX) * dir < PITCH_LENGTH * config.outfieldAI.fwHelpDefenseTrigger;
  if (teamHasBall && p.hasGKCommand) {
    p.hasGKCommand = null;
  }

  const topCBThreat = rankedThreats[0];
  const carrierIsTopCBThreat = Boolean(
    !topCBThreat ||
      !enemyClosestToBall ||
      topCBThreat.id === enemyClosestToBall.id ||
      dist2D(b.x, b.z, ownGoalX, 0) < dist2D(topCBThreat.x, topCBThreat.z, ownGoalX, 0) + 1.8
  );
  const cbCarrierInsideOwnZone = (b.x - ownGoalX) * dir <= HALF_L * 0.5 + 2.5 && carrierIsTopCBThreat;
  const cbGkStrandedStatus = p.role === 'CB' ? isGKStranded(ownGK, b, ownGoalX, dir) : { stranded: false, recoverX: 0, recoverZ: 0 };
  if (p.role === 'CB' && p.hasGKCommand && p.markingTargetId === null && !cbGkStrandedStatus.stranded) {
    p.hasGKCommand = null;
  }

  // Prevent MF from double-pressing the ball carrier in own zone when CB is already on carrier and a 2nd deep threat is uncovered
  let mfSuppressPressFor1v2 = false;
  if (p.role === 'MF' && isPresser && !teamHasBall && !b.inGKHandsId && (b.x - ownGoalX) * dir < 17.5) {
    const cbMate = players.find((m) => m.team === p.team && m.role === 'CB' && !m.isEjected);
    if (cbMate && dist2D(cbMate.x, cbMate.z, b.x, b.z) <= distBall + 0.45) {
      const mfThreats = rankDefensiveThreats(
        enemies.filter((e) => e.role !== 'GK'),
        ownGoalX,
        dir
      );
      const deepCount = mfThreats.filter(
        (t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.0 || (t.x - ownGoalX) * dir < 16.5
      ).length;
      const secondThreat = mfThreats.find((t) => !cbMate.markingTargetId || t.id !== cbMate.markingTargetId) ?? mfThreats[1];
      if (
        deepCount >= 2 &&
        secondThreat &&
        (dist2D(secondThreat.x, secondThreat.z, ownGoalX, 0) < 17.5 || (secondThreat.x - ownGoalX) * dir < 17.5)
      ) {
        const fwCoveringSecond = players.some(
          (m) =>
            m.team === p.team &&
            !m.isEjected &&
            (m.role === 'FW_L' || m.role === 'FW_R') &&
            dist2D(m.x, m.z, secondThreat.x, secondThreat.z) <= 3.0
        );
        if (!fwCoveringSecond) {
          mfSuppressPressFor1v2 = true;
        }
      }
    }
  }

  if (p.role === 'CB' && p.hasGKCommand && !cbShouldCollectLooseBall && cbGkStrandedStatus.stranded) {
    p.markingTargetId = null;
    moveX = p.hasGKCommand.targetX;
    moveZ = p.hasGKCommand.targetZ;
    moveSpeed = 4.85;
    isUrgentSprintEligible = true;
    if (!p.lastActionLabel.includes('theo lệnh') && !p.lastActionLabel.includes('bị trớ')) {
      p.lastActionLabel = 'CB chắn khung thành khi GK bị trớ!';
    }
  } else if (
    (isChosenReceiver || cbFriendlyIncomingPass) &&
    !b.inGKHandsId &&
    !(p.role === 'CB' && cbGkStrandedStatus.stranded)
  ) {
    isUrgentSprintEligible = true;
    const distToLanding = dist2D(p.x, p.z, p.intentX, p.intentZ);
    if (isChosenReceiver && distBall > 3.6 && b.y > 1.45) {
      moveX = clamp(p.intentX, -HALF_L + 0.8, HALF_L - 0.8);
      moveZ = clamp(p.intentZ, -HALF_W + 0.8, HALF_W - 0.8);
      if (distToLanding < 0.6) {
        holdWaitMode = true;
        faceTargetOverride = { x: b.x, z: b.z };
        p.lastActionLabel = 'Đợi bóng rơi từ GK';
      } else {
        moveSpeed = p.role === 'FW_L' || p.role === 'FW_R' ? 4.75 : 4.55;
        p.lastActionLabel = p.role === 'CB' ? 'CB ưu tiên tiến lên đón nhận đường chuyền!' : 'Chạy tới điểm rơi đường chuyền';
      }
    } else {
      const leadX = b.x + b.vx * 0.14;
      const leadZ = b.z + b.vz * 0.14;
      moveX =
        p.role === 'CB'
          ? clampFromOwn(dir, leadX, 2.0, cbQuarterMinFromOpp)
          : clamp(leadX, -HALF_L + 0.6, HALF_L - 0.6);
      moveZ = clamp(leadZ, -HALF_W + 0.6, HALF_W - 0.6);
      moveSpeed = p.role === 'FW_L' || p.role === 'FW_R' ? 4.75 : p.role === 'CB' ? 4.65 : 4.35;
      p.lastActionLabel = p.role === 'CB' ? 'CB ưu tiên tiến lên đón nhận đường chuyền!' : 'Đón đường chuyền';
    }
  } else if (shouldCollectLooseBall) {
    if (p.role === 'CB') {
      p.markingTargetId =
        enemyClosestToBall && ballOwnedByEnemy
          ? enemyClosestToBall.id
          : topCBThreat && topCBThreat.x * dir <= 1.5
            ? topCBThreat.id
            : null;
    }
    moveX =
      p.role === 'CB'
        ? clampFromOwn(dir, b.x + b.vx * 0.14, 2.0, cbQuarterMinFromOpp)
        : clamp(b.x + b.vx * 0.14, -HALF_L + 0.5, HALF_L - 0.5);
    moveZ = clamp(b.z + b.vz * 0.14, -HALF_W + 0.5, HALF_W - 0.5);
    moveSpeed = ballWideOpenForP ? (distBall > 2.8 ? 5.10 : 4.75) : distBall > 3.2 ? 5.0 : 4.6;
    desiredAnim = distBall > 3.4 ? 'sprint' : 'run';
    isUrgentSprintEligible = true;
    p.lastActionLabel = carrierMistake
      ? 'Lao cắt bóng lỗi đối thủ!'
      : ballWideOpenForP
        ? 'Bóng trống đối thủ xa — Lao lên thu hồi bóng trống giữ ngay!'
        : 'Lao lên thu hồi bóng trống!';
  } else if (
    p.role === 'CB' &&
    !b.inGKHandsId &&
    !ownGKClaimsInBox &&
    ((cbGkStrandedStatus.stranded && dist2D(b.x, b.z, ownGoalX, 0) < 15.0) ||
      (enemyControlsBallAtFeet && cbCarrierInsideOwnZone && !(isPresser && shieldedByCarrierBack)))
  ) {
    const { stranded: gkStranded, recoverX, recoverZ } = cbGkStrandedStatus;

    if (gkStranded && dist2D(b.x, b.z, ownGoalX, 0) < 15.0) {
      moveX = recoverX;
      moveZ = recoverZ;
      moveSpeed = 5.05;
      desiredAnim = 'sprint';
      isUrgentSprintEligible = true;
      p.lastActionLabel = 'CB chắn khung thành khi GK bị trớ!';
    } else {
      const threat = enemyClosestToBall && enemyClosestToBallDist < 2.1 ? enemyClosestToBall : null;
      if (threat) p.markingTargetId = threat.id;
      const tx = threat ? threat.x + threat.vx * 0.16 : b.x + b.vx * 0.12;
      const tz = threat ? threat.z + threat.vz * 0.16 : b.z + b.vz * 0.12;
      const dThreat = dist2D(p.x, p.z, tx, tz);
      const gx = ownGoalX - tx;
      const gz = 0 - tz;
      const gLen = Math.max(0.1, Math.hypot(gx, gz));
      const threatFoot = threat ? evaluateEnemyBodyAndFootThreat(threat, ownGoalX, dir) : null;
      const carrierFacingGoalDanger = Boolean(threat && threatFoot?.isFacingGoalDanger);

      if (!cbConfidentEngage) {
        const slot1v2 = computeCB1v2DelayTarget(tx, tz, ownGoalX, dir, cbQuarterMinFromOpp, threatFoot);
        moveX = slot1v2.x;
        moveZ = slot1v2.z;
        faceTargetOverride = { x: p.x + dir * 4.5, z: tz * 0.55 + b.z * 0.45 };
        isUrgentSprintEligible = dThreat > 1.35 || dist2D(p.x, p.z, moveX, moveZ) > 1.25;
        moveSpeed = dist2D(p.x, p.z, moveX, moveZ) > 1.45 ? 4.95 : 4.45;
        desiredAnim = dThreat <= 2.2 ? 'jockey' : 'run';
        p.lastActionLabel = slot1v2.stoppedAtBoxEdge
          ? 'CB dừng vạch vòng cấm che góc sút đối thủ (1v2)'
          : 'CB vừa thủ vừa lùi áp sát che khoảng sút (1v2)';
      } else {
        if (carrierFacingGoalDanger && threatFoot) {
          const engageGap = 0.62;
          const footShadeX = threatFoot.strongFootShadeX * 0.75;
          const footShadeZ = threatFoot.strongFootShadeZ * 0.75;
          moveX = clampFromOwn(dir, tx + (gx / gLen) * engageGap + footShadeX, 2.0, cbQuarterMinFromOpp);
          moveZ = clamp(tz + (gz / gLen) * engageGap + footShadeZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
        } else {
          // Tight goal-side cushion inside own 1/4 pitch (defending toward home goal, never drifting to touchline)
          const cushionGap = 0.78;
          const inwardShift =
            Math.abs(tz) > 0.25 ? -Math.sign(tz) * clamp(Math.abs(tz) * 0.26, 0.42, 1.05) : 0;
          moveX = clampFromOwn(dir, tx - dir * cushionGap, 2.0, cbQuarterMinFromOpp);
          moveZ = clamp(tz + inwardShift, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
        }

        if (ownGK && dist2D(moveX, moveZ, ownGoalX, 0) > 5.2) {
          const sight = pointToSegmentDist(moveX, moveZ, ownGK.x, ownGK.z, b.x, b.z);
          if (sight.t > 0.08 && sight.t < 0.92 && sight.dist < 1.0) {
            const shiftSign = Math.abs(moveZ) > 0.6 ? -Math.sign(moveZ) : moveZ >= b.z ? 1 : -1;
            moveZ = clamp(moveZ + shiftSign * 0.95, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
          }
        }

        // Back always toward own GK (face upfield toward attacker & ball lane)
        faceTargetOverride = { x: p.x + dir * 4.5, z: tz * 0.55 + b.z * 0.45 };
        isUrgentSprintEligible = dThreat > 1.35;

        if (dThreat > 1.65) {
          moveSpeed = 5.20;
          desiredAnim = dThreat > 2.8 ? 'sprint' : 'run';
          p.lastActionLabel = carrierFacingGoalDanger
            ? 'CB áp sát nhanh che góc hướng nhà!'
            : 'CB kèm sát hướng nhà (1/4 sân)';
        } else {
          moveSpeed = 4.85;
          desiredAnim = dThreat <= 2.0 ? 'jockey' : 'run';
          p.lastActionLabel =
            carrierFacingGoalDanger && threatFoot && threatFoot.strongFootOpenScore >= 0.45
              ? `CB áp sát chặt bịt chân ${threatFoot.preferredFoot === 'left' ? 'trái' : 'phải'} tìm cơ hội tắc bóng`
              : carrierFacingGoalDanger
                ? 'CB áp sát chặt đối thủ hướng nhà tìm cơ hội tắc bóng'
                : 'CB kèm sát hướng nhà (1/4 sân, lưng về GK)';
        }
      }
    }
  } else if (
    isPresser &&
    !mfSuppressPressFor1v2 &&
    !b.inGKHandsId &&
    !friendlyControlsBallAtFeet &&
    !closerTeammateClaimsBall &&
    !ownGKClaimsInBox &&
    !(
      (p.role === 'CB' || p.role === 'MF') &&
      enemyOwnsBallDropBack &&
      distBall > 2.85 &&
      (b.x - ownGoalX) * dir < 15.0
    )
  ) {
    if (p.role === 'CB') {
      p.markingTargetId =
        enemyClosestToBall && ballOwnedByEnemy
          ? enemyClosestToBall.id
          : topCBThreat && topCBThreat.x * dir <= 1.5
            ? topCBThreat.id
            : null;
    }
    isUrgentSprintEligible = true;
    if (shieldedByCarrierBack && carrierTarget && distBall < 3.6) {
      // Blocked behind carrier's back: circle ahead laterally around hip (preferring goal-side inside corridor) to cut off & tackle cleanly
      const perpX = -carrierFwdZ;
      const perpZ = carrierFwdX;
      const insideZBias = Math.abs(carrierTarget.z) > 0.25 ? -Math.sign(carrierTarget.z) : 0;
      const sideA = perpZ * insideZBias >= 0 ? 1 : -1;
      const selfSide = (p.x - carrierTarget.x) * perpX + (p.z - carrierTarget.z) * perpZ >= 0 ? 1 : -1;
      const circleSign = insideZBias !== 0 ? sideA : selfSide;
      const rawCircleX = carrierTarget.x + carrierFwdX * 0.95 + perpX * circleSign * 0.78;
      const rawCircleZ = carrierTarget.z + carrierFwdZ * 0.95 + perpZ * circleSign * 0.78;
      moveX =
        p.role === 'CB'
          ? clampFromOwn(dir, rawCircleX, 2.0, cbQuarterMinFromOpp)
          : clamp(rawCircleX, -HALF_L + 0.5, HALF_L - 0.5);
      moveZ =
        p.role === 'CB'
          ? clamp(rawCircleZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49)
          : clamp(rawCircleZ, -HALF_W + 0.5, HALF_W - 0.5);
      moveSpeed = distBall > 2.6 ? 5.05 : 4.80;
      desiredAnim = distBall > 3.2 ? 'sprint' : 'run';
      p.lastActionLabel = 'Vòng lên trước — Tì đè & tìm góc tắc bóng!';
    } else {
      moveX =
        p.role === 'CB'
          ? clampFromOwn(dir, b.x + b.vx * 0.15, 2.0, cbQuarterMinFromOpp)
          : clamp(b.x + b.vx * 0.15, -HALF_L + 0.5, HALF_L - 0.5);
      moveZ =
        p.role === 'CB'
          ? clamp(b.z + b.vz * 0.15, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49)
          : clamp(b.z + b.vz * 0.15, -HALF_W + 0.5, HALF_W - 0.5);
      moveSpeed = ballWideOpenForP
        ? distBall > 2.8
          ? 5.10
          : 4.75
        : p.role === 'CB'
          ? distBall > 2.4
            ? 5.15
            : 4.80
          : distBall > 3.6
            ? 4.95
            : 4.45;
      desiredAnim = distBall > 3.6 ? 'sprint' : 'run';
      p.lastActionLabel = ballWideOpenForP
        ? 'Bóng trống đối thủ xa — Lao lên thu hồi bóng trống giữ ngay!'
        : 'Áp sát tranh bóng';
    }
  } else {
    if ((ownGKHoldsBall || ownGKClaimsInBox) && ownGK) {
      p.offballRun = null;
      if (nearestEnemy && nearestEnemyDist < 3.6) {
        const awayX = p.x - nearestEnemy.x;
        const awayZ = p.z - nearestEnemy.z;
        const aLen = Math.max(0.1, Math.hypot(awayX, awayZ));
        const peelSideZ = p.z >= 0 ? -1 : 1;
        const targetBaseX =
          p.role === 'CB'
            ? ownGoalX + dir * 7.8
            : p.role === 'MF'
              ? dir * -1.2
              : dir * 6.5;
        const targetBaseZ =
          p.role === 'CB'
            ? clamp(p.z + peelSideZ * 3.8, -HALF_W + 2.2, HALF_W - 2.2)
            : p.role === 'MF'
              ? clamp(p.z + peelSideZ * 4.2, -HALF_W + 2.2, HALF_W - 2.2)
              : p.role === 'FW_L'
                ? -5.8
                : 5.8;
        moveX = clamp(targetBaseX * 0.55 + (p.x + (awayX / aLen) * 3.2) * 0.45, -HALF_L + 2.2, HALF_L - 2.2);
        moveZ = clamp(targetBaseZ * 0.55 + (p.z + (awayZ / aLen) * 3.2) * 0.45, -HALF_W + 1.8, HALF_W - 1.8);
        moveSpeed = 4.65;
        faceTargetOverride = { x: ownGK.x, z: ownGK.z };
        p.lastActionLabel = ownGKClaimsInBox ? 'Nhường GK ôm bóng & thoát kèm mở góc' : 'Thoát kèm mở góc an toàn cho GK';
      } else {
        const pocket = findOpenAttackingPocket(p, players, b, half, config.outfieldAI.fwDualRunSpread);
        moveX = clamp(pocket.x, -HALF_L + 2.2, HALF_L - 2.2);
        moveZ = clamp(pocket.z, -HALF_W + 1.8, HALF_W - 1.8);
        moveSpeed = 4.15;
        faceTargetOverride = { x: ownGK.x, z: ownGK.z };
        p.lastActionLabel = ownGKClaimsInBox ? 'Nhường GK ôm bóng & mở góc' : 'Giữ khoảng trống an toàn đón bóng GK';
      }
    } else if (!teamHasBall) {
      p.offballRun = null;
      if (runtime.giveAndGoState?.[p.id]) {
        delete runtime.giveAndGoState[p.id];
      }
      // Compute live marking target even when hasGKCommand is active so CB/MF track live attackers smoothly
      const markSlot = getDefensiveMarkingTarget(p, players, b, half, ballDeepOwnHalf, enemyControlsBallAtFeet);
      const hasLiveGKOrder = (p.role === 'MF' || p.role === 'CB') && Boolean(p.hasGKCommand);
      const useGKAssignedPos = Boolean(
        p.role === 'CB' &&
          p.hasGKCommand &&
          p.markingTargetId &&
          Number.isFinite(p.hasGKCommand.targetX) &&
          dist2D(p.hasGKCommand.targetX, p.hasGKCommand.targetZ, ownGoalX, 0) < 17.5
      );
      moveX = useGKAssignedPos && p.hasGKCommand ? p.hasGKCommand.targetX : markSlot.x;
      moveZ = useGKAssignedPos && p.hasGKCommand ? p.hasGKCommand.targetZ : markSlot.z;
      if (p.role === 'CB') {
        moveX = clampFromOwn(dir, moveX, 2.0, cbQuarterMinFromOpp);
        moveZ = clamp(moveZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
      }
      moveSpeed = hasLiveGKOrder ? 4.65 : markSlot.urgent ? 4.45 : 3.55;
      desiredAnim = markSlot.jockey ? 'jockey' : 'run';
      if (markSlot.urgent || hasLiveGKOrder) isUrgentSprintEligible = true;
      if (markSlot.faceTarget) faceTargetOverride = markSlot.faceTarget;
      p.lastActionLabel =
        useGKAssignedPos && p.lastActionLabel.includes('theo lệnh')
          ? p.lastActionLabel
          : hasLiveGKOrder && !markSlot.label.includes('theo lệnh')
            ? `${markSlot.label} theo lệnh GK`
            : markSlot.label;
    } else {
      const activeGG = runtime.giveAndGoState?.[p.id];
      if (activeGG && (clockSec > activeGG.untilSec || p.stamina < 18)) {
        if (runtime.giveAndGoState) delete runtime.giveAndGoState[p.id];
      }

      const receivingPass =
        !b.inGKHandsId &&
        !friendlyControlsBallAtFeet &&
        !closerTeammateClaimsBall &&
        b.lastTouchTeam === p.team &&
        b.lastTouchPlayerId !== p.id &&
        (isChosenReceiver ||
          (!b.passTargetId &&
            (p.role !== 'CB' || b.x * dir <= 1.5) &&
            distBall < 11.0 &&
            (p.lastActionLabel === 'Đón đường chuyền' || isPresser)));

      if (isProtectedPassToOther && distBall < 2.35 && b.y < 1.9) {
        const bv = Math.hypot(b.vx, b.vz);
        const bnx = bv > 0.2 ? b.vx / bv : 1;
        const bnz = bv > 0.2 ? b.vz / bv : 0;
        const sideSign = (p.x - b.x) * -bnz + (p.z - b.z) * bnx >= 0 ? 1 : -1;
        moveX = clamp(p.x + -bnz * sideSign * 1.4, -HALF_L + 0.8, HALF_L - 0.8);
        moveZ = clamp(p.z + bnx * sideSign * 1.4, -HALF_W + 0.8, HALF_W - 0.8);
        moveSpeed = 3.85;
        p.lastActionLabel = 'Né đường bóng cho đồng đội';
      } else if (!isChosenReceiver && distBall < 2.85 && (friendlyControlsBallAtFeet || closerTeammateClaimsBall)) {
        const pocket = findOpenAttackingPocket(p, players, b, half, config.outfieldAI.fwDualRunSpread);
        let px = pocket.x;
        let pz = pocket.z;
        if (dist2D(px, pz, b.x, b.z) < 3.2) {
          const awayX = p.x - b.x;
          const awayZ = p.z - b.z;
          const awayLen = Math.hypot(awayX, awayZ);
          const nx = awayLen > 0.1 ? awayX / awayLen : dir * 0.4;
          const nz = awayLen > 0.1 ? awayZ / awayLen : p.z >= 0 ? 0.9 : -0.9;
          px = clamp(b.x + nx * 3.6, -HALF_L + 1.8, HALF_L - 1.8);
          pz = clamp(b.z + nz * 3.6, -HALF_W + 1.6, HALF_W - 1.6);
        }
        if (p.role === 'CB') {
          px = clampFromOwn(dir, px, 2.6, cbQuarterMinFromOpp);
        } else if (p.role === 'MF') {
          const mfCap = computeMFRecoveryCeiling(p.team, players, b, half, p);
          px = clampFromOwn(dir, px, 9.5, Math.max(8.5, HALF_L - mfCap.maxSupportProg));
        }
        p.intentX = px;
        p.intentZ = pz;
        p.intentTimer = 0.45;
        moveX = px;
        moveZ = pz;
        moveSpeed = 4.35;
        p.lastActionLabel = 'Giãn khoảng trống tránh tranh bóng đồng đội';
      } else if (receivingPass) {
        isUrgentSprintEligible = true;
        if (isChosenReceiver && dist2D(p.x, p.z, p.intentX, p.intentZ) > 0.9 && distBall > 3.2) {
          moveX = clamp(p.intentX, -HALF_L + 0.8, HALF_L - 0.8);
          moveZ = clamp(p.intentZ, -HALF_W + 0.8, HALF_W - 0.8);
        } else {
          moveX = clamp(b.x + b.vx * 0.16, -HALF_L + 0.8, HALF_L - 0.8);
          moveZ = clamp(b.z + b.vz * 0.16, -HALF_W + 0.8, HALF_W - 0.8);
        }
        moveSpeed = p.role === 'FW_L' || p.role === 'FW_R' ? 4.75 : 4.35;
        if (p.x * dir > 1.5 && distBall < 5.5) {
          faceTargetOverride = { x: p.x * 0.2 + oppGoalX * 0.4 + b.x * 0.4, z: b.z * 0.55 };
        }
        p.lastActionLabel = 'Đón đường chuyền';
      } else if (runtime.giveAndGoState?.[p.id]) {
        const gg = runtime.giveAndGoState[p.id];
        moveX = gg.targetX;
        moveZ = gg.targetZ;
        if (p.role === 'CB') {
          moveX = clampFromOwn(dir, moveX, 2.6, cbQuarterMinFromOpp);
        } else if (p.role === 'MF') {
          const mfCap = computeMFRecoveryCeiling(p.team, players, b, half, p);
          moveX = clampFromOwn(dir, moveX, 9.5, Math.max(8.5, HALF_L - mfCap.maxSupportProg));
        }
        const distToGG = dist2D(p.x, p.z, moveX, moveZ);
        if (distToGG < 0.55) {
          holdWaitMode = true;
          faceTargetOverride = { x: b.x, z: b.z };
          p.lastActionLabel = 'Đón nhịp bật tường một-hai!';
        } else {
          moveSpeed = p.role === 'CB' ? 4.05 : p.role === 'MF' ? 4.45 : 4.75;
          desiredAnim = p.stamina >= 30 && distToGG > 1.8 ? 'sprint' : 'run';
          isUrgentSprintEligible = p.stamina >= 30;
          p.lastActionLabel = 'Chạy chỗ hỗ trợ một-hai!';
        }
      } else {
        const isFW = p.role === 'FW_L' || p.role === 'FW_R';
        const passLaneFromBall = isFW || p.role === 'MF' ? evaluatePassLane(b.x, b.z, p.x, p.z, enemies) : 1;
        const nearOppGK = Boolean(isFW && oppGK && dist2D(p.x, p.z, oppGK.x, oppGK.z) < 3.4);
        const oppInOwnHalf = p.role === 'CB' && enemies.some((e) => e.role !== 'GK' && e.x * dir <= 1.5);
        const ballDistToSelf = Math.max(0.25, distBall);
        const toBallX = (b.x - p.x) / ballDistToSelf;
        const toBallZ = (b.z - p.z) / ballDistToSelf;
        const incomingMarkedSelf =
          (isFW || p.role === 'MF') &&
          enemies.some((e) => {
            if (e.role === 'GK' || e.isEjected) return false;
            const ed = dist2D(e.x, e.z, p.x, p.z);
            const seg = pointToSegmentDist(e.x, e.z, b.x, b.z, p.x, p.z);
            const incomingDot = ed > 0.08 ? ((e.x - p.x) * toBallX + (e.z - p.z) * toBallZ) / ed : 1;
            return (seg.t >= 0.52 && seg.t <= 1.06 && seg.dist < 1.38) || (incomingDot > 0.28 && ed < 2.65 && seg.dist < 1.65);
          });
        const intentLane =
          isFW || p.role === 'MF' ? evaluatePassLane(b.x, b.z, p.intentX, p.intentZ, enemies) : 1;
        const intentMinEnemyDist =
          isFW || p.role === 'MF' ? minDistToPlayers(p.intentX, p.intentZ, enemies, true) : 9;
        const intentCompromised =
          isFW &&
          dist2D(p.x, p.z, p.intentX, p.intentZ) > 0.55 &&
          (intentMinEnemyDist < 2.05 || intentLane < 0.45);
        const fwTransitionReset = isFW && (!p.offballRun || clockSec > p.offballRun.untilSec);
        const fwNeedsBreakout =
          isFW &&
          (fwTransitionReset ||
            nearestEnemyDist < 2.65 ||
            incomingMarkedSelf ||
            intentCompromised ||
            passLaneFromBall < 0.48 ||
            nearOppGK ||
            distBall > 17.5 ||
            p.intentX * dir < 0.8);
        const cbNeedsAdjust =
          p.role === 'CB' &&
          (p.intentX * dir > -1.0 ||
            (oppInOwnHalf && !p.markingTargetId) ||
            Boolean(
              topCBThreat &&
                topCBThreat.x * dir <= 1.5 &&
                dist2D(p.intentX, p.intentZ, topCBThreat.x, topCBThreat.z) > 3.2
            ));
        const mfCap = p.role === 'MF' ? computeMFRecoveryCeiling(p.team, players, b, half, p) : null;
        const mfNeedsAdjust =
          p.role === 'MF' &&
          mfCap !== null &&
          (p.intentX * dir > mfCap.maxSupportProg + 0.5 ||
            (mfCap.remainingThreat !== undefined &&
              p.intentX * dir > mfCap.remainingThreat.x * dir + 1.2 &&
              dist2D(p.intentX, p.intentZ, mfCap.remainingThreat.x, mfCap.remainingThreat.z) > mfCap.maxRecoveryRadius + 0.35) ||
            (b.x - p.intentX) * dir < -5.5 ||
            (mfCap.ownHalfOppsCount >= 2 && p.intentX * dir > 2.4) ||
            (b.x * dir < -2.0 && mfCap.ownHalfOppsCount >= 1 && p.intentX * dir > 3.0) ||
            (mfCap.ownHalfOppsCount === 0 &&
              (incomingMarkedSelf || intentMinEnemyDist < 1.95 || (passLaneFromBall < 0.48 && nearestEnemyDist < 2.6))));
        if (fwNeedsBreakout || cbNeedsAdjust || mfNeedsAdjust) {
          p.intentTimer = 0;
        }
        if (p.intentTimer <= 0) {
          const pocket = findOpenAttackingPocket(p, players, b, half, config.outfieldAI.fwDualRunSpread);
          p.intentX = pocket.x;
          p.intentZ = pocket.z;
          p.intentTimer = config.outfieldAI.offballCommitSec * (0.95 + rng() * 0.4);
          p.lastActionLabel = pocket.label;
          p.offballRun = pocket.runPattern
            ? {
                pattern: pocket.runPattern,
                targetX: pocket.x,
                targetZ: pocket.z,
                untilSec: clockSec + p.intentTimer,
                ...(pocket.partnerId ? { partnerId: pocket.partnerId } : {}),
              }
            : null;
        }
        moveX = p.intentX;
        moveZ = p.intentZ;
        moveSpeed = isFW ? 4.55 : p.role === 'MF' ? 4.10 : 3.85;
        if (isFW && (p.offballRun?.pattern === 'FAST_BREAK_PENETRATE' || p.offballRun?.pattern === 'DIAGONAL_BOX_CUT')) {
          moveSpeed = 4.75;
          isUrgentSprintEligible = p.stamina >= 32;
        }
        const nextDistToIntent = dist2D(p.x, p.z, p.intentX, p.intentZ);
        const fwSafeToHold =
          !isFW || (nearestEnemyDist >= 2.8 && !incomingMarkedSelf && passLaneFromBall >= 0.52 && !nearOppGK);
        if (nextDistToIntent < 0.40 && fwSafeToHold) {
          holdWaitMode = true;
          if (p.x * dir > 0 && dist2D(p.x, p.z, oppGoalX, 0) < 16.0) {
            faceTargetOverride = { x: oppGoalX * 0.42 + b.x * 0.58, z: b.z * 0.65 };
          }
          p.lastActionLabel =
            p.role === 'MF'
              ? 'MF giữ tuyến giữa công-thủ'
              : p.role === 'CB'
                ? 'CB giữ sân nhà bọc lót & kèm dự phòng FW'
                : 'FW giữ khoảng trống đợi chuyền';
        } else if (isFW && nextDistToIntent >= 0.40) {
          p.lastActionLabel =
            p.offballRun
              ? p.lastActionLabel
              : fwNeedsBreakout
                ? 'FW thoát kèm tìm khoảng trống nhận chuyền!'
                : 'FW chạy chỗ kép mở khoảng trống!';
        }
      }
    }
  }

  const goalTurn = runtime.goalTurnState?.[p.id];
  const isGoalTurning = Boolean(goalTurn && clockSec <= goalTurn.untilSec && !b.inGKHandsId);
  if (goalTurn && !isGoalTurning && runtime.goalTurnState) {
    delete runtime.goalTurnState[p.id];
  }

  // Track stamina exhaustion lockout: once depleted (<= 0.1), cannot sprint or fast-dribble until full (100)
  runtime.exhaustedIds ??= new Set<string>();
  if (p.stamina <= 0.1) {
    p.stamina = 0;
    runtime.exhaustedIds.add(p.id);
  } else if (runtime.exhaustedIds.has(p.id) && p.stamina >= 99.5) {
    p.stamina = 100;
    runtime.exhaustedIds.delete(p.id);
  }
  const isExhausted = runtime.exhaustedIds.has(p.id);

  // Check whether player just knocked the ball ahead in Fast Dribble (+0.26 max)
  const isChasingFastDribble = Boolean(
    !isExhausted &&
      p.stamina > 8 &&
      runtime.fastDribbleUntilById &&
      clockSec <= runtime.fastDribbleUntilById[p.id] &&
      b.lastTouchPlayerId === p.id
  );
  if (isChasingFastDribble) {
    isUrgentSprintEligible = true;
    desiredAnim = 'sprint';
  }

  // Selective Sprinting, Time-Ramped (+0.30) Off-Ball Burst & Stamina Conservation:
  // Only push full +0.30 burst when threat/target gap is dangerously large; otherwise use moderate "just enough" burst
  if (isExhausted || !isUrgentSprintEligible) {
    if (desiredAnim === 'sprint') desiredAnim = 'run';
    if (isExhausted || p.stamina < 42) {
      moveSpeed = Math.min(moveSpeed, 3.35);
    }
  }
  if ((isExhausted || p.stamina < 18) && desiredAnim === 'sprint') {
    desiredAnim = 'run';
  }

  const d = dist2D(p.x, p.z, moveX, moveZ);
  runtime.sprintRampById ??= {};
  const prevRamp = runtime.sprintRampById[p.id] ?? 0;
  let targetBurstFactor = 0;
  if (!isExhausted && isUrgentSprintEligible && !holdWaitMode && d > 0.45) {
    if (isChasingFastDribble) {
      targetBurstFactor = 0.26 / 0.30; // normalized so +0.30 * (0.26/0.30) = +0.26 fast dribble speed
    } else {
      const threatGap =
        !teamHasBall && carrierTarget
          ? Math.max(d, dist2D(p.x, p.z, carrierTarget.x, carrierTarget.z))
          : d;
      const isDangerouslyFar = threatGap >= 4.4 || (p.x - b.x) * dir < -4.2 || distBall >= 4.8;
      targetBurstFactor = isDangerouslyFar ? 1.0 : clamp((threatGap - 1.5) / 2.9 * 0.52, 0.20, 0.52);
    }
  }
  const rampRate = targetBurstFactor > prevRamp ? dt / 1.05 : dt / 0.42;
  const nextRamp = isExhausted
    ? 0
    : targetBurstFactor > prevRamp
      ? Math.min(targetBurstFactor, prevRamp + rampRate)
      : Math.max(targetBurstFactor, prevRamp - rampRate);
  runtime.sprintRampById[p.id] = clamp(nextRamp, 0, 1);

  const burstSpeedBonus = isExhausted ? 1.0 : 1 + 0.30 * nextRamp;
  const staminaMult = p.stamina < 55 ? clamp(0.82 + (p.stamina / 55) * 0.18, 0.82, 1.0) : 1.0;
  const effectiveMoveSpeed = moveSpeed * burstSpeedBonus * staminaMult;
  if (!isExhausted && !isChasingFastDribble && nextRamp >= 0.45 && d > 1.8 && isUrgentSprintEligible && p.stamina >= 18) {
    desiredAnim = 'sprint';
  }

  const curSpeed = Math.hypot(p.vx, p.vz);
  const rawDesiredSpeed =
    holdWaitMode || d <= 0.14
      ? 0
      : effectiveMoveSpeed * clamp((d - 0.14) / 1.15, 0.14, 1.0);
  const desiredSpeed = isGoalTurning ? Math.min(rawDesiredSpeed, 2.65) : rawDesiredSpeed;

  // Momentum overrun ("đà dừng quá đà"): at high sprint velocity, sharp cut-backs or sudden halts carry brief realistic skid
  runtime.prevDesiredDirById ??= {};
  const hasDir = desiredSpeed > 0.02 && d > 0.02;
  const nx = hasDir ? (moveX - p.x) / d : 0;
  const nz = hasDir ? (moveZ - p.z) / d : 0;
  const dirDot =
    curSpeed > 0.5 && hasDir ? (p.vx / curSpeed) * nx + (p.vz / curSpeed) * nz : 1;
  const isSharpReversalOrStop = curSpeed > 4.25 && (!hasDir || desiredSpeed < 1.35 || dirDot < 0.28);
  const rate = isSharpReversalOrStop ? 2.35 : desiredSpeed > curSpeed ? 7.5 : 5.8;
  const blend = 1 - Math.exp(-rate * dt);

  if (hasDir) {
    runtime.prevDesiredDirById[p.id] = { x: nx, z: nz };
    p.vx = p.vx + (nx * desiredSpeed - p.vx) * blend;
    p.vz = p.vz + (nz * desiredSpeed - p.vz) * blend;
  } else {
    p.vx = p.vx + (0 - p.vx) * blend;
    p.vz = p.vz + (0 - p.vz) * blend;
  }

  p.x = clamp(p.x + p.vx * dt, -HALF_L - 0.6, HALF_L + 0.6);
  p.z = clamp(p.z + p.vz * dt, -HALF_W - 0.6, HALF_W + 0.6);

  const nextSpeed = Math.hypot(p.vx, p.vz);
  let baseYaw: number;
  if (isGoalTurning && goalTurn) {
    baseYaw = goalTurn.targetYaw;
  } else if (faceTargetOverride) {
    baseYaw = Math.atan2(faceTargetOverride.x - p.x, faceTargetOverride.z - p.z);
  } else if (nextSpeed > 0.52) {
    const moveYaw = Math.atan2(p.vx, p.vz);
    const ballYaw = Math.atan2(b.x - p.x, b.z - p.z);
    const yawDelta = normalizeAngle(ballYaw - moveYaw);
    baseYaw = Math.abs(yawDelta) < 1.1 ? normalizeAngle(moveYaw + yawDelta * 0.28) : moveYaw;
  } else if (p.x * dir > 0 && dist2D(p.x, p.z, oppGoalX, 0) < 15.5) {
    const ballYaw = Math.atan2(b.x - p.x, b.z - p.z);
    const goalYaw = Math.atan2(oppGoalX - p.x, -p.z);
    const halfOpenDelta = normalizeAngle(goalYaw - ballYaw);
    baseYaw = normalizeAngle(ballYaw + halfOpenDelta * 0.45);
  } else {
    baseYaw = Math.atan2(b.x - p.x, b.z - p.z);
  }

  // Realistic active head/body scanning when off-ball: periodically glance Left -> Right -> Back/Marked FW -> Upfield
  const shouldScanField = Boolean(
    !isGoalTurning &&
      !isChasingFastDribble &&
      !b.inGKHandsId &&
      (holdWaitMode ||
        desiredAnim === 'jockey' ||
        ((p.role === 'CB' || p.role === 'MF') && nextSpeed <= 3.6 && !isUrgentSprintEligible))
  );
  if (shouldScanField) {
    const scanPhase = (clockSec * 1.15 + (p.number % 5) * 0.55) % 4.0;
    const markedThreat = p.markingTargetId
      ? enemies.find((e) => e.id === p.markingTargetId)
      : nearestOutfieldEnemy;
    if (scanPhase < 0.70) {
      p.targetYaw = normalizeAngle(baseYaw + 0.88); // Scan Left
    } else if (scanPhase < 1.40) {
      p.targetYaw = normalizeAngle(baseYaw - 0.88); // Scan Right
    } else if (scanPhase < 2.20) {
      p.targetYaw = markedThreat
        ? Math.atan2(markedThreat.x - p.x, markedThreat.z - p.z)
        : normalizeAngle(baseYaw + 2.15); // Shoulder-check FW behind
    } else if (scanPhase < 2.80 && nearestEnemyDist > 2.4) {
      p.targetYaw = Math.atan2(oppGoalX - p.x, -p.z); // Check teammates upfield when free
    } else {
      p.targetYaw = baseYaw;
    }
  } else {
    p.targetYaw = baseYaw;
  }

  if (desiredAnim === 'jockey') {
    p.animState = 'jockey';
  } else if (nextSpeed < 0.36) {
    p.animState = 'idle';
  } else if (!isExhausted && desiredAnim === 'sprint' && nextSpeed > 4.25) {
    p.animState = 'sprint';
  } else {
    p.animState = 'run';
  }

  // 20-second continuous max-sprint stamina drain (-5.0/s -> 100->0 in 20s), light jump cost & slow recovery
  let staminaDelta: number;
  if (isChasingFastDribble && nextSpeed > 3.6) {
    staminaDelta = -3.5 * dt;
  } else if (p.animState === 'sprint' && nextSpeed > 4.1) {
    const sprintCostScale = clamp(0.60 + 0.40 * nextRamp, 0.60, 1.0);
    staminaDelta = -5.0 * sprintCostScale * dt;
  } else if (nextSpeed >= 2.2) {
    staminaDelta = -0.45 * dt;
  } else if (nextSpeed >= 0.36) {
    staminaDelta = 1.55 * dt;
  } else {
    staminaDelta = 2.65 * dt;
  }
  if (p.role !== 'GK' && p.y > 0.08 && p.vy > 0.3) {
    staminaDelta -= 1.1 * dt;
  }
  p.stamina = clamp(p.stamina + staminaDelta, 0, 100);
  if (p.stamina <= 0.1) {
    p.stamina = 0;
    runtime.exhaustedIds.add(p.id);
  } else if (runtime.exhaustedIds.has(p.id) && p.stamina >= 99.5) {
    p.stamina = 100;
    runtime.exhaustedIds.delete(p.id);
  }

  const prevYaw = p.yaw;
  const turnSpeedRadPerSec = isGoalTurning ? 3.5 : 5.8;
  p.yaw = moveAngleToward(p.yaw, p.targetYaw, turnSpeedRadPerSec * dt);
  const yawRate = normalizeAngle(p.yaw - prevYaw) / Math.max(dt, 0.001);
  p.lean = clamp(-yawRate * 0.025, -0.18, 0.18);
}
