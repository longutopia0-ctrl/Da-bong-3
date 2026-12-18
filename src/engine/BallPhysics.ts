import {
  BallEntity,
  BookGameConfig,
  MatchPhase,
  PlayerEntity,
  RefereeState,
  ShotPowerTier,
  TeamId,
} from '../types/game';
import {
  GOAL_DEPTH,
  GOAL_HEIGHT,
  GOAL_POST_RADIUS,
  GOAL_TOP_DEPTH,
  GOAL_WIDTH,
  HALF_L,
  HALF_W,
} from '../config/pitchDimensions';
import { clamp } from './mathUtils';

export interface BallPhysicsCallbacks {
  onPostClang: (isCrossbar: boolean) => void;
  onGoal: (scoringTeam: TeamId) => void;
  onSetPiece: (phase: MatchPhase, team: TeamId, x: number, z: number, label: string) => void;
  onSubStep?: () => void;
}

export function applyPlayerGravity(p: PlayerEntity, gravity: number, dt: number) {
  if (p.y > 0 || p.vy !== 0) {
    const isSlowGKDescent =
      p.role === 'GK' &&
      p.actionTimer > 0 &&
      (p.animState.startsWith('gkDive') || p.animState === 'gkJumpParry');
    const effGravity = isSlowGKDescent
      ? gravity * (p.animState === 'gkJumpParry' ? 0.64 : 0.54)
      : gravity;
    p.vy -= effGravity * dt;
    p.y += p.vy * dt;
    if (p.y <= 0) {
      p.y = 0;
      p.vy = 0;
    }
  }
}

export function computeBallisticPassSpeed(
  gravity: number,
  startY: number,
  dist: number,
  targetPeak: number,
  horizScale: number,
  minSpeed: number,
  maxSpeed: number
): { neededVy: number; horizSpeed: number } {
  const tUp = Math.sqrt(Math.max(0.05, (2 * (targetPeak - startY)) / gravity));
  const tDown = Math.sqrt(Math.max(0.05, (2 * (targetPeak - 0.28)) / gravity));
  const flightTime = tUp + tDown;
  const neededVy = Math.sqrt(Math.max(1.0, 2 * gravity * (targetPeak - startY)));
  const horizSpeed = clamp((dist / flightTime) * horizScale, minSpeed, maxSpeed);
  return { neededVy, horizSpeed };
}

export const AIR_DRAG_RATE = -60 * Math.log(0.994);
export const AIR_QUAD_DRAG = 0.0075;
export const AIR_VY_DRAG_RATE = AIR_DRAG_RATE * 0.42;
export const BALL_BOUNCE_MIN_VY = 0.65;
export const BALL_STOP_SPEED = 0.075;

export function computeAirDragFactor(vx: number, vz: number, subDt: number): number {
  return Math.exp(-(AIR_DRAG_RATE + AIR_QUAD_DRAG * Math.hypot(vx, vz)) * subDt);
}

export function computeBallisticLoftPass(
  gravity: number,
  startY: number,
  dist: number,
  isThrough = false,
  minApex = 2.05
): { speed: number; vy: number; peakY: number; flightTime: number; tier: ShotPowerTier } {
  const safeG = clamp(Number.isFinite(gravity) ? gravity : 22.0, 12, 35);
  const safeStartY = clamp(Number.isFinite(startY) ? startY : 0.13, 0.08, 1.8);
  const d = clamp(dist, 2.0, 32.0);
  const targetPeak = isThrough
    ? clamp(Math.max(safeStartY + 1.35, 2.26 + d * 0.016), 2.26, 2.46)
    : clamp(Math.max(minApex, safeStartY + 1.80, 2.54 + d * 0.026), 2.54, 3.35);
  const landingY = 0.28;
  const tUp = Math.sqrt(Math.max(0.05, (2 * (targetPeak - safeStartY)) / safeG));
  const tDown = Math.sqrt(Math.max(0.05, (2 * Math.max(0.35, targetPeak - landingY)) / safeG));
  const flightTime = tUp + tDown;
  const vy = Math.sqrt(Math.max(2.0, 2 * safeG * Math.max(0.45, targetPeak - safeStartY)));
  const dragDenom = Math.max(0.08, 1 - Math.exp(-AIR_DRAG_RATE * flightTime));
  const rawSpeed = (d * AIR_DRAG_RATE) / dragDenom;
  const speed = isThrough
    ? clamp(rawSpeed * 1.0, 6.4, 23.8)
    : clamp(rawSpeed * 0.94, 4.2, 20.5);
  const tier: ShotPowerTier = d < 7.0 ? 'LIGHT' : d < 13.5 ? 'MEDIUM' : 'HIGH';
  return { speed, vy, peakY: targetPeak, flightTime, tier };
}

