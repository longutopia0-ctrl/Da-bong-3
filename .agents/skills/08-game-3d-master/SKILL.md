---
name: 08-game-3d-master
description: Build 3D browser games and interactive 3D scenes (FPS, racing, runner, sandbox, showcase) using Three.js or React Three Fiber with InstancedMesh, WebGL cleanup, GLB/glTF 2.0 standards, and procedural fallback meshes.
---

# 3D Game Architecture Master

1. **Stack Router (Web / AI Studio Build):**
   - **FPS / Racing / Endless Runner / Tight Physics Loop:** Vanilla `Three.js` (TypeScript + Vite) to avoid React re-render overhead in `requestAnimationFrame`.
   - **3D Showcase / Configurator / Casual 3D with Heavy UI:** `React Three Fiber` (`@react-three/fiber` + `@react-three/drei`).
   - *(Only use Godot 4 GDScript / Unity C# if user explicitly asks for desktop native engine).*
2. **Performance & WebGL Discipline:**
   - Use `InstancedMesh` for repeated props, trees, or projectiles to minimize draw calls.
   - Cap pixel ratio: `renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))` and handle `resize` cleanly.
   - Dispose geometries, materials, and textures on scene reset to prevent WebGL memory leaks.
3. **Collision, Assets & Playability:**
   - Standardize external models on **`.glb` / `.gltf` 2.0**; keep collisions lightweight (AABB, capsule/raycast) unless rigid-body physics (`rapier3d-compat`) is strictly required.
   - **Instant Playability:** Build procedural 3D meshes/materials, sky/fog lighting, and Web Audio SFX first so AI Studio Preview runs immediately without missing asset errors.
   - Provide smooth camera damping plus keyboard/pointer-lock or mobile touch/joystick controls.
