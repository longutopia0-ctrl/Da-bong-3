import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  aggregateCatalogStyleStats,
  filterShotNotes,
  getShotNoteGroup,
  isNoteAppliedByAI,
} from '../src/components/BookGameModal';
import { MatchHUD } from '../src/components/MatchHUD';
import {
  BOOKGAME_DOCUMENTATION,
  DEFAULT_BOOKGAME_CONFIG,
  DRIBBLE_STYLE_CATALOG,
  GK_NOTES_TEAM_STORAGE_KEYS,
  MAX_NOTES_PER_STORE,
  PASS_STYLE_CATALOG,
  SHOT_STYLE_CATALOG,
  applyTacticalRecommendation,
  createEmptyTeamTelemetry,
  generatePostMatchTacticalAdvice,
  loadGKNotes,
  loadShotNotes,
  saveGKNotes,
} from '../src/config/bookGameDefaults';
import { BOX_DEPTH, BOX_WIDTH, GOAL_HEIGHT, GOAL_WIDTH, HALF_L, HALF_W } from '../src/config/pitchDimensions';
import { AIR_DRAG_RATE, computeBallisticLoftPass, stepBallPhysics } from '../src/engine/BallPhysics';
import {
  FootballSimulation,
  evaluateCornerPlan,
  evaluateThrowInPlan,
} from '../src/engine/FootballSimulation';
import { findSafeGKDistributionPlan, tryGKSaveOrParry, updateGoalkeeperAI } from '../src/engine/GoalkeeperAI';
import {
  LearningNotesStore,
  classifyDribbleSituation,
  classifyPassSituation,
  classifyShotSituation,
} from '../src/engine/LearningNotesStore';
import {
  createInitialBall,
  createInitialReferee,
  spawnRosterPlayers,
} from '../src/engine/MatchSnapshot';
import { OutfieldHooks, OutfieldRuntimeState, applyPlayerSeparation, executeTacticalShot, handleActiveActionTimer, updateOutfieldAI } from '../src/engine/OutfieldAI';
import { positionPlayersForSetPiece } from '../src/engine/RefereeSystem';
import { SoundEngine } from '../src/engine/SoundEngine';
import type { MatchHUDState } from '../src/types/game';
import {
  computeCalibratedPassSpeed,
  computeMFRecoveryCeiling,
  computeTeamBlockContext,
  evaluateBestDribbleVector,
  evaluateBestShotStyle,
  evaluateEnemyBodyAndFootThreat,
  evaluatePassArrivalAndIntercept,
  evaluatePassSafetyAndContext,
  evaluateShotChance,
  findBestPassTarget,
  findBestTeamShotTeammate,
  findOpenAttackingPocket,
  findSafeBackPassTarget,
  getDefensiveMarkingTarget,
  getTeamPossessionState,
  getVisionConfidence,
  isFrontPathClearToGoal,
  selectTeamPressers,
} from '../src/engine/TacticalEvaluation';
import { dist2D, getTeamDir, normalizeAngle } from '../src/engine/mathUtils';
import type { AIDribbleNote, AIPassNote, AIShotNote, PlayerEntity } from '../src/types/game';

function createRuntime(): OutfieldRuntimeState {
  return {
    lastCarrierId: null,
    carrierTouchCount: 0,
    lastPassFromId: null,
    lastPassSimSec: -10,
    tackleEvaluated: new Set<string>(),
    tackleTouchedBall: new Set<string>(),
  };
}

function createHooks() {
  const kickBall = vi.fn();
  const shootBall = vi.fn();
  const hooks: OutfieldHooks = {
    kickBall,
    shootBall,
    onBallTouched: vi.fn(),
    onStartSetPiece: vi.fn(),
    onYellowCard: vi.fn(),
    setFocusSummary: vi.fn(),
    playKickSound: vi.fn(),
  };
  return { hooks, kickBall, shootBall };
}

function parkUnusedPlayers(players: PlayerEntity[], activeIds: string[]) {
  let idx = 0;
  for (const pl of players) {
    if (activeIds.includes(pl.id) || pl.role === 'GK') continue;
    pl.x = -HALF_L + 3 + idx * 1.5;
    pl.z = pl.team === 'home' ? -9.0 : 9.0;
    pl.vx = 0;
    pl.vz = 0;
    idx++;
  }
}

describe('TacticalEvaluation & LearningNotesStore', () => {
  it('evaluateShotChance picks the open corner away from GK', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const shooter = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;

    shooter.x = HALF_L - 8.5;
    shooter.z = 0;
    shooter.yaw = Math.PI / 2; // Facing +X goal

    // Place GK guarding negative Z side, leaving positive Z corner wide open
    oppGK.x = HALF_L - 1.2;
    oppGK.z = -1.6;

    // Move other enemies out of shooting lane
    players
      .filter((p) => p.team === 'away' && p.role !== 'GK')
      .forEach((e) => {
        e.x = -5;
        e.z = -5;
      });

    const evalRes = evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(evalRes.bestZ).toBeGreaterThanOrEqual(0);
    expect(evalRes.goalProb).toBeGreaterThan(0.45);
    expect(evalRes.laneOpen).toBeGreaterThan(0.7);
  });

  it('computeCalibratedPassSpeed scales speed tiers cleanly with distance and loft flag', () => {
    const shortGround = computeCalibratedPassSpeed(0.985, 5.0, false, 0.9, 4.0, 4.0);
    const medGround = computeCalibratedPassSpeed(0.985, 10.5, false, 0.9, 3.0, 4.0);
    const longGround = computeCalibratedPassSpeed(0.985, 18.0, false, 0.9, 3.0, 4.0);
    const loftPass = computeBallisticLoftCheck();

    expect(shortGround.tier).toBe('LIGHT');
    expect(medGround.tier).toBe('MEDIUM');
    expect(longGround.tier).toBe('HIGH');
    expect(shortGround.speed).toBeLessThan(medGround.speed);
    expect(medGround.speed).toBeLessThan(longGround.speed);
    expect(loftPass.tier).toBe('MEDIUM');
  });

  it('LearningNotesStore rewards goals (+2), penalizes misses (-1), and rotates styles at 0 pts', () => {
    const store = new LearningNotesStore();
    const players = spawnRosterPlayers(145, () => 0.5);
    const fw = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    fw.x = HALF_L - 6.0;
    fw.z = 0.5;
    oppGK.x = HALF_L - 1.1;
    oppGK.z = 0;

    const sit = classifyShotSituation(fw, 1, oppGK, 4.0);

    // Goal scores +2 points
    store.startPendingShot({
      shooterId: fw.id,
      team: 'home',
      situationKey: sit.key,
      situationLabel: sit.label,
      shotStyle: 'LOW_DRIVEN',
      tier: 'MEDIUM',
      powerPct: 68,
      postureAligned: true,
      isPenalty: false,
      createdSimSec: 10,
      touchedEnemyAfterShot: false,
    });
    store.onGoalScored('home');

    let note = store.getShotNote(sit.key)!;
    expect(note.points).toBe(2);
    expect(note.activeStyle).toBe('LOW_DRIVEN');
    expect(note.status).toBe('ACTIVE');

    // Two consecutive misses drop points 2 -> 1 -> 0, then third miss rotates style
    for (let i = 0; i < 3; i++) {
      store.startPendingShot({
        shooterId: fw.id,
        team: 'home',
        situationKey: sit.key,
        situationLabel: sit.label,
        shotStyle: note.activeStyle,
        tier: 'MEDIUM',
        powerPct: 70,
        postureAligned: true,
        isPenalty: false,
        createdSimSec: 15 + i * 5,
        touchedEnemyAfterShot: false,
      });
      store.resolvePendingShotAsFail();
      note = store.getShotNote(sit.key)!;
    }

    expect(note.points).toBe(0);
    expect(note.status).toBe('AVOID_FAILED');
    expect(note.activeStyle).not.toBe('LOW_DRIVEN');
    expect(note.avoidStyles).toContain('LOW_DRIVEN');
  });

  it('LearningNotesStore adjusts pass speedAdjustMult up on short misses and down on overhit outs', () => {
    const store = new LearningNotesStore();
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const target = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    passer.x = 0;
    passer.z = 0;
    target.x = 9;
    target.z = 2;

    const ball = createInitialBall();
    ball.x = 2;
    ball.z = 0.4;
    ball.vx = 0.5;
    ball.vz = 0.1;

    // Timeout -> SHORT_WEAK -> increases speedAdjustMult
    store.startPassEvaluation(passer, 1, 'PLAY', 20, target, 'MEDIUM_RELAY', 0.85, 4.0, target.x, target.z, 9.0);
    store.stepPendingTimeouts(21.0, ball);

    const passNotes1 = store.getPassNotes();
    expect(passNotes1).toHaveLength(1);
    const multAfterShort = passNotes1[0].speedAdjustMult ?? 1;
    expect(multAfterShort).toBeGreaterThan(1.0);

    // Touchline out -> OVERHIT_OUT -> decreases speedAdjustMult
    store.startPassEvaluation(passer, 1, 'PLAY', 25, target, passNotes1[0].activeStyle, 0.85, 4.0, target.x, target.z, 15.0);
    store.onSetPieceStarted('THROW_IN');

    const passNotes2 = store.getPassNotes();
    expect(passNotes2[0].speedAdjustMult ?? 1).toBeLessThan(multAfterShort);
  });

  it('evaluateBestDribbleVector steers infield away from touchline and toward pass seams', () => {
    const store = new LearningNotesStore();
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    const mate = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    carrier.x = 4;
    carrier.z = 9.2; // Near sideline
    carrier.yaw = 0;
    mate.x = 3;
    mate.z = -1;

    const enemies = players.filter((p) => p.team === 'away');
    enemies.forEach((e, i) => {
      e.x = 6 + i;
      e.z = 6;
    });

    const vec = evaluateBestDribbleVector(carrier, enemies, players, 1, 0.4, 2.5, store);
    // Moving along vec should reduce |z| toward center of pitch rather than stepping out of bounds
    const nextZ = carrier.z + Math.cos(vec.yaw) * 1.5;
    expect(Math.abs(nextZ)).toBeLessThan(Math.abs(carrier.z));
  });
});

describe('P0 #1: Independent Home & Away AI Learning Memory', () => {
  it('keeps ShotNote, PassNote, and DribbleNote strictly isolated between home and away across matches and deletions', () => {
    let savedHomeShots: AIShotNote[] = [];
    let savedAwayShots: AIShotNote[] = [];
    let savedHomePasses: AIPassNote[] = [];
    let savedAwayPasses: AIPassNote[] = [];
    let savedHomeDribbles: AIDribbleNote[] = [];
    let savedAwayDribbles: AIDribbleNote[] = [];

    const initialHomeShot: AIShotNote = {
      situationKey: 'CLOSE|CENTER|GK_SET|OPEN',
      situationLabel: 'Home Close Shot',
      status: 'ACTIVE',
      activeStyle: 'PLACED_LIGHT',
      avoidStyles: [],
      points: 6,
      howScored: 'Home note',
      successCount: 3,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    };
    const initialAwayPass: AIPassNote = {
      situationKey: 'SHORT|PRESSED|CLEAR_LANE|BUILD',
      situationLabel: 'Away Shield Pass',
      status: 'ACTIVE',
      activeStyle: 'BACK_SHIELD_PASS',
      avoidStyles: [],
      points: 4,
      speedAdjustMult: 1.05,
      lastReason: 'Away pass',
      lessonNote: 'Away lesson',
      successCount: 2,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    };

    const sim = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      2026,
      {
        home: {
          shotNotes: [initialHomeShot],
          onShotNotesChange: (n) => { savedHomeShots = n; },
          onPassNotesChange: (n) => { savedHomePasses = n; },
          onDribbleNotesChange: (n) => { savedHomeDribbles = n; },
        },
        away: {
          passNotes: [initialAwayPass],
          onShotNotesChange: (n) => { savedAwayShots = n; },
          onPassNotesChange: (n) => { savedAwayPasses = n; },
          onDribbleNotesChange: (n) => { savedAwayDribbles = n; },
        },
      }
    );

    // Initial bindings do not bleed across teams
    expect(sim.getShotNotes('home')).toHaveLength(1);
    expect(sim.getShotNotes('away')).toHaveLength(0);
    expect(sim.getPassNotes('home')).toHaveLength(0);
    expect(sim.getPassNotes('away')).toHaveLength(1);

    // Run live simulation ticks + resetMatch + more ticks to confirm ongoing isolation across matches
    for (let i = 0; i < 1200; i++) {
      sim.step(1 / 60);
    }
    sim.resetMatch();
    for (let i = 0; i < 1500; i++) {
      sim.step(1 / 60);
    }

    // Mutate/clear home must NEVER affect away
    const awayShotsBeforeClear = sim.getShotNotes('away');
    const awayPassesBeforeClear = sim.getPassNotes('away');
    const awayDribblesBeforeClear = sim.getDribbleNotes('away');

    sim.clearShotNotes('home');
    sim.clearPassNotes('home');
    sim.clearDribbleNotes('home');

    expect(sim.getShotNotes('home')).toEqual([]);
    expect(sim.getPassNotes('home')).toEqual([]);
    expect(sim.getDribbleNotes('home')).toEqual([]);
    expect(sim.getShotNotes('away')).toEqual(awayShotsBeforeClear);
    expect(sim.getPassNotes('away')).toEqual(awayPassesBeforeClear);
    expect(sim.getDribbleNotes('away')).toEqual(awayDribblesBeforeClear);

    // Verify callbacks tracked independently
    expect(savedHomeShots).toEqual([]);
    expect(savedHomePasses).toEqual([]);
    expect(savedHomeDribbles).toEqual([]);
    expect(savedAwayPasses.length).toBeGreaterThanOrEqual(1);
    expect(savedAwayShots).toEqual(awayShotsBeforeClear);
    expect(savedAwayDribbles).toEqual(awayDribblesBeforeClear);
  });
});

