# Agent Operating Rules, Memory & Skill Router

## 1. MANDATORY ALWAYS-ON (Every Turn & Every New Chat)
Strictly enforce these 4 core skills on every response:
- `.agents/skills/01-pre-code-gate/SKILL.md`
- `.agents/skills/02-context-compressor/SKILL.md`
- `.agents/skills/03-output-surgeon/SKILL.md`
- `.agents/skills/09-strict-spec-lock/SKILL.md`
*(Override: `[explain]` suspends prose compression in `03` for 1 turn only.)*

## 2. PROJECT BRAIN & NEW-CHAT RECOVERY (`PROJECT_BIBLE.md`)
**What `PROJECT_BIBLE.md` is:** The uncompressed, permanent brain of the game/project (all mechanics, systems, schemas, file map, invariants/do-not-break rules, and version changelog). Its purpose is to **prevent AI amnesia, stop accidental overwrites of working features, and restore 100% memory across New Chats**.
- **On New Chat / Phase Start (AUTO-READ, READ-ONLY):** If `PROJECT_BIBLE.md` exists, READ IT FIRST before planning or editing any code. **FORBIDDEN to edit it at phase start.**
- **If AI forgets or `PROJECT_BIBLE.md` is missing/outdated in an existing project:** Rebuild/sync `PROJECT_BIBLE.md` from actual codebase files before proceeding.
- **On Phase End (AUTO-UPDATE):** ONLY after code is verified PASS, update `PROJECT_BIBLE.md` with changes and **bump version** (`vX.Y.Z` → `vX.Y+1.0` or `vX.Y.Z+1`).
- **Emergency Rescue to New Chat (`/newchat`, `/save`, or user requests New Chat mid-task):** Immediately save current progress, broken errors, and untouched invariants into `PROJECT_BIBLE.md` (tagged `WIP - Unverified`, do NOT fake PASS) AND output `[SESSION_ANCHOR]` via `04-session-handoff` so a fresh New Chat resumes cleanly with zero lost context.

## 3. CONDITIONAL SKILL ROUTER (Load ONLY when condition matches)
| Condition / Situation | Read & Apply Skill |
| :--- | :--- |
| `/compact`, `/handoff`, `/newchat`, or chat >10 debug turns | `.agents/skills/04-session-handoff/SKILL.md` |
| Bug fix, runtime/build error, verify check, or pre-push | `.agents/skills/05-claude-verify-guard/SKILL.md` |
| New project/game, new feature, ≥2 file edits, or `PROJECT_BIBLE.md` exists | `.agents/skills/06-project-bible-plan/SKILL.md` |
| 2D game (Canvas, Phaser, PixiJS, RPG, platformer, VN, puzzle) | `.agents/skills/07-game-2d-master/SKILL.md` |
| 3D game (Three.js, R3F, WebGL, shaders, GLB, FPS, racing) | `.agents/skills/08-game-3d-master/SKILL.md` |
| Any 2D/3D game UI, HUD, Android/mobile controls, or visual polish | `.agents/skills/10-game-ui-android-first/SKILL.md` |
| Game stats, combat/economy scaling, progression, or save/load data | `.agents/skills/11-game-balance-save/SKILL.md` |
