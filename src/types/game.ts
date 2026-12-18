export type TeamId = 'home' | 'away';

export type TacticalRole = 'GK' | 'CB' | 'MF' | 'FW_L' | 'FW_R';

export type PreferredFoot = 'left' | 'right';

export type PlayerAnimState =
  | 'idle'
  | 'run'
  | 'sprint'
  | 'dribble'
  | 'jockey'
  | 'pass'
  | 'shoot'
  | 'jump'
  | 'header'
  | 'tackle'
  | 'slide'
  | 'nutmegged'
  | 'gkReady'
  | 'gkDiveLeftLow'
  | 'gkDiveRightLow'
  | 'gkDiveLeftDiagLow'
  | 'gkDiveRightDiagLow'
  | 'gkDiveLeftMid'
  | 'gkDiveRightMid'
  | 'gkDiveLeftDiagHigh'
  | 'gkDiveRightDiagHigh'
  | 'gkDiveLeftHigh'
  | 'gkDiveRightHigh'
  | 'gkJumpParry'
  | 'gkFall'
  | 'gkSpread1v1'
  | 'gkLegSave'
  | 'gkThrow'
  | 'gkPunt';

export type MatchPhase =
  | 'KICKOFF'
  | 'PLAY'
  | 'THROW_IN'
  | 'CORNER'
  | 'GOAL_KICK'
  | 'FREE_KICK'
  | 'PENALTY'
  | 'GOAL_CELEBRATION'
  | 'HALFTIME'
  | 'FULLTIME';

export type ShotPowerTier = 'LIGHT' | 'MEDIUM' | 'HIGH';

export type ShotStyle =
  | 'PLACED_LIGHT'
  | 'FINESSE_CURVE'
  | 'LOW_DRIVEN'
  | 'POWER_ROCKET'
  | 'CHIP_LOB'
  | 'VOLLEY_HEADER';

export type HeaderMode = 'HEADER_LOB' | 'HEADER_POWER';

export type OffballRunPattern =
  | 'WING_HUG'
  | 'WING_SPLIT'
  | 'DIAGONAL_BOX_CUT'
  | 'DUAL_DECOY'
  | 'DUAL_PENETRATE'
  | 'FAST_BREAK_PENETRATE';

export type ShotNoteStatus = 'ACTIVE' | 'AVOID_FAILED';

export interface StyleOutcomeStat {
  successCount: number;
  failCount: number;
}

export interface AIShotNote {
  version?: number;
  situationKey: string;
  situationLabel: string;
  status: ShotNoteStatus;
  activeStyle: ShotStyle;
  avoidStyles: ShotStyle[];
  points: number; // +2 per goal, -1 on fail, max 10 — applies directly to AI precision & choice
  howScored: string;
  successCount: number;
  failCount: number;
  failStreak: number;
  styleStats?: Partial<Record<ShotStyle, StyleOutcomeStat>>;
  skillXp?: number;
  emaSuccessRate?: number;
  powerBias?: number;
  angleSafetyBias?: number;
  lastUpdatedAt: number;
}

export interface ShotStyleCatalogEntry {
  style: ShotStyle;
  title: string;
  tierLabel: string;
  trigger: string;
  trajectory: string;
}

export type PassStyle =
  | 'SHORT_SAFE'
  | 'MEDIUM_RELAY'
  | 'LONG_DIRECT'
  | 'THROUGH_GROUND'
  | 'THROUGH_LOB'
  | 'BACK_SHIELD_PASS'
  | 'SQUARE_CROSS';

export interface AIPassNote {
  version?: number;
  situationKey: string;
  situationLabel: string;
  status: ShotNoteStatus;
  activeStyle: PassStyle;
  avoidStyles: PassStyle[];
  points: number; // +2 per clean teammate-foot pass, -1 on fail, max 10
  speedAdjustMult?: number; // Learned pass power multiplier calibrated by short/overhit feedback
  lastReason: string;
  lessonNote: string;
  successCount: number;
  failCount: number;
  failStreak: number;
  styleStats?: Partial<Record<PassStyle, StyleOutcomeStat>>;
  skillXp?: number;
  emaSuccessRate?: number;
  powerBias?: number;
  leadBias?: number;
  lastUpdatedAt: number;
}

export interface PassStyleCatalogEntry {
  style: PassStyle;
  title: string;
  tierLabel: string;
  trigger: string;
  trajectory: string;
}

