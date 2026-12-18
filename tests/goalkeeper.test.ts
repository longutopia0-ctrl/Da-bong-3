import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOOKGAME_CONFIG } from '../src/config/bookGameDefaults';
import { GOAL_HEIGHT, BOX_DEPTH, GOAL_WIDTH, HALF_L } from '../src/config/pitchDimensions';
import {
  findSafeGKDistributionPlan,
  GKHooks,
  pickSafestSidelineSign,
  predictBallAtPlaneWithSpin,
  sampleTrajectoryInterceptPoint,
  selectGKDiveAnimState,
  tryGKSaveOrParry,
  updateGoalkeeperAI,
} from '../src/engine/GoalkeeperAI';
import { applyPlayerGravity, stepBallPhysics } from '../src/engine/BallPhysics';
import { createInitialBall, createInitialReferee, spawnRosterPlayers } from '../src/engine/MatchSnapshot';
import { dist2D } from '../src/engine/mathUtils';
import { handleActiveActionTimer } from '../src/engine/OutfieldAI';

function makeGKHooks(): GKHooks {
  return {
    kickBall: vi.fn(),
    onGKInterceptedBall: vi.fn(),
    onShotTouchedByGK: vi.fn(),
    setFocusSummary: vi.fn(),
    playSaveSound: vi.fn(),
  };
}

