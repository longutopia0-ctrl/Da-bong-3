import {
  BallEntity,
  BookGameConfig,
  DribbleStyle,
  OffballRunPattern,
  PassStyle,
  PlayerEntity,
  ShotPowerTier,
  ShotStyle,
  TeamId,
} from '../types/game';
import { AIR_DRAG_RATE, computeBallisticLoftPass } from './BallPhysics';
import {
  BOX_DEPTH,
  BOX_WIDTH,
  GOAL_HEIGHT,
  GOAL_POST_RADIUS,
  GOAL_WIDTH,
  HALF_L,
  HALF_W,
} from '../config/pitchDimensions';
import {
  clamp,
  clampFromOwn,
  dist2D,
  getTeamDir,
  minDistToPlayers,
  normalizeAngle,
  pointToSegmentDist,
} from './mathUtils';
import {
  classifyDribbleSituation,
  classifyPassSituation,
  classifyShotSituation,
  LearningNotesStore,
} from './LearningNotesStore';

export type ShotPostZone = 'NEAR' | 'CENTER' | 'FAR';
export type ShotHeightZone = 'LOW' | 'MID' | 'TOP_A';

export interface ShotChanceEval {
  score: number;
  goalProb: number;
  bestZ: number;
  bestY: number;
  bestCornerLabel: string;
  cornerZone: ShotPostZone;
  heightZone: ShotHeightZone;
  gkGap: number;
  laneOpen: number;
  isLongOpenShot: boolean;
  apparentGoalWidthRatio: number;
}

export interface PassArrivalEval {
  catchSuccessProb: number;
  frontBlockerClose: boolean;
  frontMarkedBeforeLine: boolean;
  incomingSideMarked: boolean;
  incomingSideMargin: number;
  minInterceptMargin: number;
  landingRaceMarginSec: number;
  enemyWinsLandingRace: boolean;
  mateArrivalTime: number;
  flightTime: number;
  aimSpace: number;
  effAimSpace: number;
  closingEnemyCount: number;
}

export interface PassSafetyContextEval {
  passSafetyProb: number;
  outletScore: number;
  boundaryTrapped: boolean;
  counterExposure: number;
}

export interface PassTargetEval {
  player: PlayerEntity;
  score: number;
  loft: boolean;
  loftVy?: number;
  spinY?: number;
  isThrough: boolean;
  passStyle: PassStyle;
  speed: number;
  scatter: number;
  tier: ShotPowerTier;
  label: string;
  aimX: number;
  aimZ: number;
  laneOpen: number;
  mateSpace: number;
  forwardGain: number;
  catchSuccessProb?: number;
  passSafetyProb?: number;
  incomingSideMarked?: boolean;
  frontMarkedBeforeLine?: boolean;
}

export interface ShotStyleScoreResult {
  bestStyle: ShotStyle;
  bestProb: number;
  shotAngleDeg: number;
  isBlindTightShot: boolean;
  noteExp: number;
}

export interface DribbleVectorEval {
  yaw: number;
  clearance: number;
  score: number;
  opensPassLane: boolean;
  bestFutureLane: number;
  dribbleStyle: DribbleStyle;
  situation: { key: string; label: string };
}

export interface TeamBlockContext {
  teamHasBall: boolean;
  dir: number;
  ballProg: number;
  shiftZ: number;
  cbLineX: number;
  mfLineX: number;
  fwLineX: number;
  lineGapCbMf: number;
  lineGapMfFw: number;
}

export interface EnemyFootThreatEval {
  preferredFoot: 'left' | 'right';
  facingGoalDot: number;
  isFacingGoalDanger: boolean;
  strongFootOpenScore: number;
  strongFootShadeX: number;
  strongFootShadeZ: number;
}

export interface TeamPossessionState {
  ownerTeam: TeamId | null;
  ballSpeed2D: number;
  homeMinDist: number;
  awayMinDist: number;
  homeHasBall: boolean;
  awayHasBall: boolean;
  homeControlsAtFeet: boolean;
  awayControlsAtFeet: boolean;
}

export function getTeamPossessionState(
  players: readonly PlayerEntity[],
  ball: BallEntity
): TeamPossessionState {
  const ballSpeed2D = Math.hypot(ball.vx, ball.vz);
  if (ball.inGKHandsId) {
    const gk = players.find((p) => p.id === ball.inGKHandsId);
    if (gk) {
      return {
        ownerTeam: gk.team,
        ballSpeed2D,
        homeMinDist: gk.team === 'home' ? 0 : 99,
        awayMinDist: gk.team === 'away' ? 0 : 99,
        homeHasBall: gk.team === 'home',
        awayHasBall: gk.team === 'away',
        homeControlsAtFeet: false,
        awayControlsAtFeet: false,
      };
    }
  }

  let homeMinDist = 99;
  let awayMinDist = 99;
  let homeActiveDist = 99;
  let awayActiveDist = 99;
  for (const pl of players) {
    if (pl.isEjected) continue;
    const d = dist2D(pl.x, pl.z, ball.x, ball.z);
    if (pl.team === 'home') {
      homeMinDist = Math.min(homeMinDist, d);
      if (pl.stumbleTimer <= 0 && pl.role !== 'GK') homeActiveDist = Math.min(homeActiveDist, d);
    } else {
      awayMinDist = Math.min(awayMinDist, d);
      if (pl.stumbleTimer <= 0 && pl.role !== 'GK') awayActiveDist = Math.min(awayActiveDist, d);
    }
  }

  const homeControlsAtFeet =
    homeActiveDist < 1.32 &&
    ballSpeed2D < 6.5 &&
    (ball.lastTouchTeam === 'home' || homeActiveDist + 0.18 < awayActiveDist);
  const awayControlsAtFeet =
    awayActiveDist < 1.32 &&
    ballSpeed2D < 6.5 &&
    (ball.lastTouchTeam === 'away' || awayActiveDist + 0.18 < homeActiveDist);

  const homeHasBall =
    homeControlsAtFeet ||
    (homeMinDist < 2.05 && homeMinDist <= awayMinDist + 0.25 && !awayControlsAtFeet) ||
    (ball.lastTouchTeam === 'home' && !awayControlsAtFeet && awayActiveDist > 1.75);
  const awayHasBall =
    awayControlsAtFeet ||
    (awayMinDist < 2.05 && awayMinDist <= homeMinDist + 0.25 && !homeControlsAtFeet) ||
    (ball.lastTouchTeam === 'away' && !homeControlsAtFeet && homeActiveDist > 1.75);

  const ownerTeam: TeamId | null =
    homeHasBall && !awayHasBall
      ? 'home'
      : awayHasBall && !homeHasBall
        ? 'away'
        : ball.lastTouchTeam;

  return {
    ownerTeam,
    ballSpeed2D,
    homeMinDist,
    awayMinDist,
    homeHasBall,
    awayHasBall,
    homeControlsAtFeet,
    awayControlsAtFeet,
  };
}

export function computeTeamBlockContext(
  team: TeamId,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2
): TeamBlockContext {
  const dir = getTeamDir(team, half);
  const poss = getTeamPossessionState(players, ball);
  const teamHasBall = team === 'home' ? poss.homeHasBall : poss.awayHasBall;
  const mfCap = computeMFRecoveryCeiling(team, players, ball, half);

  const ballProg = ball.x * dir;
  const shiftZ = clamp(ball.z * (teamHasBall ? 0.24 : 0.34), -4.2, 4.2);

  let cbLineX: number;
  let mfLineX: number;
  let fwLineX: number;

  const cbQuarterMinFromOpp = HALF_L * 1.5; // 27m from opp goal = 9m (1/4 of 36m pitch) from own goal
  const mfMinFromOppGoal = Math.max(8.5, HALF_L - mfCap.maxSupportProg);
  if (teamHasBall) {
    cbLineX = clampFromOwn(dir, (ballProg - 8.2) * dir, 3.6, cbQuarterMinFromOpp);
    // MF supports attack triangles dynamically bounded by sprint recovery time back to unmarked opposing FW
    const mfProgTarget = Math.max(cbLineX * dir + 5.8, ballProg - 1.2);
    mfLineX = clampFromOwn(dir, mfProgTarget * dir, 9.5, mfMinFromOppGoal);
    const fwProgTarget = clamp(mfLineX * dir + 6.4, 1.2, HALF_L - 2.4);
    fwLineX = clamp(fwProgTarget * dir, -HALF_L + 2.4, HALF_L - 2.4);
  } else {
    cbLineX = clampFromOwn(dir, (ballProg - 5.2) * dir, 2.0, cbQuarterMinFromOpp);
    const mfProgTarget = cbLineX * dir + 6.2;
    mfLineX = clampFromOwn(dir, mfProgTarget * dir, 4.8, Math.max(12.5, mfMinFromOppGoal));
    const fwProgTarget = clamp(mfLineX * dir + 6.8, 1.2, HALF_L - 2.8);
    fwLineX = clamp(fwProgTarget * dir, -HALF_L + 2.8, HALF_L - 2.8);
  }

  return {
    teamHasBall,
    dir,
    ballProg,
    shiftZ,
    cbLineX,
    mfLineX,
    fwLineX,
    lineGapCbMf: Math.abs(mfLineX - cbLineX),
    lineGapMfFw: Math.abs(fwLineX - mfLineX),
  };
}

export function evaluateEnemyBodyAndFootThreat(
  enemy: PlayerEntity,
  ownGoalX: number,
  _dir: number
): EnemyFootThreatEval {
  const fwdX = Math.sin(enemy.yaw);
  const fwdZ = Math.cos(enemy.yaw);
  const rightX = Math.cos(enemy.yaw);
  const rightZ = -Math.sin(enemy.yaw);
  const sideSign = enemy.preferredFoot === 'left' ? 1 : -1;
  const footSideX = rightX * sideSign;
  const footSideZ = rightZ * sideSign;

  const gx = ownGoalX - enemy.x;
  const gz = 0 - enemy.z;
  const goalDist = Math.max(0.1, Math.hypot(gx, gz));
  const facingGoalDot = clamp(fwdX * (gx / goalDist) + fwdZ * (gz / goalDist), -1, 1);

  const openGoalFactor = clamp((facingGoalDot + 0.35) / 1.35, 0, 1);
  const distFactor = clamp(1 - (goalDist - 4.0) / 18.0, 0.25, 1.0);
  const strongFootOpenScore = openGoalFactor * distFactor;
  const shadeMag = (0.18 + 0.20 * openGoalFactor) * distFactor;

  return {
    preferredFoot: enemy.preferredFoot,
    facingGoalDot,
    isFacingGoalDanger: facingGoalDot > 0.35 && goalDist < 17.5,
    strongFootOpenScore,
    strongFootShadeX: footSideX * shadeMag,
    strongFootShadeZ: footSideZ * shadeMag,
  };
}

export function getVisionConfidence(viewer: PlayerEntity, tx: number, tz: number): number {
  const d = dist2D(viewer.x, viewer.z, tx, tz);
  if (d < 0.95) return 0.72; // Immediate close body contact / peripheral bump
  const bearing = Math.atan2(tx - viewer.x, tz - viewer.z);
  const ang = Math.abs(normalizeAngle(bearing - viewer.yaw));
  const halfFov = Math.min(viewer.visionFovRad * 0.5, 1.50);
  const rangeFactor = clamp(1 - d / 32, 0.35, 1);

  if (ang <= halfFov * 0.65) return rangeFactor;
  if (ang <= halfFov) return 0.54 * rangeFactor;
  return 0.08; // Realistically blind behind back unless player turns/scans head
}

export function evaluatePassLane(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  enemies: readonly PlayerEntity[]
): number {
  let minCorridorClearance = 99;
  for (const e of enemies) {
    if (e.role === 'GK') continue;
    const { dist, t } = pointToSegmentDist(e.x, e.z, ax, az, bx, bz);
    if (t > 0.04 && t < 0.96) {
      minCorridorClearance = Math.min(minCorridorClearance, dist);
    }
  }
  return clamp(minCorridorClearance / 3.2, 0, 1);
}

export function evaluatePassArrivalAndIntercept(
  passer: PlayerEntity,
  receiver: PlayerEntity,
  enemies: readonly PlayerEntity[],
  aimX: number,
  aimZ: number,
  speed: number,
  loft: boolean,
  startY: number,
  gravity: number,
  isThrough = false
): PassArrivalEval {
  const passDist = Math.max(0.25, dist2D(passer.x, passer.z, aimX, aimZ));
  const ballistic = loft ? computeBallisticLoftPass(gravity, startY, passDist, isThrough) : null;
  const flightTime = ballistic ? ballistic.flightTime : passDist / Math.max(4.8, speed * 0.88);

  const mateDistToAim = dist2D(receiver.x, receiver.z, aimX, aimZ);
  let mateToward = 0;
  if (mateDistToAim > 0.25) {
    mateToward =
      ((aimX - receiver.x) / mateDistToAim) * receiver.vx +
      ((aimZ - receiver.z) / mateDistToAim) * receiver.vz;
  }
  const mateEffSpeed = clamp(4.25 + Math.max(0, mateToward) * 0.16, 4.05, 4.95);
  const mateArrivalTime = Math.max(0, (mateDistToAim - 0.56) / mateEffSpeed);

  const toPasserX = (passer.x - aimX) / passDist;
  const toPasserZ = (passer.z - aimZ) / passDist;

  let aimSpace = 9.0;
  let effAimSpace = 9.0;
  let frontBlockerClose = false;
  let frontMarkedBeforeLine = false;
  let incomingSideMarked = false;
  let incomingSideMargin = 3.0;
  let minInterceptMargin = 9.0;
  let landingRaceMarginSec = 3.0;
  let enemyWinsLandingRace = false;
  let closingEnemyCount = 0;

  for (const e of enemies) {
    if (e.isEjected) continue;
    const ed = dist2D(e.x, e.z, aimX, aimZ);
    if (e.role === 'GK') {
      if (ed < 3.4) {
        const gkReachT = Math.max(0, (ed - 1.02) / 4.25);
        const gkMargin = gkReachT - flightTime;
        landingRaceMarginSec = Math.min(landingRaceMarginSec, gkMargin);
        minInterceptMargin = Math.min(minInterceptMargin, ed - 1.25);
        if (gkMargin < 0.08) {
          enemyWinsLandingRace = true;
          incomingSideMarked = true;
          frontMarkedBeforeLine = true;
          incomingSideMargin = Math.min(incomingSideMargin, gkMargin - 0.18);
        }
      }
      continue;
    }

    const closingToAim =
      ed > 0.08 ? ((aimX - e.x) / ed) * e.vx + ((aimZ - e.z) / ed) * e.vz : 0;
    const effSpace = ed - Math.max(0, closingToAim) * Math.min(0.45, flightTime * 0.42);
    aimSpace = Math.min(aimSpace, ed);
    effAimSpace = Math.min(effAimSpace, effSpace);
    if (ed < 3.6 && effSpace < 3.15) {
      closingEnemyCount += 1;
    }

    const tPred = Math.min(0.42, flightTime * 0.50);
    const exPred = e.x + e.vx * tPred;
    const ezPred = e.z + e.vz * tPred;
    const edPred = dist2D(exPred, ezPred, aimX, aimZ);

    const incomingDot =
      ed > 0.08 ? ((e.x - aimX) * toPasserX + (e.z - aimZ) * toPasserZ) / ed : 1;
    const incomingPredDot =
      edPred > 0.08 ? ((exPred - aimX) * toPasserX + (ezPred - aimZ) * toPasserZ) / edPred : 1;

    const seg = pointToSegmentDist(e.x, e.z, passer.x, passer.z, aimX, aimZ);
    const segPred = pointToSegmentDist(exPred, ezPred, passer.x, passer.z, aimX, aimZ);
    const corridorDist = Math.min(seg.dist, segPred.dist);

    const tAtSeg = clamp(seg.t, 0, 1) * flightTime;
    const ballYAtSeg = ballistic
      ? startY + ballistic.vy * tAtSeg - 0.5 * gravity * tAtSeg * tAtSeg
      : startY;
    const headClearHeight = (isThrough ? 1.86 : 2.08) * e.heightScale;

    if (seg.t > 0.04 && seg.t < 0.98) {
      const clearsHeadMidFlight =
        loft && seg.t > 0.14 && seg.t < 0.84 && ballYAtSeg > headClearHeight;
      if (!clearsHeadMidFlight) {
        if (seg.t < 0.38 && seg.dist < 1.32) {
          frontBlockerClose = true;
        }
        const enemyReach = 0.54 + 4.35 * Math.max(0, tAtSeg - 0.08);
        minInterceptMargin = Math.min(minInterceptMargin, corridorDist - enemyReach);
      }
    }

    const inFrontOfReceiverLine =
      (incomingDot > 0.22 || incomingPredDot > 0.24) &&
      ((seg.t >= 0.50 && seg.t <= 1.02 && corridorDist < 1.22) || (ed < 2.05 && corridorDist < 1.15)) &&
      (!loft || seg.t >= 0.65 || ballYAtSeg <= headClearHeight);

    const inArrivalSector =
      (incomingDot > 0.28 || incomingPredDot > 0.30) &&
      (ed < 2.90 || edPred < 2.60) &&
      corridorDist < 1.68 &&
      (seg.t >= 0.50 || ed < 2.20);
    const inGroundDropCone = !loft && seg.t >= 0.50 && seg.t <= 1.07 && corridorDist < 1.34;
    const inLoftDropCone =
      loft &&
      seg.t >= 0.62 &&
      seg.t <= 1.08 &&
      (seg.t >= 0.72 || ballYAtSeg <= headClearHeight) &&
      corridorDist < 1.46;

    if (inFrontOfReceiverLine) {
      frontMarkedBeforeLine = true;
    }

    if (inGroundDropCone || inLoftDropCone || inArrivalSector || inFrontOfReceiverLine) {
      incomingSideMarked = true;
      const distPenalty = Math.max(0, 2.55 - Math.min(ed, edPred)) * 0.22;
      const clearanceMargin = corridorDist - (loft ? 1.05 : 0.94) - distPenalty;
      incomingSideMargin = Math.min(incomingSideMargin, clearanceMargin);
    } else if ((incomingDot > 0.20 || incomingPredDot > 0.20) && ed < 3.6 && seg.t >= 0.45) {
      const clearanceMargin = corridorDist - (loft ? 1.02 : 0.92);
      incomingSideMargin = Math.min(incomingSideMargin, clearanceMargin);
    }

    const behindReceiverDirectGround =
      !loft && !isThrough && mateDistToAim < 0.95 && incomingDot < 0.10 && incomingPredDot < 0.12 && ed >= 1.72;
    const enemyEffToAim =
      Math.min(ed, edPred) -
      Math.max(0, closingToAim) * 0.16 +
      (behindReceiverDirectGround ? 0.95 : 0);
    const enemyLandingTime = Math.max(0, (enemyEffToAim - 0.58) / 4.42);
    const effectiveFlightVsRace = behindReceiverDirectGround ? flightTime * 0.72 : flightTime;
    const raceMargin = enemyLandingTime - Math.max(effectiveFlightVsRace, mateArrivalTime * 0.92);
    landingRaceMarginSec = Math.min(landingRaceMarginSec, raceMargin);
    if (!behindReceiverDirectGround && enemyLandingTime + 0.05 < Math.max(flightTime, mateArrivalTime)) {
      enemyWinsLandingRace = true;
    }
  }

  let pathSurvival = clamp(0.56 + minInterceptMargin * 0.30, 0.04, 0.98);
  if (!loft && frontBlockerClose) pathSurvival = Math.min(pathSurvival, 0.12);
  const raceSurvival = clamp(0.56 + landingRaceMarginSec * 0.85, 0.06, 0.98);
  const spaceSurvival = clamp((effAimSpace - 0.82) / 1.95, 0.08, 0.98);
  const incomingMult = incomingSideMarked
    ? clamp(0.34 + incomingSideMargin * 0.38, 0.08, 0.60)
    : clamp(0.90 + incomingSideMargin * 0.12, 0.68, 1.0);
  const frontLinePenalty = frontMarkedBeforeLine ? 0.82 : 1.0;
  const mateLateMult =
    mateArrivalTime > flightTime + 0.30
      ? clamp(1 - (mateArrivalTime - flightTime - 0.30) * 0.65, 0.35, 1.0)
      : 1.0;

  const bottleneck = Math.min(pathSurvival, raceSurvival, spaceSurvival);
  const avgFactor = (pathSurvival + raceSurvival + spaceSurvival) / 3;
  const catchSuccessProb = clamp(
    (bottleneck * 0.62 + avgFactor * 0.38) * incomingMult * frontLinePenalty * mateLateMult,
    0.02,
    0.97
  );

  return {
    catchSuccessProb,
    frontBlockerClose,
    frontMarkedBeforeLine,
    incomingSideMarked,
    incomingSideMargin,
    minInterceptMargin,
    landingRaceMarginSec,
    enemyWinsLandingRace,
    mateArrivalTime,
    flightTime,
    aimSpace,
    effAimSpace,
    closingEnemyCount,
  };
}

