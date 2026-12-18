import {
  AIDribbleNote,
  AIPassNote,
  AIShotNote,
  BallEntity,
  BookGameConfig,
  GKSkillCategory,
  GKSkillNote,
  HeaderMode,
  LiveMatchSnapshot,
  MatchHUDState,
  MatchPhase,
  PassStyle,
  PassTelemetry,
  PlayerEntity,
  PreferredFoot,
  RefereeState,
  ShotPowerTier,
  ShotStyle,
  ShotTelemetry,
  TacticalRecommendation,
  TacticalRole,
  TeamId,
  TeamTacticalSummary,
  TeamTacticalTelemetry,
} from '../types/game';
import { BOX_DEPTH, BOX_WIDTH, GOAL_WIDTH, HALF_L, HALF_W } from '../config/pitchDimensions';
import {
  PASS_STYLE_LABELS,
  SHOT_STYLE_LABELS,
  createEmptyTeamTelemetry,
  generatePostMatchTacticalAdvice,
  summarizeTeamTelemetry,
} from '../config/bookGameDefaults';
import {
  clamp,
  dist2D,
  getTeamDir,
  moveAngleToward,
  normalizeAngle,
} from './mathUtils';
import {
  buildLiveMatchSnapshot,
  createInitialBall,
  createInitialReferee,
  spawnRosterPlayers,
  validateAndRestoreSnapshot,
} from './MatchSnapshot';
import { LearningNotesStore, classifyShotSituation } from './LearningNotesStore';
import { AIR_DRAG_RATE, applyPlayerGravity, computeBallisticLoftPass, stepBallPhysics } from './BallPhysics';
import {
  pickSetPieceTakerAndWall,
  positionPlayersForSetPiece,
  resetPlayersForKickoff,
  updateGoalCelebration,
  updateRefereePosition,
} from './RefereeSystem';
import {
  ShotHeightZone,
  ShotPostZone,
  computeCalibratedPassSpeed,
  evaluatePassArrivalAndIntercept,
  evaluatePassLane,
  evaluatePassSafetyAndContext,
  evaluateShotChance,
  findBestPassTarget,
  getTeamPossessionState,
  selectTeamPressers,
} from './TacticalEvaluation';
import { minDistToPlayers } from './mathUtils';
import {
  GKHooks,
  classifyGKShotCategory,
  findSafeGKDistributionPlan,
  tryGKSaveOrParry,
  updateGoalkeeperAI,
} from './GoalkeeperAI';
import {
  OutfieldHooks,
  OutfieldRuntimeState,
  applyPlayerSeparation,
  handleActiveActionTimer,
  updateOutfieldAI,
} from './OutfieldAI';
import { SoundEngine } from './SoundEngine';
import { SeededRandom } from './SeededRandom';

export interface TeamNotesConfig {
  shotNotes?: AIShotNote[];
  onShotNotesChange?: (notes: AIShotNote[]) => void;
  passNotes?: AIPassNote[];
  onPassNotesChange?: (notes: AIPassNote[]) => void;
  dribbleNotes?: AIDribbleNote[];
  onDribbleNotesChange?: (notes: AIDribbleNote[]) => void;
  gkNotes?: GKSkillNote[];
  onGKNotesChange?: (notes: GKSkillNote[]) => void;
}

export interface TeamNotesBindings {
  home?: TeamNotesConfig;
  away?: TeamNotesConfig;
}

export interface ThrowInPlan {
  receiver: PlayerEntity | null;
  aimX: number;
  aimZ: number;
  speed: number;
  vy: number;
  isLoft: boolean;
  isEarlyOpen: boolean;
  isCornerArea: boolean;
  passStyle?: PassStyle;
  passSafetyProb?: number;
  catchSuccessProb?: number;
  frontMarkedBeforeLine?: boolean;
  reason: string;
}

export function evaluateThrowInPlan(
  taker: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  config: BookGameConfig,
  ballStartY = 0.13,
  forceFallback = false
): ThrowInPlan {
  const dir = getTeamDir(taker.team, half);
  const enemies = players.filter((e) => e.team !== taker.team && e.role !== 'GK' && !e.isEjected);
  const allEnemies = players.filter((e) => e.team !== taker.team && !e.isEjected);
  const isCornerArea = dir * taker.x >= HALF_L - 8.5;
  const takerEnemyDist = minDistToPlayers(taker.x, taker.z, enemies);
  const gravity = config.physics?.gravity ?? 22.0;

  const candidates = players
    .filter((m) => m.team === taker.team && m.id !== taker.id && !m.isEjected)
    .map((m) => {
      const leadSec = m.role === 'GK' ? 0 : 0.22;
      const aimX = clamp(m.x + m.vx * leadSec, -HALF_L + 1.4, HALF_L - 1.4);
      const aimZ = clamp(m.z + m.vz * leadSec, -HALF_W + 1.4, HALF_W - 1.4);
      const d = Math.max(2.0, dist2D(taker.x, taker.z, aimX, aimZ));
      const laneOpen = evaluatePassLane(taker.x, taker.z, aimX, aimZ, enemies);
      const mateSpace = minDistToPlayers(m.x, m.z, allEnemies);
      const goalProb =
        m.role === 'GK' ? 0 : evaluateShotChance(m, players, half, config.gkAI.handReachMeters).goalProb;
      const forwardGain = dir * (aimX - taker.x);

      // Card A: Ground delivery calibrated to carrier & receiver zone
      const groundStyle: PassStyle =
        m.role === 'GK' || (forwardGain < -2.0 && (takerEnemyDist < 3.4 || mateSpace > 3.2))
          ? 'BACK_SHIELD_PASS'
          : forwardGain >= 3.0 && mateSpace >= 2.6 && laneOpen >= 0.62
            ? 'THROUGH_GROUND'
            : d < 7.8
              ? 'SHORT_SAFE'
              : d <= 13.0
                ? 'MEDIUM_RELAY'
                : 'LONG_DIRECT';
      const groundSpeed = computeCalibratedPassSpeed(
        config.physics.turfFriction,
        d,
        false,
        laneOpen,
        mateSpace,
        takerEnemyDist,
        groundStyle === 'THROUGH_GROUND',
        config.physics
      ).speed;
      const groundArrival = evaluatePassArrivalAndIntercept(
        taker,
        m,
        allEnemies,
        aimX,
        aimZ,
        groundSpeed,
        false,
        ballStartY,
        gravity,
        groundStyle === 'THROUGH_GROUND'
      );
      const groundSafety = evaluatePassSafetyAndContext(
        taker,
        m,
        players,
        half,
        aimX,
        aimZ,
        groundArrival,
        takerEnemyDist
      );

      let useLoft = false;
      let chosenStyle: PassStyle = groundStyle;
      let chosenSpeed = groundSpeed;
      let chosenVy = 0.35;
      let chosenArrival = groundArrival;
      let chosenSafety = groundSafety;

      const groundBlocked =
        laneOpen < 0.58 ||
        groundArrival.frontBlockerClose ||
        groundArrival.frontMarkedBeforeLine ||
        groundArrival.incomingSideMarked ||
        groundArrival.minInterceptMargin < 0.12 ||
        groundArrival.enemyWinsLandingRace;

      if (m.role === 'GK') {
        const gkNear = d < 10.5 && !groundBlocked;
        if (gkNear) {
          useLoft = false;
          chosenStyle = 'BACK_SHIELD_PASS';
          chosenSpeed = Math.max(groundSpeed, config.physics.highPassSpeed * 0.86);
          chosenVy = 0.25;
        } else {
          const gkLoft = computeBallisticLoftPass(gravity, ballStartY, d, false, 2.35);
          useLoft = true;
          chosenStyle = 'LONG_DIRECT';
          chosenSpeed = gkLoft.speed;
          chosenVy = gkLoft.vy;
        }
        chosenArrival = evaluatePassArrivalAndIntercept(
          taker,
          m,
          allEnemies,
          aimX,
          aimZ,
          chosenSpeed,
          useLoft,
          ballStartY,
          gravity,
          false
        );
        chosenSafety = evaluatePassSafetyAndContext(
          taker,
          m,
          players,
          half,
          aimX,
          aimZ,
          chosenArrival,
          takerEnemyDist
        );
      } else if (groundBlocked && d >= 4.0) {
        // Only loft when ground passing lane is blocked by opponents
        const intoBoxHeader =
          (dir * HALF_L - aimX) * dir <= BOX_DEPTH + 2.0 && Math.abs(aimZ) <= BOX_WIDTH * 0.58;
        const loft = computeBallisticLoftPass(
          gravity,
          ballStartY,
          d,
          !intoBoxHeader && forwardGain >= 2.5,
          intoBoxHeader ? 2.45 : 2.35
        );
        const loftArrival = evaluatePassArrivalAndIntercept(
          taker,
          m,
          allEnemies,
          aimX,
          aimZ,
          loft.speed,
          true,
          ballStartY,
          gravity,
          !intoBoxHeader && forwardGain >= 2.5
        );
        const loftSafety = evaluatePassSafetyAndContext(
          taker,
          m,
          players,
          half,
          aimX,
          aimZ,
          loftArrival,
          takerEnemyDist
        );
        if (!loftArrival.frontBlockerClose && loftArrival.catchSuccessProb >= (intoBoxHeader ? 0.24 : 0.42)) {
          useLoft = true;
          chosenStyle = intoBoxHeader || forwardGain >= 2.5 ? 'THROUGH_LOB' : 'LONG_DIRECT';
          chosenSpeed = loft.speed;
          chosenVy = loft.vy;
          chosenArrival = loftArrival;
          chosenSafety = loftSafety;
        }
      }

      const intoBoxHeaderReady =
        m.role !== 'GK' &&
        useLoft &&
        (dir * HALF_L - aimX) * dir <= BOX_DEPTH + 2.0 &&
        Math.abs(aimZ) <= BOX_WIDTH * 0.58 &&
        chosenArrival.catchSuccessProb >= (isCornerArea ? 0.26 : 0.42) &&
        (!chosenArrival.enemyWinsLandingRace || isCornerArea);

      const isOpenOutfield =
        m.role !== 'GK' &&
        !groundBlocked &&
        mateSpace >= 2.35 &&
        !chosenArrival.frontBlockerClose &&
        !chosenArrival.enemyWinsLandingRace &&
        !chosenArrival.frontMarkedBeforeLine &&
        !chosenArrival.incomingSideMarked &&
        chosenArrival.catchSuccessProb >= 0.56 &&
        chosenSafety.passSafetyProb >= 0.50 &&
        laneOpen >= 0.58;

      return {
        m,
        aimX,
        aimZ,
        d,
        laneOpen,
        mateSpace,
        goalProb,
        forwardGain,
        groundBlocked,
        intoBoxHeaderReady,
        needsLoft: useLoft,
        passStyle: chosenStyle,
        speed: chosenSpeed,
        vy: chosenVy,
        arrival: chosenArrival,
        safety: chosenSafety,
        isOpenOutfield,
      };
    });

  const openOutfield = candidates.filter((c) => c.isOpenOutfield);
  if (!forceFallback && openOutfield.length > 0) {
    openOutfield.sort((a, b) => {
      const scoreB =
        b.arrival.catchSuccessProb * 1.65 +
        b.safety.passSafetyProb * 1.55 +
        b.goalProb * 0.85 +
        b.safety.outletScore * 0.35 +
        b.forwardGain * 0.04;
      const scoreA =
        a.arrival.catchSuccessProb * 1.65 +
        a.safety.passSafetyProb * 1.55 +
        a.goalProb * 0.85 +
        a.safety.outletScore * 0.35 +
        a.forwardGain * 0.04;
      return scoreB - scoreA;
    });
    const chosen = openOutfield[0];
    const safetyPct = Math.round(chosen.safety.passSafetyProb * 100);
    const successPct = Math.round(chosen.arrival.catchSuccessProb * 100);
    return {
      receiver: chosen.m,
      aimX: chosen.aimX,
      aimZ: chosen.aimZ,
      speed: chosen.speed,
      vy: chosen.vy,
      isLoft: chosen.needsLoft,
      isEarlyOpen: true,
      isCornerArea,
      passStyle: chosen.passStyle,
      passSafetyProb: chosen.safety.passSafetyProb,
      catchSuccessProb: chosen.arrival.catchSuccessProb,
      frontMarkedBeforeLine: chosen.arrival.frontMarkedBeforeLine,
      reason: `Đá biên ngay (${PASS_STYLE_LABELS[chosen.passStyle]} · An toàn ${safetyPct}% · Nhận ${successPct}%)`,
    };
  }

  if (!forceFallback || candidates.length === 0) {
    return {
      receiver: null,
      aimX: taker.x,
      aimZ: taker.z,
      speed: 8.5,
      vy: 0.35,
      isLoft: false,
      isEarlyOpen: false,
      isCornerArea,
      reason: 'Đang quan sát tìm đồng đội thoáng...',
    };
  }

  // When ground lanes are blocked: prioritize box header recognition if favorable, else safest lofted teammate or GK
  const boxHeaderCandidates = candidates.filter((c) => c.intoBoxHeaderReady);
  if (boxHeaderCandidates.length > 0) {
    boxHeaderCandidates.sort((a, b) => (b.goalProb * 2.2 + b.arrival.catchSuccessProb) - (a.goalProb * 2.2 + a.arrival.catchSuccessProb));
    const chosen = boxHeaderCandidates[0];
    return {
      receiver: chosen.m,
      aimX: chosen.aimX,
      aimZ: chosen.aimZ,
      speed: chosen.speed,
      vy: chosen.vy,
      isLoft: true,
      isEarlyOpen: false,
      isCornerArea,
      passStyle: chosen.passStyle,
      passSafetyProb: chosen.safety.passSafetyProb,
      catchSuccessProb: chosen.arrival.catchSuccessProb,
      frontMarkedBeforeLine: chosen.arrival.frontMarkedBeforeLine,
      reason: `Đá biên bị kèm sệt: chuyền bổng vào vòng cấm cho #${chosen.m.number} đánh đầu`,
    };
  }

  // Fallback when trapped or no clear ground outlet: prefer safest lofted outfielder or GK (strong ground if near, loft if far)
  const bestOutfieldScore = Math.max(
    0,
    ...candidates
      .filter((c) => c.m.role !== 'GK')
      .map((c) => Math.min(c.safety.passSafetyProb, c.arrival.catchSuccessProb) - (c.arrival.frontMarkedBeforeLine ? 0.3 : 0))
  );
  candidates.sort((a, b) => {
    const score = (c: (typeof candidates)[number]) =>
      c.safety.passSafetyProb * 1.45 +
      c.arrival.catchSuccessProb * 1.25 +
      c.safety.outletScore * 0.25 +
      c.goalProb * (isCornerArea ? 1.15 : 0.35) +
      (c.needsLoft && c.groundBlocked ? 0.26 : 0) +
      (c.m.role !== 'GK' && c.forwardGain > 0 ? 0.08 : 0) +
      (!isCornerArea && c.m.role === 'GK' && c.safety.passSafetyProb >= 0.54 && bestOutfieldScore < 0.62 ? 0.32 : 0) -
      (isCornerArea && c.m.role === 'GK' ? 3.5 : 0) -
      (c.arrival.frontMarkedBeforeLine ? 0.42 : 0) -
      (c.arrival.frontBlockerClose ? 0.38 : 0) -
      (c.arrival.enemyWinsLandingRace ? 0.34 : 0) -
      (c.safety.boundaryTrapped ? 0.20 : 0) -
      (c.d > 16.5 && !c.needsLoft ? 0.18 : 0);
    return score(b) - score(a);
  });
  const safest = candidates[0];
  const safetyPct = Math.round(safest.safety.passSafetyProb * 100);
  const successPct = Math.round(safest.arrival.catchSuccessProb * 100);
  return {
    receiver: safest.m,
    aimX: safest.aimX,
    aimZ: safest.aimZ,
    speed: safest.speed,
    vy: safest.vy,
    isLoft: safest.needsLoft,
    isEarlyOpen: false,
    isCornerArea,
    passStyle: safest.passStyle,
    passSafetyProb: safest.safety.passSafetyProb,
    catchSuccessProb: safest.arrival.catchSuccessProb,
    frontMarkedBeforeLine: safest.arrival.frontMarkedBeforeLine,
    reason:
      safest.m.role === 'GK'
        ? safest.needsLoft
          ? `Đá biên chuyền bổng an toàn về GK (An toàn ${safetyPct}%)`
          : `Đá biên chuyền sệt mạnh về GK ở gần (An toàn ${safetyPct}%)`
        : `Đá biên an toàn (${PASS_STYLE_LABELS[safest.passStyle]} · An toàn ${safetyPct}% · Nhận ${successPct}%)`,
  };
}

