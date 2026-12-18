import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  AIDribbleNote,
  AIPassNote,
  AIShotNote,
  BookGameConfig,
  CameraPreset,
  GKSkillCategory,
  GKSkillNote,
  LiveMatchSnapshot,
  MatchHUDState,
  TacticalRecommendation,
  TeamId,
} from './types/game';
import {
  applyTacticalRecommendation,
  clearLiveMatchSnapshot,
  loadBookGameConfig,
  loadCameraPreset,
  loadDribbleNotes,
  loadGKNotes,
  loadLiveMatchSnapshot,
  loadPassNotes,
  loadShotNotes,
  saveBookGameConfig,
  saveCameraPreset,
  saveDribbleNotes,
  saveGKNotes,
  saveLiveMatchSnapshot,
  savePassNotes,
  saveShotNotes,
} from './config/bookGameDefaults';
import { SoundEngine } from './engine/SoundEngine';
import { ArticulatedPlayerRig, createContactShadowTexture, createPlayerRig, updatePlayerRigAnimation, updateRefereeRigAnimation } from './engine/PlayerModel';
import { buildStadiumScene, getAdaptiveFov, updatePresetCamera } from './engine/StadiumScene';
import { FootballSimulation } from './engine/FootballSimulation';
import { MatchHUD } from './components/MatchHUD';
import { BookGameModal } from './components/BookGameModal';

const _zoomVec = new THREE.Vector3();
const FIXED_SIM_DT = 1 / 60;
const MAX_FRAME_DT = 0.2;
const MAX_ACCUM_STEPS = 16;

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
};