function resolveSegmentCollision3D(
  b: BallEntity,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  barRadius: number,
  restitution: number,
  isMainPost: boolean,
  onMainPostHit: (isCrossbar: boolean) => void
): boolean {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  if (lenSq < 1e-6) return false;
  const t = clamp(((b.x - ax) * abx + (b.y - ay) * aby + (b.z - az) * abz) / lenSq, 0, 1);
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const cz = az + abz * t;

  const dx = b.x - cx;
  const dy = b.y - cy;
  const dz = b.z - cz;
  const d = Math.hypot(dx, dy, dz);
  const minDist = barRadius + b.radius;

  if (d < minDist && d > 1e-5) {
    const nx = dx / d;
    const ny = dy / d;
    const nz = dz / d;
    b.x = cx + nx * minDist;
    b.y = Math.max(b.radius, cy + ny * minDist);
    b.z = cz + nz * minDist;

    const vn = b.vx * nx + b.vy * ny + b.vz * nz;
    if (vn < 0) {
      const effRest = clamp(
        restitution * (1.03 - Math.min(Math.abs(vn), 28) * 0.004),
        restitution * 0.85,
        0.82
      );
      const vnx = vn * nx;
      const vny = vn * ny;
      const vnz = vn * nz;
      const vtx = b.vx - vnx;
      const vty = b.vy - vny;
      const vtz = b.vz - vnz;
      const tangDamp = isMainPost ? 0.86 : 0.80;
      b.vx = vtx * tangDamp - vnx * effRest;
      b.vy = vty * tangDamp - vny * effRest;
      b.vz = vtz * tangDamp - vnz * effRest;
      const postTangSpin = clamp((vtx * nz - vtz * nx) * 0.14, -1.8, 1.8);
      b.spinY = clamp(b.spinY * 0.65 + postTangSpin, -6.5, 6.5);
      if (isMainPost) {
        onMainPostHit(Math.abs(cy - GOAL_HEIGHT) < 0.18);
      }
    }
    return true;
  }
  return false;
}