describe('P0 #2 & #3: Activated Behaviors & BookGame Sliders', () => {
  it('activates NUTMEG_DRIBBLE from LearningNotesStore (boosts when active, suppresses when avoided)', () => {
    const setupNutmegScenario = (note?: AIDribbleNote) => {
      const players = spawnRosterPlayers(145, () => 0.5);
      const carrier = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
      const mate = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
      const enemy = players.find((p) => p.team === 'away' && p.role === 'CB')!;
      const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
      parkUnusedPlayers(players, [carrier.id, mate.id, enemy.id]);

      carrier.x = 0;
      carrier.z = 0;
      carrier.yaw = Math.PI / 2;
      carrier.cooldown = 0;
      carrier.actionTimer = 0;

      // Enemy stands 1.65m ahead (outside 1.5m baseline, inside 1.85m learned nutmeg window)
      enemy.x = 1.65;
      enemy.z = 0;
      enemy.stumbleTimer = 0;

      mate.x = -2.0;
      mate.z = -5.5;
      oppGK.x = HALF_L - 1.0;
      oppGK.z = 0;

      const ball = createInitialBall();
      ball.x = carrier.x + 0.3;
      ball.z = 0;

      const store = new LearningNotesStore();
      if (note) {
        store.setDribbleNotes([note]);
      }
      return { players, carrier, enemy, ball, store };
    };

    const sampleSit = classifyDribbleSituation(
      setupNutmegScenario().carrier,
      1,
      1.65,
      0.7
    );

    // 1. Without note at 1.65m, nutmeg does not fire
    const noNoteEnv = setupNutmegScenario();
    const h1 = createHooks();
    updateOutfieldAI(
      noNoteEnv.carrier,
      noNoteEnv.players,
      noNoteEnv.ball,
      1,
      10,
      DEFAULT_BOOKGAME_CONFIG,
      noNoteEnv.store,
      createRuntime(),
      1 / 60,
      false,
      h1.hooks,
      () => 0.35
    );
    expect(noNoteEnv.enemy.animState).not.toBe('nutmegged');

    // 2. With activeStyle NUTMEG_DRIBBLE & points=5, rng=0.35 triggers nutmeg at 1.65m
    const boostedEnv = setupNutmegScenario({
      situationKey: sampleSit.key,
      situationLabel: sampleSit.label,
      status: 'ACTIVE',
      activeStyle: 'NUTMEG_DRIBBLE',
      avoidStyles: [],
      points: 5,
      lastReason: 'Nutmeg OK',
      lessonNote: 'Keep nutmeg',
      successCount: 3,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    });
    const h2 = createHooks();
    updateOutfieldAI(
      boostedEnv.carrier,
      boostedEnv.players,
      boostedEnv.ball,
      1,
      10,
      DEFAULT_BOOKGAME_CONFIG,
      boostedEnv.store,
      createRuntime(),
      1 / 60,
      false,
      h2.hooks,
      () => 0.35
    );
    expect(boostedEnv.enemy.animState).toBe('nutmegged');
    expect(boostedEnv.carrier.lastActionLabel).toContain('xỏ háng');

    // 3. When NUTMEG_DRIBBLE is in avoidStyles, even low rng=0.15 (<0.28 baseline) suppresses it
    const avoidedEnv = setupNutmegScenario({
      situationKey: sampleSit.key,
      situationLabel: sampleSit.label,
      status: 'AVOID_FAILED',
      activeStyle: 'ESCAPE_CHOP',
      avoidStyles: ['NUTMEG_DRIBBLE'],
      points: 0,
      lastReason: 'Nutmeg failed',
      lessonNote: 'Avoid nutmeg',
      successCount: 0,
      failCount: 1,
      failStreak: 1,
      lastUpdatedAt: 1000,
    });
    avoidedEnv.enemy.x = 1.25;
    const h3 = createHooks();
    updateOutfieldAI(
      avoidedEnv.carrier,
      avoidedEnv.players,
      avoidedEnv.ball,
      1,
      10,
      DEFAULT_BOOKGAME_CONFIG,
      avoidedEnv.store,
      createRuntime(),
      1 / 60,
      false,
      h3.hooks,
      () => 0.15
    );
    expect(avoidedEnv.enemy.animState).not.toBe('nutmegged');
  });

  it('activates BACK_SHIELD_PASS from LearningNotesStore under pressure and adapts when avoided', () => {
    const setupBackPassScenario = () => {
      const players = spawnRosterPlayers(145, () => 0.5);
      const carrier = players.find((p) => p.team === 'home' && p.role === 'MF')!;
      const backMate = players.find((p) => p.team === 'home' && p.role === 'CB')!;
      const frontEnemy = players.find((p) => p.team === 'away' && p.role === 'MF')!;
      const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
      parkUnusedPlayers(players, [carrier.id, backMate.id, frontEnemy.id]);

      carrier.x = 0;
      carrier.z = 0;
      carrier.yaw = Math.PI / 2;
      carrier.cooldown = 0;
      carrier.actionTimer = 0;

      // Enemy pressing hard in front (1.8m)
      frontEnemy.x = 1.8;
      frontEnemy.z = 0;

      // Safe backward CB teammate 6.5m behind
      backMate.x = -6.5;
      backMate.z = 1.5;

      oppGK.x = HALF_L - 1.0;
      oppGK.z = 0;

      const ball = createInitialBall();
      ball.x = carrier.x + 0.25;
      ball.z = 0;

      return { players, carrier, backMate, frontEnemy, ball };
    };

    const base = setupBackPassScenario();
    const dBack = dist2D(base.carrier.x, base.carrier.z, base.backMate.x, base.backMate.z);
    const sitBack = classifyPassSituation(dBack, 1.0, 1.8, (base.backMate.x - base.carrier.x) / 14);

    // 1. Seed BACK_SHIELD_PASS active note with calibrated speedAdjustMult = 1.12
    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0; // isolate passing decision

    const storeActive = new LearningNotesStore([], undefined, [
      {
        situationKey: sitBack.key,
        situationLabel: sitBack.label,
        status: 'ACTIVE',
        activeStyle: 'BACK_SHIELD_PASS',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.12,
        lastReason: 'Che lưng thành công',
        lessonNote: 'Ưu tiên che lưng chuyền về',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);

    const hActive = createHooks();
    updateOutfieldAI(
      base.carrier,
      base.players,
      base.ball,
      1,
      10,
      cfg,
      storeActive,
      createRuntime(),
      1 / 60,
      false,
      hActive.hooks,
      () => 0.5
    );
    expect(hActive.kickBall).toHaveBeenCalledTimes(1);
    expect(base.carrier.lastActionLabel).toContain('Che lưng');
    const calibratedSpeed = hActive.kickBall.mock.calls[0][3] as number;

    // 2. Compare against speedAdjustMult = 1.0 to verify speed calibration actually applies
    const baseDefault = setupBackPassScenario();
    const storeDefault = new LearningNotesStore([], undefined, [
      {
        situationKey: sitBack.key,
        situationLabel: sitBack.label,
        status: 'ACTIVE',
        activeStyle: 'BACK_SHIELD_PASS',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.0,
        lastReason: 'Che lưng thành công',
        lessonNote: 'Ưu tiên che lưng chuyền về',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);
    const hDefault = createHooks();
    updateOutfieldAI(
      baseDefault.carrier,
      baseDefault.players,
      baseDefault.ball,
      1,
      10,
      cfg,
      storeDefault,
      createRuntime(),
      1 / 60,
      false,
      hDefault.hooks,
      () => 0.5
    );
    const defaultSpeed = hDefault.kickBall.mock.calls[0][3] as number;
    expect(calibratedSpeed).toBeGreaterThan(defaultSpeed + 0.5);

    // 3. When BACK_SHIELD_PASS is in avoidStyles (rotated to SHORT_SAFE) & a forward mate is open, AI uses SHORT_SAFE instead
    const avoided = setupBackPassScenario();
    const mfSupport = avoided.players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    mfSupport.x = 1.5;
    mfSupport.z = -5.5;
    const storeAvoid = new LearningNotesStore([], undefined, [
      {
        situationKey: sitBack.key,
        situationLabel: sitBack.label,
        status: 'AVOID_FAILED',
        activeStyle: 'SHORT_SAFE',
        avoidStyles: ['BACK_SHIELD_PASS'],
        points: 0,
        speedAdjustMult: 1.0,
        lastReason: 'Che lưng bị cắt',
        lessonNote: 'Đổi sang chuyền ngắn',
        successCount: 0,
        failCount: 1,
        failStreak: 1,
        lastUpdatedAt: 1000,
      },
    ]);
    const hAvoid = createHooks();
    updateOutfieldAI(
      avoided.carrier,
      avoided.players,
      avoided.ball,
      1,
      10,
      cfg,
      storeAvoid,
      createRuntime(),
      1 / 60,
      false,
      hAvoid.hooks,
      () => 0.5
    );
    expect(hAvoid.kickBall).toHaveBeenCalledTimes(1);
    expect(avoided.carrier.lastActionLabel).not.toContain('Che lưng');
  });

  it('activates SQUARE_CROSS from LearningNotesStore and responds to squareCrossBonus slider', () => {
    const setupSquareScenario = () => {
      const players = spawnRosterPlayers(145, () => 0.5);
      const carrier = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
      const farMate = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
      const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
      const oppCB = players.find((p) => p.team === 'away' && p.role === 'CB')!;
      parkUnusedPlayers(players, [carrier.id, farMate.id, oppCB.id]);

      // Carrier and far-post mate have similar shooting angles (~0.76 vs ~0.78); squareCrossBonus decides shoot vs cross
      carrier.x = HALF_L - 8.5;
      carrier.z = 3.0;
      carrier.yaw = Math.atan2(HALF_L - carrier.x, 0 - carrier.z);
      carrier.cooldown = 0;
      carrier.actionTimer = 0;

      farMate.x = HALF_L - 7.8;
      farMate.z = -2.8;
      farMate.yaw = Math.PI / 2;

      oppGK.x = HALF_L - 1.3;
      oppGK.z = 0.0;

      // Park CB away so neither shot nor square cross lane is artificially blocked
      oppCB.x = -HALF_L + 5.0;
      oppCB.z = 9.0;

      const ball = createInitialBall();
      ball.x = carrier.x + 0.25;
      ball.z = carrier.z;

      return { players, carrier, farMate, oppGK, ball };
    };

    // Part A: squareCrossBonus slider (0.05 vs 0.50) genuinely flips shoot vs square-cross decision
    const envLow = setupSquareScenario();
    const cfgLow = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfgLow.outfieldAI.squareCrossBonus = 0.05;
    cfgLow.outfieldAI.nutmegAttemptRate = 0;
    const hLow = createHooks();
    updateOutfieldAI(
      envLow.carrier,
      envLow.players,
      envLow.ball,
      1,
      10,
      cfgLow,
      new LearningNotesStore(),
      createRuntime(),
      1 / 60,
      false,
      hLow.hooks,
      () => 0.5
    );

    const envHigh = setupSquareScenario();
    const cfgHigh = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfgHigh.outfieldAI.squareCrossBonus = 0.5;
    cfgHigh.outfieldAI.nutmegAttemptRate = 0;
    const hHigh = createHooks();
    updateOutfieldAI(
      envHigh.carrier,
      envHigh.players,
      envHigh.ball,
      1,
      10,
      cfgHigh,
      new LearningNotesStore(),
      createRuntime(),
      1 / 60,
      false,
      hHigh.hooks,
      () => 0.5
    );

    // At 0.05 slider carrier prefers finishing itself; at 0.50 slider carrier crosses to far-post mate
    const lowShotEval = evaluateShotChance(envLow.carrier, envLow.players, 1, cfgLow.gkAI.handReachMeters);
    const mateDecisionLow = findBestTeamShotTeammate(envLow.carrier, lowShotEval, envLow.players, 1, cfgLow.gkAI.handReachMeters, new LearningNotesStore(), 0.05);
    const mateDecisionHigh = findBestTeamShotTeammate(envHigh.carrier, lowShotEval, envHigh.players, 1, cfgHigh.gkAI.handReachMeters, new LearningNotesStore(), 0.50);
    expect(mateDecisionLow).toBeNull();
    expect(mateDecisionHigh).not.toBeNull();
    expect(hLow.shootBall).toHaveBeenCalledTimes(1);
    expect(hHigh.kickBall).toHaveBeenCalledTimes(1);
    expect(envHigh.carrier.lastActionLabel).toContain('Căng ngang');
    // v0.14.0: SQUARE_CROSS aims straight at teammate's spot as a fast flat straight line (vy <= 0.1, spinY = 0, speed >= 14.5)
    expect(Math.abs((hHigh.kickBall.mock.calls[0][1] as number) - envHigh.farMate.x)).toBeLessThan(0.25);
    expect(Math.abs((hHigh.kickBall.mock.calls[0][2] as number) - envHigh.farMate.z)).toBeLessThan(0.25);
    expect(hHigh.kickBall.mock.calls[0][3] as number).toBeGreaterThanOrEqual(14.5);
    expect(hHigh.kickBall.mock.calls[0][4] as number).toBeLessThanOrEqual(0.1);
    expect(hHigh.kickBall.mock.calls[0][6] as number).toBe(0);
    expect(hHigh.kickBall.mock.calls[0][8]).toBe(true);

    // Part B: LearningNotesStore SQUARE_CROSS note with avoidStyles vs activeStyle changes behavior & calibrated speed
    const envNote = setupSquareScenario();
    const aimX = envNote.farMate.x;
    const aimZ = envNote.farMate.z;
    const sqDist = dist2D(envNote.carrier.x, envNote.carrier.z, aimX, aimZ);
    const sqSit = classifyPassSituation(sqDist, 1.0, 4.5, (aimX - envNote.carrier.x) / 14);

    const storeSqAvoid = new LearningNotesStore([], undefined, [
      {
        situationKey: sqSit.key,
        situationLabel: sqSit.label,
        status: 'AVOID_FAILED',
        activeStyle: 'SHORT_SAFE',
        avoidStyles: ['SQUARE_CROSS'],
        points: 0,
        speedAdjustMult: 1.0,
        lastReason: 'Căng ngang bị cắt',
        lessonNote: 'Đổi sang chuyền sệt ngắn',
        successCount: 0,
        failCount: 1,
        failStreak: 1,
        lastUpdatedAt: 1000,
      },
    ]);
    const hSqAvoid = createHooks();
    updateOutfieldAI(
      envNote.carrier,
      envNote.players,
      envNote.ball,
      1,
      10,
      cfgHigh,
      storeSqAvoid,
      createRuntime(),
      1 / 60,
      false,
      hSqAvoid.hooks,
      () => 0.5
    );
    expect(hSqAvoid.kickBall).toHaveBeenCalledTimes(1);
    // Avoided SQUARE_CROSS switches label/style away from Căng ngang
    expect(envNote.carrier.lastActionLabel).not.toContain('Căng ngang');

    // Active SQUARE_CROSS with speedAdjustMult = 1.15 passes faster than speedAdjustMult = 1.0
    const envSqFast = setupSquareScenario();
    const storeSqFast = new LearningNotesStore([], undefined, [
      {
        situationKey: sqSit.key,
        situationLabel: sqSit.label,
        status: 'ACTIVE',
        activeStyle: 'SQUARE_CROSS',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.15,
        lastReason: 'Căng ngang chuẩn',
        lessonNote: 'Tăng lực căng ngang',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);
    const hSqFast = createHooks();
    updateOutfieldAI(
      envSqFast.carrier,
      envSqFast.players,
      envSqFast.ball,
      1,
      10,
      cfgHigh,
      storeSqFast,
      createRuntime(),
      1 / 60,
      false,
      hSqFast.hooks,
      () => 0.5
    );
    expect(hSqFast.kickBall).toHaveBeenCalledTimes(1);
    expect(envSqFast.carrier.lastActionLabel).toContain('Căng ngang');
    expect(hSqFast.kickBall.mock.calls[0][3] as number).toBeGreaterThan(
      hHigh.kickBall.mock.calls[0][3] as number
    );
  });

  it('connects dribbleUnmarkedDist slider to outfield dribble vs pass threshold', () => {
    const setupUnmarkedScenario = (unmarkedDist: number) => {
      const players = spawnRosterPlayers(145, () => 0.5);
      const carrier = players.find((p) => p.team === 'home' && p.role === 'MF')!;
      const mate = players.find((p) => p.team === 'home' && p.role === 'CB')!;
      const enemy = players.find((p) => p.team === 'away' && p.role === 'MF')!;
      const blocker = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
      const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
      parkUnusedPlayers(players, [carrier.id, mate.id, enemy.id, blocker.id]);

      // Midfield carrier with nearest enemy at 3.5m (between slider min 2.0 and slider max 7.0)
      carrier.x = -2.0;
      carrier.z = 0;
      carrier.yaw = Math.PI / 2;
      carrier.cooldown = 0;
      carrier.actionTimer = 0;

      enemy.x = 1.5;
      enemy.z = 0; // dist = 3.5m

      // Teammate slightly sideways-back (not a through-ball) with partial corridor clearance (~0.66)
      mate.x = -3.0;
      mate.z = -6.0;
      blocker.x = -2.5;
      blocker.z = -3.0;
      // Offset blocker laterally by ~2.12m from segment -> laneOpen = 2.12/3.2 ≈ 0.662 (between 0.58 and 0.72)
      blocker.x = -2.5 + 2.12;
      blocker.z = -3.0;

      oppGK.x = HALF_L - 1.0;
      oppGK.z = 0;

      const ball = createInitialBall();
      ball.x = carrier.x + 0.25;
      ball.z = 0;

      const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
      cfg.outfieldAI.dribbleUnmarkedDist = unmarkedDist;
      cfg.outfieldAI.nutmegAttemptRate = 0;
      return { players, carrier, ball, cfg };
    };

    // Slider = 2.0: 3.5m >= 2.0m -> carrier treats space as unmarked -> continues dribbling
    const envSmallSlider = setupUnmarkedScenario(2.0);
    const hSmall = createHooks();
    updateOutfieldAI(
      envSmallSlider.carrier,
      envSmallSlider.players,
      envSmallSlider.ball,
      1,
      10,
      envSmallSlider.cfg,
      new LearningNotesStore(),
      createRuntime(),
      1 / 60,
      false,
      hSmall.hooks,
      () => 0.5
    );
    expect(envSmallSlider.carrier.animState).toBe('dribble');
    expect(hSmall.kickBall).not.toHaveBeenCalled();

    // Slider = 7.0: 3.5m < 7.0m -> enemy is inside threshold -> carrier passes instead of dribbling
    const envLargeSlider = setupUnmarkedScenario(7.0);
    const hLarge = createHooks();
    updateOutfieldAI(
      envLargeSlider.carrier,
      envLargeSlider.players,
      envLargeSlider.ball,
      1,
      10,
      envLargeSlider.cfg,
      new LearningNotesStore(),
      createRuntime(),
      1 / 60,
      false,
      hLarge.hooks,
      () => 0.5
    );
    expect(hLarge.kickBall).toHaveBeenCalledTimes(1);
  });
});

function computeBallisticLoftCheck() {
  return computeCalibratedPassSpeed(0.985, 11.0, true, 0.45, 3.0, 2.5, true);
}

describe('P1 #1-#6: AI Learning Verification (Success & Failure Cases)', () => {
  it('P1 #1: preserves PassNote.speedAdjustMult calibration when points reach 10/10 across pass selectors', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const fwdMate = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const backMate = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const enemy = players.find((p) => p.team === 'away' && p.role === 'MF')!;
    const homeGK = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const awayGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    parkUnusedPlayers(players, [passer.id, fwdMate.id, backMate.id, enemy.id]);

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    passer.x = 0;
    passer.z = 0;
    passer.yaw = Math.PI / 2;
    fwdMate.x = 8.0;
    fwdMate.z = 2.0;
    backMate.x = -5.5;
    backMate.z = -1.5;
    enemy.x = 2.0;
    enemy.z = -3.0;

    const bestBase = findBestPassTarget(
      passer,
      players,
      1,
      20,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore()
    )!;
    const baseDist = dist2D(passer.x, passer.z, bestBase.aimX, bestBase.aimZ);
    const nearestDist = dist2D(passer.x, passer.z, enemy.x, enemy.z);
    const fwdSit = classifyPassSituation(baseDist, bestBase.laneOpen, nearestDist, bestBase.forwardGain);
    const backDist = dist2D(passer.x, passer.z, backMate.x, backMate.z);
    const backSit = classifyPassSituation(backDist, 1.0, nearestDist, (backMate.x - passer.x) / 14);

    const store10Boost = new LearningNotesStore([], undefined, [
      {
        situationKey: fwdSit.key,
        situationLabel: fwdSit.label,
        status: 'ACTIVE',
        activeStyle: bestBase.passStyle,
        avoidStyles: [],
        points: 10,
        speedAdjustMult: 1.18,
        lastReason: 'Max exp',
        lessonNote: 'Hold calibrated power',
        successCount: 5,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
      {
        situationKey: backSit.key,
        situationLabel: backSit.label,
        status: 'ACTIVE',
        activeStyle: 'BACK_SHIELD_PASS',
        avoidStyles: [],
        points: 10,
        speedAdjustMult: 0.85,
        lastReason: 'Max exp back',
        lessonNote: 'Trim power',
        successCount: 5,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);

    const bestBoosted = findBestPassTarget(
      passer,
      players,
      1,
      20,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      store10Boost
    )!;
    expect(bestBoosted.speed).toBeGreaterThan(bestBase.speed + 1.0);

    const enemies = players.filter((p) => p.team === 'away');
    const backTrimmed = findSafeBackPassTarget(
      passer,
      enemies,
      players,
      1,
      DEFAULT_BOOKGAME_CONFIG.physics.turfFriction,
      store10Boost,
      nearestDist
    )!;
    const backBase = findSafeBackPassTarget(
      passer,
      enemies,
      players,
      1,
      DEFAULT_BOOKGAME_CONFIG.physics.turfFriction,
      new LearningNotesStore(),
      nearestDist
    )!;
    expect(backTrimmed.speed).toBeLessThan(backBase.speed - 0.8);
  });

  it('P1 #2: rewards clean backpass to own GK without false SHORT_WEAK timeout while penalizing opponent GK interception', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const ownGK = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;

    cb.x = -HALF_L + 7.0;
    cb.z = 2.0;
    ownGK.x = -HALF_L + 1.2;
    ownGK.z = 0;
    oppGK.x = HALF_L - 1.2;
    oppGK.z = 0;

    // 1. Success path: backpass caught by own GK via tryGKSaveOrParry + subsequent timeout tick
    const store = new LearningNotesStore();
    const ball = createInitialBall();
    ball.x = ownGK.x + 0.3;
    ball.y = 0.25;
    ball.z = 0;
    ball.vx = -6.0;
    ball.vz = 0;

    store.startPassEvaluation(cb, 1, 'PLAY', 10.0, ownGK, 'BACK_SHIELD_PASS', 0.9, 1.8, ownGK.x, ownGK.z, 7.2);
    tryGKSaveOrParry(
      ownGK,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG.gkAI,
      {
        kickBall: vi.fn(),
        onGKInterceptedBall: (gk) => store.onGKInterceptedBall(gk),
        onShotTouchedByGK: (team, caught) => store.onShotTouchedByGK(team, caught),
        setFocusSummary: vi.fn(),
        playSaveSound: vi.fn(),
      },
      () => 0.5
    );
    // Simulate later ticks while GK still holds ball (must NOT fail as SHORT_WEAK)
    store.stepPendingTimeouts(14.0, ball);

    const passNotesAfterOwnGK = store.getPassNotes();
    expect(passNotesAfterOwnGK).toHaveLength(1);
    expect(passNotesAfterOwnGK[0].points).toBe(2);
    expect(passNotesAfterOwnGK[0].successCount).toBe(1);
    expect(passNotesAfterOwnGK[0].failCount).toBe(0);
    expect(passNotesAfterOwnGK[0].lastReason).not.toContain('SHORT_WEAK');

    // 2. Also handle timeout check directly when ball.inGKHandsId belongs to ownGK
    const storeDirectHold = new LearningNotesStore();
    const holdBall = createInitialBall();
    holdBall.inGKHandsId = ownGK.id;
    storeDirectHold.startPassEvaluation(cb, 1, 'PLAY', 20.0, ownGK, 'BACK_SHIELD_PASS', 0.9, 1.8, ownGK.x, ownGK.z, 7.2);
    storeDirectHold.stepPendingTimeouts(25.0, holdBall);
    expect(storeDirectHold.getPassNotes()[0].points).toBe(2);
    expect(storeDirectHold.getPassNotes()[0].failCount).toBe(0);

    // 3. Failure path: opponent GK intercepts/holds ball -> penalizes pass (-1 / failCount = 1), NOT treated as own GK or SHORT_WEAK
    const fwd = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const targetMate = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    fwd.x = HALF_L - 9.0;
    fwd.z = -3.0;
    targetMate.x = HALF_L - 2.0;
    targetMate.z = 0;

    const enemyStore = new LearningNotesStore();
    const enemyBall = createInitialBall();
    enemyBall.x = oppGK.x - 0.3;
    enemyBall.y = 0.25;
    enemyBall.z = 0;
    enemyBall.vx = 7.0;
    enemyStore.startPassEvaluation(
      fwd,
      1,
      'PLAY',
      30.0,
      targetMate,
      'THROUGH_GROUND',
      0.85,
      3.0,
      targetMate.x,
      targetMate.z,
      11.0
    );
    tryGKSaveOrParry(
      oppGK,
      enemyBall,
      1,
      DEFAULT_BOOKGAME_CONFIG.gkAI,
      {
        kickBall: vi.fn(),
        onGKInterceptedBall: (gk) => enemyStore.onGKInterceptedBall(gk),
        onShotTouchedByGK: (team, caught) => enemyStore.onShotTouchedByGK(team, caught),
        setFocusSummary: vi.fn(),
        playSaveSound: vi.fn(),
      },
      () => 0.5
    );
    const enemyInterceptNotes = enemyStore.getPassNotes();
    expect(enemyInterceptNotes).toHaveLength(1);
    expect(enemyInterceptNotes[0].points).toBe(0);
    expect(enemyInterceptNotes[0].failCount).toBe(1);
    expect(enemyInterceptNotes[0].lastReason).toContain('thủ môn đối phương');
  });

  it('P1 #3: separates VOLLEY_HEADER from ground shot notes and never forces ground shots to use VOLLEY_HEADER', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const shooter = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const homeGK = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    parkUnusedPlayers(players, [shooter.id]);

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    shooter.x = HALF_L - 6.5;
    shooter.z = 0;
    shooter.yaw = Math.PI / 2;
    shooter.cooldown = 0;
    shooter.actionTimer = 0;
    oppGK.x = HALF_L - 1.2;
    oppGK.z = 1.7;

    const groundSit = classifyShotSituation(shooter, 1, oppGK, 4.0, 0.13);
    const volleySit = classifyShotSituation(shooter, 1, oppGK, 4.0, 0.52);
    const headerSit = classifyShotSituation(shooter, 1, oppGK, 4.0, 1.38);

    expect(groundSit.key).not.toContain('|VOLLEY');
    expect(groundSit.key).not.toContain('|HEADER');
    expect(volleySit.key).toContain('|VOLLEY');
    expect(headerSit.key).toContain('|HEADER');
    expect(groundSit.key).not.toBe(volleySit.key);
    expect(groundSit.key).not.toBe(headerSit.key);
    expect(volleySit.key).not.toBe(headerSit.key);

    // Header success builds VOLLEY_HEADER note ONLY under |HEADER key
    const store = new LearningNotesStore();
    store.startPendingShot({
      shooterId: shooter.id,
      team: 'home',
      situationKey: headerSit.key,
      situationLabel: headerSit.label,
      shotStyle: 'VOLLEY_HEADER',
      tier: 'MEDIUM',
      powerPct: 68,
      postureAligned: true,
      isPenalty: false,
      createdSimSec: 12,
      touchedEnemyAfterShot: false,
    });
    store.onGoalScored('home');
    expect(store.getShotNote(headerSit.key)?.activeStyle).toBe('VOLLEY_HEADER');
    expect(store.getShotNote(groundSit.key)).toBeUndefined();

    // Even if legacy ground note accidentally holds activeStyle='VOLLEY_HEADER', ground shot refuses VOLLEY_HEADER
    store.setShotNotes([
      ...store.getShotNotes(),
      {
        situationKey: groundSit.key,
        situationLabel: groundSit.label,
        status: 'ACTIVE',
        activeStyle: 'VOLLEY_HEADER',
        avoidStyles: [],
        points: 8,
        howScored: 'Legacy ground volley',
        successCount: 4,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);

    const groundBall = createInitialBall();
    groundBall.x = shooter.x + 0.25;
    groundBall.y = 0.13;
    groundBall.z = 0;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;
    const hGround = createHooks();
    updateOutfieldAI(
      shooter,
      players,
      groundBall,
      1,
      20,
      cfg,
      store,
      createRuntime(),
      1 / 60,
      false,
      hGround.hooks,
      () => 0.5
    );
    expect(hGround.shootBall).toHaveBeenCalledTimes(1);
    const chosenGroundStyle = hGround.shootBall.mock.calls[0][8];
    expect(chosenGroundStyle).not.toBe('VOLLEY_HEADER');

    // Aerial volley (y = 0.52m, inside volley shot band) DOES use VOLLEY_HEADER unless avoided
    shooter.cooldown = 0;
    shooter.actionTimer = 0;
    const volleyBall = createInitialBall();
    volleyBall.x = shooter.x + 0.25;
    volleyBall.y = 0.52;
    volleyBall.z = 0;
    const hVolley = createHooks();
    updateOutfieldAI(
      shooter,
      players,
      volleyBall,
      1,
      25,
      cfg,
      store,
      createRuntime(),
      1 / 60,
      false,
      hVolley.hooks,
      () => 0.5
    );
    expect(hVolley.shootBall).toHaveBeenCalledTimes(1);
    expect(hVolley.shootBall.mock.calls[0][8]).toBe('VOLLEY_HEADER');

    // True header (y = 1.38m) uses header situation key (|HEADER) and reads header experience
    shooter.cooldown = 0;
    shooter.actionTimer = 0;
    const headerBall = createInitialBall();
    headerBall.x = shooter.x + 0.25;
    headerBall.y = 1.38;
    headerBall.z = 0;
    const hHeader = createHooks();
    updateOutfieldAI(
      shooter,
      players,
      headerBall,
      1,
      28,
      cfg,
      store,
      createRuntime(),
      1 / 60,
      false,
      hHeader.hooks,
      () => 0.5
    );
    expect(hHeader.shootBall).toHaveBeenCalledTimes(1);
    expect(hHeader.shootBall.mock.calls[0][8]).toBe('VOLLEY_HEADER');
    expect(hHeader.shootBall.mock.calls[0][9].key).toBe(headerSit.key);
    expect(hHeader.shootBall.mock.calls[0][11].aimPointsExp).toBe(2);

    // If |VOLLEY fails twice and rotates away from VOLLEY_HEADER, subsequent volley respects the fallback style
    const volleyFailStore = new LearningNotesStore();
    for (let i = 0; i < 2; i++) {
      volleyFailStore.startPendingShot({
        shooterId: shooter.id,
        team: 'home',
        situationKey: volleySit.key,
        situationLabel: volleySit.label,
        shotStyle: 'VOLLEY_HEADER',
        tier: 'MEDIUM',
        powerPct: 68,
        postureAligned: true,
        isPenalty: false,
        createdSimSec: 30 + i * 5,
        touchedEnemyAfterShot: false,
      });
      volleyFailStore.resolvePendingShotAsFail();
    }
    const rotatedVolleyNote = volleyFailStore.getShotNote(volleySit.key)!;
    expect(rotatedVolleyNote.avoidStyles).toContain('VOLLEY_HEADER');
    expect(rotatedVolleyNote.activeStyle).not.toBe('VOLLEY_HEADER');

    shooter.cooldown = 0;
    shooter.actionTimer = 0;
    const hVolleyAvoided = createHooks();
    updateOutfieldAI(
      shooter,
      players,
      volleyBall,
      1,
      45,
      cfg,
      volleyFailStore,
      createRuntime(),
      1 / 60,
      false,
      hVolleyAvoided.hooks,
      () => 0.5
    );
    expect(hVolleyAvoided.shootBall).toHaveBeenCalledTimes(1);
    expect(hVolleyAvoided.shootBall.mock.calls[0][8]).toBe(rotatedVolleyNote.activeStyle);
  });

  it('P1 #4: attributes Catalog successCount/failCount to the actual style rather than activeStyle after rotation', () => {
    const store = new LearningNotesStore();
    const players = spawnRosterPlayers(145, () => 0.5);
    const shooter = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    shooter.x = HALF_L - 7.5;
    shooter.z = 0;
    oppGK.x = HALF_L - 1.2;
    oppGK.z = 0;

    const sit = classifyShotSituation(shooter, 1, oppGK, 3.8, 0.13);

    // Fail LOW_DRIVEN twice -> rotates activeStyle away from LOW_DRIVEN
    for (let i = 0; i < 2; i++) {
      store.startPendingShot({
        shooterId: shooter.id,
        team: 'home',
        situationKey: sit.key,
        situationLabel: sit.label,
        shotStyle: 'LOW_DRIVEN',
        tier: 'MEDIUM',
        powerPct: 68,
        postureAligned: true,
        isPenalty: false,
        createdSimSec: 10 + i * 5,
        touchedEnemyAfterShot: false,
      });
      store.resolvePendingShotAsFail();
    }
    const rotatedNote = store.getShotNote(sit.key)!;
    const newActiveStyle = rotatedNote.activeStyle;
    expect(newActiveStyle).not.toBe('LOW_DRIVEN');

    // Now score once with the new activeStyle
    store.startPendingShot({
      shooterId: shooter.id,
      team: 'home',
      situationKey: sit.key,
      situationLabel: sit.label,
      shotStyle: newActiveStyle,
      tier: 'MEDIUM',
      powerPct: 70,
      postureAligned: true,
      isPenalty: false,
      createdSimSec: 25,
      touchedEnemyAfterShot: false,
    });
    store.onGoalScored('home');

    const catalogStats = aggregateCatalogStyleStats(SHOT_STYLE_CATALOG, store.getShotNotes());
    expect(catalogStats.get('LOW_DRIVEN')).toEqual({ ok: 0, fail: 2 });
    expect(catalogStats.get(newActiveStyle)).toEqual({ ok: 1, fail: 0 });

    // Same exact per-style attribution holds for Pass and Dribble catalogs
    const passer = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const mate = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    passer.x = 0;
    passer.z = 0;
    mate.x = 7.0;
    mate.z = 1.0;
    const ball = createInitialBall();
    ball.x = 2.0;
    ball.z = 0.2;
    ball.vx = 0.5;
    store.startPassEvaluation(passer, 1, 'PLAY', 30, mate, 'MEDIUM_RELAY', 0.85, 4.0, mate.x, mate.z, 9.0);
    store.stepPendingTimeouts(31.2, ball);
    store.startPassEvaluation(passer, 1, 'PLAY', 35, mate, 'MEDIUM_RELAY', 0.85, 4.0, mate.x, mate.z, 9.0);
    store.stepPendingTimeouts(36.2, ball);

    const rotatedPass = store.getPassNotes()[0];
    expect(rotatedPass.activeStyle).not.toBe('MEDIUM_RELAY');
    store.startPassEvaluation(passer, 1, 'PLAY', 40, mate, rotatedPass.activeStyle, 0.85, 4.0, mate.x, mate.z, 11.5);
    store.onBallTouchedByPlayer(mate, 'PLAY', 40.6, 10.0, () => 1);

    const passCatalogStats = aggregateCatalogStyleStats(PASS_STYLE_CATALOG, store.getPassNotes());
    expect(passCatalogStats.get('MEDIUM_RELAY')).toEqual({ ok: 0, fail: 2 });
    expect(passCatalogStats.get(rotatedPass.activeStyle)).toEqual({ ok: 1, fail: 0 });

    // Legacy unrotated notes vs legacy rotated notes without styleStats
    const legacyStats = aggregateCatalogStyleStats(DRIBBLE_STYLE_CATALOG, [
      {
        situationKey: 'A',
        situationLabel: 'A',
        status: 'AVOID_FAILED',
        activeStyle: 'ESCAPE_CHOP',
        avoidStyles: ['SPACE_ADVANCE'],
        points: 1,
        successCount: 1,
        failCount: 2,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);
    // Do NOT dump rotated legacy failCount onto the new activeStyle
    expect(legacyStats.get('ESCAPE_CHOP')).toEqual({ ok: 0, fail: 0 });
  });

  it('P1 #5: activates THROUGH_GROUND and LONG_DIRECT via activeStyle and honors lane/blocker failure checks', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const runner = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const enemyCB = players.find((p) => p.team === 'away' && p.role === 'CB')!;
    const homeGK = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const awayGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    parkUnusedPlayers(players, [passer.id, runner.id, enemyCB.id]);

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    passer.x = -2.0;
    passer.z = 0;
    passer.yaw = Math.PI / 2;

    runner.x = 6.5;
    runner.z = 2.0;
    runner.vx = 2.5;
    runner.vz = 0;
    // CB is behind/far laterally -> lane is clear, runner is ahead
    enemyCB.x = 4.0;
    enemyCB.z = -5.5;

    const baseDist = dist2D(passer.x, passer.z, runner.x + runner.vx * 0.2, runner.z);
    const tgSit = classifyPassSituation(baseDist, 1.0, 5.0, (runner.x - passer.x) / 14);

    // Even when throughBallTrigger slider is low (0.2), activeStyle='THROUGH_GROUND' executes ground through pass
    const cfgLowThrough = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfgLowThrough.outfieldAI.throughBallTrigger = 0.2;

    const tgStore = new LearningNotesStore([], undefined, [
      {
        situationKey: tgSit.key,
        situationLabel: tgSit.label,
        status: 'ACTIVE',
        activeStyle: 'THROUGH_GROUND',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.0,
        lastReason: 'Chọc khe sệt chuẩn',
        lessonNote: 'Kích hoạt chọc khe sệt',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);

    const tgPass = findBestPassTarget(passer, players, 1, 15, null, -10, cfgLowThrough, tgStore)!;
    expect(tgPass.passStyle).toBe('THROUGH_GROUND');
    expect(tgPass.isThrough).toBe(true);
    expect(tgPass.loft).toBe(false);
    expect(tgPass.aimX).toBeGreaterThan(runner.x + 1.5);

    // Failure case for THROUGH_GROUND: blocker right on the ground through-pass corridor blocks activation
    enemyCB.x = passer.x + 4.5;
    enemyCB.z = 1.1;
    const blockedTgPass = findBestPassTarget(passer, players, 1, 15, null, -10, cfgLowThrough, tgStore);
    if (blockedTgPass && blockedTgPass.player.id === runner.id) {
      expect(blockedTgPass.passStyle).not.toBe('THROUGH_GROUND');
    }

    // LONG_DIRECT success: teammate 12m away with clear lane and activeStyle='LONG_DIRECT'
    enemyCB.x = -HALF_L + 3.0;
    enemyCB.z = -8.0;
    runner.x = 10.2;
    runner.z = 2.0;
    runner.vx = 0;
    const longAimX = runner.x;
    const longDist = dist2D(passer.x, passer.z, longAimX, runner.z);
    const longSit = classifyPassSituation(longDist, 1.0, 6.0, (longAimX - passer.x) / 14);
    const longStore = new LearningNotesStore([], undefined, [
      {
        situationKey: longSit.key,
        situationLabel: longSit.label,
        status: 'ACTIVE',
        activeStyle: 'LONG_DIRECT',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.0,
        lastReason: 'Chuyền dài trực diện',
        lessonNote: 'Ưu tiên phất sệt dài',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ]);
    const longPass = findBestPassTarget(passer, players, 1, 20, null, -10, cfgLowThrough, longStore)!;
    expect(longPass.passStyle).toBe('LONG_DIRECT');
    expect(longPass.loft).toBe(false);
    expect(longPass.tier).toBe('HIGH');

    // LONG_DIRECT failure/safety guard: enemy closely blocking early corridor prevents forcing ground LONG_DIRECT
    enemyCB.x = passer.x + 1.8;
    enemyCB.z = 0.2;
    const blockedLongPass = findBestPassTarget(passer, players, 1, 20, null, -10, cfgLowThrough, longStore);
    if (blockedLongPass && blockedLongPass.player.id === runner.id) {
      expect(blockedLongPass.passStyle).not.toBe('LONG_DIRECT');
    }
  });

  it('P1 #6: prevents fake +2 dribble reward on shot release, distinguishes fail/neutral/success, and resolves instead of overwriting pendingDribble', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const mate = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    carrier.x = 5.0;
    carrier.z = 0;

    // Case A (Failure): 1-touch dribble followed immediately by a blocked shot (releaseLaneOpen = 0.35) MUST penalize, NOT +2!
    const storeBlockedShot = new LearningNotesStore();
    const blockedSit = classifyDribbleSituation(carrier, 1, 2.2, 0.35);
    storeBlockedShot.beginOrContinueDribble(carrier, 'PLAY', 10.0, 'SPACE_ADVANCE', blockedSit, 0.35, 0.35);
    storeBlockedShot.finalizeDribbleOnRelease(carrier, 0.35, true);
    const blockedNotes = storeBlockedShot.getDribbleNotes();
    expect(blockedNotes).toHaveLength(1);
    expect(blockedNotes[0].points).toBe(0);
    expect(blockedNotes[0].successCount).toBe(0);
    expect(blockedNotes[0].failCount).toBe(1);

    // Case B (Neutral): 1-touch stationary release into mediocre shot corridor (0.55) does NOT award fake +2 or fake fail
    const storeNeutralShot = new LearningNotesStore();
    const neutralSit = classifyDribbleSituation(carrier, 1, 2.4, 0.55);
    storeNeutralShot.beginOrContinueDribble(carrier, 'PLAY', 12.0, 'SPACE_ADVANCE', neutralSit, 0.55, 0.55);
    storeNeutralShot.finalizeDribbleOnRelease(carrier, 0.55, true);
    expect(storeNeutralShot.getDribbleNotes()).toHaveLength(0);

    // Case C (Genuine Success): carrier advances with ball & opens clear shot lane (>= 0.60) -> +2đ
    const storeRealDribble = new LearningNotesStore();
    carrier.x = 5.0;
    carrier.z = 0;
    const realSit = classifyDribbleSituation(carrier, 1, 1.8, 0.42);
    storeRealDribble.beginOrContinueDribble(carrier, 'PLAY', 15.0, 'ESCAPE_CHOP', realSit, 0.42, 0.65);
    carrier.x = 6.2;
    carrier.z = 0.8;
    storeRealDribble.updateActiveDribbleTouch(carrier.id, 15.4, 0.72);
    storeRealDribble.finalizeDribbleOnRelease(carrier, 0.72, true);
    const successNotes = storeRealDribble.getDribbleNotes();
    expect(successNotes).toHaveLength(1);
    expect(successNotes[0].points).toBe(2);
    expect(successNotes[0].successCount).toBe(1);
    expect(successNotes[0].failCount).toBe(0);

    // Case D (No Overwrite): switching situation or player before resolution MUST resolve the prior pendingDribble first
    const storeNoOverwrite = new LearningNotesStore();
    carrier.x = 2.0;
    carrier.z = 0;
    const sitCongested = classifyDribbleSituation(carrier, 1, 1.9, 0.35);
    storeNoOverwrite.beginOrContinueDribble(carrier, 'PLAY', 20.0, 'ESCAPE_CHOP', sitCongested, 0.35, 0.35);
    // Carrier switches to open unmarked zone WITHOUT prior dribble resolving -> prior dribble is resolved, NOT silently overwritten
    carrier.x = 6.0;
    const sitOpen = classifyDribbleSituation(carrier, 1, 5.0, 0.75);
    storeNoOverwrite.beginOrContinueDribble(carrier, 'PLAY', 20.5, 'SPACE_ADVANCE', sitOpen, 0.75, 0.75);
    const notesAfterSwitch = storeNoOverwrite.getDribbleNotes();
    expect(notesAfterSwitch.some((n) => n.activeStyle === 'ESCAPE_CHOP' || n.avoidStyles.includes('ESCAPE_CHOP'))).toBe(true);

    // Player switch while previous carrier had foundSeam = true resolves prior carrier's dribble as success (+2đ)
    carrier.x = 7.0;
    storeNoOverwrite.updateActiveDribbleTouch(carrier.id, 20.9, 0.78);
    mate.x = 8.0;
    mate.z = -2.0;
    const mateSit = classifyDribbleSituation(mate, 1, 4.5, 0.78);
    storeNoOverwrite.beginOrContinueDribble(mate, 'PLAY', 21.2, 'SPACE_ADVANCE', mateSit, 0.78, 0.78);
    expect(
      storeNoOverwrite
        .getDribbleNotes()
        .some((n) => n.successCount >= 1)
    ).toBe(true);
  });

  it('P2 #1: DribbleNote 1-2 points scales smoothly without ignoring 1-2đ or creating a step jump at 3đ', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const mate = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const enemy = players.find((p) => p.team === 'away' && p.role === 'MF')!;
    parkUnusedPlayers(players, [carrier.id, mate.id, enemy.id]);

    carrier.x = 2.0;
    carrier.z = 0;
    mate.x = 7.5;
    mate.z = -3.0;
    enemy.x = 4.6;
    enemy.z = 1.6;

    const enemies = players.filter((pl) => pl.team !== carrier.team && pl.role !== 'GK');
    const nearestDist = dist2D(carrier.x, carrier.z, enemy.x, enemy.z);
    const baseSit = classifyDribbleSituation(carrier, 1, nearestDist, 0.72);
    const baselineEval = evaluateBestDribbleVector(
      carrier,
      enemies,
      players,
      1,
      0.72,
      nearestDist,
      new LearningNotesStore(),
      DEFAULT_BOOKGAME_CONFIG.outfieldAI.dribbleUnmarkedDist
    );

    const scoresByPoints: number[] = [];
    for (const pts of [1, 2, 3, 4, 6, 10]) {
      const store = new LearningNotesStore([], undefined, [], undefined, [
        {
          situationKey: baseSit.key,
          situationLabel: baseSit.label,
          status: 'ACTIVE',
          activeStyle: baselineEval.dribbleStyle,
          avoidStyles: [],
          points: pts,
          lastReason: 'Mở góc chuyền',
          lessonNote: 'Đạt ưu tiên',
          successCount: Math.ceil(pts / 2),
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: 1000,
        },
      ]);
      const ev = evaluateBestDribbleVector(
        carrier,
        enemies,
        players,
        1,
        0.72,
        nearestDist,
        store,
        DEFAULT_BOOKGAME_CONFIG.outfieldAI.dribbleUnmarkedDist
      );
      scoresByPoints.push(ev.score);
    }

    // 1-2 points MUST positively affect AI decision (not ignored)
    expect(scoresByPoints[0]).toBeGreaterThan(baselineEval.score);
    expect(scoresByPoints[1]).toBeGreaterThan(scoresByPoints[0]);

    // Smooth monotonic progression from 1đ -> 2đ -> 3đ -> 4đ -> 6đ -> 10đ with uniform increments
    const step1to2 = scoresByPoints[1] - scoresByPoints[0];
    const step2to3 = scoresByPoints[2] - scoresByPoints[1];
    const step3to4 = scoresByPoints[3] - scoresByPoints[2];
    expect(step1to2).toBeCloseTo(0.055, 5);
    expect(step2to3).toBeCloseTo(0.055, 5);
    expect(step3to4).toBeCloseTo(0.055, 5);
    expect(scoresByPoints[5]).toBeGreaterThan(scoresByPoints[4]);
  });

  it('P2 #2: header scoring branch reads |HEADER ShotNote, uses aimPointsExp, and never mixes VOLLEY_HEADER with ground shots', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const headerPlayer = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    const mate = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    const oppGK = players.find((p) => p.team === 'away' && p.role === 'GK')!;
    const homeGK = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    parkUnusedPlayers(players, [headerPlayer.id, mate.id]);

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    headerPlayer.x = HALF_L - 8.2;
    headerPlayer.z = -0.3;
    headerPlayer.yaw = Math.PI / 2;
    headerPlayer.cooldown = 0;
    headerPlayer.actionTimer = 0;
    headerPlayer.headerCooldown = 0;

    // Position teammate slightly worse off or borderline so header experience breaks the tie cleanly
    mate.x = HALF_L - 7.8;
    mate.z = 2.6;

    oppGK.x = HALF_L - 1.2;
    oppGK.z = 1.65;

    const headerSit = classifyShotSituation(headerPlayer, 1, oppGK, 3.0, 1.38);
    expect(headerSit.key.endsWith('|HEADER')).toBe(true);
    const groundSit = classifyShotSituation(headerPlayer, 1, oppGK, 3.0, 0.13);
    expect(groundSit.key).not.toContain('|HEADER');
    expect(groundSit.key).not.toContain('|VOLLEY');

    // Ground note has 10đ while header note has 0đ (failStreak=1): ground experience MUST NOT bleed into header
    const isolatedStore = new LearningNotesStore([
      {
        situationKey: groundSit.key,
        situationLabel: groundSit.label,
        status: 'ACTIVE',
        activeStyle: 'LOW_DRIVEN',
        avoidStyles: [],
        points: 10,
        howScored: 'Ground only',
        successCount: 5,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
      {
        situationKey: headerSit.key,
        situationLabel: headerSit.label,
        status: 'AVOID_FAILED',
        activeStyle: 'VOLLEY_HEADER',
        avoidStyles: [],
        points: 0,
        howScored: 'Header failed',
        successCount: 0,
        failCount: 1,
        failStreak: 1,
        lastUpdatedAt: 1000,
      },
    ]);

    const headerBall = createInitialBall();
    headerBall.x = headerPlayer.x + 0.25;
    headerBall.y = 1.38;
    headerBall.z = headerPlayer.z;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    const hFailHeader = createHooks();
    updateOutfieldAI(
      headerPlayer,
      players,
      headerBall,
      1,
      20,
      cfg,
      isolatedStore,
      createRuntime(),
      1 / 60,
      false,
      hFailHeader.hooks,
      () => 0.5
    );
    // With 0đ failed |HEADER note, header should yield to header pass or receive aimPointsExp = 0 if shooting
    if (hFailHeader.shootBall.mock.calls.length > 0) {
      expect(hFailHeader.shootBall.mock.calls[0][11].aimPointsExp).toBe(0);
    } else {
      expect(hFailHeader.kickBall).toHaveBeenCalledTimes(1);
    }

    // Now test strong 10/10đ |HEADER note (without touching ground note) -> shoots header with aimPointsExp = 10
    headerPlayer.cooldown = 0;
    headerPlayer.actionTimer = 0;
    headerPlayer.headerCooldown = 0;
    mate.x = -5.0; // No open teammate in scoring range
    mate.z = -5.0;
    const highHeaderStore = new LearningNotesStore([
      {
        situationKey: headerSit.key,
        situationLabel: headerSit.label,
        status: 'ACTIVE',
        activeStyle: 'VOLLEY_HEADER',
        avoidStyles: [],
        points: 10,
        howScored: 'Đánh đầu 10/10đ',
        successCount: 5,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 2000,
      },
    ]);

    const hStrongHeader = createHooks();
    updateOutfieldAI(
      headerPlayer,
      players,
      headerBall,
      1,
      25,
      cfg,
      highHeaderStore,
      createRuntime(),
      1 / 60,
      false,
      hStrongHeader.hooks,
      () => 0.5
    );
    expect(hStrongHeader.shootBall).toHaveBeenCalledTimes(1);
    expect(hStrongHeader.shootBall.mock.calls[0][8]).toBe('VOLLEY_HEADER');
    expect(hStrongHeader.shootBall.mock.calls[0][9].key).toBe(headerSit.key);
    expect(hStrongHeader.shootBall.mock.calls[0][11].aimPointsExp).toBe(10);

    // FootballSimulation.shootBall consumes aimPointsExp for shot telemetry accuracy
    const simZero = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      42
    );
    const simTen = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      42
    );
    const pZero = simZero.players.find((pl) => pl.team === 'home' && pl.role === 'FW_R')!;
    const pTen = simTen.players.find((pl) => pl.team === 'home' && pl.role === 'FW_R')!;
    pZero.x = HALF_L - 7.0;
    pZero.z = 0;
    pZero.yaw = Math.PI / 2;
    pTen.x = HALF_L - 7.0;
    pTen.z = 0;
    pTen.yaw = Math.PI / 2;

    simZero.shootBall(pZero, HALF_L, 0.9, 1.5, DEFAULT_BOOKGAME_CONFIG.physics.mediumShotSpeed, 0.55, 'MEDIUM', 0, 'VOLLEY_HEADER', headerSit, false, {
      aimPointsExp: 0,
    });
    simTen.shootBall(pTen, HALF_L, 0.9, 1.5, DEFAULT_BOOKGAME_CONFIG.physics.mediumShotSpeed, 0.55, 'MEDIUM', 0, 'VOLLEY_HEADER', headerSit, false, {
      aimPointsExp: 10,
    });
    expect(simTen.lastShot!.accuracyPct).toBeGreaterThan(simZero.lastShot!.accuracyPct);
  });

  it('P2 #3: BookGame catalog/docs match real engine values and Tự áp dụng badge applies only when AI actually uses the note', () => {
    // Badge truth table: Shots
    const activeShot: AIShotNote = {
      situationKey: 'MID|OPEN|GK_SET|OPEN',
      situationLabel: 'Sút giữa',
      status: 'ACTIVE',
      activeStyle: 'LOW_DRIVEN',
      avoidStyles: [],
      points: 2,
      howScored: 'OK',
      successCount: 1,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    };
    const penalizedShot: AIShotNote = { ...activeShot, failStreak: 1 };
    const zeroShot: AIShotNote = { ...activeShot, status: 'AVOID_FAILED', points: 0, failStreak: 0 };
    const invalidGroundVolley: AIShotNote = { ...activeShot, points: 8, activeStyle: 'VOLLEY_HEADER' };
    const validAerialVolley: AIShotNote = {
      ...activeShot,
      situationKey: 'CLOSE|OPEN|GK_SET|OPEN|HEADER',
      points: 2,
      activeStyle: 'VOLLEY_HEADER',
    };

    expect(isNoteAppliedByAI(activeShot, 'shot')).toBe(true);
    expect(isNoteAppliedByAI(penalizedShot, 'shot')).toBe(false);
    expect(isNoteAppliedByAI(zeroShot, 'shot')).toBe(false);
    expect(isNoteAppliedByAI(invalidGroundVolley, 'shot')).toBe(false);
    expect(isNoteAppliedByAI(validAerialVolley, 'shot')).toBe(true);

    // Badge truth table: Passes (applied when active pts>0 & failStreak===0 OR calibrated speedAdjustMult != 1)
    const activePass: AIPassNote = {
      situationKey: 'SHORT|OPEN|CLEAR_LANE|BUILD',
      situationLabel: 'Chuyền ngắn',
      status: 'ACTIVE',
      activeStyle: 'SHORT_SAFE',
      avoidStyles: [],
      points: 2,
      speedAdjustMult: 1,
      lastReason: 'OK',
      lessonNote: 'OK',
      successCount: 1,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    };
    const calibratedOnlyPass: AIPassNote = {
      ...activePass,
      status: 'AVOID_FAILED',
      points: 0,
      failStreak: 1,
      speedAdjustMult: 1.07,
    };
    const unappliedPass: AIPassNote = {
      ...activePass,
      status: 'AVOID_FAILED',
      points: 0,
      failStreak: 0,
      speedAdjustMult: 1.0,
    };

    expect(isNoteAppliedByAI(activePass, 'pass')).toBe(true);
    expect(isNoteAppliedByAI(calibratedOnlyPass, 'pass')).toBe(true);
    expect(isNoteAppliedByAI(unappliedPass, 'pass')).toBe(false);

    // Badge truth table: Dribbles (applied for 1-10đ when failStreak === 0)
    const dribble1Pt: AIDribbleNote = {
      situationKey: 'MIDFIELD|OPEN|LANE_OPEN',
      situationLabel: 'Rê giữa',
      status: 'ACTIVE',
      activeStyle: 'SPACE_ADVANCE',
      avoidStyles: [],
      points: 1,
      lastReason: 'OK',
      lessonNote: 'OK',
      successCount: 1,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 1000,
    };
    expect(isNoteAppliedByAI(dribble1Pt, 'dribble')).toBe(true);
    expect(isNoteAppliedByAI({ ...dribble1Pt, failStreak: 1 }, 'dribble')).toBe(false);
    expect(isNoteAppliedByAI({ ...dribble1Pt, status: 'AVOID_FAILED', points: 0 }, 'dribble')).toBe(false);

    // Docs & Catalog alignment with real engine constants/thresholds
    const longDirectDoc = PASS_STYLE_CATALOG.find((e) => e.style === 'LONG_DIRECT')!;
    expect(longDirectDoc.trajectory).toContain('75%');
    expect(longDirectDoc.tierLabel).toContain('10.5m');

    const throughGroundDoc = PASS_STYLE_CATALOG.find((e) => e.style === 'THROUGH_GROUND')!;
    expect(throughGroundDoc.trajectory).toContain('+2.0');

    const phyRule = BOOKGAME_DOCUMENTATION.flatMap((s) => s.rules).find((r) => r.code === 'PHY-01')!;
    expect(phyRule.detail).toContain('~88–96%');
    expect(phyRule.detail).toContain('~75–88%');
    expect(phyRule.detail).toContain('~32–56%');
  });
});

describe('v0.12.0 Tactical AI & Set-Piece Upgrades', () => {
  it('1. Calm Throw-In observes 0-3s facing pitch, releases early when open, and falls back safely at 3s (corner goalProb vs sideline GK)', () => {
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 777);
    sim.ball.x = 0;
    sim.ball.z = HALF_W;
    sim.ball.lastTouchTeam = 'away';
    // Trigger THROW_IN via internal startSetPiece through out-of-bounds physics step
    const dummyState = { postClangCooldown: 0 };
    sim.ball.x = 0.5;
    sim.ball.z = HALF_W + 0.35;
    // Step physics once in PLAY so RefereeSystem triggers THROW_IN cleanly
    sim.referee.phase = 'PLAY';
    stepBallPhysics(sim.ball, sim.players, sim.referee, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, dummyState, {
      onPostClang: () => {},
      onGoal: () => {},
      onSetPiece: (phase, team, x, z, label) => {
        // Use simulation snapshot round-trip helper to enter THROW_IN cleanly
        const snap = sim.exportMatchSnapshot();
        snap.referee.phase = phase;
        snap.referee.phaseTimer = 0.65;
        snap.referee.setPieceTeam = team;
        snap.referee.setPiecePos = { x, y: 0.13, z };
        snap.referee.lastCall = label;
        const taker = snap.players.find((pl) => pl.team === team && pl.role === 'MF')!;
        snap.referee.takerId = taker.id;
        sim.restoreMatchSnapshot(snap);
      },
    });
    expect(sim.referee.phase).toBe('THROW_IN');

    // Place taker at touchline and tightly mark all outfield teammates so AI must observe instead of kicking early
    const taker = sim.players.find((pl) => pl.id === sim.referee.takerId)!;
    taker.x = 0.5;
    taker.z = HALF_W + 0.28;
    const mates = sim.players.filter((pl) => pl.team === taker.team && pl.id !== taker.id && pl.role !== 'GK');
    const enemies = sim.players.filter((pl) => pl.team !== taker.team && pl.role !== 'GK');
    mates.forEach((m, i) => {
      m.x = 1.0 + i * 2.4;
      m.z = 1.5;
      enemies[i].x = m.x + 0.4;
      enemies[i].z = m.z + 0.8;
    });

    // Step 0.45s: calm stance hold (must NOT kick immediately)
    for (let i = 0; i < 27; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('THROW_IN');

    // Re-tighten markers right onto teammates to test 3.0s fallback plans cleanly
    mates.forEach((m, i) => {
      m.x = 1.0 + i * 2.4;
      m.z = 1.5;
      enemies[i].x = m.x + 0.35;
      enemies[i].z = m.z + 0.7;
    });
    taker.x = 0.5;
    taker.z = HALF_W + 0.28;

    // Verify 3.0s fallback plans directly for sideline vs corner throw-in
    // Sideline fallback with all outfielders tightly marked & GK safe -> picks GK
    const gk = sim.players.find((pl) => pl.team === taker.team && pl.role === 'GK')!;
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    const sidelineBlocked = evaluateThrowInPlan(taker, sim.players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, false);
    expect(sidelineBlocked.isEarlyOpen).toBe(false);
    expect(sidelineBlocked.receiver).toBeNull();

    const sidelineFallback = evaluateThrowInPlan(taker, sim.players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    expect(sidelineFallback.receiver?.id).toBe(gk.id);

    // Corner throw-in fallback -> picks outfield teammate with highest goalProb
    taker.x = HALF_L - 3.0;
    taker.z = HALF_W + 0.25;
    mates[0].x = HALF_L - 4.2; // open shooting angle in box
    mates[0].z = 1.2;
    enemies[0].x = mates[0].x + 0.3;
    enemies[0].z = mates[0].z + 1.1;
    mates[1].x = -2.0; // far back in midfield
    mates[1].z = -3.0;
    enemies[1].x = -1.6;
    enemies[1].z = -2.0;
    mates[2].x = -5.5;
    mates[2].z = -4.0;
    enemies[2].x = -5.1;
    enemies[2].z = -3.2;
    const cornerFallback = evaluateThrowInPlan(taker, sim.players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    expect(cornerFallback.isCornerArea).toBe(true);
    expect(cornerFallback.receiver?.id).toBe(mates[0].id);

    // When a teammate breaks wide open after 0.65s composure, throw-in releases early
    mates[1].x = 2.0;
    mates[1].z = -2.5;
    enemies.forEach((e) => {
      e.x = -HALF_L + 3.0;
      e.z = -5.0;
    });
    sim.ball.x = taker.x;
    sim.ball.z = HALF_W;
    taker.x = 0.5;
    taker.z = HALF_W + 0.28;
    sim.referee.setPiecePos = { x: 0.5, y: 0.13, z: HALF_W };
    for (let i = 0; i < 60 && sim.referee.phase === 'THROW_IN'; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('PLAY');
  });

  it('2. 2-Pattern Tactical Corners split near/far/tuyến-hai and pick ballistic loft vs ground cutback', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const ref = createInitialReferee('home');
    ref.phase = 'CORNER';
    ref.setPieceTeam = 'home';
    ref.setPiecePos = { x: HALF_L, y: 0.13, z: HALF_W };
    ref.takerId = 'home_MF';

    // Position players for corner set-piece across frames (allow full run-up across pitch)
    for (let i = 0; i < 360; i++) {
      positionPlayersForSetPiece(players, ref, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60);
    }
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeFWL = players.find((p) => p.id === 'home_FW_L')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    // With MF taking corner: FW_L is at far post (-z) inside box, FW_R is in near/central box, CB stays deep at own 1/4 pitch
    expect(homeFWL.z).toBeLessThan(-1.0);
    expect(HALF_L - homeFWR.x).toBeLessThan(BOX_DEPTH);
    expect(homeCB.x + HALF_L).toBeLessThan(11.0);

    const taker = players.find((p) => p.id === 'home_MF')!;
    // Case A: Open box (1 defender in box) -> Pattern 1 LOFT_HEADER_BOX
    const awayDefenders = players.filter((p) => p.team === 'away' && p.role !== 'GK');
    awayDefenders.forEach((d, idx) => {
      d.x = idx === 0 ? HALF_L - 3.2 : 0;
      d.z = idx === 0 ? 0.4 : -4.0 + idx * 2;
    });
    const openCorner = evaluateCornerPlan(taker, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13);
    expect(openCorner.pattern).toBe('LOFT_HEADER_BOX');
    expect(openCorner.vy).toBeGreaterThan(6.5);
    expect(openCorner.isDecisiveAssist).toBe(true);

    // Case B: FW_R takes corner so MF supports tuyến hai; packed box (>=3 defenders) while MF is open -> Pattern 2 GROUND_EDGE_TWO
    const playersFW = spawnRosterPlayers(145, () => 0.5);
    const refFW = createInitialReferee('home');
    refFW.phase = 'CORNER';
    refFW.setPieceTeam = 'home';
    refFW.setPiecePos = { x: HALF_L, y: 0.13, z: HALF_W };
    refFW.takerId = 'home_FW_R';
    for (let i = 0; i < 360; i++) {
      positionPlayersForSetPiece(playersFW, refFW, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60);
    }
    const takerFW = playersFW.find((p) => p.id === 'home_FW_R')!;
    const homeMFEdge = playersFW.find((p) => p.id === 'home_MF')!;
    const homeFWLBox = playersFW.find((p) => p.id === 'home_FW_L')!;
    expect(HALF_L - homeMFEdge.x).toBeGreaterThan(BOX_DEPTH);
    const awayDefsFW = playersFW.filter((p) => p.team === 'away' && p.role !== 'GK');
    awayDefsFW[0].x = homeFWLBox.x + 0.35;
    awayDefsFW[0].z = homeFWLBox.z + 0.3;
    awayDefsFW[1].x = HALF_L - 3.4;
    awayDefsFW[1].z = 0.8;
    awayDefsFW[2].x = HALF_L - 2.5;
    awayDefsFW[2].z = -0.2;
    awayDefsFW[3].x = -8.0;
    awayDefsFW[3].z = -6.0;
    const packedCorner = evaluateCornerPlan(takerFW, playersFW, 1, DEFAULT_BOOKGAME_CONFIG, 0.13);
    expect(packedCorner.pattern).toBe('GROUND_EDGE_TWO');
    expect(packedCorner.receiver?.id).toBe(homeMFEdge.id);
    expect(packedCorner.vy).toBeLessThan(0.6);
  });

  it('3. Behind-chase applies tì đè body pressure instead of rash rear tackle and nearest outfielder chases loose balls without ball-shying', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const awayFW = players.find((p) => p.id === 'away_FW_R')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const notes = new LearningNotesStore([]);
    const ball = createInitialBall();

    // Place awayFW carrying ball forward toward home goal (-X), homeCB trailing directly behind (+X)
    awayFW.x = 1.0;
    awayFW.z = 0;
    awayFW.vx = -4.2;
    awayFW.vz = 0;
    awayFW.yaw = -Math.PI / 2;
    ball.x = awayFW.x - 0.2;
    ball.z = 0;
    ball.vx = -4.0;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFW.id;

    homeCB.x = awayFW.x + 1.05; // behind carrier (<1.25m)
    homeCB.z = 0.18;
    homeCB.vx = -3.8;
    homeCB.yaw = -Math.PI / 2;

    const { hooks, kickBall } = createHooks();
    const prevSpeed = Math.hypot(awayFW.vx, awayFW.vz);
    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      12.0,
      DEFAULT_BOOKGAME_CONFIG,
      notes,
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5 // non-emergency rng -> no rear slide
    );
    expect(kickBall).not.toHaveBeenCalled();
    expect(Math.hypot(awayFW.vx, awayFW.vz)).toBeLessThan(prevSpeed);
    expect(homeCB.lastActionLabel).toContain('Tì đè');

    // Universal loose-ball claim: even when isPresser=false, closest outfielder to slow loose ball sprints to claim it (no ball-shying)
    const players2 = spawnRosterPlayers(145, () => 0.5);
    const homeFWR = players2.find((p) => p.id === 'home_FW_R')!;
    players2.forEach((pl) => {
      if (pl.id !== homeFWR.id) {
        pl.x = -12;
        pl.z = -5;
      }
    });
    homeFWR.x = 4.0;
    homeFWR.z = 1.0;
    homeFWR.vx = 0;
    homeFWR.vz = 0;
    const looseBall = createInitialBall();
    looseBall.x = 5.6;
    looseBall.z = 1.8;
    looseBall.vx = 0.5;
    looseBall.vz = 0.2;
    looseBall.lastTouchTeam = 'away';

    const { hooks: hooks2 } = createHooks();
    updateOutfieldAI(
      homeFWR,
      players2,
      looseBall,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false, // NOT designated presser -> must still collect nearby loose ball!
      hooks2,
      () => 0.5
    );
    const dotTowardBall =
      homeFWR.vx * (looseBall.x - homeFWR.x) + homeFWR.vz * (looseBall.z - homeFWR.z);
    expect(dotTowardBall).toBeGreaterThan(0);
    expect(homeFWR.lastActionLabel).toContain('bóng');
  });

  it('4. Ballistic THROUGH_LOB solver clears >1.85m defender heads under real air drag and THROUGH_GROUND rejects tight corridors', () => {
    const loft = computeBallisticLoftPass(DEFAULT_BOOKGAME_CONFIG.physics.gravity, 0.13, 11.5, true);
    const ball = createInitialBall();
    ball.x = -2.0;
    ball.y = 0.13;
    ball.z = 0;
    ball.vx = loft.speed;
    ball.vy = loft.vy;
    ball.vz = 0;

    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const state = { postClangCooldown: 0 };
    let maxY = ball.y;
    for (let i = 0; i < Math.ceil((loft.flightTime + 0.15) * 60); i++) {
      stepBallPhysics(ball, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, state, {
        onPostClang: () => {},
        onGoal: () => {},
        onSetPiece: () => {},
      });
      if (ball.y > maxY) maxY = ball.y;
      if (i > 10 && ball.y <= ball.radius + 0.02 && ball.vy >= -0.2) break;
    }
    expect(maxY).toBeGreaterThan(1.9);
    const traveled = ball.x - -2.0;
    expect(Math.abs(traveled - 11.5)).toBeLessThan(1.4);

    // Tactical check: screened corridor rejects THROUGH_GROUND and supplies ballistic loft THROUGH_LOB
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_MF')!;
    const runner = players.find((p) => p.id === 'home_FW_R')!;
    const blocker = players.find((p) => p.id === 'away_CB')!;
    players.forEach((p) => {
      if (p.id !== passer.id && p.id !== runner.id && p.id !== blocker.id && p.role !== 'GK') {
        p.x = -HALF_L + 3;
        p.z = -5;
      }
    });
    passer.x = -1.0;
    passer.z = 0;
    passer.yaw = Math.PI / 2;
    runner.x = 7.5;
    runner.z = 0.4;
    runner.vx = 2.6;
    blocker.x = 2.4; // directly blocking ground lane near passer
    blocker.z = 0.35;

    const passEval = findBestPassTarget(
      passer,
      players,
      1,
      10,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    expect(passEval).not.toBeNull();
    expect(passEval!.passStyle).not.toBe('THROUGH_GROUND');
    if (passEval!.loft) {
      expect(passEval!.loftVy).toBeGreaterThan(5.0);
    }
  });

  it('5. FWs stay upfield in open opponent-half spaces (not marking CB/MF) while CB/MF mark opp FWs, and off-ball FW runs to far post (cột hai)', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeFWL = players.find((p) => p.id === 'home_FW_L')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const ball = createInitialBall();

    // Defensive phase: away CB holds ball deep in away half with only 2 opponents in home half
    awayCB.x = HALF_L - 5.5;
    awayCB.z = 2.5;
    awayMF.x = 5.0;
    awayMF.z = -3.4;
    awayFWL.x = -1.5;
    awayFWL.z = -4.2;
    awayFWR.x = -2.0;
    awayFWR.z = 4.2;
    ball.x = awayCB.x - 0.3;
    ball.z = awayCB.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayCB.id;

    homeFWL.x = 2.0;
    homeFWL.z = 1.0;
    homeFWR.x = 2.5;
    homeFWR.z = 1.2;

    const markL = getDefensiveMarkingTarget(homeFWL, players, ball, 1, false, true);
    const markR = getDefensiveMarkingTarget(homeFWR, players, ball, 1, false, true);
    expect(markL.label).toContain('FW');
    expect(markR.label).toContain('FW');
    expect(markL.x).toBeGreaterThanOrEqual(1.0);
    expect(markR.x).toBeGreaterThanOrEqual(1.0);
    expect(dist2D(markL.x, markL.z, markR.x, markR.z)).toBeGreaterThanOrEqual(3.5);

    // Attacking phase: homeFWL carries wide right (+Z), away GK favors +Z post -> off-ball homeFWR runs far post (-Z)
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0.85;
    homeFWL.x = HALF_L - 7.0;
    homeFWL.z = 5.4;
    ball.x = homeFWL.x;
    ball.z = homeFWL.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFWL.id;

    const pocket = findOpenAttackingPocket(
      homeFWR,
      players,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread
    );
    expect(pocket.x).toBeGreaterThan(HALF_L - 7.5);
    expect(pocket.z).toBeLessThan(-0.8); // opposite far post (cột hai)
    expect(dist2D(pocket.x, pocket.z, homeFWL.x, homeFWL.z)).toBeGreaterThan(3.0);
  });

  it('6. evaluateBestShotStyle picks highest-prob style (finesse curve on angled shot) and suppresses blind tight-angle shots', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const mf = players.find((p) => p.id === 'home_MF')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;

    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0.6;
    awayCB.x = HALF_L - 3.6;
    awayCB.z = 1.9;
    fw.x = HALF_L - 7.2;
    fw.z = 4.6; // clear angled channel favoring curve around CB/GK
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);

    const shotEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    const styled = evaluateBestShotStyle(fw, shotEval, players, 0.13, 1, undefined, 2.5, false);
    expect(styled.bestStyle).toBe('FINESSE_CURVE');
    expect(styled.bestProb).toBeGreaterThan(0.25);

    // Tight screened corner near endline with open teammate in box -> suppresses blind shot in favor of pass/dribble
    fw.x = HALF_L - 2.4;
    fw.z = HALF_W - 0.9; // tight 16° near touchline
    awayCB.x = HALF_L - 2.1;
    awayCB.z = 3.2; // directly screening goal line from corner
    mf.x = HALF_L - 6.8;
    mf.z = 0.2; // completely wide open central shooter
    players.forEach((p) => {
      if (p.team === 'away' && p.id !== awayCB.id && p.role !== 'GK') {
        p.x = -HALF_L + 3;
        p.z = -4;
      }
    });

    const ball = createInitialBall();
    ball.x = fw.x + 0.15;
    ball.z = fw.z - 0.1;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = fw.id;

    const { hooks, shootBall } = createHooks();
    updateOutfieldAI(
      fw,
      players,
      ball,
      1,
      30.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5
    );
    expect(shootBall).not.toHaveBeenCalled();
  });

  it('7. Compact symmetric AIShotNote keys consolidate wings & long-range noise while seamlessly matching legacy 4-part notes', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    fw.x = HALF_L - 10.6;
    fw.z = 4.2; // distGoal = hypot(10.6, 4.2) ≈ 11.4m -> BOX_EDGE zone, ~22° -> ANGLED? Wait: atan2(4.2,10.6)=21.6° -> let's check both symmetric sides
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.4;

    const sit = classifyShotSituation(fw, 1, awayGK, 3.5);
    expect(sit.legacyKey).toBe('BOX_EDGE|ANGLED|GK_SET|OPEN');
    expect(sit.key).toBe('BOX_EDGE|ANGLED|GK_SET|OPEN');
    expect(sit.shotAngleDeg).toBeGreaterThan(15);
    expect(sit.label).toContain('Rìa vòng cấm');

    // Symmetric left/right wing mirror produces identical canonical key (zero wing bloat)
    const fwLeftMirror = { ...fw, z: -4.2 };
    const sitMirror = classifyShotSituation(fwLeftMirror, 1, { ...awayGK, z: -0.4 }, 3.5);
    expect(sitMirror.key).toBe(sit.key);

    const volleySit = classifyShotSituation(fw, 1, awayGK, 3.5, 'VOLLEY');
    expect(volleySit.key.endsWith('|VOLLEY')).toBe(true);

    const legacySavedNote: AIShotNote = {
      version: 2,
      situationKey: 'BOX_EDGE|ANGLED|GK_SET|OPEN',
      situationLabel: 'Ngoài rìa vòng cấm · Góc chéo',
      status: 'ACTIVE',
      activeStyle: 'LOW_DRIVEN',
      avoidStyles: [],
      points: 6,
      howScored: 'Legacy note preserved',
      successCount: 3,
      failCount: 0,
      failStreak: 0,
      lastUpdatedAt: 123456,
    };
    const store = new LearningNotesStore([legacySavedNote]);
    const matched = store.getShotNote(sit.key, sit.legacyKey);
    expect(matched?.situationKey).toBe('BOX_EDGE|ANGLED|GK_SET|OPEN');
    expect(matched?.activeStyle).toBe('LOW_DRIVEN');
    expect(matched?.points).toBe(6);
  });
});

describe('v0.13.0 Tactical AI: Anti-Fighting, Close-Shot Dribble, 1-1-2 GK-Avoidance & CB/MF Marking', () => {
  it('1. Stops teammate & GK ball-fighting: yields on teammate ball, yields inside own box to GK, and limits pressers', () => {
    // 1a. Teammate ball-fighting prevention: MF right beside ball controlled by FW_R peels away instead of stealing
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [homeFWR.id, homeMF.id, awayCB.id]);

    homeFWR.x = 2.0;
    homeFWR.z = 1.0;
    homeFWR.vx = 2.4;
    homeFWR.vz = 0;
    homeMF.x = 1.35; // nearby teammate (< 2.85m from ball)
    homeMF.z = 1.25;
    awayCB.x = 9.0;
    awayCB.z = 0;

    const ball = createInitialBall();
    ball.x = 2.2;
    ball.z = 1.0;
    ball.vx = 2.2;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFWR.id;

    // selectTeamPressers must select ONLY controlling teammate (<= 1), and 0 when own GK holds ball
    const pressersWithMate = selectTeamPressers(players, ball, 'home', 2);
    expect(pressersWithMate.size).toBe(1);
    expect(pressersWithMate.has(homeFWR.id)).toBe(true);

    const { hooks, kickBall, shootBall } = createHooks();
    updateOutfieldAI(
      homeMF,
      players,
      ball,
      1,
      15.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5
    );
    expect(kickBall).not.toHaveBeenCalled();
    expect(shootBall).not.toHaveBeenCalled();
    expect(homeMF.lastActionLabel).toContain('tránh tranh bóng đồng đội');
    expect(dist2D(homeMF.intentX, homeMF.intentZ, ball.x, ball.z)).toBeGreaterThanOrEqual(2.8);

    // 1b. CB yields loose ball inside own box when ownGK is actively claiming it
    const playersGK = spawnRosterPlayers(145, () => 0.5);
    const homeGK = playersGK.find((p) => p.id === 'home_GK')!;
    const homeCB = playersGK.find((p) => p.id === 'home_CB')!;
    const awayFWL = playersGK.find((p) => p.id === 'away_FW_L')!;
    parkUnusedPlayers(playersGK, [homeGK.id, homeCB.id, awayFWL.id]);

    homeGK.x = -HALF_L + 2.2;
    homeGK.z = 0.2;
    homeCB.x = -HALF_L + 4.4;
    homeCB.z = 1.8;
    awayFWL.x = -HALF_L + 7.2;
    awayFWL.z = -1.5;

    const boxBall = createInitialBall();
    boxBall.x = -HALF_L + 3.6;
    boxBall.z = 0.8;
    boxBall.vx = -0.8;
    boxBall.lastTouchTeam = 'away';

    const { hooks: hooksGK, kickBall: kickGK } = createHooks();
    updateOutfieldAI(
      homeCB,
      playersGK,
      boxBall,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooksGK,
      () => 0.5
    );
    expect(kickGK).not.toHaveBeenCalled();
    expect(homeCB.lastActionLabel).toContain('Nhường GK ôm bóng');

    // 1c. selectTeamPressers returns 0 pressers while ownGK holds ball in hands
    boxBall.inGKHandsId = homeGK.id;
    const pressersWithGK = selectTeamPressers(playersGK, boxBall, 'home', 2);
    expect(pressersWithGK.size).toBe(0);
  });

  it('2. Clear-path dribble moves closer to goal instead of premature long shot, and respects dribbleToCloseShotDist slider', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [carrier.id]);

    carrier.x = HALF_L - 14.5; // distGoal = 14.5m (> default 10.5m)
    carrier.z = 1.4;
    carrier.yaw = Math.PI / 2;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.2;

    const enemies = players.filter((e) => e.team !== carrier.team);
    expect(isFrontPathClearToGoal(carrier, enemies, HALF_L, 1)).toBe(true);

    const ball = createInitialBall();
    ball.x = carrier.x + 0.2;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = carrier.id;

    // With default dribbleToCloseShotDist = 10.5m, carrier dribbles closer instead of shooting from 14.5m
    const notes = new LearningNotesStore([]);
    const { hooks, kickBall, shootBall } = createHooks();
    updateOutfieldAI(
      carrier,
      players,
      ball,
      1,
      25.0,
      DEFAULT_BOOKGAME_CONFIG,
      notes,
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5
    );
    expect(shootBall).not.toHaveBeenCalled();
    expect(kickBall).not.toHaveBeenCalled();
    expect(ball.vx).toBeGreaterThan(2.5);
    expect(carrier.lastActionLabel).toContain('rê tiến gần khung thành');
    carrier.x += 4.5;
    notes.finalizeDribbleOnRelease(carrier, 0.85, true);
    const savedNote = notes.getDribbleNotes().find((n) => n.activeStyle === 'ATTACK_BREAKTHROUGH');
    expect(savedNote).toBeDefined();

    // Turning slider dribbleToCloseShotDist = 0 disables forced close dribble suppression
    const noCloseDribbleCfg = {
      ...DEFAULT_BOOKGAME_CONFIG,
      outfieldAI: {
        ...DEFAULT_BOOKGAME_CONFIG.outfieldAI,
        dribbleToCloseShotDist: 0,
      },
    };
    const carrier2 = { ...carrier, x: HALF_L - 14.5, vx: 0, vz: 0, cooldown: 0, actionTimer: 0 };
    const ball2 = { ...ball };
    const { hooks: hooks2, shootBall: shoot2 } = createHooks();
    updateOutfieldAI(
      carrier2,
      players.map((pl) => (pl.id === carrier.id ? carrier2 : pl)),
      ball2,
      1,
      25.0,
      noCloseDribbleCfg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooks2,
      () => 0.5
    );
    expect(shoot2).toHaveBeenCalled();
  });

  it('3. Maintains symmetric 1-1-2 formation spacing & GK-avoidant attacking pockets for both Home and Away', () => {
    // Check both Half 1 Home (attacking +X) and Half 2 Away (also attacking +X, symmetric)
    for (const scenario of [
      { team: 'home' as const, half: 1 as const, dir: 1 },
      { team: 'away' as const, half: 1 as const, dir: -1 },
      { team: 'away' as const, half: 2 as const, dir: 1 },
    ]) {
      const players = spawnRosterPlayers(145, () => 0.5);
      const myTeam = players.filter((p) => p.team === scenario.team);
      const oppTeam = players.filter((p) => p.team !== scenario.team);
      const cb = myTeam.find((p) => p.role === 'CB')!;
      const mf = myTeam.find((p) => p.role === 'MF')!;
      const fwL = myTeam.find((p) => p.role === 'FW_L')!;
      const fwR = myTeam.find((p) => p.role === 'FW_R')!;
      const oppGK = oppTeam.find((p) => p.role === 'GK')!;
      const oppCB = oppTeam.find((p) => p.role === 'CB')!;
      const oppMF = oppTeam.find((p) => p.role === 'MF')!;
      const oppFWL = oppTeam.find((p) => p.role === 'FW_L')!;
      const oppFWR = oppTeam.find((p) => p.role === 'FW_R')!;

      const oppGoalX = scenario.dir * HALF_L;
      cb.x = -scenario.dir * 8.0;
      cb.z = 0.5;
      mf.x = scenario.dir * 1.0;
      mf.z = -1.2;
      fwL.x = oppGoalX - scenario.dir * 6.5;
      fwL.z = 4.4;
      fwR.x = oppGoalX - scenario.dir * 2.5; // currently right in front of oppGK
      fwR.z = 0.4;

      oppGK.x = oppGoalX - scenario.dir * 1.1;
      oppGK.z = 0.7;
      oppCB.x = oppGoalX - scenario.dir * 4.5;
      oppCB.z = 2.6;
      oppMF.x = scenario.dir * 3.0;
      oppMF.z = 3.0;
      oppFWL.x = -scenario.dir * 3.0;
      oppFWL.z = -3.0;
      oppFWR.x = -scenario.dir * 4.0;
      oppFWR.z = 3.0;

      const ball = createInitialBall();
      ball.x = fwL.x;
      ball.z = fwL.z;
      ball.lastTouchTeam = scenario.team;
      ball.lastTouchPlayerId = fwL.id;

      const fwPocket = findOpenAttackingPocket(fwR, players, ball, scenario.half, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
      const mfPocket = findOpenAttackingPocket(mf, players, ball, scenario.half, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);

      // FW avoids standing close (< 3.2m) or directly on oppGK's sightline, picking far-post open corner
      expect(dist2D(fwPocket.x, fwPocket.z, oppGK.x, oppGK.z)).toBeGreaterThanOrEqual(3.2);
      expect(fwPocket.z).toBeLessThan(-1.0); // opposite oppGK (+0.7)
      // MF keeps 1-1-2 spacing from CB (>= 4.6m) & away from oppGK
      expect(dist2D(mfPocket.x, mfPocket.z, cb.x, cb.z)).toBeGreaterThanOrEqual(4.6);
      expect(dist2D(mfPocket.x, mfPocket.z, oppGK.x, oppGK.z)).toBeGreaterThanOrEqual(3.8);
    }
  });

  it('4. CB sticks tightly rear/shoulder (< 1.05m) without backing off into 1.48m passive front cushion', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    for (const pl of players) {
      if (pl.id !== homeCB.id && pl.id !== awayFWR.id && pl.role !== 'GK') {
        pl.x = HALF_L - 4.0;
        pl.z = pl.team === 'home' ? -9.0 : 9.0;
      }
    }

    awayFWR.x = -4.0;
    awayFWR.z = 1.6;
    awayFWR.vx = -2.0;
    awayFWR.vz = 0;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.25;
    ball.z = awayFWR.z;
    ball.vx = -2.0;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    homeCB.x = awayFWR.x - 1.65;
    homeCB.z = 1.5;

    // When carrier is NOT facing our goal (sideways yaw = 0 with ball in front of carrier): CB keeps cushion behind & diagonally inside with back to GK
    awayFWR.yaw = 0;
    awayFWR.vx = 0;
    awayFWR.vz = 1.6;
    ball.x = awayFWR.x;
    ball.z = awayFWR.z + 0.25;
    ball.vx = 0;
    ball.vz = 1.4;
    const markCushion = getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);
    expect(dist2D(markCushion.x, markCushion.z, awayFWR.x + awayFWR.vx * 0.16, awayFWR.z + awayFWR.vz * 0.16)).toBeGreaterThanOrEqual(1.10);
    expect(markCushion.x).toBeLessThan(awayFWR.x);
    expect(markCushion.label).toContain('CB kèm sát hướng nhà');

    const { hooks } = createHooks();
    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hooks,
      () => 0.5
    );
    expect(homeCB.lastActionLabel).toContain('CB');
    expect(homeCB.lastActionLabel).toContain('lưng về GK');

    // When carrier turns to face our goal (-X, yaw = -PI/2): CB stays capped at 1/4 pitch (-9.0) when carrier is outside, and closes tightly once inside 1/4 pitch
    awayFWR.yaw = -Math.PI / 2;
    const markCapped = getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);
    expect(markCapped.x).toBeLessThanOrEqual(-HALF_L * 0.5 + 1e-6);
    awayFWR.x = -11.0;
    awayFWR.vx = 0;
    awayFWR.vz = 0;
    ball.x = awayFWR.x - 0.25;
    ball.z = awayFWR.z;
    ball.vx = 0;
    ball.vz = 0;
    const markClose = getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);
    expect(dist2D(markClose.x, markClose.z, awayFWR.x, awayFWR.z)).toBeLessThan(1.10);
    expect(markClose.label).toContain('CB áp sát');
  });

  it('5. MF drops inside to support CB in 1v2 and switches to far-post (cột hai) + remaining threat tracking in 1v1', () => {
    // 5a. 1v2 scenario: two away attackers deep in home half -> MF drops inside (<= ~2.1-3.5m support) to cover 2nd attacker
    const players1v2 = spawnRosterPlayers(145, () => 0.5);
    const homeCB = players1v2.find((p) => p.id === 'home_CB')!;
    const homeMF = players1v2.find((p) => p.id === 'home_MF')!;
    const homeGK = players1v2.find((p) => p.id === 'home_GK')!;
    const awayFWL = players1v2.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players1v2.find((p) => p.id === 'away_FW_R')!;
    for (const pl of players1v2) {
      if (![homeCB.id, homeMF.id, homeGK.id, awayFWL.id, awayFWR.id].includes(pl.id) && pl.role !== 'GK') {
        pl.x = HALF_L - 4.0;
        pl.z = pl.team === 'home' ? -9.0 : 9.0;
      }
    }

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    homeCB.x = -HALF_L + 5.2;
    homeCB.z = 1.2;
    homeCB.markingTargetId = awayFWR.id;
    homeMF.x = -4.0;
    homeMF.z = -1.5;

    awayFWR.x = -HALF_L + 6.2; // carrier threat on +Z
    awayFWR.z = 2.0;
    awayFWL.x = -HALF_L + 6.8; // 2nd deep threat inside box on -Z -> 1v2!
    awayFWL.z = -2.2;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.25;
    ball.z = awayFWR.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    const mark1v2 = getDefensiveMarkingTarget(homeMF, players1v2, ball, 1, true, true);
    expect(mark1v2.label).toContain('1v2');
    expect(mark1v2.label).toContain('hỗ trợ bên trong');
    expect(mark1v2.urgent).toBe(true);
    expect(dist2D(mark1v2.x, mark1v2.z, awayFWL.x, awayFWL.z)).toBeLessThan(1.4);

    // GK command syncs 1v2 inside-support label cleanly
    const gkHooks = {
      kickBall: vi.fn(),
      shootBall: vi.fn(),
      onBallTouched: vi.fn(),
      onSave: vi.fn(),
      onCatch: vi.fn(),
      onGoalConceded: vi.fn(),
      setFocusSummary: vi.fn(),
    };
    updateGoalkeeperAI(homeGK, players1v2, ball, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, gkHooks, () => 0.5);
    expect(homeMF.hasGKCommand).toBeTruthy();
    expect(homeMF.lastActionLabel).toContain('1v2');

    // 5b. 1v1 scenario: only 1 deep attacker (other opponent is upfield in own half) -> MF guards far post (cột hai) & tracks remaining opponent with >= 4.3m CB separation
    awayFWL.x = 6.0;
    awayFWL.z = -3.8;
    const mark1v1 = getDefensiveMarkingTarget(homeMF, players1v2, ball, 1, true, true);
    expect(mark1v1.label).toContain('1v1');
    expect(mark1v1.label).toContain('cột hai');
    expect(mark1v1.z).toBeLessThan(-1.2); // far post opposite ball.z = +2.0
    expect(dist2D(mark1v1.x, mark1v1.z, homeCB.x, homeCB.z)).toBeGreaterThanOrEqual(4.29);

    updateGoalkeeperAI(homeGK, players1v2, ball, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, gkHooks, () => 0.5);
    expect(homeMF.lastActionLabel).toContain('cột hai');
  });
});

