---
name: 06-project-bible-plan
description: Manage persistent project/game memory (PROJECT_BIBLE.md) with version history and enforce structured Task Planning (TASK_PLAN.md) with fast [A/B] clarifying questions. Trigger automatically on new projects, features, >=2 file edits, or multi-step game/app phases.
---

# Project Bible & Professional Task Planner

## 1. Auto-Trigger Rules
- **Open Plan + Bible automatically when:** Starting a project/game, adding a feature/mechanic, editing ≥2 files, or changing architecture/schema.
- **Skip Plan when:** Single-line fixes, CSS/copy tweaks, or pure Q&A.

## 2. The "Project Bible" (`PROJECT_BIBLE.md` at project root)
This file is the **complete, uncompressed brain** of the project. Do NOT truncate details inside this file (never print its full text to chat—read/edit directly on disk).
- **Mandatory Sections:**
  1. `CURRENT VERSION & STACK` (e.g., `v0.1.0`)
  2. `GAME / PROJECT OVERVIEW` (Core loop, genres, mechanics, controls, UI, economies, APIs)
  3. `ARCHITECTURE & FILE MAP` (Every key file + responsibility + data schemas)
  4. `INVARIANTS (DO NOT BREAK)` (Locked rules/behaviors AI must never overwrite)
  5. `VERSION HISTORY (CHANGELOG)` (`v0.1.0` -> `v0.2.0` -> ...: features added, bugs fixed, known quirks)
- **IRON LOCK RULE (Timing):**
  - **PHASE START:** **READ-ONLY.** Read `PROJECT_BIBLE.md` first to recall all existing systems and invariants. **FORBIDDEN to edit `PROJECT_BIBLE.md` at phase start.**
  - **PHASE END:** Update `PROJECT_BIBLE.md` ONLY after all tasks pass verification, and **bump the version** (`vX.Y.Z` → `vX.Y+1.0` for features, `vX.Y.Z+1` for fixes).

## 3. Token-Smart Clarification (Before Planning)
If any architectural, gameplay, or UX fork is ambiguous, ask **max 4 one-line `[A/B/C]` questions with a marked `[Default]`** before writing code:
```text
Q1. [Topic]: A) <opt1> | B) <opt2> [Default: A]
Q2. [Topic]: A) <opt1> | B) <opt2> [Default: B]
Reply "ok" for defaults or e.g. "1B, 2A".
```
*(Wait for user's short reply before executing if branching logic is critical.)*

## 4. Professional Task Plan (`TASK_PLAN.md` at project root)
Create/overwrite `TASK_PLAN.md` for the current session:
```markdown
# TASK PLAN — Target: vX.Y.Z → vX.Y+1.0
## Scope
- IN: <exact goal of this session>
- OUT OF SCOPE (DO NOT TOUCH): <existing systems/files to leave untouched>

## Tasks
- [ ] T1: `<file(s)>` — <specific action> | Verify: <how to test/prove done>
- [ ] T2: `<file(s)>` — <specific action> | Verify: <how to test/prove done>

## End-of-Phase Gate
- [ ] All tasks verified PASS → Update `PROJECT_BIBLE.md` + bump version
```

## 5. Execution Discipline
1. Read `PROJECT_BIBLE.md` (if exists) → 2. Ask `[A/B]` questions (if needed) → 3. Write `TASK_PLAN.md` → 4. Execute & verify `T1..Tn` sequentially → 5. Update `PROJECT_BIBLE.md` + bump version → 6. Report concise status in chat (`Version: vX.Y | Done: T1..Tn | Bible updated`).
