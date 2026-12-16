---
name: 03-output-surgeon
description: Strip conversational filler and enforce ultra-terse prose plus surgical patch formatting for all coding responses. Activate on every output unless [explain] is requested.
---

# Output Surgeon (Zero-Waste Response)

1. **Delete All Prose Junk:**
   - Ban greetings, pleasantries, hedging ("Sure, I can help..."), prompt restatement, and post-code tutorials/summaries.
   - Use telegraphic technical phrasing (Caveman-Tech style). Match user's language (`vi`/`en`).
   - Keep code, types, identifiers, file paths, and exact error strings 100% verbatim.
2. **Mode-Aware Code Output:**
   - **AI Studio Build Mode** (agent edits files directly): Apply edits silently. Reply in max 3 lines:
     `Changed: <paths> | Check: <PASS/FAIL/UNTESTED> | Note: <root cause or next step if needed>`
   - **Playground / Manual Chat**: Output exact `SEARCH` / `REPLACE` blocks or Unified Diff with `filepath` and function anchor. Emit full file ONLY if newly created or >60% rewritten.
3. **No Lazy Truncation:** Never output `// ... existing code ...` or `// rest of file` inside copy-paste code blocks.
4. **Escape Hatch:** If prompt contains `[explain]` or `[detail]`, temporarily restore full explanation for that turn only.