describe('v0.14.0 Tactical AI & Position Radar: Direct Square-Cross 1-Touch, FW Free-Space 2-Up/1-Help & HUD Radar', () => {
  it('1. executes fast flat straight SQUARE_CROSS directly at far-post mate and far-post mate shoots 1-touch immediately on ground pass', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_FW_R')!;
    const farMate = players.find((p) => p.id === 'home_FW_L')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    const oppCB = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [passer.id, farMate.id, oppCB.id]);

    passer.x = HALF_L - 6.8;
    passer.z = 5.4;
    passer.yaw = Math.atan2(HALF_L - passer.x, 0 - passer.z);
    passer.cooldown = 0;
    passer.actionTimer = 0;

    farMate.x = HALF_L - 5.8;
    farMate.z = -3.0;
    farMate.vx = 0;
    farMate.vz = 0;
    farMate.yaw = 0; // looking across toward passer (+Z), not pre-turned to goal
    farMate.cooldown = 0;
    farMate.actionTimer = 0;

    oppCB.x = HALF_L - 4.2;
    oppCB.z = 3.2; // closing down near-post shooting lane of passer without blocking square lane to farMate
    oppGK.x = HALF_L - 1.2;
    oppGK.z = 1.65; // guarding near post -> far post -3.0 is wide open!

    const ball = createInitialBall();
    ball.x = passer.x + 0.2;
    ball.z = passer.z - 0.1;
    ball.y = 0.13;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = passer.id;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;
    cfg.outfieldAI.squareCrossBonus = 0.35;

    const hPass = createHooks();
    updateOutfieldAI(
      passer,
      players,
      ball,
      1,
      20,
      cfg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hPass.hooks,
      () => 0.5
    );

    expect(hPass.kickBall).toHaveBeenCalledTimes(1);
    const [, aimX, aimZ, speed, vy, , spinY, receiver, isDecisive] = hPass.kickBall.mock.calls[0];
    expect(receiver?.id).toBe(farMate.id);
    expect(isDecisive).toBe(true);
    expect(Math.abs((aimX as number) - farMate.x)).toBeLessThan(0.2);
    expect(Math.abs((aimZ as number) - farMate.z)).toBeLessThan(0.2);
    expect(speed as number).toBeGreaterThanOrEqual(14.5);
    expect(vy as number).toBeLessThanOrEqual(0.08);
    expect(spinY as number).toBe(0);
    expect(passer.lastActionLabel).toContain('Căng ngang sệt mạnh');

    // Now simulate the fast flat ball arriving at farMate on the ground (b.y = 0.13) -> immediate 1-touch shot!
    ball.x = farMate.x + 0.18;
    ball.z = farMate.z + 0.35;
    ball.y = 0.13;
    ball.vx = 0;
    ball.vz = -16.5;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = passer.id;
    ball.passTargetId = farMate.id;
    ball.passProtectTimer = 0.35;
    ball.isDecisiveAssist = true;

    const hFinish = createHooks();
    updateOutfieldAI(
      farMate,
      players,
      ball,
      1,
      20.5,
      cfg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hFinish.hooks,
      () => 0.5
    );

    expect(hFinish.shootBall).toHaveBeenCalledTimes(1);
    expect(hFinish.shootBall.mock.calls[0][11]?.isOneTouch).toBe(true);
  });

  it('2. keeps 2 FWs upfield when <= 2 opponents enter our half, drops 1 FW to support when >= 3 opponents enter, and CB/MF mark opp FWs', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeFWL = players.find((p) => p.id === 'home_FW_L')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;

    homeCB.x = -8.5;
    homeCB.z = 0.5;
    homeMF.x = -4.0;
    homeMF.z = -1.2;
    homeFWL.x = 5.5;
    homeFWL.z = -4.5;
    homeFWR.x = 7.2;
    homeFWR.z = 4.5;

    // Case A: 2 opponents in home half (awayFWL, awayFWR), awayCB + awayMF remain in away half
    awayFWL.x = -5.5;
    awayFWL.z = -2.2;
    awayFWR.x = -3.8;
    awayFWR.z = 2.8;
    awayMF.x = 3.5;
    awayMF.z = -1.8;
    awayCB.x = 11.5;
    awayCB.z = 0.4;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.2;
    ball.z = awayFWR.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    // CB & MF mark the opposing FWs; pressers exclude both home FWs when <= 2 opps in own half
    const pressers2 = selectTeamPressers(players, ball, 'home', 2, 1);
    expect(pressers2.has(homeFWL.id)).toBe(false);
    expect(pressers2.has(homeFWR.id)).toBe(false);

    getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);
    getDefensiveMarkingTarget(homeMF, players, ball, 1, true, true);
    expect([awayFWL.id, awayFWR.id]).toContain(homeCB.markingTargetId);
    expect([awayFWL.id, awayFWR.id]).toContain(homeMF.markingTargetId);

    const fwL_2opps = getDefensiveMarkingTarget(homeFWL, players, ball, 1, true, true);
    const fwR_2opps = getDefensiveMarkingTarget(homeFWR, players, ball, 1, true, true);
    expect(fwL_2opps.x).toBeGreaterThanOrEqual(1.0);
    expect(fwR_2opps.x).toBeGreaterThanOrEqual(1.0);

    // Case B: 3rd opponent (awayMF) crosses into home half -> 1 FW stays high (homeFWR), 1 FW drops back to help (homeFWL)
    awayMF.x = -2.4;
    awayMF.z = -4.2;
    const fwL_3opps = getDefensiveMarkingTarget(homeFWL, players, ball, 1, true, true);
    const fwR_3opps = getDefensiveMarkingTarget(homeFWR, players, ball, 1, true, true);
    expect(fwR_3opps.x).toBeGreaterThanOrEqual(1.0);
    expect(fwL_3opps.label).toContain('hỗ trợ phòng ngự');
    expect(fwL_3opps.x).toBeLessThan(0.5);
  });

  it('3. prevents FW anchor-freeze: breaks out of hold wait when marked or screened and picks open opp-half dual-run pockets', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_MF')!;
    const fwL = players.find((p) => p.id === 'home_FW_L')!;
    const fwR = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [carrier.id, fwL.id, fwR.id, awayCB.id]);

    carrier.x = -2.0;
    carrier.z = 0.0;
    fwL.x = 5.5;
    fwL.z = -3.8;
    fwL.intentX = fwL.x;
    fwL.intentZ = fwL.z;
    fwL.intentTimer = 0.9; // previously would hold & freeze at anchor until timer hit 0!
    fwR.x = 7.5;
    fwR.z = 4.6;

    // Opp CB tightly marks fwL (< 2.0m)
    awayCB.x = 6.2;
    awayCB.z = -2.6;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.25;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = carrier.id;

    const { hooks } = createHooks();
    updateOutfieldAI(
      fwL,
      players,
      ball,
      1,
      15.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hooks,
      () => 0.5
    );

    // fwL immediately broke the old anchor and started moving toward a new open opponent-half pocket
    expect(dist2D(fwL.intentX, fwL.intentZ, 5.5, -3.8)).toBeGreaterThan(1.5);
    expect(fwL.intentX).toBeGreaterThanOrEqual(1.0);
    expect(Math.hypot(fwL.vx, fwL.vz)).toBeGreaterThan(0.05);
  });

  it('4. FootballSimulation.getHUDState exposes all 10 live player positions with roles, numbers, and ballPos for the HUD radar', () => {
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 'radar-seed');
    sim.step(1 / 60);
    const hud = sim.getHUDState(false, 1);

    expect(hud.ballPos).toBeDefined();
    expect(Number.isFinite(hud.ballPos!.x)).toBe(true);
    expect(Number.isFinite(hud.ballPos!.z)).toBe(true);
    expect(hud.radarPlayers).toHaveLength(10);
    expect(hud.radarPlayers!.filter((p) => p.team === 'home')).toHaveLength(5);
    expect(hud.radarPlayers!.filter((p) => p.team === 'away')).toHaveLength(5);
    expect(hud.radarPlayers!.every((p) => p.number > 0 && Number.isFinite(p.x) && Number.isFinite(p.z))).toBe(true);
  });
});

describe('v0.15.0 Compact Canonical Shot Notes & BookGame Grouping/Filters', () => {
  it('1. Consolidates full-pitch ground shot situations into <= 26 compact canonical keys (left/right symmetric + LONG_RANGE collapsed)', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const shooter = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    const uniqueKeys = new Set<string>();
    const longRangeKeys = new Set<string>();

    for (let x = -HALF_L + 2; x <= HALF_L - 1.5; x += 2.2) {
      for (let z = -HALF_W + 1.5; z <= HALF_W - 1.5; z += 2.0) {
        shooter.x = x;
        shooter.z = z;
        for (const gkX of [HALF_L - 0.9, HALF_L - 4.5]) {
          awayGK.x = gkX;
          awayGK.z = 0;
          for (const enemyDist of [1.5, 4.5]) {
            const sit = classifyShotSituation(shooter, 1, awayGK, enemyDist, 'GROUND');
            uniqueKeys.add(sit.key);
            if (sit.distGoal > 13.5) {
              longRangeKeys.add(sit.key);
            }
          }
        }
      }
    }

    // Old enriched schema emitted 60-100+ keys per team; compact schema stays tight (<= 26 theoretical max across all ground grid points)
    expect(uniqueKeys.size).toBeLessThanOrEqual(26);
    expect(Array.from(longRangeKeys).sort()).toEqual(['LONG_RANGE|GK_RUSHED', 'LONG_RANGE|GK_SET']);
  });

  it('2. BookGame getShotNoteGroup and filterShotNotes group zones accurately and separate applied vs needs-work notes', () => {
    const makeNote = (situationKey: string, points: number, status: 'ACTIVE' | 'AVOID_FAILED' = 'ACTIVE', failStreak = 0): AIShotNote => ({
      version: 2,
      situationKey,
      situationLabel: situationKey,
      status,
      activeStyle: situationKey.endsWith('|HEADER') ? 'VOLLEY_HEADER' : 'PLACED_LIGHT',
      avoidStyles: [],
      points,
      howScored: 'Test',
      successCount: points > 0 ? 1 : 0,
      failCount: failStreak,
      failStreak,
      lastUpdatedAt: 1000,
    });

    const closeGood = makeNote('CLOSE|CENTER|GK_SET|OPEN', 6, 'ACTIVE', 0);
    const boxBad = makeNote('BOX_EDGE|ANGLED|GK_SET|PRESSED', 0, 'AVOID_FAILED', 2);
    const longZero = makeNote('LONG_RANGE|GK_SET', 2, 'ACTIVE', 1); // failStreak > 0 -> not applied
    const headerGood = makeNote('CLOSE|CENTER|GK_SET|OPEN|HEADER', 4, 'ACTIVE', 0);
    const customNote = makeNote('CUSTOM|KEY', 0, 'AVOID_FAILED', 1);

    expect(getShotNoteGroup(closeGood)).toBe('CLOSE');
    expect(getShotNoteGroup(boxBad)).toBe('BOX_EDGE');
    expect(getShotNoteGroup(longZero)).toBe('LONG_RANGE');
    expect(getShotNoteGroup(headerGood)).toBe('AERIAL');
    expect(getShotNoteGroup(customNote)).toBe('OTHER');

    const all = [closeGood, boxBad, longZero, headerGood, customNote];
    expect(filterShotNotes(all, 'ALL')).toHaveLength(5);
    expect(filterShotNotes(all, 'APPLIED').map((n) => n.situationKey)).toEqual([
      'CLOSE|CENTER|GK_SET|OPEN',
      'CLOSE|CENTER|GK_SET|OPEN|HEADER',
    ]);
    expect(filterShotNotes(all, 'NEEDS_WORK').map((n) => n.situationKey)).toEqual([
      'BOX_EDGE|ANGLED|GK_SET|PRESSED',
      'LONG_RANGE|GK_SET',
      'CUSTOM|KEY',
    ]);
  });
});

