---
name: game-ui-mobile
description: Enforce authentic game HUD aesthetics (anti-SaaS-dashboard UI) and mandatory Android/mobile touch ergonomics including long-press copy lock, 100dvh viewport fit, and thumb-zone controls on every 2D/3D game.
---

# Game Aesthetics & Mobile-First Controls

1. **Anti-"Web App" UI Rule:**
   - **FORBIDDEN:** Never style games like SaaS dashboards/forms (white cards, generic gray form borders, stacked text lists, standard web navbars).
   - **Game Visual Language:** Full-bleed viewport (`100dvh`), floating translucent/beveled HUD pinned cleanly to corners, crisp contrast, consistent genre palette, tactile button feedback (`scale(0.95)` + audio/flash on press).
   - Keep central ~70% playfield unobstructed. Prefer diegetic/visual cues (bars, hit-flash, floating numbers, particles) over text logs.
2. **Mandatory Android / Mobile Lock (Never PC-Only):**
   - **Kill Long-Press Copy & Browser Gestures:** Apply on root/game container & all buttons:
     ```css
     user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
     -webkit-tap-highlight-color: transparent;
     touch-action: none; overscroll-behavior: none;
     ```
   - Block browser context menu in JS: `window.addEventListener('contextmenu', e => e.preventDefault())`.
   - Viewport & Notch Safe-Area: Use `100dvh` (never `100vh`) + `env(safe-area-inset-*)` padding.
3. **Thumb-Zone & Input Ergonomics:**
   - Design controls for **mobile portrait/landscape thumbs FIRST**, then map PC keyboard (`WASD`/Arrows/Space) alongside.
   - Touch targets minimum `48x48px`; place primary action/joystick controls in the bottom 1/3 thumb zone.
   - Use **Pointer Events** (`pointerdown/move/up/cancel` + `setPointerCapture`) for zero-lag multi-touch input.
