import { PlayerEntity, TeamId } from '../types/game';
import { HALF_L } from '../config/pitchDimensions';

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function clampFromOwn(
  dir: number,
  v: number,
  minFromOwnGoal: number,
  minFromOppGoal: number
): number {
  if (dir === 1) {
    return clamp(v, -HALF_L + minFromOwnGoal, HALF_L - minFromOppGoal);
  }
  return clamp(v, -HALF_L + minFromOppGoal, HALF_L - minFromOwnGoal);
}

export function getTeamDir(team: TeamId, half: 1 | 2): number {
  return (team === 'home' ? 1 : -1) * (half === 2 ? -1 : 1);
}

export function dist2D(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(bx - ax, bz - az);
}

export function minDistToPlayers(
  x: number,
  z: number,
  players: readonly PlayerEntity[],
  excludeGK = false
): number {
  let minD = Infinity;
  for (const p of players) {
    if (excludeGK && p.role === 'GK') continue;
    const d = dist2D(x, z, p.x, p.z);
    if (d < minD) minD = d;
  }
  return minD;
}

export function normalizeAngle(a: number): number {
  if (!Number.isFinite(a)) return 0;
  const twoPi = Math.PI * 2;
  let r = (a + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

export function moveAngleToward(cur: number, target: number, maxStep: number): number {
  const diff = normalizeAngle(target - cur);
  if (Math.abs(diff) <= maxStep) return normalizeAngle(target);
  return normalizeAngle(cur + Math.sign(diff) * maxStep);
}

export function pointToSegmentDist(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): { dist: number; t: number } {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq < 1e-6) return { dist: dist2D(px, pz, ax, az), t: 0 };
  const t = clamp(((px - ax) * abx + (pz - az) * abz) / lenSq, 0, 1);
  const cx = ax + abx * t;
  const cz = az + abz * t;
  return { dist: dist2D(px, pz, cx, cz), t };
}