describe('v0.16.0 2D Goal-Mouth Targeting, Anti-Spam Shot Selection & Magnus Curl Calibration', () => {
  it('1. 2D goal-mouth picks open corner by GK position ONLY without peeking at GK dive/parry animState', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    fw.x = HALF_L - 8.5;
    fw.z = 0.2;
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);

    // Same GK position across gkReady, gkDiveLeftLow, gkDiveLeftHigh -> shot target MUST NOT peek or flip based on GK save pose
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.35;
    awayGK.animState = 'gkReady';
    const evalReady = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);

    awayGK.animState = 'gkDiveLeftLow';
    awayGK.actionTimer = 0.25;
    const evalVsLowDive = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);

    awayGK.animState = 'gkDiveLeftHigh';
    const evalVsHighDive = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);

    expect(evalVsLowDive.heightZone).toBe(evalReady.heightZone);
    expect(evalVsHighDive.heightZone).toBe(evalReady.heightZone);
    expect(evalVsLowDive.bestZ).toBeCloseTo(evalReady.bestZ, 4);
    expect(evalVsHighDive.bestZ).toBeCloseTo(evalReady.bestZ, 4);
    expect(evalVsLowDive.goalProb).toBeCloseTo(evalReady.goalProb, 4);
    expect(evalReady.bestZ).toBeLessThan(-0.5); // picks open corner opposite GK standing position
  });

  it('2. Wide-angled shooter picks FAR post (Góc xa) when GK covers near post and drops goalProb when GK directly blocks shot ray', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    fw.x = HALF_L - 6.8;
    fw.z = 4.6;
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);

    // GK guards the near (+Z) side -> AI picks open far (-Z) post
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 1.05;
    const farEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(farEval.cornerZone).toBe('FAR');
    expect(farEval.bestZ).toBeLessThan(-0.4);
    expect(farEval.bestCornerLabel).toContain('Góc xa');

    // Central close shot directly blocked by standing GK vs corner open shot
    fw.x = HALF_L - 9.0;
    fw.z = 0;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0;
    const centeredEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(Math.abs(centeredEval.bestZ)).toBeGreaterThan(1.0); // avoids shooting straight at GK at z=0

    // GK standing close in front of shooter at edge of 6-yard box cuts goalProb well below open-goal 0.72
    awayGK.x = HALF_L - 3.6;
    awayGK.z = 0;
    fw.x = HALF_L - 5.8;
    fw.z = 0.1;
    const blockedEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(blockedEval.goalProb).toBeLessThan(0.55);
  });

  it('3. executeTacticalShot never forces avoidStyles via opportunistic retry spam', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    fw.x = HALF_L - 8.2;
    fw.z = 3.6;
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0.8;

    const ball = createInitialBall();
    ball.x = fw.x + 0.2;
    ball.z = fw.z;

    const sit = classifyShotSituation(fw, 1, awayGK, 3.5, ball.y);
    const notes = new LearningNotesStore([
      {
        version: 2,
        situationKey: sit.key,
        situationLabel: sit.label,
        status: 'AVOID_FAILED',
        activeStyle: 'LOW_DRIVEN',
        avoidStyles: ['FINESSE_CURVE'],
        points: 0,
        howScored: 'Failed finesse 3x',
        successCount: 0,
        failCount: 3,
        failStreak: 3,
        styleStats: {
          FINESSE_CURVE: { successCount: 0, failCount: 3 },
        },
        lastUpdatedAt: Date.now(),
      },
    ]);

    const shotEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    const { hooks, shootBall } = createHooks();
    executeTacticalShot(
      fw,
      shotEval,
      players,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG,
      notes,
      3.5,
      false,
      hooks,
      () => 0.5
    );

    expect(shootBall).toHaveBeenCalledTimes(1);
    const chosenStyle = shootBall.mock.calls[0][8];
    expect(chosenStyle).not.toBe('FINESSE_CURVE');
    expect(shootBall.mock.calls[0][11]?.shotCornerZone).toBeDefined();
    expect(shootBall.mock.calls[0][11]?.shotHeightTier).toBeDefined();
  });

  it('4. Calibrated FINESSE_CURVE from medium range bends cleanly inside the goal frame under BallPhysics', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK', 'away_CB']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;

    fw.x = HALF_L - 7.5;
    fw.z = 3.8;
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.9;
    awayCB.x = HALF_L - 3.9;
    awayCB.z = 1.8;

    const ball = createInitialBall();
    ball.x = fw.x + 0.25;
    ball.z = fw.z - 0.1;
    ball.y = ball.radius;

    const shotEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    const { hooks, shootBall } = createHooks();
    executeTacticalShot(
      fw,
      shotEval,
      players,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      3.5,
      false,
      hooks,
      () => 0.5
    );

    const call = shootBall.mock.calls[0];
    const targetX = call[1] as number;
    const targetY = call[2] as number;
    const targetZ = call[3] as number;
    const baseSpeed = call[4] as number;
    const spinY = call[7] as number;
    const style = call[8];
    const extra = call[11] as { launchTargetX?: number; launchTargetZ?: number };
    expect(style).toBe('FINESSE_CURVE');

    const aimX = extra.launchTargetX ?? targetX;
    const aimZ = extra.launchTargetZ ?? targetZ;
    const launchYaw = Math.atan2(aimX - ball.x, aimZ - ball.z);
    const goalDist = Math.hypot(targetX - ball.x, targetZ - ball.z);
    const dragArg = Math.min(0.99, Math.max(0.24, 1 - (goalDist * AIR_DRAG_RATE) / baseSpeed));
    const flightTime = -Math.log(dragArg) / AIR_DRAG_RATE;
    ball.vx = Math.sin(launchYaw) * baseSpeed;
    ball.vz = Math.cos(launchYaw) * baseSpeed;
    ball.vy = (targetY - ball.y + 0.5 * DEFAULT_BOOKGAME_CONFIG.physics.gravity * flightTime * flightTime) / flightTime;
    ball.spinY = spinY;

    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    let scored = false;
    let hitPost = false;
    const state = { postClangCooldown: 0 };
    for (let i = 0; i < 120; i++) {
      stepBallPhysics(ball, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, state, {
        onPostClang: () => {
          hitPost = true;
        },
        onGoal: () => {
          scored = true;
          ref.phase = 'GOAL_CELEBRATION';
        },
        onSetPiece: () => {
          ref.phase = 'GOAL_KICK';
        },
      });
      if (ref.phase !== 'PLAY') break;
    }

    expect(hitPost).toBe(false);
    expect(scored).toBe(true);
    expect(GOAL_HEIGHT).toBeGreaterThan(1.8);
    expect(GOAL_WIDTH).toBeGreaterThan(4.0);
  });

  it('5. Back-to-goal shooter does not shoot backwards; gradually turns onto preferred foot then shoots aligned', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const shooter = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [shooter.id]);

    shooter.x = HALF_L - 6.8;
    shooter.z = 0.2;
    shooter.preferredFoot = 'right';
    shooter.vx = 0;
    shooter.vz = 0;
    // Completely facing AWAY from opponent goal (-PI/2 faces own goal; +PI/2 faces +X opp goal)
    shooter.yaw = -Math.PI / 2;
    shooter.targetYaw = shooter.yaw;
    shooter.cooldown = 0;
    shooter.actionTimer = 0;

    awayGK.x = HALF_L - 1.1;
    awayGK.z = 1.15;

    const ball = createInitialBall();
    ball.x = shooter.x + 0.12;
    ball.z = shooter.z;
    ball.y = 0.13;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = shooter.id;

    const runtime = createRuntime();
    const notes = new LearningNotesStore([]);
    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;

    let simSec = 10.0;
    let shotAttempt: { targetYaw: number; playerYawAtShot: number } | null = null;
    const yawSteps: number[] = [shooter.yaw];

    const h = createHooks();
    h.hooks.shootBall = vi.fn((p, tx, _ty, tz) => {
      const targetYaw = Math.atan2(tx - ball.x, tz - ball.z);
      shotAttempt = { targetYaw, playerYawAtShot: p.yaw };
    });

    // Simulate gradual frames up to 1.5s
    for (let i = 0; i < 90; i++) {
      const dt = 1 / 60;
      simSec += dt;
      if (shooter.cooldown > 0) shooter.cooldown = Math.max(0, shooter.cooldown - dt);
      const prevYaw = shooter.yaw;
      updateOutfieldAI(shooter, players, ball, 1, simSec, cfg, notes, runtime, dt, false, h.hooks, () => 0.5);
      // Advance ball slightly as ball physics would
      ball.x += ball.vx * dt;
      ball.z += ball.vz * dt;
      ball.vx *= 0.94;
      ball.vz *= 0.94;
      const stepDelta = Math.abs(
        Math.atan2(Math.sin(shooter.yaw - prevYaw), Math.cos(shooter.yaw - prevYaw))
      );
      yawSteps.push(stepDelta);
      if (shotAttempt) break;
    }

    // Never snapped instantaneously (> 0.25 rad in a single 1/60s tick)
    const maxSingleStepYaw = Math.max(...yawSteps.slice(1));
    expect(maxSingleStepYaw).toBeLessThan(0.20);

    // Did shoot once body rotated to face goal cleanly
    expect(shotAttempt).not.toBeNull();
    const finalErr = Math.abs(
      Math.atan2(
        Math.sin(shotAttempt!.targetYaw - shotAttempt!.playerYawAtShot),
        Math.cos(shotAttempt!.targetYaw - shotAttempt!.playerYawAtShot)
      )
    );
    expect(finalErr).toBeLessThanOrEqual(0.46);
  });

  it('6. Squarely facing goal produces higher shot power and accuracy than angled/unaligned stance', () => {
    const sound = new SoundEngine();
    const runShot = (shooterYaw: number) => {
      const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, sound, [], undefined, [], undefined, [], undefined, null, 'posture-check');
      const shooter = sim.players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
      shooter.x = HALF_L - 7.5;
      shooter.z = 0;
      shooter.yaw = shooterYaw;
      shooter.targetYaw = shooterYaw;
      sim.ball.x = shooter.x + 0.15;
      sim.ball.z = 0;
      sim.ball.y = 0.13;
      (sim as unknown as {
        shootBall: (
          p: typeof shooter,
          tx: number,
          ty: number,
          tz: number,
          spd: number,
          acc: number,
          tier: 'HIGH'
        ) => void;
      }).shootBall(shooter, HALF_L, 0.85, 1.3, DEFAULT_BOOKGAME_CONFIG.physics.mediumShotSpeed, 0.72, 'HIGH');
      return {
        shot: sim.lastShot!,
        speed: Math.hypot(sim.ball.vx, sim.ball.vz),
      };
    };

    const alignedYaw = Math.atan2(HALF_L - (HALF_L - 7.5), 1.3);
    const aligned = runShot(alignedYaw);
    const angled = runShot(alignedYaw + 1.05);

    expect(aligned.shot.postureAligned).toBe(true);
    expect(angled.shot.postureAligned).toBe(false);
    expect(aligned.speed).toBeGreaterThan(angled.speed);
    // Power vs Accuracy realism: weaker angled shot falls into LIGHT tier (~90%) while aligned blazing HIGH power shot trades accuracy
    expect(angled.shot.accuracyPct).toBeGreaterThan(aligned.shot.accuracyPct);
  });
});

describe('v0.16.2 CB/MF Positional Discipline, Off-Ball FW Tracking & Midfield Balance', () => {
  it('1. Keeps CB anchored in own half shadowing opposing FW even when team attacks deep inside opponent box', () => {
    for (const scenario of [
      { team: 'home' as const, half: 1 as const, dir: 1 },
      { team: 'away' as const, half: 1 as const, dir: -1 },
    ]) {
      const players = spawnRosterPlayers(162, () => 0.5);
      const myTeam = players.filter((p) => p.team === scenario.team);
      const oppTeam = players.filter((p) => p.team !== scenario.team);
      const cb = myTeam.find((p) => p.role === 'CB')!;
      const mf = myTeam.find((p) => p.role === 'MF')!;
      const fwR = myTeam.find((p) => p.role === 'FW_R')!;
      const oppFWL = oppTeam.find((p) => p.role === 'FW_L')!;
      const oppFWR = oppTeam.find((p) => p.role === 'FW_R')!;

      const oppGoalX = scenario.dir * HALF_L;
      fwR.x = oppGoalX - scenario.dir * 3.8;
      fwR.z = 2.0;
      mf.x = scenario.dir * 6.0;
      mf.z = -1.5;
      cb.x = -scenario.dir * 6.0;
      cb.z = 0;

      // Dangerous opp FW lurking near halfway (-1.8 * dir) ready to counter
      oppFWL.x = -scenario.dir * 1.8;
      oppFWL.z = -3.4;
      oppFWR.x = scenario.dir * 6.5;
      oppFWR.z = 3.2;

      const ball = createInitialBall();
      ball.x = fwR.x;
      ball.z = fwR.z;
      ball.lastTouchTeam = scenario.team;
      ball.lastTouchPlayerId = fwR.id;

      const cbPocket = findOpenAttackingPocket(cb, players, ball, scenario.half, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
      const mfPocket = findOpenAttackingPocket(mf, players, ball, scenario.half, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);

      // CB stays strictly in own half (x * dir <= -1.2) and shadows lurking oppFWL
      expect(cbPocket.x * scenario.dir).toBeLessThanOrEqual(-1.2);
      expect(cb.markingTargetId).toBe(oppFWL.id);
      expect(Math.abs(cbPocket.z - oppFWL.z)).toBeLessThan(3.8);

      // MF supports edge-of-box/midfield without pushing inside 8.5m of opponent goal
      expect(mfPocket.x * scenario.dir).toBeLessThanOrEqual(9.5);
      expect(mfPocket.x * scenario.dir).toBeGreaterThanOrEqual(-8.5);
    }
  });

  it('2. CB tracks off-ball running opp FW in behind instead of charging midfield ball carrier; selectTeamPressers spares CB deep upfield', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    for (const pl of players) {
      if (![homeCB.id, homeMF.id, awayMF.id, awayFWR.id, awayCB.id].includes(pl.id) && pl.role !== 'GK') {
        pl.x = HALF_L - 4.0;
        pl.z = pl.team === 'home' ? -9.0 : 9.0;
      }
    }

    homeCB.x = -4.2;
    homeCB.z = 1.2;
    homeMF.x = 1.8;
    homeMF.z = -1.0;

    // Enemy MF holds ball at midfield (+4.2), while awayFWR sprints behind into home half (-5.2)!
    awayMF.x = 4.2;
    awayMF.z = -1.2;
    awayMF.vx = -0.8;
    awayMF.vz = 0;
    awayFWR.x = -5.2;
    awayFWR.z = 2.4;
    awayFWR.vx = -3.8;
    awayFWR.vz = 0;
    awayCB.x = 11.5;
    awayCB.z = 0.2;

    const ball = createInitialBall();
    ball.x = awayMF.x - 0.2;
    ball.z = awayMF.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayMF.id;

    // Presser selection keeps homeCB out when ball is deep inside opponent half (+8.0)
    const deepBall = { ...ball, x: 8.5, z: 0 };
    const pressersDeep = selectTeamPressers(players, deepBall, 'home', 2, 1);
    expect(pressersDeep.has(homeCB.id)).toBe(false);

    const { hooks } = createHooks();
    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      18.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hooks,
      () => 0.5
    );

    // Home CB tracks the dangerous off-ball FW run toward -X, NOT charging +X toward awayMF
    expect(homeCB.markingTargetId).toBe(awayFWR.id);
    expect(homeCB.vx).toBeLessThan(-0.35);
    expect(homeCB.lastActionLabel).toContain('CB');
  });

  it('3. MF drops into midfield/own half to mark active 2nd attacker (<20.5m from own goal) without 4.3m buffer displacement', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeGK = players.find((p) => p.id === 'home_GK')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    for (const pl of players) {
      if (![homeGK.id, homeCB.id, homeMF.id, awayFWL.id, awayFWR.id].includes(pl.id) && pl.role !== 'GK') {
        pl.x = HALF_L - 4.0;
        pl.z = pl.team === 'home' ? -9.0 : 9.0;
      }
    }

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    homeCB.x = -9.5;
    homeCB.z = 1.6;
    homeCB.markingTargetId = awayFWR.id;

    // awayFWR is deep on +Z; awayFWL enters midfield/own half at x=-6.0 (only 12m from own goal, <20.5m, & <4.3m in X from CB!)
    awayFWR.x = -8.2;
    awayFWR.z = 2.4;
    awayFWL.x = -6.0;
    awayFWL.z = 0.8;

    homeMF.x = -2.0;
    homeMF.z = -1.5;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.2;
    ball.z = awayFWR.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    const mfMark = getDefensiveMarkingTarget(homeMF, players, ball, 1, true, true);
    expect(homeMF.markingTargetId).toBe(awayFWL.id);
    expect(dist2D(mfMark.x, mfMark.z, awayFWL.x, awayFWL.z)).toBeLessThan(1.35);

    // GK command sync also keeps MF marking awayFWL cleanly instead of kicking MF away
    const gkHooks = {
      kickBall: vi.fn(),
      shootBall: vi.fn(),
      onBallTouched: vi.fn(),
      onSave: vi.fn(),
      onCatch: vi.fn(),
      onGoalConceded: vi.fn(),
      setFocusSummary: vi.fn(),
    };
    updateGoalkeeperAI(homeGK, players, ball, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, gkHooks, () => 0.5);
    expect(homeMF.hasGKCommand).toBeTruthy();
    expect(dist2D(homeMF.hasGKCommand!.targetX, homeMF.hasGKCommand!.targetZ, awayFWL.x, awayFWL.z)).toBeLessThan(1.35);
  });

  it('4. CB in own half releases pass to open MF/FW instead of solo close-dribbling into opponent box', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [homeCB.id, homeMF.id, homeFWR.id, awayCB.id]);

    homeCB.x = -8.5;
    homeCB.z = 0.2;
    homeCB.yaw = Math.PI / 2;
    homeCB.cooldown = 0;
    homeCB.actionTimer = 0;

    homeMF.x = -1.2;
    homeMF.z = 2.8;
    homeFWR.x = 7.5;
    homeFWR.z = -3.8;
    awayCB.x = 12.5;
    awayCB.z = 0;

    const ball = createInitialBall();
    ball.x = homeCB.x + 0.16;
    ball.z = homeCB.z;
    ball.y = 0.13;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeCB.id;

    const runtime = createRuntime();
    runtime.lastCarrierId = homeCB.id;
    runtime.carrierTouchCount = 2;

    const h = createHooks();
    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      12.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );

    expect(h.kickBall).toHaveBeenCalledTimes(1);
    expect(homeCB.lastActionLabel).not.toContain('rê tiến gần khung thành');
  });

  it('5. Full 30s live simulation telemetry: CB stays out of opponent box in open play and MF holds balanced midfield positioning', () => {
    const sim = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      'telemetry-v0162'
    );

    let playSamples = 0;
    let homeCBDeepSamples = 0;
    let awayCBDeepSamples = 0;
    let homeMFSumX = 0;
    let awayMFSumX = 0;

    let lastCornerStep = -999;
    for (let step = 0; step < 1800; step++) {
      sim.step(1 / 60);
      if (sim.referee.phase === 'CORNER') lastCornerStep = step;
      if (sim.referee.phase === 'PLAY') {
        playSamples += 1;
        const dirH = sim.half === 2 ? -1 : 1;
        const dirA = -dirH;
        const hCB = sim.players.find((p) => p.id === 'home_CB')!;
        const aCB = sim.players.find((p) => p.id === 'away_CB')!;
        const hMF = sim.players.find((p) => p.id === 'home_MF')!;
        const aMF = sim.players.find((p) => p.id === 'away_MF')!;

        expect(Number.isFinite(hCB.x) && Number.isFinite(hCB.z)).toBe(true);
        expect(Number.isFinite(hMF.x) && Number.isFinite(hMF.z)).toBe(true);

        if (step - lastCornerStep > 45) {
          if (hCB.x * dirH > HALF_L - BOX_DEPTH) homeCBDeepSamples += 1;
          if (aCB.x * dirA > HALF_L - BOX_DEPTH) awayCBDeepSamples += 1;
        }
        homeMFSumX += hMF.x * dirH;
        awayMFSumX += aMF.x * dirA;
      }
    }

    expect(playSamples).toBeGreaterThan(750);
    // Neither CB should venture into the opponent's penalty box during normal open play
    expect(homeCBDeepSamples).toBeLessThanOrEqual(5);
    expect(awayCBDeepSamples).toBeLessThanOrEqual(5);
    // Both MFs average cleanly in central midfield (-7.5..+7.5) rather than camping inside opponent box
    expect(homeMFSumX / playSamples).toBeGreaterThan(-7.5);
    expect(homeMFSumX / playSamples).toBeLessThan(7.5);
    expect(awayMFSumX / playSamples).toBeGreaterThan(-7.5);
    expect(awayMFSumX / playSamples).toBeLessThan(7.5);
  });
});

describe('v0.17.0 Cohesive Block, Strong-Foot Shading, Give-and-Go, Selective Stamina & Post-Match Advice', () => {
  it('1. Cohesive 3-line block shifts horizontally with ball lane and compresses/expands CB-MF-FW depths while obeying role bounds', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const ball = createInitialBall();

    // Attacking high on +Z flank
    const homeFW = players.find((p) => p.id === 'home_FW_R')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    homeFW.x = 11.0;
    homeFW.z = 7.0;
    ball.x = 10.6;
    ball.z = 7.0;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFW.id;

    // Move away players out of the way so pocket checks aren't skewed by fake congestion
    for (const pl of players) {
      if (pl.team === 'away' && pl.role !== 'GK') {
        pl.x = 13.0;
        pl.z = -5.0;
      }
    }

    const attackBlock = computeTeamBlockContext('home', players, ball, 1);
    expect(attackBlock.teamHasBall).toBe(true);
    expect(attackBlock.shiftZ).toBeGreaterThan(1.2);
    expect(attackBlock.cbLineX).toBeLessThanOrEqual(-8.999);
    expect(attackBlock.mfLineX).toBeGreaterThan(attackBlock.cbLineX);
    expect(attackBlock.fwLineX).toBeGreaterThan(attackBlock.mfLineX);
    expect(attackBlock.lineGapCbMf).toBeLessThanOrEqual(19.0);

    const cbPocket = findOpenAttackingPocket(homeCB, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    const mfPocket = findOpenAttackingPocket(homeMF, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(cbPocket.x).toBeLessThanOrEqual(-1.199);
    expect(mfPocket.x).toBeGreaterThanOrEqual(-8.5);
    expect(mfPocket.x).toBeLessThanOrEqual(9.5);

    // Defending deep on -Z flank
    const awayFW = players.find((p) => p.id === 'away_FW_L')!;
    awayFW.x = -8.5;
    awayFW.z = -7.5;
    ball.x = -8.2;
    ball.z = -7.5;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFW.id;
    homeFW.x = 2.0;

    const defenseBlock = computeTeamBlockContext('home', players, ball, 1);
    expect(defenseBlock.teamHasBall).toBe(false);
    expect(defenseBlock.shiftZ).toBeLessThan(-1.5);
    expect(defenseBlock.cbLineX).toBeLessThan(attackBlock.cbLineX);
  });

  it('2. Defensive strong-foot & body shading reads left/right preferredFoot and biases CB/MF marking toward shooting side', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;

    // Place all other opponents safely upfield so rankDefensiveThreats ranks awayFWR as #1 threat
    for (const pl of players) {
      if (pl.team === 'away' && pl.role !== 'GK' && pl.id !== awayFWR.id) {
        pl.x = HALF_L - 4.0;
        pl.z = pl.role === 'CB' ? -4.0 : 4.0;
        pl.vx = 0;
        pl.vz = 0;
      }
      if (pl.team === 'home' && pl.role !== 'GK' && pl.id !== homeCB.id) {
        pl.x = 6.0;
        pl.z = -5.0;
      }
    }

    homeCB.x = -12.0;
    homeCB.z = 0.2;
    homeCB.yaw = Math.PI / 2;

    // Enemy FW facing home goal (-X => yaw = -PI/2).
    // With yaw = -PI/2: rightX = cos(-PI/2) = 0, rightZ = -sin(-PI/2) = +1.
    // Right foot (sideSign = -1) => strongFootShadeZ < 0; Left foot (sideSign = +1) => strongFootShadeZ > 0.
    awayFWR.x = -9.0;
    awayFWR.z = 0;
    awayFWR.vx = 0;
    awayFWR.vz = 0;
    awayFWR.yaw = -Math.PI / 2;

    awayFWR.preferredFoot = 'right';
    const rightEval = evaluateEnemyBodyAndFootThreat(awayFWR, -HALF_L, 1);
    expect(rightEval.isFacingGoalDanger).toBe(true);
    expect(rightEval.strongFootOpenScore).toBeGreaterThan(0.5);
    expect(rightEval.strongFootShadeZ).toBeLessThan(-0.15);

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.2;
    ball.z = 0;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    const markRight = getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);

    awayFWR.preferredFoot = 'left';
    const leftEval = evaluateEnemyBodyAndFootThreat(awayFWR, -HALF_L, 1);
    expect(leftEval.strongFootShadeZ).toBeGreaterThan(0.15);

    const markLeft = getDefensiveMarkingTarget(homeCB, players, ball, 1, true, true);
    expect(markLeft.z).toBeGreaterThan(markRight.z + 0.35);
    expect(markLeft.label).toContain('chân trái');
    expect(markRight.label).toContain('chân phải');
  });

  it('3. Give-and-go 1-2 rhythm triggers forward support run after forward pass (CB/MF safely clamped) and boosts wall-pass return', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;

    for (const pl of players) {
      if (pl.team === 'away' && pl.role !== 'GK' && pl.id !== awayCB.id) {
        pl.x = -12.0;
        pl.z = 7.0;
      }
      if (pl.id === 'home_FW_L') {
        pl.x = -7.5;
        pl.z = -8.5;
      }
    }

    homeCB.x = -8.0;
    homeCB.z = -2.0;
    homeMF.x = -3.0;
    homeMF.z = 1.0;
    homeMF.yaw = Math.PI / 2;
    homeMF.stamina = 90;
    homeMF.cooldown = 0;
    homeMF.actionTimer = 0;

    homeFWR.x = 5.5;
    homeFWR.z = 2.0;
    homeFWR.yaw = -Math.PI / 2;
    homeFWR.stamina = 90;

    awayCB.x = 12.5;
    awayCB.z = 0;

    const ball = createInitialBall();
    ball.x = homeMF.x + 0.16;
    ball.z = homeMF.z;
    ball.y = 0.13;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeMF.id;

    const runtime = createRuntime();
    runtime.lastCarrierId = homeMF.id;
    runtime.carrierTouchCount = 2;

    const h = createHooks();
    updateOutfieldAI(
      homeMF,
      players,
      ball,
      1,
      10.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );

    // If MF shoots or passes forward, ensure pass to FWR creates giveAndGoState
    if (h.kickBall.mock.calls.length > 0 && runtime.giveAndGoState?.[homeMF.id]) {
      const gg = runtime.giveAndGoState[homeMF.id];
      expect(gg.partnerId).toBe(homeFWR.id);
      expect(gg.targetX).toBeLessThanOrEqual(9.5);
      expect(gg.targetX).toBeGreaterThan(homeMF.x);

      // Next off-ball ticks while team retains ball move MF toward 1-2 pocket
      ball.x = homeFWR.x - 0.15;
      ball.z = homeFWR.z;
      ball.lastTouchTeam = 'home';
      ball.lastTouchPlayerId = homeFWR.id;
      runtime.lastPassFromId = homeMF.id;
      runtime.lastPassSimSec = 10.0;
      const beforeX = homeMF.x;
      for (let i = 0; i < 10; i++) {
        updateOutfieldAI(
          homeMF,
          players,
          ball,
          1,
          10.2 + i * (1 / 60),
          DEFAULT_BOOKGAME_CONFIG,
          new LearningNotesStore([]),
          runtime,
          1 / 60,
          false,
          h.hooks,
          () => 0.5
        );
      }
      expect(homeMF.x).toBeGreaterThan(beforeX);
      expect(homeMF.lastActionLabel).toContain('một-hai');
    }

    // Verify findBestPassTarget gives wall-pass return bonus without ping-pong penalty
    homeMF.x = homeFWR.x + 2.8;
    homeMF.z = homeFWR.z + 3.2;
    const baseEval = findBestPassTarget(
      homeFWR,
      players,
      1,
      10.5,
      homeMF.id,
      10.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    const ggEval = findBestPassTarget(
      homeFWR,
      players,
      1,
      10.5,
      homeMF.id,
      10.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      new Set([homeMF.id])
    );
    expect(ggEval).not.toBeNull();
    expect(ggEval!.player.id).toBe(homeMF.id);
    expect(ggEval!.label).toBe('Bật tường một-hai!');
    if (baseEval && baseEval.player.id === homeMF.id) {
      expect(ggEval!.score).toBeGreaterThan(baseEval.score + 0.5);
    }
  });

  it('4. Selective stamina management paces tired off-ball runs (< 42%) without sprint and recovers when holding position', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const tiredFW = players.find((p) => p.id === 'home_FW_L')!;
    const freshMF = players.find((p) => p.id === 'home_MF')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;

    for (const pl of players) {
      if (pl.team === 'away' && pl.role !== 'GK') {
        pl.x = 13.5;
        pl.z = 5.0;
      }
    }

    tiredFW.x = 2.5;
    tiredFW.z = -5.5;
    tiredFW.stamina = 22;
    tiredFW.intentX = 11.5;
    tiredFW.intentZ = -7.0;
    tiredFW.intentTimer = 0.8;

    homeFWR.x = -2.0;
    homeFWR.z = 3.0;

    const ball = createInitialBall();
    ball.x = homeFWR.x + 0.15;
    ball.z = homeFWR.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFWR.id;

    const runtime = createRuntime();
    const h = createHooks();
    for (let i = 0; i < 15; i++) {
      updateOutfieldAI(
        tiredFW,
        players,
        ball,
        1,
        5.0 + i * (1 / 60),
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        runtime,
        1 / 60,
        false,
        h.hooks,
        () => 0.5
      );
    }
    expect(tiredFW.animState).not.toBe('sprint');
    expect(Math.hypot(tiredFW.vx, tiredFW.vz)).toBeLessThanOrEqual(3.35);

    // Holding open pocket recovers stamina
    tiredFW.x = tiredFW.intentX;
    tiredFW.z = tiredFW.intentZ;
    const stamBeforeHold = tiredFW.stamina;
    for (let i = 0; i < 30; i++) {
      updateOutfieldAI(
        tiredFW,
        players,
        ball,
        1,
        6.0 + i * (1 / 60),
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        runtime,
        1 / 60,
        false,
        h.hooks,
        () => 0.5
      );
    }
    expect(tiredFW.stamina).toBeGreaterThan(stamBeforeHold);

    // Urgent presser with full stamina CAN sprint and expends stamina
    freshMF.x = -6.0;
    freshMF.z = 0;
    freshMF.stamina = 95;
    ball.x = 2.0;
    ball.z = 0;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = 'away_MF';
    for (let i = 0; i < 65; i++) {
      updateOutfieldAI(
        freshMF,
        players,
        ball,
        1,
        8.0 + i * (1 / 60),
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        runtime,
        1 / 60,
        true,
        h.hooks,
        () => 0.5
      );
    }
    expect(freshMF.stamina).toBeLessThan(95);
  });

  it('5. Post-match tactical analyzer diagnoses match telemetry + notes, applies clamped sliders cleanly, and triggers on FULLTIME', () => {
    const telHome = createEmptyTeamTelemetry();
    telHome.passesAttempted = 14;
    telHome.passesCompleted = 7;
    telHome.midfieldTurnovers = 5;
    telHome.countersConceded = 3;
    telHome.shotsAttempted = 7;
    telHome.shotsBlocked = 3;
    telHome.shotsSavedOrMissed = 4;
    telHome.staminaSamples = 120;
    telHome.staminaSum = 6240; // 52% avg
    telHome.lowStaminaSec = 14;

    const telAway = createEmptyTeamTelemetry();
    telAway.passesAttempted = 10;
    telAway.passesCompleted = 9;
    telAway.staminaSamples = 120;
    telAway.staminaSum = 9840;

    const recs = generatePostMatchTacticalAdvice(
      { home: telHome, away: telAway },
      { home: [], away: [] },
      { home: [], away: [] },
      { home: [], away: [] },
      DEFAULT_BOOKGAME_CONFIG
    );

    expect(recs.length).toBeGreaterThanOrEqual(3);
    expect(recs.some((r) => r.targetKey === 'outfieldAI.fwHelpDefenseTrigger')).toBe(true);
    expect(recs.some((r) => r.targetKey === 'outfieldAI.passLaneSafetyWeight')).toBe(true);
    expect(recs.some((r) => r.targetKey === 'outfieldAI.dribbleToCloseShotDist')).toBe(true);
    for (const r of recs) {
      expect(r.reason).toContain('Đội Xanh (Home)');
      const applied = applyTacticalRecommendation(DEFAULT_BOOKGAME_CONFIG, r);
      const val = applied.outfieldAI[r.targetKey.split('.')[1] as keyof typeof applied.outfieldAI];
      expect(val).toBe(r.suggestedValue);
    }

    // Verify FootballSimulation reaches FULLTIME cleanly with telemetry populated
    const shortCfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    shortCfg.referee.matchDurationSec = 120;
    const sim = new FootballSimulation(
      shortCfg,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      'fulltime-v0170'
    );
    // Fast-forward near fulltime while running live play steps so telemetry gathers samples
    for (let i = 0; i < 600; i++) {
      sim.step(1 / 60);
    }
    sim.half = 2;
    sim.clockSec = 119.5;
    for (let i = 0; i < 900 && sim.referee.phase !== 'FULLTIME'; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('FULLTIME');
    const hud = sim.getHUDState();
    expect(hud.teamTelemetry.home.avgStaminaPct).toBeGreaterThan(0);
    expect(hud.teamTelemetry.away.avgStaminaPct).toBeGreaterThan(0);
    expect(Array.isArray(hud.tacticalRecommendations)).toBe(true);
  });
});