export function evaluatePassSafetyAndContext(
  passer: PlayerEntity,
  receiver: PlayerEntity,
  allPlayers: readonly PlayerEntity[],
  half: 1 | 2,
  aimX: number,
  aimZ: number,
  arrival: PassArrivalEval,
  nearestPasserEnemyDist: number
): PassSafetyContextEval {
  const dir = getTeamDir(passer.team, half);
  const ownGoalX = -dir * HALF_L;
  const enemies = allPlayers.filter((e) => e.team !== passer.team && !e.isEjected);
  const mates = allPlayers.filter((m) => m.team === passer.team && m.id !== receiver.id && !m.isEjected);

  const passerProg = (passer.x * dir) / HALF_L;
  const aimProg = (aimX * dir) / HALF_L;
  const isOwnThird = aimProg < -0.25 || passerProg < -0.25;
  const passerOnSideline = Math.abs(passer.z) > HALF_W - 2.2;

  // 1. Post-reception space & multi-enemy trap pressure
  const spaceSafety = clamp((arrival.effAimSpace - 0.95) / 2.65, 0.05, 0.98);
  const crowdTrapPenalty = arrival.closingEnemyCount >= 2 ? clamp((arrival.closingEnemyCount - 1) * 0.22, 0, 0.42) : 0;

  // 2. Boundary / touchline squeeze risk
  const nearSideline = Math.abs(aimZ) > HALF_W - 1.9;
  const nearEndline = Math.abs(aimX) > HALF_L - 2.0;
  const innerPress = enemies.some(
    (e) =>
      e.role !== 'GK' &&
      dist2D(e.x, e.z, aimX, aimZ) < 3.3 &&
      Math.abs(e.z) <= Math.abs(aimZ) + 0.35
  );
  const boundaryTrapped = Boolean((nearSideline || nearEndline) && (innerPress || arrival.effAimSpace < 2.2));
  const boundaryPenalty = boundaryTrapped ? 0.24 : nearSideline && arrival.effAimSpace < 2.6 ? 0.12 : 0;

  // 3. Onward outlet options for receiver across all 10 players on pitch
  let bestOutlet = 0;
  for (const third of mates) {
    if (third.id === passer.id && passerOnSideline) continue;
    const dOut = dist2D(aimX, aimZ, third.x, third.z);
    if (dOut < 2.4 || dOut > 22.0) continue;
    const outLane = evaluatePassLane(aimX, aimZ, third.x, third.z, enemies);
    const outSpace = minDistToPlayers(third.x, third.z, enemies, true);
    const outScore = outLane * 0.65 + clamp(outSpace / 4.0, 0, 1) * 0.35;
    bestOutlet = Math.max(bestOutlet, outScore);
  }
  const outletScore = clamp(bestOutlet, 0, 1);

  // 4. Turnover / counter-attack exposure across all 10 players
  const friendlyCoverBehind = mates.filter(
    (m) => (m.x - aimX) * dir < 0.8 && dist2D(m.x, m.z, ownGoalX, 0) < dist2D(aimX, aimZ, ownGoalX, 0) + 1.5
  ).length;
  const enemyAttackersAhead = enemies.filter(
    (e) => e.role !== 'GK' && (e.x - aimX) * dir < 1.2 && dist2D(e.x, e.z, ownGoalX, 0) < 18.0
  ).length;
  let counterExposure = 0;
  if (friendlyCoverBehind === 0 && enemyAttackersAhead > 0 && receiver.role !== 'GK') {
    counterExposure += 0.24;
  } else if (friendlyCoverBehind <= 1 && enemyAttackersAhead >= 2) {
    counterExposure += 0.14;
  }
  if (isOwnThird && Math.abs(aimZ) < 2.2 && arrival.effAimSpace < 2.45) {
    counterExposure += 0.18;
  }
  if (passerOnSideline && nearestPasserEnemyDist < 2.5 && arrival.frontMarkedBeforeLine) {
    counterExposure += 0.22;
  }
  if (receiver.role === 'GK' && arrival.aimSpace >= 3.2) {
    counterExposure = Math.max(0, counterExposure - 0.12);
  }

  const rawSafety =
    spaceSafety * 0.56 +
    outletScore * 0.32 +
    (receiver.role === 'GK' ? 0.12 : 0.08) -
    crowdTrapPenalty -
    boundaryPenalty -
    counterExposure;

  return {
    passSafetyProb: clamp(rawSafety, 0.04, 0.98),
    outletScore,
    boundaryTrapped,
    counterExposure: clamp(counterExposure, 0, 0.65),
  };
}

export function isInsideOwnBox(
  team: TeamId,
  x: number,
  z: number,
  half: 1 | 2,
  goalLineTolerance = 0
): boolean {
  const dir = getTeamDir(team, half);
  const ownGoalX = -dir * HALF_L;
  const withinX = dir === 1
    ? x >= -HALF_L - goalLineTolerance && x <= ownGoalX + BOX_DEPTH
    : x <= HALF_L + goalLineTolerance && x >= ownGoalX - BOX_DEPTH;
  return withinX && Math.abs(z) <= BOX_WIDTH / 2;
}

export function isGKStranded(
  gk: PlayerEntity | undefined,
  ball: BallEntity,
  ownGoalX: number,
  dir: number
): { stranded: boolean; recoverX: number; recoverZ: number } {
  const recoverX = ownGoalX + dir * 1.35;
  const recoverZ = clamp(ball.z * 0.42, -GOAL_WIDTH * 0.38, GOAL_WIDTH * 0.38);
  if (!gk) return { stranded: true, recoverX, recoverZ };

  const distBallGoal = dist2D(ball.x, ball.z, ownGoalX, 0);
  if (distBallGoal > 13.5) return { stranded: false, recoverX, recoverZ };

  if ((ball.x - gk.x) * dir < -0.25 && Math.abs(ball.z) < GOAL_WIDTH * 0.72) {
    return { stranded: true, recoverX, recoverZ };
  }
  if (gk.stumbleTimer > 0 || gk.animState === 'gkFall' || (gk.animState.startsWith('gkDive') && gk.actionTimer > 0.14)) {
    return { stranded: true, recoverX, recoverZ };
  }

  const gkDistToGoalMouth = dist2D(gk.x, gk.z, recoverX, recoverZ);
  const gkRecoverTime = gkDistToGoalMouth / 4.2;
  const threatTime = distBallGoal / 7.2;
  const gkOutOfLane = Math.abs(gk.z - recoverZ) > 2.3 || gkDistToGoalMouth > 3.6;
  if (gkOutOfLane && gkRecoverTime > threatTime + 0.36) {
    return { stranded: true, recoverX, recoverZ };
  }
  return { stranded: false, recoverX, recoverZ };
}

export function isDefenseBreached(cb: PlayerEntity, ballX: number, dir: number): boolean {
  return (ballX - cb.x) * dir <= 1.2;
}

export function isFrontPathClearToGoal(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  oppGoalX: number,
  dir: number
): boolean {
  for (const e of enemies) {
    if (e.role === 'GK') continue;
    const aheadDelta = (e.x - p.x) * dir;
    if (aheadDelta > -0.25 && dist2D(p.x, p.z, e.x, e.z) < 2.65) {
      return false;
    }
    if (aheadDelta > -0.1) {
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, oppGoalX, 0);
      if (seg.t > 0 && seg.t < 0.92 && seg.dist < 2.25) {
        return false;
      }
    }
  }
  return true;
}

export function selectTeamPressers(
  players: readonly PlayerEntity[],
  ball: BallEntity,
  team: TeamId,
  maxActivePressers: number,
  half: 1 | 2 = 1
): Set<string> {
  if (!ball.inGKHandsId && ball.passTargetId && ball.passProtectTimer > 0 && ball.lastTouchTeam === team) {
    const target = players.find(
      (p) => p.id === ball.passTargetId && p.team === team && !p.isEjected && p.stumbleTimer <= 0
    );
    if (target) {
      return new Set([target.id]);
    }
  }
  const ownGK = players.find((p) => p.team === team && p.role === 'GK');
  if (ownGK && ball.inGKHandsId === ownGK.id) {
    return new Set();
  }
  const ballSpeed = Math.hypot(ball.vx, ball.vz);
  if (ball.lastTouchTeam === team && !ball.inGKHandsId) {
    const lastTouchMate = ball.lastTouchPlayerId
      ? players.find(
          (p) =>
            p.id === ball.lastTouchPlayerId &&
            p.team === team &&
            p.role !== 'GK' &&
            !p.isEjected &&
            p.stumbleTimer <= 0 &&
            dist2D(p.x, p.z, ball.x, ball.z) < 1.45 &&
            ballSpeed < 4.8
        )
      : undefined;
    const controllingMate =
      lastTouchMate ||
      players
        .filter(
          (p) =>
            p.team === team &&
            p.role !== 'GK' &&
            !p.isEjected &&
            p.stumbleTimer <= 0 &&
            dist2D(p.x, p.z, ball.x, ball.z) < 0.95 &&
            ballSpeed < 4.8
        )
        .sort((a, c) => dist2D(a.x, a.z, ball.x, ball.z) - dist2D(c.x, c.z, ball.x, ball.z))[0];
    if (controllingMate) {
      return new Set([controllingMate.id]);
    }
  }

  const dir = getTeamDir(team, half);
  const oppsInOwnHalf = players.filter(
    (e) => e.team !== team && e.role !== 'GK' && !e.isEjected && e.x * dir <= 0.5
  ).length;
  const teamFWs = players
    .filter((p) => p.team === team && !p.isEjected && (p.role === 'FW_L' || p.role === 'FW_R'))
    .sort((a, c) => {
      const diff = c.x * dir - a.x * dir;
      if (Math.abs(diff) > 0.25) return diff;
      return a.role === 'FW_R' ? -1 : 1;
    });
  const stayUpFWId = teamFWs[0]?.id ?? null;

  let candidates = players.filter(
    (p) => p.team === team && p.role !== 'GK' && !p.isEjected && p.stumbleTimer <= 0
  );
  if (ball.lastTouchTeam !== team && !ball.inGKHandsId) {
    if (oppsInOwnHalf <= 2) {
      const enemyControlsNearBall = players.some(
        (e) =>
          e.team !== team &&
          e.role !== 'GK' &&
          !e.isEjected &&
          e.stumbleTimer <= 0 &&
          dist2D(e.x, e.z, ball.x, ball.z) < 1.4 &&
          ballSpeed < 6.0
      );
      const filtered = candidates.filter((p) => {
        if (p.role !== 'FW_L' && p.role !== 'FW_R') return true;
        if (ball.x * dir <= 0.4) return false;
        return !enemyControlsNearBall && dist2D(p.x, p.z, ball.x, ball.z) < 2.8;
      });
      if (filtered.length > 0) candidates = filtered;
    } else if (stayUpFWId) {
      const filtered = candidates.filter((p) => p.id !== stayUpFWId);
      if (filtered.length > 0) candidates = filtered;
    }
  }

  const hasNonCB = candidates.some((m) => m.role !== 'CB');
  const oppFWInOwnHalf = players.some(
    (e) => e.team !== team && !e.isEjected && (e.role === 'FW_L' || e.role === 'FW_R') && e.x * dir <= 1.5
  );
  const ownGoalXPress = -dir * HALF_L;
  const ballBeyondCBQuarter = (ball.x - ownGoalXPress) * dir > HALF_L * 0.5 + 1.0;
  let nearestOppBallDist = 99;
  for (const e of players) {
    if (e.team === team || e.role === 'GK' || e.isEjected || e.stumbleTimer > 0) continue;
    nearestOppBallDist = Math.min(nearestOppBallDist, dist2D(e.x, e.z, ball.x, ball.z));
  }
  const enemyControlsNearBallGlobal = !ball.inGKHandsId && nearestOppBallDist < 1.38 && ballSpeed < 6.0;
  const ballIsOpenOrUnclaimed = !enemyControlsNearBallGlobal && nearestOppBallDist >= 2.1;

  candidates = candidates
    .map((cand) => {
      let d = dist2D(cand.x, cand.z, ball.x, ball.z);
      const friendlyPassToCand = Boolean(
        !ball.inGKHandsId &&
          ball.lastTouchTeam === team &&
          ball.lastTouchPlayerId !== cand.id &&
          (ball.passTargetId === cand.id || (!ball.passTargetId && !ballBeyondCBQuarter && d <= 9.5))
      );
      const cbShouldContestOpenBall = Boolean(
        cand.role === 'CB' &&
          !ballBeyondCBQuarter &&
          ballIsOpenOrUnclaimed &&
          (d <= nearestOppBallDist + 0.55 || nearestOppBallDist >= 3.0)
      );
      // CB stays disciplined in own 1/4 pitch unless receiving a friendly pass or clearly winning an open ball in own zone
      if (
        cand.role === 'CB' &&
        !friendlyPassToCand &&
        !cbShouldContestOpenBall &&
        (ballBeyondCBQuarter || oppFWInOwnHalf) &&
        d >= 2.6
      ) {
        d += 9.5;
      }
      return { cand, d, friendlyPassToCand };
    })
    .filter(
      ({ cand, d, friendlyPassToCand }) =>
        !(cand.role === 'CB' && hasNonCB && ballBeyondCBQuarter && d >= 2.6 && !(friendlyPassToCand && ball.passTargetId === cand.id))
    )
    .sort((a, c) => a.d - c.d)
    .map(({ cand }) => cand);

  const set = new Set<string>();
  for (let i = 0; i < Math.min(maxActivePressers, candidates.length); i++) {
    set.add(candidates[i].id);
  }
  return set;
}

export function computeSquareCrossSpeed(dist: number): { speed: number; tier: ShotPowerTier } {
  const d = clamp(dist, 2.0, 22.0);
  return {
    speed: clamp(14.0 + d * 0.52, 14.5, 21.5),
    tier: 'HIGH',
  };
}

export function computeCalibratedPassSpeed(
  turfFriction: number,
  dist: number,
  isLoft: boolean,
  laneOpen: number,
  mateSpace: number,
  nearestEnemyDist: number,
  isThrough = false,
  passSpeeds: { lightPassSpeed: number; mediumPassSpeed: number; highPassSpeed: number } = {
    lightPassSpeed: 7.5,
    mediumPassSpeed: 13.0,
    highPassSpeed: 18.8,
  }
): { speed: number; tier: ShotPowerTier } {
  const turfDecay = Math.max(0.55, -60 * Math.log(clamp(turfFriction, 0.9, 0.999)));
  const d = clamp(dist, 2.0, 30.0);
  const lightBase = clamp(passSpeeds.lightPassSpeed, 5.0, 11.0);
  const medBase = clamp(passSpeeds.mediumPassSpeed, 10.0, 17.5);
  const highBase = clamp(passSpeeds.highPassSpeed, 15.0, 24.5);

  if (isLoft) {
    const loftScale = medBase / 13.0;
    const rawLoft = (7.6 + d * 0.33) * loftScale;
    const loftSpeed = isThrough
      ? clamp(rawLoft * 1.12, 6.4, highBase * 0.99)
      : clamp(rawLoft * 0.92, 5.6, highBase * 0.88);
    const loftTier: ShotPowerTier = d < 7.0 ? 'LIGHT' : d < 13.5 ? 'MEDIUM' : 'HIGH';
    return { speed: loftSpeed, tier: loftTier };
  }

  if (d < 7.0) {
    const pressTrim = nearestEnemyDist < 2.2 ? 0.25 : 0;
    const arrivalTail = clamp(2.0 + d * 0.11, 2.0, 2.8);
    const raw = d * turfDecay + arrivalTail - pressTrim + (isThrough ? 1.15 : 0);
    const speed = clamp(raw * (lightBase / 7.5), lightBase * 0.70, isThrough ? medBase * 1.12 : lightBase * 1.24);
    return { speed, tier: isThrough ? 'MEDIUM' : 'LIGHT' };
  }

  if (d < 13.5) {
    const zipAdj = laneOpen < 0.62 ? 0.75 : mateSpace > 4.2 ? -0.45 : 0;
    const arrivalTail = clamp(2.8 + (d - 7.0) * 0.12, 2.8, 3.7);
    const raw = d * turfDecay + arrivalTail + zipAdj + (isThrough ? 1.45 : 0);
    const speed = clamp(
      raw * (medBase / 13.0),
      Math.max(lightBase * 1.18, medBase * 0.74),
      isThrough ? medBase * 1.38 : medBase * 1.24
    );
    return { speed, tier: isThrough && raw > medBase * 1.08 ? 'HIGH' : 'MEDIUM' };
  }

  const arrivalTail = clamp(3.6 + (d - 13.5) * 0.08, 3.6, 4.5);
  const raw = d * turfDecay + arrivalTail + (isThrough ? 1.55 : 0);
  const speed = clamp(
    raw * (highBase / 18.8),
    Math.max(medBase * 1.16, highBase * 0.82),
    isThrough ? highBase * 1.26 : highBase * 1.18
  );
  return { speed, tier: 'HIGH' };
}

export function evaluateShotChance(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  handReachMeters: number
): ShotChanceEval {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK');
  const enemies = players.filter((e) => e.team !== p.team && e.role !== 'GK' && !e.isEjected);
  const dGoal = dist2D(p.x, p.z, oppGoalX, 0);
  if (dGoal > 23.5) {
    return {
      score: 0,
      goalProb: 0,
      bestZ: 0,
      bestY: 0.96,
      bestCornerLabel: 'Chính giữa',
      cornerZone: 'CENTER',
      heightZone: 'MID',
      gkGap: 0,
      laneOpen: 0,
      isLongOpenShot: false,
      apparentGoalWidthRatio: 0,
    };
  }

  const halfGW = GOAL_WIDTH * 0.5;
  const innerHalfGW = halfGW - GOAL_POST_RADIUS * 0.7;
  const mouthMaxY = GOAL_HEIGHT - GOAL_POST_RADIUS * 0.7;

  // Safe horizontal slices + 3 vertical tiers (Low / Mid / Top-A)
  const zFracs = dGoal < 6.8 ? [-0.41, -0.28, -0.14, 0, 0.14, 0.28, 0.41] : [-0.38, -0.26, -0.13, 0, 0.13, 0.26, 0.38];
  const yCandidates: ReadonlyArray<{ y: number; zone: ShotHeightZone }> = [
    { y: 0.34, zone: 'LOW' },
    { y: 0.96, zone: 'MID' },
    { y: 1.70, zone: 'TOP_A' },
  ];

  // Realistic body balance, stamina & foot readiness assessment
  const moveSpeed = Math.hypot(p.vx, p.vz);
  const nearestDefDist = minDistToPlayers(p.x, p.z, enemies, true);
  const strideUnsettled = clamp((moveSpeed - 3.0) / 3.2, 0, 1);
  const closePressure = clamp((2.1 - nearestDefDist) / 1.5, 0, 1);
  const staminaShotFactor = p.role === 'GK' || p.stamina >= 85 ? 1.0 : clamp(0.82 + (p.stamina / 85) * 0.18, 0.82, 1.0);

  // Purely geometric GK standing-position angle/lane separation (never reads GK dive/save state)
  const gkScale = oppGK ? oppGK.heightScale || 1 : 1;
  const effReach = handReachMeters * gkScale;

  let bestZ = 0;
  let bestY = 0.96;
  let bestHeightZone: ShotHeightZone = 'MID';
  let bestCornerProb = -1;
  let bestGkGap = 0;
  let bestGkRayDist = 0;
  let bestLaneOpen = 0;
  let bestApparentCos = 1;

  for (const frac of zFracs) {
    const gz = frac * GOAL_WIDTH;
    const shotDist = dist2D(p.x, p.z, oppGoalX, gz);
    const viewCos = Math.abs(oppGoalX - p.x) / Math.max(0.5, shotDist);

    const aimYaw = Math.atan2(oppGoalX - p.x, gz - p.z);
    const facingDelta = Math.abs(normalizeAngle(aimYaw - p.yaw));
    const postureAligned = facingDelta <= 0.52;
    const isWeakFootTarget = !postureAligned && (normalizeAngle(aimYaw - p.yaw) > 0 ? 'left' : 'right') !== p.preferredFoot;
    const realismBalanceMult = clamp(
      1.0 -
        (postureAligned ? facingDelta * 0.05 : 0.08 + (facingDelta - 0.52) * 0.08) -
        strideUnsettled * 0.05 -
        closePressure * 0.05 -
        (isWeakFootTarget ? 0.07 : 0),
      0.68,
      1.0
    );

    let laneOpen = evaluatePassLane(p.x, p.z, oppGoalX, gz, enemies);
    for (const e of enemies) {
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, oppGoalX, gz);
      if (seg.t > 0.02 && seg.t < 0.45 && seg.dist < 0.88) {
        laneOpen *= clamp(seg.dist / 0.88, 0.10, 1.0);
      }
    }

    const gkSeg = oppGK
      ? pointToSegmentDist(oppGK.x, oppGK.z, p.x, p.z, oppGoalX, gz)
      : { dist: 3.2, t: 0.9 };
    const gkRayDist = gkSeg.dist;

    // Apparent goal target margin inside inner posts (accounts for shooter distance & stamina scatter)
    const horizMargin = Math.max(0.08, innerHalfGW - Math.abs(gz));
    const fatigueScatterMult = 1 + (1 - staminaShotFactor) * 1.45;
    const estScatter = (0.16 + clamp(shotDist / 22.0, 0.08, 0.82) * 0.34) * fatigueScatterMult;
    const horizMarginRatio = clamp((horizMargin * viewCos) / Math.max(0.18, estScatter), 0.32, 1.0);

    // Near vs Far post geometry from angled positions
    const isAngledSide = Math.abs(p.z) > 1.6;
    const isNearPostTarget = isAngledSide && gz * p.z > 0.25 && Math.abs(gz) > 0.55;
    const isFarPostTarget = isAngledSide && gz * p.z < -0.25 && Math.abs(gz) > 0.55;
    const angleFacingMult = isNearPostTarget
      ? clamp(0.62 + viewCos * 0.29, 0.52, 0.90)
      : isFarPostTarget
        ? clamp(0.84 + viewCos * 0.18, 0.82, 1.02)
        : clamp(0.60 + viewCos * 0.38, 0.50, 0.99);

    for (const yOpt of yCandidates) {
      const gy = yOpt.y;
      const vertMargin = Math.min(gy - 0.13, mouthMaxY - gy);
      const vertMarginRatio = clamp(vertMargin / Math.max(0.15, estScatter * 0.82), 0.45, 1.0);
      // Top-A ("góc chữ A") demands high power and carries real crossbar/wide miss penalty compared to balanced LOW/MID
      const topAAnglePenalty = yOpt.zone === 'TOP_A' && viewCos < 0.84 ? 0.88 : 1.0;
      const crossbarRiskMult =
        (yOpt.zone === 'TOP_A' ? (shotDist < 6.5 ? 0.76 : shotDist > 11.0 ? 0.80 : 0.84) : yOpt.zone === 'LOW' ? 0.96 : 1.0) *
        topAAnglePenalty;
      const inFrameSurvival = (horizMarginRatio * 0.62 + vertMarginRatio * 0.38) * crossbarRiskMult;

      let gkAngleOpenProb = 0.92;
      let gkCornerDist = 3.2;

      if (oppGK) {
        gkCornerDist = dist2D(oppGK.x, oppGK.z, oppGoalX, gz);
        const distShooterToGK = dist2D(p.x, p.z, oppGK.x, oppGK.z);
        const gkAdvanceNarrow =
          distShooterToGK < 5.6 && (oppGK.x - p.x) * dir > 0.35
            ? clamp((5.6 - distShooterToGK) / 4.2, 0, 1)
            : 0;
        const rayCone = effReach * (1.26 + gkAdvanceNarrow * 0.44);
        let rayBlockMult = 1.0;
        if (gkSeg.t > 0.02 && gkSeg.t < 0.98 && gkRayDist < rayCone) {
          rayBlockMult = clamp(0.22 + (gkRayDist / rayCone) * 0.56, 0.22, 0.78);
        }
        const lateralGapRatio = clamp(Math.abs(gz - oppGK.z) / Math.max(0.95, effReach * 2.15), 0, 1.35);
        const gkDepthOutRatio = clamp((dist2D(oppGK.x, oppGK.z, oppGoalX, 0) - 1.6) / 3.8, 0, 0.35);
        const rawAngleOpen = clamp(
          0.16 + lateralGapRatio * 0.48 + clamp((gkRayDist - 0.35) / 2.2, 0, 0.26) + gkDepthOutRatio,
          0.12,
          0.90
        );
        gkAngleOpenProb = clamp(rawAngleOpen * rayBlockMult, 0.08, 0.88);
      }

      const distDecay = clamp(1.04 - shotDist / 23.0, 0.16, 1.0);
      const laneSurvival = clamp(laneOpen * 0.88 + 0.12, 0.08, 1.0);
      const coreProb = gkAngleOpenProb * laneSurvival * distDecay * angleFacingMult * inFrameSurvival * realismBalanceMult;
      const cornerProb = clamp(coreProb * 1.04, 0.02, 0.92);

      if (cornerProb > bestCornerProb) {
        bestCornerProb = cornerProb;
        bestZ = gz;
        bestY = gy;
        bestHeightZone = yOpt.zone;
        bestGkGap = Math.max(gkRayDist, gkCornerDist * 0.88);
        bestGkRayDist = gkRayDist;
        bestLaneOpen = laneOpen;
        bestApparentCos = viewCos;
      }
    }
  }

  const vision = getVisionConfidence(p, oppGoalX, bestZ);
  const gkWideOpenForShot =
    bestLaneOpen >= 0.54 &&
    (!oppGK || bestGkGap >= 2.0 || dist2D(oppGK.x, oppGK.z, oppGoalX, 0) > 2.4 || Math.abs(oppGK.z) > 1.25);
  const effVisionForOpenGoal = gkWideOpenForShot ? Math.max(vision, 0.54) : vision;
  const goalProb = clamp(bestCornerProb * (0.66 + 0.34 * effVisionForOpenGoal) * staminaShotFactor, 0, 0.93);
  const isLongOpenShot =
    dGoal >= 13.0 &&
    dGoal <= 21.8 &&
    bestGkGap >= 1.88 &&
    bestGkRayDist >= 1.10 &&
    bestLaneOpen >= 0.72 &&
    (vision >= 0.48 || (gkWideOpenForShot && vision >= 0.32));
  const score = clamp(goalProb, 0, 1);

  const cornerZone: ShotPostZone =
    Math.abs(bestZ) < GOAL_WIDTH * 0.14
      ? 'CENTER'
      : Math.abs(p.z) >= 0.85
        ? bestZ * p.z > 0
          ? 'NEAR'
          : 'FAR'
        : oppGK && Math.abs(oppGK.z) > 0.25 && bestZ * oppGK.z > 0
          ? 'NEAR'
          : 'FAR';

  const sideLabel =
    Math.abs(bestZ) < GOAL_WIDTH * 0.12
      ? 'Chính giữa'
      : bestZ * dir < 0
        ? 'Góc trái'
        : 'Góc phải';
  const postTag = cornerZone === 'NEAR' ? 'Góc gần' : cornerZone === 'FAR' ? 'Góc xa' : 'Trung lộ';
  const heightTag =
    bestHeightZone === 'TOP_A'
      ? Math.abs(bestZ) >= GOAL_WIDTH * 0.22
        ? 'Góc chữ A'
        : 'Cao/Xà'
      : bestHeightZone === 'LOW'
        ? 'Thấp'
        : 'Tầm TB';
  const bestCornerLabel = `${sideLabel} · ${postTag} · ${heightTag}`;

  return {
    score,
    goalProb,
    bestZ,
    bestY,
    bestCornerLabel,
    cornerZone,
    heightZone: bestHeightZone,
    gkGap: bestGkGap,
    laneOpen: bestLaneOpen,
    isLongOpenShot,
    apparentGoalWidthRatio: bestApparentCos,
  };
}

