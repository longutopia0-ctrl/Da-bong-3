import {
  BallEntity,
  BookGameConfig,
  MatchPhase,
  PlayerEntity,
  RefereeState,
  TacticalRole,
  TeamId,
} from '../types/game';
import { BOX_DEPTH, HALF_L, HALF_W } from '../config/pitchDimensions';
import {
  clamp,
  clampFromOwn,
  dist2D,
  getTeamDir,
  moveAngleToward,
} from './mathUtils';
import { applyPlayerGravity } from './BallPhysics';
import type { RandomFn } from './SeededRandom';

export function getKickoffSlot(
  p: PlayerEntity,
  kickoffTeam: TeamId,
  half: 1 | 2
): { x: number; z: number } {
  const dir = getTeamDir(p.team, half);
  if (p.role === 'GK') return { x: -dir * (HALF_L - 1.1), z: 0 };
  if (p.role === 'CB') return { x: -dir * 10.5, z: 0 };
  if (p.role === 'MF') return { x: -dir * 5.2, z: 1.8 * dir };
  if (p.role === 'FW_L') {
    const hasKickoff = p.team === kickoffTeam;
    return {
      x: hasKickoff ? -dir * 0.85 : -dir * 4.2,
      z: (hasKickoff ? -0.4 : -4.5) * dir,
    };
  }
  return { x: -dir * 3.8, z: 4.5 * dir };
}

// Only used by Referee during frozen set-pieces (NO rigid anchors during live play!)
export function getSetPieceSlot(
  player: PlayerEntity,
  ballX: number,
  ballZ: number,
  half: 1 | 2
): { x: number; z: number } {
  const dir = getTeamDir(player.team, half);
  const ownGoalX = -dir * HALF_L;
  const progress = (ballX * dir) / HALF_L;

  switch (player.role) {
    case 'GK':
      return { x: ownGoalX + dir * 1.15, z: clamp(ballZ * 0.18, -1.6, 1.6) };
    case 'CB':
      return {
        x: clampFromOwn(dir, ownGoalX + dir * (6.2 + (progress + 1) * 3.8), 3.2, 8.0),
        z: clamp(ballZ * 0.4, -4.5, 4.5),
      };
    case 'MF':
      return {
        x: clampFromOwn(dir, ownGoalX + dir * (12.0 + (progress + 1) * 2.5), 6.0, 5.5),
        z: clamp(ballZ * 0.45, -5.5, 5.5),
      };
    case 'FW_L':
    case 'FW_R': {
      const laneSign = (player.role === 'FW_L' ? -1 : 1) * dir;
      return {
        x: clampFromOwn(dir, ballX * 0.5 + dir * 4.2, 6.0, 2.6),
        z: clamp(laneSign * 4.2, -HALF_W + 2, HALF_W - 2),
      };
    }
  }
}

export function resetPlayersForKickoff(
  players: PlayerEntity[],
  referee: RefereeState,
  team: TeamId,
  half: 1 | 2
) {
  referee.phase = 'KICKOFF';
  referee.phaseTimer = 0.75;
  referee.setPieceTeam = team;
  referee.setPiecePos = { x: 0, y: 0.13, z: 0 };
  referee.wallPlayerIds = [];
  referee.lastCall = `Hiệp ${half} · Giao bóng: ${team === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`;
  referee.lastCallType = 'info';

  players.forEach((p) => {
    if (p.isEjected) {
      p.vx = 0;
      p.vy = 0;
      p.vz = 0;
      p.y = 0;
      p.x = 0;
      p.z = (p.team === 'home' ? -1 : 1) * (HALF_W + 0.9);
      p.animState = 'idle';
      p.lastActionLabel = 'Thẻ đỏ — Truất quyền thi đấu';
      return;
    }
    const dir = getTeamDir(p.team, half);
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.y = 0;
    p.stumbleTimer = 0;
    p.actionTimer = 0;
    p.cooldown = 0.2;
    p.headerCooldown = 0;
    p.diveCooldown = 0;
    p.intentTimer = 0;
    p.offballRun = null;
    p.markingTargetId = null;
    p.hasGKCommand = null;
    p.yaw = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
    p.targetYaw = p.yaw;

    const slot = getKickoffSlot(p, team, half);
    p.x = slot.x;
    p.z = slot.z;
    p.intentX = p.x;
    p.intentZ = p.z;
    p.animState = p.role === 'GK' ? 'gkReady' : 'idle';
  });

  const taker =
    players.find((p) => p.team === team && p.role === 'FW_L' && !p.isEjected) ||
    players.find((p) => p.team === team && p.role !== 'GK' && !p.isEjected);
  referee.takerId = taker ? taker.id : null;
}