describe('GoalkeeperAI', () => {
  it('catches low medium-speed shot inside own penalty box', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.yaw = Math.PI / 2;

    const ball = createInitialBall();
    ball.x = gk.x + 0.35;
    ball.y = 0.65;
    ball.z = 0.05;
    ball.vx = -10.5;
    ball.vy = 0;
    ball.vz = 0;

    const hooks = makeGKHooks();
    tryGKSaveOrParry(gk, ball, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooks, () => 0.5);

    expect(ball.inGKHandsId).toBe(gk.id);
    expect(hooks.onShotTouchedByGK).toHaveBeenCalledWith('home', true);
    expect(hooks.playSaveSound).toHaveBeenCalledTimes(1);
  });

  it('parries high or overpowered shots instead of catching them cleanly', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.yaw = Math.PI / 2;

    // 1. High shot (> 1.42m)
    const highBall = createInitialBall();
    highBall.x = gk.x + 0.32;
    highBall.y = 1.58;
    highBall.z = 0.1;
    highBall.vx = -11.0;
    const highHooks = makeGKHooks();
    tryGKSaveOrParry(gk, highBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, highHooks, () => 0.5);

    expect(highBall.inGKHandsId).toBeNull();
    expect(highBall.vx).toBeLessThan(0);
    expect(highBall.vy).toBeGreaterThan(4.5);
    expect(gk.lastActionLabel).toContain('sau biên khung thành');
    expect(highHooks.onShotTouchedByGK).toHaveBeenCalledWith('home', false);

    // 2. Low rocket faster than parryPowerThreshold
    gk.cooldown = 0;
    gk.y = 0;
    gk.vy = 0;
    gk.animState = 'gkReady';
    const rocket = createInitialBall();
    rocket.x = gk.x + 0.30;
    rocket.y = 0.5;
    rocket.z = 0.15;
    rocket.vx = -(DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold + 2.0);
    const rocketHooks = makeGKHooks();
    tryGKSaveOrParry(gk, rocket, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, rocketHooks, () => 0.9);

    expect(rocket.inGKHandsId).toBeNull();
    expect(rocket.vx).toBeGreaterThan(0);
    expect(rocketHooks.onShotTouchedByGK).toHaveBeenCalledWith('home', false);
  });

  it('refuses hand save when ball is outside own penalty box', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    gk.x = -HALF_L + BOX_DEPTH + 0.25;
    gk.z = 0;
    gk.yaw = Math.PI / 2;

    const ball = createInitialBall();
    ball.x = gk.x + 0.35; // Clearly outside home penalty box
    ball.y = 0.6;
    ball.z = 0;
    ball.vx = -8;

    const hooks = makeGKHooks();
    tryGKSaveOrParry(gk, ball, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooks, () => 0.5);

    expect(ball.inGKHandsId).toBeNull();
    expect(hooks.onShotTouchedByGK).not.toHaveBeenCalled();
  });

  it('restricts GK hand throws to own half and uses FOOT_PUNT for teammates beyond halfway', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    gk.x = -HALF_L + 1.5;
    gk.z = 0;

    // Position all home outfielders inside own half, unmarked -> LOW_FEET or HIGH_OVERHEAD
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const mf = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const fwL = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    const fwR = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;

    cb.x = -HALF_L + 6.5;
    cb.z = -3.0;
    mf.x = -HALF_L + 9.0;
    mf.z = 4.5;
    fwL.x = -3.0;
    fwL.z = -5.0;
    fwR.x = -2.5;
    fwR.z = 5.0;

    // Push away players far away
    players
      .filter((p) => p.team === 'away')
      .forEach((e, idx) => {
        e.x = HALF_L - 3 - idx;
        e.z = idx % 2 === 0 ? -4 : 4;
      });

    const ownHalfPlan = findSafeGKDistributionPlan(gk, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.safePassMinDist);
    expect(ownHalfPlan.target).not.toBeNull();
    expect(ownHalfPlan.throwMode).toBe('LOW_FEET');
    expect(ownHalfPlan.mustLoftPunt).toBe(false);

    // Move all home outfielders beyond halfway line -> must use FOOT_PUNT
    cb.x = 2.0;
    mf.x = 5.0;
    fwL.x = 8.0;
    fwR.x = 9.0;
    const upfieldPlan = findSafeGKDistributionPlan(gk, players, 1, DEFAULT_BOOKGAME_CONFIG.gkAI.safePassMinDist);
    expect(upfieldPlan.target).not.toBeNull();
    expect(upfieldPlan.throwMode).toBe('FOOT_PUNT');
    expect(upfieldPlan.mustLoftPunt).toBe(true);
  });

  it('catches light/medium catchable shots cleanly (even during gkDiveLeftHigh) when box is clear', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.yaw = Math.PI / 2;
    gk.animState = 'gkDiveLeftHigh';
    gk.y = 0.28;

    // Push all enemies far outside the penalty box
    players
      .filter((p) => p.team === 'away')
      .forEach((e, idx) => {
        e.x = 4 + idx;
        e.z = idx % 2 === 0 ? -4 : 4;
      });

    const lightBall = createInitialBall();
    lightBall.x = gk.x + 0.35;
    lightBall.y = 1.22; // Chest/shoulder height, catchable!
    lightBall.z = -0.15;
    lightBall.vx = -9.2;
    lightBall.vz = 0;

    const hooks = makeGKHooks();
    tryGKSaveOrParry(gk, lightBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooks, () => 0.5, players);

    expect(lightBall.inGKHandsId).toBe(gk.id);
    expect(hooks.onShotTouchedByGK).toHaveBeenCalledWith('home', true);
  });

  it('parries toward safe teammate when open, or straight wide to sideline when enemy danger is close', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const mf = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const fwL = players.find((p) => p.team === 'home' && p.role === 'FW_L')!;
    const fwR = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;

    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.yaw = Math.PI / 2;

    // Put safe open CB wide on the +Z flank, push enemies away for case 1
    cb.x = -HALF_L + 6.5;
    cb.z = 6.2;
    mf.x = 2.0;
    mf.z = -7.0;
    fwL.x = 6.0;
    fwL.z = -5.0;
    fwR.x = 6.0;
    fwR.z = 5.0;
    const awayPlayers = players.filter((p) => p.team === 'away');
    awayPlayers.forEach((e, idx) => {
      e.x = 5.0 + idx;
      e.z = -6.0;
    });

    // 1a. Overpowered rocket punches hard & wide to sideline (never rebounding into central danger)
    const rocket = createInitialBall();
    rocket.x = gk.x + 0.30;
    rocket.y = 0.72;
    rocket.z = 0.05;
    rocket.vx = -(DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold + 8.0);
    const rocketHooks = makeGKHooks();
    tryGKSaveOrParry(gk, rocket, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, rocketHooks, () => 0.9, players);

    expect(rocket.inGKHandsId).toBeNull();
    expect(Math.abs(rocket.vz)).toBeGreaterThan(Math.abs(rocket.vx));
    expect(gk.lastActionLabel).toContain('biên');

    // 1b. Realistic medium-hard uncontested shot (<= 15.5 m/s) in arm-comfort zone with safe open wide-wing CB -> parry toward CB
    gk.cooldown = 0;
    gk.y = 0;
    gk.animState = 'gkReady';
    const wingParryBall = createInitialBall();
    wingParryBall.x = gk.x + 0.30;
    wingParryBall.y = 0.86;
    wingParryBall.z = 0.38;
    wingParryBall.vx = -15.0;
    wingParryBall.spinY = 3.2;
    const safeHooks = makeGKHooks();
    tryGKSaveOrParry(
      gk,
      wingParryBall,
      1,
      { ...DEFAULT_BOOKGAME_CONFIG.gkAI, parryPowerThreshold: 13.0 },
      safeHooks,
      () => 0.9,
      players
    );

    expect(wingParryBall.inGKHandsId).toBeNull();
    expect(wingParryBall.vx).toBeGreaterThan(0);
    expect(wingParryBall.vz).toBeGreaterThan(0); // Deflected toward open wide-wing cb at z = +6.2
    expect(gk.lastActionLabel).toContain('đồng đội ổn');

    // 2. Dangerous close enemy crashing inside < 1.5m -> parries straight wide to sideline (|vz| > |vx|)
    gk.cooldown = 0;
    gk.y = 0;
    gk.animState = 'gkReady';
    const oppFW = awayPlayers.find((e) => e.role === 'FW_R')!;
    oppFW.x = gk.x + 1.15;
    oppFW.z = -0.25;

    const dangerBall = createInitialBall();
    dangerBall.x = gk.x + 0.32;
    dangerBall.y = 0.68;
    dangerBall.z = 0.1;
    dangerBall.vx = -9.5;
    dangerBall.vz = 0;
    const dangerHooks = makeGKHooks();
    tryGKSaveOrParry(gk, dangerBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, dangerHooks, () => 0.5, players);

    expect(dangerBall.inGKHandsId).toBeNull();
    expect(Math.abs(dangerBall.vz)).toBeGreaterThan(Math.abs(dangerBall.vx));
    expect(dangerBall.vz).toBeGreaterThan(0); // Pushed away from oppFW on -Z toward +Z sideline
    expect(gk.lastActionLabel).toContain('biên');
  });

  it('v0.19.0: holds goal-bisector angle inside box when attacker is outside penalty box line, only rushing inside the box', () => {
    for (const team of ['home', 'away'] as const) {
      const dir = team === 'home' ? 1 : -1;
      const oppTeam = team === 'home' ? 'away' : 'home';
      const ownGoalX = -dir * HALF_L;
      const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
      const gk = players.find((p) => p.team === team && p.role === 'GK')!;
      const oppFW = players.find((p) => p.team === oppTeam && p.role === 'FW_R')!;
      for (const pl of players) {
        if (pl.id !== gk.id && pl.id !== oppFW.id) {
          pl.x = dir * 10;
          pl.z = 8.5;
        }
      }

      // Case 1: Attacker OUTSIDE own penalty box line -> GK stays compact inside box & shifts on bisector toward ball
      oppFW.x = ownGoalX + dir * (BOX_DEPTH + 4.8);
      oppFW.z = 4.2;
      gk.x = ownGoalX + dir * 1.4;
      gk.z = 0;

      const ballOut = createInitialBall();
      ballOut.x = oppFW.x - dir * 0.25;
      ballOut.z = oppFW.z;
      ballOut.lastTouchTeam = oppTeam;
      ballOut.lastTouchPlayerId = oppFW.id;

      const hooks = makeGKHooks();
      for (let i = 0; i < 45; i++) {
        updateGoalkeeperAI(gk, players, ballOut, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooks, () => 0.5);
      }
      const distFromGoalLine = (gk.x - ownGoalX) * dir;
      expect(distFromGoalLine).toBeLessThanOrEqual(BOX_DEPTH - 0.8);
      expect(gk.z).toBeGreaterThan(0.25); // Held angle toward +Z ball ray
      expect(gk.lastActionLabel).toMatch(/giữ vị trí|giữ góc|thu hẹp góc|đứng cao vạch vôi/i);

      // Case 2: Attacker enters INSIDE own penalty box line -> GK advances aggressively inside box
      oppFW.x = ownGoalX + dir * (BOX_DEPTH - 0.9);
      oppFW.z = 1.6;
      ballOut.x = oppFW.x - dir * 0.2;
      ballOut.z = oppFW.z;
      for (let i = 0; i < 30; i++) {
        updateGoalkeeperAI(gk, players, ballOut, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooks, () => 0.5);
      }
      expect((gk.x - ownGoalX) * dir).toBeGreaterThan(distFromGoalLine);
      expect(gk.lastActionLabel).toMatch(/vạch vôi|dâng khép góc/i);
    }
  });

  it('v0.19.0: predictBallAtPlaneWithSpin reduces curving shot endpoint error by >= 35% vs straight-line prediction', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const ball = createInitialBall();
    const targetX = -HALF_L + 1.1;
    ball.x = -HALF_L + 14.5;
    ball.y = 0.25;
    ball.z = 2.6;
    ball.vx = -17.5;
    ball.vy = 2.6;
    ball.vz = -1.2;
    ball.spinY = 4.6; // Heavy curling finesse shot

    // Straight-line naive prediction vs spin-aware Magnus prediction from launch frame
    const linearT = Math.abs(targetX - ball.x) / Math.max(0.5, Math.abs(ball.vx));
    const naiveZ = ball.z + ball.vz * linearT;
    const spinPred = predictBallAtPlaneWithSpin(
      ball,
      targetX,
      1,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity,
      DEFAULT_BOOKGAME_CONFIG.physics.turfFriction,
      DEFAULT_BOOKGAME_CONFIG.physics.ballRestitution
    );
    expect(spinPred.timeToPlane).toBeGreaterThan(0.1);
    expect(spinPred.timeToPlane).toBeLessThan(2.0);

    // Step actual ball physics until crossing targetX
    for (let i = 0; i < 180 && ball.x > targetX; i++) {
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
    }

    const naiveErrZ = Math.abs(naiveZ - ball.z);
    const spinErrZ = Math.abs(spinPred.predZ - ball.z);
    expect(naiveErrZ).toBeGreaterThan(0.4);
    expect(spinErrZ).toBeLessThan(naiveErrZ * 0.65); // >= 35% more accurate
  });

  it('v0.19.0: triggers high dive/jump parry for top-corner shots, obeys close-rocket reflex limits, and parries high to far post (cột 2)', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const awayPlayers = players.filter((p) => p.team === 'away');
    awayPlayers.forEach((e, i) => {
      e.x = -HALF_L + 6.5 + i;
      e.z = -1.5; // Opponent lurking near negative post (-Z)
    });
    for (const m of players) {
      if (m.team === 'home' && m.role !== 'GK') {
        m.x = 6.0;
        m.z = -4.0;
      }
    }

    // 1. High corner shot above standing reach -> GK times a high dive / jump parry with strong upward lift
    gk.x = -HALF_L + 1.25;
    gk.z = -0.35;
    gk.yaw = Math.PI / 2;
    const longHighBall = createInitialBall();
    longHighBall.x = -HALF_L + 8.2;
    longHighBall.y = 1.55;
    longHighBall.z = 1.85;
    longHighBall.vx = -15.5;
    longHighBall.vy = 5.6;
    longHighBall.vz = 0.2;
    const refLong = createInitialReferee('home');
    refLong.phase = 'PLAY';
    const hooks1 = makeGKHooks();
    let triggeredHighDiveOrJump = false;
    let peakGkVy = 0;
    for (let i = 0; i < 40 && longHighBall.x > gk.x; i++) {
      updateGoalkeeperAI(gk, players, longHighBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooks1, () => 0.5);
      if (
        gk.animState === 'gkDiveLeftHigh' ||
        gk.animState === 'gkDiveRightHigh' ||
        gk.animState === 'gkDiveLeftDiagHigh' ||
        gk.animState === 'gkDiveRightDiagHigh' ||
        gk.animState === 'gkJumpParry'
      ) {
        triggeredHighDiveOrJump = true;
        peakGkVy = Math.max(peakGkVy, gk.vy);
        break;
      }
      stepBallPhysics(
        longHighBall,
        players,
        refLong,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
      );
    }
    expect(triggeredHighDiveOrJump).toBe(true);
    expect(peakGkVy).toBeGreaterThan(2.6);

    // 2. Close-range corner rocket (<7.5m, >=16 m/s) within <0.2s flight -> reaction delay prevents instant teleport dive
    gk.x = -HALF_L + 1.2;
    gk.z = -0.35;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.vy = 0;
    const closeRocket = createInitialBall();
    closeRocket.x = -HALF_L + 4.2;
    closeRocket.y = 0.9;
    closeRocket.z = GOAL_WIDTH * 0.40;
    closeRocket.vx = -19.2;
    closeRocket.vz = 0;
    updateGoalkeeperAI(gk, players, closeRocket, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState).toBe('gkReady');

    // 3. Overpowered shot parry steers high (vy >= 4.0) toward far post (cột 2, +Z) away from -Z opponents
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    const parryBall = createInitialBall();
    parryBall.x = gk.x + 0.30;
    parryBall.y = 1.15;
    parryBall.z = 0.1;
    parryBall.vx = -(DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold + 8.0);
    parryBall.vz = 0;
    const hooks3 = makeGKHooks();
    tryGKSaveOrParry(gk, parryBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooks3, () => 0.5, players);
    expect(parryBall.inGKHandsId).toBeNull();
    expect(parryBall.vy).toBeGreaterThanOrEqual(4.0); // Lofted high parry
    expect(parryBall.vz).toBeGreaterThan(0); // Pushed toward far post (+Z) away from -Z opponent
  });

  it('v0.20.0: GK advances early to meet slow unthreatened back-pass, closes near-box FW with CB/MF cột hai cover, glides during dive & boosts far-shot reflexes +7%', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const mf = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const fwR = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    const fwL = players.find((p) => p.team === 'away' && p.role === 'FW_L')!;
    for (const pl of players) {
      if (![gk.id, cb.id, mf.id, fwR.id, fwL.id].includes(pl.id)) {
        pl.x = 6.0;
        pl.z = 8.0;
      }
    }

    // 1. Slow friendly back-pass with no immediate FW threat -> GK runs out early & distributes instead of standing on goal line
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.cooldown = 0;
    cb.x = -HALF_L + 8.0;
    cb.z = -3.8;
    mf.x = -HALF_L + 10.0;
    mf.z = 4.2;
    fwR.x = 2.0;
    fwR.z = -1.5;
    fwL.x = 3.0;
    fwL.z = 3.0;

    const backBall = createInitialBall();
    backBall.x = -HALF_L + 5.8;
    backBall.z = 0.2;
    backBall.y = 0.13;
    backBall.vx = -2.4;
    backBall.vz = 0;
    backBall.lastTouchTeam = 'home';
    backBall.lastTouchPlayerId = cb.id;
    backBall.isFootPass = true;

    const hooksBack = makeGKHooks();
    let sawBackPassRush = false;
    for (let i = 0; i < 45; i++) {
      updateGoalkeeperAI(gk, players, backBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooksBack, () => 0.5);
      if (/chuyền về|đón sớm/i.test(gk.lastActionLabel)) sawBackPassRush = true;
    }
    expect(gk.x).toBeGreaterThan(-HALF_L + 2.2);
    expect(sawBackPassRush).toBe(true);

    // 2. Enemy FW OUTSIDE outer box line (BOX_DEPTH + 1.6) -> GK stays compact near goal; once FW steps INSIDE outer box line -> GK advances with CB/MF cột hai cover
    gk.x = -HALF_L + 1.3;
    gk.z = 0;
    gk.cooldown = 0;
    fwR.x = -HALF_L + BOX_DEPTH + 1.6;
    fwR.z = 0.9;
    fwL.x = -HALF_L + 4.5;
    fwL.z = -2.8;
    const threatBall = createInitialBall();
    threatBall.x = fwR.x - 0.25;
    threatBall.z = fwR.z;
    threatBall.vx = 0;
    threatBall.vz = 0;
    threatBall.lastTouchTeam = 'away';
    threatBall.lastTouchPlayerId = fwR.id;

    const hooksThreat = makeGKHooks();
    for (let i = 0; i < 20; i++) {
      updateGoalkeeperAI(gk, players, threatBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooksThreat, () => 0.5);
    }
    expect(gk.x).toBeGreaterThan(-HALF_L + 1.85);
    expect(gk.x).toBeLessThanOrEqual(-HALF_L + 2.80);

    // Move FW inside outer penalty box line (<= BOX_DEPTH) -> GK advances closer to cut angle & commands CB/MF
    fwR.x = -HALF_L + BOX_DEPTH - 0.8;
    threatBall.x = fwR.x - 0.25;
    for (let i = 0; i < 25; i++) {
      updateGoalkeeperAI(gk, players, threatBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooksThreat, () => 0.5);
    }
    expect(gk.x).toBeGreaterThan(-HALF_L + 2.45);
    expect(gk.lastActionLabel).toMatch(/vạch vôi|khép góc/i);
    expect(mf.hasGKCommand || cb.hasGKCommand).toBeTruthy();

    // 3. Slower airborne dive glide & soft recovery (actionDuration = 1.14s): dive moves GK laterally at controlled pace, then settles on turf
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    const farLongBall = createInitialBall();
    farLongBall.x = -HALF_L + BOX_DEPTH + 4.5; // Far outside box (> 8.2m) -> +7% reflex active
    farLongBall.y = 0.55;
    farLongBall.z = 2.55;
    farLongBall.vx = -20.5;
    farLongBall.vy = 2.0;
    farLongBall.vz = 0.4;
    const refFar = createInitialReferee('home');
    refFar.phase = 'PLAY';

    let dove = false;
    for (let i = 0; i < 30 && farLongBall.x > gk.x; i++) {
      updateGoalkeeperAI(gk, players, farLongBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      if (gk.animState.startsWith('gkDive')) {
        dove = true;
        break;
      }
      stepBallPhysics(
        farLongBall,
        players,
        refFar,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
      );
    }
    expect(dove).toBe(true);
    expect(gk.actionDuration).toBeCloseTo(1.14, 2);
    expect(Math.abs(gk.vz)).toBeLessThanOrEqual(5.8);
    const startDiveZ = gk.z;
    const dummyRuntime = {
      lastCarrierId: null,
      carrierTouchCount: 0,
      lastPassFromId: null,
      lastPassSimSec: -10,
      tackleEvaluated: new Set<string>(),
      tackleTouchedBall: new Set<string>(),
    };
    const dummyHooks = {
      kickBall: vi.fn(),
      shootBall: vi.fn(),
      onBallTouched: vi.fn(),
      onStartSetPiece: vi.fn(),
      onYellowCard: vi.fn(),
      setFocusSummary: vi.fn(),
      playKickSound: vi.fn(),
    };
    for (let f = 0; f < 72; f++) {
      handleActiveActionTimer(gk, players, farLongBall, 1, 0.5, 1 / 60, dummyRuntime, dummyHooks, () => {});
    }
    expect(Math.abs(gk.z - startDiveZ)).toBeGreaterThan(0.65);
    expect(gk.actionTimer).toBe(0);
  });

  it('v0.21.0: dives aggressively on curving spin shots, narrows angle by carrier stance, and sprints back to leap-tip overhead lobs behind goal + fall', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const awayFW = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    for (const pl of players) {
      if (pl.id !== gk.id && pl.id !== awayFW.id) {
        pl.x = 6.0;
        pl.z = 8.0;
      }
    }

    // 1a. Curving spin shot bending into center chest reach -> stays on feet / tracks landing spot instead of needless dive
    gk.x = -HALF_L + 1.25;
    gk.z = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    const centerSpinBall = createInitialBall();
    centerSpinBall.x = -HALF_L + 7.2;
    centerSpinBall.y = 0.45;
    centerSpinBall.z = 0.15;
    centerSpinBall.vx = -15.5;
    centerSpinBall.vy = 1.6;
    centerSpinBall.vz = 1.2;
    centerSpinBall.spinY = 3.8;
    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    let centerSpinDove = false;
    for (let i = 0; i < 24 && centerSpinBall.x > gk.x; i++) {
      updateGoalkeeperAI(gk, players, centerSpinBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      if (gk.animState.startsWith('gkDive')) {
        centerSpinDove = true;
        break;
      }
      stepBallPhysics(
        centerSpinBall,
        players,
        ref,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
      );
    }
    expect(centerSpinDove).toBe(false);

    // 1b. Curving spin shot bending wide out of foot reach -> triggers decisive dive with dynamic gkDiveTargetY
    gk.x = -HALF_L + 1.25;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.animState = 'gkReady';
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    const wideSpinBall = createInitialBall();
    wideSpinBall.x = -HALF_L + 7.4;
    wideSpinBall.y = 0.85;
    wideSpinBall.z = 0.65;
    wideSpinBall.vx = -16.8;
    wideSpinBall.vy = 2.1;
    wideSpinBall.vz = 3.4;
    wideSpinBall.spinY = 2.6;
    let wideSpinDove = false;
    for (let i = 0; i < 24 && wideSpinBall.x > gk.x; i++) {
      updateGoalkeeperAI(gk, players, wideSpinBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      if (gk.animState.startsWith('gkDive')) {
        wideSpinDove = true;
        break;
      }
      stepBallPhysics(
        wideSpinBall,
        players,
        ref,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
      );
    }
    expect(wideSpinDove).toBe(true);
    expect(gk.gkDiveTargetY).toBeDefined();

    // 2. Carrier stance angle holding when attacker is outside box
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.actionTimer = 0;
    gk.diveCooldown = 0;
    awayFW.x = -HALF_L + BOX_DEPTH + 3.2;
    awayFW.z = 1.2;
    awayFW.yaw = Math.atan2(-1.0, 0.32); // Aiming toward +Z side of goal
    const standBall = createInitialBall();
    standBall.x = awayFW.x - 0.3;
    standBall.z = awayFW.z;
    standBall.lastTouchTeam = 'away';
    standBall.lastTouchPlayerId = awayFW.id;
    for (let i = 0; i < 30; i++) {
      updateGoalkeeperAI(gk, players, standBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.x).toBeGreaterThan(-HALF_L + 1.65);
    expect(gk.x).toBeLessThanOrEqual(-HALF_L + 2.95);
    expect(gk.z).toBeGreaterThan(0.2);

    // 3. GK caught high -> overhead lob heading into empty goal behind -> GK sprints back, leaps, pushes ball behind goal & falls (gkFall)
    gk.x = -HALF_L + 4.4;
    gk.y = 0;
    gk.vy = 0;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.actionTimer = 0;
    gk.diveCooldown = 0;
    gk.cooldown = 0;
    gk.stumbleTimer = 0;
    gk.animState = 'gkReady';

    const lobBall = createInitialBall();
    lobBall.x = -HALF_L + 5.2;
    lobBall.y = 1.85;
    lobBall.z = 0.25;
    lobBall.vx = -6.8;
    lobBall.vy = 3.2;
    lobBall.vz = 0.05;
    lobBall.lastTouchTeam = 'away';
    lobBall.lastTouchPlayerId = awayFW.id;

    let sawRetreatSprint = false;
    let sawLeapOrPushBehind = false;
    let sawGKFall = false;
    const hooksLob = makeGKHooks();
    const dummyRuntime2 = {
      lastCarrierId: null,
      carrierTouchCount: 0,
      lastPassFromId: null,
      lastPassSimSec: -10,
      tackleEvaluated: new Set<string>(),
      tackleTouchedBall: new Set<string>(),
    };
    const dummyHooks2 = {
      kickBall: vi.fn(),
      shootBall: vi.fn(),
      onBallTouched: vi.fn(),
      onStartSetPiece: vi.fn(),
      onYellowCard: vi.fn(),
      setFocusSummary: vi.fn(),
      playKickSound: vi.fn(),
    };

    for (let i = 0; i < 65; i++) {
      if (gk.stumbleTimer > 0) {
        sawGKFall = true;
        gk.animState = 'gkFall';
        break;
      }
      const consumed = handleActiveActionTimer(
        gk,
        players,
        lobBall,
        1,
        0.5,
        1 / 60,
        dummyRuntime2,
        dummyHooks2,
        (g) => tryGKSaveOrParry(g, lobBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksLob, () => 0.5, players)
      );
      if (!consumed) {
        updateGoalkeeperAI(gk, players, lobBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooksLob, () => 0.5);
      }
      if (gk.animState === 'sprint' && gk.vx < -2.0) sawRetreatSprint = true;
      if (gk.animState === 'gkJumpParry' || (lobBall.lastTouchPlayerId === gk.id && lobBall.vx < 0 && lobBall.vy > 4.5)) {
        sawLeapOrPushBehind = true;
      }
      if (gk.y > 0 || gk.vy !== 0) {
        gk.vy -= DEFAULT_BOOKGAME_CONFIG.physics.gravity * (1 / 60);
        gk.y += gk.vy * (1 / 60);
        if (gk.y <= 0) {
          gk.y = 0;
          gk.vy = 0;
        }
      }
      stepBallPhysics(
        lobBall,
        players,
        ref,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
      );
    }

    expect(sawRetreatSprint || sawLeapOrPushBehind).toBe(true);
    expect(sawLeapOrPushBehind).toBe(true);
    expect(sawGKFall).toBe(true);
    expect(gk.animState).toBe('gkFall');
  });

  it('v0.22.0: prevents lying GK from blocking high balls, enforces tight physical hitbox, times dives late without spam, and respects human reflex latency', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    for (const pl of players) {
      if (pl.id !== gk.id) {
        pl.x = 6.0;
        pl.z = 7.0;
      }
    }

    // 1. Lying GK (post-flight phase p > 0.44) must NOT block/deflect high ball sailing overhead
    gk.x = -HALF_L + 1.2;
    gk.y = 0;
    gk.z = 0;
    gk.yaw = Math.PI / 2;
    gk.animState = 'gkDiveLeftLow';
    gk.actionDuration = 0.9;
    gk.actionTimer = 0.35; // p = 0.61 -> grounded slide/push-up on turf
    gk.cooldown = 0;

    const highOverLyingGK = createInitialBall();
    highOverLyingGK.x = gk.x + 0.18;
    highOverLyingGK.y = 1.25; // Well above lying body on grass (~0.56m)
    highOverLyingGK.z = -0.15;
    highOverLyingGK.vx = -12.0;
    highOverLyingGK.vy = 0;
    highOverLyingGK.vz = 0;
    const hooksLying = makeGKHooks();
    tryGKSaveOrParry(gk, highOverLyingGK, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksLying, () => 0.5, players);
    expect(hooksLying.onShotTouchedByGK).not.toHaveBeenCalled();
    expect(highOverLyingGK.inGKHandsId).toBeNull();
    expect(highOverLyingGK.vx).toBe(-12.0);

    // 1b. Low active dive also cannot touch high ball at y = 1.45m
    gk.actionTimer = 0.80; // p = 0.11 -> active low dive
    const highOverLowDive = createInitialBall();
    highOverLowDive.x = gk.x + 0.22;
    highOverLowDive.y = 1.45;
    highOverLowDive.z = -0.5;
    highOverLowDive.vx = -11.5;
    tryGKSaveOrParry(gk, highOverLowDive, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksLying, () => 0.5, players);
    expect(hooksLying.onShotTouchedByGK).not.toHaveBeenCalled();

    // 2. Tight standing hitbox: ball wide at z = +0.92m passes standing GK cleanly without invisible box
    gk.animState = 'gkReady';
    gk.actionDuration = 0;
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    const wideBall = createInitialBall();
    wideBall.x = gk.x + 0.25;
    wideBall.y = 0.72;
    wideBall.z = 0.92;
    wideBall.vx = -12.0;
    const hooksWide = makeGKHooks();
    tryGKSaveOrParry(gk, wideBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksWide, () => 0.5, players);
    expect(hooksWide.onShotTouchedByGK).not.toHaveBeenCalled();

    // 3. Late dive timing & multi-second diveCooldown (no early dive from 10m away, no spam re-dive)
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.actionDuration = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    const earlyFarShot = createInitialBall();
    earlyFarShot.x = gk.x + 11.5; // ~0.77s arrival -> track on feet first, don't dive yet!
    earlyFarShot.y = 0.55;
    earlyFarShot.z = 1.65;
    earlyFarShot.vx = -15.0;
    earlyFarShot.vy = 1.2;
    earlyFarShot.vz = 0;
    updateGoalkeeperAI(gk, players, earlyFarShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState.startsWith('gkDive')).toBe(false);

    // Move ball into late dive trigger window (~0.27s before arrival) -> GK dives & locks diveCooldown >= 2.0s
    const lateCornerShot = createInitialBall();
    lateCornerShot.x = gk.x + 3.8; // ~0.25s at 15 m/s
    lateCornerShot.y = 0.60;
    lateCornerShot.z = 1.55;
    lateCornerShot.vx = -15.0;
    lateCornerShot.vy = 1.0;
    lateCornerShot.vz = 0;
    for (let f = 0; f < 5; f++) {
      if (gk.animState.startsWith('gkDive')) break;
      updateGoalkeeperAI(gk, players, lateCornerShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.animState.startsWith('gkDive')).toBe(true);
    expect(gk.diveCooldown).toBeGreaterThanOrEqual(2.0);

    // Immediately finish actionTimer while diveCooldown is still > 1.0s -> GK must NOT spam another dive
    gk.actionTimer = 0;
    gk.animState = 'gkReady';
    gk.diveCooldown = 1.2;
    updateGoalkeeperAI(gk, players, lateCornerShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState.startsWith('gkDive')).toBe(false);

    // 4. Surprise screened fast shot within <0.21s beats GK reaction time
    gk.x = -HALF_L + 1.2;
    gk.z = -0.25;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.diveCooldown = 0;
    gk.cooldown = 0;
    const screener = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    screener.x = gk.x + 1.8;
    screener.z = 0.15;
    const surpriseBall = createInitialBall();
    surpriseBall.x = gk.x + 2.8; // ~0.20s at 14 m/s
    surpriseBall.y = 0.65;
    surpriseBall.z = 0.72;
    surpriseBall.vx = -14.0;
    updateGoalkeeperAI(gk, players, surpriseBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState).toBe('gkReady');
    expect(gk.lastActionLabel).toMatch(/phản xạ không kịp|nhận diện quỹ đạo/i);
  });

  it('v0.24.0: executes realistic foot/leg saves, chest hug vs side/Top-A parry, non-dive on straight shots, scan-before-pass hold, 1v1 smother vs 2v1 hold, tight wing near-post clamping, and side-split CB/MF commands', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const mf = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const awayFWR = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    const awayFWL = players.find((p) => p.team === 'away' && p.role === 'FW_L')!;
    const parkOthers = (keepIds: string[]) => {
      for (const pl of players) {
        if (!keepIds.includes(pl.id)) {
          pl.x = 6.5;
          pl.z = 7.2;
          pl.vx = 0;
          pl.vz = 0;
        }
      }
    };

    // 1. Foot/leg save deflects low shot near lower leg reach with gkLegSave
    parkOthers([gk.id]);
    gk.x = -HALF_L + 1.1;
    gk.y = 0;
    gk.z = 0;
    gk.yaw = Math.PI / 2;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    const lowLegBall = createInitialBall();
    lowLegBall.x = gk.x + 0.16;
    lowLegBall.y = 0.24;
    lowLegBall.z = 0.44;
    lowLegBall.vx = -11.5;
    lowLegBall.vy = 0;
    lowLegBall.vz = 0;
    const legHooks = makeGKHooks();
    tryGKSaveOrParry(gk, lowLegBall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, legHooks, () => 0.5, players);
    expect(legHooks.onShotTouchedByGK).toHaveBeenCalledTimes(1);
    expect(gk.animState).toBe('gkLegSave');
    expect(lowLegBall.inGKHandsId).toBeNull();
    expect(lowLegBall.vx).toBeGreaterThan(0);

    // 2. Straight chest shot inside standing reach does NOT dive and hugs cleanly; side-hand pushes wide; Top-A pushes/tips
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    const straightChestShot = createInitialBall();
    straightChestShot.x = gk.x + 3.4;
    straightChestShot.y = 0.96;
    straightChestShot.z = 0.08;
    straightChestShot.vx = -13.5;
    straightChestShot.spinY = 0;
    updateGoalkeeperAI(gk, players, straightChestShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState.startsWith('gkDive')).toBe(false);

    straightChestShot.x = gk.x + 0.18;
    straightChestShot.y = 0.96;
    straightChestShot.z = 0.08;
    straightChestShot.vx = -9.5;
    tryGKSaveOrParry(gk, straightChestShot, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(straightChestShot.inGKHandsId).toBe(gk.id);

    // 2b. Scan-before-pass: GK holds & scans for < 0.92s before distributing when unpressured
    const scanHomeFW = players.find((p) => p.team === 'home' && p.role === 'FW_R')!;
    scanHomeFW.x = -2.0;
    scanHomeFW.z = -3.0;
    cb.x = -6.0;
    cb.z = 3.0;
    straightChestShot.gkHoldTimer = 0.35;
    const scanHooks = makeGKHooks();
    updateGoalkeeperAI(gk, players, straightChestShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, scanHooks, () => 0.5);
    expect(straightChestShot.inGKHandsId).toBe(gk.id);
    expect(scanHooks.kickBall).not.toHaveBeenCalled();

    straightChestShot.gkHoldTimer = 0.95;
    const distHooks = makeGKHooks();
    updateGoalkeeperAI(gk, players, straightChestShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, distHooks, () => 0.5);
    expect(distHooks.kickBall).toHaveBeenCalledTimes(1);

    // 2c. Side-hand shot pushes wide instead of chest hugging; Top-A ball pushes/tips over instead of catching
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    const sideShot = createInitialBall();
    sideShot.x = gk.x + 0.22;
    sideShot.y = 0.95;
    sideShot.z = 0.52;
    sideShot.vx = -10.5;
    tryGKSaveOrParry(gk, sideShot, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(sideShot.inGKHandsId).toBeNull();
    expect(sideShot.vx).toBeGreaterThan(0);

    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    const topAShot = createInitialBall();
    topAShot.x = gk.x + 0.22;
    topAShot.y = 1.62;
    topAShot.z = 0.45;
    topAShot.vx = -10.2;
    tryGKSaveOrParry(gk, topAShot, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(topAShot.inGKHandsId).toBeNull();
    expect(topAShot.vy).toBeGreaterThan(1.5);

    // 3. Back-pass intelligence (v0.27.0): when GK beats approaching opps to slow in-box back-pass -> rush fast to hug (never stand waiting)
    parkOthers([gk.id, awayFWR.id, awayFWL.id]);
    const bpBall = createInitialBall();
    bpBall.x = -HALF_L + 3.2;
    bpBall.y = 0.14;
    bpBall.z = 0.2;
    bpBall.vx = -2.2;
    bpBall.lastTouchTeam = 'home';
    bpBall.lastTouchPlayerId = cb.id;
    bpBall.isFootPass = true;

    gk.x = -HALF_L + 1.4;
    gk.z = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    gk.animState = 'gkReady';
    awayFWR.x = -HALF_L + 5.2;
    awayFWR.z = -1.2;
    awayFWL.x = -HALF_L + 5.4;
    awayFWL.z = 1.4;
    updateGoalkeeperAI(gk, players, bpBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.lastActionLabel).toContain('chạy nhanh lên ôm gọn');
    expect(gk.vx).toBeGreaterThan(0);

    // When 2 opps are closer to a stalled back-pass than GK -> hold compact blocking distance
    gk.x = -HALF_L + 1.4;
    gk.vx = 0;
    bpBall.x = -HALF_L + 4.4;
    bpBall.vx = -0.1;
    awayFWR.x = -HALF_L + 4.9;
    awayFWR.z = -0.6;
    awayFWL.x = -HALF_L + 5.0;
    awayFWL.z = 0.8;
    updateGoalkeeperAI(gk, players, bpBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.lastActionLabel).toContain('giữ khoảng cách');
    expect(bpBall.inGKHandsId).toBeNull();

    // Solo opp outside smother reach & GK strictly closer to rolling back-pass -> rush fast to hug
    bpBall.x = -HALF_L + 3.2;
    bpBall.vx = -2.2;
    gk.x = -HALF_L + 1.4;
    awayFWL.x = 7.0;
    awayFWL.z = 7.0;
    awayFWR.x = -HALF_L + 6.4;
    awayFWR.z = 0.3;
    updateGoalkeeperAI(gk, players, bpBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.lastActionLabel).toContain('chạy nhanh lên ôm gọn');
    expect(bpBall.inGKHandsId).toBeNull();

    // Move solo opponent and GK close to ball inside own box -> smother low dive ("lăn xả ôm gọn bóng")
    gk.x = -HALF_L + 2.45;
    gk.z = 0.1;
    awayFWR.x = -HALF_L + 4.4;
    awayFWR.z = 0.25;
    updateGoalkeeperAI(gk, players, bpBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.animState === 'gkDiveLeftLow' || gk.animState === 'gkDiveRightLow').toBe(true);
    expect(bpBall.inGKHandsId).toBe(gk.id);

    // 4. Tight wing near-post angle clamping ("khép góc biên thật kín")
    parkOthers([gk.id, awayFWR.id]);
    gk.x = -HALF_L + 0.9;
    gk.z = 0.2;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    awayFWR.x = -HALF_L + 2.6;
    awayFWR.z = 5.8;
    const wingBall = createInitialBall();
    wingBall.x = awayFWR.x - 0.22;
    wingBall.z = awayFWR.z - 0.12;
    wingBall.lastTouchTeam = 'away';
    wingBall.lastTouchPlayerId = awayFWR.id;
    for (let i = 0; i < 36; i++) {
      updateGoalkeeperAI(gk, players, wingBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.z).toBeGreaterThanOrEqual(0.95);
    expect(gk.z).toBeLessThanOrEqual(GOAL_WIDTH * 0.5 - 0.65);
    expect(gk.lastActionLabel).toContain('cách cột 1 sải tay');

    // 5. Side-split GK command: carrier on right (+Z), uncovered threat on left (-Z) -> CB marks left threat, MF presses carrier
    parkOthers([gk.id, cb.id, mf.id, awayFWR.id, awayFWL.id]);
    gk.x = -HALF_L + 1.2;
    gk.z = 0.4;
    gk.animState = 'gkReady';
    gk.stumbleTimer = 0;
    gk.actionTimer = 0;
    cb.x = -HALF_L + 5.2;
    cb.z = 0.0;
    cb.hasGKCommand = null;
    cb.markingTargetId = null;
    mf.x = -HALF_L + 6.4;
    mf.z = 3.2;
    mf.hasGKCommand = null;
    mf.markingTargetId = null;
    awayFWR.x = -HALF_L + 4.2;
    awayFWR.z = 3.6;
    awayFWL.x = -HALF_L + 4.5;
    awayFWL.z = -2.8;
    const splitBall = createInitialBall();
    splitBall.x = awayFWR.x - 0.25;
    splitBall.z = awayFWR.z;
    splitBall.lastTouchTeam = 'away';
    splitBall.lastTouchPlayerId = awayFWR.id;
    updateGoalkeeperAI(gk, players, splitBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(cb.markingTargetId).toBe(awayFWL.id);
    expect(cb.hasGKCommand).not.toBeNull();
    expect(mf.markingTargetId).toBe(awayFWR.id);
    expect(mf.lastActionLabel).toContain('bám sát làm khó');
  });

  it('v0.25.0: hugs light central ground balls cleanly, sets trajectory-matched gkDiveTargetY, and applies realistic Top-A fingertip challenge', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const parkFar = (keepIds: string[]) => {
      players.forEach((pl, idx) => {
        if (!keepIds.includes(pl.id)) {
          pl.x = 6 + (idx % 3);
          pl.z = (idx % 2 === 0 ? 1 : -1) * 7.5;
        }
      });
    };

    // 1. Light central low shot -> caught/hugged cleanly in hands instead of panicked gkLegSave parry
    parkFar([gk.id]);
    gk.x = -HALF_L + 1.2;
    gk.z = 0;
    gk.yaw = Math.PI / 2;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    const softCenter = createInitialBall();
    softCenter.x = gk.x + 0.28;
    softCenter.y = 0.16;
    softCenter.z = 0.09;
    softCenter.vx = -7.8;
    softCenter.vz = 0;
    softCenter.lastTouchTeam = 'away';
    softCenter.lastTouchPlayerId = 'away_FW_R';
    const hooks1 = makeGKHooks();
    tryGKSaveOrParry(gk, softCenter, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooks1, () => 0.5, players);
    expect(softCenter.inGKHandsId).toBe(gk.id);
    expect(gk.animState).not.toBe('gkLegSave');
    expect(hooks1.onShotTouchedByGK).toHaveBeenCalledWith('home', true);

    // 2. Extreme Top-A rocket on glove fingertips -> natural miss window vs parry
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.x = -HALF_L + 1.2;
    gk.z = 0.55;
    gk.y = 0.35;
    gk.yaw = Math.PI / 2;
    gk.animState = 'gkDiveRightHigh';
    gk.actionDuration = 0.65;
    gk.actionTimer = 0.56;
    gk.gkDiveTargetY = 1.92;
    const topABall = createInitialBall();
    topABall.x = gk.x + 0.36;
    topABall.y = 1.92;
    topABall.z = 1.56;
    topABall.vx = -16.8;
    topABall.vy = 0.5;
    topABall.vz = 1.2;
    topABall.lastTouchTeam = 'away';
    topABall.lastTouchPlayerId = 'away_FW_R';
    const hooksMiss = makeGKHooks();
    tryGKSaveOrParry(gk, topABall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksMiss, () => 0.10, players);
    expect(topABall.vx).toBeLessThan(-10);
    expect(topABall.inGKHandsId).toBeNull();
    expect(gk.lastActionLabel).toContain('đầu ngón tay');

    gk.cooldown = 0;
    topABall.x = gk.x + 0.36;
    topABall.y = 1.92;
    topABall.z = 1.56;
    topABall.vx = -16.8;
    topABall.vy = 0.5;
    topABall.vz = 1.2;
    topABall.inGKHandsId = null;
    const hooksParry = makeGKHooks();
    tryGKSaveOrParry(gk, topABall, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksParry, () => 0.72, players);
    expect(topABall.vx).toBeLessThan(0);
    expect(topABall.vy).toBeGreaterThan(4.5);
    expect(gk.lastActionLabel).toContain('sau biên khung thành');
    expect(hooksParry.onShotTouchedByGK).toHaveBeenCalledWith('home', false);
  });

  it('v0.26.0: holds high off-line bisector stance on far threats, leaves 1-arm-span post buffer on wings, maps 5 L/R dive angles with softer slow descent, and steps up to intercept earlier curve points', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const awayFW = players.find((p) => p.id === 'away_FW_R')!;
    players.forEach((pl, idx) => {
      if (pl.id !== gk.id && pl.id !== awayFW.id) {
        pl.x = 6 + (idx % 3);
        pl.z = (idx % 2 === 0 ? 1 : -1) * 7.5;
      }
    });

    // 1. Far distant threat: GK stands higher off the goal line (>= 2.0m) aligned down the ball-goal bisector
    gk.x = -HALF_L + 0.9;
    gk.z = 0.0;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    awayFW.x = -HALF_L + 13.5;
    awayFW.z = 3.0;
    const farBall = createInitialBall();
    farBall.x = awayFW.x - 0.25;
    farBall.z = awayFW.z;
    farBall.lastTouchTeam = 'away';
    farBall.lastTouchPlayerId = awayFW.id;
    for (let i = 0; i < 75; i++) {
      updateGoalkeeperAI(gk, players, farBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.x).toBeGreaterThanOrEqual(-HALF_L + 1.45);
    expect(gk.x).toBeLessThanOrEqual(-HALF_L + 2.15);
    expect(gk.z).toBeGreaterThan(0.22);
    expect(gk.z).toBeLessThan(1.6);

    // 2. All 5 Left & Right dive elevation tiers map distinctly across LOW -> DIAG_LOW -> MID -> DIAG_HIGH -> HIGH
    const tiersL = [0.32, 0.72, 1.12, 1.48, 1.84].map((py) => selectGKDiveAnimState(true, py).animState);
    const tiersR = [0.32, 0.72, 1.12, 1.48, 1.84].map((py) => selectGKDiveAnimState(false, py).animState);
    expect(tiersL).toEqual(['gkDiveLeftLow', 'gkDiveLeftDiagLow', 'gkDiveLeftMid', 'gkDiveLeftDiagHigh', 'gkDiveLeftHigh']);
    expect(tiersR).toEqual(['gkDiveRightLow', 'gkDiveRightDiagLow', 'gkDiveRightMid', 'gkDiveRightDiagHigh', 'gkDiveRightHigh']);

    // 3. Soft airborne gravity fall on active GK dive vs normal jump (falls significantly slower than a regular player)
    const divingGK = { ...gk, y: 0.65, vy: 0.8, animState: 'gkDiveRightDiagHigh' as const, actionTimer: 0.9, actionDuration: 1.14 };
    const normalOutfield = { ...awayFW, y: 0.65, vy: 0.8, animState: 'header' as const, actionTimer: 0.2, actionDuration: 0.32 };
    applyPlayerGravity(divingGK, 9.81, 1 / 60);
    applyPlayerGravity(normalOutfield, 9.81, 1 / 60);
    expect(divingGK.vy).toBeGreaterThan(normalOutfield.vy);

    // 4. Trajectory forward sampling finds an earlier, closer-to-GK-axis point on sharp curving/rising flights
    gk.x = -HALF_L + 2.2;
    gk.z = 0.0;
    const curveShot = createInitialBall();
    curveShot.x = -HALF_L + 9.2;
    curveShot.y = 0.88;
    curveShot.z = 0.22;
    curveShot.vx = -14.2;
    curveShot.vy = 2.4;
    curveShot.vz = 0.5;
    curveShot.spinY = 3.2;
    const plane = predictBallAtPlaneWithSpin(curveShot, gk.x, 1, 9.81);
    const sampled = sampleTrajectoryInterceptPoint(curveShot, gk, -HALF_L, 1, 9.81, 0.985, 0.55, plane);
    expect(sampled.predY).toBeLessThanOrEqual(GOAL_HEIGHT);
    expect(Math.abs(sampled.predZ - gk.z)).toBeLessThanOrEqual(Math.abs(plane.predZ - gk.z) + 0.05);
  });

  it('v0.27.0: hugs light shots, rushes slow in-box back-passes (vx=-3.4), handles corner crosses (jump-catch & cột 2 dive), intercepts curves early, parries widest sideline, and rescues goal-line loose balls', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const awayFWR = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    const awayFWL = players.find((p) => p.team === 'away' && p.role === 'FW_L')!;
    const awayMF = players.find((p) => p.team === 'away' && p.role === 'MF')!;
    const parkFar = (keep: string[]) => {
      for (const pl of players) {
        if (!keep.includes(pl.id)) {
          pl.x = 8.0;
          pl.z = 9.0;
        }
      }
    };

    // 1. Light/soft shot slightly off-center -> hug/catch cleanly; rocket shot -> parry wide toward sideline farthest from opponents
    parkFar([gk.id, awayFWR.id, awayMF.id]);
    gk.x = -HALF_L + 1.5;
    gk.z = 0;
    gk.yaw = Math.PI / 2;
    gk.cooldown = 0;
    awayFWR.x = -HALF_L + 6.5;
    awayFWR.z = 2.8;
    awayMF.x = -HALF_L + 7.2;
    awayMF.z = 3.5;

    const softShot = createInitialBall();
    softShot.x = gk.x + 0.2;
    softShot.y = 0.92;
    softShot.z = 0.42;
    softShot.vx = -7.8;
    tryGKSaveOrParry(gk, softShot, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(softShot.inGKHandsId).toBe(gk.id);

    gk.cooldown = 0;
    gk.animState = 'gkReady';
    const rocket = createInitialBall();
    rocket.x = gk.x + 0.2;
    rocket.y = 0.95;
    rocket.z = 0.1;
    rocket.vx = -25.5;
    const safestSign = pickSafestSidelineSign(rocket.x, rocket.z, -HALF_L, 1, [awayFWR, awayMF], 1);
    expect(safestSign).toBe(-1); // opponents stacked on +z -> safest sideline is -z
    tryGKSaveOrParry(gk, rocket, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(rocket.inGKHandsId).toBeNull();
    expect(Math.sign(rocket.vz)).toBe(-1);
    expect(Math.abs(rocket.vz)).toBeGreaterThan(Math.abs(rocket.vx));

    // 2. Slow rolling in-box back-pass at vx = -3.4 (previously frozen by shot-stop block) -> GK rushes fast to meet & hug
    parkFar([gk.id, awayFWR.id]);
    gk.x = -HALF_L + 1.3;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    gk.animState = 'gkReady';
    awayFWR.x = -HALF_L + 6.8;
    awayFWR.z = 0.4;
    const slowBP = createInitialBall();
    slowBP.x = -HALF_L + 4.4;
    slowBP.y = 0.14;
    slowBP.z = 0.1;
    slowBP.vx = -3.4;
    slowBP.lastTouchTeam = 'home';
    slowBP.lastTouchPlayerId = cb.id;
    slowBP.isFootPass = true;
    updateGoalkeeperAI(gk, players, slowBP, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.vx).toBeGreaterThan(0.5);
    expect(gk.lastActionLabel).toContain('chạy nhanh lên ôm gọn');

    // 3. Symmetric airborne corner cross: reachable low/medium -> jump-catch; over-hit high toward cột 2 -> desperate dive back
    for (const defTeam of ['home', 'away'] as const) {
      const atkTeam = defTeam === 'home' ? 'away' : 'home';
      const dir = defTeam === 'home' ? 1 : -1;
      const ownGoalX = -dir * HALF_L;
      const dGK = players.find((p) => p.team === defTeam && p.role === 'GK')!;
      parkFar([dGK.id]);

      // 3a. Reachable medium corner cross
      dGK.x = ownGoalX + dir * 2.8;
      dGK.z = 0.0;
      dGK.y = 0;
      dGK.vx = 0;
      dGK.vz = 0;
      dGK.cooldown = 0;
      dGK.diveCooldown = 0;
      dGK.actionTimer = 0;
      dGK.animState = 'gkReady';
      dGK.heightScale = 1.0;

      const midCross = createInitialBall();
      midCross.x = dGK.x + dir * 0.2;
      midCross.z = 1.2;
      midCross.y = 2.05;
      midCross.vx = -dir * 0.5;
      midCross.vz = -4.2;
      midCross.vy = 1.1;
      midCross.cornerCrossTimer = 2.1;
      midCross.cornerOriginZ = 11.0;
      midCross.cornerAttackTeam = atkTeam;

      const playRef = createInitialReferee(atkTeam);
      playRef.phase = 'PLAY';
      const stepCross = (cross: typeof midCross) =>
        stepBallPhysics(
          cross,
          players,
          playRef,
          1,
          DEFAULT_BOOKGAME_CONFIG.physics,
          1 / 60,
          { postClangCooldown: 0 },
          { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
        );

      let jumped = false;
      for (let f = 0; f < 30; f++) {
        updateGoalkeeperAI(dGK, players, midCross, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
        if (dGK.animState === 'gkJumpParry' || midCross.inGKHandsId === dGK.id) {
          jumped = true;
          break;
        }
        stepCross(midCross);
      }
      expect(jumped).toBe(true);

      // 3b. Over-hit high cross sailing over GK toward far post (cột 2 at -z) -> sprint back & desperate dive back
      dGK.x = ownGoalX + dir * 3.1;
      dGK.z = 0.0;
      dGK.y = 0;
      dGK.vx = 0;
      dGK.vz = 0;
      dGK.cooldown = 0;
      dGK.diveCooldown = 0;
      dGK.actionTimer = 0;
      dGK.animState = 'gkReady';

      const highCross = createInitialBall();
      highCross.x = ownGoalX + dir * 2.6;
      highCross.z = 0.4;
      highCross.y = 3.55;
      highCross.vx = -dir * 0.6;
      highCross.vz = -5.6;
      highCross.vy = 1.8;
      highCross.cornerCrossTimer = 2.1;
      highCross.cornerOriginZ = 11.0;
      highCross.cornerAttackTeam = atkTeam;

      let doveFarPost = false;
      for (let f = 0; f < 35; f++) {
        updateGoalkeeperAI(dGK, players, highCross, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
        if ((dGK.animState === 'gkDiveLeftHigh' || dGK.animState === 'gkDiveRightHigh') && dGK.vx * dir < 0) {
          doveFarPost = true;
          break;
        }
        stepCross(highCross);
      }
      expect(doveFarPost).toBe(true);
    }

    // 4. Curving shot early/mid-segment intercept
    gk.x = -HALF_L + 1.6;
    gk.z = 0.0;
    const sharpCurve = createInitialBall();
    sharpCurve.x = -HALF_L + 10.5;
    sharpCurve.y = 0.85;
    sharpCurve.z = 0.15;
    sharpCurve.vx = -12.5;
    sharpCurve.vy = 1.8;
    sharpCurve.vz = 0.1;
    sharpCurve.spinY = 4.2;
    const plane = predictBallAtPlaneWithSpin(sharpCurve, gk.x, 1, DEFAULT_BOOKGAME_CONFIG.physics.gravity);
    const sampled = sampleTrajectoryInterceptPoint(
      sharpCurve,
      gk,
      -HALF_L,
      1,
      DEFAULT_BOOKGAME_CONFIG.physics.gravity,
      DEFAULT_BOOKGAME_CONFIG.physics.turfFriction,
      DEFAULT_BOOKGAME_CONFIG.physics.ballRestitution,
      plane
    );
    expect(sampled.usingEarlierIntercept).toBe(true);
    expect(sampled.timeToPlane).toBeLessThan(plane.timeToPlane);

    // 5. Goal-line loose ball rescue (never stand watching): hug when clear, smash clear wide when contested, plus late-dive scramble
    parkFar([gk.id, awayFWL.id]);
    gk.x = -HALF_L + 0.55;
    gk.z = 0.0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    gk.animState = 'gkReady';
    awayFWL.x = -HALF_L + 8.0;
    awayFWL.z = 3.0;
    const looseNearGoal = createInitialBall();
    looseNearGoal.x = -HALF_L + 0.35;
    looseNearGoal.y = 0.13;
    looseNearGoal.z = 0.45;
    looseNearGoal.vx = -0.3;
    updateGoalkeeperAI(gk, players, looseNearGoal, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(looseNearGoal.inGKHandsId).toBe(gk.id);

    // Contested right on goal line -> immediate smash clear wide away from opponent on +z
    gk.cooldown = 0;
    gk.animState = 'gkReady';
    gk.actionTimer = 0;
    awayFWL.x = -HALF_L + 0.7;
    awayFWL.z = 0.85;
    const contestedLine = createInitialBall();
    contestedLine.x = -HALF_L + 0.28;
    contestedLine.y = 0.13;
    contestedLine.z = 0.25;
    contestedLine.vx = -2.2;
    updateGoalkeeperAI(gk, players, contestedLine, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(contestedLine.inGKHandsId).toBeNull();
    expect(Math.abs(contestedLine.vz)).toBeGreaterThan(8.0);
    expect(Math.sign(contestedLine.vz)).toBe(-1);

    // Late dive recovery near slow goal-line ball -> scrambles up immediately (actionTimer capped to 0.05)
    gk.animState = 'gkDiveRightLow';
    gk.actionDuration = 1.0;
    gk.actionTimer = 0.28; // progress = 0.72 > 0.68
    gk.x = -HALF_L + 0.9;
    gk.z = 0.0;
    const slowTrickle = createInitialBall();
    slowTrickle.x = -HALF_L + 0.5;
    slowTrickle.z = 1.2;
    slowTrickle.y = 0.13;
    slowTrickle.vx = -0.8;
    handleActiveActionTimer(
      gk,
      players,
      slowTrickle,
      1,
      0.5,
      1 / 60,
      {
        lastCarrierId: null,
        carrierTouchCount: 0,
        lastPassFromId: null,
        lastPassSimSec: -10,
        tackleEvaluated: new Set<string>(),
        tackleTouchedBall: new Set<string>(),
      },
      {
        kickBall: vi.fn(),
        shootBall: vi.fn(),
        onBallTouched: vi.fn(),
        onStartSetPiece: vi.fn(),
        onYellowCard: vi.fn(),
        setFocusSummary: vi.fn(),
        playKickSound: vi.fn(),
      },
      () => {}
    );
    expect(gk.actionTimer).toBeLessThanOrEqual(0.05);
  });

  it('v0.28.0: eliminates ground-shot false jumps, prevents fast-shot sub-step tunneling, enforces 3-zone catch/parry & spills, models deterministic gkShotRead, and stalks 1v1 along bisector with symmetric back-pass rush', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const awayFWR = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    const awayMF = players.find((p) => p.team === 'away' && p.role === 'MF')!;
    const parkFar = (keep: string[]) => {
      for (const pl of players) {
        if (!keep.includes(pl.id)) {
          pl.x = 7.0;
          pl.z = 8.5;
          pl.vx = 0;
          pl.vz = 0;
          pl.animState = 'idle';
        }
      }
    };
    const resetGK = (g: typeof gk, x: number, z: number, yaw: number) => {
      g.x = x;
      g.y = 0;
      g.z = z;
      g.vx = 0;
      g.vy = 0;
      g.vz = 0;
      g.yaw = yaw;
      g.animState = 'gkReady';
      g.actionTimer = 0;
      g.actionDuration = 0;
      g.cooldown = 0;
      g.diveCooldown = 0;
      g.stumbleTimer = 0;
      delete g.gkShotRead;
    };

    // 1. Ground/low shots & low corner crosses never trigger gkJumpParry or retreating overhead fall (even at gkDistFromGoal = 2.6m)
    parkFar([gk.id]);
    for (const startY of [0.14, 0.35]) {
      resetGK(gk, -HALF_L + 2.6, 0, Math.PI / 2);
      const lowShot = createInitialBall();
      lowShot.x = gk.x + 2.2;
      lowShot.y = startY;
      lowShot.z = 0.08;
      lowShot.vx = -14.5;
      lowShot.vy = 0;
      lowShot.lastTouchTeam = 'away';
      lowShot.lastTouchPlayerId = awayFWR.id;
      const playRef = createInitialReferee('home');
      playRef.phase = 'PLAY';
      for (let f = 0; f < 18 && lowShot.inGKHandsId === null; f++) {
        updateGoalkeeperAI(gk, players, lowShot, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
        expect(gk.animState).not.toBe('gkJumpParry');
        expect(gk.animState).not.toBe('gkFall');
        stepBallPhysics(
          lowShot,
          players,
          playRef,
          1,
          DEFAULT_BOOKGAME_CONFIG.physics,
          1 / 60,
          { postClangCooldown: 0 },
          { onPostClang: () => {}, onGoal: () => {}, onSetPiece: () => {} }
        );
      }
    }
    resetGK(gk, -HALF_L + 2.4, 0, Math.PI / 2);
    const lowCross = createInitialBall();
    lowCross.x = gk.x + 0.15;
    lowCross.y = 0.65;
    lowCross.z = 0.9;
    lowCross.vx = -0.3;
    lowCross.vz = -3.6;
    lowCross.vy = 0.2;
    lowCross.cornerCrossTimer = 1.8;
    lowCross.cornerOriginZ = 10.0;
    lowCross.cornerAttackTeam = 'away';
    for (let f = 0; f < 10 && lowCross.inGKHandsId === null; f++) {
      updateGoalkeeperAI(gk, players, lowCross, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      expect(gk.animState).not.toBe('gkJumpParry');
    }

    // 2. Sub-step anti-tunneling: 25.8 m/s rocket right in front of GK near goal line is caught/parried before onGoal
    parkFar([gk.id]);
    resetGK(gk, -HALF_L + 0.45, 0, Math.PI / 2);
    const rocketTunnel = createInitialBall();
    rocketTunnel.x = gk.x + 0.55;
    rocketTunnel.y = 0.95;
    rocketTunnel.z = 0.02;
    rocketTunnel.vx = -25.8;
    rocketTunnel.vy = 0;
    rocketTunnel.vz = 0;
    rocketTunnel.lastTouchTeam = 'away';
    rocketTunnel.lastTouchPlayerId = awayFWR.id;
    const onGoal = vi.fn();
    const hooksTunnel = makeGKHooks();
    const refTunnel = createInitialReferee('home');
    refTunnel.phase = 'PLAY';
    for (let f = 0; f < 4; f++) {
      stepBallPhysics(
        rocketTunnel,
        players,
        refTunnel,
        1,
        DEFAULT_BOOKGAME_CONFIG.physics,
        1 / 60,
        { postClangCooldown: 0 },
        {
          onPostClang: () => {},
          onGoal,
          onSetPiece: () => {},
          onSubStep: () => {
            if (gk.cooldown <= 0) {
              tryGKSaveOrParry(gk, rocketTunnel, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hooksTunnel, () => 0.5, players);
            }
          },
        }
      );
    }
    expect(hooksTunnel.onShotTouchedByGK).toHaveBeenCalledTimes(1);
    expect(onGoal).not.toHaveBeenCalled();

    // 3. 3-zone catch vs parry & reasoned spill
    parkFar([gk.id, awayFWR.id, awayMF.id]);
    awayFWR.x = -HALF_L + 7.5;
    awayFWR.z = 3.2;
    awayMF.x = -HALF_L + 8.0;
    awayMF.z = 4.0;

    // 3a. Strong shot straight at chest (20 m/s) -> hugs cleanly when planted & unscreened
    resetGK(gk, -HALF_L + 1.4, 0, Math.PI / 2);
    const chestStrong = createInitialBall();
    chestStrong.x = gk.x + 0.25;
    chestStrong.y = 0.96;
    chestStrong.z = 0.05;
    chestStrong.vx = -20.0;
    tryGKSaveOrParry(gk, chestStrong, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(chestStrong.inGKHandsId).toBe(gk.id);

    // 3b. Medium shot in comfortable arm span (14.5 m/s) -> hugs cleanly
    resetGK(gk, -HALF_L + 1.4, 0, Math.PI / 2);
    const armMed = createInitialBall();
    armMed.x = gk.x + 0.25;
    armMed.y = 0.96;
    armMed.z = 0.36;
    armMed.vx = -14.5;
    tryGKSaveOrParry(gk, armMed, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(armMed.inGKHandsId).toBe(gk.id);

    // 3c. Extreme rocket (25.5 m/s) at chest -> parries wide to safest sideline (-z, away from +z opponents)
    resetGK(gk, -HALF_L + 1.4, 0, Math.PI / 2);
    const extremeRocket = createInitialBall();
    extremeRocket.x = gk.x + 0.25;
    extremeRocket.y = 0.96;
    extremeRocket.z = 0.05;
    extremeRocket.vx = -25.5;
    tryGKSaveOrParry(gk, extremeRocket, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(extremeRocket.inGKHandsId).toBeNull();
    expect(Math.sign(extremeRocket.vz)).toBe(-1);

    // 3d. Reasoned spill/fumble on low rng() for hard spinning shot; steady hug at rng() = 0.5
    resetGK(gk, -HALF_L + 1.4, 0, Math.PI / 2);
    const spinHard = createInitialBall();
    spinHard.x = gk.x + 0.25;
    spinHard.y = 0.96;
    spinHard.z = 0.05;
    spinHard.vx = -18.5;
    spinHard.spinY = 4.2;
    tryGKSaveOrParry(gk, spinHard, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.02, players);
    expect(spinHard.inGKHandsId).toBeNull();
    expect(Math.abs(spinHard.vz)).toBeGreaterThan(Math.abs(spinHard.vx));
    expect(gk.lastActionLabel).toContain('biên ngoài');

    resetGK(gk, -HALF_L + 1.4, 0, Math.PI / 2);
    const spinHardClean = createInitialBall();
    spinHardClean.x = gk.x + 0.25;
    spinHardClean.y = 0.96;
    spinHardClean.z = 0.05;
    spinHardClean.vx = -18.5;
    spinHardClean.spinY = 4.2;
    tryGKSaveOrParry(gk, spinHardClean, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, makeGKHooks(), () => 0.5, players);
    expect(spinHardClean.inGKHandsId).toBe(gk.id);

    // 4. Deterministic gkShotRead: delay decays once per shot, wrong-footed GK dives slower than planted, cleared when ball leaves
    parkFar([gk.id]);
    resetGK(gk, -HALF_L + 1.3, 0, Math.PI / 2);
    const readBall = createInitialBall();
    readBall.x = gk.x + 4.8;
    readBall.y = 0.72;
    readBall.z = 2.25;
    readBall.vx = -16.0;
    readBall.vy = 1.1;
    readBall.lastTouchTeam = 'away';
    readBall.lastTouchPlayerId = awayFWR.id;
    updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.gkShotRead).toBeDefined();
    const initialDelay = gk.gkShotRead!.delayLeft;
    expect(initialDelay).toBeGreaterThan(0);
    expect(gk.gkShotRead!.wrongFooted).toBe(false);
    updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.gkShotRead!.delayLeft).toBeLessThan(initialDelay);

    // Compare planted vs wrong-footed dive speed
    for (let f = 0; f < 10 && !gk.animState.startsWith('gkDive'); f++) {
      updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.animState.startsWith('gkDive')).toBe(true);
    const plantedDiveVz = Math.abs(gk.vz);

    resetGK(gk, -HALF_L + 1.3, 0, Math.PI / 2);
    gk.vz = -2.4; // Moving opposite to +Z shot
    updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.gkShotRead?.wrongFooted).toBe(true);
    for (let f = 0; f < 18 && !gk.animState.startsWith('gkDive'); f++) {
      updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.animState.startsWith('gkDive')).toBe(true);
    expect(Math.abs(gk.vz)).toBeLessThan(plantedDiveVz);

    // Ball heading away clears gkShotRead
    resetGK(gk, -HALF_L + 1.3, 0, Math.PI / 2);
    gk.gkShotRead = { shooterId: awayFWR.id, lastVx: -15, lastVz: 0, delayLeft: 0.04, errZ: 0.1, errY: 0, wrongFooted: false };
    readBall.vx = 10.0;
    updateGoalkeeperAI(gk, players, readBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    expect(gk.gkShotRead).toBeUndefined();

    // 5. Angle narrowing, defender-screened hold, 1v1 set-position brake & symmetric slow back-pass rush
    // 5a. Defender-screened carrier keeps GK compact (<= 2.35m from own goal line)
    parkFar([gk.id, cb.id, awayFWR.id]);
    resetGK(gk, -HALF_L + 1.8, 0, Math.PI / 2);
    awayFWR.x = -HALF_L + BOX_DEPTH - 0.5;
    awayFWR.z = 1.0;
    cb.x = awayFWR.x - 1.1;
    cb.z = 0.7;
    const screenedBall = createInitialBall();
    screenedBall.x = awayFWR.x - 0.25;
    screenedBall.z = awayFWR.z;
    screenedBall.lastTouchTeam = 'away';
    screenedBall.lastTouchPlayerId = awayFWR.id;
    for (let f = 0; f < 30; f++) {
      updateGoalkeeperAI(gk, players, screenedBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.x - -HALF_L).toBeLessThanOrEqual(2.35);
    expect(gk.lastActionLabel).toContain('hậu vệ kèm');

    // 5b. Open 1v1 carrier inside box: Home & Away GK both stalk along true bisector and brake on shoot windup
    for (const defTeam of ['home', 'away'] as const) {
      const dir = defTeam === 'home' ? 1 : -1;
      const oppTeam = defTeam === 'home' ? 'away' : 'home';
      const ownGoalX = -dir * HALF_L;
      const dGK = players.find((p) => p.team === defTeam && p.role === 'GK')!;
      const attacker = players.find((p) => p.team === oppTeam && p.role === 'FW_R')!;
      parkFar([dGK.id, attacker.id]);
      for (const pl of players) {
        if (pl.id !== dGK.id && pl.id !== attacker.id) {
          pl.x = dir * 10;
          pl.z = -9;
        }
      }
      resetGK(dGK, ownGoalX + dir * 2.2, 0.2, dir === 1 ? Math.PI / 2 : -Math.PI / 2);
      attacker.x = ownGoalX + dir * (BOX_DEPTH - 0.4);
      attacker.z = 1.8;
      attacker.yaw = dir === 1 ? -Math.PI / 2 : Math.PI / 2;
      attacker.animState = 'shoot';
      const oneVOneBall = createInitialBall();
      oneVOneBall.x = attacker.x - dir * 0.25;
      oneVOneBall.z = attacker.z;
      oneVOneBall.lastTouchTeam = oppTeam;
      oneVOneBall.lastTouchPlayerId = attacker.id;
      updateGoalkeeperAI(dGK, players, oneVOneBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      expect(dGK.lastActionLabel).toContain('phanh giữ trụ');
    }

    // 5c. Symmetric slow back-pass advance for Home (dir = 1) and Away (dir = -1)
    for (const defTeam of ['home', 'away'] as const) {
      const dir = defTeam === 'home' ? 1 : -1;
      const ownGoalX = -dir * HALF_L;
      const dGK = players.find((p) => p.team === defTeam && p.role === 'GK')!;
      const mate = players.find((p) => p.team === defTeam && p.role === 'CB')!;
      parkFar([dGK.id, mate.id]);
      for (const pl of players) {
        if (pl.id !== dGK.id && pl.id !== mate.id) {
          pl.x = dir * 9;
          pl.z = 8.5;
        }
      }
      resetGK(dGK, ownGoalX + dir * 1.4, 0, dir === 1 ? Math.PI / 2 : -Math.PI / 2);
      mate.x = ownGoalX + dir * 9.0;
      mate.z = -3.0;
      const bp = createInitialBall();
      bp.x = ownGoalX + dir * (BOX_DEPTH + 1.0);
      bp.y = 0.13;
      bp.z = 0.2;
      bp.vx = -dir * 2.1;
      bp.lastTouchTeam = defTeam;
      bp.lastTouchPlayerId = mate.id;
      bp.isFootPass = true;
      for (let f = 0; f < 10; f++) {
        updateGoalkeeperAI(dGK, players, bp, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
      }
      expect(dGK.vx * dir).toBeGreaterThan(0.5);
      expect((dGK.x - ownGoalX) * dir).toBeGreaterThan(1.55);
    }
  });

  it('v0.31.0: hugs reachable corner crosses into chest even under crowded box pressure, punches only above max hug height, and watches cột 2 in 1v2 when MF is behind', () => {
    const players = spawnRosterPlayers(DEFAULT_BOOKGAME_CONFIG.outfieldAI.visionFovDeg, () => 0.5);
    const gk = players.find((p) => p.team === 'home' && p.role === 'GK')!;
    const cb = players.find((p) => p.team === 'home' && p.role === 'CB')!;
    const mf = players.find((p) => p.team === 'home' && p.role === 'MF')!;
    const awayFWR = players.find((p) => p.team === 'away' && p.role === 'FW_R')!;
    const awayFWL = players.find((p) => p.team === 'away' && p.role === 'FW_L')!;
    const parkFar = (keep: string[]) => {
      for (const pl of players) {
        if (!keep.includes(pl.id)) {
          pl.x = 12.0;
          pl.z = 8.5;
          pl.vx = 0;
          pl.vz = 0;
          pl.animState = 'idle';
        }
      }
    };

    // 1. Crowded reachable corner cross (y = 1.65m, |z| = 1.95m, enemy FW at 1.1m) -> GK hugs into chest (ôm vào lòng), NOT punching out!
    parkFar([gk.id, awayFWR.id]);
    gk.x = -HALF_L + 1.5;
    gk.y = 0;
    gk.z = 1.85;
    gk.yaw = Math.PI / 2;
    gk.cooldown = 0;
    gk.animState = 'gkReady';
    awayFWR.x = gk.x + 0.95;
    awayFWR.z = gk.z + 0.25;

    const hugCross = createInitialBall();
    hugCross.x = gk.x + 0.16;
    hugCross.y = 1.65;
    hugCross.z = 1.95;
    hugCross.vx = -0.5;
    hugCross.vz = -11.5;
    hugCross.vy = 0.2;
    hugCross.cornerCrossTimer = 2.0;
    hugCross.cornerOriginZ = 10.5;
    hugCross.cornerAttackTeam = 'away';

    const hugHooks = makeGKHooks();
    tryGKSaveOrParry(gk, hugCross, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, hugHooks, () => 0.5, players);
    expect(hugCross.inGKHandsId).toBe(gk.id);
    expect(hugHooks.onShotTouchedByGK).toHaveBeenCalledWith('home', true);
    expect(gk.lastActionLabel).toContain('ôm gọn');

    // 2. Genuinely too-high corner cross above max hug height (y = 2.68m during jump peak) -> GK punches/tips out
    gk.cooldown = 0;
    gk.y = 0.12;
    gk.animState = 'gkJumpParry';
    gk.actionDuration = 0.68;
    gk.actionTimer = 0.45;
    const tooHighCross = createInitialBall();
    tooHighCross.x = gk.x + 0.16;
    tooHighCross.y = 2.68;
    tooHighCross.z = 1.95;
    tooHighCross.vx = -0.6;
    tooHighCross.vz = -8.5;
    tooHighCross.vy = 0.4;
    tooHighCross.cornerCrossTimer = 2.0;
    tooHighCross.cornerOriginZ = 10.5;
    tooHighCross.cornerAttackTeam = 'away';

    const highHooks = makeGKHooks();
    tryGKSaveOrParry(gk, tooHighCross, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, highHooks, () => 0.5, players);
    expect(tooHighCross.inGKHandsId).toBeNull();
    expect(highHooks.onShotTouchedByGK).toHaveBeenCalledWith('home', false);

    // 3. 1v2 counter with MF still upfield -> GK steps up lightly (~1.95–2.75m), keeps shot reaction distance, shades toward cột 2 FW, and intercepts cross-box passes
    parkFar([gk.id, cb.id, mf.id, awayFWR.id, awayFWL.id]);
    gk.x = -HALF_L + 1.4;
    gk.y = 0;
    gk.z = 0;
    gk.vx = 0;
    gk.vz = 0;
    gk.cooldown = 0;
    gk.diveCooldown = 0;
    gk.actionTimer = 0;
    gk.animState = 'gkReady';
    cb.x = -HALF_L + 6.4;
    cb.z = 1.2;
    mf.x = 5.5;
    mf.z = 1.0;
    awayFWR.x = -HALF_L + 8.0;
    awayFWR.z = 1.6;
    awayFWL.x = -HALF_L + 6.8;
    awayFWL.z = -3.4;

    const ball1v2 = createInitialBall();
    ball1v2.x = awayFWR.x - 0.25;
    ball1v2.y = 0.13;
    ball1v2.z = awayFWR.z;
    ball1v2.lastTouchTeam = 'away';
    ball1v2.lastTouchPlayerId = awayFWR.id;

    for (let f = 0; f < 35; f++) {
      updateGoalkeeperAI(gk, players, ball1v2, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    const gkDepth = gk.x - -HALF_L;
    expect(gkDepth).toBeGreaterThanOrEqual(1.85);
    expect(gkDepth).toBeLessThanOrEqual(2.85);
    expect(dist2D(gk.x, gk.z, awayFWR.x, awayFWR.z)).toBeGreaterThan(3.4);
    expect(gk.lastActionLabel).toContain('cột 2');

    // Square pass across box toward cột 2 -> GK immediately sprints to intercept!
    const sqPass = createInitialBall();
    sqPass.x = -HALF_L + 3.2;
    sqPass.y = 0.13;
    sqPass.z = 1.6;
    sqPass.vx = -0.4;
    sqPass.vz = -7.5;
    sqPass.lastTouchTeam = 'away';
    sqPass.lastTouchPlayerId = awayFWR.id;
    sqPass.passTargetId = awayFWL.id;
    for (let f = 0; f < 10; f++) {
      updateGoalkeeperAI(gk, players, sqPass, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, makeGKHooks(), () => 0.5);
    }
    expect(gk.vx).toBeGreaterThan(1.5);
    expect(gk.x).toBeGreaterThan(-HALF_L + 2.65);
    expect(gk.lastActionLabel).toContain('cột 2');
  });
});