function resolveGoalPostCollisions(
  b: BallEntity,
  prevX: number,
  prevY: number,
  prevZ: number,
  onMainPostHit: (isCrossbar: boolean) => void
) {
  const halfGW = GOAL_WIDTH / 2;
  const backSlopeDu = GOAL_TOP_DEPTH - GOAL_DEPTH;
  const backSlopeDy = GOAL_HEIGHT;
  const backSlopeLen = Math.hypot(backSlopeDu, backSlopeDy);
  const backNu = backSlopeDy / backSlopeLen;
  const backNy = -backSlopeDu / backSlopeLen;

  ([-1, 1] as const).forEach((side) => {
    const gx = side * HALF_L;
    const topBackX = side * (HALF_L + GOAL_TOP_DEPTH);
    const botBackX = side * (HALF_L + GOAL_DEPTH);

    // 1. Solid 3D capsule collisions for Front Posts, Crossbar, A-frame Stanchions, & Base U-Frame
    resolveSegmentCollision3D(b, gx, 0, -halfGW, gx, GOAL_HEIGHT, -halfGW, GOAL_POST_RADIUS, 0.78, true, onMainPostHit);
    resolveSegmentCollision3D(b, gx, 0, halfGW, gx, GOAL_HEIGHT, halfGW, GOAL_POST_RADIUS, 0.78, true, onMainPostHit);
    resolveSegmentCollision3D(b, gx, GOAL_HEIGHT, -halfGW, gx, GOAL_HEIGHT, halfGW, GOAL_POST_RADIUS, 0.78, true, onMainPostHit);

    resolveSegmentCollision3D(b, gx, GOAL_HEIGHT, -halfGW, topBackX, GOAL_HEIGHT, -halfGW, 0.04, 0.65, false, onMainPostHit);
    resolveSegmentCollision3D(b, gx, GOAL_HEIGHT, halfGW, topBackX, GOAL_HEIGHT, halfGW, 0.04, 0.65, false, onMainPostHit);
    resolveSegmentCollision3D(b, topBackX, GOAL_HEIGHT, -halfGW, topBackX, GOAL_HEIGHT, halfGW, 0.04, 0.65, false, onMainPostHit);

    // Diagonal A-frame stanchions
    resolveSegmentCollision3D(b, topBackX, GOAL_HEIGHT, -halfGW, botBackX, 0.035, -halfGW, 0.042, 0.62, false, onMainPostHit);
    resolveSegmentCollision3D(b, topBackX, GOAL_HEIGHT, halfGW, botBackX, 0.035, halfGW, 0.042, 0.62, false, onMainPostHit);

    // Ground U-frame
    resolveSegmentCollision3D(b, gx, 0.035, -halfGW, botBackX, 0.035, -halfGW, 0.038, 0.62, false, onMainPostHit);
    resolveSegmentCollision3D(b, gx, 0.035, halfGW, botBackX, 0.035, halfGW, 0.038, 0.62, false, onMainPostHit);
    resolveSegmentCollision3D(b, botBackX, 0.035, -halfGW, botBackX, 0.035, halfGW, 0.038, 0.62, false, onMainPostHit);

    // 2. Two-Sided Soft Physical Net Collision
    const u = (b.x - gx) * side;
    const prevU = (prevX - gx) * side;
    const uBackAtY = (yVal: number) => GOAL_DEPTH + (GOAL_TOP_DEPTH - GOAL_DEPTH) * clamp(yVal / GOAL_HEIGHT, 0, 1);

    if (u > -0.35 && u < GOAL_DEPTH + 0.45 && Math.abs(b.z) < halfGW + 0.45 && b.y < GOAL_HEIGHT + 0.45) {
      // A. Back sloped net panel
      if (Math.abs(b.z) <= halfGW + 0.02 && b.y <= GOAL_HEIGHT + b.radius * 0.5) {
        const segT = clamp(((u - GOAL_DEPTH) * backSlopeDu + b.y * backSlopeDy) / (backSlopeLen * backSlopeLen), 0, 1);
        const cu = GOAL_DEPTH + backSlopeDu * segT;
        const cy = backSlopeDy * segT;
        const distBack = Math.hypot(u - cu, b.y - cy);
        if (distBack < b.radius) {
          const prevSigned = (prevU - GOAL_DEPTH) * backNu + prevY * backNy;
          const cameFromInside = prevSigned <= 0.02;
          const dirSign = cameFromInside ? -1 : 1;
          const targetU = cu + dirSign * backNu * b.radius;
          const targetY = Math.max(b.radius, cy + dirSign * backNy * b.radius);
          b.x = gx + side * targetU;
          b.y = targetY;

          const vxLocal = b.vx * side;
          const vn = vxLocal * backNu + b.vy * backNy;
          if ((cameFromInside && vn > 0) || (!cameFromInside && vn < 0)) {
            const rest = cameFromInside ? 0.14 : 0.34;
            const newVn = -vn * rest;
            const tangScale = cameFromInside ? 0.44 : 0.76;
            const tu = (vxLocal - vn * backNu) * tangScale;
            const ty = (b.vy - vn * backNy) * tangScale;
            b.vx = side * (tu + newVn * backNu);
            b.vy = ty + newVn * backNy;
            b.vz *= cameFromInside ? 0.46 : 0.80;
            b.spinY *= cameFromInside ? 0.45 : 0.78;
            if (cameFromInside && Math.hypot(b.vx, b.vy, b.vz) < 0.30) {
              b.vx *= 0.25;
              b.vz *= 0.25;
            }
          }
        }
      }

      // B. Roof net panel
      const uCur = (b.x - gx) * side;
      if (uCur >= 0.02 && uCur <= GOAL_TOP_DEPTH + b.radius * 0.4 && Math.abs(b.z) <= halfGW + 0.02) {
        if (prevY <= GOAL_HEIGHT && b.y > GOAL_HEIGHT - b.radius) {
          b.y = GOAL_HEIGHT - b.radius;
          b.vy = -Math.abs(b.vy) * 0.16 - 0.10;
          b.vx *= 0.54;
          b.vz *= 0.54;
          b.spinY *= 0.55;
        } else if (prevY > GOAL_HEIGHT && b.y < GOAL_HEIGHT + b.radius) {
          b.y = GOAL_HEIGHT + b.radius;
          b.vy = Math.abs(b.vy) * 0.36 + 0.42;
          b.vx *= 0.80;
          b.vz *= 0.80;
        }
      }

      // C. Left & Right trapezoidal side net panels
      const uSide = (b.x - gx) * side;
      const maxSideU = uBackAtY(b.y);
      if (uSide >= 0.02 && uSide <= maxSideU + b.radius * 0.35 && b.y <= GOAL_HEIGHT) {
        ([-1, 1] as const).forEach((zSide) => {
          const wasInsideZ = prevZ * zSide < halfGW;
          if (wasInsideZ && b.z * zSide > halfGW - b.radius) {
            b.z = zSide * (halfGW - b.radius);
            b.vz = -zSide * Math.abs(b.vz) * 0.18;
            b.vx *= 0.54;
            b.vy *= 0.66;
            b.spinY *= 0.55;
          } else if (!wasInsideZ && b.z * zSide < halfGW + b.radius && b.z * zSide > halfGW - 0.55) {
            b.z = zSide * (halfGW + b.radius);
            b.vz = zSide * (Math.abs(b.vz) * 0.34 + 0.22);
            b.vx *= 0.78;
          }
        });
      }
    }
  });
}