export function pickSetPieceTakerAndWall(
  players: readonly PlayerEntity[],
  phase: MatchPhase,
  team: TeamId,
  x: number,
  z: number,
  wallSize: number
): { takerId: string | null; wallPlayerIds: string[] } {
  let taker: PlayerEntity | undefined;
  const eligibleOutfield = players.filter((p) => p.team === team && p.role !== 'GK' && !p.isEjected);
  if (phase === 'GOAL_KICK') {
    taker = players.find((p) => p.team === team && p.role === 'GK' && !p.isEjected) || eligibleOutfield[0];
  } else if (phase === 'PENALTY') {
    taker =
      eligibleOutfield.find((p) => p.role === 'FW_R') ||
      eligibleOutfield[0];
  } else if (phase === 'CORNER') {
    const cornerPool = eligibleOutfield.filter((p) => p.role !== 'CB');
    const pool = cornerPool.length > 0 ? cornerPool : eligibleOutfield;
    pool.sort((a, c) => dist2D(a.x, a.z, x, z) - dist2D(c.x, c.z, x, z));
    taker = pool[0];
  } else {
    const candidates = eligibleOutfield.slice();
    candidates.sort((a, c) => dist2D(a.x, a.z, x, z) - dist2D(c.x, c.z, x, z));
    taker = candidates[0];
  }

  const wallPlayerIds: string[] = [];
  if (phase === 'FREE_KICK') {
    const defTeam: TeamId = team === 'home' ? 'away' : 'home';
    const defenders = players
      .filter((p) => p.team === defTeam && p.role !== 'GK' && !p.isEjected)
      .sort((a, c) => {
        const priority = (r: TacticalRole) => (r === 'CB' ? 0 : r === 'MF' ? 1 : 2);
        return priority(a.role) - priority(c.role);
      });
    const wallCount = Math.min(wallSize, defenders.length);
    for (let i = 0; i < wallCount; i++) {
      wallPlayerIds.push(defenders[i].id);
    }
  }

  return {
    takerId: taker ? taker.id : null,
    wallPlayerIds,
  };
}

export function updateRefereePosition(ref: RefereeState, ball: BallEntity, dt: number) {
  const targetRefX = clamp(ball.x * 0.72, -HALF_L + 3, HALF_L - 3);
  const targetRefZ = clamp(ball.z > 0 ? ball.z - 6.5 : ball.z + 6.5, -HALF_W + 1.2, HALF_W - 1.2);
  const rdx = targetRefX - ref.x;
  const rdz = targetRefZ - ref.z;
  const rDist = Math.hypot(rdx, rdz);
  if (rDist > 0.3) {
    const rSpeed = Math.min(5.2, rDist * 1.8);
    ref.x += (rdx / rDist) * rSpeed * dt;
    ref.z += (rdz / rDist) * rSpeed * dt;
  }
  ref.yaw = Math.atan2(ball.x - ref.x, ball.z - ref.z);
}