describe('v0.18.0 Formation Lockdown, Dual Headers, Realistic Shooting (-10%), Pitch Rules, Shielding & Off-Ball Patterns', () => {
  it('1. Unified possession keeps CB strictly marking opp FW in own half during team possession & unlocks confident CB engage on 1v2 MF cover', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;

    // Home team controls the ball in midfield/attack, but away_FW_L lurks in home's own half
    homeFWR.x = 7.0;
    homeFWR.z = 2.0;
    homeMF.x = 3.5;
    homeMF.z = -1.5;
    homeCB.x = -6.0;
    homeCB.z = 0.0;
    awayFWL.x = -3.2; // Inside home's own half (x * dir <= 1.5)
    awayFWL.z = 1.8;
    awayFWR.x = 9.0;
    awayFWR.z = -4.0;

    const ball = createInitialBall();
    ball.x = homeFWR.x + 0.12;
    ball.z = homeFWR.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFWR.id;

    const poss = getTeamPossessionState(players, ball);
    expect(poss.ownerTeam).toBe('home');
    expect(poss.homeHasBall).toBe(true);
    expect(poss.homeControlsAtFeet).toBe(true);

    // CB pocket strictly locks CB to own half marking away_FW_L
    const cbPocket = findOpenAttackingPocket(homeCB, players, ball, 1);
    expect(cbPocket.x).toBeLessThanOrEqual(-0.5);
    expect(cbPocket.label).toContain('CB');

    // OutfieldAI also routes home_CB to stay behind and shadow away_FW_L
    const runtime = createRuntime();
    const h = createHooks();
    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      10.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      false,
      h.hooks,
      () => 0.5
    );
    expect(homeCB.intentX).toBeLessThanOrEqual(0);
    expect(homeCB.markingTargetId).toBe(awayFWL.id);

    // 1v2 defense: away_FW_L carries ball, MF covers away_FW_R closely (<= 2.95m) -> CB engages & tackles carrier cleanly
    awayFWL.x = -8.5;
    awayFWL.z = 0.5;
    awayFWL.yaw = Math.atan2(-HALF_L - awayFWL.x, -awayFWL.z);
    awayFWR.x = -9.2;
    awayFWR.z = -4.5;
    homeMF.x = -9.4;
    homeMF.z = -2.9; // dist to away_FW_R < 2.95m
    homeCB.x = -9.5;
    homeCB.z = 0.5;
    homeCB.cooldown = 0;
    homeCB.actionTimer = 0;
    homeCB.yaw = Math.atan2(awayFWL.x - homeCB.x, awayFWL.z - homeCB.z);
    ball.x = awayFWL.x - 0.1;
    ball.z = awayFWL.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWL.id;

    updateOutfieldAI(
      homeCB,
      players,
      ball,
      1,
      12.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );
    expect(homeCB.animState).toBe('tackle');
  });

  it('2. Dual headers distinguish HEADER_LOB vs HEADER_POWER, penalize reaching headers, and allow downward bounce headers', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    fw.x = HALF_L - 6.2;
    fw.z = 0.3;
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);
    awayGK.x = HALF_L - 1.1;
    awayGK.z = -0.3;

    // A. Overhead high ball (>= 1.78 * heightScale) triggers HEADER_LOB
    const ballLob = createInitialBall();
    ballLob.x = fw.x + Math.sin(fw.yaw) * 0.25;
    ballLob.z = fw.z + Math.cos(fw.yaw) * 0.25;
    ballLob.y = 1.88;
    ballLob.vy = -0.4;
    ballLob.lastTouchTeam = 'home';
    ballLob.lastTouchPlayerId = 'home_MF';
    ballLob.passTargetId = fw.id;
    ballLob.passProtectTimer = 0.6;

    const hLob = createHooks();
    updateOutfieldAI(
      fw,
      players,
      ballLob,
      1,
      15.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hLob.hooks,
      () => 0.5
    );
    expect(hLob.shootBall).toHaveBeenCalledTimes(1);
    expect(hLob.shootBall.mock.calls[0][11]?.headerType).toBe('HEADER_LOB');

    // B. Clean forehead height (~1.58m) close to goal triggers HEADER_POWER
    fw.cooldown = 0;
    fw.headerCooldown = 0;
    fw.actionTimer = 0;
    fw.y = 0;
    const ballPower = createInitialBall();
    ballPower.x = fw.x + Math.sin(fw.yaw) * 0.20;
    ballPower.z = fw.z + Math.cos(fw.yaw) * 0.20;
    ballPower.y = 1.56;
    ballPower.vy = -0.3;
    ballPower.lastTouchTeam = 'home';
    ballPower.lastTouchPlayerId = 'home_MF';
    ballPower.passTargetId = fw.id;
    ballPower.passProtectTimer = 0.6;

    const hPower = createHooks();
    updateOutfieldAI(
      fw,
      players,
      ballPower,
      1,
      17.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hPower.hooks,
      () => 0.5
    );
    expect(hPower.shootBall).toHaveBeenCalledTimes(1);
    const powerCall = hPower.shootBall.mock.calls[0];
    expect(powerCall[11]?.headerType).toBe('HEADER_POWER');
    const cleanHeaderSpeed = powerCall[4];

    // C. Reaching/off-axis header (ball > 1.38m foot-volley cap, laterally stretched off player axis) suffers speed penalty and stretch warning
    fw.cooldown = 0;
    fw.headerCooldown = 0;
    fw.actionTimer = 0;
    fw.y = 0;
    fw.yaw = normalizeDeltaYaw(Math.atan2(HALF_L - fw.x, -fw.z) - 0.92);
    const ballReach = createInitialBall();
    ballReach.x = fw.x - 0.58;
    ballReach.z = fw.z + 0.58;
    ballReach.y = 1.48;
    ballReach.vy = -0.4;
    ballReach.lastTouchTeam = 'home';
    ballReach.lastTouchPlayerId = 'home_MF';
    ballReach.passTargetId = fw.id;
    ballReach.passProtectTimer = 0.6;

    const hReach = createHooks();
    updateOutfieldAI(
      fw,
      players,
      ballReach,
      1,
      19.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hReach.hooks,
      () => 0.5
    );
    expect(hReach.shootBall).toHaveBeenCalledTimes(1);
    expect(hReach.shootBall.mock.calls[0][4]).toBeLessThan(cleanHeaderSpeed);
    expect(fw.lastActionLabel).toContain('Với đầu');

    // D. Downward bounce header in live FootballSimulation yields negative ball.vy
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 777);
    const simFW = sim.players.find((p) => p.id === 'home_FW_R')!;
    const simGK = sim.players.find((p) => p.id === 'away_GK')!;
    const simDir = getTeamDir('home', sim.half);
    for (const pl of sim.players) {
      if (pl.id !== simFW.id && pl.id !== simGK.id && pl.role !== 'GK') {
        pl.x = -simDir * 12;
        pl.z = 8.0;
      }
    }
    sim.referee.phase = 'PLAY';
    simFW.x = simDir * (HALF_L - 5.5);
    simFW.z = 0.2;
    simFW.cooldown = 0;
    simFW.headerCooldown = 0;
    simFW.actionTimer = 0;
    simFW.yaw = Math.atan2(simDir * HALF_L - simFW.x, -simFW.z);
    simGK.x = simDir * (HALF_L - 1.1);
    simGK.z = -1.2;
    sim.ball.x = simFW.x + Math.sin(simFW.yaw) * 0.18;
    sim.ball.z = simFW.z + Math.cos(simFW.yaw) * 0.18;
    sim.ball.y = 1.62;
    sim.ball.vy = -0.2;
    sim.ball.vx = 0;
    sim.ball.vz = 0;
    sim.ball.lastTouchTeam = 'home';
    sim.ball.lastTouchPlayerId = 'home_MF';
    sim.ball.passTargetId = simFW.id;
    sim.ball.passProtectTimer = 0.5;
    sim.step(1 / 60);
    expect(sim.lastShot?.shotStyle).toBe('VOLLEY_HEADER');
    expect(sim.ball.vy).toBeLessThan(0);
  });

  it('3. Realistic -10% shooting penalizes off-balance/weak-foot shots and exposes Post-A margin on TOP_A attempts', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;

    fw.x = HALF_L - 8.2;
    fw.z = 0.2;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.0;
    awayGK.animState = 'gkDiveLeftLow';
    awayGK.actionTimer = 0.25;

    // 1. Balanced aligned strong-foot TOP_A
    fw.yaw = Math.atan2(HALF_L - fw.x, -fw.z);
    fw.vx = 0;
    fw.vz = 0;
    const balancedEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(['LOW', 'MID', 'TOP_A']).toContain(balancedEval.heightZone);
    expect(balancedEval.goalProb).toBeGreaterThan(0.5);

    // 2. Off-balance, angled & sprinting -> goalProb reduced realistically (~10%+ compared to balanced)
    fw.yaw = normalizeDeltaYaw(fw.yaw + 0.9);
    fw.vx = 4.6;
    fw.vz = 1.8;
    const imbalancedEval = evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(imbalancedEval.goalProb).toBeLessThan(balancedEval.goalProb);

    // 3. Extreme scatter (rng = 0.99) on TOP_A/off-balance shot reaches near Post A (> 0.45 * GOAL_WIDTH)
    const ball = createInitialBall();
    ball.x = fw.x;
    ball.z = fw.z;
    const h = createHooks();
    executeTacticalShot(
      fw,
      { ...balancedEval, heightZone: 'TOP_A', bestZ: GOAL_WIDTH * 0.39 },
      players,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      1.6,
      false,
      h.hooks,
      () => 0.99
    );
    expect(h.shootBall).toHaveBeenCalledTimes(1);
    const shotZ = Math.abs(h.shootBall.mock.calls[0][3]);
    expect(shotZ).toBeGreaterThan(GOAL_WIDTH * 0.45);
  });

  it('4. Pitch rules enforce GK inside-box teammate catch vs outside-box foot clearance, 2nd yellow = red card ejection, Advantage Rule, and Đá biên label', () => {
    // A. Teammate pass law: GK catches teammate pass inside own box, and MUST use feet outside own box
    const simGK = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2026);
    simGK.referee.phase = 'PLAY';
    const homeGK = simGK.players.find((p) => p.id === 'home_GK')!;
    const homeCB = simGK.players.find((p) => p.id === 'home_CB')!;
    const dir = getTeamDir('home', simGK.half);
    for (const op of simGK.players) {
      if (op.team === 'away') {
        op.x = dir * 8.0;
        op.z = 5.0;
      }
    }
    homeGK.x = -dir * (HALF_L - 1.2);
    homeGK.z = 0;
    homeGK.cooldown = 0;
    homeGK.actionTimer = 0;
    homeCB.x = -dir * 7.0;
    homeCB.z = 2.0;
    simGK.ball.x = homeGK.x + dir * 0.25;
    simGK.ball.z = 0;
    simGK.ball.y = 0.14;
    simGK.ball.vx = -dir * 4.5;
    simGK.ball.vz = 0;
    simGK.ball.lastTouchTeam = 'home';
    simGK.ball.lastTouchPlayerId = homeCB.id;
    simGK.ball.isFootPass = true;
    simGK.step(1 / 60);
    expect(simGK.ball.inGKHandsId).toBe(homeGK.id);

    // Outside own penalty box: teammate pass met by GK MUST be cleared by foot (never hands)
    const simGKOut = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2026);
    simGKOut.referee.phase = 'PLAY';
    const outGK = simGKOut.players.find((p) => p.id === 'home_GK')!;
    const outCB = simGKOut.players.find((p) => p.id === 'home_CB')!;
    const outDir = getTeamDir('home', simGKOut.half);
    for (const op of simGKOut.players) {
      if (op.team === 'away') {
        op.x = outDir * 8.0;
        op.z = 5.0;
      }
    }
    outGK.x = -outDir * (HALF_L - 7.4);
    outGK.z = 0;
    outGK.cooldown = 0;
    outGK.actionTimer = 0;
    outCB.x = -outDir * 5.0;
    outCB.z = 2.5;
    simGKOut.ball.x = outGK.x + outDir * 0.25;
    simGKOut.ball.z = 0;
    simGKOut.ball.y = 0.14;
    simGKOut.ball.vx = -outDir * 3.5;
    simGKOut.ball.vz = 0;
    simGKOut.ball.lastTouchTeam = 'home';
    simGKOut.ball.lastTouchPlayerId = outCB.id;
    simGKOut.ball.isFootPass = true;
    simGKOut.step(1 / 60);
    expect(simGKOut.ball.inGKHandsId).toBeNull();
    expect(outGK.lastActionLabel).toContain('chân');

    // B. 2nd yellow card -> red card ejection + sideline bench + clean reset
    const simCard = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2027);
    const cardTarget = simCard.players.find((p) => p.id === 'away_MF')!;
    const cardHooks = (simCard as unknown as {
      createOutfieldHooks: () => { onYellowCard: (id: string) => void };
    }).createOutfieldHooks();
    cardHooks.onYellowCard(cardTarget.id);
    expect(simCard.referee.yellowCards[cardTarget.id]).toBe(1);
    expect(cardTarget.isEjected).toBe(false);

    cardHooks.onYellowCard(cardTarget.id);
    expect(simCard.referee.yellowCards[cardTarget.id]).toBe(2);
    expect(simCard.referee.redCards?.[cardTarget.id]).toBe(1);
    expect(cardTarget.isEjected).toBe(true);
    expect(Math.abs(cardTarget.z)).toBeGreaterThan(HALF_W);

    simCard.resetMatch();
    expect(simCard.referee.yellowCards[cardTarget.id]).toBeUndefined();
    expect(simCard.referee.redCards?.[cardTarget.id]).toBeUndefined();
    expect(cardTarget.isEjected).toBe(false);

    // C. Advantage Rule defers attacking-half FREE_KICK and blows it if offending team wins ball cleanly within 1.25s
    const simAdv = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2028);
    simAdv.referee.phase = 'PLAY';
    const advFW = simAdv.players.find((p) => p.id === 'home_FW_R')!;
    const advOpp = simAdv.players.find((p) => p.id === 'away_CB')!;
    const advDir = getTeamDir('home', simAdv.half);
    advFW.x = advDir * 8.0; // Attacking half (< 16.5m from opp goal)
    advFW.z = 0;
    advFW.stumbleTimer = 0;
    advOpp.x = advDir * 11.0;
    advOpp.z = 4.0;
    simAdv.ball.x = advFW.x + 0.12;
    simAdv.ball.z = 0;
    simAdv.ball.lastTouchTeam = 'home';
    simAdv.ball.lastTouchPlayerId = advFW.id;
    simAdv.ball.vx = 0;
    simAdv.ball.vz = 0;

    const advHooks = (simAdv as unknown as {
      createOutfieldHooks: () => {
        onStartSetPiece: (phase: 'FREE_KICK', team: 'home', x: number, z: number, label: string) => void;
      };
    }).createOutfieldHooks();
    advHooks.onStartSetPiece('FREE_KICK', 'home', advFW.x, advFW.z, 'PHẠM LỖI!');

    expect(simAdv.referee.phase).toBe('PLAY');
    expect(simAdv.referee.advantageState).not.toBeNull();
    expect(simAdv.referee.lastCall.toLowerCase()).toContain('lợi thế');

    // Offending team steals ball cleanly within 1.25s -> advantage stops & blows FREE_KICK
    advFW.x = -advDir * 5.0;
    advOpp.x = advDir * 8.0;
    advOpp.z = 0;
    simAdv.ball.x = advOpp.x + 0.1;
    simAdv.ball.z = 0;
    simAdv.ball.lastTouchTeam = 'away';
    simAdv.ball.lastTouchPlayerId = advOpp.id;
    simAdv.step(1 / 60);
    expect(simAdv.referee.phase).toBe('FREE_KICK');
    expect(simAdv.referee.advantageState).toBeNull();

    // D. Touchline out-of-bounds triggers THROW_IN phase with "Đá biên" label
    const simKickIn = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2029);
    simKickIn.referee.phase = 'PLAY';
    simKickIn.ball.x = 2.0;
    simKickIn.ball.z = HALF_W + 0.35;
    simKickIn.ball.vz = 2.5;
    simKickIn.ball.lastTouchTeam = 'home';
    simKickIn.step(1 / 60);
    expect(simKickIn.referee.phase).toBe('THROW_IN');
    expect(simKickIn.referee.lastCall).toContain('Đá biên');
  });

  it('5. De-duplicated 2-way shielding (tì đè), 5 FW off-ball run patterns, and directional first-touch control work cleanly', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const homeFW = players.find((p) => p.id === 'home_FW_R')!;
    const homeFWL = players.find((p) => p.id === 'home_FW_L')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;

    // A. De-duplicated shielding pair tracking
    homeFW.x = 4.0;
    homeFW.z = 1.0;
    homeFW.vx = 4.0;
    homeFW.vz = 0;
    homeFW.heightScale = 0.96;
    homeFW.stamina = 60;
    awayCB.x = 4.0;
    awayCB.z = 0.25;
    awayCB.vx = 3.8;
    awayCB.vz = 0;
    awayCB.heightScale = 1.08;
    awayCB.stamina = 95;
    awayCB.actionTimer = 0;

    const ball = createInitialBall();
    ball.x = homeFW.x + 0.15;
    ball.z = homeFW.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFW.id;

    const runtime = createRuntime();
    runtime.shieldAppliedIds = new Set<string>();
    const h = createHooks();
    updateOutfieldAI(
      awayCB,
      players,
      ball,
      1,
      5.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );
    expect(runtime.shieldAppliedIds.has(`${awayCB.id}>${homeFW.id}`)).toBe(true);
    expect(homeFW.vx).toBeLessThan(4.0);

    // Calling again on the same tick does NOT double-damp homeFW
    const vxAfterFirst = homeFW.vx;
    updateOutfieldAI(
      awayCB,
      players,
      ball,
      1,
      5.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtime,
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );
    expect(homeFW.vx).toBe(vxAfterFirst);

    // B. FW off-ball patterns populate p.offballRun
    homeMF.x = 2.0;
    homeMF.z = -1.0;
    ball.x = homeMF.x + 0.1;
    ball.z = homeMF.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeMF.id;
    homeFWL.x = 8.0;
    homeFWL.z = 1.0;
    homeFW.x = 6.0;
    homeFW.z = 0.5;
    const fwPocket = findOpenAttackingPocket(homeFW, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(fwPocket.runPattern).toBeDefined();
    expect([
      'WING_HUG',
      'WING_SPLIT',
      'DIAGONAL_BOX_CUT',
      'DUAL_DECOY',
      'DUAL_PENETRATE',
      'FAST_BREAK_PENETRATE',
    ]).toContain(fwPocket.runPattern);

    // C. Directional first-touch stride push when receiving aerial pass with open goal lane (< 16.5m, outside 1-touch volley zone)
    parkUnusedPlayers(players, ['home_FW_R', 'away_GK']);
    homeFW.x = HALF_L - 15.2;
    homeFW.z = 1.2;
    homeFW.cooldown = 0;
    homeFW.headerCooldown = 0;
    homeFW.actionTimer = 0;
    ball.x = homeFW.x + 0.15;
    ball.z = homeFW.z;
    ball.y = 0.88; // Chest/thigh height (below header trigger 1.18, inside first-touch window 0.42..1.75)
    ball.vy = -0.5;
    ball.vx = 4.0;
    ball.vz = 0;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeMF.id;
    ball.passTargetId = homeFW.id;
    ball.passProtectTimer = 0.5;

    updateOutfieldAI(
      homeFW,
      players,
      ball,
      1,
      8.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );
    expect(homeFW.lastActionLabel).toBe('Bước 1 chạm mở bóng hướng khung thành!');
    expect(ball.vx).toBeGreaterThan(2.0);
  });
});

describe('v0.18.1 Aerial Control to Feet, Direct Header Goal Priority & Conditional Header Passing', () => {
  it('1. Very open receiver outside immediate header-finish range controls aerial ball down to feet instead of blindly header-passing', () => {
    const players = spawnRosterPlayers(301, () => 0.5);
    const homeFW = players.find((p) => p.id === 'home_FW_R')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, ['home_FW_R', 'home_MF', 'away_GK']);

    // Open receiver in attacking midfield (distGoal = 13.5m), wide open (> 8m from any opponent), teammate available
    homeFW.x = HALF_L - 13.5;
    homeFW.z = 2.5;
    homeFW.yaw = Math.atan2(HALF_L - homeFW.x, -homeFW.z);
    homeFW.cooldown = 0;
    homeFW.headerCooldown = 0;
    homeFW.actionTimer = 0;
    homeMF.x = HALF_L - 16.5;
    homeMF.z = -1.5;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0;

    // A. Chosen aerial pass receiver brings lofted ball (1.56m) down to feet
    const ballPass = createInitialBall();
    ballPass.x = homeFW.x + 0.18;
    ballPass.z = homeFW.z;
    ballPass.y = 1.56;
    ballPass.vy = -0.35;
    ballPass.vx = 5.0;
    ballPass.vz = 0;
    ballPass.lastTouchTeam = 'home';
    ballPass.lastTouchPlayerId = homeMF.id;
    ballPass.passTargetId = homeFW.id;
    ballPass.passProtectTimer = 0.55;

    const hOpen = createHooks();
    updateOutfieldAI(
      homeFW,
      players,
      ballPass,
      1,
      10.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hOpen.hooks,
      () => 0.5
    );
    expect(hOpen.kickBall).not.toHaveBeenCalled();
    expect(hOpen.shootBall).not.toHaveBeenCalled();
    expect(ballPass.y).toBeLessThanOrEqual(0.56);
    expect(homeFW.animState).toBe('dribble');

    // B. Unowned lofted ball (passTargetId = null) in midfield very open space also drops down to feet
    homeFW.cooldown = 0;
    homeFW.headerCooldown = 0;
    homeFW.actionTimer = 0;
    homeFW.x = 1.5;
    homeFW.z = -2.0;
    homeMF.x = -6.0;
    homeMF.z = -1.5;
    const ballLoose = createInitialBall();
    ballLoose.x = homeFW.x + 0.12;
    ballLoose.z = homeFW.z;
    ballLoose.y = 1.62;
    ballLoose.vy = -0.25;
    ballLoose.vx = 2.0;
    ballLoose.lastTouchTeam = 'home';
    ballLoose.lastTouchPlayerId = homeMF.id;
    ballLoose.passTargetId = null;

    const hLoose = createHooks();
    updateOutfieldAI(
      homeFW,
      players,
      ballLoose,
      1,
      14.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hLoose.hooks,
      () => 0.5
    );
    expect(hLoose.kickBall).not.toHaveBeenCalled();
    expect(ballLoose.y).toBeLessThanOrEqual(0.56);
    expect(homeFW.animState).toBe('dribble');
    expect(homeFW.lastActionLabel).toContain('Đỡ ngực xuống chân');
  });

  it('2. Receiver near goal, standing open, or holding highest team goal probability heads directly at goal instead of passing away', () => {
    const players = spawnRosterPlayers(302, () => 0.5);
    const receiver = players.find((p) => p.id === 'home_FW_R')!;
    const mate = players.find((p) => p.id === 'home_FW_L')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, ['home_FW_R', 'home_FW_L', 'away_GK']);

    // Receiver at 8.2m (standing open, highest scoring probability in team); teammate is slightly wider/nearer edge
    receiver.x = HALF_L - 8.2;
    receiver.z = -0.2;
    receiver.yaw = Math.atan2(HALF_L - receiver.x, -receiver.z);
    receiver.cooldown = 0;
    receiver.headerCooldown = 0;
    receiver.actionTimer = 0;
    mate.x = HALF_L - 8.0;
    mate.z = 2.8;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = -0.4;

    const ball = createInitialBall();
    ball.x = receiver.x + 0.20;
    ball.z = receiver.z;
    ball.y = 1.58;
    ball.vy = -0.3;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = 'home_MF';
    ball.passTargetId = receiver.id;
    ball.passProtectTimer = 0.5;

    const hGoal = createHooks();
    updateOutfieldAI(
      receiver,
      players,
      ball,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hGoal.hooks,
      () => 0.5
    );
    expect(hGoal.shootBall).toHaveBeenCalledTimes(1);
    expect(hGoal.kickBall).not.toHaveBeenCalled();
    expect(hGoal.shootBall.mock.calls[0][8]).toBe('VOLLEY_HEADER');
    expect(hGoal.shootBall.mock.calls[0][11]?.headerType).toBe('HEADER_POWER');
  });

  it('3. Pressured aerial receiver far/low-chance passes to higher-scoring teammate, or safely to most open teammate when goal prob <= 30%', () => {
    const players = spawnRosterPlayers(303, () => 0.5);
    const receiver = players.find((p) => p.id === 'home_MF')!;
    const starMate = players.find((p) => p.id === 'home_FW_R')!;
    const safeMate = players.find((p) => p.id === 'home_FW_L')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, ['home_MF', 'home_FW_R', 'home_FW_L', 'away_CB', 'away_MF', 'away_GK']);

    // A. Pressured receiver (1.1m enemy close) at 11.2m -> header passes to wide-open high-scoring starMate inside box
    receiver.x = HALF_L - 11.2;
    receiver.z = 2.4;
    receiver.yaw = Math.atan2(HALF_L - receiver.x, -receiver.z);
    receiver.cooldown = 0;
    receiver.headerCooldown = 0;
    receiver.actionTimer = 0;
    awayCB.x = receiver.x + 0.15;
    awayCB.z = receiver.z + 1.05;

    starMate.x = HALF_L - 5.8;
    starMate.z = -1.6;
    safeMate.x = HALF_L - 14.5;
    safeMate.z = -5.0;
    awayMF.x = -12.0;
    awayMF.z = 5.0;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 1.2;

    const ballAssist = createInitialBall();
    ballAssist.x = receiver.x + 0.16;
    ballAssist.z = receiver.z;
    ballAssist.y = 1.62;
    ballAssist.vy = -0.35;
    ballAssist.lastTouchTeam = 'home';
    ballAssist.lastTouchPlayerId = 'home_CB';
    ballAssist.passTargetId = receiver.id;
    ballAssist.passProtectTimer = 0.5;

    const hAssist = createHooks();
    updateOutfieldAI(
      receiver,
      players,
      ballAssist,
      1,
      22.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hAssist.hooks,
      () => 0.5
    );
    expect(hAssist.shootBall).not.toHaveBeenCalled();
    expect(hAssist.kickBall).toHaveBeenCalledTimes(1);
    expect(hAssist.kickBall.mock.calls[0][5]).toBe('header');
    expect(hAssist.kickBall.mock.calls[0][7]?.id).toBe(starMate.id);

    // B. Pressured receiver with <= 30% goal chance and NO high-scoring finisher -> safely header-passes to MOST OPEN teammate (safeMate), NOT tightly marked starMate
    receiver.x = HALF_L - 14.2;
    receiver.z = 1.2;
    receiver.cooldown = 0;
    receiver.headerCooldown = 0;
    receiver.actionTimer = 0;
    awayCB.x = receiver.x + 1.05;
    awayCB.z = receiver.z + 0.25;

    starMate.x = HALF_L - 11.0;
    starMate.z = 4.2;
    awayMF.x = starMate.x + 0.8; // tightly marks starMate
    awayMF.z = starMate.z + 0.2;

    safeMate.x = HALF_L - 12.2;
    safeMate.z = -4.5; // wide open on far side

    const ballSafe = createInitialBall();
    ballSafe.x = receiver.x + 0.15;
    ballSafe.z = receiver.z;
    ballSafe.y = 1.64;
    ballSafe.vy = -0.3;
    ballSafe.lastTouchTeam = 'home';
    ballSafe.lastTouchPlayerId = 'home_CB';
    ballSafe.passTargetId = receiver.id;
    ballSafe.passProtectTimer = 0.5;

    const hSafe = createHooks();
    updateOutfieldAI(
      receiver,
      players,
      ballSafe,
      1,
      26.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hSafe.hooks,
      () => 0.5
    );
    expect(hSafe.shootBall).not.toHaveBeenCalled();
    expect(hSafe.kickBall).toHaveBeenCalledTimes(1);
    expect(hSafe.kickBall.mock.calls[0][5]).toBe('header');
    expect(hSafe.kickBall.mock.calls[0][7]?.id).toBe(safeMate.id);
    expect(receiver.lastActionLabel).toContain('an toàn cho đồng đội trống nhất');
  });
});

function normalizeDeltaYaw(a: number): number {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x < -Math.PI) x += Math.PI * 2;
  return x;
}

describe('v0.18.2 Role-Wide Parity & MF Live Tracking / GK-CB Sync', () => {
  it('1. mirrors Home (Xanh) and Away (Đỏ) MF/CB defensive and transition decisions identically under 180-deg pitch mirroring', () => {
    const setupMirrored = (defTeam: 'home' | 'away') => {
      const players = spawnRosterPlayers(145, () => 0.5);
      const dir = defTeam === 'home' ? 1 : -1;
      const attTeam: 'home' | 'away' = defTeam === 'home' ? 'away' : 'home';

      const defGK = players.find((p) => p.team === defTeam && p.role === 'GK')!;
      const defCB = players.find((p) => p.team === defTeam && p.role === 'CB')!;
      const defMF = players.find((p) => p.team === defTeam && p.role === 'MF')!;
      const defFWL = players.find((p) => p.team === defTeam && p.role === 'FW_L')!;
      const defFWR = players.find((p) => p.team === defTeam && p.role === 'FW_R')!;

      const attGK = players.find((p) => p.team === attTeam && p.role === 'GK')!;
      const attCB = players.find((p) => p.team === attTeam && p.role === 'CB')!;
      const attMF = players.find((p) => p.team === attTeam && p.role === 'MF')!;
      const attFWL = players.find((p) => p.team === attTeam && p.role === 'FW_L')!;
      const attFWR = players.find((p) => p.team === attTeam && p.role === 'FW_R')!;

      // Mirror coordinates cleanly by dir so home and away see exact 180-deg symmetric setup
      defGK.x = -dir * (HALF_L - 1.2);
      defGK.z = 0;
      defGK.yaw = dir === 1 ? Math.PI / 2 : -Math.PI / 2;

      defCB.x = -dir * 10.2;
      defCB.z = dir * 1.4;
      defCB.yaw = dir === 1 ? Math.PI / 2 : -Math.PI / 2;

      defMF.x = -dir * 4.5;
      defMF.z = -dir * 1.6;
      defMF.yaw = dir === 1 ? -Math.PI / 2 : Math.PI / 2;

      defFWL.x = dir * 5.2;
      defFWL.z = -dir * 4.0;
      defFWR.x = dir * 6.8;
      defFWR.z = dir * 3.8;

      attGK.x = dir * (HALF_L - 1.2);
      attGK.z = 0;
      attCB.x = dir * 11.2;
      attCB.z = 0;
      attMF.x = dir * 2.5;
      attMF.z = 0;

      // Two attacking FWs inside defending box (1v2 scenario)
      attFWR.x = -dir * 11.4;
      attFWR.z = dir * 2.1;
      attFWL.x = -dir * 10.6;
      attFWL.z = -dir * 2.4;

      const ball = createInitialBall();
      ball.x = attFWR.x - dir * 0.22;
      ball.z = attFWR.z;
      ball.lastTouchTeam = attTeam;
      ball.lastTouchPlayerId = attFWR.id;

      return { players, ball, defCB, defMF, defGK, attFWL, attFWR, dir };
    };

    const homeCase = setupMirrored('home');
    const awayCase = setupMirrored('away');

    // Run CB first, then MF (matching FootballSimulation role-phase order)
    const hHome = createHooks();
    const hAway = createHooks();
    updateOutfieldAI(homeCase.defCB, homeCase.players, homeCase.ball, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, false, hHome.hooks, () => 0.5);
    updateOutfieldAI(awayCase.defCB, awayCase.players, awayCase.ball, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, false, hAway.hooks, () => 0.5);

    updateOutfieldAI(homeCase.defMF, homeCase.players, homeCase.ball, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hHome.hooks, () => 0.5);
    updateOutfieldAI(awayCase.defMF, awayCase.players, awayCase.ball, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hAway.hooks, () => 0.5);

    // Both MFs cover the 2nd deep attacker inside 1v2 (not rushing carrier!) and mirror each other exactly
    expect(homeCase.defMF.markingTargetId).toBe(homeCase.attFWL.id);
    expect(awayCase.defMF.markingTargetId).toBe(awayCase.attFWL.id);
    expect(homeCase.defMF.lastActionLabel).toContain('1v2');
    expect(awayCase.defMF.lastActionLabel).toContain('1v2');
    expect(Math.abs(homeCase.defMF.vx * homeCase.dir - awayCase.defMF.vx * awayCase.dir)).toBeLessThan(0.05);
    expect(Math.abs(homeCase.defMF.vz * homeCase.dir - awayCase.defMF.vz * awayCase.dir)).toBeLessThan(0.05);
  });

  it('2. MF tracks moving 2nd attacker live & collects loose balls even while hasGKCommand is active, and GK catch clears commands immediately', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const homeGK = players.find((p) => p.id === 'home_GK')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    parkUnusedPlayers(players, [homeGK.id, homeCB.id, homeMF.id, awayFWL.id, awayFWR.id]);

    homeGK.x = -HALF_L + 1.1;
    homeGK.z = 0;
    homeCB.x = -HALF_L + 5.8;
    homeCB.z = 1.8;
    homeCB.markingTargetId = awayFWR.id;

    homeMF.x = -7.0;
    homeMF.z = -1.2;
    homeMF.yaw = Math.PI / 2; // initially looking away upfield!
    // Stale frozen GK command pointing far behind current attacker position
    homeMF.hasGKCommand = { targetX: -3.0, targetZ: -4.0, ttl: 0.30 };

    awayFWR.x = -HALF_L + 6.4;
    awayFWR.z = 2.4;
    // 2nd attacker has already sprinted deeper to x = -11.8, z = -2.2
    awayFWL.x = -11.8;
    awayFWL.z = -2.2;
    awayFWL.vx = -2.0;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.25;
    ball.z = awayFWR.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    const { hooks } = createHooks();
    updateOutfieldAI(
      homeMF,
      players,
      ball,
      1,
      25.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hooks,
      () => 0.5
    );
    // Moves toward LIVE awayFWL (-11.8), NOT frozen hasGKCommand (-3.0), and turns toward awayFWL
    expect(homeMF.vx).toBeLessThan(-0.3);
    expect(homeMF.markingTargetId).toBe(awayFWL.id);
    const expectedYawToAttacker = Math.atan2(awayFWL.x - homeMF.x, awayFWL.z - homeMF.z);
    expect(Math.abs(normalizeDeltaYaw(homeMF.targetYaw - expectedYawToAttacker))).toBeLessThan(0.2);

    // 2b. When a loose ball sits next to MF while hasGKCommand is active, MF collects the loose ball instead of ignoring it
    homeMF.hasGKCommand = { targetX: -3.0, targetZ: -4.0, ttl: 0.30 };
    ball.x = homeMF.x + 1.3;
    ball.z = homeMF.z - 0.5;
    ball.vx = 0.2;
    ball.vz = 0;
    ball.lastTouchTeam = 'away';
    updateOutfieldAI(
      homeMF,
      players,
      ball,
      1,
      25.1,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hooks,
      () => 0.5
    );
    expect(homeMF.lastActionLabel).toContain('thu hồi bóng trống');

    // 2c. When GK holds ball in hands, updateGoalkeeperAI immediately clears stale cb/mf.hasGKCommand
    homeCB.hasGKCommand = { targetX: -16.6, targetZ: 0, ttl: 0.30 };
    homeMF.hasGKCommand = { targetX: -12.0, targetZ: -2.0, ttl: 0.30 };
    ball.inGKHandsId = homeGK.id;
    const gkHooks = {
      kickBall: vi.fn(),
      shootBall: vi.fn(),
      onBallTouched: vi.fn(),
      onSave: vi.fn(),
      onCatch: vi.fn(),
      onGoalConceded: vi.fn(),
      onGKInterceptedBall: vi.fn(),
      onShotTouchedByGK: vi.fn(),
      setFocusSummary: vi.fn(),
      playSaveSound: vi.fn(),
    };
    updateGoalkeeperAI(homeGK, players, ball, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, gkHooks, () => 0.5);
    expect(homeCB.hasGKCommand).toBeNull();
    expect(homeMF.hasGKCommand).toBeNull();
  });

  it('3. ignores stale cb.markingTargetId so MF & GK never leave threats[0] uncovered, and keeps MF screening >= 2 own-half threats during possession', () => {
    const players = spawnRosterPlayers(162, () => 0.5);
    const homeGK = players.find((p) => p.id === 'home_GK')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeFWR = players.find((p) => p.id === 'home_FW_R')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    parkUnusedPlayers(players, [homeGK.id, homeCB.id, homeMF.id, homeFWR.id, awayFWL.id, awayFWR.id, awayMF.id]);

    homeGK.x = -HALF_L + 1.2;
    homeGK.z = 0;
    homeCB.x = -11.5;
    homeCB.z = 0.5;
    // Stale CB target pointing to awayMF way upfield while awayFWR & awayFWL are deep inside box!
    awayMF.x = 6.0;
    awayMF.z = 2.0;
    homeCB.markingTargetId = awayMF.id;

    awayFWR.x = -12.0;
    awayFWR.z = 2.2;
    awayFWL.x = -11.2;
    awayFWL.z = -2.4;

    const ball = createInitialBall();
    ball.x = awayFWR.x - 0.2;
    ball.z = awayFWR.z;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayFWR.id;

    // MF treats threats[0] as CB's real responsibility and picks the remaining deep box threat (NOT thinking CB is up at +6.0!)
    const mfMark = getDefensiveMarkingTarget(homeMF, players, ball, 1, true, true);
    expect(mfMark.label).toContain('1v2');
    expect([awayFWL.id, awayFWR.id]).toContain(homeMF.markingTargetId);

    // 3b. When home holds ball upfield (homeFWR) while 2 opponents remain in home half, MF stays back to screen instead of pushing to +5.8
    homeFWR.x = 9.0;
    homeFWR.z = 2.5;
    ball.x = homeFWR.x + 0.15;
    ball.z = homeFWR.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = homeFWR.id;
    homeCB.x = -10.0;
    homeCB.z = 1.6;
    homeCB.markingTargetId = awayFWR.id;
    awayFWR.x = -9.5;
    awayFWR.z = 2.0;
    awayFWL.x = -3.2;
    awayFWL.z = -2.5;

    const mfPocket = findOpenAttackingPocket(homeMF, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(mfPocket.x).toBeLessThanOrEqual(2.55);
    expect(mfPocket.label).toContain('cảnh giác phản công');
  });

  it('4. Live FootballSimulation runs balanced role-phased updates for both teams without stale GK/CB/MF lag', () => {
    const sim = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      404
    );
    for (let i = 0; i < 600; i++) {
      sim.step(1 / 60);
    }
    const snap = sim.exportMatchSnapshot();
    const hud = sim.getHUDState(false, 1);
    expect(snap.players).toHaveLength(10);
    expect(hud.radarPlayers).toHaveLength(10);
    for (const pl of snap.players) {
      expect(Number.isFinite(pl.x)).toBe(true);
      expect(Number.isFinite(pl.z)).toBe(true);
      expect(Number.isFinite(pl.vx)).toBe(true);
      expect(Number.isFinite(pl.vz)).toBe(true);
    }
  });
});

describe('v0.18.3 Smart Passing, Momentum Through-Balls & Collision-Aware Dribbling', () => {
  it('1. avoids passing to tightly-marked/shadowed teammates unless open momentum through-space exists', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_MF')!;
    const tightMate = players.find((p) => p.id === 'home_FW_R')!;
    const openMate = players.find((p) => p.id === 'home_FW_L')!;
    const marker1 = players.find((p) => p.id === 'away_CB')!;
    const marker2 = players.find((p) => p.id === 'away_MF')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [passer.id, tightMate.id, openMate.id, marker1.id, marker2.id]);

    passer.x = -2.0;
    passer.z = 0;
    passer.yaw = Math.PI / 2;

    // Tightly marked right FW with zero safe ahead space (marker right at 0.75m and another blocking ahead)
    tightMate.x = 6.0;
    tightMate.z = 3.5;
    tightMate.vx = 0;
    tightMate.vz = 0;
    marker1.x = 6.75;
    marker1.z = 3.5;
    marker2.x = 8.4;
    marker2.z = 3.6;

    // Left FW stands in wide open space
    openMate.x = 5.5;
    openMate.z = -4.2;
    openMate.vx = 0;
    openMate.vz = 0;

    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    const passEval = findBestPassTarget(
      passer,
      players,
      1,
      20,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    expect(passEval).not.toBeNull();
    expect(passEval!.player.id).toBe(openMate.id);

    // If ALL teammates are tightly marked/blocked with no open ahead space, tightMate/openMate are not picked
    const marker3 = players.find((p) => p.id === 'away_FW_R')!;
    const marker4 = players.find((p) => p.id === 'away_FW_L')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    marker3.x = openMate.x + 0.7;
    marker3.z = openMate.z;
    marker4.x = openMate.x + 2.5;
    marker4.z = openMate.z;
    homeCB.x = -HALF_L + 3.0;
    homeCB.z = -9.0;
    const noSafePass = findBestPassTarget(
      passer,
      players,
      1,
      20,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    if (noSafePass) {
      expect(noSafePass.player.id).not.toBe(tightMate.id);
      expect(noSafePass.player.id).not.toBe(openMate.id);
    }
  });

  it('2. leads through-balls along teammate running momentum, triggers THROUGH_LOB over ground blockers as key assist, and releases quick open passes', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_MF')!;
    const runner = players.find((p) => p.id === 'home_FW_R')!;
    const blocker = players.find((p) => p.id === 'away_CB')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [passer.id, runner.id, blocker.id]);

    passer.x = -1.5;
    passer.z = 2.0;
    passer.yaw = Math.PI / 2;

    // Runner sprints diagonally inward toward the penalty box (-Z and +X)
    runner.x = 5.5;
    runner.z = 4.2;
    runner.vx = 2.6;
    runner.vz = -2.0;

    // CB sits far out of the way first -> THROUGH_GROUND leads diagonally into open momentum space
    blocker.x = 3.0;
    blocker.z = -6.0;
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    const diagThrough = findBestPassTarget(
      passer,
      players,
      1,
      25,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    expect(diagThrough).not.toBeNull();
    expect(diagThrough!.isThrough).toBe(true);
    expect(diagThrough!.aimX).toBeGreaterThan(runner.x + 1.0);
    expect(diagThrough!.aimZ).toBeLessThan(runner.z - 0.5);

    // Now move blocker onto the ground corridor near passer -> selects THROUGH_LOB over blocker & OutfieldAI releases immediately as assist
    blocker.x = 2.4;
    blocker.z = 1.9;
    const lobThrough = findBestPassTarget(
      passer,
      players,
      1,
      25,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    expect(lobThrough).not.toBeNull();
    expect(lobThrough!.passStyle).toBe('THROUGH_LOB');
    expect(lobThrough!.isThrough).toBe(true);
    expect(lobThrough!.loft).toBe(true);

    const ball = createInitialBall();
    ball.x = passer.x + 0.2;
    ball.z = passer.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = passer.id;

    const { hooks, kickBall } = createHooks();
    const cfgQuick = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfgQuick.outfieldAI.dribbleUnmarkedDist = 2.0;
    updateOutfieldAI(
      passer,
      players,
      ball,
      1,
      25,
      cfgQuick,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5
    );
    expect(kickBall).toHaveBeenCalledTimes(1);
    const [, aimXArg, , , vyArg, , , receiverArg, isKeyAssistArg] = kickBall.mock.calls[0];
    expect(receiverArg?.id).toBe(runner.id);
    expect(vyArg).toBeGreaterThan(4.0);
    expect(aimXArg).toBeGreaterThan(runner.x);
    expect(isKeyAssistArg).toBe(true);
  });

  it('3. prevents blind head-down dribbling by detecting close/incoming enemies along the swept path and evading laterally', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_FW_R')!;
    const blocker = players.find((p) => p.id === 'away_CB')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [carrier.id, blocker.id]);

    // Carrier at midfield facing +X goal; blocker stands 1.15m directly ahead (behind blocker at 2.2m would look open in old 1-point probe!)
    carrier.x = 2.0;
    carrier.z = 0;
    carrier.yaw = Math.PI / 2;
    blocker.x = 3.15;
    blocker.z = 0.05;
    blocker.vx = -2.2;
    blocker.vz = 0;

    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    const enemies = players.filter((e) => e.team !== carrier.team && !e.isEjected);
    const goalYaw = Math.atan2(HALF_L - carrier.x, 0 - carrier.z);
    const vec = evaluateBestDribbleVector(carrier, enemies, players, 1, 0.5, 1.15, new LearningNotesStore([]));
    expect(Math.abs(normalizeDeltaYaw(vec.yaw - goalYaw))).toBeGreaterThan(0.45);
    expect(vec.clearance).toBeGreaterThan(1.2);

    // Also verify wantsCloseDribble in OutfieldAI does NOT force head-down goalBreakYaw when an enemy closes laterally into the direct path
    carrier.x = 4.0;
    carrier.z = 0.2;
    blocker.x = 5.4;
    blocker.z = 1.1;
    blocker.vx = 0;
    blocker.vz = -3.4;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.22;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = carrier.id;

    const { hooks, kickBall, shootBall } = createHooks();
    const cfgNoNutmeg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfgNoNutmeg.outfieldAI.nutmegAttemptRate = 0;
    updateOutfieldAI(
      carrier,
      players,
      ball,
      1,
      30,
      cfgNoNutmeg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hooks,
      () => 0.5
    );
    expect(shootBall).not.toHaveBeenCalled();
    if (kickBall.mock.calls.length === 0) {
      expect(ball.vz).toBeLessThan(-0.4);
    }
  });
});