function checkGoalAndBounds(
  b: BallEntity,
  half: 1 | 2,
  prevX: number,
  prevY: number,
  prevZ: number,
  callbacks: BallPhysicsCallbacks
) {
  const halfGW = GOAL_WIDTH / 2;
  const mouthHalfZ = halfGW - GOAL_POST_RADIUS * 0.7;
  const mouthMaxY = GOAL_HEIGHT - GOAL_POST_RADIUS * 0.7;

  // 1. Strict GOAL Law
  if (b.x > HALF_L + b.radius && prevX <= HALF_L + b.radius + 0.05) {
    const t = clamp((HALF_L + b.radius - prevX) / Math.max(1e-5, b.x - prevX), 0, 1);
    const crossZ = prevZ + (b.z - prevZ) * t;
    const crossY = prevY + (b.y - prevY) * t;
    if (
      Math.abs(crossZ) <= mouthHalfZ &&
      Math.abs(b.z) <= mouthHalfZ &&
      crossY <= mouthMaxY &&
      b.y <= mouthMaxY &&
      b.x <= HALF_L + GOAL_DEPTH + 0.05
    ) {
      callbacks.onGoal(half === 2 ? 'away' : 'home');
      return;
    }
  }

  if (b.x < -HALF_L - b.radius && prevX >= -HALF_L - b.radius - 0.05) {
    const t = clamp((-HALF_L - b.radius - prevX) / Math.min(-1e-5, b.x - prevX), 0, 1);
    const crossZ = prevZ + (b.z - prevZ) * t;
    const crossY = prevY + (b.y - prevY) * t;
    if (
      Math.abs(crossZ) <= mouthHalfZ &&
      Math.abs(b.z) <= mouthHalfZ &&
      crossY <= mouthMaxY &&
      b.y <= mouthMaxY &&
      b.x >= -HALF_L - GOAL_DEPTH - 0.05
    ) {
      callbacks.onGoal(half === 2 ? 'home' : 'away');
      return;
    }
  }

  // 2. Side Touchline -> Throw-In
  if (Math.abs(b.z) > HALF_W + b.radius) {
    const takerTeam: TeamId = b.lastTouchTeam === 'home' ? 'away' : 'home';
    const clampX = clamp(b.x, -HALF_L + 1.0, HALF_L - 1.0);
    const edgeZ = Math.sign(b.z) * (HALF_W - 0.15);
    callbacks.onSetPiece('THROW_IN', takerTeam, clampX, edgeZ, `Đá biên cho ${takerTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`);
    return;
  }

  // 3. End Goal Line outside goal mouth -> Corner or Goal Kick
  if (Math.abs(b.x) > HALF_L + b.radius) {
    const defendingTeam: TeamId =
      b.x < 0 ? (half === 2 ? 'away' : 'home') : (half === 2 ? 'home' : 'away');
    const attackingTeam: TeamId = defendingTeam === 'home' ? 'away' : 'home';

    if (b.lastTouchTeam === defendingTeam) {
      const cornerX = Math.sign(b.x) * (HALF_L - 0.55);
      const cornerZ = (b.z >= 0 ? 1 : -1) * (HALF_W - 0.55);
      callbacks.onSetPiece('CORNER', attackingTeam, cornerX, cornerZ, `Phạt góc cho ${attackingTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`);
    } else {
      const gkX = Math.sign(b.x) * (HALF_L - 2.3);
      const gkZ = clamp(b.z, -2.5, 2.5);
      callbacks.onSetPiece('GOAL_KICK', defendingTeam, gkX, gkZ, `Phát bóng lên: ${defendingTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`);
    }
  }
}

