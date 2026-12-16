---
name: 11-game-balance-save
description: Enforce mathematical game progression/economy formulas, Time-To-Kill sanity checks, and versioned save-data migration so updates never break balance or corrupt old player saves.
---

# Game Balance & Save Versioning

1. **Math-Backed Balance (No Arbitrary Numbers):**
   - Define explicit scaling curves before writing enemy/upgrade stats:
     - **Combat TTK Target:** Trash mobs die in `1.5–4s`, elites `5–10s`, bosses `15–40s` at expected level power.
     - **Economy & Power Curve:** Match reward/cost growth (`cost = base * rate^lv`, e.g. `1.12–1.20`) against player DPS growth so progression feels tight, never trivial or deadlocked.
   - **Safety Clamps:** Clamp HP, cooldowns, rates, and divisions (`Math.max(min, ...)`), preventing `NaN`, `Infinity`, negative timers, or zero-division.
   - Before finalizing numeric tables, mentally simulate **Lv.1, Lv.5, and Lv.20** to verify pacing.
2. **Versioned Save Migration:**
   - Every persistent save (`localStorage` / `IndexedDB` / DB) MUST include `saveVersion: number`.
   - When adding/renaming fields in a new game version, write a `migrateSave(raw)` function that safely merges defaults for missing fields—never crash or wipe old player progress.