export function evaluateBestShotStyle(
  p: PlayerEntity,
  shotEval: ShotChanceEval,
  players: readonly PlayerEntity[],
  ballY: number,
  half: 1 | 2,
  notes: LearningNotesStore | undefined,
  nearestEnemyDist: number,
  isOneTouch: boolean
): ShotStyleScoreResult {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const enemies = players.filter((e) => e.team !== p.team && e.role !== 'GK' && !e.isEjected);
  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK');
  const sit = classifyShotSituation(p, dir, oppGK, nearestEnemyDist, ballY);
  const existingNote = notes?.getShotNote(sit.key, sit.legacyKey);
  const noteExp = existingNote ? existingNote.points : 0;

  const isAerialBall = ballY >= 0.42;
  const candidateStyles: ShotStyle[] =
    isAerialBall && sit.distGoal <= 13.5
      ? ['VOLLEY_HEADER', 'LOW_DRIVEN', 'FINESSE_CURVE', 'PLACED_LIGHT', 'POWER_ROCKET', 'CHIP_LOB']
      : ['PLACED_LIGHT', 'FINESSE_CURVE', 'LOW_DRIVEN', 'POWER_ROCKET', 'CHIP_LOB'];

  // Measure curved bypass clearance around blockers for FINESSE_CURVE
  let curveBypassClear = shotEval.laneOpen;
  const baseDx = oppGoalX - p.x;
  const baseDz = shotEval.bestZ - p.z;
  const baseLen = Math.max(0.5, Math.hypot(baseDx, baseDz));
  const rightPerpX = -(baseDz / baseLen);
  const rightPerpZ = baseDx / baseLen;
  const probeBow = clamp(baseLen * 0.14, 0.45, 1.45);
  for (const sideSign of [-1, 1] as const) {
    const midX = p.x + baseDx * 0.48 + rightPerpX * sideSign * probeBow;
    const midZ = p.z + baseDz * 0.48 + rightPerpZ * sideSign * probeBow;
    if (Math.abs(midZ) > HALF_W - 0.35) continue;
    const c1 = evaluatePassLane(p.x, p.z, midX, midZ, enemies);
    const c2 = evaluatePassLane(midX, midZ, oppGoalX, shotEval.bestZ, enemies);
    curveBypassClear = Math.max(curveBypassClear, Math.min(c1, c2));
  }

  let bestStyle: ShotStyle = candidateStyles[0];
  let bestScore = -999;

  for (const style of candidateStyles) {
    let styleProb = shotEval.goalProb;

    if (style === 'VOLLEY_HEADER') {
      const footVolleyFit = ballY >= 0.42 && ballY <= 1.15 * p.heightScale ? 0.04 : 0;
      styleProb += (sit.distGoal < 10.5 ? 0.28 : 0.16) + (isOneTouch ? 0.08 : 0) + footVolleyFit;
    } else if (style === 'FINESSE_CURVE') {
      // Medium-power bend: high precision around standing defenders/GK at 5.5-16.5m
      const curveBypassGain = Math.max(0, curveBypassClear - shotEval.laneOpen) * 0.44;
      const angledFarPostFit =
        sit.shotAngleDeg >= 15 || Math.abs(p.z) > 1.85 || shotEval.cornerZone === 'FAR' ? 0.15 : -0.02;
      const rangeFit =
        sit.distGoal < 4.5
          ? -0.20 // Too close for Magnus arc to bend inside the post
          : sit.distGoal <= 16.5
            ? 0.09
            : -0.08;
      const topCornerFit = shotEval.heightZone === 'TOP_A' ? 0.02 : 0.04;
      styleProb += curveBypassGain + angledFarPostFit + rangeFit + topCornerFit;
    } else if (style === 'CHIP_LOB') {
      const lobWindow = sit.isGkRushed && sit.distGoal >= 4.0 && sit.distGoal <= 12.2;
      styleProb += (lobWindow ? 0.26 : -0.52) - (isAerialBall ? 0.12 : 0);
    } else if (style === 'PLACED_LIGHT') {
      // Light power -> highest precision inside 8.5m, but slow velocity is savable from afar
      const rangeFit =
        sit.distGoal < 7.8 && shotEval.gkGap >= 1.20
          ? 0.18
          : sit.distGoal <= 9.5
            ? 0.04
            : sit.isGkRushed
              ? -0.06
              : -0.28;
      const lowScatterBonus = Math.abs(p.z) <= 2.4 && shotEval.laneOpen >= 0.56 ? 0.08 : -0.02;
      styleProb += rangeFit + lowScatterBonus + (!isAerialBall && isOneTouch && sit.distGoal < 7.5 ? 0.05 : 0);
    } else if (style === 'LOW_DRIVEN') {
      // Medium power -> strong balance of pace and high accuracy
      const clearDrive =
        sit.distGoal >= 4.5 && sit.distGoal <= 12.8 && shotEval.laneOpen >= 0.54 ? 0.15 : -0.08;
      const frontShinRisk = nearestEnemyDist < 1.9 && shotEval.laneOpen < 0.56 ? -0.15 : 0;
      const lowTargetFit = shotEval.heightZone === 'LOW' ? 0.06 : 0;
      styleProb += clearDrive + frontShinRisk + lowTargetFit;
    } else if (style === 'POWER_ROCKET') {
      // High power -> blazing velocity for distance/open lanes, with genuine low-accuracy trade-off up close!
      const speedRangeFit =
        shotEval.isLongOpenShot || (sit.distGoal >= 12.0 && shotEval.laneOpen >= 0.58)
          ? 0.16
          : sit.distGoal < 7.0
            ? -0.22
            : -0.10;
      const topACornerFit =
        shotEval.heightZone === 'TOP_A' && sit.distGoal >= 6.0
          ? sit.distGoal >= 10.5
            ? 0.08
            : 0.02
          : 0;
      const screenedRisk = shotEval.laneOpen < 0.50 ? -0.14 : 0;
      styleProb += speedRangeFit + topACornerFit + screenedRisk;
    }

    // Empirical Bayesian styleStats calibration + note memory + Skill XP EMA & light UCB1 exploration
    if (existingNote) {
      let totalStyleObs = 0;
      if (existingNote.styleStats) {
        for (const sVal of Object.values(existingNote.styleStats)) {
          if (sVal) totalStyleObs += sVal.successCount + sVal.failCount;
        }
      }
      const stat = existingNote.styleStats?.[style];
      if (stat) {
        const total = stat.successCount + stat.failCount;
        if (total > 0) {
          const empRate = (stat.successCount + 0.6) / (total + 1.8);
          const trust = clamp(total / 4, 0.35, 1.0);
          styleProb += clamp((empRate - 0.33) * 0.44 * trust, -0.18, 0.20);
          if (total < 4 && totalStyleObs >= 2) {
            styleProb += 0.035 * Math.sqrt(Math.log(Math.max(2, totalStyleObs)) / total);
          }
        }
      }

      if (existingNote.activeStyle === style) {
        const emaAdj =
          typeof existingNote.emaSuccessRate === 'number'
            ? (existingNote.emaSuccessRate - 0.5) * 0.08
            : 0;
        if (noteExp >= 4 && existingNote.failStreak === 0) {
          styleProb += 0.18 + Math.min(0.14, (noteExp - 4) * 0.02) + emaAdj;
        } else if (noteExp > 0 && existingNote.failStreak === 0) {
          styleProb += 0.12 + noteExp * 0.02 + emaAdj;
        } else if (existingNote.failStreak === 0) {
          styleProb += 0.03 + emaAdj;
        }
      } else if (existingNote.avoidStyles.includes(style)) {
        const fails = existingNote.styleStats?.[style]?.failCount ?? 1;
        styleProb -= 0.26 + Math.min(0.14, fails * 0.035);
      }
    }

    if (styleProb > bestScore) {
      bestScore = styleProb;
      bestStyle = style;
    }
  }

  const bestProb = clamp(bestScore, 0, 0.98);
  const isBlindTightShot =
    (sit.shotAngleDeg >= 50 && sit.distGoal > 5.0 && shotEval.goalProb < 0.48) ||
    (shotEval.laneOpen < 0.46 && sit.distGoal >= 4.2 && shotEval.goalProb < 0.52) ||
    (sit.shotAngleDeg >= 36 && shotEval.gkGap < 1.28 && shotEval.goalProb < 0.48);

  return {
    bestStyle,
    bestProb,
    shotAngleDeg: sit.shotAngleDeg,
    isBlindTightShot,
    noteExp,
  };
}

export function findBestTeamShotTeammate(
  p: PlayerEntity,
  ownShotEval: { score: number; goalProb: number; bestZ: number; gkGap: number; laneOpen: number },
  players: readonly PlayerEntity[],
  half: 1 | 2,
  handReachMeters: number,
  notes: LearningNotesStore,
  squareCrossBonus = 0.22
): { mate: PlayerEntity; laneOpen: number; loft: boolean; goalProb: number } | null {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const distGoal = dist2D(p.x, p.z, oppGoalX, 0);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  const oppGK = enemies.find((e) => e.role === 'GK');
  const carrierNearestEnemy = minDistToPlayers(p.x, p.z, enemies, true);
  const attackers = players.filter(
    (m) => m.team === p.team && m.id !== p.id && !m.isEjected && (m.role === 'FW_L' || m.role === 'FW_R' || m.role === 'MF')
  );

  const oppGKOutDist = oppGK ? dist2D(oppGK.x, oppGK.z, oppGoalX, 0) : 0;
  const oppGKDistFromCarrier = oppGK ? dist2D(p.x, p.z, oppGK.x, oppGK.z) : 99;
  const oppGKAdvancing1v1 = Boolean(
    oppGK &&
      distGoal < 15.8 &&
      (oppGKDistFromCarrier < 7.4 || oppGKOutDist > 2.25) &&
      isFrontPathClearToGoal(p, enemies, oppGoalX, dir)
  );

  let bestAssist: { mate: PlayerEntity; laneOpen: number; loft: boolean; goalProb: number; rank: number } | null = null;

  for (const mate of attackers) {
    const d = dist2D(p.x, p.z, mate.x, mate.z);
    if (d < 2.2 || d > 22.0) continue;
    const mateEval = evaluateShotChance(mate, players, half, handReachMeters);
    const lane = evaluatePassLane(p.x, p.z, mate.x, mate.z, enemies);
    if (lane < 0.44) continue;

    const isFarPost = mate.z * p.z <= 0.35 && Math.abs(mate.z - p.z) >= 2.0;
    const isSquarePosition = (distGoal < 14.5 || oppGKAdvancing1v1) && Math.abs(mate.z - p.z) >= 1.5;
    let mateSpace = 99;
    let effMateSpace = 99;
    for (const e of enemies) {
      if (e.role === 'GK') continue;
      const ed = dist2D(mate.x, mate.z, e.x, e.z);
      const closing = ((mate.x - e.x) / Math.max(0.1, ed)) * e.vx + ((mate.z - e.z) / Math.max(0.1, ed)) * e.vz;
      mateSpace = Math.min(mateSpace, ed);
      effMateSpace = Math.min(effMateSpace, ed - Math.max(0, closing) * 0.30);
    }
    const assistAimX = clamp(mate.x + clamp(mate.vx * 0.08, -0.22, 0.22), -HALF_L + 1.25, HALF_L - 1.25);
    const assistAimZ = clamp(mate.z + clamp(mate.vz * 0.08, -0.22, 0.22), -HALF_W + 1.25, HALF_W - 1.25);
    const groundAssistSpeed = isSquarePosition
      ? computeSquareCrossSpeed(d).speed
      : clamp(9.5 + d * 0.36, 9.0, 17.5);
    const groundEval = evaluatePassArrivalAndIntercept(
      p,
      mate,
      enemies,
      assistAimX,
      assistAimZ,
      groundAssistSpeed,
      false,
      0.13,
      22.0,
      false
    );
    const loftCandidate =
      d >= 4.2 && (lane < 0.56 || groundEval.frontBlockerClose) && mateSpace >= 2.15 && effMateSpace >= 1.85;
    const loftEval = loftCandidate
      ? evaluatePassArrivalAndIntercept(p, mate, enemies, assistAimX, assistAimZ, 10.0, true, 0.13, 22.0, false)
      : null;
    const loft = Boolean(
      loftEval &&
        loftEval.catchSuccessProb >= Math.max(0.52, groundEval.catchSuccessProb + 0.12) &&
        !loftEval.incomingSideMarked &&
        loftEval.landingRaceMarginSec >= 0.08
    );
    const chosenArrival = loft && loftEval ? loftEval : groundEval;

    if (
      (loft && (chosenArrival.incomingSideMarked || chosenArrival.landingRaceMarginSec < 0.08 || chosenArrival.catchSuccessProb < 0.48)) ||
      (!loft &&
        (chosenArrival.frontBlockerClose ||
          chosenArrival.minInterceptMargin < 0.0 ||
          chosenArrival.incomingSideMarked ||
          chosenArrival.catchSuccessProb < 0.42 ||
          mateSpace < (isSquarePosition ? 1.05 : 1.28) ||
          effMateSpace < (isSquarePosition ? 0.90 : 1.12)))
    ) {
      continue;
    }
    const mateShotSit = classifyShotSituation(mate, dir, oppGK, mateSpace);
    const mateShotNote = notes.getShotNote(mateShotSit.key, mateShotSit.legacyKey);
    const mateSitAdj = mateShotNote
      ? mateShotNote.points >= 4 && mateShotNote.failStreak === 0
        ? clamp(mateShotNote.points * 0.007, 0.02, 0.06)
        : mateShotNote.failStreak > 0 || mateShotNote.points === 0
          ? -0.04
          : 0
      : 0;

    const assistDist = dist2D(p.x, p.z, assistAimX, assistAimZ);
    const assistFwdGain = ((mate.x - p.x) * dir) / 14;
    const assistPassSit = classifyPassSituation(assistDist, lane, carrierNearestEnemy, assistFwdGain);
    const assistPassNote = notes.getPassNote(assistPassSit.key);
    let assistNoteAdj = 0;
    if (assistPassNote && !loft && distGoal < 14.5) {
      if (
        assistPassNote.activeStyle === 'SQUARE_CROSS' &&
        assistPassNote.points >= 2 &&
        assistPassNote.failStreak === 0
      ) {
        assistNoteAdj = 0.04 + assistPassNote.points * 0.008;
      } else if (
        assistPassNote.avoidStyles.includes('SQUARE_CROSS') &&
        assistPassNote.activeStyle !== 'SQUARE_CROSS'
      ) {
        assistNoteAdj = -0.06;
      }
    }

    const farPostBonus = isFarPost ? squareCrossBonus * 0.28 : 0;
    const squareBoost =
      isSquarePosition && (mate.role === 'FW_L' || mate.role === 'FW_R')
        ? (squareCrossBonus - 0.22) * 0.35
        : 0;
    const gk1v1AssistBoost =
      oppGKAdvancing1v1 && mateSpace >= 1.9 && lane >= 0.56 && (mate.role === 'FW_L' || mate.role === 'FW_R')
        ? 0.09
        : 0;
    const effectiveMateProb = clamp(
      mateEval.goalProb + farPostBonus + squareBoost + gk1v1AssistBoost + mateSitAdj + assistNoteAdj,
      0,
      0.96
    );

    if (mateEval.laneOpen >= 0.48) {
      const rank =
        effectiveMateProb +
        lane * 0.16 +
        (isSquarePosition ? squareCrossBonus * 0.18 : 0) +
        (oppGKAdvancing1v1 ? 0.12 : 0);
      if (!bestAssist || rank > bestAssist.rank) {
        bestAssist = { mate, laneOpen: lane, loft, goalProb: effectiveMateProb, rank };
      }
    }
  }

  if (!bestAssist) return null;
  const baseMinGain = clamp(0.09 - squareCrossBonus * 0.27, -0.04, 0.08);
  const minGain = oppGKAdvancing1v1 ? Math.min(baseMinGain, -0.02) : baseMinGain;
  if (
    bestAssist.goalProb > ownShotEval.goalProb + minGain ||
    (ownShotEval.laneOpen < 0.46 && bestAssist.goalProb >= 0.34)
  ) {
    return {
      mate: bestAssist.mate,
      laneOpen: bestAssist.laneOpen,
      loft: bestAssist.loft,
      goalProb: bestAssist.goalProb,
    };
  }
  return null;
}

