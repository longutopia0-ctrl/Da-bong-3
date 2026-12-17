import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOOKGAME_STORAGE_KEY,
  CURRENT_NOTES_VERSION,
  CURRENT_SAVE_VERSION,
  DEFAULT_BOOKGAME_CONFIG,
  DRIBBLE_NOTES_STORAGE_KEY,
  DRIBBLE_NOTES_TEAM_STORAGE_KEYS,
  LIVE_MATCH_STORAGE_KEY,
  PASS_NOTES_STORAGE_KEY,
  PASS_NOTES_TEAM_STORAGE_KEYS,
  SHOT_NOTES_STORAGE_KEY,
  SHOT_NOTES_TEAM_STORAGE_KEYS,
  clampConfig,
  loadBookGameConfig,
  loadDribbleNotes,
  loadLiveMatchSnapshot,
  loadPassNotes,
  loadShotNotes,
  migrateSave,
  saveBookGameConfig,
  saveDribbleNotes,
  saveLiveMatchSnapshot,
  savePassNotes,
  saveShotNotes,
} from '../src/config/bookGameDefaults';
import { BOX_DEPTH, BOX_WIDTH, HALF_L, HALF_W, PITCH_LENGTH } from '../src/config/pitchDimensions';
import { FootballSimulation, evaluateCornerPlan } from '../src/engine/FootballSimulation';
import { createInitialReferee, spawnRosterPlayers } from '../src/engine/MatchSnapshot';
import { pickSetPieceTakerAndWall, positionPlayersForSetPiece } from '../src/engine/RefereeSystem';
import { SeededRandom } from '../src/engine/SeededRandom';
import { SoundEngine } from '../src/engine/SoundEngine';
import { getTeamDir } from '../src/engine/mathUtils';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('Match rules, seeded simulation, low-FPS timestep, and save/load', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pickSetPieceTakerAndWall builds wall for FREE_KICK and zero wall for PENALTY 1v1', () => {
    const players = spawnRosterPlayers(145, () => 0.5);
    const fk = pickSetPieceTakerAndWall(players, 'FREE_KICK', 'home', 8, 2, 2);
    expect(fk.takerId).not.toBeNull();
    expect(fk.wallPlayerIds).toHaveLength(2);
    expect(fk.wallPlayerIds.every((id) => id.startsWith('away_'))).toBe(true);

    const pen = pickSetPieceTakerAndWall(players, 'PENALTY', 'home', HALF_L - 5.2, 0, 2);
    expect(pen.takerId).toBe('home_FW_R');
    expect(pen.wallPlayerIds).toHaveLength(0);

    const gk = pickSetPieceTakerAndWall(players, 'GOAL_KICK', 'away', HALF_L - 2.3, 0, 2);
    expect(gk.takerId).toBe('away_GK');
  });

  it('produces identical deterministic matches for identical seeds and diverges for different seeds', () => {
    const simA = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 'seed-alpha');
    const simB = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 'seed-alpha');
    const simC = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 'seed-beta');

    for (let i = 0; i < 600; i++) {
      simA.step(1 / 60);
      simB.step(1 / 60);
      simC.step(1 / 60);
    }

    const snapA = simA.exportMatchSnapshot();
    const snapB = simB.exportMatchSnapshot();
    const snapC = simC.exportMatchSnapshot();

    expect(simA.getRngState()).toBe(simB.getRngState());
    expect(snapA.homeScore).toBe(snapB.homeScore);
    expect(snapA.awayScore).toBe(snapB.awayScore);
    expect(snapA.clockSec).toBeCloseTo(snapB.clockSec, 6);
    expect(snapA.ball).toEqual(snapB.ball);
    expect(snapA.players).toEqual(snapB.players);
    expect(snapA.referee).toEqual(snapB.referee);

    // Different seed produces distinct trajectory/RNG state
    expect(simC.getRngState()).not.toBe(simA.getRngState());
  });

  it('maintains 1.0x simulation clock speed under low-FPS dt steps and handles halftime/fulltime transitions', () => {
    const shortCfg = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    shortCfg.referee.matchDurationSec = 120; // 60s per half

    const sim60Fps = new FootballSimulation(shortCfg, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 42);
    const simLowFps = new FootballSimulation(shortCfg, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 42);
    for (let i = 0; i < 1200; i++) {
      sim60Fps.step(1 / 60);
    }
    for (let i = 0; i < 200; i++) {
      simLowFps.step(0.1);
    }
    // At 10 FPS (dt=0.1s), simulation clock advances at ~1.0x pace (not 0.5x slow-motion from old 0.05s clamp!)
    // Across 20s wall-clock (even with kickoff + full-positioning throw-in pauses), active PLAY clock exceeds 10.0s and matches 60 FPS closely
    expect(simLowFps.clockSec).toBeGreaterThan(10.0);
    expect(Math.abs(simLowFps.clockSec - sim60Fps.clockSec)).toBeLessThan(1.5);
    expect(simLowFps.ball.x).toBeGreaterThanOrEqual(-HALF_L - 2.5);
    expect(simLowFps.ball.x).toBeLessThanOrEqual(HALF_L + 2.5);
    expect(simLowFps.players.every((p) => Number.isFinite(p.x) && Number.isFinite(p.z))).toBe(true);

    // Advance through Half 1 -> HALFTIME -> Half 2 -> FULLTIME
    let sawHalftime = false;
    let sawHalf2 = false;
    for (let i = 0; i < 2200; i++) {
      simLowFps.step(0.1);
      if (simLowFps.referee.phase === 'HALFTIME') sawHalftime = true;
      if (simLowFps.half === 2) sawHalf2 = true;
      if (simLowFps.referee.phase === 'FULLTIME') break;
    }

    expect(sawHalftime).toBe(true);
    expect(sawHalf2).toBe(true);
    expect(simLowFps.referee.phase).toBe('FULLTIME');
    expect(simLowFps.clockSec).toBe(120);
    // Half 2 swaps attacking directions
    expect(getTeamDir('home', 1)).toBe(1);
    expect(getTeamDir('home', 2)).toBe(-1);
    expect(getTeamDir('away', 1)).toBe(-1);
    expect(getTeamDir('away', 2)).toBe(1);
  }, 15000);

  it('exports and restores live match snapshot accurately while rejecting corrupted snapshots', () => {
    const sim1 = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 999);
    for (let i = 0; i < 420; i++) {
      sim1.step(1 / 60);
    }

    const snap = sim1.exportMatchSnapshot();
    const sim2 = new FootballSimulation(
      DEFAULT_BOOKGAME_CONFIG,
      new SoundEngine(),
      sim1.getShotNotes('home'),
      undefined,
      sim1.getPassNotes('home'),
      undefined,
      sim1.getDribbleNotes('home'),
      undefined,
      null,
      111,
      {
        home: {
          shotNotes: sim1.getShotNotes('home'),
          passNotes: sim1.getPassNotes('home'),
          dribbleNotes: sim1.getDribbleNotes('home'),
        },
        away: {
          shotNotes: sim1.getShotNotes('away'),
          passNotes: sim1.getPassNotes('away'),
          dribbleNotes: sim1.getDribbleNotes('away'),
        },
      }
    );
    const ok = sim2.restoreMatchSnapshot(snap);
    expect(ok).toBe(true);
    expect(sim2.getRngState()).toBe(sim1.getRngState());
    expect(sim2.clockSec).toBeCloseTo(sim1.clockSec, 6);
    expect(sim2.ball).toEqual(sim1.ball);

    // Further stepping matches identically
    for (let i = 0; i < 120; i++) {
      sim1.step(1 / 60);
      sim2.step(1 / 60);
    }
    expect(sim2.ball).toEqual(sim1.ball);
    expect(sim2.players).toEqual(sim1.players);

    // Corrupted snapshot is rejected cleanly without breaking current state
    const badSnap = structuredClone(snap);
    badSnap.ball.x = Number.NaN;
    expect(sim2.restoreMatchSnapshot(badSnap)).toBe(false);
  });

  it('migrates legacy configs, clamps bounds, and persists/expires localStorage snapshots cleanly', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    // 1. Legacy v1 migration (180s -> 360s) and v3 (600s -> 360s) -> v4
    const migrated = migrateSave({
      saveVersion: 1,
      referee: { matchDurationSec: 180 },
      gkAI: { handReachMeters: 0.82, angleNarrowStrength: 0.85, parryPowerThreshold: 16.5, rush1v1TriggerDist: 9.5 },
    });
    expect(migrated.saveVersion).toBe(CURRENT_SAVE_VERSION);
    expect(migrated.referee.matchDurationSec).toBe(DEFAULT_BOOKGAME_CONFIG.referee.matchDurationSec);
    expect(migrated.gkAI.handReachMeters).toBe(DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters);

    const migratedV3 = migrateSave({
      saveVersion: 3,
      referee: { matchDurationSec: 600 },
    });
    expect(migratedV3.saveVersion).toBe(CURRENT_SAVE_VERSION);
    expect(migratedV3.referee.matchDurationSec).toBe(360);

    // 2. Clamping out-of-range values
    const extreme = structuredClone(DEFAULT_BOOKGAME_CONFIG);
    extreme.outfieldAI.maxActivePressers = 99;
    extreme.physics.gravity = 999;
    const clamped = clampConfig(extreme);
    expect(clamped.outfieldAI.maxActivePressers).toBe(2);
    expect(clamped.physics.gravity).toBe(30);

    // 3. Config save/load roundtrip & corrupted JSON fallback
    saveBookGameConfig(clamped);
    expect(loadBookGameConfig().physics.gravity).toBe(30);
    storage.setItem(BOOKGAME_STORAGE_KEY, '{broken-json');
    expect(loadBookGameConfig()).toEqual(DEFAULT_BOOKGAME_CONFIG);

    // 4. Live snapshot persistence + 10-minute FULLTIME expiry
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 77);
    const snap = sim.exportMatchSnapshot();
    snap.referee = createInitialReferee('home');
    snap.referee.phase = 'PLAY';
    saveLiveMatchSnapshot(snap);
    expect(loadLiveMatchSnapshot()?.clockSec).toBe(snap.clockSec);

    snap.referee.phase = 'FULLTIME';
    snap.savedAt = Date.now() - 11 * 60 * 1000;
    storage.setItem(LIVE_MATCH_STORAGE_KEY, JSON.stringify(snap));
    expect(loadLiveMatchSnapshot()).toBeNull();
  });

  it('SeededRandom is deterministic across state restore and SoundEngine handles headless dispose safely', () => {
    const r1 = new SeededRandom('neon-pitch');
    const seq1 = [r1.next(), r1.next(), r1.next()];
    const savedState = r1.getState();
    const tail1 = [r1.next(), r1.next()];

    const r2 = new SeededRandom('other');
    r2.setState(savedState);
    expect([r2.next(), r2.next()]).toEqual(tail1);
    expect(seq1.every((v) => v >= 0 && v < 1)).toBe(true);

    const sound = new SoundEngine();
    expect(() => {
      sound.playWhistle(true);
      sound.playKick(0.7);
      sound.playPostClang();
      sound.playGoalCheer();
      sound.dispose();
      sound.dispose();
    }).not.toThrow();
    expect(HALF_W).toBeGreaterThan(0);
  });

  it('migrates legacy v1 notes into home without deleting v1 keys and keeps home/away isolated across reloads', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const legacyShot = [
      {
        situationKey: 'CLOSE|CENTER|GK_SET|OPEN',
        situationLabel: 'Legacy Shot',
        status: 'ACTIVE',
        activeStyle: 'PLACED_LIGHT',
        avoidStyles: [],
        points: 6,
        howScored: 'Đặt lòng nhẹ chuẩn xác (6/10đ)',
        successCount: 3,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ];
    const legacyPass = [
      {
        situationKey: 'SHORT|OPEN|CLEAR_LANE|BUILD',
        situationLabel: 'Legacy Pass',
        status: 'ACTIVE',
        activeStyle: 'SHORT_SAFE',
        avoidStyles: [],
        points: 4,
        speedAdjustMult: 1.07,
        lastReason: 'OK',
        lessonNote: 'Lesson',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ];
    const legacyDribble = [
      {
        situationKey: 'MIDFIELD|OPEN|LANE_OPEN',
        situationLabel: 'Legacy Dribble',
        status: 'ACTIVE',
        activeStyle: 'SPACE_ADVANCE',
        avoidStyles: [],
        points: 2,
        lastReason: 'OK',
        lessonNote: 'Lesson',
        successCount: 1,
        failCount: 0,
        failStreak: 0,
        lastUpdatedAt: 1000,
      },
    ];

    storage.setItem(SHOT_NOTES_STORAGE_KEY, JSON.stringify(legacyShot));
    storage.setItem(PASS_NOTES_STORAGE_KEY, JSON.stringify(legacyPass));
    storage.setItem(DRIBBLE_NOTES_STORAGE_KEY, JSON.stringify(legacyDribble));

    // Legacy v1 migrates safely into home while away stays clean
    expect(loadShotNotes('home')).toHaveLength(1);
    expect(loadPassNotes('home')).toHaveLength(1);
    expect(loadDribbleNotes('home')).toHaveLength(1);
    expect(loadShotNotes('away')).toEqual([]);
    expect(loadPassNotes('away')).toEqual([]);
    expect(loadDribbleNotes('away')).toEqual([]);

    // Legacy v1 keys MUST remain untouched in localStorage
    expect(storage.getItem(SHOT_NOTES_STORAGE_KEY)).not.toBeNull();
    expect(storage.getItem(PASS_NOTES_STORAGE_KEY)).not.toBeNull();
    expect(storage.getItem(DRIBBLE_NOTES_STORAGE_KEY)).not.toBeNull();

    // Clearing home stores explicit [] in v2 so legacy v1 does not re-migrate on reload
    saveShotNotes([], 'home');
    savePassNotes([], 'home');
    saveDribbleNotes([], 'home');
    expect(loadShotNotes('home')).toEqual([]);
    expect(loadPassNotes('home')).toEqual([]);
    expect(loadDribbleNotes('home')).toEqual([]);
    expect(storage.getItem(SHOT_NOTES_STORAGE_KEY)).not.toBeNull();

    // Saving away notes does not affect home and persists across reloads
    saveShotNotes(
      [
        {
          situationKey: 'BOX_EDGE|ANGLED|GK_SET|OPEN',
          situationLabel: 'Away Finesse',
          status: 'ACTIVE',
          activeStyle: 'FINESSE_CURVE',
          avoidStyles: [],
          points: 8,
          howScored: 'Xoáy cứa lòng (8/10đ)',
          successCount: 4,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: 2000,
        },
      ],
      'away'
    );
    expect(loadShotNotes('home')).toEqual([]);
    expect(loadShotNotes('away')).toHaveLength(1);
    expect(loadShotNotes('away')[0].activeStyle).toBe('FINESSE_CURVE');
    expect(storage.getItem(SHOT_NOTES_TEAM_STORAGE_KEYS.away)).not.toBeNull();
    expect(storage.getItem(PASS_NOTES_TEAM_STORAGE_KEYS.home)).toBe('[]');
    expect(storage.getItem(DRIBBLE_NOTES_TEAM_STORAGE_KEYS.home)).toBe('[]');

    // styleStats per-style breakdown survives localStorage save/load roundtrips
    saveShotNotes(
      [
        {
          situationKey: 'MID|OPEN|GK_SET|OPEN',
          situationLabel: 'Per-style roundtrip',
          status: 'AVOID_FAILED',
          activeStyle: 'FINESSE_CURVE',
          avoidStyles: ['LOW_DRIVEN'],
          points: 2,
          howScored: 'Xoáy cứa lòng (2/10đ)',
          successCount: 1,
          failCount: 2,
          failStreak: 0,
          lastUpdatedAt: 3000,
          styleStats: {
            LOW_DRIVEN: { successCount: 0, failCount: 2 },
            FINESSE_CURVE: { successCount: 1, failCount: 0 },
          },
        },
      ],
      'home'
    );
    const reloaded = loadShotNotes('home');
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].version).toBe(CURRENT_NOTES_VERSION);
    expect(reloaded[0].styleStats).toEqual({
      LOW_DRIVEN: { successCount: 0, failCount: 2 },
      FINESSE_CURVE: { successCount: 1, failCount: 0 },
    });
  });

  it('P2 #4: unifies Shot/Pass/Dribble versioning, migrates invalid styles/types safely, and handles corrupt storage without deleting legacy keys', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    // 1. Legacy v1 array with missing version, ground VOLLEY_HEADER, wrong field types, and invalid avoidStyles
    const legacyShotRaw = JSON.stringify([
      {
        situationKey: 'MID|OPEN|GK_SET|OPEN',
        situationLabel: 'Legacy Shot',
        status: 'ACTIVE',
        activeStyle: 'VOLLEY_HEADER',
        avoidStyles: ['LOW_DRIVEN', 'BAD_STYLE', 'LOW_DRIVEN'],
        points: '6',
        successCount: '3',
        failCount: -4,
        failStreak: 'bad',
        lastUpdatedAt: 1500,
      },
      {
        situationKey: '', // invalid empty key -> dropped safely
        activeStyle: 'PLACED_LIGHT',
      },
    ]);
    // 2. Envelope-wrapped pass notes (version 1) with invalid activeStyle & out-of-range speedAdjustMult
    const legacyPassEnvelope = JSON.stringify({
      version: 1,
      notes: [
        {
          situationKey: 'SHORT|OPEN|CLEAR_LANE|BUILD',
          situationLabel: 'Wrapped Pass',
          status: 'ACTIVE',
          activeStyle: 'NON_EXISTENT_PASS_STYLE',
          avoidStyles: ['MEDIUM_RELAY', 'FAKE_PASS'],
          points: 8,
          speedAdjustMult: 9.9,
          successCount: 4,
          failCount: 0,
          failStreak: 0,
          lastUpdatedAt: 1600,
        },
      ],
    });
    // 3. Dribble note missing points/status/label with corrupted avoidStyles & styleStats
    const legacyDribbleRaw = JSON.stringify([
      {
        situationKey: 'MIDFIELD|OPEN|LANE_OPEN',
        activeStyle: 'SPACE_ADVANCE',
        avoidStyles: ['SPACE_ADVANCE', 'NOT_A_STYLE'],
        successCount: 2,
        failCount: 'NaN',
        failStreak: 0,
        styleStats: {
          SPACE_ADVANCE: { successCount: 2, failCount: 0 },
          INVALID_STYLE: { successCount: 99, failCount: 1 },
        },
        lastUpdatedAt: 1700,
      },
    ]);

    storage.setItem(SHOT_NOTES_STORAGE_KEY, legacyShotRaw);
    storage.setItem(PASS_NOTES_STORAGE_KEY, legacyPassEnvelope);
    storage.setItem(DRIBBLE_NOTES_STORAGE_KEY, legacyDribbleRaw);

    const shots = loadShotNotes('home');
    expect(shots).toHaveLength(1);
    expect(shots[0].version).toBe(CURRENT_NOTES_VERSION);
    expect(shots[0].activeStyle).not.toBe('VOLLEY_HEADER'); // legacy ground VOLLEY_HEADER safely migrated
    expect(shots[0].avoidStyles).toEqual(['LOW_DRIVEN']);
    expect(shots[0].points).toBe(6);
    expect(shots[0].successCount).toBe(3);
    expect(shots[0].failCount).toBe(0);
    expect(shots[0].failStreak).toBe(0);

    const passes = loadPassNotes('home');
    expect(passes).toHaveLength(1);
    expect(passes[0].version).toBe(CURRENT_NOTES_VERSION);
    expect(passes[0].activeStyle).toBe('SHORT_SAFE'); // fell back cleanly without fake points
    expect(passes[0].points).toBe(0);
    expect(passes[0].speedAdjustMult).toBeLessThanOrEqual(1.18);
    expect(passes[0].avoidStyles).toEqual(['MEDIUM_RELAY']);

    const dribbles = loadDribbleNotes('home');
    expect(dribbles).toHaveLength(1);
    expect(dribbles[0].version).toBe(CURRENT_NOTES_VERSION);
    expect(dribbles[0].activeStyle).toBe('SPACE_ADVANCE');
    expect(dribbles[0].avoidStyles).toEqual([]); // activeStyle & invalid entry stripped
    expect(dribbles[0].points).toBe(0);
    expect(dribbles[0].failCount).toBe(0);
    expect(dribbles[0].styleStats).toEqual({
      SPACE_ADVANCE: { successCount: 2, failCount: 0 },
    });

    // Legacy v1 storage keys remain completely intact after migration
    expect(storage.getItem(SHOT_NOTES_STORAGE_KEY)).toBe(legacyShotRaw);
    expect(storage.getItem(PASS_NOTES_STORAGE_KEY)).toBe(legacyPassEnvelope);
    expect(storage.getItem(DRIBBLE_NOTES_STORAGE_KEY)).toBe(legacyDribbleRaw);

    // Corrupted JSON or non-array payloads fall back to [] safely without crashing or deleting corrupt raw string
    storage.setItem(SHOT_NOTES_TEAM_STORAGE_KEYS.away, '{broken-json');
    storage.setItem(PASS_NOTES_TEAM_STORAGE_KEYS.away, '{"notNotes":true}');
    storage.setItem(DRIBBLE_NOTES_TEAM_STORAGE_KEYS.away, '12345');
    expect(loadShotNotes('away')).toEqual([]);
    expect(loadPassNotes('away')).toEqual([]);
    expect(loadDribbleNotes('away')).toEqual([]);
    expect(storage.getItem(SHOT_NOTES_TEAM_STORAGE_KEYS.away)).toBe('{broken-json');
  });

  it('migrates and clamps v0.13.0 dribbleToCloseShotDist without wiping legacy BookGame settings', () => {
    expect(DEFAULT_BOOKGAME_CONFIG.outfieldAI.dribbleToCloseShotDist).toBe(10.5);

    const legacyMigrated = migrateSave({
      saveVersion: 1,
      outfieldAI: {
        shotThreshold: 0.44,
      },
    });
    expect(legacyMigrated.outfieldAI.shotThreshold).toBe(0.44);
    expect(legacyMigrated.outfieldAI.dribbleToCloseShotDist).toBe(10.5);

    const clampedLow = clampConfig({
      ...DEFAULT_BOOKGAME_CONFIG,
      outfieldAI: {
        ...DEFAULT_BOOKGAME_CONFIG.outfieldAI,
        dribbleToCloseShotDist: -5,
      },
    });
    const clampedHigh = clampConfig({
      ...DEFAULT_BOOKGAME_CONFIG,
      outfieldAI: {
        ...DEFAULT_BOOKGAME_CONFIG.outfieldAI,
        dribbleToCloseShotDist: 99,
      },
    });
    expect(clampedLow.outfieldAI.dribbleToCloseShotDist).toBe(0);
    expect(clampedHigh.outfieldAI.dribbleToCloseShotDist).toBe(15);
  });

  it('completes 3 full 2-half seeded matches without NaN coordinates or stuck states', () => {
    for (const seed of [101, 202, 303]) {
      const cfg = {
        ...DEFAULT_BOOKGAME_CONFIG,
        referee: {
          ...DEFAULT_BOOKGAME_CONFIG.referee,
          matchDurationSec: 90,
        },
      };
      const sim = new FootballSimulation(
        cfg,
        new SoundEngine(),
        [],
        undefined,
        [],
        undefined,
        [],
        undefined,
        null,
        seed
      );
      let steps = 0;
      while (sim.referee.phase !== 'FULLTIME' && steps < 4000) {
        sim.step(0.05);
        steps++;
      }
      expect(sim.referee.phase).toBe('FULLTIME');
      expect(sim.half).toBe(2);
      expect(Number.isFinite(sim.ball.x) && Number.isFinite(sim.ball.y) && Number.isFinite(sim.ball.z)).toBe(true);
      for (const p of sim.players) {
        expect(Number.isFinite(p.x) && Number.isFinite(p.z) && Number.isFinite(p.vx) && Number.isFinite(p.vz)).toBe(true);
      }
    }
  }, 15000);

  it('losslessly migrates and merges fragmented 8-part & long-range AIShotNote records into compact canonical keys', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const fragmentedNotes = [
      // Left-wing & right-wing BOX_EDGE notes -> merge into BOX_EDGE|ANGLED|GK_SET|OPEN
      {
        version: 2,
        situationKey: 'BOX_EDGE|ANGLED|GK_SET|OPEN|ATK_THIRD|LEFT_WING|D10M|A30',
        situationLabel: 'Old Left Wing 10m',
        status: 'ACTIVE',
        activeStyle: 'FINESSE_CURVE',
        avoidStyles: [],
        points: 4,
        howScored: '2 goals',
        successCount: 2,
        failCount: 0,
        failStreak: 0,
        styleStats: { FINESSE_CURVE: { successCount: 2, failCount: 0 } },
        lastUpdatedAt: 1000,
      },
      {
        version: 2,
        situationKey: 'BOX_EDGE|ANGLED|GK_SET|OPEN|ATK_THIRD|RIGHT_WING|D12M|A30',
        situationLabel: 'Old Right Wing 12m',
        status: 'ACTIVE',
        activeStyle: 'LOW_DRIVEN',
        avoidStyles: ['POWER_ROCKET'],
        points: 2,
        howScored: '1 goal',
        successCount: 1,
        failCount: 1,
        failStreak: 0,
        styleStats: {
          LOW_DRIVEN: { successCount: 1, failCount: 0 },
          POWER_ROCKET: { successCount: 0, failCount: 1 },
        },
        lastUpdatedAt: 2000,
      },
      // 3 fragmented LONG_RANGE notes -> collapse into LONG_RANGE|GK_SET
      {
        version: 2,
        situationKey: 'LONG_RANGE|CENTER|GK_SET|OPEN|MID_THIRD|CENTER|D18M|A0',
        situationLabel: 'Mid 18m',
        status: 'ACTIVE',
        activeStyle: 'POWER_ROCKET',
        avoidStyles: [],
        points: 2,
        howScored: 'Long shot goal',
        successCount: 1,
        failCount: 0,
        failStreak: 0,
        styleStats: { POWER_ROCKET: { successCount: 1, failCount: 0 } },
        lastUpdatedAt: 1500,
      },
      {
        version: 2,
        situationKey: 'LONG_RANGE|ANGLED|GK_SET|PRESSED|OWN_HALF|LEFT_WING|D26M|A15',
        situationLabel: 'Own half 26m',
        status: 'AVOID_FAILED',
        activeStyle: 'FINESSE_CURVE',
        avoidStyles: ['LOW_DRIVEN'],
        points: 0,
        howScored: 'Missed',
        successCount: 0,
        failCount: 2,
        failStreak: 2,
        styleStats: { LOW_DRIVEN: { successCount: 0, failCount: 2 } },
        lastUpdatedAt: 1600,
      },
      {
        version: 2,
        situationKey: 'LONG_RANGE|ANGLED|GK_SET|OPEN',
        situationLabel: 'Legacy Long Range',
        status: 'ACTIVE',
        activeStyle: 'POWER_ROCKET',
        avoidStyles: [],
        points: 2,
        howScored: 'Legacy goal',
        successCount: 1,
        failCount: 0,
        failStreak: 0,
        styleStats: { POWER_ROCKET: { successCount: 1, failCount: 0 } },
        lastUpdatedAt: 1800,
      },
    ];

    storage.setItem(SHOT_NOTES_TEAM_STORAGE_KEYS.home, JSON.stringify(fragmentedNotes));
    const compacted = loadShotNotes('home');

    expect(compacted).toHaveLength(2);

    const boxEdge = compacted.find((n) => n.situationKey === 'BOX_EDGE|ANGLED|GK_SET|OPEN')!;
    expect(boxEdge).toBeDefined();
    expect(boxEdge.successCount).toBe(3);
    expect(boxEdge.failCount).toBe(1);
    expect(boxEdge.points).toBe(6);
    expect(boxEdge.activeStyle).toBe('FINESSE_CURVE');
    expect(boxEdge.avoidStyles).toEqual(['POWER_ROCKET']);
    expect(boxEdge.styleStats).toEqual({
      FINESSE_CURVE: { successCount: 2, failCount: 0 },
      LOW_DRIVEN: { successCount: 1, failCount: 0 },
      POWER_ROCKET: { successCount: 0, failCount: 1 },
    });

    const longRange = compacted.find((n) => n.situationKey === 'LONG_RANGE|GK_SET')!;
    expect(longRange).toBeDefined();
    expect(longRange.successCount).toBe(2);
    expect(longRange.failCount).toBe(2);
    expect(longRange.points).toBe(3);
    expect(longRange.activeStyle).toBe('POWER_ROCKET');
    expect(longRange.styleStats?.POWER_ROCKET).toEqual({ successCount: 2, failCount: 0 });
    expect(longRange.styleStats?.LOW_DRIVEN).toEqual({ successCount: 0, failCount: 2 });

    // Persisted back to localStorage automatically in compacted form
    const storedAfter = JSON.parse(storage.getItem(SHOT_NOTES_TEAM_STORAGE_KEYS.home)!);
    expect(storedAfter).toHaveLength(2);
  });

  it('never ejects GK with red card, tracks per-match hidden card notes cleanly, and resets on resetMatch', () => {
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 4141);
    const homeGK = sim.players.find((p) => p.id === 'home_GK')!;
    const awayMF = sim.players.find((p) => p.id === 'away_MF')!;
    const hooks = (sim as unknown as {
      createOutfieldHooks: () => { onYellowCard: (id: string) => void };
    }).createOutfieldHooks();

    hooks.onYellowCard(homeGK.id);
    hooks.onYellowCard(homeGK.id);
    hooks.onYellowCard(homeGK.id);
    expect(sim.referee.yellowCards[homeGK.id]).toBe(3);
    expect(sim.referee.hiddenCardNotes?.[homeGK.id]).toBe(3);
    expect(sim.referee.redCards?.[homeGK.id]).toBeUndefined();
    expect(homeGK.isEjected).toBe(false);

    hooks.onYellowCard(awayMF.id);
    expect(sim.referee.hiddenCardNotes?.[awayMF.id]).toBe(1);
    expect(awayMF.isEjected).toBe(false);

    sim.resetMatch();
    expect(sim.referee.yellowCards[homeGK.id]).toBeUndefined();
    expect(sim.referee.hiddenCardNotes?.[homeGK.id]).toBeUndefined();
    expect(sim.referee.yellowCards[awayMF.id]).toBeUndefined();
    expect(sim.referee.hiddenCardNotes?.[awayMF.id]).toBeUndefined();
    expect(homeGK.isEjected).toBe(false);
    expect(awayMF.isEjected).toBe(false);
  });

  it('waits for all players to reach set-piece positions before referee blows resume whistle on FREE_KICK and THROW_IN', () => {
    const sound = new SoundEngine();
    const whistleSpy = vi.spyOn(sound, 'playWhistle');
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, sound, [], undefined, [], undefined, [], undefined, null, 5151);

    // 1. FREE_KICK: place players far away from their slots -> referee must hold until everyone arrives, then blow whistle(false)
    const startSetPiece = (sim as unknown as {
      startSetPiece: (phase: 'FREE_KICK' | 'THROW_IN', team: 'home' | 'away', x: number, z: number, label: string) => void;
    }).startSetPiece.bind(sim);
    startSetPiece('FREE_KICK', 'home', 4.0, 2.0, 'Đá phạt trực tiếp');
    whistleSpy.mockClear();

    const awayFWR = sim.players.find((p) => p.id === 'away_FW_R')!;
    awayFWR.x = -HALF_L + 2.0;
    awayFWR.z = -HALF_W + 1.5;

    // Advance past phaseTimer (1.15s) -> still waiting because awayFWR & teammates are moving to position
    for (let i = 0; i < 80; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('FREE_KICK');
    expect(whistleSpy).not.toHaveBeenCalledWith(false);

    // Keep stepping until all players settle and referee blows the resume whistle
    for (let i = 0; i < 160 && sim.referee.phase === 'FREE_KICK'; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('PLAY');
    expect(whistleSpy).toHaveBeenCalledWith(false);

    // 2. THROW_IN: taker cannot observe/pass while teammates/opponents are far from set-piece positions before resume whistle
    startSetPiece('THROW_IN', 'away', -2.0, HALF_W, 'Đá biên cho Đội Đỏ');
    whistleSpy.mockClear();
    const homeFWR = sim.players.find((p) => p.id === 'home_FW_R')!;
    homeFWR.x = HALF_L - 2.0;
    homeFWR.z = -HALF_W + 1.5;

    for (let i = 0; i < 50; i++) {
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('THROW_IN');
    expect(whistleSpy).not.toHaveBeenCalledWith(false);

    for (let i = 0; i < 200 && whistleSpy.mock.calls.filter((c) => c[0] === false).length === 0; i++) {
      sim.step(1 / 60);
    }
    expect(whistleSpy).toHaveBeenCalledWith(false);
  });

  it('v0.25.0: CORNER picks closest non-CB taker and waits for taker arrival before blowing resume whistle (no teleport)', () => {
    const sound = new SoundEngine();
    const whistleSpy = vi.spyOn(sound, 'playWhistle');
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, sound, [], undefined, [], undefined, [], undefined, null, 7777);

    const startSetPiece = (sim as unknown as {
      startSetPiece: (phase: 'CORNER', team: 'home' | 'away', x: number, z: number, label: string) => void;
    }).startSetPiece.bind(sim);

    // Place corner kick at attacking right corner; CB is closest to corner, MF/FW_R are far away
    const cornerX = HALF_L;
    const cornerZ = HALF_W;
    const homeCB = sim.players.find((p) => p.id === 'home_CB')!;
    const homeMF = sim.players.find((p) => p.id === 'home_MF')!;
    const homeFWR = sim.players.find((p) => p.id === 'home_FW_R')!;
    const homeFWL = sim.players.find((p) => p.id === 'home_FW_L')!;
    homeCB.x = HALF_L - 1.5;
    homeCB.z = HALF_W - 1.2;
    homeFWR.x = -2.0;
    homeFWR.z = -3.0;
    homeMF.x = -4.0;
    homeMF.z = -5.0;
    homeFWL.x = -6.0;
    homeFWL.z = -6.0;

    startSetPiece('CORNER', 'home', cornerX, cornerZ, 'Phạt góc cho Đội Xanh');
    whistleSpy.mockClear();

    // Closest non-CB (home_FW_R) should take the corner, not CB
    expect(sim.referee.takerId).toBe(homeFWR.id);

    // Step past old 3.4s waitCap (~210 ticks -> 3.5s) while taker is still sprinting across pitch from (-2, -3)
    for (let i = 0; i < 150; i++) {
      sim.step(1 / 60);
    }
    const distAtMidRun = Math.hypot(homeFWR.x - cornerX, homeFWR.z - cornerZ);
    if (distAtMidRun > 1.0) {
      expect(sim.referee.phase).toBe('CORNER');
      expect(whistleSpy).not.toHaveBeenCalledWith(false);
    }

    let lastDistBeforeWhistle = distAtMidRun;
    for (let i = 0; i < 360 && sim.referee.phase === 'CORNER'; i++) {
      lastDistBeforeWhistle = Math.hypot(homeFWR.x - cornerX, homeFWR.z - cornerZ);
      sim.step(1 / 60);
    }
    expect(sim.referee.phase).toBe('PLAY');
    expect(whistleSpy).toHaveBeenCalledWith(false);
    // Must have physically reached corner spot before whistle/kick (zero mid-run teleport)
    expect(lastDistBeforeWhistle).toBeLessThanOrEqual(1.1);
  });

  it('v0.26.0: sets 360s default match (180s per half, 2 halves = 6 min) and resets all simulation/player timers cleanly on Replay without freezing', { timeout: 20000 }, () => {
    expect(DEFAULT_BOOKGAME_CONFIG.referee.matchDurationSec).toBe(360);

    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 260);
    // Advance until halftime after 180s active PLAY clock (accounting for set-piece & celebration clock pauses)
    let halfReached = false;
    for (let i = 0; i < 320 * 60; i++) {
      sim.step(1 / 60);
      if (sim.half === 2) {
        halfReached = true;
        break;
      }
    }
    expect(halfReached).toBe(true);
    expect(sim.clockSec).toBeLessThan(200);

    // Dirty player dive & fatigue state, then call resetMatch ("Chơi lại")
    const gk = sim.players.find((p) => p.role === 'GK')!;
    const fw = sim.players.find((p) => p.role === 'FW_R')!;
    gk.gkDiveTargetY = 1.82;
    gk.actionDuration = 1.14;
    gk.actionTimer = 0.85;
    fw.stamina = 12;

    sim.resetMatch();
    expect(sim.half).toBe(1);
    expect(sim.clockSec).toBe(0);
    expect(sim.referee.phase).toBe('KICKOFF');
    expect(gk.gkDiveTargetY).toBeUndefined();
    expect(gk.actionDuration).toBe(0);
    expect(fw.stamina).toBe(100);

    // Verify stepping immediately runs players cleanly without freeze
    const startClock = sim.clockSec;
    for (let i = 0; i < 180; i++) {
      sim.step(1 / 60);
    }
    expect(sim.clockSec).toBeGreaterThan(startClock + 1.0);
    expect(sim.referee.phase).toBe('PLAY');
  });

  it('v0.27.0: enforces symmetric tactical corner setup for Home/Away (MF & FW takers), deep CB cover, fronting marks, high counter FWs, and full-positioning wait', () => {
    for (const atkTeam of ['home', 'away'] as const) {
      const defTeam = atkTeam === 'home' ? 'away' : 'home';
      const atkDir = getTeamDir(atkTeam, 1);
      const defDir = -atkDir;
      const oppGoalX = atkDir * HALF_L;
      const ownGoalX = -atkDir * HALF_L;
      const cornerZ = atkTeam === 'home' ? HALF_W : -HALF_W;
      const cornerSign = Math.sign(cornerZ);

      // Case 1: MF takes corner -> FW_R near/central box, FW_L far post (cột 2), CB deep at own 1/4 pitch
      const playersMF = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      const refMF = createInitialReferee(atkTeam);
      refMF.phase = 'CORNER';
      refMF.setPieceTeam = atkTeam;
      refMF.setPiecePos = { x: oppGoalX, y: 0.13, z: cornerZ };
      refMF.takerId = `${atkTeam}_MF`;

      let ready = false;
      for (let i = 0; i < 360; i++) {
        ready = positionPlayersForSetPiece(playersMF, refMF, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60);
      }
      expect(ready).toBe(true);

      const atkCB = playersMF.find((p) => p.id === `${atkTeam}_CB`)!;
      const atkFWR = playersMF.find((p) => p.id === `${atkTeam}_FW_R`)!;
      const atkFWL = playersMF.find((p) => p.id === `${atkTeam}_FW_L`)!;
      const atkMF = playersMF.find((p) => p.id === `${atkTeam}_MF`)!;
      const defGK = playersMF.find((p) => p.id === `${defTeam}_GK`)!;
      const defCB = playersMF.find((p) => p.id === `${defTeam}_CB`)!;
      const defMF = playersMF.find((p) => p.id === `${defTeam}_MF`)!;
      const defFWL = playersMF.find((p) => p.id === `${defTeam}_FW_L`)!;
      const defFWR = playersMF.find((p) => p.id === `${defTeam}_FW_R`)!;

      // Attacking CB holds own 1/4 pitch (~9m from own goal)
      const cbDistFromOwn = (atkCB.x - ownGoalX) * atkDir;
      expect(cbDistFromOwn).toBeGreaterThan(PITCH_LENGTH * 0.25 - 1.5);
      expect(cbDistFromOwn).toBeLessThan(PITCH_LENGTH * 0.25 + 1.5);

      // Two attacking FWs inside box (near + far post cột 2)
      expect((oppGoalX - atkFWR.x) * atkDir).toBeLessThan(BOX_DEPTH);
      expect((oppGoalX - atkFWL.x) * atkDir).toBeLessThan(BOX_DEPTH);
      expect(atkFWL.z * cornerSign).toBeLessThan(-1.2);

      // Defending GK stands moderately high level with box attackers (2.55..3.55m off line)
      const gkDepth = (oppGoalX - defGK.x) * atkDir;
      expect(gkDepth).toBeGreaterThanOrEqual(2.4);
      expect(gkDepth).toBeLessThanOrEqual(3.8);

      // Defending CB fronts primary box attacker (closer to corner flag than attacker)
      const cbToCorner = Math.hypot(oppGoalX - defCB.x, cornerZ - defCB.z);
      const primaryToCorner = Math.hypot(oppGoalX - atkFWR.x, cornerZ - atkFWR.z);
      expect(defCB.markingTargetId).toBe(atkFWR.id);
      expect(cbToCorner).toBeLessThan(primaryToCorner - 0.5);

      // Defending MF marks far-post (cột 2) FW
      expect(defMF.markingTargetId).toBe(atkFWL.id);
      expect(Math.hypot(defMF.x - atkFWL.x, defMF.z - atkFWL.z)).toBeLessThan(1.75);

      // Both defending FWs stay high and wide waiting for counter-attack
      expect(defFWL.x * defDir).toBeGreaterThan(3.0);
      expect(defFWR.x * defDir).toBeGreaterThan(3.0);
      expect(Math.sign(defFWL.z)).toBe(-Math.sign(defFWR.z));
      expect(Math.abs(defFWL.z)).toBeGreaterThan(4.0);
      expect(Math.abs(defFWR.z)).toBeGreaterThan(4.0);

      // Corner planner never picks deep CB as receiver
      const plan = evaluateCornerPlan(atkMF, playersMF, 1, DEFAULT_BOOKGAME_CONFIG, 0.13);
      expect(plan.receiver?.id).not.toBe(atkCB.id);

      // Case 2: FW_R takes corner -> FW_L at cột 2, MF at edge-of-box support marked by defending MF
      const playersFW = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      const refFW = createInitialReferee(atkTeam);
      refFW.phase = 'CORNER';
      refFW.setPieceTeam = atkTeam;
      refFW.setPiecePos = { x: oppGoalX, y: 0.13, z: cornerZ };
      refFW.takerId = `${atkTeam}_FW_R`;

      for (let i = 0; i < 360; i++) {
        positionPlayersForSetPiece(playersFW, refFW, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60);
      }
      const atkFWL2 = playersFW.find((p) => p.id === `${atkTeam}_FW_L`)!;
      const atkMF2 = playersFW.find((p) => p.id === `${atkTeam}_MF`)!;
      const defCB2 = playersFW.find((p) => p.id === `${defTeam}_CB`)!;
      const defMF2 = playersFW.find((p) => p.id === `${defTeam}_MF`)!;
      expect((oppGoalX - atkFWL2.x) * atkDir).toBeLessThan(BOX_DEPTH);
      expect((oppGoalX - atkMF2.x) * atkDir).toBeGreaterThan(BOX_DEPTH);
      expect(defCB2.markingTargetId).toBe(atkFWL2.id);
      expect(defMF2.markingTargetId).toBe(atkMF2.id);

      // Moving one non-taker far from slot returns false so referee waits before whistling
      defFWL.x = oppGoalX - atkDir * 2.0;
      expect(positionPlayersForSetPiece(playersMF, refMF, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60)).toBe(false);
    }
  });

  it('v0.29.0: resetMatch clears stale tackleCooldownUntilById & lastScanSightById so kickoff receiver never freezes after replay', () => {
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2901);
    const runtime = (sim as unknown as {
      outfieldRuntime: {
        tackleCooldownUntilById?: Record<string, number>;
        lastScanSightById?: Record<string, Record<string, number>>;
      };
    }).outfieldRuntime;

    // Simulate late-match stale cooldowns surviving before Replay
    runtime.tackleCooldownUntilById = { home_MF: 180.8, away_MF: 180.8, home_CB: 180.8, away_CB: 180.8 };
    runtime.lastScanSightById = { home_MF: { away_FW_L: 180.2 }, away_MF: { home_FW_R: 180.2 } };

    sim.resetMatch();
    const afterRuntime = (sim as unknown as {
      outfieldRuntime: {
        tackleCooldownUntilById?: Record<string, number>;
        lastScanSightById?: Record<string, Record<string, number>>;
      };
    }).outfieldRuntime;
    expect(afterRuntime.tackleCooldownUntilById).toEqual({});
    expect(afterRuntime.lastScanSightById).toEqual({});

    // Step through kickoff + early live play and ensure the ball never remains frozen in place
    let maxBallDisplacement = 0;
    let lastX = sim.ball.x;
    let lastZ = sim.ball.z;
    let frozenPlayTicks = 0;
    for (let i = 0; i < 360; i++) {
      sim.step(1 / 60);
      if (sim.referee.phase === 'PLAY') {
        const moved = Math.hypot(sim.ball.x - lastX, sim.ball.z - lastZ);
        maxBallDisplacement = Math.max(maxBallDisplacement, moved);
        if (moved < 0.005) frozenPlayTicks++;
        else frozenPlayTicks = 0;
        lastX = sim.ball.x;
        lastZ = sim.ball.z;
      }
    }
    expect(maxBallDisplacement).toBeGreaterThan(0.08);
    expect(frozenPlayTicks).toBeLessThan(120);
  });

  it('v0.29.0: enforces symmetric final-third THROW_IN formation (2-in-box, CB deep, GK step-up, 4-man marking, live drift, and non-CB opp-half taker)', () => {
    for (const atkTeam of ['home', 'away'] as const) {
      const defTeam = atkTeam === 'home' ? 'away' : 'home';
      const atkDir = atkTeam === 'home' ? 1 : -1;
      const defDir = -atkDir;
      const ownGoalX = -atkDir * HALF_L;
      const oppGoalX = atkDir * HALF_L;
      const spX = oppGoalX - atkDir * 4.5; // inside final third (>= HALF_L - 8.5)
      const spZ = atkDir * HALF_W;

      // Pick-taker check: CB excluded on opponent-half THROW_IN even when standing right on the spot
      const pickRoster = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      for (const p of pickRoster) {
        if (p.team === atkTeam && p.role === 'CB') {
          p.x = spX;
          p.z = spZ - atkDir * 0.2;
        } else if (p.team === atkTeam && p.role !== 'GK') {
          p.x = 0;
          p.z = 0;
        }
      }
      const picked = pickSetPieceTakerAndWall(pickRoster, 'THROW_IN', atkTeam, spX, spZ, DEFAULT_BOOKGAME_CONFIG);
      expect(picked.takerId).not.toBe(`${atkTeam}_CB`);

      // Case 1 (MF takes) & Case 2 (FW_R takes): both post 2 attackers inside opponent box
      for (const takerRole of ['MF', 'FW_R'] as const) {
        const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
        const ref = createInitialReferee(atkTeam);
        ref.phase = 'THROW_IN';
        ref.setPieceTeam = atkTeam;
        ref.setPiecePos = { x: spX, y: 0.13, z: spZ };
        ref.takerId = `${atkTeam}_${takerRole}`;

        for (let i = 0; i < 420; i++) {
          positionPlayersForSetPiece(players, ref, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, 0);
        }

        const inBoxAttackers = players.filter(
          (p) =>
            p.team === atkTeam &&
            p.role !== 'GK' &&
            (oppGoalX - p.x) * atkDir < BOX_DEPTH &&
            Math.abs(p.z) < BOX_WIDTH * 0.5
        );
        expect(inBoxAttackers.length).toBe(2);

        const atkCB = players.find((p) => p.id === `${atkTeam}_CB`)!;
        expect((atkCB.x - ownGoalX) * atkDir).toBeLessThanOrEqual(PITCH_LENGTH * 0.25 + 0.30);

        const defGK = players.find((p) => p.id === `${defTeam}_GK`)!;
        const defCB = players.find((p) => p.id === `${defTeam}_CB`)!;
        const defMF = players.find((p) => p.id === `${defTeam}_MF`)!;
        const defFWs = players.filter((p) => p.team === defTeam && (p.role === 'FW_L' || p.role === 'FW_R'));
        expect((defGK.x - oppGoalX) * defDir).toBeGreaterThanOrEqual(2.2);
        expect((defCB.x - oppGoalX) * defDir).toBeLessThanOrEqual(BOX_DEPTH + 0.1);
        expect(defCB.markingTargetId).toBeTruthy();
        expect(defMF.markingTargetId).toBeTruthy();
        const fwMarks = new Set(defFWs.map((f) => f.markingTargetId));
        expect(fwMarks.has(atkCB.id)).toBe(true);
        expect(fwMarks.has(ref.takerId)).toBe(true);
        expect(new Set([defCB.markingTargetId, defMF.markingTargetId, ...fwMarks]).size).toBe(4);

        // Live subtle peel-off drift when throwInObsElapsed > 0 after whistle
        const beforeX = inBoxAttackers[0].x;
        const beforeZ = inBoxAttackers[0].z;
        for (let i = 0; i < 60; i++) {
          positionPlayersForSetPiece(players, ref, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, 0.55);
        }
        expect(Math.hypot(inBoxAttackers[0].x - beforeX, inBoxAttackers[0].z - beforeZ)).toBeGreaterThan(0.12);
      }
    }

    // Box throw-in execution marks ball as isDecisiveAssist = true
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2902);
    const startSetPiece = (sim as unknown as {
      startSetPiece: (phase: 'THROW_IN', team: 'home' | 'away', x: number, z: number, label: string) => void;
    }).startSetPiece.bind(sim);
    const executeRestart = (sim as unknown as {
      executeSetPieceRestart: (plan?: unknown) => void;
    }).executeSetPieceRestart.bind(sim);
    startSetPiece('THROW_IN', 'home', HALF_L - 4.0, HALF_W, 'Đá biên');
    const receiver = sim.players.find((p) => p.id === 'home_FW_R')!;
    receiver.x = HALF_L - 3.6;
    receiver.z = -0.5;
    executeRestart({
      receiver,
      aimX: HALF_L - 3.6,
      aimZ: -0.5,
      speed: 9.5,
      vy: 4.8,
      isLoft: true,
      isEarlyOpen: true,
      passStyle: 'THROUGH_LOB',
      reason: 'Đá biên vào vòng cấm!',
    });
    expect(sim.ball.isDecisiveAssist).toBe(true);
    expect(sim.ball.cornerCrossTimer).toBeGreaterThan(0);
  });
});