export interface CornerPlan {
  pattern: 'LOFT_HEADER_BOX' | 'GROUND_EDGE_TWO';
  receiver: PlayerEntity | null;
  aimX: number;
  aimZ: number;
  speed: number;
  vy: number;
  spinY: number;
  isDecisiveAssist: boolean;
  label: string;
}

export function evaluateCornerPlan(
  taker: PlayerEntity,
  players: readonly PlayerEntity[],
  half: 1 | 2,
  config: BookGameConfig,
  ballStartY = 0.13
): CornerPlan {
  const dir = getTeamDir(taker.team, half);
  const oppGoalX = dir * HALF_L;
  const cornerSideSign = taker.z >= 0 ? 1 : -1;
  const enemies = players.filter((e) => e.team !== taker.team && e.role !== 'GK' && !e.isEjected);
  const oppBoxDefenders = enemies.filter((p) => dist2D(p.x, p.z, oppGoalX, 0) < BOX_DEPTH + 1.4).length;

  const attackers = players.filter((p) => p.team === taker.team && p.id !== taker.id && p.role !== 'GK' && !p.isEjected);
  const nonCbAttackers = attackers.filter((p) => p.role !== 'CB');
  const atkPool = nonCbAttackers.length > 0 ? nonCbAttackers : attackers;
  const boxAttackers = atkPool.filter((p) => dist2D(p.x, p.z, oppGoalX, 0) < BOX_DEPTH + 1.65);
  const edgeAttackers = atkPool
    .filter((p) => {
      const dGoal = dist2D(p.x, p.z, oppGoalX, 0);
      return dGoal >= BOX_DEPTH + 0.35 && dGoal <= 16.0;
    })
    .sort((a, b) => {
      const scoreA =
        evaluatePassLane(taker.x, taker.z, a.x, a.z, enemies) * 1.4 +
        minDistToPlayers(a.x, a.z, enemies) * 0.35;
      const scoreB =
        evaluatePassLane(taker.x, taker.z, b.x, b.z, enemies) * 1.4 +
        minDistToPlayers(b.x, b.z, enemies) * 0.35;
      return scoreB - scoreA;
    });

  const boxPool = boxAttackers.length > 0 ? boxAttackers : atkPool;
  const scoredBox = [...boxPool].sort((a, b) => {
    const probA = evaluateShotChance(a, players, half, config.gkAI.handReachMeters).goalProb;
    const probB = evaluateShotChance(b, players, half, config.gkAI.handReachMeters).goalProb;
    const spA = Math.min(minDistToPlayers(a.x, a.z, enemies), 4.0);
    const spB = Math.min(minDistToPlayers(b.x, b.z, enemies), 4.0);
    const farBonusA = a.z * cornerSideSign < -0.5 ? 0.16 : 0;
    const farBonusB = b.z * cornerSideSign < -0.5 ? 0.16 : 0;
    const scoreA = probA * 2.2 + spA * 0.28 + (a.heightScale - 1.0) * 1.2 + farBonusA;
    const scoreB = probB * 2.2 + spB * 0.28 + (b.heightScale - 1.0) * 1.2 + farBonusB;
    return scoreB - scoreA;
  });

  const bestBoxTarget = scoredBox[0] ?? null;
  const boxTargetSpace = bestBoxTarget ? minDistToPlayers(bestBoxTarget.x, bestBoxTarget.z, enemies) : 0;
  const edgeTarget = edgeAttackers[0] ?? null;
  const edgeLaneOpen = edgeTarget ? evaluatePassLane(taker.x, taker.z, edgeTarget.x, edgeTarget.z, enemies) : 0;
  const edgeSpace = edgeTarget ? minDistToPlayers(edgeTarget.x, edgeTarget.z, enemies) : 0;

  const boxLockedDown =
    Boolean(edgeTarget) &&
    ((oppBoxDefenders >= 3 && boxTargetSpace < 2.25 && edgeLaneOpen >= 0.46 && edgeSpace >= 1.95) ||
      (boxTargetSpace < 1.65 && edgeLaneOpen >= 0.56 && edgeSpace >= 2.15));

  if (boxLockedDown && edgeTarget) {
    const aimX = clamp(edgeTarget.x, -HALF_L + 1.4, HALF_L - 1.4);
    const aimZ = clamp(edgeTarget.z, -HALF_W + 1.4, HALF_W - 1.4);
    const d = Math.max(2.5, dist2D(taker.x, taker.z, aimX, aimZ));
    const calibrated = computeCalibratedPassSpeed(
      config.physics.turfFriction,
      d,
      false,
      edgeLaneOpen,
      edgeSpace,
      5.0,
      false,
      config.physics
    );
    return {
      pattern: 'GROUND_EDGE_TWO',
      receiver: edgeTarget,
      aimX,
      aimZ,
      speed: calibrated.speed,
      vy: 0.28,
      spinY: 0,
      isDecisiveAssist: false,
      label: 'Phạt góc sệt ra tuyến hai mở góc tấn công!',
    };
  }

  const aimX = bestBoxTarget
    ? clamp(bestBoxTarget.x + dir * 0.15, -HALF_L + 1.5, HALF_L - 1.5)
    : oppGoalX - dir * 3.6;
  const aimZ = bestBoxTarget
    ? clamp(bestBoxTarget.z, -HALF_W + 1.5, HALF_W - 1.5)
    : -cornerSideSign * 1.9;
  const d = Math.max(3.0, dist2D(taker.x, taker.z, aimX, aimZ));
  const loft = computeBallisticLoftPass(config.physics.gravity, ballStartY, d, false, 2.25);

  return {
    pattern: 'LOFT_HEADER_BOX',
    receiver: bestBoxTarget,
    aimX,
    aimZ,
    speed: loft.speed,
    vy: loft.vy,
    spinY: -cornerSideSign * 0.85,
    isDecisiveAssist: Boolean(bestBoxTarget),
    label: 'Phạt góc tạt bổng cột hai / đánh đầu!',
  };
}

export class FootballSimulation {
  public players: PlayerEntity[] = [];
  public ball: BallEntity;
  public referee: RefereeState;
  public homeScore = 0;
  public awayScore = 0;
  public clockSec = 0;
  public half: 1 | 2 = 1;
  public lastShot: ShotTelemetry | null = null;
  public lastPass: PassTelemetry | null = null;
  public aiFocusSummary = 'Đang khởi động trận đấu 5v5';

  private config: BookGameConfig;
  private sound: SoundEngine;
  private rng: SeededRandom;
  private teamNotes: Record<TeamId, LearningNotesStore>;
  private firstHalfKickoffTeam: TeamId = 'home';
  private kickoffTeam: TeamId = 'home';
  private lastGoalTeam: TeamId | null = null;
  private pendingRestartReason = '';
  private tickCount = 0;
  private setPieceWaitCap = 0;
  private setPieceReadyToRestart = false;
  private setPieceWhistleBlown = false;
  private throwInObsElapsed = 0;
  private readonly throwInSafeDeadline = 3.0;
  private ballPhysicsState = { postClangCooldown: 0 };
  private outfieldRuntime: OutfieldRuntimeState = {
    lastCarrierId: null,
    carrierTouchCount: 0,
    lastPassFromId: null,
    lastPassSimSec: -10,
    tackleEvaluated: new Set<string>(),
    tackleTouchedBall: new Set<string>(),
    shieldAppliedIds: new Set<string>(),
    flaggedPlayerIds: new Set<string>(),
    goalTurnState: {},
    giveAndGoState: {},
    exhaustedIds: new Set<string>(),
    sprintRampById: {},
    fastDribbleUntilById: {},
    prevDesiredDirById: {},
  };
  private telemetry: Record<TeamId, TeamTacticalTelemetry> = {
    home: createEmptyTeamTelemetry(),
    away: createEmptyTeamTelemetry(),
  };
  private activePassTracker: {
    team: TeamId;
    passerId: string;
    startX: number;
    receiverId: string | null;
  } | null = null;
  private activeShotTracker: {
    team: TeamId;
    shooterId: string;
    createdClockSec: number;
    outcomeRecorded: boolean;
  } | null = null;
  private turnoverWindow: {
    lostTeam: TeamId;
    untilClockSec: number;
    counterRecorded: boolean;
  } | null = null;
  private cachedFulltimeRecommendations: TacticalRecommendation[] | null = null;