export function getMaxTeammateGoalProb(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  handReachMeters: number,
  notes: LearningNotesStore
): { mate: PlayerEntity; goalProb: number; laneOpen: number } | null {
  const dir = getTeamDir(p.team, half);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  const oppGK = enemies.find((e) => e.role === 'GK');
  const mates = players.filter(
    (m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected
  );
  let best: { mate: PlayerEntity; goalProb: number; laneOpen: number } | null = null;
  for (const mate of mates) {
    const mateEval = evaluateShotChance(mate, players, half, handReachMeters);
    const mateSpace = minDistToPlayers(mate.x, mate.z, enemies, true);
    const mateShotSit = classifyShotSituation(mate, dir, oppGK, mateSpace);
    const mateShotNote = notes.getShotNote(mateShotSit.key, mateShotSit.legacyKey);
    const mateSitAdj = mateShotNote
      ? mateShotNote.points >= 4 && mateShotNote.failStreak === 0
        ? clamp(mateShotNote.points * 0.007, 0.02, 0.06)
        : mateShotNote.failStreak > 0 || mateShotNote.points === 0
          ? -0.04
          : 0
      : 0;
    const effectiveProb = clamp(mateEval.goalProb + mateSitAdj, 0, 0.96);
    const laneOpen = evaluatePassLane(p.x, p.z, mate.x, mate.z, enemies);
    if (!best || effectiveProb > best.goalProb) {
      best = { mate, goalProb: effectiveProb, laneOpen };
    }
  }
  return best;
}

export function findBestHeaderPassTarget(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  options?: { prioritizeSafeOpen?: boolean; minLane?: number; minSpace?: number }
): PlayerEntity | null {
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  let best: PlayerEntity | null = null;
  let bestScore = -999;
  const dir = getTeamDir(p.team, half);
  const prioritizeSafeOpen = Boolean(options?.prioritizeSafeOpen);
  const minLane = options?.minLane ?? 0.42;
  const minSpace = options?.minSpace ?? (prioritizeSafeOpen ? 1.80 : 1.0);

  for (const m of mates) {
    const d = dist2D(p.x, p.z, m.x, m.z);
    if (d < 1.8 || d > 15.5) continue;
    const vision = getVisionConfidence(p, m.x, m.z);
    const lane = evaluatePassLane(p.x, p.z, m.x, m.z, enemies);
    const space = minDistToPlayers(m.x, m.z, enemies, true);
    if (lane < minLane || space < minSpace) continue;
    const hSpeed = clamp(7.8 + d * 0.36, 7.2, 12.2);
    const arrival = evaluatePassArrivalAndIntercept(p, m, enemies, m.x, m.z, hSpeed, false, 1.45, 22.0, false);
    if (arrival.incomingSideMarked && space < 2.2) continue;
    if (arrival.catchSuccessProb < (prioritizeSafeOpen ? 0.40 : 0.32)) continue;
    const fwd = ((m.x - p.x) * dir) / 12;
    const s = prioritizeSafeOpen
      ? arrival.catchSuccessProb * 2.2 + clamp(space / 4.2, 0, 1.35) * 2.0 + lane * 1.8 + vision * 0.55 + fwd * 0.25
      : arrival.catchSuccessProb * 1.5 + lane * 2.0 + clamp(space / 4, 0, 1) * 1.2 + fwd * 0.6 + vision * 0.9;
    if (s > bestScore) {
      bestScore = s;
      best = m;
    }
  }
  return best;
}

export function findHighFarSafeHeaderTarget(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  excludeId?: string
): PlayerEntity | null {
  const dir = getTeamDir(p.team, half);
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.id !== excludeId && !m.isEjected);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  let best: PlayerEntity | null = null;
  let bestScore = -999;

  for (const m of mates) {
    const d = dist2D(p.x, p.z, m.x, m.z);
    if (d < 6.0 || d > 26.5) continue;
    if (m.role === 'GK' && (m.x - p.x) * dir >= -2.5) continue;
    const space = minDistToPlayers(m.x, m.z, enemies, true);
    if (space < 2.45) continue;
    // High loft clears close blockers near the passer; reject only if a defender stands right in the final landing zone
    let landingBlocked = false;
    for (const e of enemies) {
      if (e.role === 'GK') continue;
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, m.x, m.z);
      if (seg.t >= 0.72 && seg.t <= 1.06 && seg.dist < 1.55) {
        landingBlocked = true;
        break;
      }
    }
    if (landingBlocked) continue;
    const vision = getVisionConfidence(p, m.x, m.z);
    const score =
      clamp(space / 4.5, 0, 1.45) * 2.6 +
      clamp(d / 18.0, 0, 1.25) * 1.6 +
      vision * 0.45 +
      (m.role === 'GK' ? -0.45 : 0.35);
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return best;
}

export function getBestCurrentPassLane(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  players: readonly PlayerEntity[]
): number {
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected);
  let best = 0;
  for (const m of mates) {
    if (dist2D(p.x, p.z, m.x, m.z) < 4.0) continue;
    best = Math.max(best, evaluatePassLane(p.x, p.z, m.x, m.z, enemies));
  }
  return best;
}

export function findSafeBackPassTarget(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  players: readonly PlayerEntity[],
  half: 1 | 2,
  turfFriction: number,
  notes?: LearningNotesStore,
  nearestEnemyDist = 2.0,
  passSpeeds?: { lightPassSpeed: number; mediumPassSpeed: number; highPassSpeed: number }
): { player: PlayerEntity; speed: number; laneOpen: number; passStyle: PassStyle } | null {
  const dir = getTeamDir(p.team, half);
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && !m.isEjected);
  let best: { player: PlayerEntity; speed: number; laneOpen: number; passStyle: PassStyle; score: number } | null = null;

  for (const m of mates) {
    const d = dist2D(p.x, p.z, m.x, m.z);
    if (d < 3.0 || d > 20) continue;
    const isBackwardOrSafeSide = (m.x - p.x) * dir <= 1.2;
    if (!isBackwardOrSafeSide) continue;

    const laneOpen = evaluatePassLane(p.x, p.z, m.x, m.z, enemies);
    let mateSpace = 99;
    let effMateSpace = 99;
    for (const e of enemies) {
      if (e.role === 'GK') continue;
      const ed = dist2D(m.x, m.z, e.x, e.z);
      const closing = ((m.x - e.x) / Math.max(0.1, ed)) * e.vx + ((m.z - e.z) / Math.max(0.1, ed)) * e.vz;
      mateSpace = Math.min(mateSpace, ed);
      effMateSpace = Math.min(effMateSpace, ed - Math.max(0, closing) * 0.32);
    }
    const shadowBlocked = enemies.some((e) => {
      if (e.role === 'GK') return false;
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, m.x, m.z);
      return seg.t > 0.65 && seg.t < 1.05 && seg.dist < 1.32;
    });
    if (laneOpen < 0.62 || mateSpace < 2.5 || effMateSpace < 2.0 || shadowBlocked) continue;

    const aimX = clamp(m.x + m.vx * 0.2, -HALF_L + 1.45, HALF_L - 1.45);
    const aimZ = clamp(m.z + m.vz * 0.2, -HALF_W + 1.35, HALF_W - 1.35);
    const passDist = dist2D(p.x, p.z, aimX, aimZ);
    const fwdGain = ((aimX - p.x) * dir) / 14;
    const sit = classifyPassSituation(passDist, laneOpen, nearestEnemyDist, fwdGain);
    const note = notes?.getPassNote(sit.key);
    let speed = computeCalibratedPassSpeed(turfFriction, passDist, false, laneOpen, mateSpace, nearestEnemyDist, false, passSpeeds).speed;
    if (note) {
      speed = clamp(speed * (note.speedAdjustMult ?? 1), 4.8, 24.5);
    }

    let passStyle: PassStyle = 'BACK_SHIELD_PASS';
    let noteBonus = 0;
    if (note) {
      if (note.activeStyle === 'BACK_SHIELD_PASS') {
        noteBonus = note.points >= 2 && note.failStreak === 0 ? 0.35 + note.points * 0.04 : 0.12;
      } else if (note.avoidStyles.includes('BACK_SHIELD_PASS')) {
        if (note.activeStyle === 'SHORT_SAFE' && d <= 8.5) {
          passStyle = 'SHORT_SAFE';
        } else if (note.activeStyle === 'MEDIUM_RELAY' && d >= 6.0 && d <= 14.0) {
          passStyle = 'MEDIUM_RELAY';
        } else {
          noteBonus = -0.35;
        }
      }
    }

    const score = laneOpen * 1.4 + clamp(mateSpace / 4.5, 0, 1) + (m.role === 'GK' ? -0.3 : 0.25) + noteBonus;
    if (!best || score > best.score) {
      best = { player: m, speed, laneOpen, passStyle, score };
    }
  }
  return best
    ? { player: best.player, speed: best.speed, laneOpen: best.laneOpen, passStyle: best.passStyle }
    : null;
}