export type DribbleStyle =
  | 'FIND_PASS_SEAM'
  | 'ESCAPE_CHOP'
  | 'SPACE_ADVANCE'
  | 'ATTACK_BREAKTHROUGH'
  | 'NUTMEG_DRIBBLE';

export interface AIDribbleNote {
  version?: number;
  situationKey: string;
  situationLabel: string;
  status: ShotNoteStatus;
  activeStyle: DribbleStyle;
  avoidStyles: DribbleStyle[];
  points: number; // +2 per dribble that survives & opens a passing seam ("khe sơ hở"), -1 on fail, max 10
  lastReason: string;
  lessonNote: string;
  successCount: number;
  failCount: number;
  failStreak: number;
  styleStats?: Partial<Record<DribbleStyle, StyleOutcomeStat>>;
  skillXp?: number;
  emaSuccessRate?: number;
  lastUpdatedAt: number;
}

export type GKSkillCategory =
  | 'SAVE_NEAR_LOW'
  | 'SAVE_FAR_CURVE'
  | 'SAVE_HIGH_TOP_A'
  | 'CLOSE_1V1'
  | 'DISTRIBUTE_SHORT'
  | 'DISTRIBUTE_LONG';

export interface GKSkillNote {
  version?: number;
  situationKey: GKSkillCategory;
  situationLabel: string;
  status: ShotNoteStatus;
  points: number;
  skillXp: number;
  emaSuccessRate: number;
  rushAggressionBias: number;
  curveReadGain: number;
  dangerZoneBias: number;
  distPowerBias: number;
  lastReason: string;
  lessonNote: string;
  successCount: number;
  failCount: number;
  failStreak: number;
  lastUpdatedAt: number;
}

export interface DribbleStyleCatalogEntry {
  style: DribbleStyle;
  title: string;
  tierLabel: string;
  trigger: string;
  trajectory: string;
}

export type CameraPreset = 'BROADCAST' | 'TACTICAL' | 'PITCH_SIDE' | 'FOLLOW_BALL' | 'FREE_ORBIT';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface BookGameConfig {
  saveVersion: number;
  outfieldAI: {
    maxActivePressers: number;       // Anti-swarming: max players chasing ball at once per team (1-2)
    passLaneSafetyWeight: number;    // 0.2..1.0: preference for high-success safe lanes
    throughBallTrigger: number;      // 0.2..1.0: tendency to play chọc khe / chọc khe bổng
    shotThreshold: number;           // 0.15..0.85: min goal opening score to shoot
    squareCrossBonus: number;        // 0.05..0.5: how eagerly FW squares ("căn ngang") to better FW
    dribbleUnmarkedDist: number;     // meters of clear space to keep dribbling
    dribbleToCloseShotDist: number;  // meters: when clear ahead and distGoal > this, dribble closer before shooting (0 = off)
    nutmegAttemptRate: number;       // 0..0.65: chance to attempt xỏ háng when defender lunges
    cbLastManSlideDist: number;      // meters: CB emergency slide tackle range when breached
    fwHelpDefenseTrigger: number;    // 0..1: deep ball depth triggering 1 FW to drop help CB
    fwDualRunSpread: number;         // meters: lateral separation for dual-FW runs ("chạy chỗ kép")
    visionFovDeg: number;            // degrees: realistic forward FOV cone for scanning teammates/lanes
    offballCommitSec: number;        // seconds: natural off-ball pocket hold/wait cadence (anti-jitter)
    headerCooldownSec: number;       // seconds: cooldown between aerial headers to prevent spam
  };
  gkAI: {
    rush1v1TriggerDist: number;      // meters: when attacker breaks behind CB inside this dist
    angleNarrowStrength: number;     // 0.3..1.0: bisector positioning ("khép góc")
    baitOpenBias: number;            // 0..0.4: subtle offset ("mở góc bẫy bắt bài")
    parryPowerThreshold: number;     // m/s ball speed above which GK parries ("hất banh") vs catches
    safePassMinDist: number;         // meters: GK refuses short pass to teammate closer than this to threat
    handReachMeters: number;         // meters: physical arm reach envelope (shots beyond reach score!)
    allowCbCommand: boolean;         // GK can temporarily instruct CB to cover far post angle
  };
  referee: {
    foulStrictness: number;          // 0.2..1.0: sensitivity for bad tackles/slide fouls
    fairPlayRadius: number;          // meters: locked buffer around set-piece taker
    wallDistance: number;            // meters: free kick wall distance (not penalty)
    wallSize: number;                // 1..3 players in free kick wall
    matchDurationSec: number;        // total match length in simulation seconds
  };
  physics: {
    gravity: number;
    turfFriction: number;
    ballRestitution: number;
    postureAlignmentWeight: number;  // 0.3..1.0: how much body facing affects shot power
    weakFootFactor: number;          // 0.65..0.95: multiplier when shooting/passing with non-preferred foot
    lightShotSpeed: number;          // m/s
    mediumShotSpeed: number;         // m/s
    highShotSpeed: number;           // m/s
    lightPassSpeed: number;          // m/s (separate pass power tier - Light)
    mediumPassSpeed: number;         // m/s (separate pass power tier - Medium)
    highPassSpeed: number;           // m/s (separate pass power tier - High)
  };
}