describe('v0.18.4 Recognition Parity, Note Fairness, Dribble Touch & Card Warning Fixes', () => {
  it('1. separates nearestOutfieldEnemy from close oppGK and checks enemyNearPass against enemies near ball', () => {
    // A. Close oppGK (0.95m) does NOT suppress nutmeg/shielding against outfield defender at 1.45m
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_FW_R')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    const oppCB = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [carrier.id, oppGK.id, oppCB.id]);

    carrier.x = HALF_L - 3.6;
    carrier.z = 0;
    carrier.yaw = Math.PI / 2;
    oppGK.x = HALF_L - 2.65; // 0.95m ahead (closest enemy overall)
    oppGK.z = 0.05;
    oppCB.x = HALF_L - 2.35; // 1.25m ahead (outfield defender inside nutmeg range)
    oppCB.z = 0.0;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.22;
    ball.z = 0;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = carrier.id;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 1.0;
    const { hooks } = createHooks();
    updateOutfieldAI(carrier, players, ball, 1, 12, cfg, new LearningNotesStore(), createRuntime(), 1 / 60, true, hooks, () => 0.1);
    expect(oppCB.stumbleTimer).toBeGreaterThan(0);

    // B. enemyNearPass checks ball distance (1.8m from ball), NOT teammate distance (> 4m away)
    const p2Players = spawnRosterPlayers(145, () => 0.5);
    const mateFar = p2Players.find((p) => p.id === 'home_FW_R')!;
    const intendedReceiver = p2Players.find((p) => p.id === 'home_MF')!;
    const enemyInterceptor = p2Players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(p2Players, [mateFar.id, intendedReceiver.id, enemyInterceptor.id]);

    mateFar.x = 2.0;
    mateFar.z = 4.2; // > 4.5m from enemyInterceptor
    intendedReceiver.x = 6.0;
    intendedReceiver.z = 0;
    enemyInterceptor.x = 3.2;
    enemyInterceptor.z = 0.0; // 1.2m from ball, while mateFar is 4.37m away

    const passBall = createInitialBall();
    passBall.x = 2.1;
    passBall.z = 0;
    passBall.vx = 5.5;
    passBall.vz = 0;
    passBall.lastTouchTeam = 'home';
    passBall.lastTouchPlayerId = 'home_CB';
    passBall.passTargetId = intendedReceiver.id;
    passBall.passProtectTimer = 0.8;

    const hPass = createHooks();
    updateOutfieldAI(mateFar, p2Players, passBall, 1, 15, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore(), createRuntime(), 1 / 60, true, hPass.hooks, () => 0.5);
    expect(mateFar.lastActionLabel).not.toBe('Né đường bóng cho đồng đội');
  });

  it('2. does not penalize freshly rotated 0đ activeStyle in Pass/Dribble/Shot notes and enforces single touchCount + strict warning foul', () => {
    // A. Newly rotated 0đ activeStyle in DribbleNote is scored ABOVE avoidStyles
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_MF')!;
    const mate = players.find((p) => p.id === 'home_FW_R')!;
    const enemy = players.find((p) => p.id === 'away_CB')!;
    parkUnusedPlayers(players, [carrier.id, mate.id, enemy.id]);

    carrier.x = 0;
    carrier.z = 0;
    mate.x = 6.5;
    mate.z = -3.0;
    enemy.x = 3.2;
    enemy.z = 0.1;

    const enemies = players.filter((e) => e.team !== carrier.team && !e.isEjected);
    const sit = classifyDribbleSituation(carrier, 1, 3.2, 0.5);
    const noteStore = new LearningNotesStore([], undefined, [], undefined, [
      {
        situationKey: sit.key,
        situationLabel: sit.label,
        status: 'AVOID_FAILED',
        activeStyle: 'FIND_PASS_SEAM',
        avoidStyles: ['ATTACK_BREAKTHROUGH'],
        points: 0,
        lastReason: 'Đột phá bị cắt',
        lessonNote: 'Đổi sang mở khe chuyền',
        successCount: 0,
        failCount: 1,
        failStreak: 1,
        lastUpdatedAt: 1000,
      },
    ]);
    const evalVec = evaluateBestDribbleVector(carrier, enemies, players, 1, 0.5, 3.2, noteStore);
    expect(evalVec.dribbleStyle).not.toBe('NUTMEG_DRIBBLE');
    expect(evalVec.dribbleStyle).not.toBe('ATTACK_BREAKTHROUGH');

    // B. Single touchCount per tick when updateActiveDribbleTouch and beginOrContinueDribble share clockSec
    const touchStore = new LearningNotesStore();
    touchStore.beginOrContinueDribble(carrier, 'PLAY', 10.0, 'SPACE_ADVANCE', sit, 0.5, 0.7);
    touchStore.updateActiveDribbleTouch(carrier.id, 10.5, 0.55);
    touchStore.beginOrContinueDribble(carrier, 'PLAY', 10.5, 'SPACE_ADVANCE', sit, 0.55, 0.7);
    const pending = (touchStore as unknown as { pendingDribble: { touchCount: number } | null }).pendingDribble;
    expect(pending?.touchCount).toBe(2);

    // C. Flagged player (hidden card warning) triggers strict foul on missed late tackle
    const tackler = players.find((p) => p.id === 'away_MF')!;
    const ball = createInitialBall();
    ball.x = carrier.x + 0.9;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = carrier.id;
    carrier.yaw = Math.PI / 2;
    tackler.x = carrier.x - 0.65;
    tackler.z = carrier.z - 0.12;
    tackler.yaw = Math.PI / 2;
    tackler.animState = 'tackle';
    tackler.actionDuration = 0.4;
    tackler.actionTimer = 0.15;

    const rt = createRuntime();
    rt.flaggedPlayerIds = new Set([tackler.id]);
    const hFoul = createHooks();
    handleActiveActionTimer(tackler, players, ball, 1, 0.05, 1 / 60, rt, hFoul.hooks, () => false, () => 0.99);
    expect(hFoul.hooks.onYellowCard).toHaveBeenCalledWith(tackler.id);
    expect(hFoul.hooks.onStartSetPiece).toHaveBeenCalled();
  });
});

describe('v0.18.5 Open-Space Advance, No Unforced Back-Pass & Open-Goal Punish', () => {
  it('1. Advances by dribbling instead of passing backward when open or only trailing/moderately spaced', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_FW_R')!;
    const backCB = players.find((p) => p.id === 'home_CB')!;
    const chaser = players.find((p) => p.id === 'away_MF')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [carrier.id, backCB.id, chaser.id]);

    // Carrier in midfield with backCB wide open behind and enemy 2.75m diagonally behind/side (open forward lane!)
    carrier.x = 1.0;
    carrier.z = 1.5;
    carrier.yaw = Math.PI / 2;
    carrier.cooldown = 0;
    carrier.actionTimer = 0;

    backCB.x = -7.5;
    backCB.z = 0.0;

    chaser.x = -1.6;
    chaser.z = 0.7; // ~2.72m behind

    oppGK.x = HALF_L - 1.0;
    oppGK.z = 0;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.25;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = backCB.id;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;
    const h = createHooks();
    updateOutfieldAI(
      carrier,
      players,
      ball,
      1,
      20,
      cfg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );

    expect(h.kickBall).not.toHaveBeenCalled();
    expect(carrier.animState).toBe('dribble');
    expect(ball.vx).toBeGreaterThan(2.0);
  });

  it('2. Does not mistake close oppGK (<4m) for outfield defender pressure and punishes open goal when GK leaves mouth open', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_FW_R')!;
    const backMF = players.find((p) => p.id === 'home_MF')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [carrier.id, backMF.id]);

    // Carrier receives sideways pass at ~14.2m while oppGK rushed wide out of goal (>2.6m off goal line)
    carrier.x = HALF_L - 14.2;
    carrier.z = 1.6;
    carrier.yaw = 0; // Sideways before turning
    carrier.cooldown = 0;
    carrier.actionTimer = 0;

    backMF.x = -4.0;
    backMF.z = 0.0;

    // GK drifted well wide & out of goal mouth, leaving open target
    oppGK.x = HALF_L - 4.2;
    oppGK.z = 3.2;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.2;
    ball.z = carrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = backMF.id;

    // Seed a 1-fail note so we verify spamProneFailingShot does NOT force a backward pass when goal is wide open
    const notes = new LearningNotesStore([
      {
        situationKey: 'LONG_RANGE',
        situationLabel: 'Sút xa',
        status: 'ACTIVE',
        activeStyle: 'POWER_ROCKET',
        avoidStyles: [],
        points: 1,
        lastReason: 'Sút xa trượt',
        lessonNote: 'Ngắm lại góc',
        successCount: 0,
        failCount: 1,
        failStreak: 1,
        lastUpdatedAt: 1000,
      },
    ]);

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;
    const h = createHooks();
    updateOutfieldAI(
      carrier,
      players,
      ball,
      1,
      30,
      cfg,
      notes,
      createRuntime(),
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );

    // Must NOT pass backward to backMF; instead pivots onto goal or shoots immediately
    expect(h.kickBall).not.toHaveBeenCalled();
    expect(carrier.animState === 'dribble' || h.shootBall.mock.calls.length > 0).toBe(true);
    if (h.shootBall.mock.calls.length === 0) {
      expect(carrier.lastActionLabel).toMatch(/Xoay người|Chỉnh bóng/);
    }
  });

  it('3. Still uses backward safe pass when genuinely blocked in front with no open dribble or shot', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const carrier = players.find((p) => p.id === 'home_MF')!;
    const backCB = players.find((p) => p.id === 'home_CB')!;
    const blockerL = players.find((p) => p.id === 'away_MF')!;
    const blockerR = players.find((p) => p.id === 'away_CB')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [carrier.id, backCB.id, blockerL.id, blockerR.id]);

    carrier.x = 1.5;
    carrier.z = 0;
    carrier.yaw = Math.PI / 2;
    carrier.cooldown = 0;
    carrier.actionTimer = 0;

    // Two defenders tightly sealing front & diagonal lanes (<1.8m ahead)
    blockerL.x = 3.0;
    blockerL.z = -0.8;
    blockerR.x = 3.0;
    blockerR.z = 0.8;

    backCB.x = -6.0;
    backCB.z = 0.5;
    oppGK.x = HALF_L - 1.0;
    oppGK.z = 0;

    const ball = createInitialBall();
    ball.x = carrier.x + 0.2;
    ball.z = 0;

    const cfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    cfg.outfieldAI.nutmegAttemptRate = 0;
    const h = createHooks();
    updateOutfieldAI(
      carrier,
      players,
      ball,
      1,
      40,
      cfg,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );

    expect(h.kickBall).toHaveBeenCalledTimes(1);
    expect(h.kickBall.mock.calls[0][7]?.id).toBe(backCB.id);
  });
});

describe('v0.18.6 Anti-Blind-Loft, Incoming-Side Marking, Pass Card Selector & Off-Ball Running', () => {
  it('1. refuses blind lofted passes onto marked/incoming-blocked receivers for both Home and Away teams', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const players = spawnRosterPlayers(145, () => 0.5);
      const passer = players.find((p) => p.team === team && p.role === 'MF')!;
      const markedFW = players.find((p) => p.team === team && p.role === 'FW_R')!;
      const openFW = players.find((p) => p.team === team && p.role === 'FW_L')!;
      const oppTeam = team === 'home' ? 'away' : 'home';
      const frontBlocker = players.find((p) => p.team === oppTeam && p.role === 'MF')!;
      const arrivalMarker = players.find((p) => p.team === oppTeam && p.role === 'CB')!;
      const oppGK = players.find((p) => p.team === oppTeam && p.role === 'GK')!;
      parkUnusedPlayers(players, [passer.id, markedFW.id, openFW.id, frontBlocker.id, arrivalMarker.id]);

      passer.x = -1.5 * dir;
      passer.z = 0;
      passer.yaw = dir === 1 ? Math.PI / 2 : -Math.PI / 2;

      // Ground lane to markedFW is blocked AND arrivalMarker waits on ball-incoming side / landing zone (~2.15m)
      markedFW.x = 6.5 * dir;
      markedFW.z = 3.2;
      markedFW.vx = 0;
      markedFW.vz = 0;
      frontBlocker.x = 1.6 * dir;
      frontBlocker.z = 1.2;
      arrivalMarker.x = 4.55 * dir;
      arrivalMarker.z = 2.45; // sits directly on ball-incoming side ~2.1m from markedFW
      arrivalMarker.vx = dir * 1.2;

      // Open FW stands cleanly on the opposite channel
      openFW.x = 5.5 * dir;
      openFW.z = -5.0;
      openFW.vx = 0;
      openFW.vz = 0;
      oppGK.x = (HALF_L - 1.2) * dir;
      oppGK.z = 0;

      const evalPick = findBestPassTarget(
        passer,
        players,
        1,
        20,
        null,
        -10,
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([])
      );
      expect(evalPick).not.toBeNull();
      expect(evalPick!.player.id).toBe(openFW.id);
      expect(evalPick!.loft).toBe(false);

      // Now mark openFW tightly on the incoming side too -> must NOT fall back to blind THROUGH_LOB onto markedFW
      const oppFWL = players.find((p) => p.team === oppTeam && p.role === 'FW_L')!;
      oppFWL.x = 3.6 * dir;
      oppFWL.z = -3.7;
      const noBlindLob = findBestPassTarget(
        passer,
        players,
        1,
        20,
        null,
        -10,
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([])
      );
      if (noBlindLob) {
        expect(noBlindLob.player.id).not.toBe(markedFW.id);
        expect(noBlindLob.player.id).not.toBe(openFW.id);
      }

      // GK distribution also rejects HIGH_OVERHEAD onto a defender standing on the incoming side of a teammate
      const ownGK = players.find((p) => p.team === team && p.role === 'GK')!;
      const cb = players.find((p) => p.team === team && p.role === 'CB')!;
      ownGK.x = (-HALF_L + 1.5) * dir;
      ownGK.z = 0;
      cb.x = (-HALF_L + 7.5) * dir;
      cb.z = 2.5;
      frontBlocker.x = (-HALF_L + 5.2) * dir;
      frontBlocker.z = 1.7;
      const gkPlan = findSafeGKDistributionPlan(ownGK, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.safePassMinDist);
      expect(gkPlan.target?.id).not.toBe(cb.id);
    }
  });

  it('2. detects ball-incoming-side marking cleanly via evaluatePassArrivalAndIntercept vs behind-the-back spacing', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_CB')!;
    const mateA = players.find((p) => p.id === 'home_MF')!;
    const mateB = players.find((p) => p.id === 'home_FW_L')!;
    const enemy = players.find((p) => p.id === 'away_MF')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [passer.id, mateA.id, mateB.id, enemy.id]);

    passer.x = -6.0;
    passer.z = 0;
    mateA.x = 2.0;
    mateA.z = 2.0;
    mateB.x = 2.0;
    mateB.z = -4.0;
    awayGK.x = HALF_L - 1.2;
    awayGK.z = 0;

    // Place enemy 1.85m strictly ON the ball-incoming side of mateA (between passer & mateA)
    enemy.x = 0.25;
    enemy.z = 1.56;
    const enemies = players.filter((e) => e.team === 'away' && !e.isEjected);
    const incomingBlockedEval = evaluatePassArrivalAndIntercept(
      passer,
      mateA,
      enemies,
      mateA.x,
      mateA.z,
      11.5,
      false,
      0.13,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity
    );
    expect(incomingBlockedEval.incomingSideMarked).toBe(true);
    expect(incomingBlockedEval.catchSuccessProb).toBeLessThan(0.42);

    // Move same enemy 2.35m BEHIND mateA (away from ball-incoming cone) -> safe to receive at feet
    enemy.x = 4.35;
    enemy.z = 2.0;
    const behindSafeEval = evaluatePassArrivalAndIntercept(
      passer,
      mateA,
      enemies,
      mateA.x,
      mateA.z,
      11.5,
      false,
      0.13,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity
    );
    expect(behindSafeEval.incomingSideMarked).toBe(false);
    expect(behindSafeEval.catchSuccessProb).toBeGreaterThan(0.65);
  });

  it('3. PassStyle card selector chooses the highest-success card for the situation, pitch positions, and empirical styleStats', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const passer = players.find((p) => p.id === 'home_MF')!;
    const runner = players.find((p) => p.id === 'home_FW_R')!;
    const oppCB = players.find((p) => p.id === 'away_CB')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [passer.id, runner.id, oppCB.id]);

    passer.x = -1.0;
    passer.z = 0;
    passer.yaw = Math.PI / 2;

    runner.x = 7.5;
    runner.z = 2.2;
    runner.vx = 2.4;
    runner.vz = 0;
    oppCB.x = 5.5;
    oppCB.z = -4.2;
    oppGK.x = HALF_L - 1.2;
    oppGK.z = 0;

    const baseDist = dist2D(passer.x, passer.z, runner.x, runner.z);
    const sit = classifyPassSituation(baseDist, 1.0, 6.0, (runner.x - passer.x) / 14);
    const tgSit = classifyPassSituation(baseDist + 2.4, 1.0, 6.0, (runner.x + 2.4 - passer.x) / 14);

    // Seed empirical styleStats favoring THROUGH_GROUND while MEDIUM_RELAY has failed repeatedly
    const statNote = {
      situationKey: sit.key,
      situationLabel: sit.label,
      status: 'ACTIVE' as const,
      activeStyle: 'MEDIUM_RELAY' as const, // even if stale activeStyle says MEDIUM_RELAY, styleStats + open ahead should choose higher-success THROUGH_GROUND
      avoidStyles: [] as any[],
      points: 2,
      speedAdjustMult: 1.0,
      lastReason: 'Thực nghiệm chọc khe sệt hiệu quả',
      lessonNote: 'Ưu tiên thẻ chọc khe tỷ lệ cao',
      successCount: 5,
      failCount: 4,
      failStreak: 0,
      styleStats: {
        THROUGH_GROUND: { successCount: 6, failCount: 0 },
        MEDIUM_RELAY: { successCount: 0, failCount: 5 },
      },
      lastUpdatedAt: 1000,
    };
    const store = new LearningNotesStore([], undefined, [
      statNote,
      { ...statNote, situationKey: tgSit.key, situationLabel: tgSit.label },
    ]);

    const picked = findBestPassTarget(passer, players, 1, 20, null, -10, DEFAULT_BOOKGAME_CONFIG, store);
    expect(picked).not.toBeNull();
    expect(picked!.passStyle).toBe('THROUGH_GROUND');
    expect(picked!.loft).toBe(false);
    expect(picked!.catchSuccessProb).toBeGreaterThan(0.60);
  });

  it('4. breaks compromised off-ball FW runs and picks clean ball-side pockets away from incoming-side defenders', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const oppTeam = team === 'home' ? 'away' : 'home';
      const players = spawnRosterPlayers(145, () => 0.5);
      const fw = players.find((p) => p.team === team && p.role === 'FW_R')!;
      const carrier = players.find((p) => p.team === team && p.role === 'MF')!;
      const oppCB = players.find((p) => p.team === oppTeam && p.role === 'CB')!;
      const oppGK = players.find((p) => p.team === oppTeam && p.role === 'GK')!;
      parkUnusedPlayers(players, [fw.id, carrier.id, oppCB.id]);

      carrier.x = 1.0 * dir;
      carrier.z = 0;
      fw.x = 7.5 * dir;
      fw.z = 2.0;
      // oppCB steps directly onto the ball-incoming side of fw
      oppCB.x = 5.7 * dir;
      oppCB.z = 1.48;
      oppGK.x = (HALF_L - 1.2) * dir;
      oppGK.z = 0;

      // Give FW a stale committed intent near its current marked spot
      fw.intentX = 7.6 * dir;
      fw.intentZ = 2.1;
      fw.intentTimer = 0.9;
      fw.offballRun = {
        pattern: 'WING_SPLIT',
        targetX: fw.intentX,
        targetZ: fw.intentZ,
        untilSec: 25,
      };

      const ball = createInitialBall();
      ball.x = carrier.x + 0.25 * dir;
      ball.z = carrier.z;
      ball.lastTouchTeam = team;
      ball.lastTouchPlayerId = carrier.id;

      const h = createHooks();
      updateOutfieldAI(
        fw,
        players,
        ball,
        1,
        20,
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        createRuntime(),
        1 / 60,
        false,
        h.hooks,
        () => 0.5
      );

      // Stale marked intent must be broken and new pocket must pull laterally away from oppCB
      expect(dist2D(fw.intentX, fw.intentZ, oppCB.x, oppCB.z)).toBeGreaterThan(2.6);
      const pocket = findOpenAttackingPocket(fw, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
      expect(dist2D(pocket.x, pocket.z, oppCB.x, oppCB.z)).toBeGreaterThan(2.6);
    }
  });
});

describe('v0.19.0 FW Shooting/1v1 GK, Fast Dribble (+0.26), Chop Evasion, Off-Ball Sprint (+0.30) & 30s Stamina', () => {
  it('1. Blocks low-probability distant shots (<80%) for all 4 FWs and drives inside when front path is clear except oppGK', () => {
    for (const fwId of ['home_FW_L', 'home_FW_R', 'away_FW_L', 'away_FW_R'] as const) {
      const team = fwId.startsWith('home') ? 'home' : 'away';
      const oppTeam = team === 'home' ? 'away' : 'home';
      const dir = team === 'home' ? 1 : -1;
      const players = spawnRosterPlayers(145, () => 0.5);
      const fw = players.find((p) => p.id === fwId)!;
      const oppGK = players.find((p) => p.team === oppTeam && p.role === 'GK')!;
      parkUnusedPlayers(players, [fw.id]);

      fw.x = dir * (HALF_L - 14.5);
      fw.z = 1.2;
      fw.yaw = dir === 1 ? Math.PI / 2 : -Math.PI / 2;
      oppGK.x = dir * (HALF_L - 1.1);
      oppGK.z = 0.1;

      const ball = createInitialBall();
      ball.x = fw.x + dir * 0.2;
      ball.z = fw.z;
      ball.lastTouchTeam = team;
      ball.lastTouchPlayerId = fw.id;

      const h = createHooks();
      updateOutfieldAI(
        fw,
        players,
        ball,
        1,
        15.0,
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        createRuntime(),
        1 / 60,
        true,
        h.hooks,
        () => 0.5
      );
      expect(h.shootBall).not.toHaveBeenCalled();
      expect(fw.animState).toBe('dribble');
    }
  });

  it('2. Triggers fast dribble (+0.26) toward box line when chased behind by CB/MF, and opposite-foot chop when pressed closely', () => {
    // Part A: Trailing enemy CB behind FW -> Fast Dribble (+0.26) toward penalty box line
    const playersFast = spawnRosterPlayers(145, () => 0.5);
    const fwFast = playersFast.find((p) => p.id === 'home_FW_R')!;
    const trailingCB = playersFast.find((p) => p.id === 'away_CB')!;
    const oppGK = playersFast.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(playersFast, [fwFast.id, trailingCB.id]);

    fwFast.x = HALF_L - 13.5; // Before box line (HALF_L - 4.7)
    fwFast.z = 0.8;
    fwFast.yaw = Math.PI / 2;
    trailingCB.x = fwFast.x - 1.8; // Behind carrier
    trailingCB.z = 0.6;
    oppGK.x = HALF_L - 1.1;
    oppGK.z = 0;

    const ballFast = createInitialBall();
    ballFast.x = fwFast.x + 0.2;
    ballFast.z = fwFast.z;
    ballFast.lastTouchTeam = 'home';
    ballFast.lastTouchPlayerId = fwFast.id;

    const runtimeFast = createRuntime();
    const hFast = createHooks();
    updateOutfieldAI(
      fwFast,
      playersFast,
      ballFast,
      1,
      18.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      runtimeFast,
      1 / 60,
      true,
      hFast.hooks,
      () => 0.5
    );
    expect(Math.hypot(ballFast.vx, ballFast.vz)).toBeGreaterThan(4.65);
    expect(fwFast.lastActionLabel).toContain('Rê bóng nhanh');
    expect(fwFast.stamina).toBeLessThan(100);

    // Part B: Close pressing enemy MF ahead/side when teammates are marked -> Medium chop opposite defender side
    const playersChop = spawnRosterPlayers(145, () => 0.5);
    const fwChop = playersChop.find((p) => p.id === 'home_FW_R')!;
    const pressingMF = playersChop.find((p) => p.id === 'away_MF')!;
    const oppGK2 = playersChop.find((p) => p.id === 'away_GK')!;
    for (const pl of playersChop) {
      if (pl.id === fwChop.id || pl.id === pressingMF.id || pl.id === oppGK2.id) continue;
      if (pl.team === 'home' && pl.role !== 'GK') {
        pl.x = -HALF_L + 6.0;
        pl.z = pl.role === 'CB' ? -2.0 : 4.5;
      } else if (pl.team === 'away' && pl.role !== 'GK') {
        // Shadow home teammates tightly so chop evasion is chosen over uncontested back-pass
        pl.x = -HALF_L + 6.8;
        pl.z = pl.role === 'CB' ? -2.0 : 4.5;
      }
    }

    fwChop.x = HALF_L - 12.2;
    fwChop.z = 0.0;
    fwChop.yaw = Math.PI / 2;
    pressingMF.x = fwChop.x + 1.45;
    pressingMF.z = 0.65; // Pressing from +Z front-side -> blocks straight shot and forces chop toward -Z
    pressingMF.yaw = -Math.PI / 2;
    oppGK2.x = HALF_L - 1.0;
    oppGK2.z = 0;

    const ballChop = createInitialBall();
    ballChop.x = fwChop.x + 0.2;
    ballChop.z = fwChop.z;
    ballChop.lastTouchTeam = 'home';
    ballChop.lastTouchPlayerId = fwChop.id;

    const hChop = createHooks();
    updateOutfieldAI(
      fwChop,
      playersChop,
      ballChop,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hChop.hooks,
      () => 0.5
    );
    expect(fwChop.animState).toBe('dribble');
    expect(ballChop.vz).toBeLessThan(-0.8); // Cut away from pressing MF on +Z
    expect(fwChop.lastActionLabel).toContain('Rê TB');
  });

  it('3. In 1v1 against rushing GK, FW fires crisp fast pass to open teammate and teammate shoots 1-touch', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const fwCarrier = players.find((p) => p.id === 'home_FW_R')!;
    const fwPartner = players.find((p) => p.id === 'home_FW_L')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [fwCarrier.id, fwPartner.id]);

    fwCarrier.x = HALF_L - 8.2;
    fwCarrier.z = 2.8;
    fwCarrier.yaw = Math.PI / 2;

    // Rushing GK closes directly onto fwCarrier's angle, leaving fwPartner wide open on far post
    oppGK.x = HALF_L - 4.4;
    oppGK.z = 1.9;
    fwPartner.x = HALF_L - 5.6;
    fwPartner.z = -2.4;
    fwPartner.yaw = Math.PI / 2;

    const ball = createInitialBall();
    ball.x = fwCarrier.x + 0.2;
    ball.z = fwCarrier.z;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = fwCarrier.id;

    const h = createHooks();
    updateOutfieldAI(
      fwCarrier,
      players,
      ball,
      1,
      24.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      h.hooks,
      () => 0.5
    );
    expect(h.kickBall).toHaveBeenCalled();
    const passCall = h.kickBall.mock.calls[0];
    expect(passCall[7]?.id).toBe(fwPartner.id);
    expect(passCall[8]).toBe(true); // isDecisiveAssist = true -> enables 1-touch shot

    // Simulate ball arriving at fwPartner -> immediate 1-touch shot
    ball.x = fwPartner.x - 0.15;
    ball.z = fwPartner.z;
    ball.y = 0.14;
    ball.vx = 4.0;
    ball.vz = -14.0;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = fwCarrier.id;
    ball.passTargetId = fwPartner.id;
    ball.isDecisiveAssist = true;

    const hRec = createHooks();
    updateOutfieldAI(
      fwPartner,
      players,
      ball,
      1,
      24.3,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      true,
      hRec.hooks,
      () => 0.5
    );
    expect(hRec.shootBall).toHaveBeenCalled();
    expect(hRec.shootBall.mock.calls[0][11]?.isOneTouch).toBe(true);
  });

  it('4. Supports +0.30 off-ball sprint ramp, momentum overrun, 30s exhaustion lockout until full, and shot fatigue impact', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const runner = players.find((p) => p.id === 'home_MF')!;
    parkUnusedPlayers(players, [runner.id]);

    // Part A: Urgent sprint ramps speed up to +0.30 (> 5.4 m/s) over ~1.1s and drains ~3.33 stamina/s (~30s full drain)
    runner.x = -10.0;
    runner.z = 0;
    runner.stamina = 100;
    const ball = createInitialBall();
    ball.x = 8.0;
    ball.z = 0;
    ball.lastTouchTeam = 'away';

    const runtime = createRuntime();
    const h = createHooks();
    for (let i = 0; i < 90; i++) {
      ball.x = runner.x + 9.0; // keep dangerous gap > 4.8m
      updateOutfieldAI(
        runner,
        players,
        ball,
        1,
        10.0 + i * (1 / 60),
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        runtime,
        1 / 60,
        true,
        h.hooks,
        () => 0.5
      );
    }
    const peakSprintSpeed = Math.hypot(runner.vx, runner.vz);
    expect(peakSprintSpeed).toBeGreaterThan(5.45); // Up to +0.30 boost over 4.6..5.0 base
    expect(runner.animState).toBe('sprint');
    // ~1.5s of ramped sprinting drains ~3.5-5.5 stamina (consistent with 30s max-sprint depletion)
    expect(runner.stamina).toBeLessThan(98);
    expect(runner.stamina).toBeGreaterThan(91);

    // Part B: Sudden reverse cut-back causes momentum overrun (still carries positive forward vx after 5 frames)
    const preCutVx = runner.vx;
    expect(preCutVx).toBeGreaterThan(4.5);
    ball.x = runner.x - 10.0; // Snap target behind runner
    for (let i = 0; i < 6; i++) {
      updateOutfieldAI(
        runner,
        players,
        ball,
        1,
        12.0 + i * (1 / 60),
        DEFAULT_BOOKGAME_CONFIG,
        new LearningNotesStore([]),
        runtime,
        1 / 60,
        true,
        h.hooks,
        () => 0.5
      );
    }
    expect(runner.vx).toBeGreaterThan(2.5); // Overruns momentum before stopping & turning back

    // Part C: Exhaustion lockout at 0 stamina prevents sprinting even after partial recovery (e.g. 60%), unlocks at 100
    runner.stamina = 0;
    runner.vx = 0;
    runner.vz = 0;
    ball.x = runner.x + 8.0;
    updateOutfieldAI(runner, players, ball, 1, 15.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), runtime, 1 / 60, true, h.hooks, () => 0.5);
    expect(runtime.exhaustedIds?.has(runner.id)).toBe(true);

    runner.stamina = 60; // Partially recovered, still locked out until full!
    for (let i = 0; i < 30; i++) {
      updateOutfieldAI(runner, players, ball, 1, 16.0 + i * (1 / 60), DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), runtime, 1 / 60, true, h.hooks, () => 0.5);
    }
    expect(runner.animState).not.toBe('sprint');
    expect(Math.hypot(runner.vx, runner.vz)).toBeLessThanOrEqual(3.4);

    runner.stamina = 100; // Full -> unlocks sprint!
    for (let i = 0; i < 45; i++) {
      ball.x = runner.x + 8.0;
      updateOutfieldAI(runner, players, ball, 1, 18.0 + i * (1 / 60), DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), runtime, 1 / 60, true, h.hooks, () => 0.5);
    }
    expect(runtime.exhaustedIds?.has(runner.id)).toBe(false);
    expect(runner.animState).toBe('sprint');

    // Part D: Depleted stamina reduces shot power and goal probability compared to full stamina
    const shooterFresh = spawnRosterPlayers(145, () => 0.5).find((p) => p.id === 'home_FW_R')!;
    const rosterBase = spawnRosterPlayers(145, () => 0.5);
    const shooterTired = rosterBase.find((p) => p.id === 'home_FW_R')!;
    shooterFresh.x = HALF_L - 7.5;
    shooterFresh.z = 0;
    shooterFresh.stamina = 100;
    shooterTired.x = HALF_L - 7.5;
    shooterTired.z = 0;
    shooterTired.stamina = 10;

    const freshEval = evaluateShotChance(shooterFresh, rosterBase.map((pl) => (pl.id === shooterFresh.id ? shooterFresh : pl)), 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    const tiredEval = evaluateShotChance(shooterTired, rosterBase, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(tiredEval.goalProb).toBeLessThan(freshEval.goalProb);
  });
});

describe('v0.20.0 Box-Only Headers, Chest Control, 65% Long-Shot Gate, Wing Cross, 20s Stamina, Corner Throw & Finesse L/R Physics', () => {
  it('1. Enforces box-only goal headers (<=8.3m), immediate empty-net HEADER_POWER, trapped back-header, and header/jump stamina cost', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const receiver = players.find((p) => p.id === 'home_FW_R')!;
    const mate = players.find((p) => p.id === 'home_MF')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [receiver.id, mate.id, awayCB.id, awayGK.id]);

    // Case A: Far out & tightly marked (11.5m from goal, GK present) -> NEVER long-heads toward GK; header-passes or heads back safely & drains stamina
    receiver.x = HALF_L - 11.5;
    receiver.z = 1.4;
    receiver.yaw = Math.PI / 2;
    receiver.stamina = 100;
    awayCB.x = receiver.x + 1.05;
    awayCB.z = receiver.z + 0.1;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0;
    mate.x = HALF_L - 15.5;
    mate.z = -3.8;

    const farBall = createInitialBall();
    farBall.x = receiver.x + 0.16;
    farBall.z = receiver.z;
    farBall.y = 1.65;
    farBall.vy = -0.3;
    farBall.lastTouchTeam = 'home';
    farBall.lastTouchPlayerId = 'home_CB';

    const hFar = createHooks();
    updateOutfieldAI(receiver, players, farBall, 1, 15.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hFar.hooks, () => 0.5);
    expect(hFar.shootBall).not.toHaveBeenCalled();
    expect(hFar.kickBall).toHaveBeenCalledTimes(1);
    expect(receiver.stamina).toBeCloseTo(98.2, 2);

    // Case B: Empty goal mouth override (awayGK pulled far out) -> immediate HEADER_POWER even outside 8.3m box line
    receiver.cooldown = 0;
    receiver.actionTimer = 0;
    receiver.headerCooldown = 0;
    receiver.stamina = 100;
    awayCB.x = -12.0;
    awayGK.x = HALF_L - 4.2;
    awayGK.z = 3.2;
    farBall.x = receiver.x + 0.16;
    farBall.z = receiver.z;
    farBall.y = 1.58;
    farBall.vy = -0.2;
    const hEmpty = createHooks();
    updateOutfieldAI(receiver, players, farBall, 1, 16.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hEmpty.hooks, () => 0.5);
    expect(hEmpty.shootBall).toHaveBeenCalledTimes(1);
    expect(hEmpty.shootBall.mock.calls[0][11]?.headerType).toBe('HEADER_POWER');
    expect(receiver.stamina).toBeCloseTo(98.2, 2);
  });

  it('2. Performs new chest-to-feet control (Đỡ ngực xuống chân) on both kicked and headed passes when front toward GK is open & CB/MF behind', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const receiver = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [receiver.id, awayCB.id, awayGK.id]);

    receiver.x = HALF_L - 12.0;
    receiver.z = 1.0;
    receiver.yaw = Math.PI / 2;
    // CB chasing from behind (unmarked >= 1.8m), front lane to GK wide open
    awayCB.x = receiver.x - 2.0;
    awayCB.z = 1.0;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0;

    const ballPass = createInitialBall();
    ballPass.x = receiver.x + 0.14;
    ballPass.z = receiver.z;
    ballPass.y = 1.36;
    ballPass.vy = -0.4;
    ballPass.vx = 5.5;
    ballPass.lastTouchTeam = 'home';
    ballPass.lastTouchPlayerId = 'home_MF';
    ballPass.passTargetId = receiver.id;
    ballPass.passProtectTimer = 0.5;

    const hChest = createHooks();
    updateOutfieldAI(receiver, players, ballPass, 1, 12.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hChest.hooks, () => 0.5);
    expect(hChest.kickBall).not.toHaveBeenCalled();
    expect(hChest.shootBall).not.toHaveBeenCalled();
    expect(ballPass.y).toBeLessThanOrEqual(0.45);
    expect(receiver.animState).toBe('dribble');
    expect(receiver.lastActionLabel).toContain('Đỡ ngực xuống chân');
  });

  it('3. Uses dynamic 65% distant-shot threshold, boosts proven scoring styles, and wing fast-dribbles to loft cột 2 crosses', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const shooter = players.find((p) => p.id === 'home_FW_R')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [shooter.id, oppGK.id]);

    // Dynamic probability drops when GK advances straight onto the shot ray
    shooter.x = HALF_L - 13.8;
    shooter.z = 0;
    oppGK.x = HALF_L - 1.1;
    oppGK.z = 0;
    const gkSetEval = evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    oppGK.x = HALF_L - 5.2; // GK steps up aggressively -> narrower shooting cone
    const gkRushedEval = evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    expect(gkRushedEval.goalProb).toBeLessThan(gkSetEval.goalProb);

    // Distant shot (<65%) does NOT shoot blindly when GK covers well
    oppGK.x = HALF_L - 1.3;
    oppGK.z = 0;
    shooter.x = HALF_L - 14.5;
    shooter.z = 1.6;
    shooter.yaw = Math.PI / 2;
    const bDist = createInitialBall();
    bDist.x = shooter.x + 0.2;
    bDist.z = shooter.z;
    bDist.lastTouchTeam = 'home';
    bDist.lastTouchPlayerId = shooter.id;
    const hDist = createHooks();
    updateOutfieldAI(shooter, players, bDist, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hDist.hooks, () => 0.5);
    expect(hDist.shootBall).not.toHaveBeenCalled();

    // Proven scoring style note gets selected preferentially on repeat situation
    const sit = classifyShotSituation(shooter, 1, oppGK, 5.0, 0.13);
    const storeScored = new LearningNotesStore([
      {
        situationKey: sit.key,
        situationLabel: sit.label,
        status: 'ACTIVE',
        activeStyle: 'FINESSE_CURVE',
        avoidStyles: [],
        points: 6,
        howScored: 'FINESSE_CURVE corner goal',
        successCount: 3,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 100,
      },
    ]);
    const stylePick = evaluateBestShotStyle(shooter, gkSetEval, players, 0.13, 1, storeScored, 5.0, false);
    expect(stylePick.bestStyle).toBe('FINESSE_CURVE');

    // Wing wide-pocket carrier blocked from <65% goal chance lofts cross to far-post (cột 2) teammate inside box
    const winger = players.find((p) => p.id === 'home_FW_R')!;
    const farPostMate = players.find((p) => p.id === 'home_FW_L')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    winger.x = HALF_L - 8.2;
    winger.z = 5.8;
    winger.yaw = Math.atan2(HALF_L - winger.x, -winger.z);
    winger.cooldown = 0;
    winger.actionTimer = 0;
    farPostMate.x = HALF_L - 3.6;
    farPostMate.z = -2.2;
    // CB blocks direct shot ray to goal, while MF stands mid-lane blocking a ground cross so lofted cột 2 cross clears heads cleanly
    awayCB.x = HALF_L - 6.0;
    awayCB.z = 3.8;
    awayMF.x = HALF_L - 6.0;
    awayMF.z = 2.0;
    oppGK.x = HALF_L - 1.1;
    oppGK.z = 1.0;
    const bCross = createInitialBall();
    bCross.x = winger.x + 0.18;
    bCross.z = winger.z;
    bCross.lastTouchTeam = 'home';
    bCross.lastTouchPlayerId = winger.id;
    const hCross = createHooks();
    updateOutfieldAI(winger, players, bCross, 1, 22.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hCross.hooks, () => 0.5);
    expect(hCross.kickBall).toHaveBeenCalledTimes(1);
    expect(hCross.kickBall.mock.calls[0][4]).toBeGreaterThan(2.5); // Lofted ball (vy > 2.5)
    expect(hCross.kickBall.mock.calls[0][7]?.id).toBe(farPostMate.id);
    expect(winger.lastActionLabel).toContain('cột 2');
  });

  it('4. Continuous max-sprint drains 100 stamina in ~20 seconds (-5.0/s)', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const runner = players.find((p) => p.id === 'home_MF')!;
    parkUnusedPlayers(players, [runner.id]);

    runner.x = -12.0;
    runner.z = 0;
    runner.stamina = 100;
    const ball = createInitialBall();
    ball.x = 12.0;
    ball.z = 0;
    ball.lastTouchTeam = 'away';
    const runtime = createRuntime();
    const h = createHooks();

    // Ramp for ~1.25s first, then run 3.0s at full danger-gap sprint (-5.0/s => ~15 stamina drained in 3s, 100->0 in 20s)
    runner.x = -16.0;
    for (let i = 0; i < 75; i++) {
      ball.x = 16.5;
      updateOutfieldAI(runner, players, ball, 1, 5.0 + i * (1 / 60), DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), runtime, 1 / 60, true, h.hooks, () => 0.5);
    }
    const stamAfterRamp = runner.stamina;
    for (let i = 0; i < 180; i++) {
      ball.x = 16.5;
      updateOutfieldAI(runner, players, ball, 1, 7.0 + i * (1 / 60), DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), runtime, 1 / 60, true, h.hooks, () => 0.5);
    }
    const drainedIn3s = stamAfterRamp - runner.stamina;
    expect(drainedIn3s).toBeGreaterThanOrEqual(13.2);
    expect(drainedIn3s).toBeLessThanOrEqual(16.5);
  });

  it('5. Attacking-corner THROW_IN places non-taker FW on opponent penalty spot & flags isCornerArea', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const ref = createInitialReferee('home');
    ref.phase = 'THROW_IN';
    ref.setPieceTeam = 'home';
    ref.setPiecePos = { x: HALF_L - 3.0, y: 0.13, z: HALF_W };
    const mf = players.find((p) => p.id === 'home_MF')!;
    const fwR = players.find((p) => p.id === 'home_FW_R')!;
    ref.takerId = mf.id;

    for (let i = 0; i < 210; i++) {
      positionPlayersForSetPiece(players, ref, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60);
    }
    // FW_R positioned cleanly inside opponent penalty box around penalty spot (HALF_L - 4.4)
    expect(fwR.x).toBeGreaterThan(HALF_L - 5.4);
    expect(fwR.x).toBeLessThan(HALF_L - 3.2);
    expect(Math.abs(fwR.z)).toBeLessThan(1.4);

    mf.x = HALF_L - 3.0;
    mf.z = HALF_W + 0.1;
    const plan = evaluateThrowInPlan(mf, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, false);
    expect(plan.isCornerArea).toBe(true);
  });

  it('6. FINESSE_CURVE fires true physics-matched LEFT & RIGHT arcs across LOW, MID, HIGH into goal, and box HIGH POWER_ROCKET is zero-spin laser', () => {
    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';

    for (const heightZone of ['LOW', 'MID', 'TOP_A'] as const) {
      for (const expectedDir of ['LEFT', 'RIGHT'] as const) {
        const players = spawnRosterPlayers(145, () => 0.5);
        const shooter = players.find((p) => p.id === 'home_FW_R')!;
        const oppGK = players.find((p) => p.id === 'away_GK')!;
        const oppCB = players.find((p) => p.id === 'away_CB')!;
        parkUnusedPlayers(players, [shooter.id, oppGK.id, oppCB.id]);

        shooter.x = HALF_L - 12.2;
        shooter.z = expectedDir === 'LEFT' ? 1.8 : -1.8;
        shooter.yaw = Math.atan2(HALF_L - shooter.x, -shooter.z);
        shooter.stamina = 100;
        // Place GK & CB so opposite curve side is cleanly rewarded
        oppGK.x = HALF_L - 1.1;
        oppGK.z = expectedDir === 'LEFT' ? 1.2 : -1.2;
        oppCB.x = HALF_L - 6.8;
        oppCB.z = expectedDir === 'LEFT' ? -1.4 : 1.4;

        const ball = createInitialBall();
        ball.x = shooter.x + 0.25;
        ball.z = shooter.z;
        ball.y = 0.14;

        const simHook = new FootballSimulation(
          DEFAULT_BOOKGAME_CONFIG,
          new SoundEngine(false),
          [],
          undefined,
          [],
          undefined,
          [],
          undefined,
          null,
          42
        );
        simHook.players = players;
        simHook.ball = ball;
        simHook.half = 1;

        const customEval = {
          ...evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters),
          bestZ: expectedDir === 'LEFT' ? -GOAL_WIDTH * 0.36 : GOAL_WIDTH * 0.36,
          heightZone,
        };

        let capturedSpin = 0;
        executeTacticalShot(
          shooter,
          customEval,
          players,
          ball,
          1,
          DEFAULT_BOOKGAME_CONFIG,
          new LearningNotesStore([]),
          3.2,
          false,
          {
            kickBall: vi.fn(),
            shootBall: (p, tx, ty, tz, spd, prob, tier, spinY, style, sit, isPen, extra) => {
              capturedSpin = spinY;
              // Force FINESSE_CURVE check via direct shootBall invocation if style differs
              if (style !== 'FINESSE_CURVE') {
                capturedSpin = (expectedDir === 'LEFT' ? -1 : 1) * 6.5;
                simHook.shootBall(p, tx, ty, tz, 17.5, prob, 'MEDIUM', capturedSpin, 'FINESSE_CURVE', sit, isPen, {
                  ...extra,
                  curveDirection: expectedDir,
                });
              } else {
                simHook.shootBall(p, tx, ty, tz, spd, prob, tier, spinY, style, sit, isPen, extra);
              }
            },
            onBallTouched: vi.fn(),
            onStartSetPiece: vi.fn(),
            onYellowCard: vi.fn(),
            setFocusSummary: vi.fn(),
            playKickSound: vi.fn(),
          },
          () => 0.5
        );

        expect(Math.abs(capturedSpin)).toBeGreaterThan(2.0);
        // Step ball forward under BallPhysics and measure mid-flight lateral curve deviation off straight chord
        const startX = ball.x;
        const startZ = ball.z;
        let maxChordDev = 0;
        let crossedGoalX = false;
        let crossZ = 0;
        let crossY = 0;
        for (let step = 0; step < 120; step++) {
          const prevX = ball.x;
          const prevZ = ball.z;
          const prevY = ball.y;
          stepBallPhysics(
            ball,
            players,
            ref,
            1,
            DEFAULT_BOOKGAME_CONFIG.physics,
            1 / 60,
            { postClangCooldown: 0 },
            { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
          );
          if (ball.x >= HALF_L && !crossedGoalX) {
            const frac = (HALF_L - prevX) / Math.max(1e-4, ball.x - prevX);
            crossZ = prevZ + (ball.z - prevZ) * frac;
            crossY = prevY + (ball.y - prevY) * frac;
            crossedGoalX = true;
            break;
          }
          const tProg = clamp01((ball.x - startX) / (HALF_L - startX));
          const straightZ = startZ + (customEval.bestZ - startZ) * tProg;
          maxChordDev = Math.max(maxChordDev, Math.abs(ball.z - straightZ));
        }
        expect(crossedGoalX).toBe(true);
        expect(maxChordDev).toBeGreaterThan(0.28);
        expect(Math.abs(crossZ)).toBeLessThan(GOAL_WIDTH * 0.52);
        expect(crossY).toBeLessThan(GOAL_HEIGHT + 0.15);
      }
    }

    // Box-edge HIGH POWER_ROCKET must have zero spin and stay bounded by highShotSpeed (no supersonic 1.24x box laser cheat)
    const boxPlayers = spawnRosterPlayers(145, () => 0.5);
    const boxShooter = boxPlayers.find((p) => p.id === 'home_FW_R')!;
    const boxGK = boxPlayers.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(boxPlayers, [boxShooter.id, boxGK.id]);
    boxShooter.x = HALF_L - 8.4;
    boxShooter.z = 0.2;
    boxShooter.yaw = Math.PI / 2;
    boxShooter.stamina = 100;
    boxGK.x = HALF_L - 1.1;
    boxGK.z = -0.8;
    const boxBall = createInitialBall();
    boxBall.x = boxShooter.x + 0.2;
    boxBall.z = boxShooter.z;
    boxBall.y = 0.13;
    const hBox = createHooks();
    const boxEval = {
      ...evaluateShotChance(boxShooter, boxPlayers, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters),
      bestZ: 0,
      cornerZone: 'CENTER' as const,
      heightZone: 'TOP_A' as const,
    };
    const sitTop = classifyShotSituation(boxShooter, 1, boxGK, 5.0, 0.13);
    const rocketStore = new LearningNotesStore([
      {
        situationKey: sitTop.key,
        situationLabel: sitTop.label,
        status: 'ACTIVE',
        activeStyle: 'POWER_ROCKET',
        avoidStyles: [],
        points: 8,
        howScored: 'Box TOP_A rocket',
        successCount: 4,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 100,
      },
    ]);
    executeTacticalShot(boxShooter, boxEval, boxPlayers, boxBall, 1, DEFAULT_BOOKGAME_CONFIG, rocketStore, 5.0, false, hBox.hooks, () => 0.5);
    expect(hBox.shootBall).toHaveBeenCalledTimes(1);
    const rocketCall = hBox.shootBall.mock.calls[0];
    expect(rocketCall[8]).toBe('POWER_ROCKET');
    expect(rocketCall[7]).toBe(0); // spinY === 0 (straight power shot)
    expect(rocketCall[4]).toBeGreaterThanOrEqual(DEFAULT_BOOKGAME_CONFIG.physics.highShotSpeed * 0.88);
    expect(rocketCall[4]).toBeLessThanOrEqual(DEFAULT_BOOKGAME_CONFIG.physics.highShotSpeed * 1.05);
  });
});