export default function App() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [initialSnapshot] = useState<LiveMatchSnapshot | null>(() => loadLiveMatchSnapshot());

  const [config, setConfig] = useState<BookGameConfig>(() => loadBookGameConfig());
  const [shotNotesByTeam, setShotNotesByTeam] = useState<Record<TeamId, AIShotNote[]>>(() => ({
    home: loadShotNotes('home'),
    away: loadShotNotes('away'),
  }));
  const [passNotesByTeam, setPassNotesByTeam] = useState<Record<TeamId, AIPassNote[]>>(() => ({
    home: loadPassNotes('home'),
    away: loadPassNotes('away'),
  }));
  const [dribbleNotesByTeam, setDribbleNotesByTeam] = useState<Record<TeamId, AIDribbleNote[]>>(() => ({
    home: loadDribbleNotes('home'),
    away: loadDribbleNotes('away'),
  }));
  const [gkNotesByTeam, setGkNotesByTeam] = useState<Record<TeamId, GKSkillNote[]>>(() => ({
    home: loadGKNotes('home'),
    away: loadGKNotes('away'),
  }));
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>(() => loadCameraPreset());
  const [bookOpen, setBookOpen] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [isPaused, setIsPaused] = useState(false);
  const [simSpeed, setSimSpeed] = useState(1);
  const [hudState, setHudState] = useState<MatchHUDState>(() => {
    const cfg = loadBookGameConfig();
    const saved = initialSnapshot;
    if (saved) {
      return {
        homeScore: saved.homeScore,
        awayScore: saved.awayScore,
        clockSec: saved.clockSec,
        matchDurationSec: cfg.referee.matchDurationSec,
        half: saved.half,
        halfDurationSec: cfg.referee.matchDurationSec / 2,
        phase: saved.referee.phase,
        refereeCall: saved.referee.lastCall,
        refereeCallType: saved.referee.lastCallType,
        lastShot: saved.lastShot ? { ...saved.lastShot, timestamp: -1_000_000_000 } : null,
        lastPass: saved.lastPass ? { ...saved.lastPass, timestamp: -1_000_000_000 } : null,
        aiFocusSummary: saved.aiFocusSummary,
        isPaused: false,
        simSpeed: 1,
      };
    }
    return {
      homeScore: 0,
      awayScore: 0,
      clockSec: 0,
      matchDurationSec: cfg.referee.matchDurationSec,
      half: 1,
      halfDurationSec: cfg.referee.matchDurationSec / 2,
      phase: 'KICKOFF',
      refereeCall: 'Giao bóng đầu trận',
      refereeCallType: 'info',
      lastShot: null,
      lastPass: null,
      aiFocusSummary: '',
      isPaused: false,
      simSpeed: 1,
    };
  });

  const simRef = useRef<FootballSimulation | null>(null);
  const soundRef = useRef<SoundEngine>(new SoundEngine());
  const controlsRef = useRef<OrbitControls | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const cameraPresetRef = useRef<CameraPreset>(cameraPreset);
  const pausedRef = useRef(false);
  const simSpeedRef = useRef(1);
  const keysRef = useRef<Record<string, boolean>>({});
  const userInteractingRef = useRef(false);
  const needsVisualSyncRef = useRef(true);

  useEffect(() => {
    cameraPresetRef.current = cameraPreset;
    saveCameraPreset(cameraPreset);
  }, [cameraPreset]);

  useEffect(() => {
    pausedRef.current = isPaused || bookOpen;
  }, [isPaused, bookOpen]);

  useEffect(() => {
    simSpeedRef.current = simSpeed;
  }, [simSpeed]);

  useEffect(() => {
    if (simRef.current) {
      simRef.current.setConfig(config);
    }
  }, [config]);

  useEffect(() => {
    const preventMenu = (e: MouseEvent) => e.preventDefault();
    window.addEventListener('contextmenu', preventMenu);

    const onKeyDown = (e: KeyboardEvent) => {
      keysRef.current[e.code] = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current[e.code] = false;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    return () => {
      window.removeEventListener('contextmenu', preventMenu);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Main Three.js + Simulation Lifecycle
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const stadium = buildStadiumScene(container);
    const { scene, renderer, camera, ballMesh, ballShadow, isSoftwareGl, updateGoalNets, dispose } = stadium;
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.48;
    controls.minPolarAngle = 0.12;
    controls.minDistance = 5;
    controls.maxDistance = 68;
    controls.target.set(0, 0.8, 0);
    controls.addEventListener('start', () => {
      userInteractingRef.current = true;
      soundRef.current.unlock();
      if (cameraPresetRef.current !== 'FREE_ORBIT') {
        cameraPresetRef.current = 'FREE_ORBIT';
        setCameraPreset('FREE_ORBIT');
      }
    });
    controls.addEventListener('end', () => {
      userInteractingRef.current = false;
    });
    controlsRef.current = controls;

    const snapshotToRestore = loadLiveMatchSnapshot() ?? initialSnapshot;
    const makeTeamBindings = (team: TeamId) => ({
      shotNotes: loadShotNotes(team),
      onShotNotesChange: (updated: AIShotNote[]) => {
        saveShotNotes(updated, team);
        setShotNotesByTeam((prev) => ({ ...prev, [team]: updated }));
      },
      passNotes: loadPassNotes(team),
      onPassNotesChange: (updated: AIPassNote[]) => {
        savePassNotes(updated, team);
        setPassNotesByTeam((prev) => ({ ...prev, [team]: updated }));
      },
      dribbleNotes: loadDribbleNotes(team),
      onDribbleNotesChange: (updated: AIDribbleNote[]) => {
        saveDribbleNotes(updated, team);
        setDribbleNotesByTeam((prev) => ({ ...prev, [team]: updated }));
      },
      gkNotes: loadGKNotes(team),
      onGKNotesChange: (updated: GKSkillNote[]) => {
        saveGKNotes(updated, team);
        setGkNotesByTeam((prev) => ({ ...prev, [team]: updated }));
      },
    });
    const sim = new FootballSimulation(
      config,
      soundRef.current,
      [],
      undefined,
      [],
      undefined,
      [],
      undefined,
      snapshotToRestore,
      undefined,
      {
        home: makeTeamBindings('home'),
        away: makeTeamBindings('away'),
      }
    );
    simRef.current = sim;
    needsVisualSyncRef.current = true;
    setHudState(sim.getHUDState(pausedRef.current, simSpeedRef.current));

    // Build 10 articulated AI player rigs + 1 Referee rig sharing 1 contact shadow texture
    const sharedShadowTex = createContactShadowTexture();
    const playerRigs = new Map<string, ArticulatedPlayerRig>();
    sim.players.forEach((p) => {
      const rig = createPlayerRig({
        team: p.team,
        role: p.role,
        number: p.number,
        preferredFoot: p.preferredFoot,
        heightScale: p.heightScale,
        sharedShadowTex,
      });
      scene.add(rig.root);
      playerRigs.set(p.id, rig);
    });

    const refRig = createPlayerRig({
      team: 'referee',
      role: 'REF',
      number: 0,
      preferredFoot: 'right',
      heightScale: 1.0,
      sharedShadowTex,
    });
    scene.add(refRig.root);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    const handleResize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      const nextAspect = w / Math.max(h, 1);
      camera.aspect = nextAspect;
      camera.fov = getAdaptiveFov(nextAspect);
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', handleResize);

    let frameId = 0;
    let isTimeoutFrame = false;
    let disposed = false;
    let isHidden = typeof document !== 'undefined' && document.hidden;
    let contextLost = false;
    let lastTime = performance.now();
    let simAccumulator = 0;
    let hudSyncTimer = 0;
    let saveSyncTimer = 0;
    let lastSavedScoreSum = sim.homeScore + sim.awayScore;
    let lastSavedPhase = sim.referee.phase;
    let wakeLockSentinel: WakeLockSentinelLike | null = null;

    const persistLiveMatch = () => {
      saveLiveMatchSnapshot(sim.exportMatchSnapshot());
      lastSavedScoreSum = sim.homeScore + sim.awayScore;
      lastSavedPhase = sim.referee.phase;
      saveSyncTimer = 0;
    };

    const requestWakeLock = async () => {
      try {
        if (disposed || document.hidden || (wakeLockSentinel && !wakeLockSentinel.released)) return;
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
        };
        if (nav.wakeLock?.request) {
          const sentinel = await nav.wakeLock.request('screen');
          if (disposed || document.hidden) {
            sentinel.release().catch(() => {});
            return;
          }
          wakeLockSentinel = sentinel;
          sentinel.addEventListener?.('release', () => {
            if (wakeLockSentinel === sentinel) {
              wakeLockSentinel = null;
            }
          });
        }
      } catch {
        // Ignore unsupported browsers / battery-saver restrictions
      }
    };

    const releaseWakeLock = () => {
      try {
        if (wakeLockSentinel) {
          const s = wakeLockSentinel;
          wakeLockSentinel = null;
          s.release().catch(() => {});
        }
      } catch {
        wakeLockSentinel = null;
      }
    };

    const stopLoop = () => {
      if (isTimeoutFrame) {
        clearTimeout(frameId);
      } else {
        cancelAnimationFrame(frameId);
      }
      frameId = 0;
    };

    function afterDraw(cb: () => void) {
      if (disposed || isHidden || contextLost) return;
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!sync) {
        isTimeoutFrame = true;
        frameId = window.setTimeout(cb, 80);
        return;
      }
      gl.flush();
      const poll = () => {
        if (disposed || isHidden || contextLost) {
          gl.deleteSync(sync);
          return;
        }
        const state = gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          isTimeoutFrame = true;
          frameId = window.setTimeout(poll, 5);
        } else {
          gl.deleteSync(sync);
          isTimeoutFrame = true;
          frameId = window.setTimeout(cb, 80);
        }
      };
      isTimeoutFrame = true;
      frameId = window.setTimeout(poll, 5);
    }

    const scheduleNextFrame = () => {
      if (disposed || isHidden || contextLost) return;
      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        isTimeoutFrame = false;
        frameId = requestAnimationFrame(tick);
      }
    };

    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
      simAccumulator = 0;
      stopLoop();
      persistLiveMatch();
    };

    const onContextRestored = () => {
      contextLost = false;
      simAccumulator = 0;
      lastTime = performance.now();
      if (!isSoftwareGl) {
        renderer.compile(scene, camera);
      }
      scheduleNextFrame();
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        isHidden = true;
        simAccumulator = 0;
        stopLoop();
        persistLiveMatch();
        releaseWakeLock();
      } else {
        isHidden = false;
        simAccumulator = 0;
        lastTime = performance.now();
        scheduleNextFrame();
        void requestWakeLock();
      }
    };

    const onPageHideOrUnload = () => {
      persistLiveMatch();
    };

    const onFirstPointerWakeLock = () => {
      void requestWakeLock();
    };

    renderer.domElement.addEventListener('webglcontextlost', onContextLost, false);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored, false);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHideOrUnload);
    window.addEventListener('beforeunload', onPageHideOrUnload);
    window.addEventListener('pointerdown', onFirstPointerWakeLock, { passive: true });
    void requestWakeLock();

    const tick = () => {
      if (disposed || isHidden || contextLost) return;
      const now = performance.now();
      const rawDt = (now - lastTime) / 1000;
      lastTime = now;
      const frameDt = Math.min(Math.max(rawDt, 0), MAX_FRAME_DT);
      const visualDt = Math.min(frameDt, 0.1);

      const isPausedNow = pausedRef.current;

      // Fixed-timestep accumulator preserves real-time match speed even on low-FPS devices
      if (!isPausedNow) {
        simAccumulator += frameDt * simSpeedRef.current;
        let steps = 0;
        while (simAccumulator >= FIXED_SIM_DT && steps < MAX_ACCUM_STEPS) {
          sim.step(FIXED_SIM_DT);
          simAccumulator -= FIXED_SIM_DT;
          steps += 1;
        }
        if (steps >= MAX_ACCUM_STEPS) {
          simAccumulator = 0;
        }
      } else {
        simAccumulator = 0;
      }

      // Sync 3D ball, shadow & interactive goal net ripple (freeze animation/spin when paused)
      const b = sim.ball;
      ballMesh.position.set(b.x, b.y, b.z);
      ballShadow.position.set(b.x, 0.025, b.z);
      const heightAboveTurf = Math.max(0, b.y - b.radius);
      const ballScale = Math.max(0.45, 1 - heightAboveTurf * 0.14);
      ballShadow.scale.setScalar(ballScale);
      (ballShadow.material as THREE.MeshBasicMaterial).opacity = Math.max(0.14, 0.42 - heightAboveTurf * 0.085);

      if (!isPausedNow || needsVisualSyncRef.current) {
        const animDt = isPausedNow ? 0.001 : visualDt;
        if (!isPausedNow) {
          ballMesh.rotation.x += b.spinX * visualDt;
          ballMesh.rotation.y += b.spinY * visualDt * 2.2;
          ballMesh.rotation.z += b.spinZ * visualDt;
          updateGoalNets(b.x, b.y, b.z, Math.hypot(b.vx, b.vy, b.vz), visualDt);
        }

        // Sync 10 AI Player Rigs (billboard overhead leg-power bar toward camera)
        sim.players.forEach((p) => {
          const rig = playerRigs.get(p.id);
          if (rig) {
            const camYaw = Math.atan2(camera.position.x - p.x, camera.position.z - p.z);
            updatePlayerRigAnimation(rig, p, animDt, camYaw);
          }
        });

        // Sync Referee Rig (use velocity in m/s so run/idle animation doesn't flicker)
        updateRefereeRigAnimation(refRig, sim.referee, animDt, isPausedNow, now / 1000);
        needsVisualSyncRef.current = false;
      }

      // Free Camera Keyboard Panning (WASD / Arrow keys)
      const keys = keysRef.current;
      const panSpeed = 16 * visualDt;
      let panX = 0;
      let panZ = 0;
      if (keys['KeyW'] || keys['ArrowUp']) panZ -= panSpeed;
      if (keys['KeyS'] || keys['ArrowDown']) panZ += panSpeed;
      if (keys['KeyA'] || keys['ArrowLeft']) panX -= panSpeed;
      if (keys['KeyD'] || keys['ArrowRight']) panX += panSpeed;

      if (panX !== 0 || panZ !== 0) {
        if (cameraPresetRef.current !== 'FREE_ORBIT') {
          cameraPresetRef.current = 'FREE_ORBIT';
          setCameraPreset('FREE_ORBIT');
        }
        controls.target.x += panX;
        controls.target.z += panZ;
        camera.position.x += panX;
        camera.position.z += panZ;
      }

      // Camera Preset Smooth Damping (aspect-aware for portrait phones + action framing)
      if (!userInteractingRef.current && cameraPresetRef.current !== 'FREE_ORBIT') {
        updatePresetCamera(camera, controls, cameraPresetRef.current, b, visualDt);
      }

      controls.update();
      renderer.render(scene, camera);

      hudSyncTimer += visualDt;
      if (hudSyncTimer >= 0.12) {
        hudSyncTimer = 0;
        setHudState(sim.getHUDState(pausedRef.current, simSpeedRef.current));
      }

      saveSyncTimer += visualDt;
      const scoreSum = sim.homeScore + sim.awayScore;
      if (
        scoreSum !== lastSavedScoreSum ||
        sim.referee.phase !== lastSavedPhase ||
        (!isPausedNow && saveSyncTimer >= 1.5)
      ) {
        persistLiveMatch();
      }

      scheduleNextFrame();
    };

    scheduleNextFrame();

    return () => {
      disposed = true;
      stopLoop();
      persistLiveMatch();
      releaseWakeLock();
      soundRef.current.dispose();
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost, false);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored, false);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHideOrUnload);
      window.removeEventListener('beforeunload', onPageHideOrUnload);
      window.removeEventListener('pointerdown', onFirstPointerWakeLock);
      window.removeEventListener('resize', handleResize);
      controls.dispose();
      dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTouchPan = useCallback((dx: number, dz: number) => {
    const controls = controlsRef.current;
    const cam = cameraRef.current;
    if (!controls || !cam) return;
    cameraPresetRef.current = 'FREE_ORBIT';
    setCameraPreset('FREE_ORBIT');
    controls.target.x += dx;
    controls.target.z += dz;
    cam.position.x += dx;
    cam.position.z += dz;
  }, []);

  const handleTouchZoom = useCallback((delta: number) => {
    const controls = controlsRef.current;
    const cam = cameraRef.current;
    if (!controls || !cam) return;
    _zoomVec.subVectors(cam.position, controls.target);
    const len = Math.max(5, Math.min(68, _zoomVec.length() + delta));
    _zoomVec.normalize().multiplyScalar(len);
    cam.position.copy(controls.target).add(_zoomVec);
  }, []);

  const handleSaveConfig = () => {
    saveBookGameConfig(config);
  };

  const handleApplyRecommendedConfig = useCallback((recs: TacticalRecommendation[]) => {
    if (!recs.length) return;
    setConfig((prev) => {
      let next = prev;
      for (const rec of recs) {
        next = applyTacticalRecommendation(next, rec);
      }
      saveBookGameConfig(next);
      return next;
    });
  }, []);

  const makeNoteHandlers = <T extends { situationKey: string }>(
    setNotesByTeam: React.Dispatch<React.SetStateAction<Record<TeamId, T[]>>>,
    saveNotes: (notes: T[], team: TeamId) => void,
    onSimDelete: (sim: FootballSimulation, team: TeamId, key: string) => void,
    onSimClear: (sim: FootballSimulation, team: TeamId) => void
  ) => ({
    onDelete: (team: TeamId, situationKey: string) => {
      if (simRef.current) {
        onSimDelete(simRef.current, team, situationKey);
      } else {
        setNotesByTeam((prev) => {
          const nextTeam = prev[team].filter((n) => n.situationKey !== situationKey);
          saveNotes(nextTeam, team);
          return { ...prev, [team]: nextTeam };
        });
      }
    },
    onClear: (team: TeamId) => {
      if (simRef.current) {
        onSimClear(simRef.current, team);
      } else {
        saveNotes([], team);
        setNotesByTeam((prev) => ({ ...prev, [team]: [] }));
      }
    },
  });

  const shotNoteHandlers = makeNoteHandlers(
    setShotNotesByTeam,
    saveShotNotes,
    (sim, team, key) => sim.deleteShotNote(key, team),
    (sim, team) => sim.clearShotNotes(team)
  );
  const passNoteHandlers = makeNoteHandlers(
    setPassNotesByTeam,
    savePassNotes,
    (sim, team, key) => sim.deletePassNote(key, team),
    (sim, team) => sim.clearPassNotes(team)
  );
  const dribbleNoteHandlers = makeNoteHandlers(
    setDribbleNotesByTeam,
    saveDribbleNotes,
    (sim, team, key) => sim.deleteDribbleNote(key, team),
    (sim, team) => sim.clearDribbleNotes(team)
  );
  const gkNoteHandlers = makeNoteHandlers<GKSkillNote>(
    setGkNotesByTeam,
    saveGKNotes,
    (sim, team, key) => sim.deleteGKNote(key as GKSkillCategory, team),
    (sim, team) => sim.clearGKNotes(team)
  );

  const handleResetMatch = useCallback(() => {
    clearLiveMatchSnapshot();
    setIsPaused(false);
    setBookOpen(false);
    pausedRef.current = false;
    if (simRef.current) {
      simRef.current.resetMatch();
      needsVisualSyncRef.current = true;
      saveLiveMatchSnapshot(simRef.current.exportMatchSnapshot());
      setHudState(simRef.current.getHUDState(false, simSpeedRef.current));
    }
  }, []);

  return (
    <main className="relative w-full h-[100dvh] overflow-hidden bg-slate-950 select-none">
      {/* Isolated WebGL Mount Container */}
      <div ref={mountRef} className="absolute inset-0 w-full h-full touch-none" />

      {/* Translucent Edge HUD */}
      <MatchHUD
        hud={hudState}
        cameraPreset={cameraPreset}
        soundEnabled={soundEnabled}
        onSelectCamera={(preset) => setCameraPreset(preset)}
        onTogglePause={() => {
          const next = !isPaused;
          setIsPaused(next);
          pausedRef.current = next || bookOpen;
          setHudState((h) => ({ ...h, isPaused: pausedRef.current }));
        }}
        onResetMatch={handleResetMatch}
        onCycleSpeed={() => {
          const next = simSpeed === 1 ? 1.5 : simSpeed === 1.5 ? 2 : 1;
          setSimSpeed(next);
          simSpeedRef.current = next;
          setHudState((h) => ({ ...h, simSpeed: next }));
        }}
        onToggleSound={() => {
          const next = !soundEnabled;
          setSoundEnabled(next);
          soundRef.current.enabled = next;
        }}
        onOpenBookGame={() => setBookOpen(true)}
        onApplyRecommendations={handleApplyRecommendedConfig}
        onTouchPan={handleTouchPan}
        onTouchZoom={handleTouchZoom}
      />

      {/* In-Game BookGame Dev Rulebook & Live AI Editor */}
      <BookGameModal
        isOpen={bookOpen}
        config={config}
        shotNotesByTeam={shotNotesByTeam}
        passNotesByTeam={passNotesByTeam}
        dribbleNotesByTeam={dribbleNotesByTeam}
        gkNotesByTeam={gkNotesByTeam}
        lastShot={hudState.lastShot}
        tacticalRecommendations={hudState.tacticalRecommendations}
        teamTelemetry={hudState.teamTelemetry}
        onChange={setConfig}
        onApplyRecommendations={handleApplyRecommendedConfig}
        onDeleteShotNote={shotNoteHandlers.onDelete}
        onClearShotNotes={shotNoteHandlers.onClear}
        onDeletePassNote={passNoteHandlers.onDelete}
        onClearPassNotes={passNoteHandlers.onClear}
        onDeleteDribbleNote={dribbleNoteHandlers.onDelete}
        onClearDribbleNotes={dribbleNoteHandlers.onClear}
        onDeleteGKNote={(team, category) => gkNoteHandlers.onDelete(team, category)}
        onClearGKNotes={gkNoteHandlers.onClear}
        onSave={handleSaveConfig}
        onClose={() => setBookOpen(false)}
      />
    </main>
  );
}