  constructor(
    config: BookGameConfig,
    sound: SoundEngine,
    initialShotNotes: AIShotNote[] = [],
    onShotNotesChange?: (notes: AIShotNote[]) => void,
    initialPassNotes: AIPassNote[] = [],
    onPassNotesChange?: (notes: AIPassNote[]) => void,
    initialDribbleNotes: AIDribbleNote[] = [],
    onDribbleNotesChange?: (notes: AIDribbleNote[]) => void,
    initialMatchSnapshot?: LiveMatchSnapshot | null,
    seed?: number | string,
    teamNotesBindings?: TeamNotesBindings
  ) {
    this.config = config;
    this.sound = sound;
    this.rng = new SeededRandom(seed);
    this.teamNotes = {
      home: new LearningNotesStore(
        teamNotesBindings?.home?.shotNotes ?? initialShotNotes,
        teamNotesBindings?.home?.onShotNotesChange ?? onShotNotesChange,
        teamNotesBindings?.home?.passNotes ?? initialPassNotes,
        teamNotesBindings?.home?.onPassNotesChange ?? onPassNotesChange,
        teamNotesBindings?.home?.dribbleNotes ?? initialDribbleNotes,
        teamNotesBindings?.home?.onDribbleNotesChange ?? onDribbleNotesChange,
        teamNotesBindings?.home?.gkNotes ?? [],
        teamNotesBindings?.home?.onGKNotesChange
      ),
      away: new LearningNotesStore(
        teamNotesBindings?.away?.shotNotes ?? [],
        teamNotesBindings?.away?.onShotNotesChange,
        teamNotesBindings?.away?.passNotes ?? [],
        teamNotesBindings?.away?.onPassNotesChange,
        teamNotesBindings?.away?.dribbleNotes ?? [],
        teamNotesBindings?.away?.onDribbleNotesChange,
        teamNotesBindings?.away?.gkNotes ?? [],
        teamNotesBindings?.away?.onGKNotesChange
      ),
    };
    this.ball = createInitialBall();
    this.firstHalfKickoffTeam = this.rng.next() < 0.5 ? 'home' : 'away';
    this.kickoffTeam = this.firstHalfKickoffTeam;
    this.referee = createInitialReferee(this.kickoffTeam);
    this.players = spawnRosterPlayers(config.outfieldAI.visionFovDeg, this.rng.fn);
    this.resetPositionsForKickoff(this.kickoffTeam);
    if (initialMatchSnapshot) {
      this.restoreMatchSnapshot(initialMatchSnapshot);
    }
  }

  public setSeed(seed: number | string) {
    this.rng = new SeededRandom(seed);
  }

  public getRngState(): number {
    return this.rng.getState();
  }

  public getHalfDurationSec(): number {
    return this.config.referee.matchDurationSec * 0.5;
  }

  public setConfig(config: BookGameConfig) {
    this.config = config;
    const fovRad = (config.outfieldAI.visionFovDeg * Math.PI) / 180;
    this.players.forEach((p) => {
      p.visionFovRad = fovRad;
    });
  }

  public getShotNotes(team: TeamId = 'home'): AIShotNote[] {
    return this.teamNotes[team].getShotNotes();
  }

  public setShotNotes(notes: AIShotNote[], notify = false, team: TeamId = 'home') {
    this.teamNotes[team].setShotNotes(notes, notify);
  }

  public deleteShotNote(situationKey: string, team: TeamId = 'home') {
    this.teamNotes[team].deleteShotNote(situationKey);
  }

  public clearShotNotes(team: TeamId = 'home') {
    this.teamNotes[team].clearShotNotes();
  }

  public getPassNotes(team: TeamId = 'home'): AIPassNote[] {
    return this.teamNotes[team].getPassNotes();
  }

  public setPassNotes(notes: AIPassNote[], notify = false, team: TeamId = 'home') {
    this.teamNotes[team].setPassNotes(notes, notify);
  }

  public deletePassNote(situationKey: string, team: TeamId = 'home') {
    this.teamNotes[team].deletePassNote(situationKey);
  }

  public clearPassNotes(team: TeamId = 'home') {
    this.teamNotes[team].clearPassNotes();
  }

  public getDribbleNotes(team: TeamId = 'home'): AIDribbleNote[] {
    return this.teamNotes[team].getDribbleNotes();
  }

  public setDribbleNotes(notes: AIDribbleNote[], notify = false, team: TeamId = 'home') {
    this.teamNotes[team].setDribbleNotes(notes, notify);
  }

  public deleteDribbleNote(situationKey: string, team: TeamId = 'home') {
    this.teamNotes[team].deleteDribbleNote(situationKey);
  }

  public clearDribbleNotes(team: TeamId = 'home') {
    this.teamNotes[team].clearDribbleNotes();
  }

  public getGKNotes(team: TeamId = 'home'): GKSkillNote[] {
    return this.teamNotes[team].getGKNotes();
  }

  public setGKNotes(notes: GKSkillNote[], notify = false, team: TeamId = 'home') {
    this.teamNotes[team].setGKNotes(notes, notify);
  }

  public deleteGKNote(category: GKSkillCategory, team: TeamId = 'home') {
    this.teamNotes[team].deleteGKNote(category);
  }

  public clearGKNotes(team: TeamId = 'home') {
    this.teamNotes[team].clearGKNotes();
  }

  public getTeamTelemetrySummary(): Record<TeamId, TeamTacticalSummary> {
    return {
      home: summarizeTeamTelemetry(this.telemetry.home),
      away: summarizeTeamTelemetry(this.telemetry.away),
    };
  }

  public getTacticalRecommendations(): TacticalRecommendation[] {
    return generatePostMatchTacticalAdvice(
      this.telemetry,
      { home: this.teamNotes.home.getShotNotes(), away: this.teamNotes.away.getShotNotes() },
      { home: this.teamNotes.home.getPassNotes(), away: this.teamNotes.away.getPassNotes() },
      { home: this.teamNotes.home.getDribbleNotes(), away: this.teamNotes.away.getDribbleNotes() },
      this.config
    );
  }

  public resetMatch() {
    this.homeScore = 0;
    this.awayScore = 0;
    this.clockSec = 0;
    this.half = 1;
    this.lastShot = null;
    this.lastPass = null;
    this.teamNotes.home.clearAllPending();
    this.teamNotes.away.clearAllPending();
    this.pendingRestartReason = '';
    this.setPieceWaitCap = 0;
    this.setPieceReadyToRestart = false;
    this.setPieceWhistleBlown = false;
    this.throwInObsElapsed = 0;
    this.tickCount = 0;
    this.lastGoalTeam = null;
    this.telemetry = {
      home: createEmptyTeamTelemetry(),
      away: createEmptyTeamTelemetry(),
    };
    this.activePassTracker = null;
    this.activeShotTracker = null;
    this.turnoverWindow = null;
    this.cachedFulltimeRecommendations = null;
    this.resetTransientRuntimeState();
    this.outfieldRuntime.flaggedPlayerIds?.clear();
    this.firstHalfKickoffTeam = this.rng.next() < 0.5 ? 'home' : 'away';
    this.kickoffTeam = this.firstHalfKickoffTeam;
    this.referee.yellowCards = {};
    this.referee.redCards = {};
    this.referee.hiddenCardNotes = {};
    this.referee.advantageState = null;
    this.ballPhysicsState.postClangCooldown = 0;
    this.players.forEach((pl) => {
      pl.isEjected = false;
      pl.offballRun = null;
      pl.stamina = 100;
      pl.actionDuration = 0;
      delete pl.gkDiveTargetY;
      delete pl.gkShotRead;
    });
    this.aiFocusSummary = 'Đang khởi động trận đấu 5v5';
    this.resetPositionsForKickoff(this.kickoffTeam);
    this.sound.playWhistle(true);
  }

  public exportMatchSnapshot(): LiveMatchSnapshot {
    return buildLiveMatchSnapshot({
      homeScore: this.homeScore,
      awayScore: this.awayScore,
      clockSec: this.clockSec,
      half: this.half,
      firstHalfKickoffTeam: this.firstHalfKickoffTeam,
      kickoffTeam: this.kickoffTeam,
      lastGoalTeam: this.lastGoalTeam,
      lastShot: this.lastShot,
      lastPass: this.lastPass,
      aiFocusSummary: this.aiFocusSummary,
      ball: this.ball,
      players: this.players,
      referee: this.referee,
      rngState: this.rng.getState(),
      runtime: {
        lastCarrierId: this.outfieldRuntime.lastCarrierId,
        carrierTouchCount: this.outfieldRuntime.carrierTouchCount,
        lastPassFromId: this.outfieldRuntime.lastPassFromId,
        lastPassSimSec: this.outfieldRuntime.lastPassSimSec,
        tickCount: this.tickCount,
        goalTurnState: this.outfieldRuntime.goalTurnState ? structuredClone(this.outfieldRuntime.goalTurnState) : {},
        giveAndGoState: this.outfieldRuntime.giveAndGoState ? structuredClone(this.outfieldRuntime.giveAndGoState) : {},
        exhaustedIds: this.outfieldRuntime.exhaustedIds ? [...this.outfieldRuntime.exhaustedIds] : [],
        sprintRampById: this.outfieldRuntime.sprintRampById ? { ...this.outfieldRuntime.sprintRampById } : {},
        fastDribbleUntilById: this.outfieldRuntime.fastDribbleUntilById ? { ...this.outfieldRuntime.fastDribbleUntilById } : {},
        prevDesiredDirById: this.outfieldRuntime.prevDesiredDirById ? structuredClone(this.outfieldRuntime.prevDesiredDirById) : {},
        setPieceWaitCap: this.setPieceWaitCap,
        throwInObsElapsed: this.throwInObsElapsed,
        setPieceWhistleBlown: this.setPieceWhistleBlown,
        telemetry: {
          home: { ...this.telemetry.home },
          away: { ...this.telemetry.away },
        },
      },
    });
  }

  public restoreMatchSnapshot(snapshot: LiveMatchSnapshot): boolean {
    const restored = validateAndRestoreSnapshot(snapshot, this.players, this.config);
    if (!restored) return false;

    this.players = restored.players;
    this.homeScore = restored.homeScore;
    this.awayScore = restored.awayScore;
    this.half = restored.half;
    this.clockSec = restored.clockSec;
    this.firstHalfKickoffTeam = restored.firstHalfKickoffTeam;
    this.kickoffTeam = restored.kickoffTeam;
    this.lastGoalTeam = restored.lastGoalTeam;
    this.lastShot = restored.lastShot;
    this.lastPass = restored.lastPass ?? null;
    this.aiFocusSummary = restored.aiFocusSummary;
    this.ball = restored.ball;
    this.referee = restored.referee;
    if (typeof restored.rngState === 'number') {
      this.rng.setState(restored.rngState);
    }

    this.teamNotes.home.clearAllPending();
    this.teamNotes.away.clearAllPending();
    this.pendingRestartReason = '';
    this.setPieceWaitCap =
      typeof restored.runtime?.setPieceWaitCap === 'number' && restored.runtime.setPieceWaitCap > 0
        ? restored.runtime.setPieceWaitCap
        : restored.referee.phase === 'THROW_IN'
          ? 4.2
          : restored.referee.phase !== 'PLAY'
            ? 1.5
            : 0;
    this.setPieceReadyToRestart = false;
    this.setPieceWhistleBlown = Boolean(restored.runtime?.setPieceWhistleBlown);
    this.throwInObsElapsed =
      typeof restored.runtime?.throwInObsElapsed === 'number' ? restored.runtime.throwInObsElapsed : 0;
    this.activePassTracker = null;
    this.activeShotTracker = null;
    this.turnoverWindow = null;
    this.cachedFulltimeRecommendations = null;
    this.resetTransientRuntimeState();
    this.outfieldRuntime.flaggedPlayerIds = new Set<string>(
      Object.entries(restored.referee.hiddenCardNotes ?? {})
        .filter(([, count]) => count > 0)
        .map(([id]) => id)
    );
    if (restored.runtime) {
      this.outfieldRuntime.lastCarrierId = restored.runtime.lastCarrierId;
      this.outfieldRuntime.carrierTouchCount = restored.runtime.carrierTouchCount;
      this.outfieldRuntime.lastPassFromId = restored.runtime.lastPassFromId;
      this.outfieldRuntime.lastPassSimSec = restored.runtime.lastPassSimSec;
      this.outfieldRuntime.goalTurnState = restored.runtime.goalTurnState
        ? structuredClone(restored.runtime.goalTurnState)
        : {};
      this.outfieldRuntime.giveAndGoState = restored.runtime.giveAndGoState
        ? structuredClone(restored.runtime.giveAndGoState)
        : {};
      this.outfieldRuntime.exhaustedIds = new Set<string>(restored.runtime.exhaustedIds ?? []);
      this.outfieldRuntime.sprintRampById = restored.runtime.sprintRampById
        ? { ...restored.runtime.sprintRampById }
        : {};
      this.outfieldRuntime.fastDribbleUntilById = restored.runtime.fastDribbleUntilById
        ? { ...restored.runtime.fastDribbleUntilById }
        : {};
      this.outfieldRuntime.prevDesiredDirById = restored.runtime.prevDesiredDirById
        ? structuredClone(restored.runtime.prevDesiredDirById)
        : {};
      this.tickCount = restored.runtime.tickCount;
      if (restored.runtime.telemetry) {
        this.telemetry = {
          home: { ...restored.runtime.telemetry.home },
          away: { ...restored.runtime.telemetry.away },
        };
      } else {
        this.telemetry = {
          home: createEmptyTeamTelemetry(),
          away: createEmptyTeamTelemetry(),
        };
      }
    }
    return true;
  }

