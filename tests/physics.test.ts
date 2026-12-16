import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOOKGAME_CONFIG } from '../src/config/bookGameDefaults';
import { GOAL_DEPTH, GOAL_HEIGHT, GOAL_WIDTH, HALF_L, HALF_W } from '../src/config/pitchDimensions';
import { BallPhysicsCallbacks, computeBallisticPassSpeed, stepBallPhysics } from '../src/engine/BallPhysics';
import { createInitialBall, createInitialReferee } from '../src/engine/MatchSnapshot';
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
});
