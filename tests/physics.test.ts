import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOOKGAME_CONFIG } from '../src/config/bookGameDefaults';
import { GOAL_DEPTH, GOAL_HEIGHT, GOAL_WIDTH, HALF_L, HALF_W } from '../src/config/pitchDimensions';
import {
  AIR_QUAD_DRAG,
  BALL_STOP_SPEED,
  BallPhysicsCallbacks,
  computeAirDragFactor,
  computeBallisticPassSpeed,
  stepBallPhysics,
} from '../src/engine/BallPhysics';
import { FootballSimulation } from '../src/engine/FootballSimulation';
import { createInitialBall, createInitialReferee } from '../src/engine/MatchSnapshot';
import { SoundEngine } from '../src/engine/SoundEngine';
import { normalizeAngle } from '../src/engine/mathUtils';

describe('mathUtils & BallPhysics', () => {
  it('normalizeAngle handles extreme and non-finite angles in O(1)', () => {
    expect(normalizeAngle(0)).toBeCloseTo(0, 6);
    expect(normalizeAngle(Math.PI * 3)).toBeCloseTo(-Math.PI, 5);
    expect(normalizeAngle(1e9)).toBeGreaterThanOrEqual(-Math.PI);
    expect(normalizeAngle(1e9)).toBeLessThanOrEqual(Math.PI);
    expect(normalizeAngle(Number.NaN)).toBe(0);
    expect(normalizeAngle(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('applies gravity and turf restitution bounce when ball hits turf', () => {
    const ball = createInitialBall();
    ball.y = 0.2;
    ball.vy = -6.0;
    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const state = { postClangCooldown: 0 };

    for (let i = 0; i < 6; i++) {
      stepBallPhysics(ball, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, state, {
        onPostClang: vi.fn(),
        onGoal: vi.fn(),
        onSetPiece: vi.fn(),
      });
    }

    expect(ball.vy).toBeGreaterThan(0);
    expect(ball.y).toBeGreaterThanOrEqual(ball.radius);
  });

  it('applies Magnus lateral curve when ball has spinY in flight', () => {
    const straight = createInitialBall();
    straight.x = 0;
    straight.y = 1.0;
    straight.vx = 18;
    straight.vy = 4;
    straight.spinY = 0;

    const curved = createInitialBall();
    curved.x = 0;
    curved.y = 1.0;
    curved.vx = 18;
    curved.vy = 4;
    curved.spinY = 4.2;

    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const noopCallbacks = {
      onPostClang: vi.fn(),
      onGoal: vi.fn(),
      onSetPiece: vi.fn(),
    };

    for (let i = 0; i < 20; i++) {
      stepBallPhysics(straight, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, noopCallbacks);
      stepBallPhysics(curved, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, noopCallbacks);
    }

    expect(Math.abs(curved.z - straight.z)).toBeGreaterThan(0.25);
  });

  it('triggers onPostClang and deflects ball hitting front goalpost', () => {
    const ball = createInitialBall();
    const postZ = GOAL_WIDTH / 2;
    ball.x = HALF_L - 0.18;
    ball.y = 1.0;
    ball.z = postZ;
    ball.vx = 16;

    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const onPostClang = vi.fn();
    const onGoal = vi.fn();

    for (let i = 0; i < 4; i++) {
      stepBallPhysics(ball, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
        onPostClang,
        onGoal,
        onSetPiece: vi.fn(),
      });
    }

    expect(onPostClang).toHaveBeenCalledWith(false);
    expect(onGoal).not.toHaveBeenCalled();
    expect(ball.vx).toBeLessThan(0);
  });

  it('awards goal only when ball crosses strictly inside goal mouth, not above crossbar or exterior net', () => {
    // 1. Valid goal into away goal (+HALF_L in half 1)
    const refValid = createInitialReferee('home');
    refValid.phase = 'PLAY';
    const validBall = createInitialBall();
    validBall.x = HALF_L - 0.05;
    validBall.y = 0.8;
    validBall.z = 0.3;
    validBall.vx = 18;
    const onGoalValid = vi.fn(() => {
      refValid.phase = 'GOAL_CELEBRATION';
    });
    const onSetPieceValid = vi.fn<BallPhysicsCallbacks['onSetPiece']>((phase) => {
      refValid.phase = phase;
    });
    for (let i = 0; i < 4; i++) {
      stepBallPhysics(validBall, [], refValid, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
        onPostClang: vi.fn(),
        onGoal: onGoalValid,
        onSetPiece: onSetPieceValid,
      });
    }
    expect(onGoalValid).toHaveBeenCalledTimes(1);
    expect(onGoalValid).toHaveBeenCalledWith('home');
    expect(onSetPieceValid).not.toHaveBeenCalled();

    // 2. Shot over crossbar -> Goal Kick (attacker touched last) or Corner (defender touched last)
    const refHigh = createInitialReferee('home');
    refHigh.phase = 'PLAY';
    const highBall = createInitialBall();
    highBall.x = HALF_L - 0.05;
    highBall.y = GOAL_HEIGHT + 0.55;
    highBall.z = 0;
    highBall.vx = 18;
    highBall.vy = 2;
    highBall.lastTouchTeam = 'home';
    const onGoalHigh = vi.fn(() => {
      refHigh.phase = 'GOAL_CELEBRATION';
    });
    const onSetPieceHigh = vi.fn<BallPhysicsCallbacks['onSetPiece']>((phase) => {
      refHigh.phase = phase;
    });
    for (let i = 0; i < 4; i++) {
      stepBallPhysics(highBall, [], refHigh, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
        onPostClang: vi.fn(),
        onGoal: onGoalHigh,
        onSetPiece: onSetPieceHigh,
      });
    }
    expect(onGoalHigh).not.toHaveBeenCalled();
    expect(onSetPieceHigh).toHaveBeenCalledTimes(1);
    expect(onSetPieceHigh.mock.calls[0][0]).toBe('GOAL_KICK');

    // 3. Exterior side-net collision from behind goal line cannot phase inside to score
    const refExt = createInitialReferee('home');
    refExt.phase = 'PLAY';
    const exteriorBall = createInitialBall();
    exteriorBall.x = HALF_L + GOAL_DEPTH * 0.45;
    exteriorBall.y = 0.7;
    exteriorBall.z = GOAL_WIDTH / 2 + 0.16;
    exteriorBall.vz = -10;
    const onGoalExt = vi.fn(() => {
      refExt.phase = 'GOAL_CELEBRATION';
    });
    stepBallPhysics(exteriorBall, [], refExt, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
      onPostClang: vi.fn(),
      onGoal: onGoalExt,
      onSetPiece: vi.fn<BallPhysicsCallbacks['onSetPiece']>((phase) => {
        refExt.phase = phase;
      }),
    });
    expect(onGoalExt).not.toHaveBeenCalled();
    expect(exteriorBall.z).toBeGreaterThanOrEqual(GOAL_WIDTH / 2 + exteriorBall.radius - 0.01);
  });

  it('triggers throw-in on touchline exit and computes bounded ballistic pass speeds', () => {
    const ref = createInitialReferee('home');
    ref.phase = 'PLAY';
    const ball = createInitialBall();
    ball.x = 4;
    ball.z = HALF_W + 0.05;
    ball.vz = 8;
    ball.lastTouchTeam = 'home';
    const onSetPiece = vi.fn<BallPhysicsCallbacks['onSetPiece']>((phase) => {
      ref.phase = phase;
    });

    stepBallPhysics(ball, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
      onPostClang: vi.fn(),
      onGoal: vi.fn(),
      onSetPiece,
    });

    expect(onSetPiece).toHaveBeenCalledTimes(1);
    expect(onSetPiece.mock.calls[0][0]).toBe('THROW_IN');
    expect(onSetPiece.mock.calls[0][1]).toBe('away');

    const loft = computeBallisticPassSpeed(DEFAULT_BOOKGAME_CONFIG.physics.gravity, 0.24, 12, 3.4, 0.95, 5, 16);
    expect(loft.neededVy).toBeGreaterThan(5);
    expect(loft.horizSpeed).toBeGreaterThanOrEqual(5);
    expect(loft.horizSpeed).toBeLessThanOrEqual(16);
  });

  it('v0.29.0: zeroes velocity & spin on dead-ball lock, applies quadratic air drag, snaps slow rolls to exact zero, rebounds crossbar in PLAY, damps net impacts, and labels foot volleys', () => {
    const noopCallbacks = {
      onPostClang: vi.fn(),
      onGoal: vi.fn(),
      onSetPiece: vi.fn(),
    };

    // 1. Dead-ball set-piece / kickoff lock zeroes vx/vy/vz AND spinX/spinY/spinZ
    for (const phase of ['KICKOFF', 'CORNER', 'THROW_IN'] as const) {
      const deadBall = createInitialBall();
      deadBall.vx = 5;
      deadBall.vy = 2;
      deadBall.vz = -4;
      deadBall.spinX = 8;
      deadBall.spinY = 6;
      deadBall.spinZ = -7;
      const ref = createInitialReferee('home');
      ref.phase = phase;
      ref.setPiecePos = { x: 0, y: deadBall.radius, z: 0 };
      stepBallPhysics(deadBall, [], ref, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, noopCallbacks);
      expect(deadBall.vx).toBe(0);
      expect(deadBall.vy).toBe(0);
      expect(deadBall.vz).toBe(0);
      expect(deadBall.spinX).toBe(0);
      expect(deadBall.spinY).toBe(0);
      expect(deadBall.spinZ).toBe(0);
    }

    // 2. Quadratic air drag decelerates a 25 m/s shot proportionally faster than an 8 m/s pass
    expect(AIR_QUAD_DRAG).toBeGreaterThan(0);
    const fastFactor = computeAirDragFactor(25, 0, 0.25);
    const slowFactor = computeAirDragFactor(8, 0, 0.25);
    expect(fastFactor).toBeLessThan(slowFactor);

    // 3. Slow rolling ball snaps to exact 0 velocity & spin (dead-stop)
    const slowBall = createInitialBall();
    slowBall.y = slowBall.radius;
    slowBall.vx = BALL_STOP_SPEED * 0.65;
    slowBall.vz = 0.01;
    slowBall.spinX = 0.4;
    slowBall.spinZ = -0.3;
    const playRef = createInitialReferee('home');
    playRef.phase = 'PLAY';
    for (let i = 0; i < 4; i++) {
      stepBallPhysics(slowBall, [], playRef, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, noopCallbacks);
    }
    expect(slowBall.vx).toBe(0);
    expect(slowBall.vz).toBe(0);
    expect(slowBall.spinX).toBe(0);
    expect(slowBall.spinZ).toBe(0);

    // 4. Crossbar hit bouncing back into pitch applies tangential damping & keeps phase === 'PLAY'
    const barBall = createInitialBall();
    barBall.x = HALF_L - 0.16;
    barBall.y = GOAL_HEIGHT;
    barBall.z = 0;
    barBall.vx = 18;
    barBall.vz = 6;
    const barRef = createInitialReferee('home');
    barRef.phase = 'PLAY';
    const onBarClang = vi.fn();
    const onBarGoal = vi.fn();
    const onBarSetPiece = vi.fn();
    for (let i = 0; i < 4; i++) {
      stepBallPhysics(barBall, [], barRef, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, {
        onPostClang: onBarClang,
        onGoal: onBarGoal,
        onSetPiece: onBarSetPiece,
      });
    }
    expect(onBarClang).toHaveBeenCalled();
    expect(barRef.phase).toBe('PLAY');
    expect(onBarGoal).not.toHaveBeenCalled();
    expect(onBarSetPiece).not.toHaveBeenCalled();
    expect(barBall.vx).toBeLessThan(0);
    expect(Math.abs(barBall.vz)).toBeLessThan(5.95);

    // 5. Net impact inside goal damps velocity strongly
    const netBall = createInitialBall();
    netBall.x = HALF_L + GOAL_DEPTH * 0.72;
    netBall.y = 0.8;
    netBall.z = 0.2;
    netBall.vx = 16;
    netBall.vz = 3;
    const netRef = createInitialReferee('home');
    netRef.phase = 'GOAL_CELEBRATION';
    for (let i = 0; i < 12; i++) {
      stepBallPhysics(netBall, [], netRef, 1, DEFAULT_BOOKGAME_CONFIG.physics, 1 / 60, { postClangCooldown: 0 }, noopCallbacks);
    }
    expect(Math.hypot(netBall.vx, netBall.vz)).toBeLessThan(8.5);

    // 6. shootBall displays 'Sút vô-lê' label for VOLLEY_HEADER when headerType is omitted
    const sim = new FootballSimulation(DEFAULT_BOOKGAME_CONFIG, new SoundEngine(), [], undefined, [], undefined, [], undefined, null, 2903);
    const shooter = sim.players.find((p) => p.id === 'home_FW_R')!;
    shooter.x = HALF_L - 4.0;
    shooter.z = 0;
    shooter.yaw = Math.PI / 2;
    sim.ball.x = shooter.x + 0.25;
    sim.ball.y = 0.62;
    sim.ball.z = 0;
    (sim as unknown as {
      shootBall: (...args: unknown[]) => void;
    }).shootBall(shooter, HALF_L, 0.8, 1.0, 20, 0.7, 'HIGH', 0, 'VOLLEY_HEADER', undefined, false, { isOneTouch: true });
    expect(shooter.lastActionLabel).toContain('Sút vô-lê');
    expect(sim.lastShot?.shotStyleLabel).toBe('Sút vô-lê');
  });
});
