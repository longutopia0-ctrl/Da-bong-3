import {
  BallEntity,
  BookGameConfig,
  LiveMatchSnapshot,
  MatchPhase,
  PassTelemetry,
  PlayerEntity,
  PreferredFoot,
  RefereeState,
  ShotTelemetry,
  TacticalRole,
  TeamId,
  TeamTacticalTelemetry,
} from '../types/game';
import { HALF_L, HALF_W } from '../config/pitchDimensions';
import { clamp, normalizeAngle } from './mathUtils';
import type { RandomFn } from './SeededRandom';

export interface RestoredMatchState {
  players: PlayerEntity[];
  ball: BallEntity;
  referee: RefereeState;
  homeScore: number;
  awayScore: number;
  half: 1 | 2;
  clockSec: number;
  firstHalfKickoffTeam: TeamId;
  kickoffTeam: TeamId;
  lastGoalTeam: TeamId | null;
  lastShot: ShotTelemetry | null;
  lastPass?: PassTelemetry | null;
  aiFocusSummary: string;
  rngState?: number;
  runtime?: LiveMatchSnapshot['runtime'];
}

const VALID_PHASES: readonly MatchPhase[] = [
  'KICKOFF',
  'PLAY',
  'THROW_IN',
  'CORNER',
  'GOAL_KICK',
  'FREE_KICK',
  'PENALTY',
  'GOAL_CELEBRATION',
  'HALFTIME',
  'FULLTIME',
];

export function createInitialBall(): BallEntity {
  return {
    x: 0,
    y: 0.13,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    spinX: 0,
    spinY: 0,
    spinZ: 0,
    radius: 0.13,
    lastTouchTeam: null,
    lastTouchPlayerId: null,
    passTargetId: null,
    passProtectTimer: 0,
    isDecisiveAssist: false,
    isFootPass: false,
    inGKHandsId: null,
    gkHoldTimer: 0,
  };
}

export function createInitialReferee(kickoffTeam: TeamId): RefereeState {
  return {
    x: 0,
    z: -6,
    yaw: 0,
    phase: 'KICKOFF',
    phaseTimer: 1.3,
    setPieceTeam: kickoffTeam,
    setPiecePos: { x: 0, y: 0.13, z: 0 },
    takerId: null,
    lastCall: 'Hiệp 1 · Giao bóng đầu trận',
    lastCallType: 'info',
    wallPlayerIds: [],
    yellowCards: {},
    redCards: {},
    hiddenCardNotes: {},
    advantageState: null,
  };
}

export function spawnRosterPlayers(visionFovDeg: number, rng: RandomFn = Math.random): PlayerEntity[] {
  const roster: Array<{
    team: TeamId;
    role: TacticalRole;
    num: number;
    foot: PreferredFoot;
    heightScale: number;
  }> = [
    // Interleaved ABBA roster order so neither team systematically wins frame-1 ties
    { team: 'home', role: 'GK', num: 1, foot: 'right', heightScale: 1.04 },
    { team: 'away', role: 'GK', num: 1, foot: 'right', heightScale: 1.04 },
    { team: 'away', role: 'CB', num: 5, foot: 'right', heightScale: 1.04 },
    { team: 'home', role: 'CB', num: 4, foot: 'right', heightScale: 1.04 },
    { team: 'home', role: 'MF', num: 8, foot: 'left', heightScale: 1.0 },
    { team: 'away', role: 'MF', num: 10, foot: 'left', heightScale: 1.0 },
    { team: 'away', role: 'FW_L', num: 11, foot: 'left', heightScale: 0.99 },
    { team: 'home', role: 'FW_L', num: 7, foot: 'left', heightScale: 0.99 },
    { team: 'home', role: 'FW_R', num: 9, foot: 'right', heightScale: 1.02 },
    { team: 'away', role: 'FW_R', num: 9, foot: 'right', heightScale: 1.02 },
  ];

  const fovRad = (visionFovDeg * Math.PI) / 180;
  return roster.map((r) => ({
    id: `${r.team}_${r.role}`,
    team: r.team,
    role: r.role,
    number: r.num,
    preferredFoot: r.foot,
    heightScale: r.heightScale,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    yaw: r.team === 'home' ? Math.PI / 2 : -Math.PI / 2,
    targetYaw: r.team === 'home' ? Math.PI / 2 : -Math.PI / 2,
    lean: 0,
    animState: r.role === 'GK' ? 'gkReady' : 'idle',
    animTime: rng() * 5,
    actionTimer: 0,
    actionDuration: 0,
    activeFoot: r.foot,
    stamina: 100,
    cooldown: 0,
    headerCooldown: 0,
    diveCooldown: 0,
    stumbleTimer: 0,
    intentX: 0,
    intentZ: 0,
    intentTimer: 0,
    markingTargetId: null,
    visionFovRad: fovRad,
    hasGKCommand: null,
    isEjected: false,
    offballRun: null,
    legPowerPct: 0,
    legPowerTimer: 0,
    armContactLeft: 0,
    armContactRight: 0,
    lastActionLabel: 'Sẵn sàng',
  }));
}

