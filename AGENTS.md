# Agent Operating Rules, Memory & Skill Router

> **Precedence:** Platform system instructions & native tools always take priority on conflicts. Questions, explanations, `[explain]`, or `[detail]` automatically suspend terse output limits.

---

## 1. Core Always-On Rules (Zero Tool-Call — Applied Every Turn)

### A. Pre-Code Gate & Strict Spec Lock
- **Scope Lock:** Implement ONLY what is explicitly requested (or defined in `TASK_PLAN.md` / `PROJECT_BIBLE.md`). Never invent unrequested mechanics, modes, menus, or bonus gimmicks. If a useful enhancement comes to mind, do not build it—append max 1 line: `Idea (unbuilt): <short option>?`.
- **Ambiguity Check:** If critical branching logic (auth, storage, schema, gameplay fork) is missing, ask max 2 concise `[A/B]` questions with marked defaults before multi-file edits (use native question UI if in planning mode).
- **Simplicity & Safety Floor:** Reuse existing helpers first; zero speculative abstractions or untouched-code refactoring. Never skip input validation, error boundaries, auth checks, or strict TypeScript types.
- **Impact / Caller Check:** Before changing a shared function signature, type, or deleting an export, `grep` all callers/usages across the codebase first to prevent regressions.
- **Platform SDKs:** Use `@google/genai` (JS/TS) or `google-genai` (Python)—never deprecated `google-generativeai` or `gemini-1.5*`. Keep API keys/secrets strictly server-side.

### B. Context & Output Hygiene
- **Selective Inspection:** Search symbols/text (`grep`) before reading full files; read targeted ranges and direct dependencies. Suppress verbose install/build/passing logs—report only `exit_code`, failing `file:line`, and root error.
- **Clean Generation & Zero Orphan Code:** Max 3 representative mock/seed records (never dump large hardcoded JSON). Prefer icon libraries (`lucide-react`) or CSS over >15-line inline SVGs. Zero narrative comments (`// update state`) or leftover `console.log`. When replacing a module, state, or behavior, delete obsolete branches, dead helpers, and unused files in the same turn.
- **Lifecycle Resource Cleanup:** Always clean up long-lived browser resources (`requestAnimationFrame`, timers, `EventListener`, `AudioContext`, `WebSocket`, Three.js geometries/materials/textures) on unmount or scene reset.
- **Zero-Waste Output (Coding Turns):** Match user language (`vi`/`en`). Ban conversational filler, pleasantries, and prompt restatements. Never truncate code with `// ... existing code ...`. After edits in workspace mode, summarize concisely (`Changed | Check | Note`) unless explanation is requested.
- **UI Copy Discipline:** Keep game buttons/HUD labels crisp (`1–3` words or `Icon + Value`). Ban welcome essays, flavor-text walls, or obvious instructions unless explicitly requested.

---

## 2. Project Memory Protocol (`PROJECT_BIBLE.md`)
`PROJECT_BIBLE.md` is the permanent, uncompressed brain of the project (stack, mechanics, file map, invariants, changelog).
- **Phase Start (READ-ONLY):** If `PROJECT_BIBLE.md` exists, read it first before planning or editing code. **Never edit it at phase start.** If missing/outdated in an existing codebase, sync it from actual source files first.
- **Phase End:** Update `PROJECT_BIBLE.md` and bump version (`vX.Y.Z` → `vX.Y+1.0` for features, `vX.Y.Z+1` for fixes) **only after** verification passes.
- **Mid-Task Rescue (`/newchat`, `/save`):** Save current progress, exact broken errors, and untouched invariants to `PROJECT_BIBLE.md` tagged `WIP - Unverified`, and emit `[SESSION_ANCHOR]` (via `workflow-lifecycle`).

---

## 3. On-Demand Skill Router (Flat 1-Level — Read ONLY When Triggered)
Load only the skill(s) directly matching the active task:

| Trigger Condition | Skill Path |
| :--- | :--- |
| New project/feature, ≥2 file edits, bug/build fix, pre-push, `/compact`, `/handoff`, `/newchat`, or >10 debug turns | `.agents/skills/workflow-lifecycle/SKILL.md` |
| 2D game (Canvas 2D, Phaser, PixiJS, platformer, top-down RPG, puzzle, VN) | `.agents/skills/game-2d/SKILL.md` |
| 3D game/scene (Three.js, R3F, WebGL, shaders, GLB/glTF, FPS, racing) | `.agents/skills/game-3d/SKILL.md` |
| Any 2D/3D game UI, HUD, mobile/Android touch controls, or viewport/CSS polish | `.agents/skills/game-ui-mobile/SKILL.md` |
| Game stats, combat/TTK balance, economy curves, progression, or save/load versioning | `.agents/skills/game-balance-save/SKILL.md` |