export function updateGoalCelebration(
  players: PlayerEntity[],
  ball: BallEntity,
  referee: RefereeState,
  lastGoalTeam: TeamId | null,
  kickoffTeam: TeamId,
  half: 1 | 2,
  gravity: number,
  dt: number,
  rng: RandomFn = Math.random
) {
  const celebrateEarly = referee.phaseTimer > 1.25;
  ball.vx *= Math.pow(0.08, dt);
  ball.vz *= Math.pow(0.08, dt);

  players.forEach((p) => {
    if (p.isEjected) {
      p.vx = 0;
      p.vz = 0;
      p.x = 0;
      p.z = (p.team === 'home' ? -1 : 1) * (HALF_W + 0.9);
      p.animState = 'idle';
      return;
    }
    p.animTime += dt;
    applyPlayerGravity(p, gravity, dt);

    const dir = getTeamDir(p.team, half);
    const isScorerSide = lastGoalTeam === p.team;
    let tx = p.x;
    let tz = p.z;

    if (celebrateEarly && isScorerSide && p.role !== 'GK') {
      const signZ = (p.role === 'FW_L' ? -1 : 1) * dir;
      tx = clampFromOwn(dir, dir * 8.5, 4, 4);
      tz = signZ * 6.5;
      if (p.y <= 0.01 && rng() < 0.03) {
        p.vy = 3.8;
      }
      p.lastActionLabel = 'Ăn mừng bàn thắng!';
    } else {
      const slot = getKickoffSlot(p, kickoffTeam, half);
      tx = slot.x;
      tz = slot.z;
      p.lastActionLabel = 'Về vị trí giao bóng';
    }

    const d = dist2D(p.x, p.z, tx, tz);
    if (d > 0.3) {
      const spd = Math.min(4.8, d * 2.4);
      p.vx = ((tx - p.x) / d) * spd;
      p.vz = ((tz - p.z) / d) * spd;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.animState = p.y > 0.1 ? 'jump' : 'run';
      p.targetYaw = Math.atan2(p.vx, p.vz);
    } else {
      p.vx = 0;
      p.vz = 0;
      p.animState = p.role === 'GK' ? 'gkReady' : p.y > 0.1 ? 'jump' : 'idle';
      p.targetYaw = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
    }
    p.yaw = moveAngleToward(p.yaw, p.targetYaw, 8 * dt);
  });
}