export interface PlayerEntity {
  id: string;
  team: TeamId;
  role: TacticalRole;
  number: number;
  preferredFoot: PreferredFoot;
  heightScale: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;             // Facing direction in radians (0 = +Z, Math.PI/2 = +X)
  targetYaw: number;
  lean: number;            // Lateral turn lean
  animState: PlayerAnimState;
  animTime: number;
  actionTimer: number;
  actionDuration: number;
  activeFoot: PreferredFoot;
  stamina: number;         // 0..100
  cooldown: number;        // touch/kick cooldown
  headerCooldown: number;  // prevents header ping-pong spam
  diveCooldown: number;    // prevents GK dive spam
  stumbleTimer: number;    // nutmegged / knocked recovery
  intentX: number;         // committed off-ball tactical destination X
  intentZ: number;         // committed off-ball tactical destination Z
  intentTimer: number;     // remaining hold/wait commitment before re-evaluating
  markingTargetId: string | null; // opponent id currently marked when defending
  visionFovRad: number;    // hidden realistic FOV cone width (radians)
  gkDiveTargetY?: number;  // predicted ball height timed by GK during active dive
  gkShotRead?: {
    shooterId: string | null;
    lastVx: number;
    lastVz: number;
    delayLeft: number;
    errZ: number;
    errY: number;
    wrongFooted: boolean;
  };
  hasGKCommand?: {
    targetX: number;
    targetZ: number;
    ttl: number;
  } | null;
  offballRun?: {
    pattern: OffballRunPattern;
    partnerId?: string;
    targetX: number;
    targetZ: number;
    untilSec: number;
  } | null;
  isEjected?: boolean;
  legPowerPct?: number;    // 0..100 unified leg power (pass & shoot for outfield; pass-only for GK)
  legPowerTimer?: number;  // > 0 while overhead 4-color mini leg-power bar is visible
  armContactLeft?: number; // 0..1 arm tuck intensity on left side when close to other players
  armContactRight?: number;// 0..1 arm tuck intensity on right side when close to other players
  lastActionLabel: string;
}

export interface BallEntity {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  spinX: number;
  spinY: number;
  spinZ: number;
  radius: number;
  lastTouchTeam: TeamId | null;
  lastTouchPlayerId: string | null;
  passTargetId: string | null;
  passProtectTimer: number;
  isDecisiveAssist?: boolean;
  isFootPass?: boolean;
  inGKHandsId: string | null;
  gkHoldTimer: number;
  cornerCrossTimer?: number;
  cornerOriginZ?: number;
  cornerAttackTeam?: TeamId | null;
}

export interface RefereeState {
  x: number;
  z: number;
  yaw: number;
  phase: MatchPhase;
  phaseTimer: number;
  setPieceTeam: TeamId;
  setPiecePos: Vec3;
  takerId: string | null;
  lastCall: string;
  lastCallType: 'info' | 'foul' | 'goal' | 'setpiece';
  wallPlayerIds: string[];
  yellowCards: Record<string, number>;
  redCards?: Record<string, number>;
  hiddenCardNotes?: Record<string, number>;
  advantageState?: {
    fouledTeam: TeamId;
    foulPos: Vec3;
    foulPhase: 'FREE_KICK' | 'PENALTY';
    offenderId: string;
    untilSec: number;
    label: string;
    isSlide: boolean;
  } | null;
}