export function findBestPassTarget(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  clockSec: number,
  lastPassFromId: string | null,
  lastPassSimSec: number,
  config: BookGameConfig,
  notes: LearningNotesStore,
  giveAndGoIds?: ReadonlySet<string>
): PassTargetEval | null {
  const dir = getTeamDir(p.team, half);
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected);
  const enemies = players.filter((e) => e.team !== p.team && !e.isEjected);
  const oppGoalX = dir * HALF_L;
  const nearestEnemyDist = minDistToPlayers(p.x, p.z, enemies, true);
  const recentPassBack = clockSec - lastPassSimSec < 1.6;

  let best: PassTargetEval | null = null;

  const oppGK = enemies.find((e) => e.role === 'GK');

  for (const m of mates) {
    const d = dist2D(p.x, p.z, m.x, m.z);
    if (d < 2.6 || d > 26.5) continue;

    const visionConf = getVisionConfidence(p, m.x, m.z);
    let nearestMarker: PlayerEntity | undefined;
    let mateSpace = 8;
    let effMateSpace = 8;
    for (const e of enemies) {
      if (e.role === 'GK') continue;
      const ed = dist2D(m.x, m.z, e.x, e.z);
      const closing = ((m.x - e.x) / Math.max(0.1, ed)) * e.vx + ((m.z - e.z) / Math.max(0.1, ed)) * e.vz;
      const eff = ed - Math.max(0, closing) * 0.35;
      if (ed < mateSpace) {
        mateSpace = ed;
        nearestMarker = e;
      }
      effMateSpace = Math.min(effMateSpace, eff);
    }

    const mateNearBoundary = Math.abs(m.z) > HALF_W - 1.55 || Math.abs(m.x) > HALF_L - 1.65;
    if (mateNearBoundary && mateSpace < 2.4) continue;

    // Detect if direct feet reception at teammate's spot is tightly marked or shadowed along arrival line
    const directShadowBlocked = enemies.some((e) => {
      if (e.role === 'GK') return false;
      const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, m.x, m.z);
      return seg.t > 0.72 && seg.t < 1.05 && seg.dist < 1.22;
    });
    const directTightlyMarked = mateSpace < 1.38 || effMateSpace < 1.15 || directShadowBlocked;

    let directAimX = m.x + m.vx * 0.20;
    let directAimZ = m.z + m.vz * 0.20;
    if (nearestMarker && mateSpace < 4.5) {
      const awayX = m.x - nearestMarker.x;
      const awayZ = m.z - nearestMarker.z;
      const aLen = Math.max(0.1, Math.hypot(awayX, awayZ));
      directAimX += (awayX / aLen) * 0.55;
      directAimZ += (awayZ / aLen) * 0.55;
    }
    if (Math.abs(directAimZ) > HALF_W - 2.0) {
      directAimZ -= Math.sign(directAimZ) * 0.65;
    }
    if (Math.abs(directAimX) > HALF_L - 2.1) {
      directAimX -= Math.sign(directAimX) * 0.65;
    }

    const forwardGain = ((m.x - p.x) * dir) / 14;
    const oppCB = enemies.find((e) => e.role === 'CB');
    const behindCB = oppCB ? (m.x - oppCB.x) * dir > -0.5 : false;
    const runSpd = Math.hypot(m.vx, m.vz);
    const runnerAttackingPace = runSpd > 0.85 && (m.vx * dir > 0.35 || Math.abs(m.vz) > 0.9);
    const directLaneRough = evaluatePassLane(p.x, p.z, m.x, m.z, enemies);
    const receiverBlockedNeedsSpace =
      (directTightlyMarked || directLaneRough < 0.56) &&
      forwardGain > 0.08 &&
      (runnerAttackingPace || behindCB || m.role === 'FW_L' || m.role === 'FW_R');

    const wantsThrough =
      visionConf > 0.40 &&
      (m.role === 'FW_L' || m.role === 'FW_R' || (m.role === 'MF' && forwardGain > 0.20)) &&
      ((forwardGain > 0.18 && config.outfieldAI.throughBallTrigger > 0.4) || receiverBlockedNeedsSpace);

    const aimXBase = clamp(directAimX, -HALF_L + 1.45, HALF_L - 1.45);
    const aimZBase = clamp(directAimZ, -HALF_W + 1.35, HALF_W - 1.35);
    const directDist = dist2D(p.x, p.z, aimXBase, aimZBase);
    const directLane = evaluatePassLane(p.x, p.z, aimXBase, aimZBase, enemies);
    const directSpace = minDistToPlayers(aimXBase, aimZBase, enemies, true);
    const directFwdGain = ((aimXBase - p.x) * dir) / 14;
    const directSit = classifyPassSituation(directDist, directLane, nearestEnemyDist, directFwdGain);
    const basePassNote = notes.getPassNote(directSit.key);

    const baseLeadBias = basePassNote?.leadBias ?? 0;

    // Build momentum-aligned through-ball coordinate ahead of runner's stride (never stationary at feet)
    let throughAimX = clamp(aimXBase + dir * (2.55 + baseLeadBias), -HALF_L + 1.45, HALF_L - 1.45);
    let throughAimZ = aimZBase;
    let hasMomentumThrough = false;
    {
      const leadDist = clamp(2.45 + runSpd * 0.48 + baseLeadBias, 2.05, 4.65);
      let leadDirX = dir;
      let leadDirZ = 0;
      if (runSpd > 0.75) {
        const vxUnit = m.vx / runSpd;
        const vzUnit = m.vz / runSpd;
        const bx = vxUnit * 0.74 + dir * 0.26;
        const bz = vzUnit * 0.74;
        const bLen = Math.max(0.1, Math.hypot(bx, bz));
        leadDirX = bx / bLen;
        leadDirZ = bz / bLen;
        if (leadDirX * dir < 0.28) {
          leadDirX = dir * 0.76;
          leadDirZ = clamp(bz, -0.65, 0.65);
        }
      }
      let candX = clamp(m.x + leadDirX * leadDist, -HALF_L + 1.55, HALF_L - 1.55);
      let candZ = clamp(m.z + leadDirZ * leadDist, -HALF_W + 1.55, HALF_W - 1.55);
      if (oppGK && dist2D(candX, candZ, oppGK.x, oppGK.z) < 3.0) {
        candX = clamp(candX - dir * 1.35, -HALF_L + 1.55, HALF_L - 1.55);
      }
      if ((candX - p.x) * dir > 1.3 && dist2D(p.x, p.z, candX, candZ) <= 26.5) {
        const throughSpace = minDistToPlayers(candX, candZ, enemies, true);
        if (throughSpace >= Math.max(1.5, mateSpace + 0.08) || (mateSpace >= 2.05 && throughSpace >= 1.42)) {
          throughAimX = clamp(candX, -HALF_L + 1.45, HALF_L - 1.45);
          throughAimZ = clamp(candZ, -HALF_W + 1.35, HALF_W - 1.35);
          hasMomentumThrough = true;
        }
      }
    }

    const sqAimX = clamp(m.x + clamp(m.vx * 0.08, -0.22, 0.22), -HALF_L + 1.25, HALF_L - 1.25);
    const sqAimZ = clamp(m.z + clamp(m.vz * 0.08, -0.22, 0.22), -HALF_W + 1.25, HALF_W - 1.25);

    const directGroundCal = computeCalibratedPassSpeed(
      config.physics.turfFriction,
      directDist,
      false,
      directLane,
      directSpace,
      nearestEnemyDist,
      false,
      config.physics
    );
    const directGroundArrival = evaluatePassArrivalAndIntercept(
      p,
      m,
      enemies,
      aimXBase,
      aimZBase,
      directGroundCal.speed,
      false,
      0.13,
      config.physics.gravity,
      false
    );

    const isGiveAndGoReturn = Boolean(
      giveAndGoIds?.has(m.id) &&
        (m.x - p.x) * dir > 1.0 &&
        directLane >= 0.56 &&
        mateSpace >= 2.2
    );
    const pingPongPenalty =
      !isGiveAndGoReturn && recentPassBack && m.id === lastPassFromId && nearestEnemyDist > 2.1 ? 0.55 : 0;
    const giveAndGoBonus = isGiveAndGoReturn ? 0.32 : 0;

    let relayBonus = 0;
    const mateShot = evaluateShotChance(m, players, half, config.gkAI.handReachMeters).score;
    for (const third of mates) {
      if (third.id === m.id) continue;
      const onwardLane = evaluatePassLane(aimXBase, aimZBase, third.x, third.z, enemies);
      const thirdGoalClose = clamp(1 - dist2D(third.x, third.z, oppGoalX, 0) / 24, 0, 1);
      relayBonus = Math.max(relayBonus, onwardLane * 0.35 + thirdGoalClose * 0.25);
    }
    relayBonus = Math.max(relayBonus, mateShot * 0.45);

    const distGoal = dist2D(p.x, p.z, oppGoalX, 0);
    const mateGoalDist = dist2D(m.x, m.z, oppGoalX, 0);

    // Evaluate all 7 PassStyle cards by physical arrival/catch success probability + situation/player-position fit + PassNote empirical stats
    const allCardStyles: PassStyle[] = [
      'SHORT_SAFE',
      'MEDIUM_RELAY',
      'LONG_DIRECT',
      'THROUGH_GROUND',
      'THROUGH_LOB',
      'SQUARE_CROSS',
      'BACK_SHIELD_PASS',
    ];

    interface EvaluatedPassCard {
      style: PassStyle;
      loft: boolean;
      loftVy?: number;
      spinY?: number;
      isThrough: boolean;
      speed: number;
      tier: ShotPowerTier;
      scatter: number;
      aimX: number;
      aimZ: number;
      laneOpen: number;
      passDist: number;
      forwardGain: number;
      arrival: PassArrivalEval;
      safety: PassSafetyContextEval;
      note: ReturnType<LearningNotesStore['getPassNote']>;
      cardScore: number;
      label: string;
    }

    let bestCard: EvaluatedPassCard | null = null;

    for (const style of allCardStyles) {
      let cAimX = aimXBase;
      let cAimZ = aimZBase;
      let cLoft = false;
      let cLoftVy: number | undefined;
      let cSpinY = 0;
      let cIsThrough = false;
      let cSpeed = directGroundCal.speed;
      let cTier: ShotPowerTier = directGroundCal.tier;
      let cLabel =
        cTier === 'LIGHT'
          ? 'Chuyền nhẹ cự ly gần'
          : cTier === 'HIGH'
            ? 'Chuyền mạnh cự ly xa'
            : 'Chuyền vừa đủ lực cự ly TB';

      if (style === 'SHORT_SAFE') {
        if (directDist > 10.5 || directTightlyMarked) continue;
        cSpeed = computeCalibratedPassSpeed(
          config.physics.turfFriction,
          directDist,
          false,
          directLane,
          directSpace,
          nearestEnemyDist,
          false,
          config.physics
        ).speed;
        cTier = directDist < 7.0 ? 'LIGHT' : 'MEDIUM';
        cLabel = 'Chuyền nhẹ an toàn cự ly gần';
      } else if (style === 'MEDIUM_RELAY') {
        if (directDist < 4.2 || directDist > 16.5 || directTightlyMarked) continue;
        cSpeed = directGroundCal.speed;
        cTier = directDist >= 13.5 ? 'HIGH' : 'MEDIUM';
        cLabel = isGiveAndGoReturn
          ? 'Bật tường một-hai!'
          : directFwdGain < -0.05 && relayBonus > 0.3
            ? 'Chuyền chuyển tiếp an toàn'
            : 'Chuyền vừa đủ lực cự ly TB';
      } else if (style === 'LONG_DIRECT') {
        if (directDist < 9.8 || directTightlyMarked) continue;
        const longCal = computeCalibratedPassSpeed(
          config.physics.turfFriction,
          Math.max(directDist, 13.5),
          false,
          directLane,
          directSpace,
          nearestEnemyDist,
          false,
          config.physics
        );
        cSpeed = longCal.speed;
        cTier = 'HIGH';
        cLabel = 'Chuyền dài vượt tuyến';
      } else if (style === 'THROUGH_GROUND') {
        if ((m.x - p.x) * dir <= 0.4 || visionConf <= 0.35) continue;
        if (!hasMomentumThrough && !wantsThrough && basePassNote?.activeStyle !== 'THROUGH_GROUND') continue;
        cAimX = throughAimX;
        cAimZ = throughAimZ;
        cIsThrough = true;
        cSpinY = 0; // Straight, fast flat trajectory through the gap
        const tgDist = dist2D(p.x, p.z, cAimX, cAimZ);
        if (tgDist > 26.5 || (cAimX - p.x) * dir <= 0.8) continue;
        const tgLane = evaluatePassLane(p.x, p.z, cAimX, cAimZ, enemies);
        const tgSpace = minDistToPlayers(cAimX, cAimZ, enemies, true);
        const tgCal = computeCalibratedPassSpeed(
          config.physics.turfFriction,
          tgDist,
          false,
          tgLane,
          tgSpace,
          nearestEnemyDist,
          true,
          config.physics
        );
        cSpeed = tgCal.speed;
        cTier = tgCal.tier;
        cLabel = 'Chọc khe sệt!';
      } else if (style === 'THROUGH_LOB') {
        const useThroughLead =
          hasMomentumThrough &&
          (m.role === 'FW_L' || m.role === 'FW_R' || (m.role === 'MF' && directFwdGain > 0.16));
        cAimX = useThroughLead ? throughAimX : aimXBase;
        cAimZ = useThroughLead ? throughAimZ : aimZBase;
        const lobDist = dist2D(p.x, p.z, cAimX, cAimZ);
        if (lobDist < 4.2 || lobDist > 26.5) continue;
        cLoft = true;
        cIsThrough = useThroughLead;
        const loftPlan = computeBallisticLoftPass(
          config.physics.gravity,
          0.13,
          lobDist,
          cIsThrough
        );
        cSpeed = loftPlan.speed;
        cLoftVy = loftPlan.vy;
        cTier = loftPlan.tier;
        if (cIsThrough) {
          // Subtle curve spin around closest defender toward runner's stride
          const dxL = cAimX - p.x;
          const dzL = cAimZ - p.z;
          const ux = dxL / Math.max(0.1, lobDist);
          const uz = dzL / Math.max(0.1, lobDist);
          const perpX = -uz;
          const perpZ = ux;
          let curveSign = (m.vx * perpX + m.vz * perpZ) >= 0 ? 1 : -1;
          let bestBlockerDist = 99;
          for (const e of enemies) {
            if (e.role === 'GK') continue;
            const seg = pointToSegmentDist(e.x, e.z, p.x, p.z, cAimX, cAimZ);
            if (seg.t > 0.15 && seg.t < 0.85 && seg.dist < bestBlockerDist) {
              bestBlockerDist = seg.dist;
              const side = (e.x - p.x) * perpX + (e.z - p.z) * perpZ;
              if (Math.abs(side) > 0.12) curveSign = side > 0 ? -1 : 1;
            }
          }
          cSpinY = curveSign * clamp(0.92 + lobDist * 0.036, 0.92, 1.52);
        }
        cLabel = cIsThrough ? 'Chọc khe bổng!' : 'Chuyền bổng vượt tuyến';
      } else if (style === 'SQUARE_CROSS') {
        if (
          distGoal >= 14.5 ||
          Math.abs(m.z - p.z) < 1.6 ||
          mateGoalDist >= 14.0 ||
          directTightlyMarked
        ) {
          continue;
        }
        cAimX = sqAimX;
        cAimZ = sqAimZ;
        const sqDist = dist2D(p.x, p.z, cAimX, cAimZ);
        const sqPlan = computeSquareCrossSpeed(sqDist);
        cSpeed = sqPlan.speed;
        cTier = sqPlan.tier;
        cLabel = 'Căng ngang sệt mạnh thẳng đồng đội!';
      } else if (style === 'BACK_SHIELD_PASS') {
        if ((m.x - p.x) * dir > 1.2 || directTightlyMarked) continue;
        if (nearestEnemyDist >= 2.15 && basePassNote?.activeStyle !== 'BACK_SHIELD_PASS') continue;
        cSpeed = directGroundCal.speed;
        cTier = directGroundCal.tier;
        cLabel = 'Che lưng gặt về chuyền an toàn';
      }

      const cDist = dist2D(p.x, p.z, cAimX, cAimZ);
      if (cDist < 2.2 || cDist > 26.5) continue;
      const cLane = evaluatePassLane(p.x, p.z, cAimX, cAimZ, enemies);
      const cFwdGain = ((cAimX - p.x) * dir) / 14;

      const cArrival = evaluatePassArrivalAndIntercept(
        p,
        m,
        enemies,
        cAimX,
        cAimZ,
        cSpeed,
        cLoft,
        0.13,
        config.physics.gravity,
        cIsThrough
      );

      // Strict reception & front-of-line marking gate (applies symmetrically to both teams)
      if (!cLoft) {
        if (cArrival.frontBlockerClose) continue;
        if (cArrival.frontMarkedBeforeLine && cArrival.incomingSideMargin < 0.14) continue;
        if (cArrival.minInterceptMargin < 0.02) continue;
        if (cArrival.incomingSideMarked && cArrival.incomingSideMargin < 0.10) continue;
        if (cArrival.catchSuccessProb < 0.42) continue;
        if (style === 'THROUGH_GROUND' && (cLane < 0.56 || cArrival.minInterceptMargin < 0.12 || cArrival.enemyWinsLandingRace)) {
          continue;
        }
        if (style === 'LONG_DIRECT' && cLane < 0.52) continue;
        if (style === 'BACK_SHIELD_PASS' && (cLane < 0.56 || cArrival.aimSpace < 1.65)) continue;
        if (style === 'SQUARE_CROSS' && (cLane < 0.48 || cArrival.aimSpace < 1.05)) continue;
      } else {
        // Anti-blind-loft guard: NEVER loft onto a front-marked receiver or when enemy wins landing race
        if (cArrival.frontMarkedBeforeLine && (!cIsThrough || cArrival.landingRaceMarginSec < 0.16 || cArrival.effAimSpace < 2.2)) continue;
        if (cArrival.incomingSideMarked) continue;
        if (cArrival.enemyWinsLandingRace || cArrival.landingRaceMarginSec < 0.08) continue;
        if (cArrival.minInterceptMargin < 0.0) continue;
        if (cArrival.aimSpace < 1.85 || cArrival.effAimSpace < 1.68) continue;
        if (cArrival.catchSuccessProb < 0.50) continue;
      }

      const cSafety = evaluatePassSafetyAndContext(
        p,
        m,
        players,
        half,
        cAimX,
        cAimZ,
        cArrival,
        nearestEnemyDist
      );

      const carrierInOwnThird = p.x * dir < -2.2;
      const carrierOnSideline = Math.abs(p.z) > HALF_W - 2.3;
      const carrierPressed = nearestEnemyDist < 2.45;
      const carrierInAttackThird = p.x * dir > 3.5;

      const cardSit = classifyPassSituation(cDist, cLane, nearestEnemyDist, cFwdGain);
      const cardNote = notes.getPassNote(cardSit.key) ?? basePassNote;

      // Tactical fit given all 10 players' pitch positions, carrier position, and config sliders
      let situationFit = 0;
      if (style === 'SHORT_SAFE') {
        situationFit += directDist <= 8.5 ? 0.16 : 0.04;
        if (carrierPressed || carrierOnSideline || carrierInOwnThird) situationFit += 0.12;
        if (isGiveAndGoReturn) {
          situationFit += 0.22;
          cLabel = 'Bật tường một-hai!';
        }
      } else if (style === 'MEDIUM_RELAY') {
        situationFit += cDist >= 6.0 && cDist <= 14.0 ? 0.14 : 0.05;
        if (isGiveAndGoReturn) {
          situationFit += 0.22;
          cLabel = 'Bật tường một-hai!';
        }
      } else if (style === 'LONG_DIRECT') {
        situationFit += cDist >= 11.0 && cLane >= 0.68 ? 0.16 : 0.02;
        if (cLane < 0.72) situationFit -= (0.72 - cLane) * 0.65;
        if (carrierInOwnThird && cSafety.passSafetyProb >= 0.62) situationFit += 0.06;
      } else if (style === 'THROUGH_GROUND') {
        const triggerBoost = clamp((config.outfieldAI.throughBallTrigger - 0.35) * 0.25, -0.05, 0.20);
        situationFit += 0.12 + triggerBoost + (behindCB ? 0.12 : 0) + (runnerAttackingPace ? 0.08 : 0);
        if (carrierInAttackThird) situationFit += 0.06;
        if (cArrival.landingRaceMarginSec > 0.25) situationFit += 0.08;
      } else if (style === 'THROUGH_LOB') {
        const groundObstructed =
          directGroundArrival.frontBlockerClose ||
          directGroundArrival.frontMarkedBeforeLine ||
          directGroundArrival.minInterceptMargin < 0.22 ||
          directLane < 0.58;
        if (groundObstructed) {
          situationFit += 0.24 + (behindCB ? 0.10 : 0);
        } else if (behindCB && cIsThrough && directLane < 0.70) {
          situationFit += 0.14;
        } else {
          situationFit -= 0.24;
        }
      } else if (style === 'SQUARE_CROSS') {
        situationFit += 0.16 + config.outfieldAI.squareCrossBonus * 0.45 + mateShot * 0.22;
        if (isGiveAndGoReturn) cLabel = 'Bật tường một-hai!';
      } else if (style === 'BACK_SHIELD_PASS') {
        situationFit += carrierPressed || carrierOnSideline ? 0.22 : 0.02;
        if (carrierInOwnThird && cSafety.passSafetyProb >= 0.65) situationFit += 0.08;
      }

      // Empirical LearningNotesStore calibration (Bayesian styleStats win rate + EMA + light UCB1 + active/avoid)
      let noteScoreAdj = 0;
      if (cardNote) {
        let totalPassObs = 0;
        if (cardNote.styleStats) {
          for (const st of Object.values(cardNote.styleStats)) {
            if (st) totalPassObs += st.successCount + st.failCount;
          }
        }
        const stat = cardNote.styleStats?.[style];
        const ok = stat?.successCount ?? 0;
        const fail = stat?.failCount ?? 0;
        if (ok + fail > 0) {
          const empRate = (ok + 1.5) / (ok + fail + 3.0);
          noteScoreAdj += (empRate - 0.5) * 0.44;
          if (ok + fail < 4 && totalPassObs >= 2) {
            noteScoreAdj += 0.03 * Math.sqrt(Math.log(Math.max(2, totalPassObs)) / (ok + fail));
          }
        }
        const emaShift =
          typeof cardNote.emaSuccessRate === 'number'
            ? (cardNote.emaSuccessRate - 0.5) * 0.08
            : 0;
        if (cardNote.activeStyle === style) {
          noteScoreAdj +=
            (cardNote.failStreak === 0
              ? 0.24 + cardNote.points * 0.028
              : cardNote.points > 0
                ? 0.06
                : 0.02) + emaShift;
        } else if (cardNote.avoidStyles.includes(style)) {
          noteScoreAdj -= 0.44;
        } else if (cardNote.points >= 4 && cardNote.failStreak === 0) {
          noteScoreAdj += 0.06 + emaShift * 0.5;
        }
      }

      // Explicitly evaluate opponent CB & MF intercept/closing risk along card trajectory + shooter vision to card aim
      let cbMfCorridorRisk = 0;
      const cardVision = getVisionConfidence(p, cAimX, cAimZ);
      for (const e of enemies) {
        if (e.role !== 'CB' && e.role !== 'MF') continue;
        const futT = Math.min(0.45, cArrival.flightTime * 0.55);
        const exFut = e.x + e.vx * futT;
        const ezFut = e.z + e.vz * futT;
        const segNow = pointToSegmentDist(e.x, e.z, p.x, p.z, cAimX, cAimZ);
        const segFut = pointToSegmentDist(exFut, ezFut, p.x, p.z, cAimX, cAimZ);
        const minSegDist = Math.min(segNow.dist, segFut.dist);
        const segT = segFut.dist < segNow.dist ? segFut.t : segNow.t;
        if (!cLoft && segT > 0.05 && segT < 0.96 && minSegDist < 1.38) {
          const ballTAtSeg = cArrival.flightTime * segT;
          const enemyStepT = Math.max(0, (minSegDist - 0.55) / 4.35);
          if (enemyStepT <= ballTAtSeg + 0.08) {
            cbMfCorridorRisk = Math.max(cbMfCorridorRisk, clamp((1.38 - minSegDist) * 0.42, 0.06, 0.48));
          }
        }
      }
      const receiverTimingPenalty =
        cArrival.mateArrivalTime > cArrival.flightTime + 0.22
          ? clamp((cArrival.mateArrivalTime - cArrival.flightTime - 0.22) * 0.35, 0, 0.30)
          : 0;
      const visionCardMult = 0.72 + 0.28 * cardVision;

      // Combine TWO distinct probabilities: Reception Success (catchSuccessProb) + Retention Safety (passSafetyProb)
      const safetyCardWeight =
        (0.55 + config.outfieldAI.passLaneSafetyWeight * 0.42) *
        (carrierInOwnThird || carrierOnSideline || carrierPressed ? 1.24 : 0.92);
      const successCardWeight = carrierInAttackThird ? 1.48 : 1.32;
      const trapSafetyPenalty = cSafety.boundaryTrapped ? 0.20 : 0;

      const cardScore =
        (cArrival.catchSuccessProb * successCardWeight * visionCardMult +
          cSafety.passSafetyProb * safetyCardWeight +
          situationFit +
          noteScoreAdj) -
        cbMfCorridorRisk -
        receiverTimingPenalty -
        trapSafetyPenalty;
      const scatter = cTier === 'LIGHT' ? 0.14 : cTier === 'MEDIUM' ? 0.34 : 0.92;

      if (!bestCard || cardScore > bestCard.cardScore) {
        bestCard = {
          style,
          loft: cLoft,
          loftVy: cLoftVy,
          spinY: cSpinY,
          isThrough: cIsThrough,
          speed: cSpeed,
          tier: cTier,
          scatter,
          aimX: cAimX,
          aimZ: cAimZ,
          laneOpen: cLane,
          passDist: cDist,
          forwardGain: cFwdGain,
          arrival: cArrival,
          safety: cSafety,
          note: cardNote,
          cardScore,
          label: cLabel,
        };
      }
    }

    if (!bestCard) continue;

    const effectivePassStyle = bestCard.style;
    const effectiveLoft = bestCard.loft;
    const effectiveLoftVy = bestCard.loftVy;
    const effectiveIsThrough = bestCard.isThrough;
    const effectiveAimX = bestCard.aimX;
    const effectiveAimZ = bestCard.aimZ;
    const effectivePassDist = bestCard.passDist;
    const effectiveLaneOpen = bestCard.laneOpen;
    const effectiveTier = bestCard.tier;
    const aimSpace = bestCard.arrival.aimSpace;
    const passNote = bestCard.note;
    const label = bestCard.label;

    const calibratedSpeedMult = passNote
      ? clamp((passNote.speedAdjustMult ?? 1) + (passNote.powerBias ?? 0), 0.84, 1.18)
      : 1;
    const effectiveSpeed = effectiveLoft
      ? clamp(bestCard.speed * clamp(calibratedSpeedMult, 0.90, 1.12), 4.2, 22.5)
      : clamp(bestCard.speed * calibratedSpeedMult, 4.8, 24.5);

    const passExp = passNote ? passNote.points : 0;
    const scatter = bestCard.scatter * clamp(1 - passExp * 0.065, 0.35, 1.0);

    const safetyWeightApprox =
      (0.55 + config.outfieldAI.passLaneSafetyWeight * 0.42) *
      (p.x * dir < -2.2 || Math.abs(p.z) > HALF_W - 2.3 || nearestEnemyDist < 2.45 ? 1.24 : 0.92);
    const pureCardAdjust =
      bestCard.cardScore -
      bestCard.arrival.catchSuccessProb * (p.x * dir > 3.5 ? 1.48 : 1.32) * (0.72 + 0.28 * getVisionConfidence(p, effectiveAimX, effectiveAimZ)) -
      bestCard.safety.passSafetyProb * safetyWeightApprox;

    const passNoteAdjCapped =
      bestCard.forwardGain < -0.06 && nearestEnemyDist >= 2.4
        ? Math.min(pureCardAdjust, 0.14)
        : 0;
    const interceptPenalty =
      bestCard.arrival.minInterceptMargin < 0.7
        ? (0.7 - bestCard.arrival.minInterceptMargin) * 0.50
        : 0;
    const straightInterceptPenalty =
      effectiveTier === 'HIGH' && !effectiveLoft && effectiveLaneOpen < 0.75
        ? (0.75 - effectiveLaneOpen) * 0.78
        : 0;

    const tooClosePenalty = effectivePassDist < 3.8 && nearestEnemyDist > 2.1 ? -0.22 : 0;
    const distBonus = effectivePassDist >= 7.0 && effectivePassDist <= 16.5 ? 0.14 : 0;
    const dualReliabilityScore =
      (bestCard.arrival.catchSuccessProb * 0.85 +
        bestCard.safety.passSafetyProb * (0.48 + config.outfieldAI.passLaneSafetyWeight * 0.34) +
        effectiveLaneOpen * config.outfieldAI.passLaneSafetyWeight * 0.42 +
        clamp(aimSpace / 4.2, 0, 1) * 0.25) *
      (0.45 + 0.55 * visionConf);
    const throughAssistBonus =
      effectiveIsThrough && effectiveAimX * dir > 3.5 && aimSpace >= 1.95
        ? effectiveLoft
          ? 0.24
          : 0.20
        : effectiveIsThrough
          ? 0.14
          : 0;
    const squareBonusScore =
      effectivePassStyle === 'SQUARE_CROSS' ? config.outfieldAI.squareCrossBonus * 0.65 : 0;
    const forwardTerm =
      bestCard.forwardGain >= -0.04
        ? Math.max(-0.02, bestCard.forwardGain * 0.44)
        : clamp(bestCard.forwardGain * 0.55 - (nearestEnemyDist >= 2.4 ? 0.22 : 0.06), -0.68, -0.04);

    const noteLiftContribution =
      bestCard.forwardGain < -0.06 && nearestEnemyDist >= 2.4
        ? passNoteAdjCapped
        : pureCardAdjust * 0.60;

    const score =
      dualReliabilityScore +
      distBonus +
      tooClosePenalty +
      forwardTerm +
      relayBonus * 0.42 +
      throughAssistBonus +
      squareBonusScore +
      giveAndGoBonus +
      noteLiftContribution -
      straightInterceptPenalty -
      interceptPenalty -
      pingPongPenalty;

    if (!best || score > best.score) {
      best = {
        player: m,
        score,
        loft: effectiveLoft,
        ...(effectiveLoftVy !== undefined ? { loftVy: effectiveLoftVy } : {}),
        ...(bestCard.spinY ? { spinY: bestCard.spinY } : {}),
        isThrough: effectiveIsThrough,
        passStyle: effectivePassStyle,
        speed: effectiveSpeed,
        scatter,
        tier: effectiveTier,
        label,
        aimX: effectiveAimX,
        aimZ: effectiveAimZ,
        laneOpen: effectiveLaneOpen,
        mateSpace: aimSpace,
        forwardGain: bestCard.forwardGain,
        catchSuccessProb: bestCard.arrival.catchSuccessProb,
        passSafetyProb: bestCard.safety.passSafetyProb,
        incomingSideMarked: bestCard.arrival.incomingSideMarked,
        frontMarkedBeforeLine: bestCard.arrival.frontMarkedBeforeLine,
      };
    }
  }

  return best;
}

export function evaluateBestDribbleVector(
  p: PlayerEntity,
  enemies: readonly PlayerEntity[],
  players: readonly PlayerEntity[],
  half: 1 | 2,
  curBestLane: number,
  nearestEnemyDist: number,
  notes: LearningNotesStore,
  dribbleUnmarkedDist = 4.0
): DribbleVectorEval {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const goalYaw = Math.atan2(oppGoalX - p.x, 0 - p.z);
  const centerYaw = Math.atan2(0 - p.x, 0 - p.z);
  const nearBoundary = Math.abs(p.z) > HALF_W - 2.6 || Math.abs(p.x) > HALF_L - 2.6;
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected);
  const situation = classifyDribbleSituation(p, dir, nearestEnemyDist, curBestLane);
  const note = notes.getDribbleNote(situation.key);

  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK' && !e.isEjected);
  const offsets = [0, -0.34, 0.34, -0.70, 0.70, -1.08, 1.08, -1.48, 1.48, -1.92, 1.92, -2.38, 2.38, Math.PI];
  let best: DribbleVectorEval = {
    yaw: nearBoundary ? centerYaw : goalYaw,
    clearance: 0,
    score: -999,
    opensPassLane: false,
    bestFutureLane: curBestLane,
    dribbleStyle: nearBoundary ? 'ESCAPE_CHOP' : 'SPACE_ADVANCE',
    situation,
  };

  const clearanceScale = Math.max(2.0, dribbleUnmarkedDist * 0.95);
  const minPredictedDist = (qx: number, qz: number, tPred: number): number => {
    let bestD = 99;
    for (const e of enemies) {
      if (e.isEjected) continue;
      const ex = e.x + e.vx * tPred;
      const ez = e.z + e.vz * tPred;
      bestD = Math.min(bestD, dist2D(qx, qz, ex, ez));
    }
    return bestD;
  };

  // Detect whether running dead-straight toward goal collides with a nearby CB/MF in the front cone
  let straightFrontBlocked = false;
  {
    const gDirX = Math.sin(goalYaw);
    const gDirZ = Math.cos(goalYaw);
    for (const e of enemies) {
      if (e.isEjected || e.role === 'GK' || e.stumbleTimer > 0) continue;
      const dE = dist2D(p.x, p.z, e.x, e.z);
      if (dE < 4.5 && (e.x - p.x) * dir > -0.15) {
        const seg = pointToSegmentDist(e.x + e.vx * 0.2, e.z + e.vz * 0.2, p.x, p.z, p.x + gDirX * 2.6, p.z + gDirZ * 2.6);
        if (seg.dist < 1.38) {
          straightFrontBlocked = true;
          break;
        }
      }
    }
  }

  for (const off of offsets) {
    const testYaw = normalizeAngle(goalYaw + off);
    const dirX = Math.sin(testYaw);
    const dirZ = Math.cos(testYaw);
    const step1X = p.x + dirX * 0.75;
    const step1Z = p.z + dirZ * 0.75;
    const step2X = p.x + dirX * 1.45;
    const step2Z = p.z + dirZ * 1.45;
    const probeX = p.x + dirX * 2.20;
    const probeZ = p.z + dirZ * 2.20;
    if (
      Math.abs(step1X) > HALF_L - 1.15 ||
      Math.abs(step1Z) > HALF_W - 1.15 ||
      Math.abs(step2X) > HALF_L - 1.15 ||
      Math.abs(step2Z) > HALF_W - 1.15 ||
      Math.abs(probeX) > HALF_L - 1.15 ||
      Math.abs(probeZ) > HALF_W - 1.15
    ) {
      continue;
    }

    // Swept multi-checkpoint collision awareness + enemy velocity prediction (prevents blind head-down dribbling)
    const c1 = minPredictedDist(step1X, step1Z, 0.18);
    const c2 = minPredictedDist(step2X, step2Z, 0.30);
    const c3 = minPredictedDist(probeX, probeZ, 0.42);
    const clearance = Math.min(c1, c2, c3);

    let corridorBlockedPenalty = 0;
    for (const e of enemies) {
      if (e.isEjected || e.stumbleTimer > 0) continue;
      const seg = pointToSegmentDist(e.x + e.vx * 0.20, e.z + e.vz * 0.20, p.x, p.z, probeX, probeZ);
      if (seg.t > 0.04 && seg.t < 0.94 && seg.dist < 1.15) {
        corridorBlockedPenalty = Math.max(corridorBlockedPenalty, (1.15 - seg.dist) * 1.65);
      }
      const dNow = dist2D(p.x, p.z, e.x, e.z);
      if (dNow < 3.6) {
        const toStepDist = Math.max(0.1, dist2D(e.x, e.z, step2X, step2Z));
        const toStepX = (step2X - e.x) / toStepDist;
        const toStepZ = (step2Z - e.z) / toStepDist;
        const closingIntoPath = toStepX * e.vx + toStepZ * e.vz;
        if (closingIntoPath > 1.2 && c2 < 1.6) {
          corridorBlockedPenalty = Math.max(corridorBlockedPenalty, (1.6 - c2) * 0.85);
        }
      }
    }
    const hardCollisionPenalty = clearance < 1.18 ? (1.18 - clearance) * 2.1 : 0;

    let bestFutureLane = 0;
    for (const m of mates) {
      if (dist2D(probeX, probeZ, m.x, m.z) < 3.0) continue;
      bestFutureLane = Math.max(bestFutureLane, evaluatePassLane(probeX, probeZ, m.x, m.z, enemies));
    }

    // Evaluate future shooting quality at (probeX, probeZ): open shot lanes to posts, GK angle gap, and preferred-foot cut-in
    let futureShotBonus = 0;
    const probeGoalDist = dist2D(probeX, probeZ, oppGoalX, 0);
    if (probeX * dir > -2.5 && probeGoalDist < 19.5) {
      let bestShotLaneAtProbe = 0;
      let bestPostGapAtProbe = 0;
      const postTargets = [-GOAL_WIDTH * 0.34, 0, GOAL_WIDTH * 0.34];
      for (const gz of postTargets) {
        const shotLane = evaluatePassLane(probeX, probeZ, oppGoalX, gz, enemies);
        const gkRay = oppGK ? pointToSegmentDist(oppGK.x, oppGK.z, probeX, probeZ, oppGoalX, gz).dist : 2.6;
        const viewCos = Math.abs(oppGoalX - probeX) / Math.max(0.5, dist2D(probeX, probeZ, oppGoalX, gz));
        const combined = shotLane * 0.65 + clamp(gkRay / 2.2, 0, 1) * 0.35;
        if (combined > bestShotLaneAtProbe) {
          bestShotLaneAtProbe = combined;
          bestPostGapAtProbe = viewCos * shotLane;
        }
      }
      const footSidePrefZ = p.preferredFoot === 'right' ? 1 : -1;
      const cutInsideAlign =
        probeGoalDist < 16.5 && Math.abs(probeZ) > 0.8
          ? clamp(-Math.sign(probeZ) * footSidePrefZ * 0.08, -0.04, 0.08)
          : 0;
      futureShotBonus = bestShotLaneAtProbe * 0.24 + bestPostGapAtProbe * 0.12 + cutInsideAlign;
    }

    // Encourage non-linear evasion sidestep when running straight is contested by CB/MF
    const straightPenalty = straightFrontBlocked && Math.abs(off) < 0.22 ? 0.16 : 0;
    const evadeAngleBonus =
      straightFrontBlocked && Math.abs(off) >= 0.32 && Math.abs(off) <= 1.15 && clearance >= 1.45 ? 0.11 : 0;

    const seamGain = Math.max(0, bestFutureLane - curBestLane);
    const opensPassLane = bestFutureLane >= 0.64 && (curBestLane < 0.64 || Math.abs(off) > 0.35);

    let candidateStyle: DribbleStyle;
    const isCB = p.role === 'CB';
    if (nearBoundary || (Math.abs(off) >= 1.4 && nearestEnemyDist < 2.9) || (corridorBlockedPenalty > 0.2 && Math.abs(off) >= 0.65)) {
      candidateStyle = 'ESCAPE_CHOP';
    } else if (curBestLane < 0.62 && bestFutureLane >= 0.64) {
      candidateStyle = 'FIND_PASS_SEAM';
    } else if (
      Math.abs(off) <= 0.72 &&
      clearance >= 1.65 &&
      (!isCB || p.x * dir > 4.5) &&
      (p.x * dir > 2.0 ||
        dist2D(p.x, p.z, oppGoalX, 0) < 13.5 ||
        (nearestEnemyDist >= 2.3 && dist2D(p.x, p.z, oppGoalX, 0) < 22.0))
    ) {
      candidateStyle = 'ATTACK_BREAKTHROUGH';
    } else {
      candidateStyle = 'SPACE_ADVANCE';
    }

    let noteAdj = 0;
    if (note) {
      const emaShift =
        typeof note.emaSuccessRate === 'number'
          ? (note.emaSuccessRate - 0.5) * 0.08
          : 0;
      if (note.points > 0 && note.failStreak === 0) {
        noteAdj +=
          note.activeStyle === candidateStyle
            ? 0.15 + note.points * 0.055 + emaShift
            : note.avoidStyles.includes(candidateStyle)
              ? -0.06
              : Math.min(0.06, note.points * 0.015);
      } else if (note.failStreak > 0 || note.points <= 0) {
        if (note.activeStyle === candidateStyle) noteAdj += 0.06 + emaShift * 0.5;
        else if (note.avoidStyles.includes(candidateStyle)) noteAdj -= 0.28;
        else noteAdj -= 0.08;
      }
    }

    const edgeDistNow = Math.min(HALF_L - Math.abs(p.x), HALF_W - Math.abs(p.z));
    const edgeDistNext = Math.min(HALF_L - Math.abs(probeX), HALF_W - Math.abs(probeZ));
    const infieldBonus = edgeDistNow < 3.0 ? clamp((edgeDistNext - edgeDistNow) * 0.42, -0.85, 0.95) : 0;

    // Wing corridor fast-dribble incentive when centrally blocked or distant from goal with open wide lane for far-post cross
    const carrierDistToGoal = dist2D(p.x, p.z, oppGoalX, 0);
    const farSideCrossReady = mates.some(
      (m) => m.z * probeZ < -0.5 && (oppGoalX - m.x) * dir <= BOX_DEPTH + 5.5
    );
    const wingAdvanceBonus =
      !isCB &&
      carrierDistToGoal >= 10.5 &&
      (straightFrontBlocked || nearestEnemyDist < 3.4) &&
      Math.abs(probeZ) >= 3.0 &&
      Math.abs(probeZ) <= HALF_W - 1.35 &&
      dirX * dir >= 0.42 &&
      clearance >= 1.85
        ? 0.18 + (farSideCrossReady ? 0.10 : 0)
        : 0;

    const cbAdvanceTrim = isCB && p.x * dir > -2.5 ? 0.08 : nearBoundary ? 0.14 : 0.24;
    const goalProgress = clearance >= 1.35 ? Math.cos(off) * cbAdvanceTrim : Math.cos(off) * 0.06;
    const openCorridorBonus = clearance >= 2.25 ? clamp((clearance - 2.25) * 0.16, 0, 0.30) : 0;
    const vision = getVisionConfidence(p, probeX, probeZ);
    const score =
      clamp(clearance / clearanceScale, 0, 1) * 0.56 +
      bestFutureLane * 0.36 +
      seamGain * 0.42 +
      infieldBonus +
      goalProgress +
      openCorridorBonus +
      futureShotBonus +
      wingAdvanceBonus +
      evadeAngleBonus +
      vision * 0.1 +
      noteAdj -
      straightPenalty -
      corridorBlockedPenalty -
      hardCollisionPenalty;

    if (score > best.score) {
      best = {
        yaw: testYaw,
        clearance,
        score,
        opensPassLane,
        bestFutureLane,
        dribbleStyle: candidateStyle,
        situation,
      };
    }
  }
  return best;
}