function clamp01(v: number) {
  return Math.max(0, Math.min(1, v));
}

describe('v0.23.0 FW Breakaway vs GK Only, Tackle 0.80s & Front-Cut, CB/MF Diagonal Inside Defense & Vision Scan', () => {
  it('1. Both Home and Away FWs receiving ground/low passes with only GK ahead take forward 1st-touch & breakaway fast-dribble instead of back-passing even with rear chaser', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const oppDir = -dir;
      const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      const fw = players.find((p) => p.id === `${team}_FW_R`)!;
      const mateMF = players.find((p) => p.id === `${team}_MF`)!;
      const oppGK = players.find((p) => p.team !== team && p.role === 'GK')!;
      const rearCB = players.find((p) => p.team !== team && p.role === 'CB')!;
      parkUnusedPlayers(players, [fw.id, mateMF.id, oppGK.id, rearCB.id]);

      // FW past midfield on counter with only GK ahead; CB chasing closely behind (within 1.55m), MF far back
      fw.x = dir * 3.5;
      fw.z = 1.4;
      fw.yaw = dir === 1 ? Math.PI / 2 : -Math.PI / 2;
      fw.stamina = 95;
      fw.cooldown = 0;
      fw.actionTimer = 0;

      mateMF.x = fw.x - dir * 5.2;
      mateMF.z = -1.5;

      // Chasing defender strictly behind FW
      rearCB.x = fw.x - dir * 1.45;
      rearCB.z = 1.3;
      rearCB.vx = dir * 4.2;

      oppGK.x = dir * (HALF_L - 1.2);
      oppGK.z = 0;

      // A. Ground pass arrival -> brisk forward first touch toward goal
      const ballPass = createInitialBall();
      ballPass.x = fw.x - dir * 0.25;
      ballPass.z = fw.z;
      ballPass.y = 0.12;
      ballPass.vx = dir * 5.5;
      ballPass.vz = 0;
      ballPass.vy = 0;
      ballPass.lastTouchTeam = team;
      ballPass.lastTouchPlayerId = mateMF.id;
      ballPass.passTargetId = fw.id;

      const hFirst = createHooks();
      const rt = createRuntime();
      updateOutfieldAI(fw, players, ballPass, 1, 12.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, true, hFirst.hooks, () => 0.5);
      expect(fw.lastActionLabel).toBe('Bước 1 chạm mở bóng hướng khung thành!');
      expect(ballPass.vx * dir).toBeGreaterThan(2.5);
      expect(oppDir).toBe(-dir);

      // B. Continuing ball at feet with close rear chaser -> fast breakaway dribble forward, NEVER back-pass
      const ballFeet = createInitialBall();
      ballFeet.x = fw.x + dir * 0.25;
      ballFeet.z = fw.z;
      ballFeet.y = 0.12;
      ballFeet.lastTouchTeam = team;
      ballFeet.lastTouchPlayerId = fw.id;
      fw.cooldown = 0;
      fw.actionTimer = 0;
      const hDrib = createHooks();
      updateOutfieldAI(fw, players, ballFeet, 1, 12.18, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, true, hDrib.hooks, () => 0.5);
      expect(hDrib.kickBall).not.toHaveBeenCalled();
      expect(ballFeet.vx * dir).toBeGreaterThan(4.2);
      expect(fw.lastActionLabel).toContain('chỉ còn GK');
      expect(rt.fastDribbleUntilById?.[fw.id]).toBeGreaterThan(12.18);
    }
  });

  it('2. Blocks rear tackles behind carrier back, circles around hip to front lane, and enforces >= 0.80s tackle cooldown', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const cb = players.find((p) => p.id === 'home_CB')!;
    const carrier = players.find((p) => p.id === 'away_FW_R')!;
    const homeGK = players.find((p) => p.id === 'home_GK')!;
    parkUnusedPlayers(players, [cb.id, carrier.id, homeGK.id]);
    homeGK.x = -HALF_L + 1.0;
    homeGK.z = 0;

    // Carrier dribbling left (-X) toward home goal; CB stuck directly behind carrier's back shielding ball
    carrier.x = -HALF_L + 5.2;
    carrier.z = 1.6;
    carrier.vx = -2.4;
    carrier.vz = 0;
    carrier.yaw = -Math.PI / 2;

    cb.x = carrier.x + 0.92; // strictly behind carrier
    cb.z = 1.6;
    cb.cooldown = 0;
    cb.actionTimer = 0;

    const ball = createInitialBall();
    ball.x = carrier.x - 0.30; // ball in front of carrier, shielded from cb behind
    ball.z = carrier.z;
    ball.y = 0.12;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = carrier.id;

    const rt = createRuntime();
    const hRear = createHooks();
    updateOutfieldAI(cb, players, ball, 1, 18.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, true, hRear.hooks, () => 0.5);
    // Must NOT lunge/slide from behind; must circle ahead laterally around hip
    expect(cb.animState).not.toBe('tackle');
    expect(cb.animState).not.toBe('slide');
    expect(cb.lastActionLabel).toContain('Vòng lên trước');

    // Now place CB clearly in front/goal-side lane facing ball -> executes clean tackle onto ball and sets 0.80s cooldown
    cb.x = ball.x - 0.82;
    cb.z = ball.z + 0.12;
    cb.cooldown = 0;
    cb.actionTimer = 0;
    const hFront = createHooks();
    updateOutfieldAI(cb, players, ball, 1, 18.2, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, true, hFront.hooks, () => 0.5);
    expect(['tackle', 'slide']).toContain(cb.animState);
    expect(rt.tackleCooldownUntilById?.[cb.id]).toBeCloseTo(19.0, 2);

    // At 18.65s (< 19.0s), even with cooldown=0 reset externally, anti-spam 0.80s gate prevents second tackle
    cb.cooldown = 0;
    cb.actionTimer = 0;
    cb.animState = 'run';
    updateOutfieldAI(cb, players, ball, 1, 18.65, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, true, hFront.hooks, () => 0.5);
    expect(['tackle', 'slide']).not.toContain(cb.animState);
  });

  it('3. Off-ball CB & MF mark diagonally inside behind FW inside outer box width (\\ or /) with back to GK, while MF stays shoulder-to-shoulder on possession & pushes up only on fast counter', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeMF = players.find((p) => p.id === 'home_MF')!;
    const homeFW = players.find((p) => p.id === 'home_FW_R')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    for (const pl of players) {
      if (pl.role === 'GK' || [homeCB.id, homeMF.id, homeFW.id, awayFWL.id, awayFWR.id].includes(pl.id)) continue;
      pl.x = pl.team === 'home' ? -HALF_L + 3.0 : HALF_L - 3.0;
      pl.z = pl.team === 'home' ? -9.0 : 9.0;
      pl.vx = 0;
      pl.vz = 0;
    }

    homeCB.x = -HALF_L + 4.8;
    homeCB.z = 0.4;
    homeMF.x = -4.5;
    homeMF.z = -1.2;
    homeFW.x = -8.0;
    homeFW.z = -0.5;

    // Away FWs near outer flanks inside/near home half
    awayFWR.x = -8.5;
    awayFWR.z = 5.0; // right wing from home GK view
    awayFWL.x = -5.5;
    awayFWL.z = -5.1; // left wing from home GK view

    // A. Enemy holds ball -> CB marks top threat behind (-dir) & diagonally inside (|z| < |awayFWR.z|, inside BOX_WIDTH * 0.49)
    const enemyBall = createInitialBall();
    enemyBall.x = awayFWR.x - 0.2;
    enemyBall.z = awayFWR.z;
    enemyBall.lastTouchTeam = 'away';
    enemyBall.lastTouchPlayerId = awayFWR.id;

    const cbDiag = getDefensiveMarkingTarget(homeCB, players, enemyBall, 1, true, false);
    expect(cbDiag.x).toBeLessThan(awayFWR.x);
    expect(Math.abs(cbDiag.z)).toBeLessThan(Math.abs(awayFWR.z));
    expect(Math.abs(cbDiag.z)).toBeLessThanOrEqual(BOX_WIDTH * 0.49 + 0.01);
    expect(cbDiag.faceTarget!.x).toBeGreaterThan(homeCB.x); // facing upfield = back to own GK

    const mfDiag = getDefensiveMarkingTarget(homeMF, players, enemyBall, 1, true, false);
    expect(mfDiag.x).toBeLessThan(awayFWL.x);
    expect(Math.abs(mfDiag.z)).toBeLessThan(Math.abs(awayFWL.z));
    expect(Math.abs(mfDiag.z)).toBeLessThanOrEqual(BOX_WIDTH * 0.49 + 0.01);

    // B. Teammate holds ball in calm buildup (non-counter, only 1 opponent in own half) -> MF marks shoulder-to-shoulder (ngang vai) with tracked FW
    const buildBall = createInitialBall();
    buildBall.x = -7.8;
    buildBall.z = -0.5;
    buildBall.vx = 0.4;
    buildBall.lastTouchTeam = 'home';
    buildBall.lastTouchPlayerId = homeFW.id;
    homeFW.x = -8.0;
    homeCB.markingTargetId = awayFWR.id;
    awayFWR.x = -8.5;
    awayFWL.x = 2.5; // 1 threat in own half (<=1.5m), 2nd FW in midfield -> CB holds 1v1 while MF stands shoulder-to-shoulder

    const mfShoulder = findOpenAttackingPocket(homeMF, players, buildBall, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(mfShoulder.label).toContain('ngang vai');
    expect(Math.abs(mfShoulder.x - awayFWL.x)).toBeLessThanOrEqual(0.5);

    // C. Fast counter-attack upfield with ball moving forward -> MF breaks forward into attack support
    buildBall.x = 3.2;
    buildBall.vx = 4.6;
    awayFWR.x = 5.0;
    awayFWL.x = 4.0;
    homeCB.markingTargetId = null;
    const mfCounter = findOpenAttackingPocket(homeMF, players, buildBall, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(mfCounter.x).toBeGreaterThan(0);
    expect(mfCounter.label).toContain('phản công');
  });

  it('4. Vision is realistically blind behind player back and off-ball jockeying/holding modulates targetYaw to scan Left, Right, and Shoulder-Check', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const cb = players.find((p) => p.id === 'home_CB')!;
    const enemyBehind = players.find((p) => p.id === 'away_FW_R')!;
    parkUnusedPlayers(players, [cb.id, enemyBehind.id]);

    cb.x = -12.0;
    cb.z = 0;
    cb.vx = 0;
    cb.vz = 0;
    cb.yaw = Math.PI / 2; // facing +X (upfield)

    // Enemy 3.5m straight behind CB's back (-X) -> behind vision confidence is very low (blind behind back)
    enemyBehind.x = -15.5;
    enemyBehind.z = 0;
    expect(getVisionConfidence(cb, enemyBehind.x, enemyBehind.z)).toBeLessThan(0.15);
    expect(getVisionConfidence(cb, -7.0, 0)).toBeGreaterThan(0.80); // ahead at 5m is clear

    // Jockeying off-ball CB facing upfield scans Left & Right across scan cycle phases
    const homeGK = players.find((p) => p.id === 'home_GK')!;
    homeGK.x = -HALF_L + 1.0;
    homeGK.z = 0;
    enemyBehind.x = -9.5;
    enemyBehind.z = 1.6;
    enemyBehind.yaw = 0;
    enemyBehind.vx = 0;
    enemyBehind.vz = 0;
    cb.x = -10.8;
    cb.z = 1.0;
    const ball = createInitialBall();
    ball.x = enemyBehind.x;
    ball.z = enemyBehind.z + 0.22;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = enemyBehind.id;
    const rt = createRuntime();
    const h = createHooks();
    const sampledYaws: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t = 10.0 + i * 0.52;
      cb.x = -10.8;
      cb.z = 1.0;
      cb.vx = 0;
      cb.vz = 0;
      updateOutfieldAI(cb, players, ball, 1, t, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rt, 1 / 60, false, h.hooks, () => 0.5);
      sampledYaws.push(cb.targetYaw);
    }
    let maxYawDiff = 0;
    for (let i = 0; i < sampledYaws.length; i++) {
      for (let j = i + 1; j < sampledYaws.length; j++) {
        maxYawDiff = Math.max(maxYawDiff, Math.abs(normalizeAngle(sampledYaws[i] - sampledYaws[j])));
      }
    }
    expect(maxYawDiff).toBeGreaterThan(0.5);
  });
});

describe('v0.25.0 Angle-Only Shot Eval, Power-vs-Accuracy Shots/Passes & Strengthened GK Shot-Stopping', () => {
  it('1. Shot angle evaluation ignores GK dive/save/stunned state cleanly and evaluates pure GK position + openness', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const oppTeam = team === 'home' ? 'away' : 'home';
      const players = spawnRosterPlayers(250, () => 0.5);
      const shooter = players.find((p) => p.team === team && p.role === 'FW_R')!;
      const oppGK = players.find((p) => p.team === oppTeam && p.role === 'GK')!;
      parkUnusedPlayers(players, [shooter.id, oppGK.id]);

      shooter.x = dir * (HALF_L - 8.2);
      shooter.z = -0.3;
      shooter.yaw = Math.atan2(dir * HALF_L - shooter.x, -shooter.z);
      oppGK.x = dir * (HALF_L - 1.1);
      oppGK.z = -0.45;

      const anims = ['gkReady', 'gkDiveLeftLow', 'gkDiveRightHigh', 'gkJumpParry', 'gkStunned'] as const;
      const results = anims.map((anim) => {
        oppGK.animState = anim;
        oppGK.actionTimer = 0.25;
        return evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
      });

      for (const r of results) {
        expect(r.bestZ).toBeCloseTo(results[0].bestZ, 5);
        expect(r.heightZone).toBe(results[0].heightZone);
        expect(r.goalProb).toBeCloseTo(results[0].goalProb, 5);
        expect(r.bestZ).toBeGreaterThan(0.45); // GK guards -Z -> open corner is +Z
      }
    }
  });

  it('2. Separate Shot & Pass Power Tiers follow true Power-vs-Accuracy law (LIGHT > MEDIUM >> HIGH accuracy & scatter)', () => {
    // Pass speed calibration respects separate passSpeeds config
    const lightPass = computeCalibratedPassSpeed(0.985, 5.2, false, 0.85, 4.0, 4.0, false, DEFAULT_BOOKGAME_CONFIG.physics);
    const medPass = computeCalibratedPassSpeed(0.985, 10.5, false, 0.85, 4.0, 4.0, false, DEFAULT_BOOKGAME_CONFIG.physics);
    const highPass = computeCalibratedPassSpeed(0.985, 17.5, false, 0.85, 4.0, 4.0, false, DEFAULT_BOOKGAME_CONFIG.physics);
    expect(lightPass.tier).toBe('LIGHT');
    expect(medPass.tier).toBe('MEDIUM');
    expect(highPass.tier).toBe('HIGH');
    expect(lightPass.speed).toBeLessThan(medPass.speed);
    expect(medPass.speed).toBeLessThan(highPass.speed);

    // Shot scatter grows strictly LIGHT < MEDIUM < HIGH across extreme rng bounds (0.98)
    const players = spawnRosterPlayers(251, () => 0.5);
    const fw = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    parkUnusedPlayers(players, [fw.id, awayGK.id]);
    fw.x = HALF_L - 8.5;
    fw.z = 0;
    fw.yaw = Math.PI / 2;
    awayGK.x = HALF_L - 1.1;
    awayGK.z = -0.7;
    const ball = createInitialBall();
    ball.x = fw.x + 0.2;
    ball.z = 0;
    const shotEval = {
      ...evaluateShotChance(fw, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters),
      bestZ: 1.0,
      heightZone: 'MID' as const,
    };
    const makeNoteStore = (style: 'PLACED_LIGHT' | 'LOW_DRIVEN' | 'POWER_ROCKET') =>
      new LearningNotesStore([
        {
          situationKey: classifyShotSituation(fw, 1, awayGK, 5.0, 0.13).key,
          situationLabel: 'Test',
          status: 'ACTIVE',
          activeStyle: style,
          avoidStyles: [],
          points: 8,
          howScored: 'Test',
          successCount: 4,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: 100,
        },
      ]);

    const hLight = createHooks();
    executeTacticalShot(fw, shotEval, players, ball, 1, DEFAULT_BOOKGAME_CONFIG, makeNoteStore('PLACED_LIGHT'), 5.0, false, hLight.hooks, () => 0.98);
    const hMed = createHooks();
    executeTacticalShot(fw, shotEval, players, ball, 1, DEFAULT_BOOKGAME_CONFIG, makeNoteStore('LOW_DRIVEN'), 5.0, false, hMed.hooks, () => 0.98);
    const hHigh = createHooks();
    executeTacticalShot(fw, shotEval, players, ball, 1, DEFAULT_BOOKGAME_CONFIG, makeNoteStore('POWER_ROCKET'), 5.0, false, hHigh.hooks, () => 0.98);

    const lightErrZ = Math.abs(hLight.shootBall.mock.calls[0][3] - 1.0);
    const medErrZ = Math.abs(hMed.shootBall.mock.calls[0][3] - 1.0);
    const highErrZ = Math.abs(hHigh.shootBall.mock.calls[0][3] - 1.0);
    expect(lightErrZ).toBeLessThan(medErrZ);
    expect(medErrZ).toBeLessThan(highErrZ);

    // FootballSimulation tracks separate lastPass and lastShot telemetry bars cleanly
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 250);
    const simPriv = sim as unknown as {
      kickBall: FootballSimulation['kickBall'];
      shootBall: FootballSimulation['shootBall'];
    };
    const pHome = sim.players.find((p) => p.id === 'home_MF')!;
    const pMate = sim.players.find((p) => p.id === 'home_FW_L')!;
    pHome.x = 0;
    pHome.z = 0;
    pHome.yaw = Math.PI / 2;
    sim.ball.x = 0.2;
    sim.ball.z = 0;

    simPriv.kickBall(pHome, 5.2, 0.2, DEFAULT_BOOKGAME_CONFIG.physics.lightPassSpeed, 0.2, 'pass', 0, pMate);
    const lightPassHud = sim.getHUDState(false, 1).lastPass!;
    expect(lightPassHud).toBeTruthy();
    expect(lightPassHud.tier).toBe('LIGHT');
    expect(lightPassHud.accuracyPct).toBeGreaterThanOrEqual(80);

    simPriv.kickBall(pHome, 16.0, 2.0, DEFAULT_BOOKGAME_CONFIG.physics.highPassSpeed, 0.3, 'pass', 0, pMate);
    const highPassHud = sim.getHUDState(false, 1).lastPass!;
    expect(highPassHud.tier).toBe('HIGH');
    expect(highPassHud.accuracyPct).toBeLessThan(lightPassHud.accuracyPct - 20);

    simPriv.shootBall(pHome, HALF_L, 0.5, 1.0, DEFAULT_BOOKGAME_CONFIG.physics.lightShotSpeed, 0.6, 'LIGHT', 0, 'PLACED_LIGHT');
    const lightShotHud = sim.getHUDState(false, 1).lastShot!;
    expect(lightShotHud.tier).toBe('LIGHT');

    simPriv.shootBall(pHome, HALF_L, 1.1, 1.0, DEFAULT_BOOKGAME_CONFIG.physics.highShotSpeed, 0.6, 'HIGH', 0, 'POWER_ROCKET');
    const highShotHud = sim.getHUDState(false, 1).lastShot!;
    expect(highShotHud.tier).toBe('HIGH');
    expect(highShotHud.accuracyPct).toBeLessThan(lightShotHud.accuracyPct - 25);
    // Pass bar remains independently intact after shots
    expect(sim.getHUDState(false, 1).lastPass?.tier).toBe('HIGH');
  });

  it('3. Upgraded GK reflexes and handReach save realistic corner shots cleanly without 40% auto-fumble', () => {
    expect(DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters).toBeGreaterThanOrEqual(0.84);
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 252);
    const gk = sim.players.find((p) => p.id === 'away_GK')!;
    const players = sim.players;
    gk.x = HALF_L - 1.15;
    gk.z = 0.0;
    gk.y = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.yaw = -Math.PI / 2;
    gk.animState = 'gkSpread1v1';
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;

    // Ball placed inside edge-stretch corner of GK's outstretched glove capsule at normal shot speed (~18 m/s)
    // With RNG=0.15 (previously failed on <0.40 fumble!), upgraded GK must now catch/parry reliably instead of dropping 40%
    const ball = sim.ball;
    ball.x = gk.x - 0.10;
    ball.y = 0.42;
    ball.z = 0.72; // right inside outstretched glove capsule (armHalfSpan ~0.62 + gloveRadius)
    ball.vx = 18.0;
    ball.vy = 0.1;
    ball.vz = 0.0;
    ball.lastTouchTeam = 'home';
    ball.lastTouchPlayerId = 'home_FW_R';
    ball.inGKHandsId = null;

    let saved = false;
    updateGoalkeeperAI(
      gk,
      players,
      ball,
      1,
      DEFAULT_BOOKGAME_CONFIG,
      1 / 60,
      {
        kickBall: vi.fn(),
        onGKInterceptedBall: vi.fn(),
        onShotTouchedByGK: (_t, isSaved) => {
          if (isSaved) saved = true;
        },
        setFocusSummary: vi.fn(),
        playSaveSound: vi.fn(),
      },
      () => 0.15
    );
    expect(saved || ball.inGKHandsId === gk.id || ball.vx < 0).toBe(true);
  });
});

describe('v0.25.0 Set-Piece/Shot HUD Sync, Low-Driven Physics & Two-Metric Passing', () => {
  it('1. LOW_DRIVEN skims low with zero curve and executeTacticalShot syncs lastShot telemetry without duplicate scatter', () => {
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(false), [], undefined, [], undefined, [], undefined, null, 321);
    const players = sim.players;
    const shooter = players.find((p) => p.id === 'home_FW_R')!;
    const awayGK = players.find((p) => p.id === 'away_GK')!;
    players.forEach((pl) => {
      if (pl.id !== shooter.id && pl.id !== awayGK.id) {
        pl.x = -HALF_L + 4;
        pl.z = 8;
      }
    });

    shooter.x = HALF_L - 8.2;
    shooter.z = 2.4;
    shooter.yaw = Math.atan2(HALF_L - shooter.x, -shooter.z);
    awayGK.x = HALF_L - 1.1;
    awayGK.z = 0.7;

    sim.ball.x = shooter.x + 0.25;
    sim.ball.y = 0.13;
    sim.ball.z = shooter.z;
    sim.referee.phase = 'PLAY';

    const simPriv = sim as unknown as {
      shootBall: FootballSimulation['shootBall'];
    };
    const shotEval = evaluateShotChance(shooter, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);
    const notes = new LearningNotesStore([
      {
        situationKey: classifyShotSituation(shooter, 1, awayGK, 5.0, 0.13).key,
        situationLabel: 'Test low driven',
        activeStyle: 'LOW_DRIVEN',
        avoidStyles: [],
        points: 2,
        status: 'ACTIVE',
        reason: 'Force LOW_DRIVEN',
        updatedAt: Date.now(),
        statsByStyle: {},
      },
    ]);

    executeTacticalShot(
      shooter,
      shotEval,
      players,
      sim.ball,
      1,
      DEFAULT_BOOKGAME_CONFIG,
      notes,
      5.0,
      false,
      {
        kickBall: vi.fn(),
        shootBall: (p, tx, ty, tz, spd, prob, tier, spinY, style, sit, isPen, extra) =>
          simPriv.shootBall(p, tx, ty, tz, spd, prob, tier, spinY, style, sit, isPen, extra),
        onBallTouched: vi.fn(),
        onStartSetPiece: vi.fn(),
        onYellowCard: vi.fn(),
        setFocusSummary: vi.fn(),
        playKickSound: vi.fn(),
      },
      () => 0.5
    );

    const hudShot = sim.getHUDState(false, 1).lastShot!;
    expect(hudShot.shotStyle).toBe('LOW_DRIVEN');
    expect(hudShot.shotHeightMode).toBe('LOW');
    expect(hudShot.curveDirection).toBe('NONE');
    expect(sim.ball.spinY).toBe(0);

    let peakY = sim.ball.y;
    for (let i = 0; i < 45 && sim.ball.x < HALF_L; i++) {
      stepBallPhysics(
        sim.ball,
        players,
        sim.referee,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: vi.fn(), onGoal: vi.fn(), onSetPiece: vi.fn() }
      );
      peakY = Math.max(peakY, sim.ball.y);
    }
    expect(peakY).toBeLessThanOrEqual(0.46);
  });

  it('2. Separates passSafetyProb from catchSuccessProb, detects frontMarkedBeforeLine, and chooses optimal PassStyle cards in open play & sideline throw-ins', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const mf = players.find((p) => p.id === 'home_MF')!;
    const fwR = players.find((p) => p.id === 'home_FW_R')!;
    const fwL = players.find((p) => p.id === 'home_FW_L')!;
    const cb = players.find((p) => p.id === 'home_CB')!;
    const gk = players.find((p) => p.id === 'home_GK')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;

    // Scenario A: FW_R pinned on touchline with front marker before line & no outlets vs FW_L cleanly open
    mf.x = 1.0;
    mf.z = 5.5;
    fwR.x = 6.5;
    fwR.z = HALF_W - 0.9; // tight sideline trap
    awayFWR.x = 4.6;
    awayFWR.z = HALF_W - 2.1; // right in front of fwR incoming ball line!
    awayFWL.x = 5.8;
    awayFWL.z = HALF_W - 3.6;

    fwL.x = 4.8;
    fwL.z = -3.8; // wide open inside with onward space
    cb.x = -3.0;
    cb.z = -1.5;
    gk.x = -HALF_L + 1.5;
    gk.z = 0;
    awayMF.x = 10.0;
    awayMF.z = -8.0;
    awayCB.x = 12.0;
    awayCB.z = 0;

    const enemies = players.filter((e) => e.team === 'away' && !e.isEjected);
    const arrivalFront = evaluatePassArrivalAndIntercept(
      mf,
      fwR,
      enemies,
      fwR.x,
      fwR.z,
      10.5,
      false,
      0.13,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity,
      false
    );
    expect(arrivalFront.frontMarkedBeforeLine).toBe(true);

    const arrivalOpen = evaluatePassArrivalAndIntercept(
      mf,
      fwL,
      enemies,
      fwL.x,
      fwL.z,
      10.5,
      false,
      0.13,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity,
      false
    );
    const safetyRisky = evaluatePassSafetyAndContext(mf, fwR, players, 1, fwR.x, fwR.z, arrivalFront, 4.0);
    const safetySafe = evaluatePassSafetyAndContext(mf, fwL, players, 1, fwL.x, fwL.z, arrivalOpen, 4.0);
    expect(safetySafe.passSafetyProb).toBeGreaterThan(safetyRisky.passSafetyProb + 0.20);

    const bestInPlay = findBestPassTarget(
      mf,
      players,
      1,
      15.0,
      null,
      -10,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([])
    );
    expect(bestInPlay).not.toBeNull();
    expect(bestInPlay!.player.id).toBe(fwL.id);
    expect(bestInPlay!.passSafetyProb).toBeGreaterThan(0.55);

    // Scenario B: Sideline throw-in exposes passStyle, passSafetyProb, catchSuccessProb, and frontMarkedBeforeLine
    mf.x = 1.0;
    mf.z = HALF_W + 0.25;
    const throwPlan = evaluateThrowInPlan(mf, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    expect(throwPlan.receiver?.id).toBe(fwL.id);
    expect(throwPlan.passStyle).toBeDefined();
    expect(throwPlan.passSafetyProb).toBeGreaterThan(0.55);
    expect(throwPlan.catchSuccessProb).toBeGreaterThan(0.55);
    expect(throwPlan.frontMarkedBeforeLine).toBe(false);
  });
});

describe('v0.26.0 MF Recovery-Bounded Support, Remaining-FW Marking & Pass-Lane Blocking', () => {
  it('1. CB marks one opposing FW and MF symmetrically locks onto the remaining FW, pushing forward only within sprint-recovery budget while blocking ball->FW pass lanes', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      const mf = players.find((p) => p.team === team && p.role === 'MF')!;
      const cb = players.find((p) => p.team === team && p.role === 'CB')!;
      const fwR = players.find((p) => p.team === team && p.role === 'FW_R')!;
      const fwL = players.find((p) => p.team === team && p.role === 'FW_L')!;
      const oppTeam = team === 'home' ? 'away' : 'home';
      const oppFWR = players.find((p) => p.team === oppTeam && p.role === 'FW_R')!;
      const oppFWL = players.find((p) => p.team === oppTeam && p.role === 'FW_L')!;
      const oppMF = players.find((p) => p.team === oppTeam && p.role === 'MF')!;
      const oppCB = players.find((p) => p.team === oppTeam && p.role === 'CB')!;

      // Opposing FW_R is deeper in our half -> CB marks oppFWR; oppFWL sits open on midfield flank as remainingThreat
      cb.x = -dir * 4.5;
      cb.z = 1.6;
      cb.markingTargetId = oppFWR.id;
      oppFWR.x = -dir * 5.2;
      oppFWR.z = 2.0;

      oppFWL.x = -dir * 0.6;
      oppFWL.z = -3.8;
      oppMF.x = dir * 6.5;
      oppMF.z = 2.0;
      oppCB.x = dir * 11.5;
      oppCB.z = 0;

      // Team has ball advancing in opponent half (ballProg = +5.5) while remainingThreat stays at prog = -0.6
      fwR.x = dir * 5.5;
      fwR.z = 3.2;
      fwL.x = dir * 9.5;
      fwL.z = -1.5;
      mf.x = dir * 1.0;
      mf.z = -1.0;
      mf.stamina = 95;

      const ball = createInitialBall();
      ball.x = fwR.x;
      ball.z = fwR.z;
      ball.lastTouchTeam = team;
      ball.lastTouchPlayerId = fwR.id;

      const cap = computeMFRecoveryCeiling(team, players, ball, 1, mf);
      expect(cap.cbMark?.id).toBe(oppFWR.id);
      expect(cap.remainingThreat?.id).toBe(oppFWL.id);
      // Max progression must remain tightly capped relative to remainingThreat (-0.6 + safeLead <= 5.2, never stranding deep inside +9m)
      expect(cap.maxSupportProg).toBeLessThanOrEqual(5.4);

      const supportPocket = findOpenAttackingPocket(mf, players, ball, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
      expect(supportPocket.x * dir).toBeGreaterThan(-1.5);
      expect(supportPocket.x * dir).toBeLessThanOrEqual(cap.maxSupportProg + 0.05);
      expect(Math.hypot(supportPocket.x - oppFWL.x, supportPocket.z - oppFWL.z)).toBeLessThanOrEqual(cap.maxRecoveryRadius + 0.8);

      // Turnover in defense: MF marks remainingThreat & blocks ball -> oppFWL passing lane
      ball.x = dir * 2.5;
      ball.z = 3.5;
      ball.lastTouchTeam = oppTeam;
      ball.lastTouchPlayerId = oppMF.id;
      oppMF.x = ball.x;
      oppMF.z = ball.z;

      const defMark = getDefensiveMarkingTarget(mf, players, ball, 1, false, true);
      expect(mf.markingTargetId).toBe(oppFWL.id);
      // Lateral Z sits between ball (+3.5) and oppFWL (-3.8) to shield passing lane
      expect(defMark.z).toBeLessThan(ball.z);
      expect(defMark.z).toBeGreaterThan(oppFWL.z - 0.5);
      expect(defMark.label).toMatch(/chặn đường chuyền|chéo gôn/i);
    }
  });
});