export function positionPlayersForSetPiece(
  players: PlayerEntity[],
  referee: RefereeState,
  half: 1 | 2,
  config: BookGameConfig,
  dt: number
): boolean {
  const sp = referee.setPiecePos;
  const taker = players.find((p) => p.id === referee.takerId);
  const atkDir = getTeamDir(referee.setPieceTeam, half);
  const oppGoalX = atkDir * HALF_L;

  const distToOppGoal = Math.max(1, dist2D(sp.x, sp.z, oppGoalX, 0));
  const wallBaseX = sp.x + ((oppGoalX - sp.x) / distToOppGoal) * config.referee.wallDistance;
  const wallBaseZ = sp.z + ((0 - sp.z) / distToOppGoal) * config.referee.wallDistance;
  const perpX = -(0 - sp.z) / distToOppGoal;
  const perpZ = (oppGoalX - sp.x) / distToOppGoal;

  let takerReady = !taker;
  let allOpponentsCleared = true;
  let allPlayersPositioned = true;

  players.forEach((p) => {
    if (p.isEjected) {
      p.vx = 0;
      p.vz = 0;
      p.x = 0;
      p.z = (p.team === 'home' ? -1 : 1) * (HALF_W + 0.9);
      p.animState = 'idle';
      return;
    }
    p.animTime += dt;
    applyPlayerGravity(p, config.physics.gravity, dt);
    let tx = p.x;
    let tz = p.z;

    if (taker && p.id === taker.id) {
      if (referee.phase === 'THROW_IN') {
        const touchSide = Math.sign(sp.z || 1);
        tx = clamp(sp.x, -HALF_L + 0.65, HALF_L - 0.65);
        tz = clamp(sp.z + touchSide * 0.32, -HALF_W - 0.2, HALF_W + 0.2);
        const inwardYaw = Math.atan2(atkDir * 2.4, -touchSide * 6.5);
        const scanSweep = dist2D(p.x, p.z, tx, tz) < 0.85 ? Math.sin(p.animTime * 2.2) * 0.42 : 0;
        p.targetYaw = inwardYaw + scanSweep;
        if (dist2D(p.x, p.z, tx, tz) < 0.82) takerReady = true;
      } else if (referee.phase === 'CORNER') {
        const cornerSide = Math.sign(sp.z || 1);
        tx = clamp(sp.x - atkDir * 0.35, -HALF_L - 0.18, HALF_L + 0.18);
        tz = clamp(sp.z + cornerSide * 0.18, -HALF_W - 0.18, HALF_W + 0.18);
        p.targetYaw = Math.atan2(oppGoalX - atkDir * 3.5 - p.x, 0 - p.z);
        if (dist2D(p.x, p.z, tx, tz) < 0.78) takerReady = true;
      } else {
        tx = sp.x - atkDir * 0.75;
        tz = sp.z;
        p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        if (dist2D(p.x, p.z, tx, tz) < 0.75) takerReady = true;
      }
    } else if (referee.wallPlayerIds.includes(p.id)) {
      const wIdx = referee.wallPlayerIds.indexOf(p.id);
      const offset = (wIdx - (referee.wallPlayerIds.length - 1) / 2) * 0.85;
      tx = clamp(wallBaseX + perpX * offset, -HALF_L + 1.2, HALF_L - 1.2);
      tz = clamp(wallBaseZ + perpZ * offset, -HALF_W + 1, HALF_W - 1);
      p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
      if (dist2D(p.x, p.z, tx, tz) > 1.1) allOpponentsCleared = false;
    } else if (referee.phase === 'PENALTY') {
      const slot = getSetPieceSlot(p, sp.x, sp.z, half);
      if (p.role === 'GK') {
        tx = slot.x;
        tz = 0;
      } else {
        tx = clamp(slot.x, -HALF_L + BOX_DEPTH + 1.2, HALF_L - BOX_DEPTH - 1.2);
        tz = slot.z;
      }
      p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
    } else if (referee.phase === 'CORNER' && p.team === referee.setPieceTeam && p.role !== 'GK') {
      const cornerSideSign = sp.z >= 0 ? 1 : -1;
      const nonTakerAttackers = players.filter(
        (m) =>
          m.team === referee.setPieceTeam &&
          m.role !== 'GK' &&
          m.role !== 'CB' &&
          m.id !== taker?.id &&
          !m.isEjected
      );
      const farPostId = nonTakerAttackers.find((m) => m.role === 'FW_L')?.id ?? nonTakerAttackers[0]?.id;
      if (p.role === 'CB') {
        // Near-post / central header target inside box
        tx = oppGoalX - atkDir * 3.85;
        tz = cornerSideSign * 0.85;
      } else if (p.id === farPostId) {
        // Far-post (cột hai) attacking target
        tx = oppGoalX - atkDir * 3.5;
        tz = -cornerSideSign * 2.25;
      } else {
        // Edge-of-box (tuyến hai) support outside penalty box for Pattern 2 ground cutback
        tx = oppGoalX - atkDir * (BOX_DEPTH + 1.85);
        tz = cornerSideSign * 2.95;
      }
      p.targetYaw = Math.atan2(oppGoalX - p.x, 0 - p.z);
    } else if (referee.phase === 'THROW_IN' && p.team === referee.setPieceTeam) {
      const sideSign = sp.z >= 0 ? 1 : -1;
      const isAttackingCornerThrow = sp.x * atkDir >= HALF_L - 8.5;
      if (isAttackingCornerThrow) {
        const penSpotRole: TacticalRole = taker?.role === 'FW_R' ? 'FW_L' : 'FW_R';
        if (p.role === 'GK') {
          tx = -atkDir * HALF_L + atkDir * 1.25;
          tz = clamp(sp.z * 0.22, -1.6, 1.6);
        } else if (p.role === penSpotRole) {
          // Near-corner throw-in: FW stands inside penalty box around penalty spot to head or finish immediately
          tx = oppGoalX - atkDir * 4.4;
          tz = clamp(-sideSign * 0.45, -0.8, 0.8);
        } else if (p.role === 'FW_L' || p.role === 'FW_R') {
          // Far-post / back-post supporting forward inside box
          tx = oppGoalX - atkDir * 3.85;
          tz = -sideSign * 2.25;
        } else if (p.role === 'MF') {
          // Edge-of-box (tuyến hai) support option outside box
          tx = oppGoalX - atkDir * (BOX_DEPTH + 1.9);
          tz = sideSign * 2.6;
        } else {
          // CB holds midfield defensive balance
          tx = clamp(sp.x - atkDir * 9.5, -HALF_L + 3.2, HALF_L - 3.2);
          tz = clamp(sp.z * 0.35 - sideSign * 1.5, -HALF_W + 1.8, HALF_W - 1.8);
        }
        p.targetYaw = Math.atan2(oppGoalX - p.x, 0 - p.z);
      } else {
        if (p.role === 'GK') {
          tx = -atkDir * HALF_L + atkDir * 1.25;
          tz = clamp(sp.z * 0.22, -1.6, 1.6);
        } else if (p.role === 'CB') {
          tx = clamp(sp.x - atkDir * 4.8, -HALF_L + 2.4, HALF_L - 2.4);
          tz = clamp(sp.z * 0.36 - sideSign * 1.6, -HALF_W + 1.8, HALF_W - 1.8);
        } else if (p.role === 'MF') {
          tx = clamp(sp.x + atkDir * 2.6, -HALF_L + 2.4, HALF_L - 2.4);
          tz = clamp(sp.z - sideSign * 3.8, -HALF_W + 1.8, HALF_W - 1.8);
        } else if (p.role === 'FW_L') {
          tx = clamp(sp.x + atkDir * 6.2, -HALF_L + 1.8, HALF_L - 1.8);
          tz = clamp(sp.z - sideSign * 6.5, -HALF_W + 1.6, HALF_W - 1.6);
        } else {
          tx = clamp(sp.x + atkDir * 4.2, -HALF_L + 1.8, HALF_L - 1.8);
          tz = clamp(sp.z - sideSign * 2.4, -HALF_W + 1.6, HALF_W - 1.6);
        }
        p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
      }
    } else {
      const slot = getSetPieceSlot(p, sp.x, sp.z, half);
      tx = slot.x;
      tz = slot.z;

      if (p.team !== referee.setPieceTeam) {
        const dSpot = dist2D(tx, tz, sp.x, sp.z);
        if (dSpot < config.referee.fairPlayRadius) {
          const awayAng = Math.atan2(tz - sp.z, tx - sp.x);
          tx = clamp(sp.x + Math.cos(awayAng) * config.referee.fairPlayRadius, -HALF_L + 1, HALF_L - 1);
          tz = clamp(sp.z + Math.sin(awayAng) * config.referee.fairPlayRadius, -HALF_W + 1, HALF_W - 1);
        }
        if (dist2D(p.x, p.z, sp.x, sp.z) < config.referee.fairPlayRadius - 0.55) {
          allOpponentsCleared = false;
        }
      }
      p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
    }

    const d = dist2D(p.x, p.z, tx, tz);
    if (taker && p.id === taker.id) {
      if (!takerReady) allPlayersPositioned = false;
    } else if (referee.wallPlayerIds.includes(p.id)) {
      if (d > 1.05) allPlayersPositioned = false;
    } else if (d > 1.45) {
      allPlayersPositioned = false;
    }

    if (d > 0.25) {
      const maxSpd = taker && p.id === taker.id ? 6.4 : 5.6;
      const speed = Math.min(maxSpd, d * 3.0);
      p.vx = ((tx - p.x) / d) * speed;
      p.vz = ((tz - p.z) / d) * speed;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.animState = maxSpd > 5.8 && d > 2.2 ? 'sprint' : 'run';
    } else {
      p.vx = 0;
      p.vz = 0;
      p.animState = p.role === 'GK' ? 'gkReady' : 'idle';
    }
    p.yaw = moveAngleToward(p.yaw, p.targetYaw, 8 * dt);
  });

  return takerReady && allOpponentsCleared && allPlayersPositioned;
}
