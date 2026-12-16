---
name: game-3d
description: Build 3D browser games and interactive 3D scenes (FPS, racing, runner, sports, sandbox, showcase) using Three.js or React Three Fiber with InstancedMesh, WebGL cleanup, GLB/glTF 2.0 standards, and procedural fallback meshes.
---

# 3D Game Architecture Master

1. **Stack Router (Web):**
   - **FPS / Racing / Sports / Tight Physics Loop:** Vanilla `Three.js` (TypeScript + Vite) to avoid React re-render overhead inside `requestAnimationFrame`.
   - **3D Showcase / Configurator / Casual 3D with Heavy UI:** `React Three Fiber` (`@react-three/fiber` + `@react-three/drei`).
   - *(Use Godot 4 / Unity only if user explicitly requests a native desktop engine).*
2. **Performance & WebGL Discipline:**
   - Use `InstancedMesh` for repeated props, trees, or projectiles to minimize draw calls.
   - Cap pixel ratio: `renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))` and handle `resize` cleanly.
   - Dispose geometries, materials, and textures on scene reset/unmount to prevent WebGL memory leaks.
3. **Collision, Assets & Playability:**
   - Standardize external models on **`.glb` / `.gltf` 2.0**; keep collisions lightweight (AABB, capsule/raycast) unless full rigid-body physics (`rapier3d-compat`) is strictly required.
   - **Instant Playability:** Build procedural 3D meshes/materials, lighting, and Web Audio SFX first so preview runs immediately without missing asset errors.
   - Provide smooth camera damping plus keyboard/pointer controls and mobile touch ergonomics.
