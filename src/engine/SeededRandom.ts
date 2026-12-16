export type RandomFn = () => number;

export function hashSeed(seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (seed >>> 0) || 0x9e3779b9;
  }
  const str = String(seed);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 0x9e3779b9;
}

export class SeededRandom {
  private state: number;

  constructor(seed?: number | string) {
    if (seed !== undefined) {
      this.state = hashSeed(seed);
    } else {
      const entropy = (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
      this.state = entropy || 0x9e3779b9;
    }
  }

  public next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  public readonly fn: RandomFn = () => this.next();

  public getState(): number {
    return this.state >>> 0;
  }

  public setState(state: number): void {
    if (Number.isFinite(state)) {
      this.state = (state >>> 0) || 0x9e3779b9;
    }
  }
}