export function rankDefensiveThreats(
  enemies: readonly PlayerEntity[],
  ownGoalX: number,
  dir: number
): PlayerEntity[] {
  return enemies
    .filter((e) => e.role !== 'GK' && !e.isEjected)
    .slice()
    .sort((a, c) => {
      const aFutDist = dist2D(a.x + a.vx * 0.35, a.z + a.vz * 0.35, ownGoalX, 0);
      const cFutDist = dist2D(c.x + c.vx * 0.35, c.z + c.vz * 0.35, ownGoalX, 0);
      const aGoalDist = Math.min(dist2D(a.x, a.z, ownGoalX, 0), aFutDist);
      const cGoalDist = Math.min(dist2D(c.x, c.z, ownGoalX, 0), cFutDist);
      const aFWBonus =
        (a.role === 'FW_L' || a.role === 'FW_R') && (a.x * dir <= 4.5 || a.vx * dir < -0.6)
          ? 2.6
          : 0;
      const cFWBonus =
        (c.role === 'FW_L' || c.role === 'FW_R') && (c.x * dir <= 4.5 || c.vx * dir < -0.6)
          ? 2.6
          : 0;
      const aRunIn = a.vx * dir < -1.1 && a.x * dir <= 7.0 ? 0.9 : 0;
      const cRunIn = c.vx * dir < -1.1 && c.x * dir <= 7.0 ? 0.9 : 0;
      return aGoalDist - aFWBonus - aRunIn - (cGoalDist - cFWBonus - cRunIn);
    });
}

export interface MFRecoveryCeilingInfo {
  cb: PlayerEntity | undefined;
  cbMark: PlayerEntity | undefined;
  remainingThreat: PlayerEntity | undefined;
  threats: PlayerEntity[];
  ownHalfOppsCount: number;
  mfDangerInOwnHalf: boolean;
  safeLeadOverFW: number;
  maxSupportProg: number;
  maxRecoveryRadius: number;
}

export function computeMFRecoveryCeiling(
  team: TeamId,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2,
  mfPlayer?: PlayerEntity
): MFRecoveryCeilingInfo {
  const dir = getTeamDir(team, half);
  const ownGoalX = -dir * HALF_L;
  const enemies = players.filter((e) => e.team !== team && e.role !== 'GK' && !e.isEjected);
  const cb = players.find((m) => m.team === team && m.role === 'CB' && !m.isEjected);
  const mf = mfPlayer ?? players.find((m) => m.team === team && m.role === 'MF' && !m.isEjected);
  const threats = rankDefensiveThreats(enemies, ownGoalX, dir);

  const cbHoldingLineOrEjected = !cb || Boolean(cb.hasGKCommand && cb.markingTargetId === null);
  const cbMarkedThreat =
    !cbHoldingLineOrEjected && cb.markingTargetId
      ? threats.find((t) => t.id === cb.markingTargetId)
      : undefined;
  const cbMark = cbHoldingLineOrEjected
    ? undefined
    : cbMarkedThreat &&
        threats[0] &&
        (cbMarkedThreat.id === threats[0].id ||
          dist2D(cbMarkedThreat.x, cbMarkedThreat.z, ownGoalX, 0) <=
            dist2D(threats[0].x, threats[0].z, ownGoalX, 0) + 2.5 ||
          dist2D(cb.x, cb.z, cbMarkedThreat.x, cbMarkedThreat.z) < dist2D(cb.x, cb.z, threats[0].x, threats[0].z))
      ? cbMarkedThreat
      : threats[0];

  const opposingFWs = threats.filter((t) => t.role === 'FW_L' || t.role === 'FW_R');
  const remainingThreat =
    opposingFWs.find((fw) => !cbMark || fw.id !== cbMark.id) ||
    threats.find((t) => !cbMark || t.id !== cbMark.id) ||
    threats[0];

  const ownHalfOpps = threats.filter((t) => t.x * dir <= 1.5);
  const poss = getTeamPossessionState(players, ball);
  const ownGKHolds = players.some((m) => m.team === team && m.role === 'GK' && ball.inGKHandsId === m.id);
  const teamHasBallNow = (team === 'home' ? poss.homeHasBall : poss.awayHasBall) || ownGKHolds;
  const mfDangerInOwnHalf =
    ownHalfOpps.length >= 2 ||
    Boolean(remainingThreat && remainingThreat.x * dir <= 1.5 && ownHalfOpps.length >= 1) ||
    (!teamHasBallNow && ball.x * dir < -2.0 && ownHalfOpps.length >= 1);

  const mfStamina = mf?.stamina ?? 80;
  const mfRecSpd = mfStamina < 32 ? 3.95 : mfStamina < 55 ? 4.35 : 4.65;
  const fwRunningBack = Boolean(remainingThreat && remainingThreat.vx * dir < -0.55);
  const transitionWindowSec = fwRunningBack ? 1.05 : 1.28;
  const turnDelaySec = 0.22;
  const safeLeadOverFW = clamp(mfRecSpd * (transitionWindowSec - turnDelaySec), 3.6, 5.8);

  let maxSupportProg = 9.2;
  if (remainingThreat) {
    const fwProjProg = (remainingThreat.x + remainingThreat.vx * 0.25) * dir;
    const rawMaxProg = fwProjProg + safeLeadOverFW;
    maxSupportProg = mfDangerInOwnHalf
      ? clamp(Math.min(rawMaxProg, fwProjProg + 3.2, 2.4), -10.5, 2.4)
      : clamp(rawMaxProg, -7.5, 9.2);
  }
  const maxRecoveryRadius = clamp(mfRecSpd * 1.48, 5.6, 7.4);

  return {
    cb,
    cbMark,
    remainingThreat,
    threats,
    ownHalfOppsCount: ownHalfOpps.length,
    mfDangerInOwnHalf,
    safeLeadOverFW,
    maxSupportProg,
    maxRecoveryRadius,
  };
}

function computeDiagonalGoalSideMark(
  tx: number,
  tz: number,
  ownGoalX: number,
  dir: number,
  behindGap: number,
  insideWidthCap = BOX_WIDTH * 0.49
): { x: number; z: number } {
  // Strictly behind threat toward own goal (-dir) AND slanted diagonally inward toward goal center (\ or /)
  const markX = tx - dir * behindGap;
  const inwardShift =
    Math.abs(tz) > 0.25 ? -Math.sign(tz) * clamp(Math.abs(tz) * 0.26, 0.42, 1.05) : 0;
  let markZ = tz + inwardShift;
  if ((tx - ownGoalX) * dir < 20.0) {
    markZ = clamp(markZ, -insideWidthCap, insideWidthCap);
  }
  return {
    x: markX,
    z: clamp(markZ, -HALF_W + 1.2, HALF_W - 1.2),
  };
}

function computePassLaneScreenSlot(
  ballX: number,
  ballZ: number,
  ux: number,
  uz: number,
  ownGoalX: number,
  dir: number,
  distFromThreat: number,
  goalSideWeight: number,
  insideWidthCap = BOX_WIDTH * 0.49
): { x: number; z: number } {
  const diag = computeDiagonalGoalSideMark(ux, uz, ownGoalX, dir, distFromThreat, insideWidthCap);
  const toBallX = ballX - ux;
  const toBallZ = ballZ - uz;
  const toBallLen = Math.hypot(toBallX, toBallZ);
  if (toBallLen < 1.1) return diag;

  const gx = ownGoalX - ux;
  const gz = 0 - uz;
  const gLen = Math.max(0.1, Math.hypot(gx, gz));
  const laneWeight = clamp(1 - goalSideWeight, 0.15, 0.85);
  const mixX = (toBallX / toBallLen) * laneWeight + (gx / gLen) * goalSideWeight;
  const mixZ = (toBallZ / toBallLen) * laneWeight + (gz / gLen) * goalSideWeight;
  const mixLen = Math.max(0.05, Math.hypot(mixX, mixZ));
  const sx = ux + (mixX / mixLen) * distFromThreat;
  let sz = uz + (mixZ / mixLen) * distFromThreat;
  if ((ux - ownGoalX) * dir < 18.5) {
    sz = clamp(sz, -insideWidthCap, insideWidthCap);
  }
  return {
    x: sx,
    z: clamp(sz, -HALF_W + 1.2, HALF_W - 1.2),
  };
}

