---
name: 05-claude-verify-guard
description: Enforce root-cause debugging, real runtime/build verification before claiming completion, legacy cruft cleanup, and secret-leak prevention before GitHub commits. Trigger on bug fixes, build errors, or pre-push checks.
---

# Verification, Root-Cause & Secret Guard

1. **Root-Cause Before Patch:** Trace exact `file:line`, state mismatch, or stack trace before editing. Never apply blind guess-and-retry fixes.
2. **Verification Gate:** Never report "Done" or "Fixed" based on assumptions. Run available build, typecheck, or test command (or trace runtime execution) and report exact status (`PASS` / `FAIL` + error).
3. **Cruft & Legacy Audit:** Remove dead branches, unused imports, and deprecated Gemini patterns (`google-generativeai`, `gemini-1.5*`).
4. **Anti-Secret-Leak Guard:** Before committing or exporting code:
   - Ensure `.env*`, API keys (`GEMINI_API_KEY`), and local agent permission/settings files are listed in `.gitignore`.
   - Never hardcode secrets in client-side JS/TS bundles.
