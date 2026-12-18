import {
  AIDribbleNote,
  AIPassNote,
  AIShotNote,
  BallEntity,
  DribbleStyle,
  GKSkillCategory,
  GKSkillNote,
  MatchPhase,
  PassStyle,
  PlayerEntity,
  ShotNoteStatus,
  ShotPowerTier,
  ShotStyle,
  StyleOutcomeStat,
  TeamId,
} from '../types/game';
import {
  CURRENT_NOTES_VERSION,
  DRIBBLE_STYLE_LABELS,
  GK_SKILL_LABELS,
  MAX_NOTES_PER_STORE,
  PASS_STYLE_LABELS,
  SHOT_STYLE_LABELS,
  buildCanonicalShotLabel,
  canonicalizeShotSituationKey,
  getShotStylePriorityForKey,
  mergeShotNotes,
  normalizeGKSkillNote,
} from '../config/bookGameDefaults';
import { HALF_L } from '../config/pitchDimensions';
import { clamp, dist2D, pointToSegmentDist } from './mathUtils';

export interface PendingPassRetention {
  team: TeamId;
  situationKey: string;
  passStyle: PassStyle;
  receiverId: string;
  untilSimSec: number;
}

export interface PendingGKDistribution {
  team: TeamId;
  isLong: boolean;
  createdSimSec: number;
}

const EMA_ALPHA = 0.14;

function updateSkillMetrics(
  note: {
    successCount: number;
    failCount: number;
    skillXp?: number;
    emaSuccessRate?: number;
  },
  success: boolean,
  xpGain: number
) {
  const prevEma =
    typeof note.emaSuccessRate === 'number' && Number.isFinite(note.emaSuccessRate)
      ? note.emaSuccessRate
      : (note.successCount + 1) / (note.successCount + note.failCount + 2);
  note.emaSuccessRate = clamp(prevEma * (1 - EMA_ALPHA) + (success ? 1 : 0) * EMA_ALPHA, 0.05, 0.99);
  note.skillXp = Math.max(0, Math.round((note.skillXp ?? 0) + xpGain));
}

function pruneMapToCap<
  T extends { points?: number; skillXp?: number; emaSuccessRate?: number; lastUpdatedAt?: number }
>(map: Map<string, T>) {
  if (map.size <= MAX_NOTES_PER_STORE) return;
  const keep = Array.from(map.entries())
    .sort(([, a], [, b]) => {
      const scoreA = (a.points ?? 0) * 12 + (a.skillXp ?? 0) * 0.4 + (a.emaSuccessRate ?? 0.5) * 15;
      const scoreB = (b.points ?? 0) * 12 + (b.skillXp ?? 0) * 0.4 + (b.emaSuccessRate ?? 0.5) * 15;
      return scoreB - scoreA || (b.lastUpdatedAt ?? 0) - (a.lastUpdatedAt ?? 0);
    })
    .slice(0, MAX_NOTES_PER_STORE);
  map.clear();
  for (const [k, v] of keep) {
    map.set(k, v);
  }
}

export interface PendingShotEvaluation {
  shooterId: string;
  team: TeamId;
  situationKey: string;
  situationLabel: string;
  shotStyle: ShotStyle;
  tier: ShotPowerTier;
  powerPct: number;
  postureAligned: boolean;
  isPenalty: boolean;
  createdSimSec: number;
  touchedEnemyAfterShot: boolean;
}

export interface PendingPassEvaluation {
  passerId: string;
  team: TeamId;
  targetNumber: number | null;
  targetIsGK: boolean;
  passStyle: PassStyle;
  situationKey: string;
  situationLabel: string;
  startX: number;
  startZ: number;
  targetX: number;
  targetZ: number;
  powerPct: number;
  tier: ShotPowerTier;
  initialLaneOpen: number;
  createdSimSec: number;
}

export interface PendingDribbleEvaluation {
  dribblerId: string;
  team: TeamId;
  dribbleStyle: DribbleStyle;
  situationKey: string;
  situationLabel: string;
  startX: number;
  startZ: number;
  initialLane: number;
  maxLaneFound: number;
  touchCount: number;
  foundSeam: boolean;
  createdSimSec: number;
  lastTouchSimSec: number;
}

const ALL_SHOT_STYLES: ShotStyle[] = [
  'PLACED_LIGHT',
  'FINESSE_CURVE',
  'LOW_DRIVEN',
  'POWER_ROCKET',
  'CHIP_LOB',
  'VOLLEY_HEADER',
];

const ALL_PASS_STYLES: PassStyle[] = [
  'SHORT_SAFE',
  'MEDIUM_RELAY',
  'THROUGH_GROUND',
  'THROUGH_LOB',
  'BACK_SHIELD_PASS',
  'LONG_DIRECT',
  'SQUARE_CROSS',
];

const ALL_DRIBBLE_STYLES: DribbleStyle[] = [
  'FIND_PASS_SEAM',
  'ESCAPE_CHOP',
  'SPACE_ADVANCE',
  'ATTACK_BREAKTHROUGH',
  'NUTMEG_DRIBBLE',
];

function pickNextCyclicStyle<T extends string>(
  priority: readonly T[],
  avoidStyles: readonly T[],
  fallback: T
): T {
  for (const style of priority) {
    if (!avoidStyles.includes(style)) return style;
  }
  const last = avoidStyles[avoidStyles.length - 1];
  return priority.find((s) => s !== last) ?? fallback;
}

function rotateZeroPointStyle<T extends string>(
  existing: { activeStyle: T; avoidStyles: T[]; status: ShotNoteStatus; points: number },
  failedStyle: T,
  priority: readonly T[],
  totalStylesCount: number,
  fallback: T
): T {
  if (!existing.avoidStyles.includes(failedStyle)) {
    existing.avoidStyles.push(failedStyle);
  }
  if (existing.avoidStyles.length >= totalStylesCount) {
    existing.avoidStyles = [failedStyle];
  }
  const nextStyle = pickNextCyclicStyle(priority, existing.avoidStyles, fallback);
  existing.status = 'AVOID_FAILED';
  existing.activeStyle = nextStyle;
  existing.points = 0;
  return nextStyle;
}

function deleteNoteEntry<T>(
  map: Map<string, T>,
  situationKey: string,
  getAll: () => T[],
  onChange?: (notes: T[]) => void
) {
  if (map.delete(situationKey)) {
    onChange?.(getAll());
  }
}

function clearNoteEntries<T>(map: Map<string, T>, onChange?: (notes: T[]) => void) {
  if (map.size > 0) {
    map.clear();
    onChange?.([]);
  }
}

