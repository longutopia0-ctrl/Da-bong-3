import {
  BallEntity,
  BookGameConfig,
  MatchPhase,
  PlayerEntity,
  RefereeState,
  TacticalRole,
  TeamId,
} from '../types/game';
import { BOX_DEPTH, BOX_WIDTH, GOAL_WIDTH, HALF_L, HALF_W, PITCH_LENGTH } from '../config/pitchDimensions';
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
  } else if (phase === 'THROW_IN') {
    const ownGK = players.find((p) => p.team === team && p.role === 'GK');
    const atkSign = ownGK && Math.abs(ownGK.x) > 0.5 ? (ownGK.x < 0 ? 1 : -1) : team === 'home' ? 1 : -1;
    const ownGoalEstX = -atkSign * HALF_L;
    const inOppHalf = (x - ownGoalEstX) * atkSign > HALF_L;
    const nonCbPool = inOppHalf ? eligibleOutfield.filter((p) => p.role !== 'CB') : eligibleOutfield;
    const candidates = (nonCbPool.length > 0 ? nonCbPool : eligibleOutfield).slice();
    candidates.sort((a, c) => dist2D(a.x, a.z, x, z) - dist2D(c.x, c.z, x, z));
    taker = candidates[0];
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

interface CornerAttackLayout {
  primaryId: string | null;
  primarySlot: { x: number; z: number } | null;
  secondaryId: string | null;
  secondarySlot: { x: number; z: number } | null;
  secondaryIsFarPost: boolean;
  boxDepths: number[];
  slotsById: Record<string, { x: number; z: number }>;
}

function buildCornerAttackLayout(
  players: readonly PlayerEntity[],
  setPieceTeam: TeamId,
  taker: PlayerEntity | undefined,
  atkDir: number,
  oppGoalX: number,
  cornerSideSign: number
): CornerAttackLayout {
  const slotsById: Record<string, { x: number; z: number }> = {};
  const ownGoalX = -atkDir * HALF_L;
  const nonTakerOutfield = players.filter(
    (m) => m.team === setPieceTeam && m.role !== 'GK' && m.id !== taker?.id && !m.isEjected
  );
  const cb = nonTakerOutfield.find((m) => m.role === 'CB');
  const mf = nonTakerOutfield.find((m) => m.role === 'MF');
  const fws = nonTakerOutfield.filter((m) => m.role === 'FW_L' || m.role === 'FW_R');

  // Attacking CB holds deep at own 1/4 pitch (9m from own goal on 36m pitch) to guard counter-attacking FWs
  if (cb) {
    slotsById[cb.id] = {
      x: clampFromOwn(atkDir, ownGoalX + atkDir * (PITCH_LENGTH * 0.25), 4.5, HALF_L + 4.0),
      z: clamp(-cornerSideSign * 0.5, -2.0, 2.0),
    };
  }

  let primaryId: string | null = null;
  let primarySlot: { x: number; z: number } | null = null;
  let secondaryId: string | null = null;
  let secondarySlot: { x: number; z: number } | null = null;
  let secondaryIsFarPost = false;
  const boxDepths: number[] = [];

  if (fws.length >= 2) {
    // MF took the corner: one FW inside near/central box, second FW at far post (cột 2)
    const farFw = fws.find((m) => m.role === 'FW_L') ?? fws[1];
    const nearFw = fws.find((m) => m.id !== farFw.id) ?? fws[0];
    const nearSlot = { x: oppGoalX - atkDir * 3.85, z: cornerSideSign * 0.90 };
    const farSlot = { x: oppGoalX - atkDir * 3.55, z: -cornerSideSign * 2.20 };
    slotsById[nearFw.id] = nearSlot;
    slotsById[farFw.id] = farSlot;
    primaryId = nearFw.id;
    primarySlot = nearSlot;
    secondaryId = farFw.id;
    secondarySlot = farSlot;
    secondaryIsFarPost = true;
    boxDepths.push(3.85, 3.55);
  } else if (fws.length === 1) {
    // One FW took the corner: remaining FW sits inside box at far post (cột 2)
    const boxFw = fws[0];
    const farSlot = { x: oppGoalX - atkDir * 3.60, z: -cornerSideSign * 2.05 };
    slotsById[boxFw.id] = farSlot;
    primaryId = boxFw.id;
    primarySlot = farSlot;
    boxDepths.push(3.60);
  }

  if (mf) {
    // MF supports edge-of-box / upper midfield as outlet if box is packed while screening transition
    const edgeSlot = {
      x: clamp(oppGoalX - atkDir * (BOX_DEPTH + 3.4), -HALF_L + 4.0, HALF_L - 4.0),
      z: cornerSideSign * 3.25,
    };
    slotsById[mf.id] = edgeSlot;
    if (!secondarySlot) {
      secondaryId = mf.id;
      secondarySlot = edgeSlot;
      secondaryIsFarPost = false;
    }
  }

  return { primaryId, primarySlot, secondaryId, secondarySlot, secondaryIsFarPost, boxDepths, slotsById };
}

interface ThrowInAttackLayout {
  isAttackingCornerThrow: boolean;
  primaryId: string | null;
  primarySlot: { x: number; z: number } | null;
  secondaryId: string | null;
  secondarySlot: { x: number; z: number } | null;
  remaining: Array<{ id: string; x: number; z: number; isTaker: boolean }>;
  slotsById: Record<string, { x: number; z: number }>;
}

function buildThrowInAttackLayout(
  players: readonly PlayerEntity[],
  setPieceTeam: TeamId,
  taker: PlayerEntity | undefined,
  atkDir: number,
  oppGoalX: number,
  sideSign: number,
  sp: { x: number; z: number },
  obsElapsed: number
): ThrowInAttackLayout {
  const slotsById: Record<string, { x: number; z: number }> = {};
  const ownGoalX = -atkDir * HALF_L;
  const isAttackingCornerThrow = sp.x * atkDir >= HALF_L - 8.5;
  const nonTakerOutfield = players.filter(
    (m) => m.team === setPieceTeam && m.role !== 'GK' && m.id !== taker?.id && !m.isEjected
  );
  const cb = nonTakerOutfield.find((m) => m.role === 'CB');
  const mf = nonTakerOutfield.find((m) => m.role === 'MF');
  const fws = nonTakerOutfield.filter((m) => m.role === 'FW_L' || m.role === 'FW_R');
  const driftZ = obsElapsed > 0 ? Math.sin(obsElapsed * 3.1) * 0.65 : 0;
  const driftX = obsElapsed > 0 ? Math.cos(obsElapsed * 2.4) * 0.42 : 0;
  const cbQuarterMinFromOpp = HALF_L * 1.5;

  let primaryId: string | null = null;
  let primarySlot: { x: number; z: number } | null = null;
  let secondaryId: string | null = null;
  let secondarySlot: { x: number; z: number } | null = null;
  const remaining: Array<{ id: string; x: number; z: number; isTaker: boolean }> = [];

  if (isAttackingCornerThrow) {
    if (cb) {
      const cbSlot = {
        x: clampFromOwn(atkDir, ownGoalX + atkDir * (PITCH_LENGTH * 0.25), 3.6, cbQuarterMinFromOpp),
        z: clamp(-sideSign * 0.6, -2.0, 2.0),
      };
      slotsById[cb.id] = cbSlot;
      remaining.push({ id: cb.id, x: cbSlot.x, z: cbSlot.z, isTaker: false });
    }

    if (fws.length >= 2) {
      // MF takes throw-in: both FWs inside opponent box to pin GK and attack headers/shots
      const penFw = fws.find((m) => m.role === 'FW_R') ?? fws[0];
      const farFw = fws.find((m) => m.id !== penFw.id) ?? fws[1];
      const penSlot = {
        x: oppGoalX - atkDir * clamp(4.10 - driftX * 0.5, 2.4, BOX_DEPTH - 0.25),
        z: clamp(-sideSign * 0.40 + driftZ * 0.65, -BOX_WIDTH * 0.36, BOX_WIDTH * 0.36),
      };
      const farSlot = {
        x: oppGoalX - atkDir * clamp(3.55 + driftX * 0.45, 2.2, BOX_DEPTH - 0.30),
        z: clamp(-sideSign * 2.20 - driftZ * 0.55, -BOX_WIDTH * 0.44, BOX_WIDTH * 0.44),
      };
      slotsById[penFw.id] = penSlot;
      slotsById[farFw.id] = farSlot;
      primaryId = penFw.id;
      primarySlot = penSlot;
      secondaryId = farFw.id;
      secondarySlot = farSlot;
    } else if (fws.length === 1) {
      // One FW takes throw-in: remaining FW + MF push into box (2 attackers to restrict GK)
      const boxFw = fws[0];
      const penSlot = {
        x: oppGoalX - atkDir * clamp(4.10 - driftX * 0.5, 2.4, BOX_DEPTH - 0.25),
        z: clamp(-sideSign * 0.45 + driftZ * 0.65, -BOX_WIDTH * 0.36, BOX_WIDTH * 0.36),
      };
      slotsById[boxFw.id] = penSlot;
      primaryId = boxFw.id;
      primarySlot = penSlot;
      if (mf) {
        const mfBoxSlot = {
          x: oppGoalX - atkDir * clamp(3.70 + driftX * 0.45, 2.2, BOX_DEPTH - 0.30),
          z: clamp(sideSign * 1.55 - driftZ * 0.55, -BOX_WIDTH * 0.42, BOX_WIDTH * 0.42),
        };
        slotsById[mf.id] = mfBoxSlot;
        secondaryId = mf.id;
        secondarySlot = mfBoxSlot;
      }
    } else if (mf) {
      const mfBoxSlot = {
        x: oppGoalX - atkDir * clamp(3.95 - driftX * 0.4, 2.2, BOX_DEPTH - 0.30),
        z: clamp(-sideSign * 0.5 + driftZ * 0.6, -BOX_WIDTH * 0.38, BOX_WIDTH * 0.38),
      };
      slotsById[mf.id] = mfBoxSlot;
      primaryId = mf.id;
      primarySlot = mfBoxSlot;
    }

    if (taker && taker.role !== 'GK') {
      remaining.push({ id: taker.id, x: sp.x, z: sp.z, isTaker: true });
    }
  } else {
    if (cb) {
      slotsById[cb.id] = {
        x: clampFromOwn(atkDir, sp.x - atkDir * 4.8, 3.6, cbQuarterMinFromOpp),
        z: clamp(sp.z * 0.36 - sideSign * 1.4, -BOX_WIDTH * 0.48, BOX_WIDTH * 0.48),
      };
    }
    if (mf) {
      slotsById[mf.id] = {
        x: clamp(sp.x + atkDir * (2.6 + driftX * 0.8), -HALF_L + 2.4, HALF_L - 2.4),
        z: clamp(sp.z - sideSign * 3.8 + driftZ * 0.8, -HALF_W + 1.8, HALF_W - 1.8),
      };
    }
    for (const fw of fws) {
      if (fw.role === 'FW_L') {
        slotsById[fw.id] = {
          x: clamp(sp.x + atkDir * (6.2 - driftX * 0.7), -HALF_L + 1.8, HALF_L - 1.8),
          z: clamp(sp.z - sideSign * 6.5 - driftZ * 0.7, -HALF_W + 1.6, HALF_W - 1.6),
        };
      } else {
        slotsById[fw.id] = {
          x: clamp(sp.x + atkDir * (4.2 + driftX * 0.7), -HALF_L + 1.8, HALF_L - 1.8),
          z: clamp(sp.z - sideSign * 2.4 + driftZ * 0.7, -HALF_W + 1.6, HALF_W - 1.6),
        };
      }
    }

    const sortedByThreat = nonTakerOutfield
      .filter((m) => Boolean(slotsById[m.id]))
      .slice()
      .sort((a, b) => Math.abs(oppGoalX - slotsById[a.id].x) - Math.abs(oppGoalX - slotsById[b.id].x));
    if (sortedByThreat[0]) {
      primaryId = sortedByThreat[0].id;
      primarySlot = slotsById[primaryId];
    }
    if (sortedByThreat[1]) {
      secondaryId = sortedByThreat[1].id;
      secondarySlot = slotsById[secondaryId];
    }
    for (let i = 2; i < sortedByThreat.length; i++) {
      const m = sortedByThreat[i];
      remaining.push({ id: m.id, x: slotsById[m.id].x, z: slotsById[m.id].z, isTaker: false });
    }
    if (taker && taker.role !== 'GK') {
      remaining.push({ id: taker.id, x: sp.x, z: sp.z, isTaker: true });
    }
  }

  return {
    isAttackingCornerThrow,
    primaryId,
    primarySlot,
    secondaryId,
    secondarySlot,
    remaining,
    slotsById,
  };
}

export function positionPlayersForSetPiece(
  players: PlayerEntity[],
  referee: RefereeState,
  half: 1 | 2,
  config: BookGameConfig,
  dt: number,
  throwInObsElapsed = 0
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
  const cornerSideSign = sp.z >= 0 ? 1 : -1;
  const cornerLayout =
    referee.phase === 'CORNER'
      ? buildCornerAttackLayout(players, referee.setPieceTeam, taker, atkDir, oppGoalX, cornerSideSign)
      : null;
  const throwInLayout =
    referee.phase === 'THROW_IN'
      ? buildThrowInAttackLayout(
          players,
          referee.setPieceTeam,
          taker,
          atkDir,
          oppGoalX,
          cornerSideSign,
          sp,
          throwInObsElapsed
        )
      : null;

  let swapThrowInDefFws = false;
  if (throwInLayout && throwInLayout.remaining.length === 2) {
    const defDir = -atkDir;
    const fwA = players.find(
      (m) => m.team !== referee.setPieceTeam && !m.isEjected && m.role === (defDir === 1 ? 'FW_L' : 'FW_R')
    );
    const fwB = players.find(
      (m) => m.team !== referee.setPieceTeam && !m.isEjected && m.role === (defDir === 1 ? 'FW_R' : 'FW_L')
    );
    if (fwA && fwB) {
      const r0 = throwInLayout.remaining[0];
      const r1 = throwInLayout.remaining[1];
      const keepMax = Math.max(dist2D(fwA.x, fwA.z, r0.x, r0.z), dist2D(fwB.x, fwB.z, r1.x, r1.z));
      const swapMax = Math.max(dist2D(fwA.x, fwA.z, r1.x, r1.z), dist2D(fwB.x, fwB.z, r0.x, r0.z));
      if (swapMax + 0.01 < keepMax) swapThrowInDefFws = true;
    }
  }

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
    } else if (referee.phase === 'CORNER' && cornerLayout) {
      if (p.team === referee.setPieceTeam) {
        const atkSlot = cornerLayout.slotsById[p.id];
        if (atkSlot) {
          tx = atkSlot.x;
          tz = atkSlot.z;
          p.targetYaw =
            p.role === 'CB'
              ? Math.atan2(sp.x - p.x, 0 - p.z)
              : Math.atan2(oppGoalX - p.x, 0 - p.z);
        } else {
          const slot = getSetPieceSlot(p, sp.x, sp.z, half);
          tx = slot.x;
          tz = slot.z;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        }
      } else {
        // Defending team tactical corner setup (symmetric Home/Away)
        const defDir = -atkDir;
        if (p.role === 'GK') {
          const avgBoxDepth =
            cornerLayout.boxDepths.length > 0
              ? cornerLayout.boxDepths.reduce((acc, v) => acc + v, 0) / cornerLayout.boxDepths.length
              : 3.55;
          const gkDepth = clamp(avgBoxDepth - 0.35, 2.55, 3.55);
          tx = oppGoalX - atkDir * gkDepth;
          tz = clamp(cornerSideSign * 0.45, -GOAL_WIDTH * 0.25, GOAL_WIDTH * 0.25);
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else if (p.role === 'CB') {
          const markSlot = cornerLayout.primarySlot ?? { x: oppGoalX - atkDir * 3.6, z: cornerSideSign * 0.65 };
          const toLen = Math.max(0.1, dist2D(markSlot.x, markSlot.z, sp.x, sp.z));
          const toCX = (sp.x - markSlot.x) / toLen;
          const toCZ = (sp.z - markSlot.z) / toLen;
          tx = clamp(markSlot.x + toCX * 1.05, -HALF_L + 0.9, HALF_L - 0.9);
          tz = clamp(markSlot.z + toCZ * 1.05, -BOX_WIDTH * 0.48, BOX_WIDTH * 0.48);
          p.markingTargetId = cornerLayout.primaryId;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else if (p.role === 'MF') {
          const markSlot =
            cornerLayout.secondarySlot ?? { x: oppGoalX - atkDir * 3.3, z: -cornerSideSign * 2.0 };
          const toLen = Math.max(0.1, dist2D(markSlot.x, markSlot.z, sp.x, sp.z));
          const toCX = (sp.x - markSlot.x) / toLen;
          const toCZ = (sp.z - markSlot.z) / toLen;
          const goalBiasX = cornerLayout.secondaryIsFarPost ? atkDir * 0.22 : 0;
          const offset = cornerLayout.secondaryIsFarPost ? 1.05 : 1.20;
          tx = clamp(markSlot.x + toCX * offset + goalBiasX, -HALF_L + 0.9, HALF_L - 0.9);
          tz = clamp(markSlot.z + toCZ * offset, -HALF_W + 1.2, HALF_W - 1.2);
          p.markingTargetId = cornerLayout.secondaryId;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else {
          // 2 defending FWs stay high and wide on opposite flanks waiting for counter-attack
          const laneSign = (p.role === 'FW_L' ? -1 : 1) * defDir;
          tx = defDir * (p.role === 'FW_L' ? 4.2 : 5.0);
          tz = clamp(laneSign * 5.6, -HALF_W + 1.8, HALF_W - 1.8);
          p.markingTargetId = null;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        }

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
    } else if (referee.phase === 'THROW_IN' && throwInLayout) {
      const sideSign = cornerSideSign;
      if (p.team === referee.setPieceTeam) {
        if (p.role === 'GK') {
          tx = -atkDir * HALF_L + atkDir * 1.25;
          tz = clamp(sp.z * 0.22, -1.6, 1.6);
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else {
          const atkSlot = throwInLayout.slotsById[p.id];
          if (atkSlot) {
            tx = atkSlot.x;
            tz = atkSlot.z;
          } else {
            const slot = getSetPieceSlot(p, sp.x, sp.z, half);
            tx = slot.x;
            tz = slot.z;
          }
          p.targetYaw =
            throwInLayout.isAttackingCornerThrow && p.role !== 'CB'
              ? Math.atan2(oppGoalX - p.x, 0 - p.z)
              : Math.atan2(sp.x - p.x, sp.z - p.z);
        }
      } else {
        // Defending team symmetric tactical throw-in marking
        const defDir = -atkDir;
        const defOwnGoalX = oppGoalX;
        const cbQuarterMinFromOpp = HALF_L * 1.5;
        if (p.role === 'GK') {
          const gkDepth = throwInLayout.isAttackingCornerThrow ? 2.55 : 1.75;
          tx = defOwnGoalX + defDir * gkDepth;
          tz = clamp(
            throwInLayout.isAttackingCornerThrow ? sideSign * 0.42 : sp.z * 0.16,
            -GOAL_WIDTH * 0.26,
            GOAL_WIDTH * 0.26
          );
          p.markingTargetId = null;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else if (p.role === 'CB') {
          const markSlot =
            throwInLayout.primarySlot ??
            (throwInLayout.isAttackingCornerThrow
              ? { x: defOwnGoalX + defDir * 3.8, z: -sideSign * 0.45 }
              : { x: defOwnGoalX + defDir * 7.5, z: 0 });
          const toGoalX = defOwnGoalX - markSlot.x;
          const toGoalZ = 0 - markSlot.z;
          const gLen = Math.max(0.1, Math.hypot(toGoalX, toGoalZ));
          const toSpLen = Math.max(0.1, dist2D(markSlot.x, markSlot.z, sp.x, sp.z));
          const toSpX = (sp.x - markSlot.x) / toSpLen;
          const toSpZ = (sp.z - markSlot.z) / toSpLen;
          const rawX = markSlot.x + (toGoalX / gLen) * 0.62 * 0.90 + toSpX * 0.38 * 0.90;
          const rawZ = markSlot.z + (toGoalZ / gLen) * 0.62 * 0.90 + toSpZ * 0.38 * 0.90;
          tx = throwInLayout.isAttackingCornerThrow
            ? clampFromOwn(defDir, rawX, 1.35, PITCH_LENGTH - (BOX_DEPTH - 0.15))
            : clampFromOwn(defDir, rawX, 2.8, cbQuarterMinFromOpp);
          tz = clamp(rawZ, -BOX_WIDTH * 0.46, BOX_WIDTH * 0.46);
          p.markingTargetId = throwInLayout.primaryId;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else if (p.role === 'MF') {
          const markSlot =
            throwInLayout.secondarySlot ??
            (throwInLayout.isAttackingCornerThrow
              ? { x: defOwnGoalX + defDir * 3.6, z: sideSign * 1.4 }
              : { x: sp.x + defDir * 2.5, z: sp.z - sideSign * 3.5 });
          const toGoalX = defOwnGoalX - markSlot.x;
          const toGoalZ = 0 - markSlot.z;
          const gLen = Math.max(0.1, Math.hypot(toGoalX, toGoalZ));
          const toSpLen = Math.max(0.1, dist2D(markSlot.x, markSlot.z, sp.x, sp.z));
          const toSpX = (sp.x - markSlot.x) / toSpLen;
          const toSpZ = (sp.z - markSlot.z) / toSpLen;
          tx = clamp(
            markSlot.x + (toGoalX / gLen) * 0.55 * 0.95 + toSpX * 0.45 * 0.95,
            -HALF_L + 1.0,
            HALF_L - 1.0
          );
          tz = clamp(
            markSlot.z + (toGoalZ / gLen) * 0.55 * 0.95 + toSpZ * 0.45 * 0.95,
            -HALF_W + 1.2,
            HALF_W - 1.2
          );
          p.markingTargetId = throwInLayout.secondaryId;
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        } else {
          // 2 defending FWs mark the remaining 2 attackers (e.g., deep CB and throw-in taker)
          const baseIdx = (p.role === 'FW_L') === (defDir === 1) ? 0 : 1;
          const assignIdx = swapThrowInDefFws ? 1 - baseIdx : baseIdx;
          const assigned = throwInLayout.remaining[assignIdx];
          if (assigned) {
            if (assigned.isTaker) {
              const screenDist = config.referee.fairPlayRadius + 0.35;
              const toCenterX = defOwnGoalX - sp.x;
              const toCenterZ = -sideSign * 8.0;
              const cLen = Math.max(0.1, Math.hypot(toCenterX, toCenterZ));
              tx = clamp(sp.x + (toCenterX / cLen) * screenDist, -HALF_L + 1.2, HALF_L - 1.2);
              tz = clamp(sp.z + (toCenterZ / cLen) * screenDist, -HALF_W + 1.2, HALF_W - 1.2);
            } else {
              const toGoalX = defOwnGoalX - assigned.x;
              const toGoalZ = 0 - assigned.z;
              const gLen = Math.max(0.1, Math.hypot(toGoalX, toGoalZ));
              tx = clamp(assigned.x + (toGoalX / gLen) * 1.15, -HALF_L + 1.4, HALF_L - 1.4);
              tz = clamp(assigned.z + (toGoalZ / gLen) * 1.15, -HALF_W + 1.4, HALF_W - 1.4);
            }
            p.markingTargetId = assigned.id;
          } else {
            const laneSign = (p.role === 'FW_L' ? -1 : 1) * defDir;
            tx = defDir * 4.5;
            tz = clamp(laneSign * 5.2, -HALF_W + 1.8, HALF_W - 1.8);
            p.markingTargetId = null;
          }
          p.targetYaw = Math.atan2(sp.x - p.x, sp.z - p.z);
        }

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
      const maxSpd =
        taker && p.id === taker.id
          ? 6.4
          : referee.phase === 'THROW_IN'
            ? 6.8
            : referee.phase === 'CORNER'
              ? 6.0
              : 5.6;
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
