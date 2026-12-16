---
name: 07-game-2d-master
description: Build 2D games across genres (platformer, top-down RPG, roguelike, tower defense, visual novel, puzzle) using optimal Web stack (Phaser 3, PixiJS, Canvas 2D) with delta-time physics, pooling, and procedural assets.
---

# 2D Game Architecture Master

1. **Genre-to-Stack Router (Web / AI Studio Build):**
   - **Platformer / Top-down Action / RPG / Tilemap:** `Phaser 3` (TypeScript + Vite).
   - **Bullet-hell / Heavy particle & entity count:** `PixiJS` or `HTML5 Canvas 2D`.
   - **Puzzle / Card / Turn-based / Visual Novel:** `React/DOM + Canvas hybrid` (JSON node/flag graph for VN branching).
2. **Core Engine Rules:**
   - **Clamped Delta-Time:** `const dt = Math.min(rawDt, 0.05)` — zero FPS-dependent speed or physics.
   - **Loop & States:** Separate `Input → Update → Render`; use explicit State Machine (`MENU | PLAY | PAUSE | GAMEOVER`).
   - **Performance:** Use Object Pooling for bullets, enemies, and particles. Check AABB / spatial grid before heavy collisions.
3. **AI Studio Preview-Ready Assets:**
   - Generate **procedural Canvas sprites/pixel shapes & Web Audio API synth SFX** by default so the game plays immediately with zero broken external image/audio URLs. Keep asset paths swappable.
4. **Game Feel & Level Guardrails:**
   - Support both keyboard and responsive touch controls.
   - Add crisp feedback (hit-flash, micro screen-shake, score/SFX) and verify no soft-lock or unreachable level geometry.
