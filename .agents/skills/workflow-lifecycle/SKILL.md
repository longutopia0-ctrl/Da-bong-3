---
name: workflow-lifecycle
description: Manage structured task planning (TASK_PLAN.md), PROJECT_BIBLE.md memory sync, root-cause debugging with real build/test verification, secret-leak checks, and sub-150-token session handoff (/compact, /handoff, /newchat).
---

# Workflow Lifecycle: Plan, Verify & Handoff

## 1. Task Planning (`TASK_PLAN.md`)
*Trigger: New project/feature, architecture/schema change, or ≥2 file edits (skip for 1-line fixes or pure Q&A).*
1. Read `PROJECT_BIBLE.md` first (read-only) to recall invariants and file map.
2. If critical forks exist, ask max 4 one-line `[A/B/C]` questions with `[Default]` marked before writing code.
3. Write `TASK_PLAN.md` at project root:
   ```markdown
   # TASK PLAN — Target: vX.Y.Z → vX.Y+1.0
   ## Scope
   - IN: <exact session goal>
   - OUT OF SCOPE (DO NOT TOUCH): <untouched systems/files>
   ## Tasks
   - [ ] T1: `<file(s)>` — <action> | Verify: <check>
   ## End-of-Phase Gate
   - [ ] All tasks PASS → Update `PROJECT_BIBLE.md` + bump version
   ```
4. Execute sequentially; update `PROJECT_BIBLE.md` (with `CURRENT VERSION & STACK`, `OVERVIEW`, `ARCHITECTURE & FILE MAP`, `INVARIANTS`, `VERSION HISTORY`) only after all tasks pass.

## 2. Root-Cause Debug & Verification Guard
*Trigger: Bug fix, build/runtime error, verification check, or pre-push.*
1. **Root-Cause First:** Trace exact `file:line`, state mismatch, or stack trace before editing. Zero blind guess-and-retry patches.
2. **Real Verification Gate:** Never claim "Done" or "Fixed" from assumptions. Run actual build, typecheck (`tsc --noEmit`), and test commands; report exact `PASS` / `FAIL` + root error.
3. **Cruft & Secret Audit:** Remove dead branches, unused imports, and deprecated SDK patterns. Before commits/exports, verify `.env*`, API keys, and local settings are gitignored and never bundled client-side.

## 3. Session Handoff & Context Compaction
*Trigger: `/compact`, `/handoff`, `/newchat`, or >10 debug turns.*
Output strictly in this `<150`-token anchor format (omit resolved bugs and superseded attempts; preserve exact symbol names and file paths):
```text
[SESSION_ANCHOR]
GOAL: <1-line objective>
STACK: <framework + SDK/model + storage>
FILES: <path1: role; path2: role>
STATE: <working features | broken: exact error + file:line>
LOCKED: <key architectural decisions not to revisit>
NEXT: <1-2 atomic immediate actions>
```