export function buildLiveMatchSnapshot(state: {
  homeScore: number;
  awayScore: number;
  clockSec: number;
  half: 1 | 2;
  firstHalfKickoffTeam: TeamId;
  kickoffTeam: TeamId;
  lastGoalTeam: TeamId | null;
  lastShot: ShotTelemetry | null;
  lastPass?: PassTelemetry | null;
  aiFocusSummary: string;
  ball: BallEntity;
  players: PlayerEntity[];
  referee: RefereeState;
  rngState?: number;
  runtime?: LiveMatchSnapshot['runtime'];
}): LiveMatchSnapshot {
  return {
    version: 1,
    savedAt: Date.now(),
    ...(typeof state.rngState === 'number' ? { rngState: state.rngState } : {}),
    homeScore: state.homeScore,
    awayScore: state.awayScore,
    clockSec: state.clockSec,
    half: state.half,
    firstHalfKickoffTeam: state.firstHalfKickoffTeam,
    kickoffTeam: state.kickoffTeam,
    lastGoalTeam: state.lastGoalTeam,
    lastShot: state.lastShot ? { ...state.lastShot } : null,
    lastPass: state.lastPass ? { ...state.lastPass } : null,
    aiFocusSummary: state.aiFocusSummary,
    ball: { ...state.ball },
    players: state.players.map((p) => ({
      ...p,
      hasGKCommand: p.hasGKCommand ? { ...p.hasGKCommand } : null,
      offballRun: p.offballRun ? { ...p.offballRun } : null,
      ...(p.gkShotRead ? { gkShotRead: { ...p.gkShotRead } } : {}),
    })),
    referee: {
      ...state.referee,
      setPiecePos: { ...state.referee.setPiecePos },
      wallPlayerIds: [...state.referee.wallPlayerIds],
      yellowCards: { ...state.referee.yellowCards },
      redCards: { ...(state.referee.redCards ?? {}) },
      hiddenCardNotes: { ...(state.referee.hiddenCardNotes ?? {}) },
      advantageState: state.referee.advantageState
        ? {
            ...state.referee.advantageState,
            foulPos: { ...state.referee.advantageState.foulPos },
          }
        : null,
    },
    ...(state.runtime
      ? {
          runtime: {
            ...state.runtime,
            ...(state.runtime.goalTurnState
              ? { goalTurnState: structuredClone(state.runtime.goalTurnState) }
              : {}),
            ...(state.runtime.giveAndGoState
              ? { giveAndGoState: structuredClone(state.runtime.giveAndGoState) }
              : {}),
            ...(state.runtime.exhaustedIds
              ? { exhaustedIds: [...state.runtime.exhaustedIds] }
              : {}),
            ...(state.runtime.sprintRampById
              ? { sprintRampById: { ...state.runtime.sprintRampById } }
              : {}),
            ...(state.runtime.fastDribbleUntilById
              ? { fastDribbleUntilById: { ...state.runtime.fastDribbleUntilById } }
              : {}),
            ...(state.runtime.prevDesiredDirById
              ? { prevDesiredDirById: structuredClone(state.runtime.prevDesiredDirById) }
              : {}),
            ...(state.runtime.telemetry
              ? {
                  telemetry: {
                    home: { ...state.runtime.telemetry.home },
                    away: { ...state.runtime.telemetry.away },
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

function sanitizeTelemetry(raw: unknown): TeamTacticalTelemetry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<TeamTacticalTelemetry>;
  const nonNeg = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0);
  return {
    passesAttempted: Math.round(nonNeg(r.passesAttempted)),
    passesCompleted: Math.round(nonNeg(r.passesCompleted)),
    midfieldTurnovers: Math.round(nonNeg(r.midfieldTurnovers)),
    countersConceded: Math.round(nonNeg(r.countersConceded)),
    shotsAttempted: Math.round(nonNeg(r.shotsAttempted)),
    shotsBlocked: Math.round(nonNeg(r.shotsBlocked)),
    shotsSavedOrMissed: Math.round(nonNeg(r.shotsSavedOrMissed)),
    staminaSamples: Math.round(nonNeg(r.staminaSamples)),
    staminaSum: nonNeg(r.staminaSum),
    lowStaminaSec: nonNeg(r.lowStaminaSec),
  };
}

export function validateAndRestoreSnapshot(
  snapshot: LiveMatchSnapshot,
  basePlayers: PlayerEntity[],
  config: BookGameConfig
): RestoredMatchState | null {
  if (!snapshot || snapshot.version !== 1) return null;
  if (
    !Number.isFinite(snapshot.homeScore) ||
    !Number.isFinite(snapshot.awayScore) ||
    !Number.isFinite(snapshot.clockSec) ||
    (snapshot.half !== 1 && snapshot.half !== 2)
  ) {
    return null;
  }

  const sb = snapshot.ball;
  if (
    !sb ||
    !Number.isFinite(sb.x) ||
    !Number.isFinite(sb.y) ||
    !Number.isFinite(sb.z) ||
    !Number.isFinite(sb.vx) ||
    !Number.isFinite(sb.vy) ||
    !Number.isFinite(sb.vz)
  ) {
    return null;
  }

  const sr = snapshot.referee;
  if (
    !sr ||
    !Number.isFinite(sr.x) ||
    !Number.isFinite(sr.z) ||
    !Number.isFinite(sr.yaw) ||
    !Number.isFinite(sr.phaseTimer)
  ) {
    return null;
  }

  if (!Array.isArray(snapshot.players) || snapshot.players.length !== basePlayers.length) {
    return null;
  }

  const byId = new Map<string, PlayerEntity>();
  for (const sp of snapshot.players) {
    if (
      !sp ||
      typeof sp.id !== 'string' ||
      !Number.isFinite(sp.x) ||
      !Number.isFinite(sp.y) ||
      !Number.isFinite(sp.z) ||
      !Number.isFinite(sp.vx) ||
      !Number.isFinite(sp.vy) ||
      !Number.isFinite(sp.vz) ||
      !Number.isFinite(sp.yaw)
    ) {
      return null;
    }
    byId.set(sp.id, sp);
  }

  const fovRad = (config.outfieldAI.visionFovDeg * Math.PI) / 180;
  const restoredPlayers: PlayerEntity[] = [];
  for (const baseP of basePlayers) {
    const sp = byId.get(baseP.id);
    if (!sp) return null;
    restoredPlayers.push({
      ...baseP,
      x: clamp(sp.x, -HALF_L - 1.5, HALF_L + 1.5),
      y: Math.max(0, Number.isFinite(sp.y) ? sp.y : 0),
      z: clamp(sp.z, -HALF_W - 1.5, HALF_W + 1.5),
      vx: Number.isFinite(sp.vx) ? sp.vx : 0,
      vy: Number.isFinite(sp.vy) ? sp.vy : 0,
      vz: Number.isFinite(sp.vz) ? sp.vz : 0,
      yaw: normalizeAngle(sp.yaw),
      targetYaw: Number.isFinite(sp.targetYaw) ? normalizeAngle(sp.targetYaw) : normalizeAngle(sp.yaw),
      lean: Number.isFinite(sp.lean) ? clamp(sp.lean, -0.35, 0.35) : 0,
      animState: sp.animState || (baseP.role === 'GK' ? 'gkReady' : 'idle'),
      animTime: Number.isFinite(sp.animTime) ? sp.animTime : 0,
      actionTimer: Math.max(0, Number.isFinite(sp.actionTimer) ? sp.actionTimer : 0),
      actionDuration: Math.max(0, Number.isFinite(sp.actionDuration) ? sp.actionDuration : 0),
      activeFoot: sp.activeFoot === 'left' || sp.activeFoot === 'right' ? sp.activeFoot : baseP.preferredFoot,
      stamina: clamp(Number.isFinite(sp.stamina) ? sp.stamina : 100, 0, 100),
      cooldown: Math.max(0, Number.isFinite(sp.cooldown) ? sp.cooldown : 0),
      headerCooldown: Math.max(0, Number.isFinite(sp.headerCooldown) ? sp.headerCooldown : 0),
      diveCooldown: Math.max(0, Number.isFinite(sp.diveCooldown) ? sp.diveCooldown : 0),
      stumbleTimer: Math.max(0, Number.isFinite(sp.stumbleTimer) ? sp.stumbleTimer : 0),
      intentX: Number.isFinite(sp.intentX) ? sp.intentX : sp.x,
      intentZ: Number.isFinite(sp.intentZ) ? sp.intentZ : sp.z,
      intentTimer: Math.max(0, Number.isFinite(sp.intentTimer) ? sp.intentTimer : 0),
      markingTargetId: typeof sp.markingTargetId === 'string' ? sp.markingTargetId : null,
      visionFovRad: fovRad,
      hasGKCommand:
        sp.hasGKCommand &&
        Number.isFinite(sp.hasGKCommand.targetX) &&
        Number.isFinite(sp.hasGKCommand.targetZ) &&
        Number.isFinite(sp.hasGKCommand.ttl)
          ? { ...sp.hasGKCommand }
          : null,
      offballRun:
        sp.offballRun &&
        typeof sp.offballRun.pattern === 'string' &&
        Number.isFinite(sp.offballRun.targetX) &&
        Number.isFinite(sp.offballRun.targetZ) &&
        Number.isFinite(sp.offballRun.untilSec)
          ? { ...sp.offballRun }
          : null,
      isEjected: Boolean(sp.isEjected),
      legPowerPct:
        typeof sp.legPowerPct === 'number' && Number.isFinite(sp.legPowerPct)
          ? clamp(sp.legPowerPct, 0, 100)
          : 0,
      legPowerTimer:
        typeof sp.legPowerTimer === 'number' && Number.isFinite(sp.legPowerTimer)
          ? clamp(sp.legPowerTimer, 0, 2)
          : 0,
      armContactLeft:
        typeof sp.armContactLeft === 'number' && Number.isFinite(sp.armContactLeft)
          ? clamp(sp.armContactLeft, 0, 1)
          : 0,
      armContactRight:
        typeof sp.armContactRight === 'number' && Number.isFinite(sp.armContactRight)
          ? clamp(sp.armContactRight, 0, 1)
          : 0,
      ...(typeof sp.gkDiveTargetY === 'number' && Number.isFinite(sp.gkDiveTargetY)
        ? { gkDiveTargetY: sp.gkDiveTargetY }
        : {}),
      ...(sp.gkShotRead &&
      typeof sp.gkShotRead === 'object' &&
      Number.isFinite(sp.gkShotRead.lastVx) &&
      Number.isFinite(sp.gkShotRead.lastVz) &&
      Number.isFinite(sp.gkShotRead.delayLeft) &&
      Number.isFinite(sp.gkShotRead.errZ) &&
      Number.isFinite(sp.gkShotRead.errY)
        ? {
            gkShotRead: {
              shooterId: typeof sp.gkShotRead.shooterId === 'string' ? sp.gkShotRead.shooterId : null,
              lastVx: sp.gkShotRead.lastVx,
              lastVz: sp.gkShotRead.lastVz,
              delayLeft: Math.min(1, Math.max(0, sp.gkShotRead.delayLeft)),
              errZ: Math.min(1.5, Math.max(-1.5, sp.gkShotRead.errZ)),
              errY: Math.min(1.0, Math.max(-1.0, sp.gkShotRead.errY)),
              wrongFooted: Boolean(sp.gkShotRead.wrongFooted),
            },
          }
        : {}),
      lastActionLabel: typeof sp.lastActionLabel === 'string' ? sp.lastActionLabel : 'Sẵn sàng',
    });
  }

  const halfDurationSec = config.referee.matchDurationSec * 0.5;
  const minClock = snapshot.half === 2 ? halfDurationSec : 0;
  const maxClock = snapshot.half === 2 ? config.referee.matchDurationSec : halfDurationSec;
  const phase: MatchPhase = VALID_PHASES.includes(sr.phase) ? sr.phase : 'PLAY';

  return {
    players: restoredPlayers,
    homeScore: Math.max(0, Math.round(snapshot.homeScore)),
    awayScore: Math.max(0, Math.round(snapshot.awayScore)),
    half: snapshot.half,
    clockSec: clamp(snapshot.clockSec, minClock, maxClock),
    ...(typeof snapshot.rngState === 'number' && Number.isFinite(snapshot.rngState) ? { rngState: snapshot.rngState >>> 0 } : {}),
    firstHalfKickoffTeam: snapshot.firstHalfKickoffTeam === 'away' ? 'away' : 'home',
    kickoffTeam: snapshot.kickoffTeam === 'away' ? 'away' : 'home',
    lastGoalTeam: snapshot.lastGoalTeam === 'home' || snapshot.lastGoalTeam === 'away' ? snapshot.lastGoalTeam : null,
    lastShot: snapshot.lastShot
      ? {
          ...snapshot.lastShot,
          // Reset timestamp to a finite distant-past value so restored telemetry doesn't flash on reload
          timestamp: -1_000_000_000,
        }
      : null,
    lastPass: snapshot.lastPass
      ? {
          ...snapshot.lastPass,
          timestamp: -1_000_000_000,
        }
      : null,
    aiFocusSummary: typeof snapshot.aiFocusSummary === 'string' ? snapshot.aiFocusSummary : 'Tiếp tục trận đấu 5v5',
    ball: {
      x: clamp(sb.x, -HALF_L - 2.5, HALF_L + 2.5),
      y: Math.max(0.13, Number.isFinite(sb.y) ? sb.y : 0.13),
      z: clamp(sb.z, -HALF_W - 2.5, HALF_W + 2.5),
      vx: sb.vx,
      vy: sb.vy,
      vz: sb.vz,
      spinX: Number.isFinite(sb.spinX) ? sb.spinX : 0,
      spinY: Number.isFinite(sb.spinY) ? sb.spinY : 0,
      spinZ: Number.isFinite(sb.spinZ) ? sb.spinZ : 0,
      radius: 0.13,
      lastTouchTeam: sb.lastTouchTeam === 'home' || sb.lastTouchTeam === 'away' ? sb.lastTouchTeam : null,
      lastTouchPlayerId: typeof sb.lastTouchPlayerId === 'string' ? sb.lastTouchPlayerId : null,
      passTargetId: typeof sb.passTargetId === 'string' ? sb.passTargetId : null,
      passProtectTimer: Math.max(0, Number.isFinite(sb.passProtectTimer) ? sb.passProtectTimer : 0),
      isDecisiveAssist: Boolean(sb.isDecisiveAssist),
      isFootPass: Boolean(sb.isFootPass),
      inGKHandsId: typeof sb.inGKHandsId === 'string' ? sb.inGKHandsId : null,
      gkHoldTimer: Math.max(0, Number.isFinite(sb.gkHoldTimer) ? sb.gkHoldTimer : 0),
      ...(typeof sb.cornerCrossTimer === 'number' && Number.isFinite(sb.cornerCrossTimer)
        ? { cornerCrossTimer: Math.max(0, sb.cornerCrossTimer) }
        : {}),
      ...(typeof sb.cornerOriginZ === 'number' && Number.isFinite(sb.cornerOriginZ)
        ? { cornerOriginZ: clamp(sb.cornerOriginZ, -HALF_W - 2.5, HALF_W + 2.5) }
        : {}),
      ...(sb.cornerAttackTeam !== undefined
        ? {
            cornerAttackTeam:
              sb.cornerAttackTeam === 'home' || sb.cornerAttackTeam === 'away' ? sb.cornerAttackTeam : null,
          }
        : {}),
    },
    referee: {
      x: clamp(sr.x, -HALF_L - 2, HALF_L + 2),
      z: clamp(sr.z, -HALF_W - 2, HALF_W + 2),
      yaw: normalizeAngle(sr.yaw),
      phase,
      phaseTimer: Math.max(0, sr.phaseTimer),
      setPieceTeam: sr.setPieceTeam === 'away' ? 'away' : 'home',
      setPiecePos:
        sr.setPiecePos && Number.isFinite(sr.setPiecePos.x) && Number.isFinite(sr.setPiecePos.y) && Number.isFinite(sr.setPiecePos.z)
          ? { ...sr.setPiecePos }
          : { x: 0, y: 0.13, z: 0 },
      takerId: typeof sr.takerId === 'string' ? sr.takerId : null,
      lastCall: typeof sr.lastCall === 'string' ? sr.lastCall : 'Tiếp tục thi đấu',
      lastCallType:
        sr.lastCallType === 'foul' || sr.lastCallType === 'goal' || sr.lastCallType === 'setpiece' ? sr.lastCallType : 'info',
      wallPlayerIds: Array.isArray(sr.wallPlayerIds) ? sr.wallPlayerIds.filter((id) => typeof id === 'string') : [],
      yellowCards: sr.yellowCards && typeof sr.yellowCards === 'object' ? { ...sr.yellowCards } : {},
      redCards: sr.redCards && typeof sr.redCards === 'object' ? { ...sr.redCards } : {},
      hiddenCardNotes: sr.hiddenCardNotes && typeof sr.hiddenCardNotes === 'object' ? { ...sr.hiddenCardNotes } : {},
      advantageState:
        sr.advantageState &&
        typeof sr.advantageState.offenderId === 'string' &&
        Number.isFinite(sr.advantageState.untilSec)
          ? {
              ...sr.advantageState,
              foulPos: { ...sr.advantageState.foulPos },
            }
          : null,
    },
    ...(snapshot.runtime && typeof snapshot.runtime === 'object'
      ? {
          runtime: {
            lastCarrierId:
              typeof snapshot.runtime.lastCarrierId === 'string' ? snapshot.runtime.lastCarrierId : null,
            carrierTouchCount: Number.isFinite(snapshot.runtime.carrierTouchCount)
              ? Math.max(0, Math.round(snapshot.runtime.carrierTouchCount))
              : 0,
            lastPassFromId:
              typeof snapshot.runtime.lastPassFromId === 'string' ? snapshot.runtime.lastPassFromId : null,
            lastPassSimSec: Number.isFinite(snapshot.runtime.lastPassSimSec)
              ? snapshot.runtime.lastPassSimSec
              : -10,
            tickCount: Number.isFinite(snapshot.runtime.tickCount)
              ? Math.max(0, Math.round(snapshot.runtime.tickCount))
              : 0,
            ...(snapshot.runtime.goalTurnState && typeof snapshot.runtime.goalTurnState === 'object'
              ? {
                  goalTurnState: Object.fromEntries(
                    Object.entries(snapshot.runtime.goalTurnState).filter(
                      ([, v]) => v && typeof v === 'object' && Number.isFinite(v.targetYaw) && Number.isFinite(v.untilSec)
                    )
                  ),
                }
              : {}),
            ...(snapshot.runtime.giveAndGoState && typeof snapshot.runtime.giveAndGoState === 'object'
              ? {
                  giveAndGoState: Object.fromEntries(
                    Object.entries(snapshot.runtime.giveAndGoState).filter(
                      ([, v]) =>
                        v &&
                        typeof v === 'object' &&
                        typeof v.partnerId === 'string' &&
                        Number.isFinite(v.targetX) &&
                        Number.isFinite(v.targetZ) &&
                        Number.isFinite(v.untilSec)
                    )
                  ),
                }
              : {}),
            ...(Array.isArray(snapshot.runtime.exhaustedIds)
              ? { exhaustedIds: snapshot.runtime.exhaustedIds.filter((id) => typeof id === 'string') }
              : {}),
            ...(snapshot.runtime.sprintRampById && typeof snapshot.runtime.sprintRampById === 'object'
              ? {
                  sprintRampById: Object.fromEntries(
                    Object.entries(snapshot.runtime.sprintRampById).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
                  ),
                }
              : {}),
            ...(snapshot.runtime.fastDribbleUntilById && typeof snapshot.runtime.fastDribbleUntilById === 'object'
              ? {
                  fastDribbleUntilById: Object.fromEntries(
                    Object.entries(snapshot.runtime.fastDribbleUntilById).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
                  ),
                }
              : {}),
            ...(snapshot.runtime.prevDesiredDirById && typeof snapshot.runtime.prevDesiredDirById === 'object'
              ? {
                  prevDesiredDirById: Object.fromEntries(
                    Object.entries(snapshot.runtime.prevDesiredDirById).filter(
                      ([, v]) => v && typeof v === 'object' && Number.isFinite(v.x) && Number.isFinite(v.z)
                    )
                  ),
                }
              : {}),
            ...(typeof snapshot.runtime.setPieceWaitCap === 'number' && Number.isFinite(snapshot.runtime.setPieceWaitCap)
              ? { setPieceWaitCap: Math.max(0, snapshot.runtime.setPieceWaitCap) }
              : {}),
            ...(typeof snapshot.runtime.throwInObsElapsed === 'number' && Number.isFinite(snapshot.runtime.throwInObsElapsed)
              ? { throwInObsElapsed: Math.max(0, snapshot.runtime.throwInObsElapsed) }
              : {}),
            ...(typeof snapshot.runtime.setPieceWhistleBlown === 'boolean'
              ? { setPieceWhistleBlown: snapshot.runtime.setPieceWhistleBlown }
              : {}),
            ...(snapshot.runtime.telemetry
              ? (() => {
                  const homeTel = sanitizeTelemetry(snapshot.runtime.telemetry.home);
                  const awayTel = sanitizeTelemetry(snapshot.runtime.telemetry.away);
                  return homeTel && awayTel ? { telemetry: { home: homeTel, away: awayTel } } : {};
                })()
              : {}),
          },
        }
      : {}),
  };
}