export function computeCB1v2DelayTarget(
  tx: number,
  tz: number,
  ownGoalX: number,
  dir: number,
  cbQuarterMinFromOpp: number,
  footThreat: ReturnType<typeof evaluateEnemyBodyAndFootThreat> | null
): { x: number; z: number; stoppedAtBoxEdge: boolean } {
  const gx = ownGoalX - tx;
  const gz = 0 - tz;
  const gLen = Math.max(0.1, Math.hypot(gx, gz));
  const carrierDistFromOwn = (tx - ownGoalX) * dir;
  const boxHoldFromOwn = BOX_DEPTH - 0.15;
  const delayGap = clamp(0.88 + Math.max(0, carrierDistFromOwn - (BOX_DEPTH + 1.5)) * 0.08, 0.88, 1.38);
  const footShadeX = footThreat ? footThreat.strongFootShadeX * 0.70 : 0;
  const footShadeZ = footThreat ? footThreat.strongFootShadeZ * 0.70 : 0;

  if (carrierDistFromOwn > BOX_DEPTH + 0.25) {
    const rawX = tx + (gx / gLen) * delayGap + footShadeX;
    const rawFromOwn = (rawX - ownGoalX) * dir;
    const stoppedAtBoxEdge = rawFromOwn <= boxHoldFromOwn + 0.12;
    const targetX = clampFromOwn(dir, rawX, boxHoldFromOwn, cbQuarterMinFromOpp);
    const rayZ = tz * (boxHoldFromOwn / Math.max(BOX_DEPTH, carrierDistFromOwn));
    const targetZ = stoppedAtBoxEdge
      ? clamp(rayZ + (footThreat ? footThreat.strongFootShadeZ * 0.45 : 0), -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49)
      : clamp(tz + (gz / gLen) * delayGap + footShadeZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
    return { x: targetX, z: targetZ, stoppedAtBoxEdge };
  }

  // Carrier already inside penalty box: step up tight inside box to block shot
  const insideGap = 0.76;
  return {
    x: clampFromOwn(dir, tx + (gx / gLen) * insideGap + footShadeX, 2.0, cbQuarterMinFromOpp),
    z: clamp(tz + (gz / gLen) * insideGap + footShadeZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49),
    stoppedAtBoxEdge: false,
  };
}

export function getDefensiveMarkingTarget(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2,
  ballDeepOwnHalf: boolean,
  enemyControlsBallAtFeet = false
): { x: number; z: number; urgent: boolean; label: string; jockey?: boolean; faceTarget?: { x: number; z: number } } {
  const dir = getTeamDir(p.team, half);
  const ownGoalX = -dir * HALF_L;
  const enemies = players.filter((e) => e.team !== p.team && e.role !== 'GK' && !e.isEjected);
  const threats = rankDefensiveThreats(enemies, ownGoalX, dir);

  const block = computeTeamBlockContext(p.team, players, ball, half);

  if (p.role === 'CB') {
    const topThreat = threats[0];
    if (topThreat) {
      p.markingTargetId = topThreat.id;
    } else {
      p.markingTargetId = null;
    }
    const vis = topThreat ? getVisionConfidence(p, topThreat.x, topThreat.z) : 1;
    const spotted = !topThreat || vis > 0.25 || dist2D(p.x, p.z, topThreat.x, topThreat.z) < 4.5;
    const lead = spotted ? (enemyControlsBallAtFeet ? 0.16 : 0.22) : 0.06;
    const tx = topThreat ? topThreat.x + topThreat.vx * lead : ball.x;
    const tz = topThreat ? topThreat.z + topThreat.vz * lead : ball.z;

    // Check if MF has already dropped inside on 2nd attacker to unlock confident 1v2 CB engage
    const mf = players.find((m) => m.team === p.team && m.role === 'MF' && !m.isEjected);
    const secondThreat = topThreat ? threats.find((t) => t.id !== topThreat.id) : threats[1];
    const deepDangerThreats = threats.filter(
      (t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.0 || (t.x - ownGoalX) * dir < 16.5
    );
    const isCB1v2 = Boolean(
      topThreat &&
        secondThreat &&
        deepDangerThreats.length >= 2 &&
        (dist2D(secondThreat.x, secondThreat.z, ownGoalX, 0) < 17.5 ||
          (secondThreat.x - ownGoalX) * dir < 17.5)
    );
    const mfCoversSecond = Boolean(
      mf && secondThreat && dist2D(mf.x, mf.z, secondThreat.x, secondThreat.z) <= 2.95
    );
    const confidentEngage = Boolean(!isCB1v2 || mfCoversSecond);

    const footThreat = topThreat ? evaluateEnemyBodyAndFootThreat(topThreat, ownGoalX, dir) : null;
    const threatHasBall = Boolean(
      enemyControlsBallAtFeet && topThreat && dist2D(topThreat.x, topThreat.z, ball.x, ball.z) < 1.85
    );
    const carrierFacingGoalDanger = Boolean(threatHasBall && footThreat?.isFacingGoalDanger);

    // Back always turned toward own GK (face upfield toward attacker & ball lane)
    const backToGKFace = { x: p.x + dir * 4.5, z: tz * 0.55 + ball.z * 0.45 };

    const cbQuarterMinFromOpp = HALF_L * 1.5;
    if (!confidentEngage) {
      const slot1v2 = computeCB1v2DelayTarget(tx, tz, ownGoalX, dir, cbQuarterMinFromOpp, footThreat);
      return {
        x: slot1v2.x,
        z: slot1v2.z,
        urgent: dist2D(tx, tz, ownGoalX, 0) < 20.5,
        jockey: dist2D(p.x, p.z, tx, tz) < 2.2,
        faceTarget: backToGKFace,
        label: slot1v2.stoppedAtBoxEdge
          ? 'CB dừng vạch vòng cấm che góc sút đối thủ (1v2)'
          : 'CB vừa thủ vừa lùi áp sát che khoảng sút (1v2)',
      };
    }

    if (carrierFacingGoalDanger && footThreat) {
      // Attacker with ball faces our goal -> close in tightly & shade preferred foot strictly goal-side (never pulled to touchline)
      const gx = ownGoalX - tx;
      const gz = 0 - tz;
      const gLen = Math.max(0.1, Math.hypot(gx, gz));
      const engageGap = 0.62;
      const footShadeX = footThreat.strongFootShadeX * 0.75;
      const footShadeZ = footThreat.strongFootShadeZ * 0.75;
      return {
        x: clampFromOwn(dir, tx + (gx / gLen) * engageGap + footShadeX, 2.0, cbQuarterMinFromOpp),
        z: clamp(tz + (gz / gLen) * engageGap + footShadeZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49),
        urgent: dist2D(tx, tz, ownGoalX, 0) < 20.5,
        jockey: dist2D(p.x, p.z, tx, tz) < 1.9,
        faceTarget: backToGKFace,
        label:
          footThreat.strongFootOpenScore >= 0.45
            ? `CB áp sát chặt bịt chân ${footThreat.preferredFoot === 'left' ? 'trái' : 'phải'} hướng nhà`
            : 'CB áp sát chặt hướng gôn nhà tìm cơ hội tắc bóng',
      };
    }

    // Tight goal-side marking inside own 1/4 pitch (defending toward home goal, never drifting to touchline)
    const cushionGap = 0.78;
    const diagPos = computeDiagonalGoalSideMark(tx, tz, ownGoalX, dir, cushionGap);
    return {
      x: clampFromOwn(dir, diagPos.x, 2.0, cbQuarterMinFromOpp),
      z: clamp(diagPos.z, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49),
      urgent: dist2D(tx, tz, ownGoalX, 0) < 20.5,
      jockey: dist2D(p.x, p.z, tx, tz) < 2.2,
      faceTarget: backToGKFace,
      label: 'CB kèm sát hướng nhà (1/4 sân, lưng về GK)',
    };
  }

  if (p.role === 'MF') {
    const mfInfo = computeMFRecoveryCeiling(p.team, players, ball, half, p);
    const cb = mfInfo.cb;
    const cbMark = mfInfo.cbMark;
    const remainingThreat = mfInfo.remainingThreat;
    const deepDangerThreats = threats.filter(
      (t) => dist2D(t.x, t.z, ownGoalX, 0) < 17.0 || (t.x - ownGoalX) * dir < 16.5
    );
    const ownHalfOpps = threats.filter((t) => t.x * dir <= 1.5);
    const isCB1v2 = Boolean(
      cbMark &&
        remainingThreat &&
        deepDangerThreats.length >= 2 &&
        (dist2D(remainingThreat.x, remainingThreat.z, ownGoalX, 0) < 17.5 ||
          (remainingThreat.x - ownGoalX) * dir < 17.5)
    );

    if (isCB1v2 && remainingThreat) {
      p.markingTargetId = remainingThreat.id;
      const vis = getVisionConfidence(p, remainingThreat.x, remainingThreat.z);
      const spotted = vis > 0.25 || dist2D(p.x, p.z, remainingThreat.x, remainingThreat.z) < 4.5;
      const lead = spotted ? 0.18 : 0.04;
      const ux = remainingThreat.x + remainingThreat.vx * lead;
      const uz = remainingThreat.z + remainingThreat.vz * lead;
      // Blend tight inside goal-side cover with ball-to-FW pass-lane interception
      const remDiag = computePassLaneScreenSlot(ball.x, ball.z, ux, uz, ownGoalX, dir, 0.82, 0.68);
      const tx = clampFromOwn(dir, remDiag.x, 3.6, 12.5);
      let tz = remDiag.z;
      if (cb && dist2D(tx, tz, cb.x, cb.z) < 2.1) {
        const pushZ = tz >= cb.z ? 1 : -1;
        tz = clamp(cb.z + pushZ * 2.1, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
      }
      const mfGoalSideOfRunner = (p.x - ux) * dir <= 0.35;
      return {
        x: tx,
        z: tz,
        urgent: true,
        jockey: dist2D(p.x, p.z, ux, uz) < 2.5,
        faceTarget: mfGoalSideOfRunner ? { x: p.x + dir * 4.5, z: uz * 0.5 + ball.z * 0.5 } : { x: ux, z: uz },
        label: `MF hỗ trợ bên trong chéo gôn cắt đường chuyền #${remainingThreat.number} (1v2)`,
      };
    }

    const farPostSide =
      Math.abs(ball.z) > 0.35
        ? -Math.sign(ball.z)
        : cbMark && Math.abs(cbMark.z) > 0.35
          ? -Math.sign(cbMark.z)
          : -dir;
    const farPostX = clampFromOwn(dir, (ownGoalX + dir * 6.4) * 0.55 + block.mfLineX * 0.45, 4.5, 12.5);
    const farPostZ = clamp(farPostSide * 3.0 + block.shiftZ * 0.35, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);

    if (remainingThreat && (remainingThreat.x - ownGoalX) * dir < 27.5) {
      p.markingTargetId = remainingThreat.id;
      const vis = getVisionConfidence(p, remainingThreat.x, remainingThreat.z);
      const spotted = vis > 0.25 || dist2D(p.x, p.z, remainingThreat.x, remainingThreat.z) < 4.5;
      const lead = spotted ? (enemyControlsBallAtFeet ? 0.18 : 0.22) : 0.06;
      const ux = remainingThreat.x + remainingThreat.vx * lead;
      const uz = remainingThreat.z + remainingThreat.vz * lead;
      const threatInMidOrOwnHalf = (remainingThreat.x - ownGoalX) * dir < 20.5;
      const threatDeep = (ux - ownGoalX) * dir < 17.5;
      const ballAheadOfThreat = (ball.x - ux) * dir > 0.6;
      // Stand directly on ball -> FW passing lane when carrier looks to pass into remainingFW, keeping goal-side when threat is deep
      const laneWeight = threatDeep ? 0.64 : ballAheadOfThreat ? 0.38 : 0.54;
      const screenSlot = computePassLaneScreenSlot(
        ball.x,
        ball.z,
        ux,
        uz,
        ownGoalX,
        dir,
        threatDeep ? 0.86 : 0.98,
        laneWeight
      );
      const markX = clampFromOwn(dir, screenSlot.x, 4.4, 12.5);
      const markZ = screenSlot.z;
      let tx = threatDeep ? markX : threatInMidOrOwnHalf ? farPostX * 0.08 + markX * 0.92 : farPostX * 0.16 + markX * 0.84;
      let tz = threatDeep ? markZ : threatInMidOrOwnHalf ? farPostZ * 0.10 + markZ * 0.90 : farPostZ * 0.20 + markZ * 0.80;
      if (threatInMidOrOwnHalf) {
        if (cb && dist2D(tx, tz, cb.x, cb.z) < 2.15) {
          const pushZ = tz >= cb.z ? 1 : -1;
          tz = clamp(cb.z + pushZ * 2.15, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
        }
      } else if (cb && dist2D(tx, tz, cb.x, cb.z) < 4.3) {
        tx = clampFromOwn(dir, cb.x + dir * 4.3, 4.8, 12.5);
        tz = clamp(farPostZ, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
      }
      const mfGoalSideOfThreat = (p.x - ux) * dir <= 0.35;
      return {
        x: tx,
        z: tz,
        urgent: spotted && (ownHalfOpps.length >= 2 || ballDeepOwnHalf || threatInMidOrOwnHalf || dist2D(p.x, p.z, ux, uz) > 2.4),
        jockey: threatInMidOrOwnHalf && dist2D(p.x, p.z, ux, uz) < 2.5,
        faceTarget: mfGoalSideOfThreat ? { x: p.x + dir * 4.5, z: uz * 0.5 + ball.z * 0.5 } : { x: ux, z: uz },
        label: threatInMidOrOwnHalf
          ? `MF chặn đường chuyền & kèm #${remainingThreat.number}`
          : `MF kèm cột hai & chắn đường chuyền #${remainingThreat.number} (1v1)`,
      };
    }

    p.markingTargetId = null;
    let mx = clampFromOwn(dir, block.mfLineX * 0.65 + farPostX * 0.35, 5.2, 12.5);
    const mz = farPostZ;
    if (cb && dist2D(mx, mz, cb.x, cb.z) < 4.4) {
      mx = clampFromOwn(dir, cb.x + dir * 4.5, 5.2, 12.5);
    }
    return {
      x: mx,
      z: mz,
      urgent: ballDeepOwnHalf || ownHalfOpps.length >= 2,
      faceTarget: { x: p.x + dir * 4.5, z: ball.z },
      label: 'MF giữ khối tuyến giữa 1-1-2',
    };
  }

  // Forward defensive behavior (FW_L / FW_R)
  const mates = players.filter((m) => m.team === p.team && m.id !== p.id && m.role !== 'GK' && !m.isEjected);
  const pushApartFromMates = (xVal: number, zVal: number, minSep = 3.8): { x: number; z: number } => {
    let rx = xVal;
    let rz = zVal;
    for (const m of mates) {
      const dm = dist2D(rx, rz, m.x, m.z);
      if (dm < minSep && dm > 1e-4) {
        const push = minSep - dm;
        rx += ((rx - m.x) / dm) * push;
        rz += ((rz - m.z) / dm) * push;
      }
    }
    return {
      x: clamp(rx, -HALF_L + 2.6, HALF_L - 2.6),
      z: clamp(rz, -HALF_W + 1.4, HALF_W - 1.4),
    };
  };

  const partnerFW = mates.find((m) => m.role === 'FW_L' || m.role === 'FW_R');
  const cbMate = mates.find((m) => m.role === 'CB');
  const mfMate = mates.find((m) => m.role === 'MF');
  const oppsInOwnHalf = enemies.filter((e) => e.x * dir <= 0.5).length;
  const fwsSortedUpfield = [p, ...(partnerFW ? [partnerFW] : [])].sort((a, c) => {
    const diff = c.x * dir - a.x * dir;
    if (Math.abs(diff) > 0.25) return diff;
    return a.role === 'FW_R' ? -1 : 1;
  });
  const stayUpFW = fwsSortedUpfield[0];
  const isSupportFWDrop = oppsInOwnHalf >= 3 && stayUpFW && p.id !== stayUpFW.id;

  if (isSupportFWDrop) {
    const takenIds = new Set<string>();
    if (cbMate?.markingTargetId) takenIds.add(cbMate.markingTargetId);
    if (mfMate?.markingTargetId) takenIds.add(mfMate.markingTargetId);

    const markThreat =
      threats.find((t) => !takenIds.has(t.id) && t.x * dir <= 2.5) ||
      threats[2] ||
      threats[1] ||
      threats[0];
    if (markThreat) {
      p.markingTargetId = markThreat.id;
      const gx = ownGoalX - markThreat.x;
      const gz = 0 - markThreat.z;
      const gLen = Math.max(0.1, Math.hypot(gx, gz));
      const rawX = clampFromOwn(dir, markThreat.x + (gx / gLen) * 1.1, 4.8, 4.0);
      const rawZ = clamp(markThreat.z + (gz / gLen) * 1.1, -HALF_W + 1.4, HALF_W - 1.4);
      const spaced = pushApartFromMates(rawX, rawZ, 3.2);
      return {
        x: spaced.x,
        z: spaced.z,
        urgent: true,
        faceTarget: { x: markThreat.x, z: markThreat.z },
        label: `FW về hỗ trợ phòng ngự #${markThreat.number} (3 đối thủ bên sân nhà)`,
      };
    }
  }

  p.markingTargetId = null;
  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK');
  const oppGoalX = dir * HALF_L;
  const sidePref = (p.role === 'FW_L' ? -1 : 1) * dir;
  const partnerTargetX =
    partnerFW && partnerFW.intentTimer > 0 && partnerFW.intentX * dir >= 0.8
      ? partnerFW.intentX
      : partnerFW?.x ?? 0;
  const partnerTargetZ =
    partnerFW && partnerFW.intentTimer > 0 && partnerFW.intentX * dir >= 0.8
      ? partnerFW.intentZ
      : partnerFW?.z ?? 0;
  const highBaseX = clamp(dir * 3.5, -HALF_L + 3.0, HALF_L - 3.0);
  const deepHighX = clamp(oppGoalX - dir * 5.2, -HALF_L + 3.0, HALF_L - 3.0);
  const midHighX = clamp(oppGoalX - dir * 8.6, -HALF_L + 3.0, HALF_L - 3.0);
  const highCandidates = [
    { x: highBaseX, z: clamp(sidePref * 8.2, -HALF_W + 1.6, HALF_W - 1.6) },
    { x: highBaseX, z: clamp(sidePref * 5.8, -HALF_W + 1.8, HALF_W - 1.8) },
    { x: midHighX, z: clamp(sidePref * 8.6, -HALF_W + 1.6, HALF_W - 1.6) },
    { x: midHighX, z: clamp(sidePref * 5.6, -HALF_W + 1.8, HALF_W - 1.8) },
    { x: deepHighX, z: clamp(sidePref * 5.4, -HALF_W + 1.8, HALF_W - 1.8) },
    { x: clamp(dir * 2.0, -HALF_L + 3.0, HALF_L - 3.0), z: clamp(sidePref * 4.2, -HALF_W + 1.8, HALF_W - 1.8) },
    { x: midHighX, z: clamp(-sidePref * 5.8, -HALF_W + 1.8, HALF_W - 1.8) },
  ];

  let bestOutlet = highCandidates[0];
  let bestOutletScore = -999;
  for (const c of highCandidates) {
    if (c.x * dir < 1.0) continue;
    const space = minDistToPlayers(c.x, c.z, enemies);
    const lane = evaluatePassLane(ball.x, ball.z, c.x, c.z, enemies);
    const partnerSep = partnerFW ? dist2D(c.x, c.z, partnerTargetX, partnerTargetZ) : 7.0;
    const partnerPenalty = partnerFW && partnerSep < 5.2 ? -(5.2 - partnerSep) * 2.2 : 0;
    const roleWingBonus = Math.sign(c.z || 1) === sidePref ? 3.2 : -1.2;
    const oppSignBonus =
      partnerFW && Math.sign(c.z || 1) !== Math.sign(partnerTargetZ || -sidePref) ? 0.65 : 0;
    const gkPenalty = oppGK && dist2D(c.x, c.z, oppGK.x, oppGK.z) < 3.6 ? -2.8 : 0;
    const s = space * 1.25 + lane * 2.1 + roleWingBonus + oppSignBonus + partnerPenalty + gkPenalty;
    if (s > bestOutletScore) {
      bestOutletScore = s;
      bestOutlet = c;
    }
  }
  const spacedOutlet = pushApartFromMates(bestOutlet.x, bestOutlet.z, 3.8);
  spacedOutlet.x = clamp(
    dir === 1 ? Math.max(1.2, spacedOutlet.x) : Math.min(-1.2, spacedOutlet.x),
    -HALF_L + 2.8,
    HALF_L - 2.8
  );
  return {
    x: spacedOutlet.x,
    z: spacedOutlet.z,
    urgent: dist2D(p.x, p.z, spacedOutlet.x, spacedOutlet.z) > 3.5,
    faceTarget: { x: ball.x, z: ball.z },
    label:
      oppsInOwnHalf <= 2
        ? 'FW ở trên tìm khoảng trống (<=2 người sân nhà)'
        : 'FW ở trên chờ phản công (1v2/3)',
  };
}

export function findOpenAttackingPocket(
  p: PlayerEntity,
  players: readonly PlayerEntity[],
  ball: BallEntity,
  half: 1 | 2,
  fwDualRunSpread: number
): { x: number; z: number; label: string; runPattern?: OffballRunPattern; partnerId?: string } {
  const dir = getTeamDir(p.team, half);
  const oppGoalX = dir * HALF_L;
  const enemies = players.filter((e) => e.team !== p.team && e.role !== 'GK' && !e.isEjected);
  const oppGK = players.find((e) => e.team !== p.team && e.role === 'GK');

  const block = computeTeamBlockContext(p.team, players, ball, half);

  if (p.role === 'CB') {
    const gk = players.find((m) => m.team === p.team && m.role === 'GK');
    const mf = players.find((m) => m.team === p.team && m.role === 'MF' && !m.isEjected);
    const ownGoalX = -dir * HALF_L;
    const rankedThreats = rankDefensiveThreats(enemies, ownGoalX, dir);
    const ownHalfThreats = rankedThreats.filter((e) => e.x * dir <= 1.5);
    const topOwnHalfOpp = ownHalfThreats[0] || rankedThreats.find((e) => e.role === 'FW_L' || e.role === 'FW_R') || rankedThreats[0];

    // Strict CB Own-Half Man-Marking Lock:
    // Whenever ANY opponent is in own half (<= 1.5m buffer), CB ALWAYS marks/shadows them cleanly instead of drifting to pass lanes!
    if (topOwnHalfOpp && (ownHalfThreats.length > 0 || topOwnHalfOpp.x * dir <= 4.5)) {
      p.markingTargetId = topOwnHalfOpp.id;
    } else {
      p.markingTargetId = null;
    }

    const cbQuarterMinFromOpp = HALF_L * 1.5;
    // Off-ball CB defense: tight diagonal inside goal-side behind FW, locked to own 1/4 pitch (never sideline)
    if (ownHalfThreats.length > 0 && topOwnHalfOpp) {
      const tx = topOwnHalfOpp.x + topOwnHalfOpp.vx * 0.18;
      const tz = topOwnHalfOpp.z + topOwnHalfOpp.vz * 0.18;
      const diagMark = computeDiagonalGoalSideMark(tx, tz, ownGoalX, dir, 0.86);
      const anchorX = clampFromOwn(dir, diagMark.x, 3.0, cbQuarterMinFromOpp);
      let anchorZ = clamp(diagMark.z, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
      if (gk) {
        const sight = pointToSegmentDist(anchorX, anchorZ, gk.x, gk.z, ball.x, ball.z);
        if (sight.t > 0.08 && sight.t < 0.92 && sight.dist < 1.0) {
          const shiftSign = Math.abs(anchorZ) > 0.6 ? -Math.sign(anchorZ) : anchorZ >= ball.z ? 1 : -1;
          anchorZ = clamp(anchorZ + shiftSign * 0.95, -BOX_WIDTH * 0.49, BOX_WIDTH * 0.49);
        }
      }
      return {
        x: anchorX,
        z: anchorZ,
        label: `CB kèm sát hướng nhà (1/4 sân) #${topOwnHalfOpp.number}`,
      };
    }

    // No opponent inside own half: hold deep 1/4 pitch defensive cover block (<= 9m from own goal)
    const fwShadowX = topOwnHalfOpp
      ? clampFromOwn(dir, topOwnHalfOpp.x + topOwnHalfOpp.vx * 0.25 - dir * 1.2, 3.6, cbQuarterMinFromOpp)
      : block.cbLineX;
    const fwShadowZ = topOwnHalfOpp
      ? clamp((topOwnHalfOpp.z + topOwnHalfOpp.vz * 0.22) * 0.55 + block.shiftZ * 0.25, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46)
      : clamp(block.shiftZ * 0.75, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44);

    const cbCandidates = [
      { x: block.cbLineX, z: clamp(block.shiftZ * 0.55 + fwShadowZ * 0.35, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46) },
      { x: clampFromOwn(dir, Math.min(ball.x * dir - 7.5, fwShadowX * dir) * dir, 3.6, cbQuarterMinFromOpp), z: fwShadowZ },
      { x: fwShadowX, z: clamp(fwShadowZ + (ball.z >= 0 ? -1.2 : 1.2), -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46) },
      { x: clampFromOwn(dir, ball.x - dir * 8.2, 3.6, cbQuarterMinFromOpp), z: clamp(-ball.z * 0.25 + block.shiftZ * 0.40, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44) },
    ];
    let bestCB = cbCandidates[0];
    let bestCBScore = -999;
    for (const c0 of cbCandidates) {
      const cx = c0.x;
      let cz = c0.z;
      if (gk) {
        const sight = pointToSegmentDist(cx, cz, gk.x, gk.z, ball.x, ball.z);
        if (sight.t > 0.08 && sight.t < 0.92 && sight.dist < 1.2) {
          const shiftSign = Math.abs(cz - ball.z) < 0.05 ? dir : cz > ball.z ? 1 : -1;
          cz = clamp(cz + shiftSign * 1.5, -5.6, 5.6);
        }
      }
      const lane = evaluatePassLane(ball.x, ball.z, cx, cz, enemies);
      const space = minDistToPlayers(cx, cz, enemies);
      const mfDist = mf ? dist2D(cx, cz, mf.x, mf.z) : 7.0;
      const mfSepPenalty = mfDist < 4.4 ? -(4.4 - mfDist) * 1.4 : 0;
      const fwDist = topOwnHalfOpp ? dist2D(cx, cz, topOwnHalfOpp.x, topOwnHalfOpp.z) : 6.0;
      const fwCoverBonus = topOwnHalfOpp && topOwnHalfOpp.x * dir <= 4.5 ? clamp(1 - Math.abs(fwDist - 1.9) / 5.0, 0, 1) * 2.2 : 0;
      const blockCohesion =
        clamp(1 - Math.abs(cx - block.cbLineX) / 6.5, 0, 1) * 1.15 +
        clamp(1 - Math.abs(cz - block.shiftZ) / 7.0, 0, 1) * 0.55;
      const s = lane * 2.5 + space * 0.8 + fwCoverBonus + blockCohesion + mfSepPenalty;
      if (s > bestCBScore) {
        bestCBScore = s;
        bestCB = { x: cx, z: cz };
      }
    }
    return { x: bestCB.x, z: bestCB.z, label: 'CB giữ khối sân nhà & bọc lót dự phòng FW' };
  }

  if (p.role === 'MF') {
    const mfInfo = computeMFRecoveryCeiling(p.team, players, ball, half, p);
    const cb = mfInfo.cb;
    const secondThreat = mfInfo.remainingThreat;
    const mfDangerInOwnHalf = mfInfo.mfDangerInOwnHalf;
    const fws = players.filter((m) => m.team === p.team && !m.isEjected && (m.role === 'FW_L' || m.role === 'FW_R'));
    const ownGoalX = -dir * HALF_L;
    const poss = getTeamPossessionState(players, ball);
    const ownGKHolds = players.some((m) => m.team === p.team && m.role === 'GK' && ball.inGKHandsId === m.id);
    const teamHasBallNow = (p.team === 'home' ? poss.homeHasBall : poss.awayHasBall) || ownGKHolds;

    const oppsAheadOfBall = enemies.filter((e) => e.role !== 'GK' && (e.x - ball.x) * dir >= -1.2).length;
    const isFastCounterAttack = Boolean(
      teamHasBallNow &&
        !mfDangerInOwnHalf &&
        ball.x * dir > -2.5 &&
        (ball.vx * dir > 2.8 || (ball.x * dir > 1.8 && oppsAheadOfBall <= 2))
    );

    const mfMaxProg = mfInfo.maxSupportProg;
    const mfMaxFromOpp = Math.max(8.5, HALF_L - mfMaxProg);
    const mfOppSide = Math.abs(ball.z) < 0.05 ? -dir : ball.z > 0 ? -1 : 1;
    const cbLockedOwnHalf = Boolean(cb && cb.markingTargetId);
    const ballDeepBuildup = ball.x * dir <= -2.0;

    // During calm deep own-half buildup while unmarked opposing FW sits ahead in midfield, hold shoulder/pass-lane contact
    if (
      teamHasBallNow &&
      ballDeepBuildup &&
      !isFastCounterAttack &&
      !mfDangerInOwnHalf &&
      secondThreat &&
      secondThreat.x * dir <= 6.5 &&
      (secondThreat.x - ball.x) * dir > 3.0
    ) {
      const inwardSign = Math.abs(secondThreat.z) > 0.25 ? -Math.sign(secondThreat.z) : mfOppSide;
      const shoulderX = clampFromOwn(dir, secondThreat.x + dir * 0.10, 6.2, mfMaxFromOpp);
      let shoulderZ = clamp(secondThreat.z + inwardSign * 1.15, -BOX_WIDTH * 0.52, BOX_WIDTH * 0.52);
      if (cb && dist2D(shoulderX, shoulderZ, cb.x, cb.z) < 3.6) {
        shoulderZ = clamp(secondThreat.z + inwardSign * 1.45, -HALF_W + 1.4, HALF_W - 1.4);
      }
      p.markingTargetId = secondThreat.id;
      return {
        x: shoulderX,
        z: shoulderZ,
        label: `MF đứng ngang vai kèm #${secondThreat.number} khi đồng đội giữ bóng`,
      };
    }

    p.markingTargetId = secondThreat ? secondThreat.id : null;
    const safeSupportPush = teamHasBallNow && !mfDangerInOwnHalf;
    const beatPushX = mfDangerInOwnHalf
      ? clampFromOwn(dir, Math.min(ball.x * dir + 1.2, 1.5) * dir, 9.5, mfMaxFromOpp)
      : isFastCounterAttack && cbLockedOwnHalf
        ? clampFromOwn(dir, dir * Math.min(6.4, mfMaxProg), 9.5, mfMaxFromOpp)
        : clampFromOwn(dir, Math.max(block.mfLineX * dir, ball.x * dir - 1.4) * dir, 9.5, mfMaxFromOpp);

    const candidates = [
      { x: clampFromOwn(dir, block.mfLineX, 9.5, mfMaxFromOpp), z: clamp(block.shiftZ + mfOppSide * 1.9, -6.6, 6.6) },
      { x: beatPushX, z: clamp(block.shiftZ * 0.55 + mfOppSide * 2.4, -6.8, 6.8) },
      { x: clampFromOwn(dir, ball.x - dir * 2.0, 9.5, mfMaxFromOpp), z: clamp(-ball.z * 0.45 + block.shiftZ * 0.35, -6.6, 6.6) },
      { x: clampFromOwn(dir, ball.x + dir * 2.2, 9.5, mfMaxFromOpp), z: clamp(mfOppSide * 4.2 + block.shiftZ * 0.25, -7.2, 7.2) },
      { x: clampFromOwn(dir, oppGoalX - dir * 9.8, 9.5, mfMaxFromOpp), z: clamp(mfOppSide * 3.2, -6.5, 6.5) },
      { x: clampFromOwn(dir, ball.x + dir * 0.6, 9.5, mfMaxFromOpp), z: clamp(block.shiftZ, -4.5, 4.5) },
    ];
    if (secondThreat && secondThreat.x * dir <= 8.5) {
      const remScreen = computePassLaneScreenSlot(
        ball.x,
        ball.z,
        secondThreat.x,
        secondThreat.z,
        ownGoalX,
        dir,
        mfDangerInOwnHalf ? 1.15 : 1.35,
        0.48
      );
      candidates.push({
        x: clampFromOwn(dir, remScreen.x, 5.5, mfMaxFromOpp),
        z: remScreen.z,
      });
      if (safeSupportPush) {
        // High support triangle anchored within sprint recovery reach of secondThreat & screening ball->FW channel
        const highSupportX = clampFromOwn(
          dir,
          Math.min(Math.max(ball.x * dir - 0.8, secondThreat.x * dir + 2.4), mfMaxProg) * dir,
          7.5,
          mfMaxFromOpp
        );
        const laneZ = clamp(secondThreat.z * 0.55 + ball.z * 0.25, -6.2, 6.2);
        candidates.push({ x: highSupportX, z: laneZ });
      }
    }

    let best = candidates[0];
    let bestScore = -999;
    for (const c of candidates) {
      let effSpace = 9.0;
      let incomingSidePenalty = 0;
      const toBallDist = Math.max(0.25, dist2D(ball.x, ball.z, c.x, c.z));
      const toBallX = (ball.x - c.x) / toBallDist;
      const toBallZ = (ball.z - c.z) / toBallDist;
      for (const e of enemies) {
        if (e.role === 'GK' || e.isEjected) continue;
        const ed = dist2D(c.x, c.z, e.x, e.z);
        const closing = ed > 0.08 ? ((c.x - e.x) / ed) * e.vx + ((c.z - e.z) / ed) * e.vz : 0;
        effSpace = Math.min(effSpace, ed - Math.max(0, closing) * 0.32);
        const seg = pointToSegmentDist(e.x, e.z, ball.x, ball.z, c.x, c.z);
        const incomingDot = ed > 0.08 ? ((e.x - c.x) * toBallX + (e.z - c.z) * toBallZ) / ed : 1;
        if (safeSupportPush && seg.t >= 0.50 && seg.t <= 1.06 && seg.dist < 1.35) {
          incomingSidePenalty = Math.max(incomingSidePenalty, (1.35 - seg.dist) * 2.0);
        } else if (safeSupportPush && incomingDot > 0.30 && ed < 2.6 && seg.dist < 1.65) {
          incomingSidePenalty = Math.max(incomingSidePenalty, 1.15);
        }
      }
      const space = Math.min(minDistToPlayers(c.x, c.z, enemies), effSpace);
      const lane = evaluatePassLane(ball.x, ball.z, c.x, c.z, enemies);
      const cbDist = cb ? dist2D(c.x, c.z, cb.x, cb.z) : 8;
      const minCbSep = mfDangerInOwnHalf ? 2.4 : 4.5;
      const cbPenalty = cbDist < minCbSep ? -(minCbSep - cbDist) * 2.2 - 2.0 : cbDist > 12.2 ? -(cbDist - 12.2) * 0.45 : 0;
      let fwPenalty = 0;
      for (const fw of fws) {
        const fd = dist2D(c.x, c.z, fw.x, fw.z);
        if (fd < 3.4) fwPenalty -= (3.4 - fd) * 1.5;
      }
      const gkAvoid = oppGK && dist2D(c.x, c.z, oppGK.x, oppGK.z) < 4.0 ? -3.0 : 0;

      // Sprint recovery budget check against secondThreat ("tính kịp thời gian chạy lại kèm FW")
      const distToTrackedFW = secondThreat ? dist2D(c.x, c.z, secondThreat.x, secondThreat.z) : 0;
      const recoveryPenalty =
        secondThreat && distToTrackedFW > mfInfo.maxRecoveryRadius
          ? -(distToTrackedFW - mfInfo.maxRecoveryRadius) * (safeSupportPush ? 1.85 : 2.4)
          : 0;

      // Ball -> secondThreat counter/pass-lane interception bonus
      let passLaneScreenBonus = 0;
      if (secondThreat && dist2D(ball.x, ball.z, secondThreat.x, secondThreat.z) > 1.8) {
        const seg = pointToSegmentDist(c.x, c.z, ball.x, ball.z, secondThreat.x, secondThreat.z);
        if (seg.t >= 0.25 && seg.t <= 1.05 && seg.dist < 2.2) {
          passLaneScreenBonus = (1 - seg.dist / 2.2) * (mfDangerInOwnHalf ? 2.3 : 1.45);
        }
      }

      const screenBonus =
        secondThreat && secondThreat.x * dir <= 7.5 && distToTrackedFW < 4.2
          ? mfDangerInOwnHalf || !safeSupportPush
            ? 1.75 + clamp(1 - distToTrackedFW / 4.2, 0, 1) * 0.9
            : 0.75
          : 0;
      const attackSupportBonus =
        safeSupportPush && c.x * dir > 0.2 && c.x * dir <= mfMaxFromOpp && lane >= 0.52
          ? isFastCounterAttack
            ? 1.05
            : 0.92
          : 0;
      const blockCohesion =
        clamp(1 - Math.abs(c.x - block.mfLineX) / 6.5, 0, 1) * (mfDangerInOwnHalf ? 0.45 : 1.1) +
        clamp(1 - Math.abs(c.z - block.shiftZ) / 7.5, 0, 1) * 0.45;
      const s =
        space * 1.15 +
        lane * (mfDangerInOwnHalf ? 3.1 : isFastCounterAttack ? 4.2 : 3.5) +
        screenBonus +
        passLaneScreenBonus +
        attackSupportBonus +
        blockCohesion +
        cbPenalty +
        fwPenalty +
        recoveryPenalty +
        gkAvoid -
        incomingSidePenalty;
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    return {
      x: best.x,
      z: best.z,
      label: mfDangerInOwnHalf
        ? 'MF bọc tuyến giữa cảnh giác phản công 2 người sân nhà'
        : isFastCounterAttack
          ? 'MF dâng hỗ trợ phản công nhanh trong tầm lùi về'
          : safeSupportPush
            ? 'MF dâng hỗ trợ tấn công vừa tầm lùi kèm FW'
            : 'MF giữ tuyến giữa sẵn sàng thủ phụ sau lưng FW',
    };
  }

  // Forward (FW_L / FW_R) 5 Dynamic Off-Ball Running Patterns:
  // 1. WING_HUG (chạy chỗ biên), 2. WING_SPLIT (tách cánh biên), 3. DIAGONAL_BOX_CUT (chạy xéo vào vòng cấm),
  // 4. DUAL_RUN (chạy chỗ kép: DUAL_DECOY + DUAL_PENETRATE), 5. FAST_BREAK_PENETRATE (xâm nhập nhanh)
  const partner = players.find(
    (m) => m.team === p.team && !m.isEjected && (m.role === 'FW_L' || m.role === 'FW_R') && m.id !== p.id
  );
  const mfMate = players.find((m) => m.team === p.team && !m.isEjected && m.role === 'MF');
  const oppCB = enemies.find((e) => e.role === 'CB');
  const laneSign = (p.role === 'FW_L' ? -1 : 1) * dir;
  const fwOppSide = Math.abs(ball.z) < 0.05 ? -dir : ball.z > 0 ? -1 : 1;
  const spread = fwDualRunSpread * 0.8;
  const partnerNearBall = Boolean(
    partner && dist2D(partner.x, partner.z, ball.x, ball.z) < dist2D(p.x, p.z, ball.x, ball.z)
  );
  const partnerIntentZ =
    partner && partner.offballRun ? partner.offballRun.targetZ : partner?.z ?? 0;
  const partnerSignZ = partner ? (Math.abs(partnerIntentZ) > 0.4 ? Math.sign(partnerIntentZ) : -laneSign) : -laneSign;
  const gkExposedSide = oppGK
    ? Math.abs(oppGK.z) > 0.25
      ? -Math.sign(oppGK.z)
      : fwOppSide
    : fwOppSide;
  const farPostZ = clamp(
    gkExposedSide * clamp(spread * 0.62, 2.55, 3.75),
    -HALF_W + 1.8,
    HALF_W - 1.8
  );
  const oppHalfClampX = (rawX: number, maxNearGoal = 2.3) => {
    const minOppHalf = dir === 1 ? 1.0 : -HALF_L + maxNearGoal;
    const maxOppHalf = dir === 1 ? HALF_L - maxNearGoal : -1.0;
    return clamp(rawX, minOppHalf, maxOppHalf);
  };

  const oppCBDeepSpace = oppCB && oppCB.x * dir < HALF_L - 4.8 && oppCB.x * dir > -2.0;
  const oppCBTightOnPartner = Boolean(partner && oppCB && dist2D(partner.x, partner.z, oppCB.x, oppCB.z) < 2.8);
  const oppCBTightOnSelf = Boolean(oppCB && dist2D(p.x, p.z, oppCB.x, oppCB.z) < 2.8);

  const candidatePockets: Array<{
    x: number;
    z: number;
    pattern: OffballRunPattern;
    label: string;
    isFarPost?: boolean;
    isDualRun?: boolean;
  }> = [
    // Pattern 3: DIAGONAL_BOX_CUT — 35°–50° half-space diagonal sprint into far-post / box slot
    {
      x: oppHalfClampX(oppGoalX - dir * 3.85, 2.3),
      z: farPostZ,
      pattern: 'DIAGONAL_BOX_CUT',
      label: 'FW chạy xéo vào vòng cấm đón cột hai!',
      isFarPost: true,
    },
    {
      x: oppHalfClampX(oppGoalX - dir * 5.2, 2.5),
      z: clamp(gkExposedSide * clamp(spread * 0.78, 3.2, 4.6), -HALF_W + 1.8, HALF_W - 1.8),
      pattern: 'DIAGONAL_BOX_CUT',
      label: 'FW cắt xéo nách trung lộ vào vòng cấm!',
      isFarPost: true,
    },
    // Pattern 1: WING_HUG — wide sideline stretch to pull compact defense
    {
      x: oppHalfClampX(Math.max(1.5, ball.x * dir + 3.8) * dir, 3.2),
      z: clamp(laneSign * 8.9, -HALF_W + 1.4, HALF_W - 1.4),
      pattern: 'WING_HUG',
      label: 'FW chạy chỗ bám biên kéo giãn đội hình!',
    },
    // Pattern 2: WING_SPLIT — lock opposite flank away from partner FW
    {
      x: oppHalfClampX(Math.max(0, ball.x * dir) * dir + dir * 5.0, 2.8),
      z: clamp(-partnerSignZ * Math.max(6.4, spread * 1.15), -HALF_W + 1.5, HALF_W - 1.5),
      pattern: 'WING_SPLIT',
      label: 'FW tách cánh biên đối diện tránh chồng làn!',
      isDualRun: true,
    },
    // Pattern 4: DUAL_RUN — decoy short pull + penetrate vacated blindside channel
    ...(oppCBTightOnSelf && oppCB
      ? [
          {
            x: oppHalfClampX(oppCB.x - dir * 2.2, 3.6),
            z: clamp(laneSign * 4.8, -HALF_W + 1.8, HALF_W - 1.8),
            pattern: 'DUAL_DECOY' as OffballRunPattern,
            label: 'FW chạy chỗ kép (nhử kéo CB mở khe cho đồng đội)!',
            isDualRun: true,
          },
        ]
      : []),
    ...(oppCB
      ? [
          {
            x: oppHalfClampX(oppCB.x + dir * 2.65, 2.4),
            z: clamp(-partnerSignZ * 4.4, -HALF_W + 1.8, HALF_W - 1.8),
            pattern: 'DUAL_PENETRATE' as OffballRunPattern,
            label: 'FW chạy chỗ kép xuyên nách sau lưng CB!',
            isDualRun: true,
          },
        ]
      : []),
    // Pattern 5: FAST_BREAK_PENETRATE — rapid blindside vertical sprint behind opp CB
    ...(oppCBDeepSpace && oppCB
      ? [
          {
            x: oppHalfClampX(oppCB.x + dir * 3.4, 2.4),
            z: clamp((Math.abs(p.z) > 1.0 ? Math.sign(p.z) : -partnerSignZ) * 3.6, -HALF_W + 1.8, HALF_W - 1.8),
            pattern: 'FAST_BREAK_PENETRATE' as OffballRunPattern,
            label: 'FW xâm nhập nhanh sau lưng hàng thủ!',
            isDualRun: true,
          },
        ]
      : []),
    // Relief / check-to-ball channels in opp half
    {
      x: oppHalfClampX(ball.x + dir * 5.2, 3.0),
      z: clamp(fwOppSide * 5.4, -HALF_W + 1.8, HALF_W - 1.8),
      pattern: 'WING_SPLIT',
      label: 'FW tách cánh mở góc chuyền!',
    },
    {
      x: oppHalfClampX(oppGoalX - dir * 9.2, 4.0),
      z: clamp(laneSign * 8.4, -HALF_W + 1.4, HALF_W - 1.4),
      pattern: 'WING_HUG',
      label: 'FW bám biên thoáng chờ mở cánh!',
    },
  ];

  // Dynamic peel-off pockets when FW is tightly marked or shadowed on ball-incoming side
  let nearestMarkerOnSelf: PlayerEntity | undefined;
  let nearestMarkerDistSelf = 99;
  for (const e of enemies) {
    if (e.role === 'GK' || e.isEjected) continue;
    const d = dist2D(p.x, p.z, e.x, e.z);
    if (d < nearestMarkerDistSelf) {
      nearestMarkerDistSelf = d;
      nearestMarkerOnSelf = e;
    }
  }
  if (nearestMarkerOnSelf && nearestMarkerDistSelf < 3.4) {
    const awayX = p.x - nearestMarkerOnSelf.x;
    const awayZ = p.z - nearestMarkerOnSelf.z;
    const awayLen = Math.max(0.2, Math.hypot(awayX, awayZ));
    const peelSign = Math.abs(awayZ) > 0.35 ? Math.sign(awayZ) : -partnerSignZ;
    candidatePockets.push({
      x: oppHalfClampX(p.x + (awayX / awayLen) * 2.4 - dir * 1.1, 3.0),
      z: clamp(p.z + peelSign * 3.8, -HALF_W + 1.5, HALF_W - 1.5),
      pattern: 'WING_SPLIT',
      label: 'FW thoát người kèm lùi chéo mở góc nhận banh!',
    });
    candidatePockets.push({
      x: oppHalfClampX(p.x + dir * 2.8, 2.4),
      z: clamp(p.z - Math.sign(nearestMarkerOnSelf.z - p.z || -peelSign) * 3.4, -HALF_W + 1.5, HALF_W - 1.5),
      pattern: 'FAST_BREAK_PENETRATE',
      label: 'FW lách thoát lưng hậu vệ mở khe chuyền!',
      isDualRun: true,
    });
  }

  const openPostZ = gkExposedSide * GOAL_WIDTH * 0.38;
  let bestPocket = candidatePockets[0];
  let bestScore = -999;
  for (const c of candidatePockets) {
    let effSpace = 9.0;
    let incomingSidePenalty = 0;
    const ballToCDist = Math.max(0.25, dist2D(ball.x, ball.z, c.x, c.z));
    const toBallX = (ball.x - c.x) / ballToCDist;
    const toBallZ = (ball.z - c.z) / ballToCDist;

    for (const e of enemies) {
      if (e.role === 'GK' || e.isEjected) continue;
      const ed = dist2D(c.x, c.z, e.x, e.z);
      const closing = ed > 0.08 ? ((c.x - e.x) / ed) * e.vx + ((c.z - e.z) / ed) * e.vz : 0;
      effSpace = Math.min(effSpace, ed - Math.max(0, closing) * 0.32);
      const seg = pointToSegmentDist(e.x, e.z, ball.x, ball.z, c.x, c.z);
      const incomingDot = ed > 0.08 ? ((e.x - c.x) * toBallX + (e.z - c.z) * toBallZ) / ed : 1;
      if (seg.t >= 0.50 && seg.t <= 1.06 && seg.dist < 1.38) {
        incomingSidePenalty = Math.max(incomingSidePenalty, (1.38 - seg.dist) * 2.45);
      } else if (incomingDot > 0.30 && ed < 2.65 && seg.dist < 1.68) {
        incomingSidePenalty = Math.max(incomingSidePenalty, 1.45);
      }
    }

    const staticSpace = minDistToPlayers(c.x, c.z, enemies);
    const space = Math.min(staticSpace, effSpace);
    const lane = evaluatePassLane(ball.x, ball.z, c.x, c.z, enemies);
    const goalDist = dist2D(c.x, c.z, oppGoalX, 0);
    const partnerDist = partner ? dist2D(c.x, c.z, partner.x, partner.z) : 8.0;
    const partnerSep = partner ? clamp(partnerDist / 5.2, 0, 1) : 1;
    const antiBunchPenalty = partner && partnerDist < 3.8 ? -(3.8 - partnerDist) * 2.0 : 0;
    const sameFlankSplitPenalty =
      partner && Math.sign(c.z || 1) === partnerSignZ && Math.abs(c.z - partnerIntentZ) < 3.4 ? -1.45 : 0;
    const tightMarkerPenalty = space < 2.6 ? -(2.6 - space) * 2.25 : 0;
    const mfDist = mfMate ? dist2D(c.x, c.z, mfMate.x, mfMate.z) : 8.0;
    const mfAntiBunch = mfMate && mfDist < 3.4 ? -(3.4 - mfDist) * 1.35 : 0;
    const ballBunchPenalty = ballToCDist < 3.4 ? -(3.4 - ballToCDist) * 1.45 : 0;

    let gkAvoidPenalty = 0;
    let gkUnreachableBonus = 0;
    if (oppGK) {
      const gkDist = dist2D(c.x, c.z, oppGK.x, oppGK.z);
      if (gkDist < 3.6) {
        gkAvoidPenalty -= (3.6 - gkDist) * 2.5 + (gkDist < 2.5 ? 2.5 : 0);
      }
      if ((oppGoalX - c.x) * dir > 0.8 && Math.abs(c.z - oppGK.z) < 1.55 && gkDist < 6.8) {
        gkAvoidPenalty -= (1.55 - Math.abs(c.z - oppGK.z)) * 2.2;
      }
      const gkOnShotLine = pointToSegmentDist(oppGK.x, oppGK.z, c.x, c.z, oppGoalX, openPostZ).dist;
      if (gkOnShotLine < 1.15) {
        gkAvoidPenalty -= (1.15 - gkOnShotLine) * 1.6;
      }
      const shotFlightT = dist2D(c.x, c.z, oppGoalX, openPostZ) / 18.0;
      const gkTravelT = Math.max(0, (dist2D(oppGK.x, oppGK.z, oppGoalX, openPostZ) - 0.72) / 4.25);
      if (gkTravelT > shotFlightT) {
        gkUnreachableBonus = clamp((gkTravelT - shotFlightT) * 2.2, 0, 1.45);
      }
    }

    const dualBonus = partner
      ? partnerNearBall
        ? ((c.x - ball.x) * dir > 2.8 && Math.sign(c.z || 1) !== Math.sign(partner.z || 1) ? 1.45 : 0)
        : Math.sign(c.z || 1) !== Math.sign(partner.z || 1) && lane >= 0.58
          ? 1.15
          : 0
      : 0;
    const farPostAttackBonus =
      c.isFarPost &&
      (ball.x * dir > -2.5 || partnerNearBall) &&
      lane >= 0.45 &&
      space >= 1.6
        ? 1.25
        : 0;
    const patternFitBonus =
      c.pattern === 'DUAL_PENETRATE' && oppCBTightOnPartner && lane >= 0.50
        ? 1.35
        : c.pattern === 'FAST_BREAK_PENETRATE' && ball.x * dir < 2.5 && space >= 2.8 && lane >= 0.54
          ? 1.25
          : c.pattern === 'WING_HUG' && minDistToPlayers(p.x, p.z, enemies) < 2.6 && space >= 3.6
            ? 0.95
            : c.pattern === 'WING_SPLIT' && Math.sign(c.z || 1) !== partnerSignZ
              ? 0.75
              : 0;
    const openSpaceBonus = space >= 3.2 && lane >= 0.62 ? 1.2 : 0;
    const blockFwCohesion = clamp(1 - Math.abs(c.x - block.fwLineX) / 8.0, 0, 1) * 0.55;
    const moveAwayFromCurrent = clamp(dist2D(p.x, p.z, c.x, c.z) / 4.0, 0.2, 1.0) * 0.35;
    const score =
      space * 1.28 +
      lane * 4.55 +
      clamp(1 - goalDist / 22, 0, 1) * 1.85 +
      partnerSep * 1.7 +
      dualBonus +
      farPostAttackBonus +
      patternFitBonus +
      openSpaceBonus +
      gkUnreachableBonus +
      blockFwCohesion +
      moveAwayFromCurrent +
      antiBunchPenalty +
      sameFlankSplitPenalty +
      tightMarkerPenalty +
      mfAntiBunch +
      ballBunchPenalty +
      incomingSidePenalty * -1 +
      gkAvoidPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestPocket = c;
    }
  }

  return {
    x: bestPocket.x,
    z: bestPocket.z,
    label: bestPocket.label,
    runPattern: bestPocket.pattern,
    ...(partner ? { partnerId: partner.id } : {}),
  };
}