function cloneStyleStats<TStyle extends string>(
  stats?: Partial<Record<TStyle, StyleOutcomeStat>>
): Partial<Record<TStyle, StyleOutcomeStat>> | undefined {
  if (!stats) return undefined;
  const out: Partial<Record<TStyle, StyleOutcomeStat>> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(stats) as Array<[TStyle, StyleOutcomeStat | undefined]>) {
    if (!v) continue;
    out[k] = {
      successCount: Math.max(0, Number(v.successCount) || 0),
      failCount: Math.max(0, Number(v.failCount) || 0),
    };
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function recordStyleStat<TStyle extends string>(
  note: { styleStats?: Partial<Record<TStyle, StyleOutcomeStat>> },
  style: TStyle,
  success: boolean
) {
  if (!note.styleStats) {
    note.styleStats = {};
  }
  const bucket = note.styleStats[style] ?? { successCount: 0, failCount: 0 };
  if (success) bucket.successCount += 1;
  else bucket.failCount += 1;
  note.styleStats[style] = bucket;
}

export function classifyPassSituation(
  dist: number,
  laneOpen: number,
  nearestEnemyDist: number,
  forwardGain: number
): { key: string; label: string } {
  const distZone = dist < 8.0 ? 'SHORT' : dist < 13.0 ? 'MEDIUM' : 'LONG';
  const distLabel = distZone === 'SHORT' ? 'Cự ly ngắn (<8m)' : distZone === 'MEDIUM' ? 'Cự ly TB (8–13m)' : 'Chuyền dài (>=13m)';
  const pressKey = nearestEnemyDist < 2.4 ? 'PRESSED' : 'OPEN';
  const pressLabel = pressKey === 'PRESSED' ? 'Bị áp sát' : 'Thoáng bóng';
  const laneKey = laneOpen < 0.62 ? 'TIGHT_LANE' : 'CLEAR_LANE';
  const laneLabel = laneKey === 'TIGHT_LANE' ? 'Khe hẹp có người che' : 'Hành lang thoáng';
  const zoneKey = forwardGain > 0.12 ? 'ATK' : 'BUILD';
  const zoneLabel = zoneKey === 'ATK' ? 'Đẩy tấn công' : 'Giữ nhịp';

  return {
    key: `${distZone}|${pressKey}|${laneKey}|${zoneKey}`,
    label: `${distLabel} · ${pressLabel} · ${laneLabel} · ${zoneLabel}`,
  };
}

export function classifyDribbleSituation(
  p: PlayerEntity,
  dir: number,
  nearestEnemyDist: number,
  curBestLane: number
): { key: string; label: string } {
  const prog = p.x * dir;
  const zoneKey = prog < -5.5 ? 'OWN_HALF' : prog < 5.5 ? 'MIDFIELD' : 'ATTACK_THIRD';
  const zoneLabel =
    zoneKey === 'OWN_HALF' ? 'Sân nhà' : zoneKey === 'MIDFIELD' ? 'Giữa sân' : '1/3 cuối sân';

  const pressKey = nearestEnemyDist < 2.1 ? 'HARD_PRESS' : nearestEnemyDist < 3.6 ? 'LIGHT_PRESS' : 'OPEN';
  const pressLabel =
    pressKey === 'HARD_PRESS' ? 'Áp sát gắt' : pressKey === 'LIGHT_PRESS' ? 'Có người theo' : 'Khoảng trống';

  const laneKey = curBestLane < 0.56 ? 'LANE_BLOCKED' : 'LANE_OPEN';
  const laneLabel = laneKey === 'LANE_BLOCKED' ? 'Đường chuyền bị che' : 'Có góc chuyền';

  return {
    key: `${zoneKey}|${pressKey}|${laneKey}`,
    label: `${zoneLabel} · ${pressLabel} · ${laneLabel}`,
  };
}

export type ShotBallState = 'GROUND' | 'VOLLEY' | 'HEADER';

export function classifyShotSituation(
  p: PlayerEntity,
  dir: number,
  oppGK: PlayerEntity | undefined,
  nearestEnemyDist: number,
  ballHeightOrState: number | ShotBallState = 'GROUND'
): {
  key: string;
  legacyKey: string;
  label: string;
  isGkRushed: boolean;
  distGoal: number;
  shotAngleDeg: number;
  ballState: ShotBallState;
} {
  const oppGoalX = dir * HALF_L;
  const distGoal = dist2D(p.x, p.z, oppGoalX, 0);
  const zoneKey = distGoal < 7.5 ? 'CLOSE' : distGoal <= 13.5 ? 'BOX_EDGE' : 'LONG_RANGE';

  const shotAngleDeg = Math.round(
    (Math.atan2(Math.abs(p.z), Math.max(0.5, Math.abs(oppGoalX - p.x))) * 180) / Math.PI
  );
  // Left/Right symmetric canonical angle band so left & right flanks learn together
  const angleBand =
    shotAngleDeg <= 18 || Math.abs(p.z) <= 2.5
      ? 'CENTER'
      : shotAngleDeg <= 50
        ? 'ANGLED'
        : 'WIDE_ANGLED';
  const legacyAngleKey = Math.abs(p.z) <= 2.6 ? 'CENTER' : 'ANGLED';

  const gkDistFromLine = oppGK ? Math.abs(oppGoalX - oppGK.x) : 0;
  const gkDistToShooter = oppGK ? dist2D(p.x, p.z, oppGK.x, oppGK.z) : 99;
  const isGkRushed = gkDistFromLine > 3.2 || gkDistToShooter < 6.0;
  const gkKey = isGkRushed ? 'GK_RUSHED' : 'GK_SET';

  const pressKey = nearestEnemyDist < 2.6 ? 'PRESSED' : 'OPEN';

  const ballState: ShotBallState =
    typeof ballHeightOrState === 'number'
      ? ballHeightOrState >= 1.15
        ? 'HEADER'
        : ballHeightOrState >= 0.42
          ? 'VOLLEY'
          : 'GROUND'
      : ballHeightOrState;

  const legacyBaseKey = `${zoneKey}|${legacyAngleKey}|${gkKey}|${pressKey}`;
  const legacyKey = ballState === 'GROUND' ? legacyBaseKey : `${legacyBaseKey}|${ballState}`;

  // Consolidate all >13.5m midfield/own-half/wing long shots into LONG_RANGE|GK_SET / LONG_RANGE|GK_RUSHED
  const canonicalBaseKey =
    zoneKey === 'LONG_RANGE'
      ? `LONG_RANGE|${gkKey}`
      : `${zoneKey}|${angleBand}|${gkKey}|${pressKey}`;
  const key = ballState === 'GROUND' ? canonicalBaseKey : `${canonicalBaseKey}|${ballState}`;
  const label = buildCanonicalShotLabel(key);

  return {
    key,
    legacyKey,
    label,
    isGkRushed,
    distGoal,
    shotAngleDeg,
    ballState,
  };
}

export class LearningNotesStore {
  private shotNotesMap: Map<string, AIShotNote> = new Map();
  private passNotesMap: Map<string, AIPassNote> = new Map();
  private dribbleNotesMap: Map<string, AIDribbleNote> = new Map();
  private gkNotesMap: Map<GKSkillCategory, GKSkillNote> = new Map();
  private pendingShot: PendingShotEvaluation | null = null;
  private pendingPass: PendingPassEvaluation | null = null;
  private pendingPassRetention: PendingPassRetention | null = null;
  private pendingDribble: PendingDribbleEvaluation | null = null;
  private pendingGKDistribution: PendingGKDistribution | null = null;

  private onShotNotesChange?: (notes: AIShotNote[]) => void;
  private onPassNotesChange?: (notes: AIPassNote[]) => void;
  private onDribbleNotesChange?: (notes: AIDribbleNote[]) => void;
  private onGKNotesChange?: (notes: GKSkillNote[]) => void;

  constructor(
    initialShotNotes: AIShotNote[] = [],
    onShotNotesChange?: (notes: AIShotNote[]) => void,
    initialPassNotes: AIPassNote[] = [],
    onPassNotesChange?: (notes: AIPassNote[]) => void,
    initialDribbleNotes: AIDribbleNote[] = [],
    onDribbleNotesChange?: (notes: AIDribbleNote[]) => void,
    initialGKNotes: GKSkillNote[] = [],
    onGKNotesChange?: (notes: GKSkillNote[]) => void
  ) {
    this.onShotNotesChange = onShotNotesChange;
    this.onPassNotesChange = onPassNotesChange;
    this.onDribbleNotesChange = onDribbleNotesChange;
    this.onGKNotesChange = onGKNotesChange;
    this.setShotNotes(initialShotNotes, false);
    this.setPassNotes(initialPassNotes, false);
    this.setDribbleNotes(initialDribbleNotes, false);
    this.setGKNotes(initialGKNotes, false);
  }

  public getShotNotes(): AIShotNote[] {
    return Array.from(this.shotNotesMap.values()).sort(
      (a, b) => (b.points ?? 0) - (a.points ?? 0) || b.successCount - a.successCount || b.lastUpdatedAt - a.lastUpdatedAt
    );
  }

  public getShotNote(situationKey: string, legacyKey?: string): AIShotNote | undefined {
    return this.shotNotesMap.get(situationKey) ?? (legacyKey ? this.shotNotesMap.get(legacyKey) : undefined);
  }

  public setShotNotes(notes: AIShotNote[], notify = false) {
    this.shotNotesMap.clear();
    for (const n of notes) {
      if (n && typeof n.situationKey === 'string' && n.situationKey.trim()) {
        const canonical = canonicalizeShotSituationKey(n.situationKey, n.situationLabel);
        const key = canonical.key;
        if (!key) continue;
        const legacyPts = clamp((Number.isFinite(n.successCount) ? n.successCount : 0) * 2, 0, 10);
        const clonedStats = cloneStyleStats(n.styleStats);
        const avoid = Array.from(new Set(n.avoidStyles || [])).filter((s) => s !== n.activeStyle);
        const normalized: AIShotNote = {
          ...n,
          version: CURRENT_NOTES_VERSION,
          situationKey: key,
          situationLabel: canonical.label,
          points: typeof n.points === 'number' && Number.isFinite(n.points) ? clamp(Math.round(n.points), 0, 10) : legacyPts,
          successCount: Math.max(0, Number.isFinite(n.successCount) ? Math.round(n.successCount) : 0),
          failCount: Math.max(0, Number.isFinite(n.failCount) ? Math.round(n.failCount) : 0),
          failStreak: Math.max(0, Number.isFinite(n.failStreak) ? Math.round(n.failStreak) : 0),
          avoidStyles: avoid,
          ...(clonedStats ? { styleStats: clonedStats } : {}),
        };
        const existing = this.shotNotesMap.get(key);
        this.shotNotesMap.set(key, existing ? mergeShotNotes(existing, normalized) : normalized);
      }
    }
    if (notify) {
      this.onShotNotesChange?.(this.getShotNotes());
    }
  }

  public deleteShotNote(situationKey: string) {
    deleteNoteEntry(this.shotNotesMap, situationKey, () => this.getShotNotes(), this.onShotNotesChange);
  }

  public clearShotNotes() {
    clearNoteEntries(this.shotNotesMap, this.onShotNotesChange);
  }

  public getPassNotes(): AIPassNote[] {
    return Array.from(this.passNotesMap.values()).sort(
      (a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt
    );
  }

  public getPassNote(situationKey: string): AIPassNote | undefined {
    return this.passNotesMap.get(situationKey);
  }

  public setPassNotes(notes: AIPassNote[], notify = false) {
    this.passNotesMap.clear();
    for (const n of notes) {
      if (n && typeof n.situationKey === 'string' && n.situationKey.trim()) {
        const key = n.situationKey.trim();
        const clonedStats = cloneStyleStats(n.styleStats);
        const avoid = Array.from(new Set(n.avoidStyles || [])).filter((s) => s !== n.activeStyle);
        this.passNotesMap.set(key, {
          ...n,
          version: CURRENT_NOTES_VERSION,
          situationKey: key,
          points: typeof n.points === 'number' && Number.isFinite(n.points) ? clamp(Math.round(n.points), 0, 10) : 0,
          speedAdjustMult:
            typeof n.speedAdjustMult === 'number' && Number.isFinite(n.speedAdjustMult)
              ? clamp(n.speedAdjustMult, 0.84, 1.18)
              : 1,
          successCount: Math.max(0, Number.isFinite(n.successCount) ? Math.round(n.successCount) : 0),
          failCount: Math.max(0, Number.isFinite(n.failCount) ? Math.round(n.failCount) : 0),
          failStreak: Math.max(0, Number.isFinite(n.failStreak) ? Math.round(n.failStreak) : 0),
          avoidStyles: avoid,
          ...(clonedStats ? { styleStats: clonedStats } : {}),
        });
      }
    }
    if (notify) {
      this.onPassNotesChange?.(this.getPassNotes());
    }
  }

  public deletePassNote(situationKey: string) {
    deleteNoteEntry(this.passNotesMap, situationKey, () => this.getPassNotes(), this.onPassNotesChange);
  }

  public clearPassNotes() {
    clearNoteEntries(this.passNotesMap, this.onPassNotesChange);
  }

  public getDribbleNotes(): AIDribbleNote[] {
    return Array.from(this.dribbleNotesMap.values()).sort(
      (a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt
    );
  }

  public getDribbleNote(situationKey: string): AIDribbleNote | undefined {
    return this.dribbleNotesMap.get(situationKey);
  }

  public setDribbleNotes(notes: AIDribbleNote[], notify = false) {
    this.dribbleNotesMap.clear();
    for (const n of notes) {
      if (n && typeof n.situationKey === 'string' && n.situationKey.trim()) {
        const key = n.situationKey.trim();
        const clonedStats = cloneStyleStats(n.styleStats);
        const avoid = Array.from(new Set(n.avoidStyles || [])).filter((s) => s !== n.activeStyle);
        this.dribbleNotesMap.set(key, {
          ...n,
          version: CURRENT_NOTES_VERSION,
          situationKey: key,
          points: typeof n.points === 'number' && Number.isFinite(n.points) ? clamp(Math.round(n.points), 0, 10) : 0,
          successCount: Math.max(0, Number.isFinite(n.successCount) ? Math.round(n.successCount) : 0),
          failCount: Math.max(0, Number.isFinite(n.failCount) ? Math.round(n.failCount) : 0),
          failStreak: Math.max(0, Number.isFinite(n.failStreak) ? Math.round(n.failStreak) : 0),
          avoidStyles: avoid,
          ...(clonedStats ? { styleStats: clonedStats } : {}),
        });
      }
    }
    if (notify) {
      this.onDribbleNotesChange?.(this.getDribbleNotes());
    }
  }

  public deleteDribbleNote(situationKey: string) {
    deleteNoteEntry(this.dribbleNotesMap, situationKey, () => this.getDribbleNotes(), this.onDribbleNotesChange);
  }

  public clearDribbleNotes() {
    clearNoteEntries(this.dribbleNotesMap, this.onDribbleNotesChange);
  }

  public getGKNotes(): GKSkillNote[] {
    return Array.from(this.gkNotesMap.values()).sort(
      (a, b) => b.skillXp - a.skillXp || b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt
    );
  }

  public getGKNote(category: GKSkillCategory): GKSkillNote | undefined {
    return this.gkNotesMap.get(category);
  }

  public setGKNotes(notes: GKSkillNote[], notify = false) {
    this.gkNotesMap.clear();
    for (const n of notes) {
      if (!n || typeof n !== 'object') continue;
      const res = normalizeGKSkillNote(n as unknown as Record<string, unknown>);
      if (res) {
        this.gkNotesMap.set(res.note.situationKey, res.note);
      }
    }
    if (notify) {
      this.onGKNotesChange?.(this.getGKNotes());
    }
  }

  public deleteGKNote(category: GKSkillCategory) {
    if (this.gkNotesMap.delete(category)) {
      this.onGKNotesChange?.(this.getGKNotes());
    }
  }

  public clearGKNotes() {
    if (this.gkNotesMap.size > 0) {
      this.gkNotesMap.clear();
      this.onGKNotesChange?.([]);
    }
  }

  public clearAllPending() {
    this.pendingShot = null;
    this.pendingPass = null;
    this.pendingPassRetention = null;
    this.pendingDribble = null;
    this.pendingGKDistribution = null;
  }

  public stepPendingTimeouts(clockSec: number, ball: BallEntity) {
    if (this.pendingPassRetention && clockSec >= this.pendingPassRetention.untilSimSec) {
      this.awardPassRetentionQuality(true);
    }
    if (this.pendingGKDistribution && clockSec - this.pendingGKDistribution.createdSimSec > 3.2) {
      this.pendingGKDistribution = null;
    }
    if (this.pendingShot && clockSec - this.pendingShot.createdSimSec > 2.9) {
      this.resolvePendingShotAsFail();
    }
    if (this.pendingPass) {
      const pp = this.pendingPass;
      if (ball.inGKHandsId) {
        const isOwnGK = ball.inGKHandsId.startsWith(`${pp.team}_`);
        if (isOwnGK) {
          if (pp.targetIsGK) {
            this.resolvePendingPass(true, undefined, undefined, 'INTERCEPT_LANE', clockSec);
          } else {
            this.pendingPass = null;
          }
        } else {
          this.resolvePendingPass(false, undefined, 'Thủ môn đối phương bắt giữ bóng', 'INTERCEPT_LANE', clockSec);
        }
      } else {
        const ballSpd = Math.hypot(ball.vx, ball.vz);
        const remDist = dist2D(ball.x, ball.z, pp.targetX, pp.targetZ);
        if (clockSec - pp.createdSimSec > 0.75 && ballSpd < 2.2 && remDist > 2.2) {
          this.resolvePendingPass(
            false,
            undefined,
            `Lực chuyền ${pp.powerPct}% quá nhẹ, bóng dừng giữa đường không tới chân đồng đội${pp.targetNumber ? ` #${pp.targetNumber}` : ''}`,
            'SHORT_WEAK',
            clockSec
          );
        } else if (clockSec - pp.createdSimSec > 2.4) {
          this.resolvePendingPass(
            false,
            undefined,
            `Lực chuyền ${pp.powerPct}% quá nhẹ/chậm, bóng không tới chân đồng đội${pp.targetNumber ? ` #${pp.targetNumber}` : ''}`,
            'SHORT_WEAK',
            clockSec
          );
        }
      }
    }
    if (this.pendingDribble && clockSec - this.pendingDribble.lastTouchSimSec > 2.2) {
      if (this.pendingDribble.foundSeam) {
        this.resolvePendingDribble(true, 'Rê bóng thoát kèm và tạo ra khe chuyền thoáng');
      } else {
        this.resolvePendingDribble(false, 'Rê giữ bóng quá lâu không tìm thấy khe chuyền');
      }
    }
  }

  public onGoalScored(scoringTeam: TeamId) {
    if (this.pendingPassRetention && this.pendingPassRetention.team === scoringTeam) {
      this.awardPassRetentionQuality(true);
    } else {
      this.pendingPassRetention = null;
    }
    if (this.pendingShot) {
      if (this.pendingShot.team === scoringTeam && !this.pendingShot.isPenalty) {
        this.recordShotNoteOutcome(this.pendingShot, true);
      }
      this.pendingShot = null;
    }
    if (this.pendingPass && this.pendingPass.team === scoringTeam) {
      this.pendingPass = null;
    }
    if (this.pendingDribble && this.pendingDribble.team === scoringTeam) {
      this.resolvePendingDribble(true, 'Rê bóng đột phá mở ra cơ hội ghi bàn');
    } else {
      this.pendingDribble = null;
    }
  }

  public onSetPieceStarted(phase: MatchPhase) {
    this.pendingPassRetention = null;
    if (this.pendingShot) {
      this.resolvePendingShotAsFail();
    }
    const outOfPlay = phase === 'THROW_IN' || phase === 'CORNER' || phase === 'GOAL_KICK';
    if (this.pendingGKDistribution && outOfPlay) {
      const dist = this.pendingGKDistribution;
      this.pendingGKDistribution = null;
      this.recordGKDistributionOutcome(dist.isLong, false, 'Phát bóng ra ngoài biên mất quyền kiểm soát');
    } else {
      this.pendingGKDistribution = null;
    }
    if (this.pendingPass) {
      if (outOfPlay) {
        const pPct = this.pendingPass.powerPct;
        this.resolvePendingPass(
          false,
          undefined,
          `Lực chuyền ${pPct}% quá mạnh hoặc lệch hướng đưa bóng ra ngoài sân`,
          'OVERHIT_OUT'
        );
      } else {
        this.pendingPass = null;
      }
    }
    if (this.pendingDribble) {
      if (outOfPlay) {
        this.resolvePendingDribble(false, 'Rê bóng đẩy dài mất kiểm soát ra ngoài biên');
      } else {
        this.pendingDribble = null;
      }
    }
  }

  public onGKInterceptedBall(gk: PlayerEntity) {
    if (this.pendingPassRetention && gk.team !== this.pendingPassRetention.team) {
      this.awardPassRetentionQuality(false);
    }
    if (this.pendingPass) {
      if (gk.team !== this.pendingPass.team) {
        this.resolvePendingPass(false, gk, 'Chuyền quá sâu bị thủ môn đối phương bắt/đẩy mất bóng');
      } else if (this.pendingPass.targetIsGK) {
        this.resolvePendingPass(true, gk);
      } else {
        this.pendingPass = null;
      }
    }
    if (this.pendingDribble) {
      if (gk.team !== this.pendingDribble.team) {
        this.resolvePendingDribble(false, 'Rê bóng quá sâu vào tầm bắt của thủ môn đối phương');
      } else {
        this.pendingDribble = null;
      }
    }
  }

  public onShotTouchedByGK(gkTeam: TeamId, caughtCleanly: boolean) {
    if (this.pendingShot && gkTeam !== this.pendingShot.team) {
      this.pendingShot.touchedEnemyAfterShot = true;
      if (caughtCleanly) {
        this.resolvePendingShotAsFail();
      }
    }
  }

  public startGKDistribution(team: TeamId, isLong: boolean, clockSec: number) {
    this.pendingGKDistribution = { team, isLong, createdSimSec: clockSec };
  }

  public recordGKShotOutcome(
    category: GKSkillCategory,
    saved: boolean,
    hasCurve: boolean,
    rush1v1: boolean,
    detailReason: string
  ) {
    const existing = this.gkNotesMap.get(category);
    const now = Date.now();
    const note: GKSkillNote = existing
      ? { ...existing }
      : {
          version: CURRENT_NOTES_VERSION,
          situationKey: category,
          situationLabel: GK_SKILL_LABELS[category],
          status: 'ACTIVE',
          points: 0,
          skillXp: 0,
          emaSuccessRate: 0.5,
          rushAggressionBias: 0,
          curveReadGain: 1.0,
          dangerZoneBias: 0,
          distPowerBias: 0,
          lastReason: '',
          lessonNote: '',
          successCount: 0,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: now,
        };

    updateSkillMetrics(note, saved, saved ? 12 : 3);
    if (saved) {
      note.successCount += 1;
      note.failStreak = 0;
      note.points = clamp(note.points + 2, 0, 10);
      note.status = 'ACTIVE';
      if (hasCurve || category === 'SAVE_FAR_CURVE') {
        note.curveReadGain = clamp(note.curveReadGain + 0.015, 0.85, 1.32);
      }
      if (rush1v1 || category === 'CLOSE_1V1') {
        note.rushAggressionBias = clamp(note.rushAggressionBias + 0.04, -0.95, 1.15);
      }
      if (category === 'SAVE_HIGH_TOP_A') {
        note.dangerZoneBias = clamp(note.dangerZoneBias + 0.015, -0.25, 0.25);
      }
    } else {
      note.failCount += 1;
      note.failStreak += 1;
      note.points = Math.max(0, note.points - 1);
      note.status = note.points >= 2 ? 'ACTIVE' : 'AVOID_FAILED';
      if (hasCurve || category === 'SAVE_FAR_CURVE') {
        note.curveReadGain = clamp(note.curveReadGain + 0.035, 0.85, 1.32);
      }
      if (rush1v1 || category === 'CLOSE_1V1') {
        note.rushAggressionBias = clamp(note.rushAggressionBias + 0.14, -0.95, 1.15);
      }
      if (category === 'SAVE_HIGH_TOP_A') {
        note.dangerZoneBias = clamp(note.dangerZoneBias + 0.035, -0.25, 0.25);
      }
    }
    const emaPct = Math.round(note.emaSuccessRate * 100);
    note.lastReason = detailReason;
    note.lessonNote = `XP ${note.skillXp} · Hiệu quả ${emaPct}% · Đọc xoáy ${Math.round(note.curveReadGain * 100)}% · Lao 1v1 ${note.rushAggressionBias >= 0 ? '+' : ''}${note.rushAggressionBias.toFixed(2)}m`;
    note.lastUpdatedAt = now;
    this.gkNotesMap.set(category, note);
    this.onGKNotesChange?.(this.getGKNotes());
  }

  public recordGKDistributionOutcome(isLong: boolean, retained: boolean, detailReason: string) {
    const category: GKSkillCategory = isLong ? 'DISTRIBUTE_LONG' : 'DISTRIBUTE_SHORT';
    const existing = this.gkNotesMap.get(category);
    const now = Date.now();
    const note: GKSkillNote = existing
      ? { ...existing }
      : {
          version: CURRENT_NOTES_VERSION,
          situationKey: category,
          situationLabel: GK_SKILL_LABELS[category],
          status: 'ACTIVE',
          points: 0,
          skillXp: 0,
          emaSuccessRate: 0.5,
          rushAggressionBias: 0,
          curveReadGain: 1.0,
          dangerZoneBias: 0,
          distPowerBias: 0,
          lastReason: '',
          lessonNote: '',
          successCount: 0,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: now,
        };

    updateSkillMetrics(note, retained, retained ? 10 : 2);
    if (retained) {
      note.successCount += 1;
      note.failStreak = 0;
      note.points = clamp(note.points + 2, 0, 10);
      note.status = 'ACTIVE';
    } else {
      note.failCount += 1;
      note.failStreak += 1;
      note.points = Math.max(0, note.points - 1);
      note.status = note.points >= 2 ? 'ACTIVE' : 'AVOID_FAILED';
      note.distPowerBias = clamp(note.distPowerBias + (isLong ? -0.018 : 0.022), -0.10, 0.12);
    }
    const emaPct = Math.round(note.emaSuccessRate * 100);
    note.lastReason = detailReason;
    note.lessonNote = `XP ${note.skillXp} · Giữ bóng ${emaPct}% · Lực phát ${note.distPowerBias >= 0 ? '+' : ''}${Math.round(note.distPowerBias * 100)}%`;
    note.lastUpdatedAt = now;
    this.gkNotesMap.set(category, note);
    this.onGKNotesChange?.(this.getGKNotes());
  }

  public onBallTouchedByPlayer(
    byPlayer: PlayerEntity,
    phase: MatchPhase,
    clockSec: number,
    ballVx: number,
    getTeamDir: (team: TeamId) => number
  ) {
    if (this.pendingGKDistribution && phase === 'PLAY' && byPlayer.role !== 'GK') {
      const dist = this.pendingGKDistribution;
      this.pendingGKDistribution = null;
      const retained = byPlayer.team === dist.team;
      this.recordGKDistributionOutcome(
        dist.isLong,
        retained,
        retained
          ? `GK phát bóng chuẩn cho #${byPlayer.number} giữ nhịp`
          : `GK phát bóng bị đối thủ #${byPlayer.number} cắt mất`
      );
    }

    if (this.pendingPassRetention && phase === 'PLAY') {
      const ret = this.pendingPassRetention;
      if (byPlayer.team !== ret.team) {
        this.awardPassRetentionQuality(false);
      } else if (byPlayer.id !== ret.receiverId) {
        // Receiver passed cleanly onward -> award full retention bonus!
        this.awardPassRetentionQuality(true);
      }
    }

    if (this.pendingPass && phase === 'PLAY') {
      const pp = this.pendingPass;
      if (byPlayer.id !== pp.passerId) {
        if (byPlayer.team === pp.team) {
          this.resolvePendingPass(true, byPlayer, undefined, 'INTERCEPT_LANE', clockSec);
        } else {
          const { reason, failKind } = this.diagnosePassFailureReason(pp, byPlayer);
          this.resolvePendingPass(false, byPlayer, reason, failKind, clockSec);
        }
      } else if (clockSec - pp.createdSimSec > 0.25) {
        this.resolvePendingPass(
          false,
          byPlayer,
          `Đường chuyền không qua người — #${byPlayer.number} phải tự thu hồi bóng`,
          'INTERCEPT_LANE',
          clockSec
        );
      }
    }

    if (
      this.pendingDribble &&
      phase === 'PLAY' &&
      byPlayer.team !== this.pendingDribble.team
    ) {
      this.resolvePendingDribble(
        false,
        `Bị đối thủ #${byPlayer.number} bắt bài/tắc mất bóng khi đang rê (${DRIBBLE_STYLE_LABELS[this.pendingDribble.dribbleStyle]})`
      );
    }

    if (!this.pendingShot) return;
    if (byPlayer.id === this.pendingShot.shooterId) return;
    if (byPlayer.team !== this.pendingShot.team) {
      this.pendingShot.touchedEnemyAfterShot = true;
      const shotDir = getTeamDir(this.pendingShot.team);
      if (byPlayer.role !== 'GK' && ballVx * shotDir < 2.6) {
        this.resolvePendingShotAsFail();
      }
    }
  }

  public startPassEvaluation(
    passer: PlayerEntity,
    dir: number,
    phase: MatchPhase,
    clockSec: number,
    target: PlayerEntity | null,
    passStyle: PassStyle,
    laneOpen: number,
    nearestEnemyDist: number,
    targetX: number,
    targetZ: number,
    speed = 11.2
  ) {
    if (phase !== 'PLAY' || passer.role === 'GK') return;
    if (this.pendingPass) {
      this.pendingPass = null;
    }
    const d = dist2D(passer.x, passer.z, targetX, targetZ);
    const fwdGain = ((targetX - passer.x) * dir) / 14;
    const sit = classifyPassSituation(d, laneOpen, nearestEnemyDist, fwdGain);
    const powerPct = clamp(Math.round((speed / 23.0) * 100), 18, 100);
    const tier: ShotPowerTier = powerPct <= 42 ? 'LIGHT' : powerPct <= 72 ? 'MEDIUM' : 'HIGH';
    this.pendingPass = {
      passerId: passer.id,
      team: passer.team,
      targetNumber: target ? target.number : null,
      targetIsGK: Boolean(target && target.role === 'GK'),
      passStyle,
      situationKey: sit.key,
      situationLabel: sit.label,
      startX: passer.x,
      startZ: passer.z,
      targetX,
      targetZ,
      powerPct,
      tier,
      initialLaneOpen: laneOpen,
      createdSimSec: clockSec,
    };
  }

  public updateActiveDribbleTouch(pId: string, clockSec: number, curBestLane: number) {
    if (this.pendingDribble && this.pendingDribble.dribblerId === pId) {
      this.pendingDribble.touchCount += 1;
      this.pendingDribble.lastTouchSimSec = clockSec;
      this.pendingDribble.maxLaneFound = Math.max(this.pendingDribble.maxLaneFound, curBestLane);
      if (curBestLane >= 0.64 && (curBestLane - this.pendingDribble.initialLane >= 0.05 || this.pendingDribble.touchCount >= 2)) {
        this.pendingDribble.foundSeam = true;
      }
    }
  }

  private resolveUnresolvedPendingDribble(p: PlayerEntity, clockSec: number, curBestLane: number): 'READY' | 'KEEP' {
    if (!this.pendingDribble) return 'READY';
    const pd = this.pendingDribble;
    if (pd.dribblerId === p.id) {
      if (pd.foundSeam || (curBestLane >= 0.62 && (curBestLane - pd.initialLane >= 0.06 || dist2D(p.x, p.z, pd.startX, pd.startZ) >= 1.2))) {
        this.resolvePendingDribble(true, 'Rê bóng thoát kèm và mở được khe thoáng mới');
        return 'READY';
      }
      if (curBestLane < 0.48 && (clockSec - pd.createdSimSec > 0.35 || pd.touchCount >= 2)) {
        this.resolvePendingDribble(false, 'Rê bóng bị bó hẹp không mở được khe chuyền');
        return 'READY';
      }
      return 'KEEP';
    }
    if (pd.team !== p.team) {
      this.resolvePendingDribble(false, 'Mất bóng vào chân đối thủ khi đang rê');
    } else if (pd.foundSeam) {
      this.resolvePendingDribble(true, 'Rê bóng mở khe rồi chuyển quyền kiểm soát');
    } else {
      this.resolvePendingDribble(false, 'Rê bóng mất nhịp kiểm soát trước khi giải phóng bóng');
    }
    return 'READY';
  }

  public startNutmegDribble(
    p: PlayerEntity,
    dir: number,
    clockSec: number,
    nearestEnemyDist: number,
    curBestLane: number
  ) {
    if (this.pendingDribble) {
      const state = this.resolveUnresolvedPendingDribble(p, clockSec, curBestLane);
      if (state === 'KEEP') {
        this.resolvePendingDribble(true, 'Chuyển nhịp sang pha rê xỏ háng qua người');
      }
    }
    const sitNutmeg = classifyDribbleSituation(p, dir, nearestEnemyDist, curBestLane);
    this.pendingDribble = {
      dribblerId: p.id,
      team: p.team,
      dribbleStyle: 'NUTMEG_DRIBBLE',
      situationKey: sitNutmeg.key,
      situationLabel: sitNutmeg.label,
      startX: p.x,
      startZ: p.z,
      initialLane: curBestLane,
      maxLaneFound: Math.max(curBestLane, 0.72),
      touchCount: 1,
      foundSeam: true,
      createdSimSec: clockSec,
      lastTouchSimSec: clockSec,
    };
  }

  public beginOrContinueDribble(
    p: PlayerEntity,
    phase: MatchPhase,
    clockSec: number,
    style: DribbleStyle,
    situation: { key: string; label: string },
    curBestLane: number,
    bestFutureLane: number
  ) {
    if (phase !== 'PLAY') return;

    if (
      this.pendingDribble &&
      this.pendingDribble.dribblerId === p.id &&
      this.pendingDribble.situationKey === situation.key
    ) {
      this.pendingDribble.dribbleStyle = style;
      if (this.pendingDribble.lastTouchSimSec !== clockSec) {
        this.pendingDribble.touchCount += 1;
      }
      this.pendingDribble.lastTouchSimSec = clockSec;
      this.pendingDribble.maxLaneFound = Math.max(this.pendingDribble.maxLaneFound, curBestLane, bestFutureLane);
      const moved = dist2D(p.x, p.z, this.pendingDribble.startX, this.pendingDribble.startZ);
      if (curBestLane >= 0.64 && (moved >= 0.4 || curBestLane - this.pendingDribble.initialLane >= 0.05 || this.pendingDribble.touchCount >= 2)) {
        this.pendingDribble.foundSeam = true;
      }
      return;
    }

    if (this.pendingDribble) {
      const state = this.resolveUnresolvedPendingDribble(p, clockSec, curBestLane);
      if (state === 'KEEP' && this.pendingDribble) {
        if (!this.pendingDribble.foundSeam) {
          this.pendingDribble.dribbleStyle = style;
        }
        if (this.pendingDribble.lastTouchSimSec !== clockSec) {
          this.pendingDribble.touchCount += 1;
        }
        this.pendingDribble.lastTouchSimSec = clockSec;
        this.pendingDribble.maxLaneFound = Math.max(this.pendingDribble.maxLaneFound, curBestLane, bestFutureLane);
        return;
      }
    }

    this.pendingDribble = {
      dribblerId: p.id,
      team: p.team,
      dribbleStyle: style,
      situationKey: situation.key,
      situationLabel: situation.label,
      startX: p.x,
      startZ: p.z,
      initialLane: curBestLane,
      maxLaneFound: Math.max(curBestLane, bestFutureLane),
      touchCount: 1,
      foundSeam: false,
      createdSimSec: clockSec,
      lastTouchSimSec: clockSec,
    };
  }

  public finalizeDribbleOnRelease(p: PlayerEntity, releaseLaneOpen: number, isShotRelease: boolean) {
    if (!this.pendingDribble || this.pendingDribble.dribblerId !== p.id) return;
    const pd = this.pendingDribble;
    const distMoved = dist2D(p.x, p.z, pd.startX, pd.startZ);
    const laneImproved =
      releaseLaneOpen - pd.initialLane >= 0.06 || pd.maxLaneFound - pd.initialLane >= 0.06;

    if (isShotRelease) {
      const earnedShotOpening =
        releaseLaneOpen >= 0.60 && (pd.foundSeam || pd.touchCount >= 2 || distMoved >= 0.45 || laneImproved);
      if (earnedShotOpening) {
        this.resolvePendingDribble(true, 'Rê bóng tạo khoảng trống dứt điểm thoáng (+2đ)');
      } else if (releaseLaneOpen < 0.50) {
        this.resolvePendingDribble(false, 'Rê bóng vào góc sút bị chắn không mở được khoảng trống');
      } else {
        this.pendingDribble = null;
      }
      return;
    }

    const foundPassSeam =
      pd.foundSeam ||
      (releaseLaneOpen >= 0.60 &&
        (pd.touchCount >= 2 || distMoved >= 0.35 || pd.initialLane < 0.60 || laneImproved));
    if (foundPassSeam) {
      const seamPct = Math.round(Math.max(pd.maxLaneFound, releaseLaneOpen) * 100);
      this.resolvePendingDribble(
        true,
        `Rê giữ bóng dưới chân và mở được khe sơ hở chuyền (${seamPct}%) (+2đ)`
      );
    } else if (pd.touchCount >= 1 && releaseLaneOpen < 0.50) {
      this.resolvePendingDribble(
        false,
        `Rê bóng chưa mở được khe sơ hở (độ thoáng ${Math.round(releaseLaneOpen * 100)}%) đã vội chuyền`
      );
    } else {
      this.pendingDribble = null;
    }
  }

  public startPendingShot(evalData: PendingShotEvaluation) {
    if (this.pendingShot) {
      this.resolvePendingShotAsFail();
    }
    if (!evalData.isPenalty) {
      this.pendingShot = evalData;
    }
  }

  public resolvePendingShotAsFail() {
    if (!this.pendingShot) return;
    const ps = this.pendingShot;
    this.pendingShot = null;
    if (!ps.isPenalty) {
      this.recordShotNoteOutcome(ps, false);
    }
  }

  private diagnosePassFailureReason(
    pp: PendingPassEvaluation,
    interceptor: PlayerEntity
  ): { reason: string; failKind: 'INTERCEPT_EARLY' | 'INTERCEPT_LANE' | 'MARKED_TARGET' } {
    const tierLabel = pp.tier === 'LIGHT' ? 'Nhẹ' : pp.tier === 'MEDIUM' ? 'TB' : 'Mạnh';
    const seg = pointToSegmentDist(interceptor.x, interceptor.z, pp.startX, pp.startZ, pp.targetX, pp.targetZ);
    if (seg.t < 0.30) {
      return {
        reason: `Lực chuyền ${pp.powerPct}% (${tierLabel}) quá vội khi #${interceptor.number} áp sát trước mặt, bóng đập chân đối thủ`,
        failKind: 'INTERCEPT_EARLY',
      };
    }
    if (seg.t <= 0.78) {
      return {
        reason: `Lực chuyền ${pp.powerPct}% (${tierLabel}) đi lỗi khe, bị #${interceptor.number} đọc tình huống bắt bài giữa đường`,
        failKind: 'INTERCEPT_LANE',
      };
    }
    return {
      reason: `Lực chuyền ${pp.powerPct}% (${tierLabel}) chưa chuẩn đến chân, đồng đội bị #${interceptor.number} kèm chặt cắt mất`,
      failKind: 'MARKED_TARGET',
    };
  }

  private getPassPriorityForSituation(situationKey: string): PassStyle[] {
    const [distZone, pressKey, laneKey, zoneKey] = situationKey.split('|');
    if (pressKey === 'PRESSED') {
      return ['BACK_SHIELD_PASS', 'SHORT_SAFE', 'THROUGH_LOB', 'MEDIUM_RELAY', 'THROUGH_GROUND', 'LONG_DIRECT', 'SQUARE_CROSS'];
    }
    if (distZone === 'LONG') {
      return laneKey === 'CLEAR_LANE'
        ? ['LONG_DIRECT', 'THROUGH_LOB', 'MEDIUM_RELAY', 'THROUGH_GROUND', 'SHORT_SAFE', 'BACK_SHIELD_PASS', 'SQUARE_CROSS']
        : ['THROUGH_LOB', 'MEDIUM_RELAY', 'LONG_DIRECT', 'SHORT_SAFE', 'THROUGH_GROUND', 'BACK_SHIELD_PASS', 'SQUARE_CROSS'];
    }
    if (zoneKey === 'ATK') {
      return ['SQUARE_CROSS', 'THROUGH_GROUND', 'SHORT_SAFE', 'MEDIUM_RELAY', 'THROUGH_LOB', 'BACK_SHIELD_PASS', 'LONG_DIRECT'];
    }
    return ['SHORT_SAFE', 'MEDIUM_RELAY', 'THROUGH_GROUND', 'THROUGH_LOB', 'LONG_DIRECT', 'BACK_SHIELD_PASS', 'SQUARE_CROSS'];
  }

  private awardPassRetentionQuality(retainedCleanly: boolean) {
    if (!this.pendingPassRetention) return;
    const ret = this.pendingPassRetention;
    this.pendingPassRetention = null;
    const note = this.passNotesMap.get(ret.situationKey);
    if (!note) return;

    if (retainedCleanly) {
      updateSkillMetrics(note, true, 6);
      note.lastReason = `${note.lastReason.split(' (')[0]} · Giữ nhịp >0.9s (+12 XP)`;
    } else {
      updateSkillMetrics(note, false, 1);
      note.points = Math.max(0, note.points - 1);
      note.powerBias = clamp((note.powerBias ?? 0) + 0.02, -0.14, 0.14);
      note.lastReason = 'Chuyền vào thế kẹt — đồng đội mất bóng ngay sau chạm đầu';
      note.lessonNote = `Giảm lực/tìm khe thoáng hơn (EMA ${Math.round((note.emaSuccessRate ?? 0.5) * 100)}%)`;
    }
    note.lastUpdatedAt = Date.now();
    this.onPassNotesChange?.(this.getPassNotes());
  }

  private resolvePendingPass(
    success: boolean,
    toucher?: PlayerEntity,
    failReason?: string,
    failKind: 'SHORT_WEAK' | 'OVERHIT_OUT' | 'INTERCEPT_EARLY' | 'INTERCEPT_LANE' | 'MARKED_TARGET' = 'INTERCEPT_LANE',
    clockSec = 0
  ) {
    if (!this.pendingPass) return;
    const pp = this.pendingPass;
    this.pendingPass = null;

    const existing = this.passNotesMap.get(pp.situationKey);
    const styleLabel = PASS_STYLE_LABELS[pp.passStyle];
    const tierLabel = pp.tier === 'LIGHT' ? 'Nhẹ' : pp.tier === 'MEDIUM' ? 'TB' : 'Mạnh';
    const now = Date.now();

    if (success) {
      const nextPoints = Math.min(10, (existing?.points ?? 0) + 2);
      const receiverLabel = toucher ? ` #${toucher.number}` : pp.targetIsGK ? ' GK đội nhà' : '';
      const reasonText = `Lực chuyền ${pp.powerPct}% (${tierLabel}) chuẩn xác dính chân${receiverLabel} (+2đ → ${nextPoints}/10đ)`;
      const lessonText =
        nextPoints >= 10
          ? `Hoàn hảo 10/10đ: giữ nguyên lực ${pp.powerPct}% và ${styleLabel} chuẩn đến chân cho thế này.`
          : `Lực ${pp.powerPct}% hợp lý qua khe thoáng (${Math.round(pp.initialLaneOpen * 100)}%) — tiếp tục rèn.`;

      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = pp.situationLabel;
        existing.status = 'ACTIVE';
        existing.activeStyle = pp.passStyle;
        existing.avoidStyles = existing.avoidStyles.filter((s) => s !== pp.passStyle);
        existing.points = nextPoints;
        existing.lastReason = reasonText;
        existing.lessonNote = lessonText;
        existing.successCount += 1;
        existing.failStreak = 0;
        updateSkillMetrics(existing, true, 6);
        recordStyleStat(existing, pp.passStyle, true);
        existing.lastUpdatedAt = now;
      } else {
        const note: AIPassNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: pp.situationKey,
          situationLabel: pp.situationLabel,
          status: 'ACTIVE',
          activeStyle: pp.passStyle,
          avoidStyles: [],
          points: nextPoints,
          speedAdjustMult: 1,
          powerBias: 0,
          leadBias: 0,
          skillXp: 0,
          emaSuccessRate: 0.5,
          lastReason: reasonText,
          lessonNote: lessonText,
          successCount: 1,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, true, 6);
        recordStyleStat(note, pp.passStyle, true);
        this.passNotesMap.set(pp.situationKey, note);
      }

      if (toucher && toucher.role !== 'GK' && clockSec > 0) {
        this.pendingPassRetention = {
          team: pp.team,
          situationKey: pp.situationKey,
          passStyle: pp.passStyle,
          receiverId: toucher.id,
          untilSimSec: clockSec + 0.9,
        };
      }
    } else {
      const reason = failReason || `Lực chuyền ${pp.powerPct}% (${tierLabel}) lỗi đường chuyền bị bắt bài`;
      const prevMult = existing?.speedAdjustMult ?? 1;
      const nextMult =
        failKind === 'SHORT_WEAK'
          ? clamp(prevMult + 0.07, 0.84, 1.18)
          : failKind === 'OVERHIT_OUT'
            ? clamp(prevMult - 0.06, 0.84, 1.18)
            : failKind === 'INTERCEPT_LANE' && pp.powerPct < 62
              ? clamp(prevMult + 0.04, 0.84, 1.18)
              : prevMult;
      const prevPowerBias = existing?.powerBias ?? 0;
      const nextPowerBias =
        failKind === 'SHORT_WEAK'
          ? clamp(prevPowerBias + 0.035, -0.14, 0.14)
          : failKind === 'OVERHIT_OUT'
            ? clamp(prevPowerBias - 0.035, -0.14, 0.14)
            : prevPowerBias;
      const prevLeadBias = existing?.leadBias ?? 0;
      const isThroughStyle = pp.passStyle === 'THROUGH_GROUND' || pp.passStyle === 'THROUGH_LOB';
      const nextLeadBias = !isThroughStyle
        ? prevLeadBias
        : failKind === 'OVERHIT_OUT'
          ? clamp(prevLeadBias - 0.12, -0.40, 0.55)
          : failKind === 'INTERCEPT_EARLY'
            ? clamp(prevLeadBias + 0.08, -0.40, 0.55)
            : prevLeadBias;

      const powerLessonTail =
        nextMult > prevMult + 0.01
          ? `Tự tăng lực chuyền lên ${Math.round(nextMult * 100)}% cho lần sau.`
          : nextMult < prevMult - 0.01
            ? `Tự giảm nhẹ lực chuyền về ${Math.round(nextMult * 100)}% cho lần sau.`
            : `Giữ lực vừa tầm nhưng đổi hướng/khe chuyền thoáng hơn.`;

      const priority = this.getPassPriorityForSituation(pp.situationKey);
      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = pp.situationLabel;
        existing.failCount += 1;
        existing.failStreak += 1;
        existing.speedAdjustMult = nextMult;
        existing.powerBias = nextPowerBias;
        existing.leadBias = nextLeadBias;
        updateSkillMetrics(existing, false, 2);
        recordStyleStat(existing, pp.passStyle, false);
        if (existing.points === 0) {
          const nextStyle = rotateZeroPointStyle(existing, pp.passStyle, priority, ALL_PASS_STYLES.length, ALL_PASS_STYLES[0]);
          existing.lastReason = `${reason} (-1đ ở mốc 0đ)`;
          existing.lessonNote = `0đ lại mất bóng (-1đ) → xoay vòng sang [${PASS_STYLE_LABELS[nextStyle]}]. ${powerLessonTail}`;
        } else {
          const nextPoints = Math.max(0, existing.points - 1);
          existing.points = nextPoints;
          existing.status = nextPoints >= 2 ? 'ACTIVE' : 'AVOID_FAILED';
          existing.lastReason = `${reason} (-1đ → ${nextPoints}/10đ)`;
          existing.lessonNote = `Bị trừ (-1đ → ${nextPoints}/10đ). ${powerLessonTail}`;
        }
        existing.lastUpdatedAt = now;
      } else {
        const nextStyle = pickNextCyclicStyle(priority, [pp.passStyle], ALL_PASS_STYLES[0]);
        const note: AIPassNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: pp.situationKey,
          situationLabel: pp.situationLabel,
          status: 'AVOID_FAILED',
          activeStyle: nextStyle,
          avoidStyles: [pp.passStyle],
          points: 0,
          speedAdjustMult: nextMult,
          powerBias: nextPowerBias,
          leadBias: nextLeadBias,
          skillXp: 0,
          emaSuccessRate: 0.5,
          lastReason: `${reason} (-1đ → 0/10đ)`,
          lessonNote: `Xoay vòng thử [${PASS_STYLE_LABELS[nextStyle]}]. ${powerLessonTail}`,
          successCount: 0,
          failCount: 1,
          failStreak: 1,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, false, 2);
        recordStyleStat(note, pp.passStyle, false);
        this.passNotesMap.set(pp.situationKey, note);
      }
    }

    pruneMapToCap(this.passNotesMap);
    this.onPassNotesChange?.(this.getPassNotes());
  }

  private getDribblePriorityForSituation(situationKey: string): DribbleStyle[] {
    const [zoneKey, pressKey] = situationKey.split('|');
    if (pressKey === 'HARD_PRESS') {
      return ['ESCAPE_CHOP', 'FIND_PASS_SEAM', 'NUTMEG_DRIBBLE', 'SPACE_ADVANCE', 'ATTACK_BREAKTHROUGH'];
    }
    if (zoneKey === 'ATTACK_THIRD') {
      return ['FIND_PASS_SEAM', 'ATTACK_BREAKTHROUGH', 'ESCAPE_CHOP', 'NUTMEG_DRIBBLE', 'SPACE_ADVANCE'];
    }
    return ['FIND_PASS_SEAM', 'SPACE_ADVANCE', 'ESCAPE_CHOP', 'ATTACK_BREAKTHROUGH', 'NUTMEG_DRIBBLE'];
  }

  private resolvePendingDribble(success: boolean, reason: string) {
    if (!this.pendingDribble) return;
    const pd = this.pendingDribble;
    this.pendingDribble = null;

    const existing = this.dribbleNotesMap.get(pd.situationKey);
    const styleLabel = DRIBBLE_STYLE_LABELS[pd.dribbleStyle];
    const now = Date.now();

    if (success) {
      const nextPoints = Math.min(10, (existing?.points ?? 0) + 2);
      const lesson =
        nextPoints >= 10
          ? `Đã đạt 10/10đ tìm khe: duy trì [${styleLabel}] khi gặp thế tương tự.`
          : `Giữ bóng sát chân, tiếp tục ưu tiên [${styleLabel}] để mở khe sơ hở.`;

      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = pd.situationLabel;
        existing.status = 'ACTIVE';
        existing.activeStyle = pd.dribbleStyle;
        existing.avoidStyles = existing.avoidStyles.filter((s) => s !== pd.dribbleStyle);
        existing.points = nextPoints;
        existing.lastReason = `${reason} → ${nextPoints}/10đ`;
        existing.lessonNote = lesson;
        existing.successCount += 1;
        existing.failStreak = 0;
        updateSkillMetrics(existing, true, 10);
        recordStyleStat(existing, pd.dribbleStyle, true);
        existing.lastUpdatedAt = now;
      } else {
        const note: AIDribbleNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: pd.situationKey,
          situationLabel: pd.situationLabel,
          status: 'ACTIVE',
          activeStyle: pd.dribbleStyle,
          avoidStyles: [],
          points: nextPoints,
          lastReason: `${reason} → ${nextPoints}/10đ`,
          lessonNote: lesson,
          successCount: 1,
          failCount: 0,
          failStreak: 0,
          skillXp: 0,
          emaSuccessRate: 0.5,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, true, 10);
        recordStyleStat(note, pd.dribbleStyle, true);
        this.dribbleNotesMap.set(pd.situationKey, note);
      }
    } else {
      const priority = this.getDribblePriorityForSituation(pd.situationKey);
      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = pd.situationLabel;
        existing.failCount += 1;
        existing.failStreak += 1;
        updateSkillMetrics(existing, false, 2);
        recordStyleStat(existing, pd.dribbleStyle, false);
        if (existing.points === 0) {
          const nextStyle = rotateZeroPointStyle(existing, pd.dribbleStyle, priority, ALL_DRIBBLE_STYLES.length, ALL_DRIBBLE_STYLES[0]);
          existing.lastReason = `${reason} (-1đ ở mốc 0đ)`;
          existing.lessonNote = `0đ lại mất bóng (-1đ) → xoay vòng sang [${DRIBBLE_STYLE_LABELS[nextStyle]}], vẫn giữ [${styleLabel}] dùng lại khi phù hợp.`;
        } else {
          const nextPoints = Math.max(0, existing.points - 1);
          existing.points = nextPoints;
          existing.status = nextPoints >= 2 ? 'ACTIVE' : 'AVOID_FAILED';
          existing.lastReason = `${reason} (-1đ → ${nextPoints}/10đ)`;
          existing.lessonNote = `Bị trừ (-1đ → ${nextPoints}/10đ): giảm ưu tiên thế này và chỉnh hướng giữ bóng sát chân hơn.`;
        }
        existing.lastUpdatedAt = now;
      } else {
        const nextStyle = pickNextCyclicStyle(priority, [pd.dribbleStyle], ALL_DRIBBLE_STYLES[0]);
        const note: AIDribbleNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: pd.situationKey,
          situationLabel: pd.situationLabel,
          status: 'AVOID_FAILED',
          activeStyle: nextStyle,
          avoidStyles: [pd.dribbleStyle],
          points: 0,
          lastReason: `${reason} (-1đ → 0/10đ)`,
          lessonNote: `Xoay vòng thử [${DRIBBLE_STYLE_LABELS[nextStyle]}]; giữ [${styleLabel}] dùng lại khi phù hợp.`,
          successCount: 0,
          failCount: 1,
          failStreak: 1,
          skillXp: 0,
          emaSuccessRate: 0.5,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, false, 2);
        recordStyleStat(note, pd.dribbleStyle, false);
        this.dribbleNotesMap.set(pd.situationKey, note);
      }
    }

    pruneMapToCap(this.dribbleNotesMap);
    this.onDribbleNotesChange?.(this.getDribbleNotes());
  }

  private recordShotNoteOutcome(ps: PendingShotEvaluation, success: boolean) {
    const existing = this.shotNotesMap.get(ps.situationKey);
    const tierLabel = ps.tier === 'LIGHT' ? 'Nhẹ' : ps.tier === 'MEDIUM' ? 'TB' : 'Cao';
    const now = Date.now();

    if (success) {
      const nextPoints = Math.min(10, (existing?.points ?? 0) + 2);
      const deflectNote = ps.touchedEnemyAfterShot ? ' · vượt tay thủ môn' : '';
      const howScored = `Lực ${ps.powerPct}% (${tierLabel}) · ${ps.postureAligned ? 'đúng tư thế' : 'dứt điểm hiểm'}${deflectNote} (+2đ → ${nextPoints}/10đ)`;
      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = ps.situationLabel;
        existing.status = 'ACTIVE';
        existing.activeStyle = ps.shotStyle;
        existing.avoidStyles = existing.avoidStyles.filter((s) => s !== ps.shotStyle);
        existing.points = nextPoints;
        existing.howScored = howScored;
        existing.successCount += 1;
        existing.failStreak = 0;
        existing.powerBias = clamp((existing.powerBias ?? 0) * 0.94 + (ps.powerPct > 72 ? 0.01 : 0), -0.12, 0.12);
        existing.angleSafetyBias = clamp((existing.angleSafetyBias ?? 0) * 0.94, -0.14, 0.14);
        updateSkillMetrics(existing, true, 12);
        recordStyleStat(existing, ps.shotStyle, true);
        existing.lastUpdatedAt = now;
      } else {
        const note: AIShotNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: ps.situationKey,
          situationLabel: ps.situationLabel,
          status: 'ACTIVE',
          activeStyle: ps.shotStyle,
          avoidStyles: [],
          points: nextPoints,
          howScored,
          successCount: 1,
          failCount: 0,
          failStreak: 0,
          skillXp: 0,
          emaSuccessRate: 0.5,
          powerBias: 0,
          angleSafetyBias: 0,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, true, 12);
        recordStyleStat(note, ps.shotStyle, true);
        this.shotNotesMap.set(ps.situationKey, note);
      }
    } else {
      const priorityList = getShotStylePriorityForKey(ps.situationKey);
      const savedByKeeper = ps.touchedEnemyAfterShot;
      if (existing) {
        existing.version = CURRENT_NOTES_VERSION;
        existing.situationLabel = ps.situationLabel;
        existing.failCount += 1;
        existing.failStreak += 1;
        existing.powerBias = clamp(
          (existing.powerBias ?? 0) + (savedByKeeper ? 0.018 : ps.powerPct > 84 ? -0.022 : 0),
          -0.12,
          0.12
        );
        existing.angleSafetyBias = clamp(
          (existing.angleSafetyBias ?? 0) + (savedByKeeper ? -0.012 : 0.022),
          -0.14,
          0.14
        );
        updateSkillMetrics(existing, false, 3);
        recordStyleStat(existing, ps.shotStyle, false);
        if (existing.points === 0) {
          const nextStyle = rotateZeroPointStyle(existing, ps.shotStyle, priorityList, priorityList.length, ALL_SHOT_STYLES[0]);
          existing.howScored = `0đ lại bị trừ (-1đ) → xoay vòng thử ${SHOT_STYLE_LABELS[nextStyle]} (0/10đ)`;
        } else {
          const nextPoints = Math.max(0, existing.points - 1);
          existing.points = nextPoints;
          existing.status = nextPoints >= 2 ? 'ACTIVE' : 'AVOID_FAILED';
          existing.howScored = `Vừa hỏng lực ${ps.powerPct}% (-1đ → ${nextPoints}/10đ) · giảm ưu tiên`;
        }
        existing.lastUpdatedAt = now;
      } else {
        const nextStyle = pickNextCyclicStyle(priorityList, [ps.shotStyle], ALL_SHOT_STYLES[0]);
        const note: AIShotNote = {
          version: CURRENT_NOTES_VERSION,
          situationKey: ps.situationKey,
          situationLabel: ps.situationLabel,
          status: 'AVOID_FAILED',
          activeStyle: nextStyle,
          avoidStyles: [ps.shotStyle],
          points: 0,
          howScored: `Hỏng lực ${ps.powerPct}% (-1đ → 0/10đ) · xoay vòng thử ${SHOT_STYLE_LABELS[nextStyle]}`,
          successCount: 0,
          failCount: 1,
          failStreak: 1,
          skillXp: 0,
          emaSuccessRate: 0.5,
          powerBias: savedByKeeper ? 0.018 : ps.powerPct > 84 ? -0.022 : 0,
          angleSafetyBias: savedByKeeper ? -0.012 : 0.022,
          lastUpdatedAt: now,
        };
        updateSkillMetrics(note, false, 3);
        recordStyleStat(note, ps.shotStyle, false);
        this.shotNotesMap.set(ps.situationKey, note);
      }
    }

    pruneMapToCap(this.shotNotesMap);
    this.onShotNotesChange?.(this.getShotNotes());
  }
}
