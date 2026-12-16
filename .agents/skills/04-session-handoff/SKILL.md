---
name: 04-session-handoff
description: Compact long conversation history into a sub-150-token state anchor for starting fresh AI Studio sessions or exporting Build Mode projects to Antigravity IDE. Trigger on /compact, /handoff, or context bloat.
---

# Session Handoff & Context Compaction

1. **Trigger:** Activate when user sends `/compact` or `/handoff`, after 10+ debug turns, or before exporting AI Studio Build -> Antigravity[[2](https://www.google.com/url?sa=E&q=https%3A%2F%2Fvertexaisearch.cloud.google.com%2Fgrounding-api-redirect%2FAUZIYQH2GuwZzseGro7l9oeHPsUPpO0TKCCR4gXDKwwz_C4B4cnb_znahvYGGLQJhSrK9861LGlc-4KV0fEoZaN4Kym5EcI_Cyv3Jl0ydidDOZ9vGzmX5mtNbunAziBpR0JKWGPnja1gVQ%3D%3D)].
2. **Strict Output Format (<150 tokens total, no extra text):**
   ```text
   [SESSION_ANCHOR]
   GOAL: <1-line objective>
   STACK: <framework + Gemini SDK/model + DB>
   FILES: <path1: role; path2: role>
   STATE: <working features | broken: exact error + file:line>
   LOCKED: <key architectural decisions not to revisit>
   NEXT: <1-2 atomic immediate actions>
3. Rule: Omit resolved bugs and superseded attempts. Preserve exact symbol names and file paths only.