export interface ShotTelemetry {
  playerId: string;
  team: TeamId;
  powerPct: number;       // 0..100
  tier: ShotPowerTier;
  shotStyle?: ShotStyle;
  shotStyleLabel?: string;
  curveDirection?: 'LEFT' | 'RIGHT' | 'NONE';
  shotHeightMode?: 'LOW' | 'MID' | 'HIGH';
  isOneTouch?: boolean;
  goalProbPct?: number;
  bestCornerLabel?: string;
  shotCornerZone?: 'NEAR' | 'CENTER' | 'FAR';
  shotHeightTier?: 'LOW' | 'MID' | 'TOP_A';
  headerType?: HeaderMode;
  accuracyPct: number;
  foot: PreferredFoot;
  postureAligned: boolean;
  timestamp: number;
}

export interface PassTelemetry {
  playerId: string;
  team: TeamId;
  powerPct: number;       // 0..100
  tier: ShotPowerTier;
  passStyleLabel: string;
  accuracyPct: number;
  foot: PreferredFoot;
  distanceMeters: number;
  isLoft: boolean;
  timestamp: number;
}

export interface RadarPlayerMarker {
  id: string;
  team: TeamId;
  role: TacticalRole;
  number: number;
  x: number;
  z: number;
  hasBall: boolean;
}

export interface TeamTacticalTelemetry {
  passesAttempted: number;
  passesCompleted: number;
  midfieldTurnovers: number;
  countersConceded: number;
  shotsAttempted: number;
  shotsBlocked: number;
  shotsSavedOrMissed: number;
  staminaSamples: number;
  staminaSum: number;
  lowStaminaSec: number;
}

export interface TeamTacticalSummary {
  passesAttempted: number;
  passesCompleted: number;
  passAccuracyPct: number;
  midfieldTurnovers: number;
  countersConceded: number;
  shotsAttempted: number;
  shotsBlocked: number;
  shotsSavedOrMissed: number;
  avgStaminaPct: number;
  lowStaminaSec: number;
}

export type TacticalSliderTarget =
  | 'outfieldAI.maxActivePressers'
  | 'outfieldAI.passLaneSafetyWeight'
  | 'outfieldAI.throughBallTrigger'
  | 'outfieldAI.shotThreshold'
  | 'outfieldAI.squareCrossBonus'
  | 'outfieldAI.dribbleToCloseShotDist'
  | 'outfieldAI.cbLastManSlideDist'
  | 'outfieldAI.fwHelpDefenseTrigger'
  | 'outfieldAI.offballCommitSec';

export interface TacticalRecommendation {
  id: string;
  team: TeamId;
  title: string;
  reason: string;
  targetKey: TacticalSliderTarget;
  targetLabel: string;
  currentValue: number;
  suggestedValue: number;
  unit?: string;
  severity: 'high' | 'medium';
}

export interface MatchHUDState {
  homeScore: number;
  awayScore: number;
  clockSec: number;
  matchDurationSec: number;
  half: 1 | 2;
  halfDurationSec: number;
  phase: MatchPhase;
  refereeCall: string;
  refereeCallType: 'info' | 'foul' | 'goal' | 'setpiece';
  lastShot: ShotTelemetry | null;
  lastPass?: PassTelemetry | null;
  aiFocusSummary: string;
  isPaused: boolean;
  simSpeed: number;
  ballPos?: { x: number; z: number };
  radarPlayers?: RadarPlayerMarker[];
  teamTelemetry?: Record<TeamId, TeamTacticalSummary>;
  tacticalRecommendations?: TacticalRecommendation[];
}

export interface LiveMatchSnapshot {
  version: 1;
  savedAt: number;
  rngState?: number;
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
  runtime?: {
    lastCarrierId: string | null;
    carrierTouchCount: number;
    lastPassFromId: string | null;
    lastPassSimSec: number;
    tickCount: number;
    goalTurnState?: Record<string, { targetYaw: number; untilSec: number }>;
    giveAndGoState?: Record<string, { partnerId: string; targetX: number; targetZ: number; untilSec: number }>;
    exhaustedIds?: string[];
    sprintRampById?: Record<string, number>;
    fastDribbleUntilById?: Record<string, number>;
    prevDesiredDirById?: Record<string, { x: number; z: number }>;
    setPieceWaitCap?: number;
    throwInObsElapsed?: number;
    setPieceWhistleBlown?: boolean;
    telemetry?: Record<TeamId, TeamTacticalTelemetry>;
  };
}

export interface BookGameSectionDoc {
  id: 'outfield' | 'gk' | 'referee' | 'physics' | 'rules';
  title: string;
  subtitle: string;
  rules: Array<{
    code: string;
    title: string;
    detail: string;
  }>;
}