  public step(dt: number) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    let remaining = Math.min(dt, 0.25);
    const maxStep = 1 / 60;
    while (remaining > 1e-6) {
      const slice = remaining >= maxStep - 1e-7 ? maxStep : remaining;
      this.stepSingle(slice);
      remaining -= slice;
    }
  }

  private stepSingle(safeDt: number) {
    if (this.referee.phase === 'FULLTIME') {
      const stopDamp = Math.pow(0.02, safeDt);
      this.players.forEach((p) => {
        p.animTime += safeDt;
        applyPlayerGravity(p, this.config.physics.gravity, safeDt);
        p.vx *= stopDamp;
        p.vz *= stopDamp;
        p.animState = 'idle';
      });
      return;
    }

    if (this.referee.phase === 'HALFTIME') {
      const stopDamp = Math.pow(0.02, safeDt);
      this.players.forEach((p) => {
        p.animTime += safeDt;
        applyPlayerGravity(p, this.config.physics.gravity, safeDt);
        p.vx *= stopDamp;
        p.vz *= stopDamp;
        p.animState = p.role === 'GK' ? 'gkReady' : 'idle';
      });
      this.ball.vx = 0;
      this.ball.vy = 0;
      this.ball.vz = 0;
      this.updateReferee(safeDt);
      return;
    }

    if (this.referee.phase === 'PLAY') {
      this.clockSec += safeDt;
      this.teamNotes.home.stepPendingTimeouts(this.clockSec, this.ball);
      this.teamNotes.away.stepPendingTimeouts(this.clockSec, this.ball);

      for (const team of ['home', 'away'] as const) {
        let sum = 0;
        let count = 0;
        for (const pl of this.players) {
          if (pl.team === team && pl.role !== 'GK' && !pl.isEjected) {
            sum += pl.stamina;
            count += 1;
          }
        }
        if (count > 0) {
          const avg = sum / count;
          this.telemetry[team].staminaSamples += 1;
          this.telemetry[team].staminaSum += avg;
          if (avg < 42) this.telemetry[team].lowStaminaSec += safeDt;
        }
      }

      if (this.referee.advantageState) {
        const adv = this.referee.advantageState;
        const oppTeam: TeamId = adv.fouledTeam === 'home' ? 'away' : 'home';
        const poss = getTeamPossessionState(this.players, this.ball);
        const oppWonBall = oppTeam === 'home' ? poss.homeControlsAtFeet : poss.awayControlsAtFeet;
        const shotTakenByAdv = this.activeShotTracker && this.activeShotTracker.team === adv.fouledTeam;

        if (oppWonBall && !shotTakenByAdv && this.clockSec <= adv.untilSec) {
          this.referee.advantageState = null;
          this.startSetPiece(
            adv.foulPhase,
            adv.fouledTeam,
            adv.foulPos.x,
            adv.foulPos.z,
            `Không có lợi thế — ${adv.label}`
          );
          return;
        }
        if (this.clockSec > adv.untilSec || shotTakenByAdv) {
          this.referee.advantageState = null;
          this.referee.lastCall = 'Lợi thế phát huy tác dụng — Trận đấu tiếp tục';
          this.referee.lastCallType = 'info';
        }
      }

      if (this.turnoverWindow) {
        if (this.clockSec > this.turnoverWindow.untilClockSec) {
          this.turnoverWindow = null;
        } else if (!this.turnoverWindow.counterRecorded) {
          const lostTeam = this.turnoverWindow.lostTeam;
          const lostDir = getTeamDir(lostTeam, this.half);
          const ownGoalX = -lostDir * HALF_L;
          const cb = this.players.find((pl) => pl.team === lostTeam && pl.role === 'CB' && !pl.isEjected);
          const enemyThreat = this.players.find(
            (e) =>
              e.team !== lostTeam &&
              e.role !== 'GK' &&
              !e.isEjected &&
              dist2D(e.x, e.z, this.ball.x, this.ball.z) < 2.2
          );
          const behindCB = cb ? (this.ball.x - ownGoalX) * lostDir < (cb.x - ownGoalX) * lostDir - 0.5 : true;
          if (enemyThreat && dist2D(this.ball.x, this.ball.z, ownGoalX, 0) < 13.5 && behindCB) {
            this.telemetry[lostTeam].countersConceded += 1;
            this.turnoverWindow.counterRecorded = true;
          }
        }
      }

      const halfDurationSec = this.getHalfDurationSec();
      if (this.half === 1 && this.clockSec >= halfDurationSec) {
        this.clockSec = halfDurationSec;
        this.teamNotes.home.clearAllPending();
        this.teamNotes.away.clearAllPending();
        this.resolveOpenShotAsMissed();
        this.activePassTracker = null;
        this.turnoverWindow = null;
        this.players.forEach((pl) => {
          pl.stamina = clamp(pl.stamina + 35, 0, 100);
        });
        this.ball.inGKHandsId = null;
        this.ball.passTargetId = null;
        this.ball.passProtectTimer = 0;
        this.referee.phase = 'HALFTIME';
        this.referee.phaseTimer = 3.0;
        this.referee.lastCall = 'HẾT HIỆP 1! Chuẩn bị đổi sân sang Hiệp 2';
        this.referee.lastCallType = 'info';
        this.aiFocusSummary = 'Hết Hiệp 1 · Hai đội chuẩn bị đổi sân';
        this.sound.playWhistle(true);
        return;
      }
      if (this.half === 2 && this.clockSec >= this.config.referee.matchDurationSec) {
        this.clockSec = this.config.referee.matchDurationSec;
        this.teamNotes.home.clearAllPending();
        this.teamNotes.away.clearAllPending();
        this.resolveOpenShotAsMissed();
        this.activePassTracker = null;
        this.turnoverWindow = null;
        this.referee.phase = 'FULLTIME';
        this.referee.lastCall = 'HẾT GIỜ! Trận đấu kết thúc (2 Hiệp)';
        this.referee.lastCallType = 'info';
        this.cachedFulltimeRecommendations = this.getTacticalRecommendations();
        this.sound.playWhistle(true);
        return;
      }
    } else {
      // Gentle stamina recovery during set-pieces / goal celebrations
      this.players.forEach((pl) => {
        if (pl.role !== 'GK') {
          pl.stamina = clamp(pl.stamina + 2.4 * safeDt, 0, 100);
        }
      });
    }

    let subStepGKHooks: ReturnType<FootballSimulation['createGKHooks']> | null = null;
    stepBallPhysics(
      this.ball,
      this.players,
      this.referee,
      this.half,
      this.config.physics,
      safeDt,
      this.ballPhysicsState,
      {
        onPostClang: (isCrossbar) => {
          this.sound.playPostClang();
          this.aiFocusSummary = isCrossbar ? 'Bóng dội xà ngang!' : 'Bóng dội cột dọc!';
        },
        onGoal: (scoringTeam) => this.triggerGoal(scoringTeam),
        onSetPiece: (phase, team, x, z, label) => this.startSetPiece(phase, team, x, z, label),
        onSubStep: () => {
          for (const pl of this.players) {
            if (
              pl.role === 'GK' &&
              !pl.isEjected &&
              pl.stumbleTimer <= 0 &&
              pl.cooldown <= 0 &&
              Math.abs(pl.x - this.ball.x) < 2.2
            ) {
              if (!subStepGKHooks) subStepGKHooks = this.createGKHooks();
              tryGKSaveOrParry(pl, this.ball, this.half, this.config.gkAI, subStepGKHooks, this.rng.fn, this.players);
              if (this.ball.inGKHandsId) break;
            }
          }
        },
      }
    );
    this.updateReferee(safeDt);
    this.updatePlayersAI(safeDt);
  }

  private resolveOpenShotAsMissed() {
    if (this.activeShotTracker && !this.activeShotTracker.outcomeRecorded) {
      this.telemetry[this.activeShotTracker.team].shotsSavedOrMissed += 1;
      this.activeShotTracker.outcomeRecorded = true;
    }
  }

  public getHUDState(isPaused: boolean, simSpeed: number): MatchHUDState {
    const ballSpeed2D = Math.hypot(this.ball.vx, this.ball.vz);
    const phase = this.referee.phase;
    let tacticalRecommendations: TacticalRecommendation[] | undefined;
    if (phase === 'FULLTIME') {
      if (!this.cachedFulltimeRecommendations) {
        this.cachedFulltimeRecommendations = this.getTacticalRecommendations();
      }
      tacticalRecommendations = this.cachedFulltimeRecommendations;
    } else if (phase === 'HALFTIME' || (this.clockSec >= 30 && this.tickCount % 60 === 0)) {
      tacticalRecommendations = this.getTacticalRecommendations();
    }
    return {
      homeScore: this.homeScore,
      awayScore: this.awayScore,
      clockSec: this.clockSec,
      matchDurationSec: this.config.referee.matchDurationSec,
      half: this.half,
      halfDurationSec: this.getHalfDurationSec(),
      phase,
      refereeCall: this.referee.lastCall,
      refereeCallType: this.referee.lastCallType,
      lastShot: this.lastShot,
      lastPass: this.lastPass,
      aiFocusSummary: this.aiFocusSummary,
      isPaused,
      simSpeed,
      ballPos: { x: this.ball.x, z: this.ball.z },
      radarPlayers: this.players.map((p) => ({
        id: p.id,
        team: p.team,
        role: p.role,
        number: p.number,
        x: p.x,
        z: p.z,
        hasBall:
          this.ball.inGKHandsId === p.id ||
          (this.ball.lastTouchPlayerId === p.id &&
            dist2D(p.x, p.z, this.ball.x, this.ball.z) < 1.45 &&
            ballSpeed2D < 5.5),
      })),
      teamTelemetry: this.getTeamTelemetrySummary(),
      ...(tacticalRecommendations ? { tacticalRecommendations } : {}),
    };
  }

  private resetTransientRuntimeState() {
    this.outfieldRuntime.lastCarrierId = null;
    this.outfieldRuntime.carrierTouchCount = 0;
    this.outfieldRuntime.lastPassFromId = null;
    this.outfieldRuntime.lastPassSimSec = -10;
    this.outfieldRuntime.tackleEvaluated.clear();
    this.outfieldRuntime.tackleTouchedBall.clear();
    this.outfieldRuntime.shieldAppliedIds?.clear();
    this.outfieldRuntime.goalTurnState = {};
    this.outfieldRuntime.giveAndGoState = {};
    this.outfieldRuntime.exhaustedIds?.clear();
    this.outfieldRuntime.sprintRampById = {};
    this.outfieldRuntime.fastDribbleUntilById = {};
    this.outfieldRuntime.prevDesiredDirById = {};
    this.outfieldRuntime.tackleCooldownUntilById = {};
    this.outfieldRuntime.lastScanSightById = {};
  }

  private resetPositionsForKickoff(team: TeamId) {
    this.ball = createInitialBall();
    this.setPieceWhistleBlown = false;
    this.setPieceWaitCap = 2.0;
    resetPlayersForKickoff(this.players, this.referee, team, this.half);
    this.players.forEach((p) => {
      delete p.gkShotRead;
    });
  }

  private triggerGoal(scoringTeam: TeamId) {
    const concedingTeam: TeamId = scoringTeam === 'home' ? 'away' : 'home';
    const concedingGK = this.players.find((pl) => pl.team === concedingTeam && pl.role === 'GK');
    if (concedingGK) {
      const dir = getTeamDir(concedingTeam, this.half);
      const ownGoalX = -dir * HALF_L;
      const cat = classifyGKShotCategory(this.ball, concedingGK, ownGoalX, dir);
      this.teamNotes[concedingTeam].recordGKShotOutcome(
        cat,
        false,
        Math.abs(this.ball.spinY) >= 0.75,
        cat === 'CLOSE_1V1',
        'Thủng lưới — GK tự rút kinh nghiệm vị trí & góc cản'
      );
    }
    this.teamNotes.home.onGoalScored(scoringTeam);
    this.teamNotes.away.onGoalScored(scoringTeam);
    if (
      this.activeShotTracker &&
      this.activeShotTracker.team === scoringTeam &&
      !this.activeShotTracker.outcomeRecorded
    ) {
      this.activeShotTracker.outcomeRecorded = true;
    }
    this.activePassTracker = null;
    this.turnoverWindow = null;

    if (scoringTeam === 'home') this.homeScore += 1;
    else this.awayScore += 1;

    this.lastGoalTeam = scoringTeam;
    this.kickoffTeam = scoringTeam === 'home' ? 'away' : 'home';
    this.referee.advantageState = null;
    this.referee.phase = 'GOAL_CELEBRATION';
    this.referee.phaseTimer = 2.4;
    this.referee.lastCall = `VÀOOO! ${scoringTeam === 'home' ? 'ĐỘI XANH' : 'ĐỘI ĐỎ'} GHI BÀN!`;
    this.referee.lastCallType = 'goal';
    this.aiFocusSummary = this.referee.lastCall;
    this.outfieldRuntime.lastCarrierId = null;
    this.outfieldRuntime.carrierTouchCount = 0;
    this.ball.inGKHandsId = null;
    this.ball.passTargetId = null;
    this.ball.passProtectTimer = 0;
    this.ball.isDecisiveAssist = false;
    this.throwInObsElapsed = 0;
    this.players.forEach((p) => {
      p.actionTimer = 0;
      p.stumbleTimer = 0;
      delete p.gkShotRead;
    });
    this.sound.playWhistle(true);
    this.sound.playGoalCheer();
  }

  private startSetPiece(
    phase: MatchPhase,
    team: TeamId,
    x: number,
    z: number,
    label: string
  ) {
    this.teamNotes.home.onSetPieceStarted(phase);
    this.teamNotes.away.onSetPieceStarted(phase);
    this.resolveOpenShotAsMissed();
    this.activePassTracker = null;
    this.turnoverWindow = null;
    this.referee.advantageState = null;

    this.referee.phase = phase;
    this.referee.phaseTimer =
      phase === 'PENALTY' || phase === 'FREE_KICK' ? 1.15 : phase === 'THROW_IN' ? 0.65 : 0.85;
    this.setPieceWaitCap = phase === 'THROW_IN' ? 6.4 : phase === 'CORNER' ? 8.5 : 4.2;
    this.setPieceReadyToRestart = false;
    this.setPieceWhistleBlown = false;
    this.throwInObsElapsed = 0;
    this.referee.setPieceTeam = team;
    this.referee.setPiecePos = { x, y: this.ball.radius, z };
    this.referee.lastCall = label;
    this.referee.lastCallType = phase === 'FREE_KICK' || phase === 'PENALTY' ? 'foul' : 'setpiece';
    this.pendingRestartReason = label;
    this.ball.inGKHandsId = null;
    this.ball.gkHoldTimer = 0;
    this.ball.passTargetId = null;
    this.ball.passProtectTimer = 0;
    this.ball.isDecisiveAssist = false;
    this.ball.cornerCrossTimer = 0;
    this.ball.cornerAttackTeam = null;
    this.resetTransientRuntimeState();
    this.sound.playWhistle(phase === 'PENALTY' || phase === 'FREE_KICK');

    this.players.forEach((p) => {
      p.stumbleTimer = 0;
      p.actionTimer = 0;
      p.hasGKCommand = null;
      p.vx = 0;
      p.vz = 0;
      delete p.gkShotRead;
    });

    const { takerId, wallPlayerIds } = pickSetPieceTakerAndWall(
      this.players,
      phase,
      team,
      x,
      z,
      this.config.referee.wallSize
    );
    this.referee.takerId = takerId;
    this.referee.wallPlayerIds = wallPlayerIds;
  }

  private updateReferee(dt: number) {
    const ref = this.referee;
    updateRefereePosition(ref, this.ball, dt);

    if (ref.phase === 'HALFTIME') {
      ref.phaseTimer -= dt;
      if (ref.phaseTimer <= 0) {
        this.half = 2;
        this.kickoffTeam = this.firstHalfKickoffTeam === 'home' ? 'away' : 'home';
        this.resetPositionsForKickoff(this.kickoffTeam);
        ref.lastCall = `HIỆP 2 BẮT ĐẦU (Đổi sân) · ${this.kickoffTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'} giao bóng`;
        ref.lastCallType = 'info';
        this.aiFocusSummary = 'Bắt đầu Hiệp 2 · Hai đội đổi sân';
        this.sound.playWhistle(true);
      }
      return;
    }

    if (ref.phase === 'GOAL_CELEBRATION') {
      ref.phaseTimer -= dt;
      if (ref.phaseTimer <= 0) {
        this.resetPositionsForKickoff(this.kickoffTeam);
        this.sound.playWhistle(false);
      }
      return;
    }

    if (ref.phase === 'THROW_IN') {
      ref.phaseTimer -= dt;
      this.setPieceWaitCap -= dt;
      const taker = this.players.find((p) => p.id === ref.takerId);
      const takerArrived =
        !taker || dist2D(taker.x, taker.z, ref.setPiecePos.x, ref.setPiecePos.z) <= 1.15;

      if (!this.setPieceWhistleBlown) {
        const readyForWhistle =
          ref.phaseTimer <= 0 &&
          ((this.setPieceReadyToRestart && takerArrived) ||
            (takerArrived && this.setPieceWaitCap <= this.throwInSafeDeadline) ||
            this.setPieceWaitCap <= -1.2);
        if (!readyForWhistle) {
          if (taker) {
            taker.lastActionLabel = takerArrived
              ? 'Chờ còi trọng tài đá biên'
              : 'Di chuyển ra đường biên';
          }
          if (ref.phaseTimer <= 0) {
            ref.lastCall = takerArrived
              ? 'Trọng tài chờ cầu thủ về đủ vị trí trước khi thổi còi!'
              : 'Trọng tài chờ cầu thủ ra điểm ném biên...';
          }
          return;
        }
        this.setPieceWhistleBlown = true;
        this.sound.playWhistle(false);
        ref.lastCall = 'Tuýt! Trọng tài thổi còi — Được phép đá biên!';
        ref.lastCallType = 'info';
      }

      this.throwInObsElapsed += dt;

      if (this.setPieceWaitCap <= 0 || this.throwInObsElapsed >= this.throwInSafeDeadline) {
        const fallbackPlan = taker
          ? evaluateThrowInPlan(taker, this.players, this.half, this.config, this.ball.y, true)
          : undefined;
        this.executeSetPieceRestart(fallbackPlan);
        return;
      }

      if (taker) {
        const earlyPlan = evaluateThrowInPlan(taker, this.players, this.half, this.config, this.ball.y, false);
        if (earlyPlan.isEarlyOpen && earlyPlan.receiver) {
          this.executeSetPieceRestart(earlyPlan);
          return;
        }
        taker.lastActionLabel = 'Quan sát đá biên...';
        ref.lastCall = 'Đã có còi — Đang quan sát tìm đồng đội thoáng...';
      }
      return;
    }

    if (ref.phase !== 'PLAY') {
      ref.phaseTimer -= dt;
      this.setPieceWaitCap -= dt;
      const taker = this.players.find((p) => p.id === ref.takerId);
      const takerArrived =
        !taker ||
        ref.phase === 'KICKOFF' ||
        dist2D(taker.x, taker.z, ref.setPiecePos.x, ref.setPiecePos.z) <=
          (ref.phase === 'CORNER' ? 0.95 : 1.15);
      const hardTimeoutSec = ref.phase === 'CORNER' ? -2.8 : -2.0;
      const readyForWhistle =
        (ref.phaseTimer <= 0 && this.setPieceReadyToRestart && takerArrived) ||
        (takerArrived && this.setPieceWaitCap <= 0) ||
        this.setPieceWaitCap <= hardTimeoutSec;
      if (!this.setPieceWhistleBlown && readyForWhistle) {
        this.setPieceWhistleBlown = true;
        this.sound.playWhistle(false);
        ref.lastCall = 'Tuýt! Trọng tài thổi còi cho tiếp tục!';
        ref.lastCallType = 'info';
        this.executeSetPieceRestart();
      } else if (ref.phaseTimer <= 0 && (!this.setPieceReadyToRestart || !takerArrived)) {
        if (taker) {
          taker.lastActionLabel = takerArrived
            ? 'Đợi còi trọng tài mới được đá'
            : ref.phase === 'CORNER'
              ? 'Chạy ra chấm phạt góc'
              : 'Di chuyển tới điểm đặt bóng';
        }
        ref.lastCall =
          ref.phase === 'CORNER' && !takerArrived
            ? 'Trọng tài chờ cầu thủ chạy tới chấm phạt góc...'
            : 'Trọng tài chờ cầu thủ về đủ vị trí...';
      }
    }
  }

  private executeSetPieceRestart(precomputedThrowInPlan?: ThrowInPlan) {
    const ref = this.referee;
    const taker = this.players.find((p) => p.id === ref.takerId);
    const team = ref.setPieceTeam;
    const dir = getTeamDir(team, this.half);
    const oppGoalX = dir * HALF_L;

    if (!taker) {
      ref.phase = 'PLAY';
      return;
    }

    if (ref.phase === 'THROW_IN') {
      const touchSide = Math.sign(ref.setPiecePos.z || 1);
      taker.x = clamp(ref.setPiecePos.x, -HALF_L + 0.65, HALF_L - 0.65);
      taker.z = clamp(ref.setPiecePos.z + touchSide * 0.22, -HALF_W - 0.2, HALF_W + 0.2);
    } else {
      taker.x = clamp(ref.setPiecePos.x - dir * 0.45, -HALF_L + 0.35, HALF_L - 0.35);
      taker.z = clamp(ref.setPiecePos.z, -HALF_W + 0.35, HALF_W - 0.35);
    }
    taker.cooldown = 0.35;

    if (ref.phase === 'KICKOFF') {
      const mf =
        this.players.find((p) => p.team === team && p.role === 'MF' && !p.isEjected) ||
        this.players.find((p) => p.team === team && p.id !== taker.id && p.role !== 'GK' && !p.isEjected);
      const tx = mf ? mf.x : -dir * 4;
      const tz = mf ? mf.z : 0;
      this.kickBall(taker, tx, tz, 9.5, 0.3, 'pass', 0, mf);
      ref.lastCall = 'Bóng lăn trở lại';
      ref.lastCallType = 'info';
    } else if (ref.phase === 'PENALTY') {
      const targetZ = (this.rng.next() > 0.5 ? 1 : -1) * (GOAL_WIDTH * 0.35);
      const targetY = 0.4 + this.rng.next() * 1.1;
      const tierPower = this.config.physics.highShotSpeed * 0.92;
      taker.yaw = Math.atan2(oppGoalX - taker.x, targetZ - taker.z);
      taker.targetYaw = taker.yaw;
      this.shootBall(taker, oppGoalX, targetY, targetZ, tierPower, 0.85, 'HIGH', 0, 'POWER_ROCKET', undefined, true);
      ref.lastCall = 'SÚT PENALTY!';
      ref.lastCallType = 'foul';
    } else if (ref.phase === 'FREE_KICK') {
      const distGoal = dist2D(taker.x, taker.z, oppGoalX, 0);
      if (distGoal < 16.5 && this.rng.next() < 0.7) {
        const targetZ = (taker.z >= 0 ? -1 : 1) * (GOAL_WIDTH * 0.36);
        const fkSpin = 1.4 * Math.sign(targetZ || 1) * dir;
        const fkCurveDir: 'LEFT' | 'RIGHT' = fkSpin < 0 ? 'LEFT' : 'RIGHT';
        taker.yaw = Math.atan2(oppGoalX - taker.x, targetZ - taker.z);
        taker.targetYaw = taker.yaw;
        this.shootBall(
          taker,
          oppGoalX,
          1.35,
          targetZ,
          this.config.physics.mediumShotSpeed * 1.05,
          0.82,
          'MEDIUM',
          fkSpin,
          'FINESSE_CURVE',
          undefined,
          true,
          { curveDirection: fkCurveDir, shotHeightMode: 'MID' }
        );
        ref.lastCall = 'Sút phạt hàng rào!';
      } else {
        const bestMate = findBestPassTarget(
          taker,
          this.players,
          this.half,
          this.clockSec,
          this.outfieldRuntime.lastPassFromId,
          this.outfieldRuntime.lastPassSimSec,
          this.config,
          this.teamNotes[taker.team]
        );
        if (bestMate) {
          const safeAimX = clamp(bestMate.aimX, -HALF_L + 1.4, HALF_L - 1.4);
          const safeAimZ = clamp(bestMate.aimZ, -HALF_W + 1.4, HALF_W - 1.4);
          const fkDist = dist2D(taker.x, taker.z, safeAimX, safeAimZ);
          const fkLoft = bestMate.loft
            ? computeBallisticLoftPass(this.config.physics.gravity, this.ball.y, fkDist, bestMate.isThrough)
            : null;
          this.kickBall(
            taker,
            safeAimX,
            safeAimZ,
            fkLoft ? fkLoft.speed : bestMate.speed,
            fkLoft ? fkLoft.vy : 0.35,
            'pass',
            0,
            bestMate.player
          );
        } else {
          const fallbackX = clamp(oppGoalX - dir * 6, -HALF_L + 2.0, HALF_L - 2.0);
          const fkFallbackLoft = computeBallisticLoftPass(
            this.config.physics.gravity,
            this.ball.y,
            dist2D(taker.x, taker.z, fallbackX, 0),
            true
          );
          this.kickBall(taker, fallbackX, 0, fkFallbackLoft.speed, fkFallbackLoft.vy, 'pass', 0);
        }
        ref.lastCall = 'Đá phạt nhanh';
      }
      ref.lastCallType = 'info';
    } else if (ref.phase === 'CORNER') {
      const cornerPlan = evaluateCornerPlan(taker, this.players, this.half, this.config, this.ball.y);
      this.kickBall(
        taker,
        cornerPlan.aimX,
        cornerPlan.aimZ,
        cornerPlan.speed,
        cornerPlan.vy,
        'pass',
        cornerPlan.spinY,
        cornerPlan.receiver ?? undefined,
        cornerPlan.isDecisiveAssist
      );
      if (cornerPlan.pattern === 'LOFT_HEADER_BOX') {
        this.ball.cornerCrossTimer = 2.6;
        this.ball.cornerOriginZ = ref.setPiecePos.z;
        this.ball.cornerAttackTeam = team;
      }
      ref.lastCall = cornerPlan.label;
      ref.lastCallType = 'setpiece';
    } else if (ref.phase === 'GOAL_KICK' && taker.role === 'GK') {
      const gkPlan = findSafeGKDistributionPlan(taker, this.players, this.half, this.config.gkAI.safePassMinDist);
      if (gkPlan.target && gkPlan.targetSafety !== 'DANGEROUS') {
        const aimX = clamp(gkPlan.target.x + gkPlan.target.vx * 0.28, -HALF_L + 1.4, HALF_L - 1.4);
        const aimZ = clamp(gkPlan.target.z + gkPlan.target.vz * 0.28, -HALF_W + 1.4, HALF_W - 1.4);
        const d = dist2D(taker.x, taker.z, aimX, aimZ);
        const gkLoft =
          gkPlan.throwMode !== 'LOW_FEET'
            ? computeBallisticLoftPass(this.config.physics.gravity, this.ball.y, d, false, 2.2)
            : null;
        const spd = gkLoft
          ? gkLoft.speed
          : computeCalibratedPassSpeed(
              this.config.physics.turfFriction,
              d,
              false,
              0.8,
              4.0,
              5.0,
              false,
              this.config.physics
            ).speed;
        this.kickBall(
          taker,
          aimX,
          aimZ,
          spd,
          gkLoft ? gkLoft.vy : 0.35,
          'gkPunt',
          0,
          gkPlan.target
        );
      } else {
        const enemies = this.players.filter((e) => e.team !== team && !e.isEjected);
        const leftOpp = enemies.filter((e) => e.z < 0).length;
        const rightOpp = enemies.filter((e) => e.z >= 0).length;
        const openSign = leftOpp <= rightOpp ? -1 : 1;
        const clearX = dir * 5.0;
        const clearZ = openSign * 5.8;
        const clearLoft = computeBallisticLoftPass(
          this.config.physics.gravity,
          this.ball.y,
          dist2D(taker.x, taker.z, clearX, clearZ),
          false,
          2.4
        );
        this.kickBall(taker, clearX, clearZ, clearLoft.speed, clearLoft.vy, 'gkPunt', 0);
      }
      ref.lastCall = this.pendingRestartReason || 'Phát bóng lên an toàn';
      ref.lastCallType = 'info';
    } else if (ref.phase === 'THROW_IN') {
      const plan =
        precomputedThrowInPlan && precomputedThrowInPlan.receiver
          ? precomputedThrowInPlan
          : evaluateThrowInPlan(taker, this.players, this.half, this.config, this.ball.y, true);
      if (plan.receiver) {
        const oppGoalX = dir * HALF_L;
        const intoOppBox =
          (oppGoalX - plan.aimX) * dir <= BOX_DEPTH + 1.8 && Math.abs(plan.aimZ) <= BOX_WIDTH * 0.56;
        this.kickBall(
          taker,
          plan.aimX,
          plan.aimZ,
          plan.speed,
          plan.vy,
          'pass',
          0,
          plan.receiver,
          intoOppBox,
          plan.passStyle
        );
        if (intoOppBox && plan.isLoft) {
          this.ball.cornerCrossTimer = 2.4;
          this.ball.cornerOriginZ = ref.setPiecePos.z;
          this.ball.cornerAttackTeam = team;
        }
        ref.lastCall = plan.reason;
      } else {
        const safeCenterZ = clamp(-Math.sign(taker.z || 1) * 3.2, -HALF_W + 2.5, HALF_W - 2.5);
        const safeX = clamp(taker.x + dir * 3.5, -HALF_L + 3.0, HALF_L - 3.0);
        const fallbackLoft = computeBallisticLoftPass(
          this.config.physics.gravity,
          this.ball.y,
          dist2D(taker.x, taker.z, safeX, safeCenterZ),
          false,
          2.05
        );
        this.kickBall(taker, safeX, safeCenterZ, fallbackLoft.speed, fallbackLoft.vy, 'pass', 0);
        ref.lastCall = this.pendingRestartReason || 'Đá biên vào sân an toàn';
      }
      ref.lastCallType = 'info';
    } else if (ref.phase === 'GOAL_KICK') {
      const bestMate = findBestPassTarget(
        taker,
        this.players,
        this.half,
        this.clockSec,
        this.outfieldRuntime.lastPassFromId,
        this.outfieldRuntime.lastPassSimSec,
        this.config,
        this.teamNotes[taker.team]
      );
      if (bestMate) {
        const safeAimX = clamp(bestMate.aimX, -HALF_L + 1.5, HALF_L - 1.5);
        const safeAimZ = clamp(bestMate.aimZ, -HALF_W + 1.5, HALF_W - 1.5);
        const gkDist = dist2D(taker.x, taker.z, safeAimX, safeAimZ);
        const gkLoft = computeBallisticLoftPass(this.config.physics.gravity, this.ball.y, gkDist, false, 2.2);
        this.kickBall(
          taker,
          safeAimX,
          safeAimZ,
          bestMate.loft ? gkLoft.speed : bestMate.speed,
          bestMate.loft ? gkLoft.vy : 0.45,
          taker.role === 'GK' ? 'gkPunt' : 'pass',
          0,
          bestMate.player
        );
      } else {
        const safeCenterZ = clamp(-Math.sign(taker.z || 1) * 3.2, -HALF_W + 2.5, HALF_W - 2.5);
        const safeX = clamp(taker.x + dir * 3.5, -HALF_L + 3.0, HALF_L - 3.0);
        const fallbackLoft = computeBallisticLoftPass(
          this.config.physics.gravity,
          this.ball.y,
          dist2D(taker.x, taker.z, safeX, safeCenterZ),
          false,
          2.1
        );
        this.kickBall(taker, safeX, safeCenterZ, fallbackLoft.speed, fallbackLoft.vy, 'pass', 0);
      }
      ref.lastCall = this.pendingRestartReason || 'Trận đấu tiếp tục';
      ref.lastCallType = 'info';
    }

    this.throwInObsElapsed = 0;
    this.setPieceWhistleBlown = false;
    ref.phase = 'PLAY';
    ref.wallPlayerIds = [];
  }

  private createGKHooks(): GKHooks {
    return {
      kickBall: (p, tx, tz, spd, vy, anim, spinY, receiver, isDecisiveAssist) =>
        this.kickBall(p, tx, tz, spd, vy, anim, spinY, receiver, isDecisiveAssist),
      onGKInterceptedBall: (gk) => {
        this.teamNotes.home.onGKInterceptedBall(gk);
        this.teamNotes.away.onGKInterceptedBall(gk);
      },
      onShotTouchedByGK: (gkTeam, caughtCleanly) => {
        this.teamNotes.home.onShotTouchedByGK(gkTeam, caughtCleanly);
        this.teamNotes.away.onShotTouchedByGK(gkTeam, caughtCleanly);
        if (this.activeShotTracker && this.activeShotTracker.team !== gkTeam && !this.activeShotTracker.outcomeRecorded) {
          this.telemetry[this.activeShotTracker.team].shotsSavedOrMissed += 1;
          this.activeShotTracker.outcomeRecorded = true;
        }
      },
      onGKSaveOutcome: (gk, category, saved, hasCurve, rush1v1, detailReason) => {
        this.teamNotes[gk.team].recordGKShotOutcome(category, saved, hasCurve, rush1v1, detailReason);
      },
      onGKDistribution: (gk, isLong) => {
        this.teamNotes[gk.team].startGKDistribution(gk.team, isLong, this.clockSec);
      },
      setFocusSummary: (summary) => {
        this.aiFocusSummary = summary;
      },
      playSaveSound: () => this.sound.playSave(),
    };
  }

  private createOutfieldHooks(): OutfieldHooks {
    return {
      kickBall: (p, tx, tz, spd, vy, anim, spinY, receiver, isDecisiveAssist) =>
        this.kickBall(p, tx, tz, spd, vy, anim, spinY, receiver, isDecisiveAssist),
      shootBall: (p, tx, ty, tz, baseSpeed, accuracyScore, tier, spinY, shotStyle, situation, isPenalty, extra) =>
        this.shootBall(p, tx, ty, tz, baseSpeed, accuracyScore, tier, spinY, shotStyle, situation, isPenalty, extra),
      onBallTouched: (byPlayer) => this.notifyBallTouched(byPlayer),
      onStartSetPiece: (phase, team, x, z, label) => {
        if (this.referee.phase === 'PLAY' && phase === 'FREE_KICK' && !this.referee.advantageState) {
          const poss = getTeamPossessionState(this.players, this.ball);
          const fouledControls = team === 'home' ? poss.homeControlsAtFeet : poss.awayControlsAtFeet;
          const oppGoalX = getTeamDir(team, this.half) * HALF_L;
          if (fouledControls && dist2D(this.ball.x, this.ball.z, oppGoalX, 0) < 16.5) {
            const nearestOffender = this.players
              .filter((pl) => pl.team !== team && pl.role !== 'GK' && !pl.isEjected)
              .sort((a, c) => dist2D(a.x, a.z, x, z) - dist2D(c.x, c.z, x, z))[0];
            this.referee.advantageState = {
              fouledTeam: team,
              foulPhase: phase,
              foulPos: { x, y: this.ball.radius, z },
              offenderId: nearestOffender?.id ?? '',
              untilSec: this.clockSec + 1.25,
              label,
              isSlide: Boolean(nearestOffender && nearestOffender.animState === 'slide'),
            };
            this.referee.lastCall = 'Phép lợi thế! Trọng tài cho phép tiếp tục tấn công';
            this.referee.lastCallType = 'info';
            this.aiFocusSummary = this.referee.lastCall;
            return;
          }
        }
        this.startSetPiece(phase, team, x, z, label);
      },
      onYellowCard: (playerId) => {
        const booked = this.players.find((pl) => pl.id === playerId);
        this.referee.yellowCards[playerId] = (this.referee.yellowCards[playerId] || 0) + 1;
        this.referee.hiddenCardNotes ??= {};
        this.referee.hiddenCardNotes[playerId] = (this.referee.hiddenCardNotes[playerId] || 0) + 1;
        this.outfieldRuntime.flaggedPlayerIds ??= new Set<string>();
        this.outfieldRuntime.flaggedPlayerIds.add(playerId);

        if (booked && booked.role === 'GK') {
          booked.isEjected = false;
          this.referee.lastCall = `Cảnh cáo thủ môn #${booked.number} — Ghi chú lỗi trận này (không phạt thẻ đỏ GK)`;
          this.referee.lastCallType = 'foul';
          this.aiFocusSummary = this.referee.lastCall;
          return;
        }

        if (this.referee.yellowCards[playerId] >= 2) {
          this.referee.redCards ??= {};
          if (!this.referee.redCards[playerId]) {
            this.referee.redCards[playerId] = 1;
            if (booked) {
              booked.isEjected = true;
              booked.markingTargetId = null;
              booked.hasGKCommand = null;
              booked.offballRun = null;
              booked.vx = 0;
              booked.vz = 0;
              booked.x = 0;
              booked.z = (booked.team === 'home' ? -1 : 1) * (HALF_W + 0.9);
              booked.animState = 'idle';
              booked.lastActionLabel = 'Thẻ đỏ — Truất quyền thi đấu';
              this.referee.lastCall = `THẺ ĐỎ! #${booked.number} nhận thẻ vàng thứ 2 — Truất quyền thi đấu!`;
              this.referee.lastCallType = 'foul';
              this.aiFocusSummary = this.referee.lastCall;
            }
          }
        }
      },
      setFocusSummary: (summary) => {
        this.aiFocusSummary = summary;
      },
      playKickSound: (power01) => this.sound.playKick(power01),
    };
  }

  private updatePlayersAI(dt: number) {
    const ref = this.referee;
    this.tickCount += 1;

    for (const pl of this.players) {
      if (pl.legPowerTimer && pl.legPowerTimer > 0) {
        pl.legPowerTimer = Math.max(0, pl.legPowerTimer - dt);
        if (pl.legPowerTimer <= 0) pl.legPowerPct = 0;
      }
      if (ref.phase !== 'PLAY') {
        pl.armContactLeft = 0;
        pl.armContactRight = 0;
      }
    }

    if (ref.phase === 'GOAL_CELEBRATION') {
      updateGoalCelebration(
        this.players,
        this.ball,
        this.referee,
        this.lastGoalTeam,
        this.kickoffTeam,
        this.half,
        this.config.physics.gravity,
        dt,
        this.rng.fn
      );
      return;
    }

    if (ref.phase !== 'PLAY') {
      this.setPieceReadyToRestart = positionPlayersForSetPiece(
        this.players,
        this.referee,
        this.half,
        this.config,
        dt,
        this.setPieceWhistleBlown ? this.throwInObsElapsed : 0
      );
      return;
    }

    this.outfieldRuntime.shieldAppliedIds?.clear();
    const homePressers = selectTeamPressers(this.players, this.ball, 'home', this.config.outfieldAI.maxActivePressers, this.half);
    const awayPressers = selectTeamPressers(this.players, this.ball, 'away', this.config.outfieldAI.maxActivePressers, this.half);
    const gkHooks = this.createGKHooks();
    const outfieldHooks = this.createOutfieldHooks();
    const evenTick = this.tickCount % 2 === 0;
    const rolePhaseOrder: ReadonlyArray<readonly [TeamId, TacticalRole]> = evenTick
      ? [
          ['home', 'CB'],
          ['away', 'CB'],
          ['away', 'MF'],
          ['home', 'MF'],
          ['home', 'FW_L'],
          ['away', 'FW_L'],
          ['away', 'FW_R'],
          ['home', 'FW_R'],
          ['home', 'GK'],
          ['away', 'GK'],
        ]
      : [
          ['away', 'CB'],
          ['home', 'CB'],
          ['home', 'MF'],
          ['away', 'MF'],
          ['away', 'FW_L'],
          ['home', 'FW_L'],
          ['home', 'FW_R'],
          ['away', 'FW_R'],
          ['away', 'GK'],
          ['home', 'GK'],
        ];
    const orderedPlayers: PlayerEntity[] = [];
    const seenIds = new Set<string>();
    for (const [team, role] of rolePhaseOrder) {
      const found = this.players.find((pl) => pl.team === team && pl.role === role);
      if (found) {
        orderedPlayers.push(found);
        seenIds.add(found.id);
      }
    }
    for (const pl of this.players) {
      if (!seenIds.has(pl.id)) orderedPlayers.push(pl);
    }

    for (const p of orderedPlayers) {
      if (p.isEjected) {
        p.vx = 0;
        p.vz = 0;
        p.x = 0;
        p.z = (p.team === 'home' ? -1 : 1) * (HALF_W + 0.9);
        p.animState = 'idle';
        continue;
      }
      p.animTime += dt;
      if (p.cooldown > 0) p.cooldown = Math.max(0, p.cooldown - dt);
      if (p.headerCooldown > 0) p.headerCooldown = Math.max(0, p.headerCooldown - dt);
      if (p.diveCooldown > 0) p.diveCooldown = Math.max(0, p.diveCooldown - dt);
      if (p.intentTimer > 0) p.intentTimer = Math.max(0, p.intentTimer - dt);

      applyPlayerGravity(p, this.config.physics.gravity, dt);

      if (p.stumbleTimer > 0) {
        p.stumbleTimer = Math.max(0, p.stumbleTimer - dt);
        const damp = Math.pow(0.15, dt);
        p.vx *= damp;
        p.vz *= damp;
        p.x = clamp(p.x + p.vx * dt, -HALF_L - 1, HALF_L + 1);
        p.z = clamp(p.z + p.vz * dt, -HALF_W - 1, HALF_W + 1);
        p.animState = p.role === 'GK' ? 'gkFall' : 'nutmegged';
        continue;
      }

      if (p.hasGKCommand) {
        p.hasGKCommand.ttl -= dt;
        if (p.hasGKCommand.ttl <= 0) p.hasGKCommand = null;
      }

      const consumedByAction = handleActiveActionTimer(
        p,
        this.players,
        this.ball,
        this.half,
        this.config.referee.foulStrictness,
        dt,
        this.outfieldRuntime,
        outfieldHooks,
        (gk) => tryGKSaveOrParry(gk, this.ball, this.half, this.config.gkAI, gkHooks, this.rng.fn, this.players),
        this.rng.fn
      );
      if (consumedByAction) continue;

      if (p.role === 'GK') {
        updateGoalkeeperAI(p, this.players, this.ball, this.half, this.config, dt, gkHooks, this.rng.fn, this.teamNotes[p.team]);
      } else {
        const isPresser = (p.team === 'home' ? homePressers : awayPressers).has(p.id);
        updateOutfieldAI(
          p,
          this.players,
          this.ball,
          this.half,
          this.clockSec,
          this.config,
          this.teamNotes[p.team],
          this.outfieldRuntime,
          dt,
          isPresser,
          outfieldHooks,
          this.rng.fn
        );
      }
    }

    applyPlayerSeparation(this.players, dt, this.ball);
  }

  private notifyBallTouched(byPlayer: PlayerEntity) {
    const prevTouchTeam = this.ball.lastTouchTeam;
    if (this.activePassTracker) {
      if (byPlayer.team === this.activePassTracker.team && byPlayer.id !== this.activePassTracker.passerId) {
        this.telemetry[this.activePassTracker.team].passesCompleted += 1;
        this.activePassTracker = null;
      } else if (byPlayer.team !== this.activePassTracker.team) {
        const lostTeam = this.activePassTracker.team;
        if (Math.abs(this.ball.x) <= 7.5 || Math.abs(this.activePassTracker.startX) <= 7.5) {
          this.telemetry[lostTeam].midfieldTurnovers += 1;
        }
        this.turnoverWindow = { lostTeam, untilClockSec: this.clockSec + 3.8, counterRecorded: false };
        this.activePassTracker = null;
      }
    } else if (prevTouchTeam && byPlayer.team !== prevTouchTeam && byPlayer.role !== 'GK' && Math.abs(this.ball.x) <= 7.5) {
      this.telemetry[prevTouchTeam].midfieldTurnovers += 1;
      this.turnoverWindow = { lostTeam: prevTouchTeam, untilClockSec: this.clockSec + 3.8, counterRecorded: false };
    }

    if (this.activeShotTracker && !this.activeShotTracker.outcomeRecorded) {
      if (byPlayer.team !== this.activeShotTracker.team && byPlayer.role !== 'GK') {
        this.telemetry[this.activeShotTracker.team].shotsBlocked += 1;
        this.activeShotTracker.outcomeRecorded = true;
      } else if (
        byPlayer.team === this.activeShotTracker.team &&
        this.clockSec - this.activeShotTracker.createdClockSec > 0.25
      ) {
        this.telemetry[this.activeShotTracker.team].shotsSavedOrMissed += 1;
        this.activeShotTracker.outcomeRecorded = true;
      }
    }

    if (
      this.ball.passTargetId &&
      (byPlayer.id === this.ball.passTargetId || byPlayer.team !== this.ball.lastTouchTeam)
    ) {
      this.ball.passTargetId = null;
      this.ball.passProtectTimer = 0;
    }
    if (byPlayer.team !== this.ball.lastTouchTeam) {
      this.ball.isDecisiveAssist = false;
    }
    if (
      this.ball.cornerCrossTimer &&
      this.ball.cornerCrossTimer > 0 &&
      (byPlayer.id !== this.referee.takerId || this.ball.cornerCrossTimer < 2.45)
    ) {
      this.ball.cornerCrossTimer = 0;
      this.ball.cornerAttackTeam = null;
    }

    this.teamNotes.home.onBallTouchedByPlayer(
      byPlayer,
      this.referee.phase,
      this.clockSec,
      this.ball.vx,
      (team) => getTeamDir(team, this.half)
    );
    this.teamNotes.away.onBallTouchedByPlayer(
      byPlayer,
      this.referee.phase,
      this.clockSec,
      this.ball.vx,
      (team) => getTeamDir(team, this.half)
    );
  }

  private kickBall(
    p: PlayerEntity,
    targetX: number,
    targetZ: number,
    speed: number,
    vy: number,
    anim: PlayerEntity['animState'],
    spinY: number,
    receiver?: PlayerEntity,
    isDecisiveAssist = false,
    passStyleOverride?: PassStyle
  ) {
    const b = this.ball;
    const isPassLike = anim === 'pass' || anim === 'header' || anim === 'gkThrow';
    const safeTargetX = isPassLike ? clamp(targetX, -HALF_L + 1.15, HALF_L - 1.15) : targetX;
    const safeTargetZ = isPassLike ? clamp(targetZ, -HALF_W + 1.15, HALF_W - 1.15) : targetZ;
    const dx = safeTargetX - b.x;
    const dz = safeTargetZ - b.z;
    const d = Math.max(0.1, Math.hypot(dx, dz));
    const kickYaw = Math.atan2(dx, dz);

    const angleDiff = normalizeAngle(kickYaw - p.yaw);
    const useFoot: PreferredFoot = angleDiff > 0.24 ? 'left' : angleDiff < -0.24 ? 'right' : p.preferredFoot;
    const isWeakFoot = useFoot !== p.preferredFoot;
    const footMult =
      anim === 'gkThrow'
        ? 1.0
        : !isWeakFoot
          ? 1.0
          : isPassLike
            ? Math.max(0.90, this.config.physics.weakFootFactor)
            : this.config.physics.weakFootFactor;

    const effectivePassSpeed = speed * footMult;
    const passPowerPct = clamp(
      Math.round((effectivePassSpeed / Math.max(12, this.config.physics.highPassSpeed)) * 100),
      18,
      100
    );
    const passTier: ShotPowerTier = passPowerPct <= 46 ? 'LIGHT' : passPowerPct <= 76 ? 'MEDIUM' : 'HIGH';
    const tierScatterRad =
      anim === 'pass' || anim === 'header'
        ? passTier === 'LIGHT'
          ? 0.012
          : passTier === 'MEDIUM'
            ? 0.032
            : 0.088
        : 0;
    const weakScatterRad =
      (isWeakFoot && anim !== 'gkThrow' ? (1 - this.config.physics.weakFootFactor) * 0.36 : 0) + tierScatterRad;
    let finalKickYaw = normalizeAngle(kickYaw + (weakScatterRad > 0 ? (this.rng.next() - 0.5) * weakScatterRad : 0));

    if (isPassLike) {
      const projX = clamp(b.x + Math.sin(finalKickYaw) * d, -HALF_L + 1.15, HALF_L - 1.15);
      const projZ = clamp(b.z + Math.cos(finalKickYaw) * d, -HALF_W + 1.15, HALF_W - 1.15);
      finalKickYaw = Math.atan2(projX - b.x, projZ - b.z);
    }

    b.vx = Math.sin(finalKickYaw) * effectivePassSpeed;
    b.vz = Math.cos(finalKickYaw) * effectivePassSpeed;
    b.vy = vy;
    b.spinY = spinY;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isDecisiveAssist = Boolean(isDecisiveAssist && receiver && receiver.team === p.team);
    b.isFootPass = anim === 'pass' && p.role !== 'GK';

    if (anim === 'pass' || anim === 'gkThrow' || anim === 'gkPunt') {
      this.outfieldRuntime.lastPassFromId = p.id;
      this.outfieldRuntime.lastPassSimSec = this.clockSec;
    }
    if (this.referee.phase === 'PLAY' && p.role !== 'GK' && (anim === 'pass' || anim === 'header')) {
      this.telemetry[p.team].passesAttempted += 1;
      this.activePassTracker = {
        team: p.team,
        passerId: p.id,
        startX: b.x,
        receiverId: receiver?.id ?? null,
      };
    }
    if (receiver && receiver.team === p.team) {
      b.passTargetId = receiver.id;
      const estFlight = d / Math.max(5.5, effectivePassSpeed);
      b.passProtectTimer =
        anim === 'gkThrow' || anim === 'gkPunt'
          ? clamp(estFlight + 0.35, 0.85, 1.95)
          : clamp(estFlight + 0.25, 0.45, 0.95);
      if (receiver.role !== 'GK') {
        receiver.intentX = clamp(safeTargetX, -HALF_L + 1.2, HALF_L - 1.2);
        receiver.intentZ = clamp(safeTargetZ, -HALF_W + 1.2, HALF_W - 1.2);
        receiver.intentTimer = Math.max(0.72, b.passProtectTimer);
        receiver.lastActionLabel = isDecisiveAssist ? 'Băng vào dứt điểm 1 chạm!' : 'Đón đường chuyền';
      }
    } else {
      b.passTargetId = null;
      b.passProtectTimer = 0;
    }

    if (anim === 'pass' || anim === 'header' || anim === 'gkThrow' || anim === 'gkPunt') {
      const staminaPenalty = p.stamina < 85 ? Math.round((1 - clamp(p.stamina / 85, 0, 1)) * 14) : 0;
      const basePassAcc = passTier === 'LIGHT' ? 93 : passTier === 'MEDIUM' ? 82 : 52;
      const passAccPct = clamp(
        basePassAcc - (isWeakFoot ? 14 : 0) - (Math.abs(angleDiff) > 0.65 ? 9 : 0) - staminaPenalty,
        24,
        97
      );
      const isLoftPass = vy >= 1.8;
      const passStyleLabel =
        anim === 'gkThrow'
          ? 'GK ném bóng'
          : anim === 'gkPunt'
            ? 'GK phát bóng'
            : anim === 'header'
              ? 'Đánh đầu chuyền'
              : passStyleOverride
                ? PASS_STYLE_LABELS[passStyleOverride]
                : isLoftPass
                  ? 'Chuyền bổng'
                  : passTier === 'LIGHT'
                    ? 'Chuyền nhẹ chính xác'
                    : passTier === 'MEDIUM'
                      ? 'Chuyền TB ổn định'
                      : 'Chuyền mạnh vượt tuyến';
      this.lastPass = {
        playerId: p.id,
        team: p.team,
        powerPct: passPowerPct,
        tier: passTier,
        passStyleLabel,
        accuracyPct: passAccPct,
        foot: useFoot,
        distanceMeters: Number(d.toFixed(1)),
        isLoft: isLoftPass,
        timestamp: performance.now(),
      };
    }

    p.activeFoot = useFoot;
    p.targetYaw = normalizeAngle(kickYaw);
    p.yaw = moveAngleToward(p.yaw, p.targetYaw, 0.72);
    p.animState = anim;
    p.actionDuration = 0.26;
    p.actionTimer = 0.26;
    p.cooldown = 0.26;
    // Unified leg power bar: GK normalizes against pass speed (pass-only), outfielders normalize against unified max leg speed
    const unifiedLegRef = p.role === 'GK' ? Math.max(12, this.config.physics.highPassSpeed) : Math.max(15, this.config.physics.highShotSpeed);
    p.legPowerPct = clamp(Math.round((effectivePassSpeed / unifiedLegRef) * 100), 14, 100);
    p.legPowerTimer = 0.85;
    this.sound.playKick(clamp(speed / 24, 0.25, 0.9));
  }

  private shootBall(
    p: PlayerEntity,
    targetX: number,
    targetY: number,
    targetZ: number,
    baseSpeed: number,
    accuracyScore: number,
    tier: ShotPowerTier,
    spinY = 0,
    shotStyle: ShotStyle = tier === 'LIGHT' ? 'PLACED_LIGHT' : tier === 'HIGH' ? 'POWER_ROCKET' : 'LOW_DRIVEN',
    situation?: { key: string; label: string },
    isPenalty = false,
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
  ) {
    this.teamNotes.home.resolvePendingShotAsFail();
    this.teamNotes.away.resolvePendingShotAsFail();
    if (!isPenalty) {
      this.resolveOpenShotAsMissed();
      this.telemetry[p.team].shotsAttempted += 1;
      this.activeShotTracker = {
        team: p.team,
        shooterId: p.id,
        createdClockSec: this.clockSec,
        outcomeRecorded: false,
      };
    }
    this.activePassTracker = null;

    const b = this.ball;
    const aimX = extra?.launchTargetX ?? targetX;
    const aimZ = extra?.launchTargetZ ?? targetZ;
    const dx = aimX - b.x;
    const dz = aimZ - b.z;
    const goalDist = Math.max(0.5, Math.hypot(targetX - b.x, targetZ - b.z));
    const shotYaw = Math.atan2(dx, dz);

    const postureDelta = Math.abs(normalizeAngle(shotYaw - p.yaw));
    const postureAligned = postureDelta <= 0.52;
    const postureFactor = postureAligned
      ? 1.07 - postureDelta * 0.16
      : this.config.physics.postureAlignmentWeight * clamp(0.90 - (postureDelta - 0.52) * 0.25, 0.52, 0.90);

    const useFoot: PreferredFoot =
      postureDelta < 0.5 ? p.preferredFoot : normalizeAngle(shotYaw - p.yaw) > 0 ? 'left' : 'right';
    const isWeakFoot = useFoot !== p.preferredFoot;
    const footMult = isWeakFoot ? Math.min(0.86, this.config.physics.weakFootFactor) : 1.0;
    const staminaFactor = p.role === 'GK' || p.stamina >= 85 ? 1.0 : clamp(p.stamina / 85, 0, 1);
    const staminaSpeedMult = 0.84 + 0.16 * staminaFactor;
    const finalSpeed = baseSpeed * postureFactor * footMult * staminaSpeedMult;

    const powerPct = clamp(Math.round((finalSpeed / this.config.physics.highShotSpeed) * 100), 15, 100);
    const effectiveTier: ShotPowerTier = powerPct <= 56 ? 'LIGHT' : powerPct <= 78 ? 'MEDIUM' : 'HIGH';
    const powerScatterScale = isPenalty ? 0.25 : 1.0;
    const shotPowerScatterRad =
      (effectiveTier === 'LIGHT' ? 0.012 : effectiveTier === 'MEDIUM' ? 0.032 : 0.092) * powerScatterScale;
    const postureScatterRad = postureAligned ? 0 : clamp((postureDelta - 0.52) * 0.115, 0.025, 0.16);
    const staminaScatterRad = (1 - staminaFactor) * 0.085;
    const weakScatterRad =
      (isWeakFoot ? (1 - this.config.physics.weakFootFactor) * 0.48 : 0) +
      postureScatterRad +
      staminaScatterRad +
      shotPowerScatterRad;
    const finalShotYaw = extra?.scatterAlreadyApplied
      ? shotYaw
      : normalizeAngle(shotYaw + (weakScatterRad > 0 ? (this.rng.next() - 0.5) * weakScatterRad : 0));

    const dragArg = clamp(1 - (goalDist * AIR_DRAG_RATE) / Math.max(6, finalSpeed), 0.24, 0.99);
    const flightTime = clamp(-Math.log(dragArg) / AIR_DRAG_RATE, 0.10, 1.85);
    const neededVy =
      (targetY - b.y + 0.5 * this.config.physics.gravity * flightTime * flightTime) / Math.max(0.15, flightTime);

    b.vx = Math.sin(finalShotYaw) * finalSpeed;
    b.vz = Math.cos(finalShotYaw) * finalSpeed;
    b.vz = Number.isFinite(b.vz) ? b.vz : 0;
    const isLowDriven = shotStyle === 'LOW_DRIVEN';
    const isLowShot = isLowDriven || extra?.shotHeightMode === 'LOW';
    const minVy =
      b.y > 0.95 && targetY < b.y - 0.25
        ? -3.8
        : isLowShot
          ? targetY < b.y - 0.02
            ? -2.2
            : 0.02
          : 0.45;
    const lowDrivenMaxVy = clamp(
      Math.sqrt(Math.max(0.05, 2 * this.config.physics.gravity * Math.max(0.03, 0.36 - Math.min(b.y, 0.34)))),
      1.6,
      2.65
    );
    const maxVy = shotStyle === 'CHIP_LOB' ? 13.5 : isLowDriven ? lowDrivenMaxVy : 11.8;
    b.vy = clamp(neededVy, minVy, maxVy);
    const appliedSpin = isLowDriven ? 0 : spinY;
    b.spinY = shotStyle === 'FINESSE_CURVE' ? appliedSpin : isWeakFoot ? appliedSpin * 0.78 : appliedSpin;
    b.lastTouchTeam = p.team;
    b.lastTouchPlayerId = p.id;
    b.isFootPass = false;
    b.passTargetId = null;
    b.passProtectTimer = 0;
    b.isDecisiveAssist = false;

    p.activeFoot = useFoot;
    p.targetYaw = normalizeAngle(shotYaw);
    p.yaw = moveAngleToward(p.yaw, p.targetYaw, 0.25);
    p.animState = 'shoot';
    p.actionDuration = 0.30;
    p.actionTimer = 0.30;
    p.cooldown = 0.36;
    p.legPowerPct = powerPct;
    p.legPowerTimer = 0.85;

    const expBonus = clamp(Number.isFinite(extra?.aimPointsExp) ? (extra?.aimPointsExp ?? 0) : 0, 0, 10) * 0.9;
    const weakAccPenalty = isWeakFoot ? 17 : 0;
    const staminaAccPenalty = Math.round((1 - staminaFactor) * 18);
    const postureAccBonus = postureAligned
      ? Math.round((1 - postureDelta / 0.52) * 5)
      : -Math.round(clamp((postureDelta - 0.52) * 19, 7, 24));
    const tierBaseAcc =
      effectiveTier === 'LIGHT'
        ? 91
        : effectiveTier === 'MEDIUM'
          ? 80 - clamp((powerPct - 56) * 0.35, 0, 8)
          : 48 - clamp((powerPct - 78) * 0.65, 0, 16);
    const accPct = clamp(
      Math.round(tierBaseAcc + expBonus + postureAccBonus - weakAccPenalty - staminaAccPenalty),
      22,
      96
    );
    const shotStyleLabel =
      shotStyle === 'VOLLEY_HEADER' && !extra?.headerType ? 'Sút vô-lê' : SHOT_STYLE_LABELS[shotStyle];

    if (!isPenalty) {
      const oppGK = this.players.find((e) => e.team !== p.team && e.role === 'GK');
      const sitInfo = situation ?? classifyShotSituation(p, getTeamDir(p.team, this.half), oppGK, 3.0);
      this.teamNotes[p.team].startPendingShot({
        shooterId: p.id,
        team: p.team,
        situationKey: sitInfo.key,
        situationLabel: sitInfo.label,
        shotStyle,
        tier: effectiveTier,
        powerPct,
        postureAligned,
        isPenalty: false,
        createdSimSec: this.clockSec,
        touchedEnemyAfterShot: false,
      });
    }

    const resolvedHeightTier: ShotHeightZone =
      extra?.shotHeightTier ?? (targetY >= 1.38 ? 'TOP_A' : targetY >= 0.52 ? 'MID' : 'LOW');
    const resolvedHeightMode: 'LOW' | 'MID' | 'HIGH' =
      extra?.shotHeightMode ?? (isLowDriven ? 'LOW' : targetY < 0.48 ? 'LOW' : targetY >= 1.38 ? 'HIGH' : 'MID');
    this.lastShot = {
      playerId: p.id,
      team: p.team,
      powerPct,
      tier: effectiveTier,
      shotStyle,
      shotStyleLabel,
      accuracyPct: accPct,
      goalProbPct: Math.round(clamp(accuracyScore, 0, 1) * 100),
      bestCornerLabel: extra?.bestCornerLabel,
      shotCornerZone: extra?.shotCornerZone,
      shotHeightTier: resolvedHeightTier,
      headerType: extra?.headerType,
      foot: useFoot,
      postureAligned,
      curveDirection: isLowDriven ? 'NONE' : (extra?.curveDirection ?? 'NONE'),
      shotHeightMode: resolvedHeightMode,
      isOneTouch: Boolean(extra?.isOneTouch),
      timestamp: performance.now(),
    };
    p.lastActionLabel = `${extra?.isOneTouch ? '1 chạm · ' : ''}${shotStyleLabel}!`;
    this.aiFocusSummary = `${p.team === 'home' ? 'Xanh' : 'Đỏ'} #${p.number} · ${extra?.isOneTouch ? '1 Chạm · ' : ''}${shotStyleLabel} (${powerPct}%)`;
    this.sound.playKick(powerPct / 100);
  }
}