export function stepBallPhysics(
  b: BallEntity,
  players: readonly PlayerEntity[],
  referee: RefereeState,
  half: 1 | 2,
  phys: BookGameConfig['physics'],
  dt: number,
  state: { postClangCooldown: number },
  callbacks: BallPhysicsCallbacks
) {
  if (b.inGKHandsId) {
    b.passTargetId = null;
    b.passProtectTimer = 0;
    b.cornerCrossTimer = 0;
    b.cornerAttackTeam = null;
    const gk = players.find((p) => p.id === b.inGKHandsId);
    if (gk) {
      const fwdX = Math.sin(gk.yaw);
      const fwdZ = Math.cos(gk.yaw);
      b.x = gk.x + fwdX * 0.45;
      b.y = 1.05;
      b.z = gk.z + fwdZ * 0.45;
      b.vx = 0;
      b.vy = 0;
      b.vz = 0;
      b.spinX = 0;
      b.spinY = 0;
      b.spinZ = 0;
      b.gkHoldTimer += dt;
      return;
    }
    b.inGKHandsId = null;
  }

  if (b.passProtectTimer > 0) {
    b.passProtectTimer = Math.max(0, b.passProtectTimer - dt);
    if (b.passProtectTimer <= 0 || (Math.hypot(b.vx, b.vz) < 2.1 && b.y <= b.radius + 0.32)) {
      b.passTargetId = null;
      b.passProtectTimer = 0;
    }
  }

  if (b.cornerCrossTimer && b.cornerCrossTimer > 0) {
    b.cornerCrossTimer = Math.max(0, b.cornerCrossTimer - dt);
    if (b.cornerCrossTimer <= 0 || (Math.hypot(b.vx, b.vz) < 2.0 && b.y <= b.radius + 0.08)) {
      b.cornerCrossTimer = 0;
      b.cornerAttackTeam = null;
    }
  }

  if (referee.phase !== 'PLAY' && referee.phase !== 'GOAL_CELEBRATION') {
    b.x = referee.setPiecePos.x;
    b.y = referee.setPiecePos.y;
    b.z = referee.setPiecePos.z;
    b.vx = 0;
    b.vy = 0;
    b.vz = 0;
    b.spinX = 0;
    b.spinY = 0;
    b.spinZ = 0;
    return;
  }

  if (state.postClangCooldown > 0) {
    state.postClangCooldown = Math.max(0, state.postClangCooldown - dt);
  }

  const speed = Math.hypot(b.vx, b.vy, b.vz);
  const subSteps = speed > 21 ? 6 : speed * dt > 0.06 ? 4 : 2;
  const subDt = dt / subSteps;

  const handleMainPostHit = (isCrossbar: boolean) => {
    if (state.postClangCooldown <= 0) {
      state.postClangCooldown = 0.22;
      callbacks.onPostClang(isCrossbar);
    }
  };

  for (let s = 0; s < subSteps; s++) {
    const prevX = b.x;
    const prevY = b.y;
    const prevZ = b.z;

    if (Math.hypot(b.vx, b.vz) > 1.8 && Math.abs(b.spinY) > 0.01) {
      const magnusFactor = 0.165;
      b.vx += -b.vz * b.spinY * magnusFactor * subDt;
      b.vz += b.vx * b.spinY * magnusFactor * subDt;
    }

    b.vy -= phys.gravity * subDt;
    b.x += b.vx * subDt;
    b.y += b.vy * subDt;
    b.z += b.vz * subDt;

    if (b.y <= b.radius) {
      b.y = b.radius;
      if (b.vy < -BALL_BOUNCE_MIN_VY) {
        b.vy = -b.vy * phys.ballRestitution * (Math.abs(b.vy) < 1.8 ? 0.88 : 1.0);
      } else {
        b.vy = 0;
      }
      const groundDamp = Math.pow(phys.turfFriction, subDt * 60);
      b.vx *= groundDamp;
      b.vz *= groundDamp;
      if (b.vy === 0) {
        const horizSpd = Math.hypot(b.vx, b.vz);
        if (horizSpd < 1.8) {
          const rollSlow = Math.pow(0.955, subDt * 60);
          b.vx *= rollSlow;
          b.vz *= rollSlow;
        }
        if (Math.hypot(b.vx, b.vz) < BALL_STOP_SPEED) {
          b.vx = 0;
          b.vz = 0;
        }
      }
      b.spinY *= Math.pow(0.94, subDt * 60);
      if (Math.abs(b.spinY) < 0.04) b.spinY = 0;
    } else {
      const airDamp = computeAirDragFactor(b.vx, b.vz, subDt);
      b.vx *= airDamp;
      b.vz *= airDamp;
      b.vy *= Math.exp(-AIR_VY_DRAG_RATE * subDt);
      b.spinY *= Math.pow(0.992, subDt * 60);
    }

    resolveGoalPostCollisions(b, prevX, prevY, prevZ, handleMainPostHit);

    if (referee.phase === 'PLAY') {
      if (callbacks.onSubStep && !b.inGKHandsId) {
        callbacks.onSubStep();
        if (b.inGKHandsId) break;
      }
      checkGoalAndBounds(b, half, prevX, prevY, prevZ, callbacks);
      if (referee.phase !== 'PLAY') break;
    }
  }

  const finalSpd = Math.hypot(b.vx, b.vy, b.vz);
  if (finalSpd < 1e-4) {
    b.spinX = 0;
    b.spinY = 0;
    b.spinZ = 0;
  } else if (b.y <= b.radius + 0.02) {
    b.spinX = b.vz / b.radius;
    b.spinZ = -b.vx / b.radius;
  } else {
    const airSpinDamp = Math.pow(0.985, dt * 60);
    b.spinX *= airSpinDamp;
    b.spinZ *= airSpinDamp;
    if (Math.hypot(b.spinX, b.spinZ) < 0.8) {
      b.spinX += (b.vz / b.radius) * 0.25 * 0.15;
      b.spinZ += (-b.vx / b.radius) * 0.25 * 0.15;
    }
  }
}
