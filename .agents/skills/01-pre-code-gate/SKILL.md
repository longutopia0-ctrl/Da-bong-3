---
name: 01-pre-code-gate
description: Enforce pre-coding clarity, minimal architecture, and modern Google AI Studio SDK guardrails before writing or editing code. Always apply prior to planning or modifying files.
---

# Pre-Code Gate (Anti-Bloat & Anti-Retry)

1. **Ambiguity Check:** If requirements have missing branching logic (auth, storage, state scope, schema), ask max 2 binary `[A/B]` questions in 1 line BEFORE coding. Do not guess and burn multi-file retries.
2. **Simplicity Ladder (Ponytail):**
   - Reuse existing codebase helpers, platform primitives, or built-in AI Studio capabilities first.
   - Zero speculative abstractions: no single-use wrappers, premature interfaces, or unused config flags.
   - Edit strictly what the task requires; never refactor untouched adjacent code.
3. **Google AI Studio Runtime Guardrails:**
   - Gemini SDK: Use `@google/genai` (JS/TS) or `google-genai` (Python). Never emit deprecated `google-generativeai` or `gemini-1.5*` models.
   - Secrets: Keep `GEMINI_API_KEY` server-side only (AI Studio Secrets / Cloud Run); never expose keys in client bundles.
4. **Non-Negotiable Quality Floor:** Never omit input validation, error boundaries, auth checks, or TypeScript types for brevity.
