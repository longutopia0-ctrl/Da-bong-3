---
name: 10-game-ui-android-first
description: Enforce authentic game HUD aesthetics (anti-web-dashboard UI) and mandatory Android/mobile touch ergonomics including long-press copy lock, viewport fit, and thumb-zone controls on every 2D/3D game.
---

# Authentic Game Aesthetics & Android-First Controls

1. **Anti-"Web App" UI Rule:**
   - **FORBIDDEN:** Never style games like SaaS dashboards/forms (white cards, gray borders, stacked text lists, standard web navbars).
   - **Game Visual Language:** Full-bleed viewport (`100dvh`), floating translucent/beveled HUD pinned cleanly to corners, crisp contrast, consistent genre palette, tactile button feedback (`scale(0.95)` + audio/flash on press).
   - Keep central 70% playfield completely unobstructed. Use diegetic/visual cues (health bars, hit-flash, floating damage numbers, particle bursts) instead of text logs.
2. **Mandatory Android / Mobile Lock (Never PC-Only):**
   - **Kill Long-Press Copy & Browser Gestures:** Apply on root/game container & all buttons:
     ```css
     user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
     -webkit-tap-highlight-color: transparent;
     touch-action: none; overscroll-behavior: none;
     ```
   - Block browser context menu in JS: `window.addEventListener('contextmenu', e => e.preventDefault())`.
   - Viewport & Notch Safe-Area: Use `100dvh` (never `100vh` which clips behind Android Chrome bar) + `env(safe-area-inset-*)` padding.
3. **Thumb-Zone & Input Ergonomics:**
   - Design controls for **Android portrait/landscape thumbs FIRST**, then map PC keyboard (`WASD`/Arrows/Space) alongside.
   - Touch targets minimum `48x48px`; place action/joystick controls in the bottom 1/3 thumb zone.
   - Use **Pointer Events** (`pointerdown/move/up/cancel` + `setPointerCapture`) for zero-lag multi-touch movement.
