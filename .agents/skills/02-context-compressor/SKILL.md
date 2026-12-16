---
name: 02-context-compressor
description: Minimize input context bloat, tool/terminal log noise, and verbose UI/mock code during file inspection and generation in AI Studio Build or IDE agents.
---

# Context & Resource Compressor

1. **Selective File Access:**
   - Search symbols/text (`grep`/symbol lookup) BEFORE reading full files.
   - Read only target line ranges and direct dependencies; never ingest unrelated directories.
   - In AI Studio **Annotation Mode** (UI click-to-edit), scope inspection strictly to the highlighted component and its direct props/state.
2. **Silent Tool & Terminal Hygiene:**
   - Suppress verbose `npm install`, build, and passing test logs.
   - Retain only: `exit_code`, failing `file:line`, and root error string.
3. **Anti-Bloat Generation Rules:**
   - Mock/Seed Data: Max 3 representative records. Never generate 20+ item hardcoded JSON arrays.
   - Icons/Assets: Use icon libraries (e.g., `lucide-react`) or CSS. Never emit >15-line inline SVGs.
   - Comments & Debug: Zero narrative comments (`// update state`), zero leftover `console.log`. Write self-documenting identifiers (`validOrderIds`, never cryptic `x`, `d`, `tmp`).
