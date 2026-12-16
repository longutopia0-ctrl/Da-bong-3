import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOOKGAME_CONFIG } from '../src/config/bookGameDefaults';
import { BOX_DEPTH, GOAL_WIDTH, HALF_L } from '../src/config/pitchDimensions';
import {
  findSafeGKDistributionPlan,
  GKHooks,
  predictBallAtPlaneWithSpin,
  tryGKSaveOrParry,
  updateGoalkeeperAI,
} from '../src/engine/GoalkeeperAI';
import { stepBallPhysics } from '../src/engine/BallPhysics';
import { createInitialBall, createInitialReferee, spawnRosterPlayers } from '../src/engine/MatchSnapshot';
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
    expect(highBall.vx).toBeGreaterThan(0);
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

    // 1. Overpowered rocket with clear sight & safe teammate on +Z flank -> parry toward safe teammate
    const rocket = createInitialBall();
    rocket.x = gk.x + 0.30;
    rocket.y = 0.72;
    rocket.z = 0.05;
    rocket.vx = -(DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold + 2.5);
    const safeHooks = makeGKHooks();
    tryGKSaveOrParry(gk, rocket, 1, DEFAULT_BOOKGAME_CONFIG.gkAI, safeHooks, () => 0.9, players);

    expect(rocket.inGKHandsId).toBeNull();
    expect(rocket.vx).toBeGreaterThan(0);
    expect(rocket.vz).toBeGreaterThan(0); // Deflected toward cb at z = +6.2
    expect(gk.lastActionLabel).toContain('đồng đội an toàn');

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
      expect(gk.lastActionLabel).toMatch(/giữ góc|thu hẹp góc/i);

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
    expect(peakGkVy).toBeGreaterThan(3.0);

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
    parryBall.vx = -(DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold + 3.0);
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
    for (let i = 0; i < 45; i++) {
      updateGoalkeeperAI(gk, players, backBall, 1, DEFAULT_BOOKGAME_CONFIG, 1 / 60, hooksBack, () => 0.5);
    }
    expect(gk.x).toBeGreaterThan(-HALF_L + 2.2);
    expect(gk.lastActionLabel).toMatch(/chuyền về|đón sớm/i);

    // 2. Enemy FW threatens near outside box line (<= BOX_DEPTH + 2.3) -> GK closes to medium distance along shot ray & CB/MF locks remaining runner (cột hai)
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
    expect(gk.x).toBeGreaterThan(-HALF_L + 2.1);
    expect(gk.lastActionLabel).toMatch(/sát vạch vôi|cự ly TB/i);
    expect(mf.hasGKCommand || cb.hasGKCommand).toBeTruthy();

    // 3. Dive glide & ~0.60s grounded recovery (actionDuration = 0.90s): dive moves GK noticeably laterally, then slows on turf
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
    expect(gk.actionDuration).toBeCloseTo(0.90, 2);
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
    for (let f = 0; f < 54; f++) {
      handleActiveActionTimer(gk, players, farLongBall, 1, 0.5, 1 / 60, dummyRuntime, dummyHooks, () => {});
    }
    expect(Math.abs(gk.z - startDiveZ)).toBeGreaterThan(0.65);
    expect(gk.actionTimer).toBe(0);
  });
});

