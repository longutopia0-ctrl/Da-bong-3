import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOOKGAME_CONFIG } from '../src/config/bookGameDefaults';
import { BOX_DEPTH, HALF_L } from '../src/config/pitchDimensions';
import { findSafeGKDistributionPlan, GKHooks, tryGKSaveOrParry } from '../src/engine/GoalkeeperAI';
import { createInitialBall, spawnRosterPlayers } from '../src/engine/MatchSnapshot';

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
});
