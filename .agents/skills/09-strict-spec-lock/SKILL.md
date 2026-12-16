---
name: 09-strict-spec-lock
description: Strictly forbid unsolicited feature creep, unrequested mechanics, and verbose text clutter in UI. Enforce exact adherence to user prompt, TASK_PLAN.md, and PROJECT_BIBLE.md on every turn.
---

# Strict Spec Lock (Zero Unsolicited Creativity)

1. **Zero Feature Creep:**
   - Implement ONLY what is explicitly requested in the current prompt, `TASK_PLAN.md`, or `PROJECT_BIBLE.md`.
   - **FORBIDDEN:** Never invent extra mechanics, unrequested game modes, extra menus/shops/tabs, tutorial popups, or "bonus" visual gimmicks unless asked.
   - If an improvement seems useful, do NOT build it—append max 1 line at the end: `Idea (unbuilt): <short option>?`
2. **Zero UI Text Bloat (Anti-Filler Interface):**
   - Ban narrative paragraphs, welcome essays, flavor-text walls, or obvious instructions ("Click here to play!", "Welcome to...") inside game/app screens.
   - **UI Copy Cap:** Buttons/HUD labels max **1–3 words** or Icon + Number (`HP 80/100`, `LV 3`, `PLAY`, `RETRY`).
   - Show tooltips/descriptions ONLY on explicit user toggle (`?` icon) or if explicitly specified.
3. **Preserve User Intent:** Never replace or alter user-defined rules, controls, or art style with generic defaults.