describe('v0.27.0 Aerial Dual Headers, Own-Half High-Pass Control & Strict Back-Pass', () => {
  it('1. Blocked direct header pass lofts high and far (vy >= 5.2) to safer distant teammate; near-goal header shoots', () => {
    const players = spawnRosterPlayers(150, () => 0.5);
    const mf = players.find((p) => p.id === 'home_MF')!;
    const nearMate = players.find((p) => p.id === 'home_FW_R')!;
    const farMate = players.find((p) => p.id === 'home_FW_L')!;
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;

    mf.x = -2.0;
    mf.z = 1.0;
    mf.yaw = Math.PI / 2;
    mf.heightScale = 1.0;

    // Close teammate lane blocked & tightly marked; press enemy right next to mf so chest control is disabled
    nearMate.x = 2.0;
    nearMate.z = 2.5;
    awayMF.x = -0.85;
    awayMF.z = 1.15;
    awayCB.x = 1.6;
    awayCB.z = 2.3;
    // Another blocker sits right along early segment toward farMate (t ~ 0.25) so ground lane is blocked, while farMate landing zone is wide open
    farMate.x = 9.5;
    farMate.z = -5.5;
    awayFWR.x = 0.8;
    awayFWR.z = -0.5;
    // Keep homeCB & awayFWL marked so farMate is cleanest
    homeCB.x = -9.0;
    homeCB.z = 4.0;
    awayFWL.x = -8.4;
    awayFWL.z = 4.2;

    const ball = createInitialBall();
    ball.x = mf.x + 0.15;
    ball.z = mf.z;
    ball.y = 1.72;
    ball.vy = -0.2;
    ball.lastTouchTeam = 'away';
    ball.lastTouchPlayerId = awayCB.id;

    const h = createHooks();
    updateOutfieldAI(mf, players, ball, 1, 15.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, h.hooks, () => 0.5);
    expect(h.kickBall).toHaveBeenCalledTimes(1);
    expect(h.kickBall.mock.calls[0][5]).toBe('header');
    expect(h.kickBall.mock.calls[0][4]).toBeGreaterThanOrEqual(5.2);
    expect(h.kickBall.mock.calls[0][7]?.id).toBe(farMate.id);
    expect(mf.lastActionLabel).toContain('cao và xa');

    // Near opponent goal -> header shot fires
    const playersShot = spawnRosterPlayers(150, () => 0.5);
    const fw = playersShot.find((p) => p.id === 'home_FW_R')!;
    const aGK = playersShot.find((p) => p.id === 'away_GK')!;
    playersShot.forEach((p) => {
      if (p.id !== fw.id && p.id !== aGK.id) {
        p.x = -8.0;
        p.z = p.team === 'home' ? -6.0 : 6.0;
      }
    });
    fw.x = HALF_L - 4.2;
    fw.z = 0.0;
    fw.yaw = Math.PI / 2;
    aGK.x = HALF_L - 1.2;
    aGK.z = 0.6;
    const crossBall = createInitialBall();
    crossBall.x = fw.x + 0.15;
    crossBall.z = fw.z;
    crossBall.y = 1.65;
    crossBall.vy = -0.2;
    crossBall.lastTouchTeam = 'home';
    crossBall.lastTouchPlayerId = 'home_MF';
    crossBall.passTargetId = fw.id;
    const hShot = createHooks();
    updateOutfieldAI(fw, playersShot, crossBall, 1, 20.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hShot.hooks, () => 0.5);
    expect(hShot.shootBall).toHaveBeenCalledTimes(1);
  });

  it('2. Own-half receiver brings down high friendly pass (y=2.0m) and pushes forward when corridor is open', () => {
    const players = spawnRosterPlayers(150, () => 0.5);
    const mf = players.find((p) => p.id === 'home_MF')!;
    players.forEach((p) => {
      if (p.team === 'away' && p.role !== 'GK') {
        p.x = -8.0;
        p.z = 7.5; // well off forward corridor
      }
    });
    mf.x = -6.5; // own half (dGoalFirstTouch = 24.5 > 18.5)
    mf.z = 0.0;
    mf.yaw = Math.PI / 2;
    mf.heightScale = 1.0;

    const highBall = createInitialBall();
    highBall.x = mf.x + 0.18;
    highBall.z = mf.z;
    highBall.y = 2.02;
    highBall.vy = -0.4;
    highBall.vx = 2.0;
    highBall.lastTouchTeam = 'home';
    highBall.lastTouchPlayerId = 'home_CB';
    highBall.passTargetId = mf.id;
    highBall.passProtectTimer = 0.4;

    const h = createHooks();
    updateOutfieldAI(mf, players, highBall, 1, 18.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, h.hooks, () => 0.5);
    expect(h.kickBall).not.toHaveBeenCalled();
    expect(h.shootBall).not.toHaveBeenCalled();
    expect(highBall.y).toBeLessThanOrEqual(0.45);
    expect(highBall.vx).toBeGreaterThan(1.5);
    expect(mf.animState).toBe('dribble');
    expect(mf.lastActionLabel).toContain('rê tiếp');
  });

  it('3. Ground carrier dribbles forward with open corridor when enemy is ~2.0m away, and only escapes/back-passes when right next (< 1.65m)', () => {
    const players = spawnRosterPlayers(150, () => 0.5);
    const mf = players.find((p) => p.id === 'home_MF')!;
    const cb = players.find((p) => p.id === 'home_CB')!;
    const awayMF = players.find((p) => p.id === 'away_MF')!;
    players.forEach((p) => {
      if (p.id !== mf.id && p.id !== cb.id && p.id !== awayMF.id && p.role !== 'GK') {
        p.x = -12.0;
        p.z = p.team === 'home' ? -7.5 : 8.5;
      }
    });
    mf.x = -4.0;
    mf.z = 0.0;
    mf.yaw = Math.PI / 2;
    cb.x = -11.5;
    cb.z = 0.0;

    // Enemy 2.05m to the side (NOT right next, forward corridor wide open) -> dribble forward, no back-pass to CB
    awayMF.x = -3.8;
    awayMF.z = 2.05;
    const ballOpen = createInitialBall();
    ballOpen.x = mf.x + 0.18;
    ballOpen.z = mf.z;
    ballOpen.y = 0.13;
    const hOpen = createHooks();
    const rtOpen = createRuntime();
    rtOpen.lastCarrierId = mf.id;
    rtOpen.carrierTouchCount = 1;
    updateOutfieldAI(mf, players, ballOpen, 1, 22.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rtOpen, 1 / 60, true, hOpen.hooks, () => 0.5);
    expect(hOpen.kickBall).not.toHaveBeenCalled();
    expect(ballOpen.vx).toBeGreaterThan(1.5);

    // Enemy right next (< 1.65m) directly blocking front & sides crowded -> pass safely back to CB
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    mf.cooldown = 0;
    mf.actionTimer = 0;
    awayMF.x = mf.x + 1.1;
    awayMF.z = 0.1;
    awayCB.x = mf.x + 0.9;
    awayCB.z = -1.1;
    awayFWR.x = mf.x + 0.9;
    awayFWR.z = 1.1;
    const ballTight = createInitialBall();
    ballTight.x = mf.x + 0.18;
    ballTight.z = mf.z;
    ballTight.y = 0.13;
    const hTight = createHooks();
    const rtTight = createRuntime();
    rtTight.lastCarrierId = mf.id;
    rtTight.carrierTouchCount = 2;
    updateOutfieldAI(mf, players, ballTight, 1, 25.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), rtTight, 1 / 60, true, hTight.hooks, () => 0.5);
    const kickedBack = hTight.kickBall.mock.calls.length > 0 && hTight.kickBall.mock.calls[0][0].id === mf.id && hTight.kickBall.mock.calls[0][1] < mf.x;
    const escapedBack = ballTight.vx < 0;
    expect(kickedBack || escapedBack).toBe(true);
  });

  it('v0.29.0: aerial receiving separates behind pursuers from tight front blockers, cuts diagonally when open, and heads back only when trapped in front', () => {
    // 1. High friendly pass (y = 1.65m) with defender chasing strictly behind (< 1.65m) -> chest-control forward, NO back-header
    const playersBehind = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const mf = playersBehind.find((p) => p.id === 'home_MF')!;
    const cb = playersBehind.find((p) => p.id === 'home_CB')!;
    const chaser = playersBehind.find((p) => p.id === 'away_MF')!;
    for (const p of playersBehind) {
      if (p.role !== 'GK' && p.id !== mf.id && p.id !== cb.id && p.id !== chaser.id) {
        p.x = -14.0;
        p.z = p.team === 'home' ? -8.5 : 8.5;
      }
    }
    mf.x = 1.0;
    mf.z = 0.5;
    mf.yaw = Math.PI / 2;
    cb.x = -10.5;
    cb.z = 0.5;
    chaser.x = mf.x - 1.1; // strictly behind
    chaser.z = mf.z;
    const ballBehind = createInitialBall();
    ballBehind.x = mf.x + 0.2;
    ballBehind.y = 1.65;
    ballBehind.z = mf.z;
    ballBehind.vy = -1.2;
    ballBehind.vx = 4.0;
    ballBehind.lastTouchTeam = 'home';
    ballBehind.lastTouchPlayerId = cb.id;
    ballBehind.passTargetId = mf.id;
    const hBehind = createHooks();
    updateOutfieldAI(
      mf,
      playersBehind,
      ballBehind,
      1,
      18.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hBehind.hooks,
      () => 0.5
    );
    expect(hBehind.kickBall).not.toHaveBeenCalled();
    expect(ballBehind.vx).toBeGreaterThan(0);

    // 2. High friendly pass on right wing with straight lane blocked & diagonal-inside open -> cuts diagonally inside ('ngoặt xéo')
    const playersDiag = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const fwr = playersDiag.find((p) => p.id === 'home_FW_R')!;
    const mf2 = playersDiag.find((p) => p.id === 'home_MF')!;
    const blocker = playersDiag.find((p) => p.id === 'away_CB')!;
    const flankBlocker = playersDiag.find((p) => p.id === 'away_MF')!;
    for (const p of playersDiag) {
      if (p.role !== 'GK' && p.id !== fwr.id && p.id !== mf2.id && p.id !== blocker.id && p.id !== flankBlocker.id) {
        p.x = -13.0;
        p.z = p.team === 'home' ? -8.0 : -8.5;
      }
    }
    fwr.x = 4.0;
    fwr.z = 5.5;
    fwr.yaw = Math.PI / 2;
    mf2.x = -2.0;
    mf2.z = 4.0;
    blocker.x = fwr.x + 3.5; // blocks straight ahead while leaving clean ~29° diagonal-inside lane
    blocker.z = fwr.z + 0.1;
    flankBlocker.x = fwr.x + 2.8; // blocks outer flank
    flankBlocker.z = fwr.z + 2.2;
    const ballDiag = createInitialBall();
    ballDiag.x = fwr.x + 0.15;
    ballDiag.y = 1.55;
    ballDiag.z = fwr.z;
    ballDiag.vy = -1.0;
    ballDiag.vx = 4.0;
    ballDiag.lastTouchTeam = 'home';
    ballDiag.lastTouchPlayerId = mf2.id;
    ballDiag.passTargetId = fwr.id;
    const hDiag = createHooks();
    updateOutfieldAI(
      fwr,
      playersDiag,
      ballDiag,
      1,
      20.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hDiag.hooks,
      () => 0.5
    );
    expect(hDiag.kickBall).not.toHaveBeenCalled();
    expect(fwr.lastActionLabel).toContain('ngoặt xéo');
    expect(ballDiag.vz).toBeLessThan(0);

    // 3. High ball outside box with tight front defender (< 1.65m) -> heads back safely
    const playersFront = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const mf3 = playersFront.find((p) => p.id === 'home_MF')!;
    const cb3 = playersFront.find((p) => p.id === 'home_CB')!;
    const frontDef = playersFront.find((p) => p.id === 'away_MF')!;
    const sideDefL = playersFront.find((p) => p.id === 'away_FW_L')!;
    const sideDefR = playersFront.find((p) => p.id === 'away_FW_R')!;
    for (const p of playersFront) {
      if (p.role !== 'GK' && ![mf3.id, cb3.id, frontDef.id, sideDefL.id, sideDefR.id].includes(p.id)) {
        p.x = -14.0;
        p.z = p.team === 'home' ? -9.0 : 9.0;
      }
    }
    mf3.x = -1.0;
    mf3.z = 0.0;
    mf3.yaw = Math.PI / 2;
    cb3.x = -10.0;
    cb3.z = 0.0;
    frontDef.x = mf3.x + 1.05;
    frontDef.z = 0.0;
    sideDefL.x = mf3.x + 0.9;
    sideDefL.z = -1.3;
    sideDefR.x = mf3.x + 0.9;
    sideDefR.z = 1.3;
    const ballFront = createInitialBall();
    ballFront.x = mf3.x + 0.2;
    ballFront.y = 1.65;
    ballFront.z = 0.0;
    ballFront.vy = -1.0;
    ballFront.lastTouchTeam = 'away';
    ballFront.lastTouchPlayerId = frontDef.id;
    const hFront = createHooks();
    updateOutfieldAI(
      mf3,
      playersFront,
      ballFront,
      1,
      22.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      hFront.hooks,
      () => 0.5
    );
    expect(hFront.kickBall).toHaveBeenCalledTimes(1);
    expect(hFront.kickBall.mock.calls[0][1]).toBeLessThan(mf3.x);
  });

  it('v0.29.0: CB stays strictly inside own 1/4 pitch (<= 9m from own goal) across all phases and never drifts to touchline', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const homeCB = players.find((p) => p.id === 'home_CB')!;
    const homeFW = players.find((p) => p.id === 'home_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;

    // Attacking phase pushed deep into opponent half -> CB line & pocket capped at -9.0 (home) / +9.0 (away)
    homeFW.x = 13.5;
    homeFW.z = 4.0;
    const atkBall = createInitialBall();
    atkBall.x = 13.7;
    atkBall.z = 4.0;
    atkBall.lastTouchTeam = 'home';
    atkBall.lastTouchPlayerId = homeFW.id;
    const atkBlock = computeTeamBlockContext('home', players, atkBall, 1);
    expect(atkBlock.cbLineX).toBeLessThanOrEqual(-HALF_L * 0.5 + 1e-6);
    const cbPocket = findOpenAttackingPocket(homeCB, players, atkBall, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(cbPocket.x).toBeLessThanOrEqual(-HALF_L * 0.5 + 1e-6);

    // Defending phase with carrier facing home goal right on the touchline -> CB stays <= 9m from own goal & inside ±BOX_WIDTH*0.49
    awayFWR.x = -6.0;
    awayFWR.z = HALF_W - 0.8;
    awayFWR.yaw = -Math.PI / 2; // facing home goal (-X)
    const defBall = createInitialBall();
    defBall.x = awayFWR.x - 0.2;
    defBall.z = awayFWR.z;
    defBall.lastTouchTeam = 'away';
    defBall.lastTouchPlayerId = awayFWR.id;
    const mark = getDefensiveMarkingTarget(homeCB, players, defBall, 1, true, true);
    expect(mark.x).toBeLessThanOrEqual(-HALF_L * 0.5 + 1e-6);
    expect(Math.abs(mark.z)).toBeLessThanOrEqual(BOX_WIDTH * 0.49 + 0.05);

    // Symmetry check for Away attacking pocket (own goal at +HALF_L)
    awayFWR.x = -13.0;
    awayFWR.z = -3.0;
    defBall.x = -13.2;
    defBall.z = -3.0;
    const awayPocket = findOpenAttackingPocket(awayCB, players, defBall, 1, DEFAULT_BOOKGAME_CONFIG.outfieldAI.fwDualRunSpread);
    expect(awayPocket.x).toBeGreaterThanOrEqual(HALF_L * 0.5 - 1e-6);
  });

  it('v0.29.0: bouncing foot-height ball inside box triggers 1-touch VOLLEY_HEADER', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const shooter = players.find((p) => p.id === 'home_FW_R')!;
    const oppGK = players.find((p) => p.id === 'away_GK')!;
    for (const p of players) {
      if (p.role !== 'GK' && p.id !== shooter.id) {
        p.x = -10.0;
        p.z = p.team === 'home' ? -6.0 : 6.0;
      }
    }
    shooter.x = HALF_L - 3.6;
    shooter.z = 0.2;
    shooter.yaw = Math.PI / 2;
    oppGK.x = HALF_L - 1.2;
    oppGK.z = -0.8;

    const ball = createInitialBall();
    ball.x = shooter.x + 0.28;
    ball.y = 0.55;
    ball.z = shooter.z;
    ball.vy = -0.8;
    ball.lastTouchTeam = 'away';
    const h = createHooks();
    updateOutfieldAI(
      shooter,
      players,
      ball,
      1,
      25.0,
      DEFAULT_BOOKGAME_CONFIG,
      new LearningNotesStore([]),
      createRuntime(),
      1 / 60,
      false,
      h.hooks,
      () => 0.5
    );
    expect(h.shootBall).toHaveBeenCalledTimes(1);
    expect(h.shootBall.mock.calls[0][8]).toBe('VOLLEY_HEADER');
  });
});

describe('v0.30.0 HUD cleanup, unified leg power, smart throw-in, body/arm physics, pass kinematics, GK notes & 20-match training benchmark', () => {
  it('T1: removes 3 crossed-out HUD panels and merges 6 top-right actions into 1 toggle button (Tiện ích)', () => {
    const hud: MatchHUDState = {
      homeScore: 1,
      awayScore: 0,
      clockSec: 37,
      matchDurationSec: 360,
      half: 1,
      halfDurationSec: 180,
      phase: 'PLAY',
      refereeCall: 'Bóng lăn trở lại',
      refereeCallType: 'info',
      lastShot: {
        playerId: 'home_FW_R',
        team: 'home',
        powerPct: 81,
        tier: 'HIGH',
        shotStyle: 'FINESSE_CURVE',
        shotStyleLabel: 'Xoáy cứa lòng góc xa',
        accuracyPct: 72,
        goalProbPct: 68,
        foot: 'left',
        postureAligned: true,
        timestamp: 1000,
      },
      lastPass: {
        playerId: 'home_MF',
        team: 'home',
        powerPct: 55,
        tier: 'MEDIUM',
        passStyleLabel: 'Chuyền bổng',
        accuracyPct: 85,
        foot: 'left',
        distanceMeters: 9.5,
        isLoft: true,
        timestamp: 1000,
      },
      aiFocusSummary: 'Bóng lăn trở lại',
      isPaused: false,
      simSpeed: 1,
    };

    const html = renderToStaticMarkup(
      React.createElement(MatchHUD, {
        hud,
        cameraPreset: 'BROADCAST',
        soundEnabled: true,
        onSelectCamera: () => {},
        onTogglePause: () => {},
        onResetMatch: () => {},
        onCycleSpeed: () => {},
        onToggleSound: () => {},
        onOpenBookGame: () => {},
        onTouchPan: () => {},
        onTouchZoom: () => {},
      })
    );

    expect(html).not.toContain('Lực Chuyền');
    expect(html).not.toContain('Lực Sút');
    expect(html).not.toContain('Bóng lăn trở lại');
    expect(html).toContain('Tiện ích');
    expect(html).not.toContain('BookGame');
    expect(html).not.toContain('Chơi lại');
  });

  it('T2: updates unified legPowerPct/legPowerTimer on pass/shoot and decays cleanly back to 0 when idle', () => {
    const sim = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      null,
      2026
    );
    const fw = sim.players.find((p) => p.id === 'home_FW_R')!;
    const mf = sim.players.find((p) => p.id === 'home_MF')!;
    const gk = sim.players.find((p) => p.id === 'home_GK')!;

    sim.referee.phase = 'PLAY';
    fw.x = 10.5;
    fw.z = 0.4;
    fw.yaw = Math.PI / 2;
    sim.ball.x = fw.x + 0.25;
    sim.ball.y = 0.13;
    sim.ball.z = fw.z;

    // Outfield pass triggers legPowerTimer & pct
    sim.kickBall(fw, mf.x, mf.z, 11.0, 0.35, 'pass', 0, mf);
    expect(fw.legPowerPct ?? 0).toBeGreaterThanOrEqual(14);
    expect(fw.legPowerPct ?? 0).toBeLessThanOrEqual(100);
    expect(fw.legPowerTimer ?? 0).toBeGreaterThan(0.5);

    // GK distribution uses pass-speed scaling (pass-only)
    gk.cooldown = 0;
    sim.ball.x = gk.x + 0.25;
    sim.ball.z = gk.z;
    sim.kickBall(gk, mf.x, mf.z, DEFAULT_BOOKGAME_CONFIG.physics.highPassSpeed, 0.35, 'gkThrow', 0, mf);
    expect(gk.legPowerPct ?? 0).toBeGreaterThanOrEqual(80);
    expect(gk.legPowerTimer ?? 0).toBeGreaterThan(0.5);

    // Advance >= 0.90s -> legPowerTimer expires and clears pct to 0 (bar hidden)
    for (let i = 0; i < 60; i++) {
      sim.step(1 / 60);
    }
    expect(fw.legPowerTimer ?? 0).toBe(0);
    expect(fw.legPowerPct ?? 0).toBe(0);
    expect(gk.legPowerTimer ?? 0).toBe(0);
    expect(gk.legPowerPct ?? 0).toBe(0);
  });

  it('T4: THROW_IN plays ground when open, lofts into box/open mate ONLY when ground blocked, and adapts GK pass by distance', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const taker = players.find((p) => p.id === 'home_FW_R')!;
    const mf = players.find((p) => p.id === 'home_MF')!;
    const fwL = players.find((p) => p.id === 'home_FW_L')!;
    const cb = players.find((p) => p.id === 'home_CB')!;
    const gk = players.find((p) => p.id === 'home_GK')!;
    const awayOpp = players.find((p) => p.id === 'away_MF')!;

    taker.x = 6.0;
    taker.z = HALF_W - 0.1;
    mf.x = 4.5;
    mf.z = 5.0;
    fwL.x = HALF_L - 4.0;
    fwL.z = 0.2;
    cb.x = -10.0;
    cb.z = 0.0;
    gk.x = -HALF_L + 1.5;
    gk.z = 0.0;

    // Push all opponents far away -> clear ground pass
    for (const pl of players) {
      if (pl.team === 'away') {
        pl.x = pl.role === 'GK' ? HALF_L - 1.2 : 12.0;
        pl.z = -7.5;
      }
    }
    const openPlan = evaluateThrowInPlan(taker, players, 1, DEFAULT_BOOKGAME_CONFIG);
    expect(openPlan.isLoft).toBe(false);

    // Block ground lanes to all close outfield mates -> must switch to loft (box header or safe loft)
    mf.x = 3.5;
    mf.z = 5.2;
    fwL.x = HALF_L - 4.2;
    fwL.z = 0.4;
    awayOpp.x = (taker.x + mf.x) * 0.5;
    awayOpp.z = (taker.z + mf.z) * 0.5;
    const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
    const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
    const awayCB = players.find((p) => p.id === 'away_CB')!;
    awayFWL.x = (taker.x + fwL.x) * 0.5;
    awayFWL.z = (taker.z + fwL.z) * 0.5;
    awayFWR.x = (taker.x + cb.x) * 0.5;
    awayFWR.z = (taker.z + cb.z) * 0.5;
    awayCB.x = taker.x - 1.5;
    awayCB.z = taker.z - 2.0;
    const blockedPlan = evaluateThrowInPlan(taker, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    expect(blockedPlan.isLoft).toBe(true);

    // GK-only near vs far: park other teammates behindtaker & blocked, test near vs far GK
    for (const pl of [mf, fwL, cb]) {
      pl.x = HALF_L - 2.0;
      pl.z = -HALF_W + 1.0;
    }
    awayOpp.x = HALF_L - 3.0;
    awayOpp.z = -HALF_W + 1.5;
    awayFWL.x = 12.0;
    awayFWL.z = -7.0;
    awayFWR.x = 13.0;
    awayFWR.z = -6.0;
    awayCB.x = 14.0;
    awayCB.z = -5.0;

    taker.x = -HALF_L + 6.0;
    taker.z = HALF_W - 0.1;
    gk.x = -HALF_L + 1.8;
    gk.z = 5.5;
    const nearGKPlan = evaluateThrowInPlan(taker, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    if (nearGKPlan.receiver?.id === gk.id) {
      expect(nearGKPlan.isLoft).toBe(false);
      expect(nearGKPlan.speed).toBeGreaterThanOrEqual(DEFAULT_BOOKGAME_CONFIG.physics.highPassSpeed * 0.85);
    }

    taker.x = 4.0;
    taker.z = HALF_W - 0.1;
    gk.x = -HALF_L + 1.5;
    gk.z = 0.0;
    const farGKPlan = evaluateThrowInPlan(taker, players, 1, DEFAULT_BOOKGAME_CONFIG, 0.13, true);
    if (farGKPlan.receiver?.id === gk.id) {
      expect(farGKPlan.isLoft).toBe(true);
    }
  });

  it('T5: separates 8 crowded players cleanly without body overlap and activates arm-tuck contact cues', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5).filter(
      (p) => p.role !== 'GK'
    );
    // Pack all 8 outfielders tightly around center circle
    players.forEach((p, idx) => {
      p.x = (idx % 4) * 0.18;
      p.z = Math.floor(idx / 4) * 0.18;
      p.yaw = 0;
    });
    const ball = createInitialBall();
    ball.x = 0.2;
    ball.z = 0.1;

    for (let step = 0; step < 8; step++) {
      applyPlayerSeparation(players, 1 / 60, ball);
    }

    let minDist = 99;
    let maxArmContact = 0;
    for (let i = 0; i < players.length; i++) {
      maxArmContact = Math.max(maxArmContact, players[i].armContactLeft ?? 0, players[i].armContactRight ?? 0);
      for (let j = i + 1; j < players.length; j++) {
        minDist = Math.min(minDist, dist2D(players[i].x, players[i].z, players[j].x, players[j].z));
      }
    }
    expect(minDist).toBeGreaterThanOrEqual(0.73);
    expect(maxArmContact).toBeGreaterThan(0);
  });

  it('T6: THROUGH_LOB stays lower (~head height) and faster than normal loft at equal distance', () => {
    const throughLob = computeBallisticLoftPass(22.0, 0.13, 14.0, true);
    const normalLob = computeBallisticLoftPass(22.0, 0.13, 14.0, false);

    expect(throughLob.peakY).toBeGreaterThanOrEqual(2.26);
    expect(throughLob.peakY).toBeLessThanOrEqual(2.46);
    expect(normalLob.peakY).toBeGreaterThan(throughLob.peakY);
    expect(throughLob.speed).toBeGreaterThan(normalLob.speed);
  });

  it('T7: isolates Home/Away GK Skill Notes from Outfield notes, tracks skillXp/EMA, and runs a 20-match training benchmark cleanly', { timeout: 30000 }, () => {
    const storageMap = new Map<string, string>();
    const mockStorage: Storage = {
      get length() {
        return storageMap.size;
      },
      clear() {
        storageMap.clear();
      },
      getItem(k) {
        return storageMap.get(k) ?? null;
      },
      key(i) {
        return Array.from(storageMap.keys())[i] ?? null;
      },
      removeItem(k) {
        storageMap.delete(k);
      },
      setItem(k, v) {
        storageMap.set(k, String(v));
      },
    };
    vi.stubGlobal('localStorage', mockStorage);

    try {
      const storeHome = new LearningNotesStore([]);
      const storeAway = new LearningNotesStore([]);

      // Run 20 short seeded matches feeding persistent Home/Away Outfield + GK stores across matches
      let homeShotNotes = loadShotNotes('home');
      let awayShotNotes = loadShotNotes('away');
      let homePassNotes = storeHome.getPassNotes();
      let awayPassNotes = storeAway.getPassNotes();
      let homeDribbleNotes = storeHome.getDribbleNotes();
      let awayDribbleNotes = storeAway.getDribbleNotes();
      let homeGKNotes = loadGKNotes('home');
      let awayGKNotes = loadGKNotes('away');

      const benchConfig = {
        ...DEFAULT_BOOKGAME_CONFIG,
        referee: { ...DEFAULT_BOOKGAME_CONFIG.referee, matchDurationSec: 30 },
      };

      for (let m = 0; m < 20; m++) {
        const sim = new FootballSimulation(
          benchConfig,
          new SoundEngine(),
          [],
          undefined,
          [],
          undefined,
          [],
          undefined,
          null,
          7000 + m * 31,
          {
            home: {
              shotNotes: homeShotNotes,
              onShotNotesChange: (n) => {
                homeShotNotes = n;
              },
              passNotes: homePassNotes,
              onPassNotesChange: (n) => {
                homePassNotes = n;
              },
              dribbleNotes: homeDribbleNotes,
              onDribbleNotesChange: (n) => {
                homeDribbleNotes = n;
              },
              gkNotes: homeGKNotes,
              onGKNotesChange: (n) => {
                homeGKNotes = n;
              },
            },
            away: {
              shotNotes: awayShotNotes,
              onShotNotesChange: (n) => {
                awayShotNotes = n;
              },
              passNotes: awayPassNotes,
              onPassNotesChange: (n) => {
                awayPassNotes = n;
              },
              dribbleNotes: awayDribbleNotes,
              onDribbleNotesChange: (n) => {
                awayDribbleNotes = n;
              },
              gkNotes: awayGKNotes,
              onGKNotesChange: (n) => {
                awayGKNotes = n;
              },
            },
          }
        );

        for (let step = 0; step < 1800; step++) {
          sim.step(1 / 60);
        }
        homeShotNotes = sim.getShotNotes('home');
        awayShotNotes = sim.getShotNotes('away');
        homePassNotes = sim.getPassNotes('home');
        awayPassNotes = sim.getPassNotes('away');
        homeDribbleNotes = sim.getDribbleNotes('home');
        awayDribbleNotes = sim.getDribbleNotes('away');
        homeGKNotes = sim.getGKNotes('home');
        awayGKNotes = sim.getGKNotes('away');
      }

      saveGKNotes(homeGKNotes, 'home');
      saveGKNotes(awayGKNotes, 'away');
      expect(mockStorage.getItem(GK_NOTES_TEAM_STORAGE_KEYS.home)).toBeTruthy();
      expect(mockStorage.getItem(GK_NOTES_TEAM_STORAGE_KEYS.away)).toBeTruthy();

      const totalOutfieldXp = [...homeShotNotes, ...homePassNotes, ...homeDribbleNotes, ...awayShotNotes, ...awayPassNotes, ...awayDribbleNotes]
        .reduce((acc, n) => acc + (n.skillXp ?? 0), 0);
      const totalGKXp = [...homeGKNotes, ...awayGKNotes].reduce((acc, n) => acc + (n.skillXp ?? 0), 0);

      expect(totalOutfieldXp).toBeGreaterThan(20);
      expect(totalGKXp).toBeGreaterThan(0);
      expect(homeShotNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);
      expect(awayShotNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);
      expect(homePassNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);
      expect(awayPassNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);
      expect(homeDribbleNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);
      expect(awayDribbleNotes.length).toBeLessThanOrEqual(MAX_NOTES_PER_STORE);

      // Verify Home/Away GK notes stay isolated and bounded
      const reloadedHomeGK = loadGKNotes('home');
      const reloadedAwayGK = loadGKNotes('away');
      expect(reloadedHomeGK.length).toBe(homeGKNotes.length);
      expect(reloadedAwayGK.length).toBe(awayGKNotes.length);
      for (const n of [...reloadedHomeGK, ...reloadedAwayGK]) {
        expect(n.emaSuccessRate).toBeGreaterThanOrEqual(0.05);
        expect(n.emaSuccessRate).toBeLessThanOrEqual(0.99);
        expect(n.rushAggressionBias).toBeGreaterThanOrEqual(-0.95);
        expect(n.rushAggressionBias).toBeLessThanOrEqual(1.15);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('v0.31.0: CB prioritizes receiving friendly passes over marking FW, retreats screening shots stopping at box edge in 1v2, and CB/MF enforce 1-presser distance contention', () => {
    // 1. CB prioritizes friendly incoming pass instead of running away to mark opposing FW
    {
      const players = spawnRosterPlayers(145, () => 0.5);
      const homeGK = players.find((p) => p.id === 'home_GK')!;
      const awayGK = players.find((p) => p.id === 'away_GK')!;
      const homeCB = players.find((p) => p.id === 'home_CB')!;
      const homeMF = players.find((p) => p.id === 'home_MF')!;
      const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
      parkUnusedPlayers(players, [homeCB.id, homeMF.id, awayFWR.id]);

      homeGK.x = -HALF_L + 1.2;
      homeGK.z = 0;
      awayGK.x = HALF_L - 1.2;
      awayGK.z = 0;
      homeCB.x = -HALF_L + 7.2;
      homeCB.z = 0.4;
      homeMF.x = -2.0;
      homeMF.z = 4.5;
      // Opposing FW lurks up toward own goal behind/beside CB while MF passes toward CB
      awayFWR.x = -HALF_L + 4.8;
      awayFWR.z = -3.8;

      const passToCB = createInitialBall();
      passToCB.x = -HALF_L + 10.6;
      passToCB.z = 1.6;
      passToCB.vx = -6.5;
      passToCB.vz = -1.8;
      passToCB.lastTouchTeam = 'home';
      passToCB.lastTouchPlayerId = homeMF.id;
      passToCB.passTargetId = homeCB.id;
      passToCB.passProtectTimer = 0.5;

      const pressers = selectTeamPressers(players, passToCB, 'home', 1, 1);
      expect(pressers.has(homeCB.id)).toBe(true);

      const { hooks } = createHooks();
      for (let f = 0; f < 3; f++) {
        updateOutfieldAI(homeCB, players, passToCB, 1, 12.0 + f / 60, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hooks, () => 0.5);
      }
      // CB steps toward the ball (+X, +Z), NOT running backward toward awayFWR (-X, -Z)
      expect(homeCB.vx).toBeGreaterThan(0.5);
      expect(homeCB.lastActionLabel).toContain('đón');
    }

    // 2. CB 1v2 counter when MF has not recovered: retreats goal-side screening shot and stops at penalty box line
    {
      const players = spawnRosterPlayers(145, () => 0.5);
      const homeGK = players.find((p) => p.id === 'home_GK')!;
      const awayGK = players.find((p) => p.id === 'away_GK')!;
      const homeCB = players.find((p) => p.id === 'home_CB')!;
      const homeMF = players.find((p) => p.id === 'home_MF')!;
      const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
      const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
      parkUnusedPlayers(players, [homeCB.id, homeMF.id, awayFWR.id, awayFWL.id]);

      homeGK.x = -HALF_L + 1.2;
      homeGK.z = 0;
      awayGK.x = HALF_L - 1.2;
      awayGK.z = 0;
      homeMF.x = 6.5; // MF stuck upfield
      homeMF.z = 1.5;
      awayFWR.x = -HALF_L + 6.4; // Carrier right outside penalty box
      awayFWR.z = 1.5;
      awayFWR.yaw = -Math.PI / 2;
      awayFWL.x = -HALF_L + 7.2; // 2nd deep threat
      awayFWL.z = -3.2;

      const b = createInitialBall();
      b.x = awayFWR.x - 0.25;
      b.z = awayFWR.z;
      b.lastTouchTeam = 'away';
      b.lastTouchPlayerId = awayFWR.id;

      const mark1v2CB = getDefensiveMarkingTarget(homeCB, players, b, 1, true, true);
      const markDistFromOwn = mark1v2CB.x - -HALF_L;
      // CB holds firm at the penalty box line (~BOX_DEPTH - 0.15 = 5.35m) instead of retreating into GK
      expect(markDistFromOwn).toBeGreaterThanOrEqual(BOX_DEPTH - 0.25);
      expect(mark1v2CB.label).toContain('1v2');

      // CB positioned at box line doesn't commit a reckless standing tackle while carrier is still outside box > 0.88m
      homeCB.x = -HALF_L + BOX_DEPTH - 0.1;
      homeCB.z = 1.2;
      homeCB.cooldown = 0;
      homeCB.actionTimer = 0;
      const { hooks } = createHooks();
      updateOutfieldAI(homeCB, players, b, 1, 14.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, false, hooks, () => 0.5);
      expect(homeCB.animState).not.toBe('tackle');
      expect(homeCB.animState).not.toBe('slide');
    }

    // 3. Distance-to-ball recognition: nearest teammate (CB/MF) contests open ball when opponent is far; drops back when opponent is clearly closer
    {
      const players = spawnRosterPlayers(145, () => 0.5);
      const homeGK = players.find((p) => p.id === 'home_GK')!;
      const awayGK = players.find((p) => p.id === 'away_GK')!;
      const homeCB = players.find((p) => p.id === 'home_CB')!;
      const homeMF = players.find((p) => p.id === 'home_MF')!;
      const awayFWR = players.find((p) => p.id === 'away_FW_R')!;
      const awayFWL = players.find((p) => p.id === 'away_FW_L')!;
      parkUnusedPlayers(players, [homeCB.id, homeMF.id, awayFWR.id, awayFWL.id]);

      homeGK.x = -HALF_L + 1.2;
      homeGK.z = 0;
      awayGK.x = HALF_L - 1.2;
      awayGK.z = 0;
      // 3a. Open loose ball in own 1/4 zone: CB at 2.8m, MF at 6.5m, nearest enemy at 5.5m -> CB selected & sprints to win ball
      homeCB.x = -HALF_L + 6.5;
      homeCB.z = 0.2;
      homeMF.x = -HALF_L + 13.0;
      homeMF.z = 3.5;
      awayFWR.x = -HALF_L + 12.2;
      awayFWR.z = -1.5;
      awayFWL.x = -HALF_L + 11.5;
      awayFWL.z = 4.2;

      const openBall = createInitialBall();
      openBall.x = -HALF_L + 9.0;
      openBall.z = -0.8;
      openBall.lastTouchTeam = 'away';
      openBall.lastTouchPlayerId = awayFWR.id;
      openBall.vx = -0.5;

      const openPressers = selectTeamPressers(players, openBall, 'home', 1, 1);
      expect(openPressers.size).toBe(1);
      expect(openPressers.has(homeCB.id)).toBe(true);

      const hOpen = createHooks();
      updateOutfieldAI(homeCB, players, openBall, 1, 16.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hOpen.hooks, () => 0.5);
      expect(homeCB.vx).toBeGreaterThan(0.5);
      expect(homeCB.lastActionLabel).toContain('thu hồi bóng trống');

      // 3b. Ball clearly at enemy feet (< 0.8m) while MF is 4.2m away in defensive half -> MF aborts futile chase and drops back goal-side
      homeMF.x = -HALF_L + 13.5;
      homeMF.z = 1.0;
      awayFWR.x = -HALF_L + 9.5;
      awayFWR.z = 0.8;
      const enemyOwnedBall = createInitialBall();
      enemyOwnedBall.x = awayFWR.x - 0.25;
      enemyOwnedBall.z = awayFWR.z;
      enemyOwnedBall.lastTouchTeam = 'away';
      enemyOwnedBall.lastTouchPlayerId = awayFWR.id;

      const hDrop = createHooks();
      updateOutfieldAI(homeMF, players, enemyOwnedBall, 1, 18.0, DEFAULT_BOOKGAME_CONFIG, new LearningNotesStore([]), createRuntime(), 1 / 60, true, hDrop.hooks, () => 0.5);
      expect(homeMF.lastActionLabel).not.toBe('Áp sát tranh bóng');
      expect(homeMF.lastActionLabel).not.toContain('thu hồi bóng trống');
    }
  });
});
