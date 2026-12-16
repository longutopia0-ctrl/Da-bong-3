import * as THREE from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { BallEntity, CameraPreset } from '../types/game';

import {
  BOX_DEPTH,
  BOX_WIDTH,
  GOAL_DEPTH,
  GOAL_HEIGHT,
  GOAL_POST_RADIUS,
  GOAL_TOP_DEPTH,
  GOAL_WIDTH,
  HALF_L,
  HALF_W,
  PITCH_LENGTH,
  PITCH_WIDTH,
} from '../config/pitchDimensions';

function isSoftwareGlContext(gl: WebGLRenderingContext | WebGL2RenderingContext | null): boolean {
  try {
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function isMobileViewport(): boolean {
  try {
    return (
      (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches)) ||
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent))
    );
  } catch {
    return false;
  }
}

function createTurfTexture(maxAnisotropy: number, lowMem: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = lowMem ? 1024 : 2048;
  canvas.height = lowMem ? 640 : 1280;
  const s = canvas.width / 2048;
  const ctx = canvas.getContext('2d')!;

  // Base deep grass surrounding pitch
  ctx.fillStyle = '#14532d';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Pitch bounds mapped inside canvas with outer apron
  const padX = 140 * s;
  const padY = 120 * s;
  const pw = canvas.width - padX * 2;
  const ph = canvas.height - padY * 2;

  // Mowed grass stripes
  const stripeCount = 12;
  const sw = pw / stripeCount;
  for (let i = 0; i < stripeCount; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#15803d' : '#166534';
    ctx.fillRect(padX + i * sw, padY, sw + 1, ph);
  }

  // Subtle turf grain
  ctx.fillStyle = 'rgba(255,255,255,0.018)';
  const grainCount = lowMem ? 1800 : 4500;
  const grainSize = Math.max(1, Math.round(2 * s));
  for (let i = 0; i < grainCount; i++) {
    const x = Math.random() * canvas.width;
    const y = Math.random() * canvas.height;
    ctx.fillRect(x, y, grainSize, grainSize);
  }

  // White pitch markings
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = Math.max(3, 6 * s);

  // Outer boundary
  ctx.strokeRect(padX, padY, pw, ph);

  // Halfway line
  const midX = padX + pw / 2;
  const midY = padY + ph / 2;
  ctx.beginPath();
  ctx.moveTo(midX, padY);
  ctx.lineTo(midX, padY + ph);
  ctx.stroke();

  // Center circle
  const pxPerMeterX = pw / PITCH_LENGTH;
  const pxPerMeterZ = ph / PITCH_WIDTH;
  ctx.beginPath();
  ctx.ellipse(midX, midY, 3.6 * pxPerMeterX, 3.6 * pxPerMeterZ, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Center spot
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(midX, midY, Math.max(4, 8 * s), 0, Math.PI * 2);
  ctx.fill();

  // Penalty boxes (Home left -X, Away right +X)
  const boxW = BOX_DEPTH * pxPerMeterX;
  const boxH = BOX_WIDTH * pxPerMeterZ;
  const boxTop = midY - boxH / 2;

  ctx.strokeRect(padX, boxTop, boxW, boxH);
  ctx.strokeRect(padX + pw - boxW, boxTop, boxW, boxH);

  // Goal area (6-yard scaled)
  const goalBoxW = 2.4 * pxPerMeterX;
  const goalBoxH = 6.4 * pxPerMeterZ;
  ctx.strokeRect(padX, midY - goalBoxH / 2, goalBoxW, goalBoxH);
  ctx.strokeRect(padX + pw - goalBoxW, midY - goalBoxH / 2, goalBoxW, goalBoxH);

  // Penalty spots (4.2m from goal line)
  const penDist = 4.4 * pxPerMeterX;
  const spotRad = Math.max(3.5, 7 * s);
  ctx.beginPath();
  ctx.arc(padX + penDist, midY, spotRad, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(padX + pw - penDist, midY, spotRad, 0, Math.PI * 2);
  ctx.fill();

  // Corner arcs
  const cRad = 1.0 * pxPerMeterX;
  const corners: Array<[number, number, number, number]> = [
    [padX, padY, 0, Math.PI / 2],
    [padX + pw, padY, Math.PI / 2, Math.PI],
    [padX + pw, padY + ph, Math.PI, Math.PI * 1.5],
    [padX, padY + ph, Math.PI * 1.5, Math.PI * 2],
  ];
  corners.forEach(([cx, cy, sa, ea]) => {
    ctx.beginPath();
    ctx.arc(cx, cy, cRad, sa, ea);
    ctx.stroke();
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

function createBallTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 512, 256);

  ctx.fillStyle = '#0f172a';
  const patches = [
    [64, 64], [192, 64], [320, 64], [448, 64],
    [128, 176], [256, 176], [384, 176],
  ];
  patches.forEach(([cx, cy]) => {
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const ang = (i * Math.PI * 2) / 5 - Math.PI / 2;
      const px = cx + Math.cos(ang) * 32;
      const py = cy + Math.sin(ang) * 32;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  });

  // Subtle seam lines
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = 3;
  for (let x = 0; x <= 512; x += 64) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 256);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function getAdaptiveFov(aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.25 ? aspect : 1;
  if (safeAspect >= 1) return 48;
  return Math.max(48, Math.min(64, 48 + (1 - safeAspect) * 29));
}

const _camTargetVec = new THREE.Vector3();
const _camDesiredPos = new THREE.Vector3();

export function updatePresetCamera(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  preset: CameraPreset,
  b: Pick<BallEntity, 'x' | 'z' | 'vx' | 'vz'>,
  dt: number
) {
  if (preset === 'FREE_ORBIT') return;

  const damp = 1 - Math.exp(-4.5 * dt);
  const aspect = camera.aspect || 1;
  const isPortrait = aspect < 0.92;
  const portraitPull = isPortrait ? Math.min(2.05, Math.max(1.0, 0.95 / Math.max(aspect, 0.44))) : 1.0;
  const ballSpeed = Math.hypot(b.vx, b.vz);
  const actionZoom = Math.min(2.8, ballSpeed * 0.14);
  const goalBiasX = Math.abs(b.x) > 6 ? Math.sign(b.x) * Math.min(2.5, (Math.abs(b.x) - 6) * 0.22) : 0;

  switch (preset) {
    case 'BROADCAST': {
      if (isPortrait) {
        const focusX = Math.max(-13.5, Math.min(13.5, b.x * 0.62 + goalBiasX));
        _camTargetVec.set(focusX, 0.75, b.z * 0.36);
        _camDesiredPos.set(
          focusX,
          16.5 + (portraitPull - 1) * 4.6 + actionZoom * 0.45,
          24.5 + (portraitPull - 1) * 7.4 + actionZoom * 0.8
        );
      } else {
        const focusX = Math.max(-11, Math.min(11, b.x * 0.48 + goalBiasX * 0.5));
        _camTargetVec.set(focusX, 0.7, b.z * 0.32);
        _camDesiredPos.set(b.x * 0.55, 16.0 + actionZoom * 0.35, 24.0 + actionZoom * 0.5);
      }
      break;
    }
    case 'TACTICAL':
      if (isPortrait) {
        _camTargetVec.set(0, 0, 0);
        _camDesiredPos.set(-27.5 - (1 - aspect) * 4.2, 30.5 + (1 - aspect) * 4.2, 0.01);
      } else {
        _camTargetVec.set(0, 0, 0);
        _camDesiredPos.set(0, 31.5, 8.5);
      }
      break;
    case 'PITCH_SIDE': {
      const leadX = Math.abs(b.x) > 4.5 ? Math.sign(b.x) * 2.1 : Math.max(-2.0, Math.min(2.0, b.vx * 0.25));
      const focusX = Math.max(-14.5, Math.min(14.5, b.x * 0.68 + leadX));
      _camTargetVec.set(focusX, 0.95, b.z * 0.46);
      _camDesiredPos.set(
        focusX * 0.96,
        isPortrait ? 6.6 + (portraitPull - 1) * 1.9 : 4.4,
        isPortrait ? 18.6 + (portraitPull - 1) * 5.2 : 16.5
      );
      break;
    }
    case 'FOLLOW_BALL': {
      const velLeadX = Math.max(-2.6, Math.min(2.6, b.vx * 0.2));
      const focusX = Math.max(-15.5, Math.min(15.5, b.x * 0.92 + velLeadX));
      const xLeadOffset = Math.max(-3.6, Math.min(3.6, b.x * 0.18));
      _camTargetVec.set(focusX, 0.85, b.z * 0.85);
      _camDesiredPos.set(
        b.x - xLeadOffset,
        isPortrait ? 10.6 + (portraitPull - 1) * 2.4 : 7.6,
        b.z + (isPortrait ? 15.6 + (portraitPull - 1) * 4.6 : 11.2)
      );
      break;
    }
  }

  controls.target.lerp(_camTargetVec, damp);
  camera.position.lerp(_camDesiredPos, damp);
}

function createBrightSkyTexture(lowMem: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = lowMem ? 512 : 1024;
  canvas.height = lowMem ? 256 : 512;
  const ctx = canvas.getContext('2d')!;
  const w = canvas.width;
  const h = canvas.height;

  // Bright clear daylight sky gradient (zenith azure -> horizon sunlit pale blue)
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, '#3b82f6');
  grad.addColorStop(0.28, '#60a5fa');
  grad.addColorStop(0.48, '#93c5fd');
  grad.addColorStop(0.62, '#dbeafe');
  grad.addColorStop(1.0, '#e0f2fe');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle warm sun glow in upper sky
  const sunX = w * 0.66;
  const sunY = h * 0.24;
  const sunGrad = ctx.createRadialGradient(sunX, sunY, 2, sunX, sunY, w * 0.16);
  sunGrad.addColorStop(0, 'rgba(255, 252, 235, 0.92)');
  sunGrad.addColorStop(0.25, 'rgba(254, 249, 195, 0.35)');
  sunGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = sunGrad;
  ctx.fillRect(0, 0, w, h);

  // Soft sunlit cumulus clouds along mid-sky
  const clouds = [
    [0.14, 0.38, 0.11, 0.04],
    [0.21, 0.37, 0.08, 0.032],
    [0.42, 0.33, 0.13, 0.042],
    [0.48, 0.34, 0.09, 0.03],
    [0.78, 0.40, 0.12, 0.038],
    [0.86, 0.39, 0.08, 0.03],
  ];
  clouds.forEach(([cx, cy, rx, ry]) => {
    const cg = ctx.createRadialGradient(cx * w, cy * h, 2, cx * w, cy * h, rx * w);
    cg.addColorStop(0, 'rgba(255, 255, 255, 0.65)');
    cg.addColorStop(0.6, 'rgba(255, 255, 255, 0.24)');
    cg.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.save();
    ctx.translate(cx * w, cy * h);
    ctx.scale(1, ry / rx);
    ctx.translate(-cx * w, -cy * h);
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(cx * w, cy * h, rx * w, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGoalNetTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 256);

  const cells = 2;
  const step = 256 / cells;
  ctx.strokeStyle = 'rgba(241, 245, 249, 0.92)';
  ctx.lineWidth = 10;
  for (let i = 0; i <= cells; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 256);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(256, p);
    ctx.stroke();
  }

  // Twine highlight & corner knots
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
  ctx.lineWidth = 3;
  for (let i = 0; i <= cells; i++) {
    const p = i * step - 2;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 256);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

interface NetPanelEntry {
  geometry: THREE.BufferGeometry;
  basePos: Float32Array;
  pinWeight: Float32Array;
  outwardNormal: THREE.Vector3;
}

function createStrutBetween(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radius: number,
  material: THREE.Material
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, 10);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.lerpVectors(a, b, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  mesh.castShadow = true;
  return mesh;
}

function createDeformableNetPanel(
  p00: THREE.Vector3,
  p10: THREE.Vector3,
  p01: THREE.Vector3,
  p11: THREE.Vector3,
  segU: number,
  segV: number,
  outwardNormal: THREE.Vector3,
  material: THREE.Material,
  pinBottom = true
): { mesh: THREE.Mesh; entry: NetPanelEntry } {
  const cols = segU + 1;
  const rows = segV + 1;
  const count = cols * rows;
  const positions = new Float32Array(count * 3);
  const basePos = new Float32Array(count * 3);
  const pinWeight = new Float32Array(count);
  const uvs = new Float32Array(count * 2);

  const widthM = Math.max(p00.distanceTo(p10), p01.distanceTo(p11));
  const heightM = Math.max(p00.distanceTo(p01), p10.distanceTo(p11));
  const meshRepeatPerMeter = 3.8;

  const tmpBot = new THREE.Vector3();
  const tmpTop = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();

  for (let j = 0; j < rows; j++) {
    const v = j / segV;
    for (let i = 0; i < cols; i++) {
      const u = i / segU;
      tmpBot.lerpVectors(p00, p10, u);
      tmpTop.lerpVectors(p01, p11, u);
      tmpPos.lerpVectors(tmpBot, tmpTop, v);

      const idx = j * cols + i;
      positions[idx * 3] = tmpPos.x;
      positions[idx * 3 + 1] = tmpPos.y;
      positions[idx * 3 + 2] = tmpPos.z;
      basePos[idx * 3] = tmpPos.x;
      basePos[idx * 3 + 1] = tmpPos.y;
      basePos[idx * 3 + 2] = tmpPos.z;

      uvs[idx * 2] = u * widthM * meshRepeatPerMeter;
      uvs[idx * 2 + 1] = v * heightM * meshRepeatPerMeter;

      const edgeU = Math.sin(Math.PI * u);
      const edgeV = pinBottom ? Math.sin(Math.PI * v) : Math.sin(Math.PI * Math.min(1, v * 0.85 + 0.15));
      pinWeight[idx] = edgeU * edgeV;
    }
  }

  const indices: number[] = [];
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * cols + i;
      const b = a + 1;
      const c = (j + 1) * cols + i;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;

  return {
    mesh,
    entry: {
      geometry,
      basePos,
      pinWeight,
      outwardNormal: outwardNormal.clone().normalize(),
    },
  };
}

function createGoalStructure(
  side: -1 | 1,
  netMat: THREE.Material
): { group: THREE.Group; panels: NetPanelEntry[] } {
  const goal = new THREE.Group();
  const postMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    roughness: 0.25,
    metalness: 0.45,
  });
  const backFrameMat = new THREE.MeshStandardMaterial({
    color: 0xdbeafe,
    roughness: 0.38,
    metalness: 0.35,
  });

  const postRad = GOAL_POST_RADIUS;
  const halfGW = GOAL_WIDTH / 2;
  const topDepthX = side * GOAL_TOP_DEPTH;
  const botDepthX = side * GOAL_DEPTH;

  // Front vertical posts
  const postGeo = new THREE.CylinderGeometry(postRad, postRad, GOAL_HEIGHT, 14);
  const leftPost = new THREE.Mesh(postGeo, postMat);
  leftPost.position.set(0, GOAL_HEIGHT / 2, -halfGW);
  leftPost.castShadow = true;

  const rightPost = new THREE.Mesh(postGeo, postMat);
  rightPost.position.set(0, GOAL_HEIGHT / 2, halfGW);
  rightPost.castShadow = true;

  // Crossbar + rounded corner joints ("góc chữ A")
  const crossbar = new THREE.Mesh(
    new THREE.CylinderGeometry(postRad, postRad, GOAL_WIDTH, 14),
    postMat
  );
  crossbar.rotation.x = Math.PI / 2;
  crossbar.position.set(0, GOAL_HEIGHT, 0);
  crossbar.castShadow = true;

  const jointGeo = new THREE.SphereGeometry(postRad, 12, 10);
  const jointL = new THREE.Mesh(jointGeo, postMat);
  jointL.position.set(0, GOAL_HEIGHT, -halfGW);
  const jointR = new THREE.Mesh(jointGeo, postMat);
  jointR.position.set(0, GOAL_HEIGHT, halfGW);

  // A-frame top support bars, diagonal stanchions ("cột A"), and ground U-frame
  const topLFront = new THREE.Vector3(0, GOAL_HEIGHT, -halfGW);
  const topRFront = new THREE.Vector3(0, GOAL_HEIGHT, halfGW);
  const topLBack = new THREE.Vector3(topDepthX, GOAL_HEIGHT, -halfGW);
  const topRBack = new THREE.Vector3(topDepthX, GOAL_HEIGHT, halfGW);
  const botLFront = new THREE.Vector3(0, 0.035, -halfGW);
  const botRFront = new THREE.Vector3(0, 0.035, halfGW);
  const botLBack = new THREE.Vector3(botDepthX, 0.035, -halfGW);
  const botRBack = new THREE.Vector3(botDepthX, 0.035, halfGW);

  const topSideL = createStrutBetween(topLFront, topLBack, 0.038, backFrameMat);
  const topSideR = createStrutBetween(topRFront, topRBack, 0.038, backFrameMat);
  const topBackBar = createStrutBetween(topLBack, topRBack, 0.038, backFrameMat);
  const aFrameL = createStrutBetween(topLBack, botLBack, 0.04, backFrameMat);
  const aFrameR = createStrutBetween(topRBack, botRBack, 0.04, backFrameMat);
  const botSideL = createStrutBetween(botLFront, botLBack, 0.036, backFrameMat);
  const botSideR = createStrutBetween(botRFront, botRBack, 0.036, backFrameMat);
  const botBackBar = createStrutBetween(botLBack, botRBack, 0.036, backFrameMat);

  // Deformable woven square nets fitting tightly inside the A-frame
  const backPanel = createDeformableNetPanel(
    botLBack,
    botRBack,
    topLBack,
    topRBack,
    18,
    10,
    new THREE.Vector3(side, 0.25, 0),
    netMat
  );
  const roofPanel = createDeformableNetPanel(
    topLFront,
    topRFront,
    topLBack,
    topRBack,
    18,
    6,
    new THREE.Vector3(0, 1, 0),
    netMat
  );
  const sidePanelL = createDeformableNetPanel(
    botLFront,
    botLBack,
    topLFront,
    topLBack,
    8,
    10,
    new THREE.Vector3(0, 0, -1),
    netMat
  );
  const sidePanelR = createDeformableNetPanel(
    botRFront,
    botRBack,
    topRFront,
    topRBack,
    8,
    10,
    new THREE.Vector3(0, 0, 1),
    netMat
  );

  goal.add(
    leftPost,
    rightPost,
    crossbar,
    jointL,
    jointR,
    topSideL,
    topSideR,
    topBackBar,
    aFrameL,
    aFrameR,
    botSideL,
    botSideR,
    botBackBar,
    backPanel.mesh,
    roofPanel.mesh,
    sidePanelL.mesh,
    sidePanelR.mesh
  );

  goal.position.set(side * HALF_L, 0, 0);
  return {
    group: goal,
    panels: [backPanel.entry, roofPanel.entry, sidePanelL.entry, sidePanelR.entry],
  };
}

export interface StadiumResources {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  ballMesh: THREE.Mesh;
  ballShadow: THREE.Mesh;
  isSoftwareGl: boolean;
  updateGoalNets: (ballX: number, ballY: number, ballZ: number, ballSpeed: number, dt: number) => void;
  dispose: () => void;
}

export function buildStadiumScene(container: HTMLElement): StadiumResources {
  const isMobile = isMobileViewport();
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || window.innerHeight;

  const renderer = new THREE.WebGLRenderer({
    antialias: !isMobile,
    powerPreference: isMobile ? 'default' : 'high-performance',
  });
  const isSoftwareGl = isSoftwareGlContext(renderer.getContext());
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setPixelRatio(
    isSoftwareGl
      ? 1
      : isMobile
        ? Math.min(window.devicePixelRatio || 1, 1.35)
        : Math.min(window.devicePixelRatio || 1, 2)
  );
  renderer.setSize(width, height);
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const skyHex = 0xc7e6ff;
  scene.background = new THREE.Color(0x9bd0ff);
  scene.fog = new THREE.FogExp2(skyHex, 0.0048);

  const skyTex = createBrightSkyTexture(isMobile || isSoftwareGl);
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(148, 24, 16),
    new THREE.MeshBasicMaterial({
      map: skyTex,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    })
  );
  scene.add(skyDome);

  if (!isMobile && !isSoftwareGl) {
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    pmremGenerator.dispose();
  }

  const aspect = width / Math.max(height, 1);
  const camera = new THREE.PerspectiveCamera(getAdaptiveFov(aspect), aspect, 0.2, 220);
  if (aspect < 0.92) {
    camera.position.set(0, 21, 31.5);
  } else {
    camera.position.set(0, 16.5, 24.5);
  }
  camera.lookAt(0, 0, 0);

  // Bright Outdoor Daylight Stadium Rig
  const hemiLight = new THREE.HemisphereLight(0xe0f2fe, 0x2d6a4f, isMobile || isSoftwareGl ? 1.15 : 0.88);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfffbeb, 2.15);
  keyLight.position.set(16, 28, 18);
  keyLight.castShadow = !isSoftwareGl;
  const shadowSize = isMobile ? 1024 : 2048;
  keyLight.shadow.mapSize.set(shadowSize, shadowSize);
  keyLight.shadow.camera.left = -24;
  keyLight.shadow.camera.right = 24;
  keyLight.shadow.camera.top = 18;
  keyLight.shadow.camera.bottom = -18;
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 75;
  keyLight.shadow.bias = -0.0004;
  keyLight.shadow.normalBias = 0.02;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xbae6fd, 0.72);
  rimLight.position.set(-18, 15, -20);
  scene.add(rimLight);

  // Extended Outer Ground & Stadium Apron
  const outerGround = new THREE.Mesh(
    new THREE.PlaneGeometry(180, 160),
    new THREE.MeshStandardMaterial({ color: 0x1e3a2c, roughness: 0.94, metalness: 0.02 })
  );
  outerGround.rotation.x = -Math.PI / 2;
  outerGround.position.y = -0.02;
  outerGround.receiveShadow = true;
  scene.add(outerGround);

  // Pitch Turf Mesh (with outer apron matching padX/padY ratios)
  const maxAniso = isMobile ? Math.min(2, renderer.capabilities.getMaxAnisotropy()) : renderer.capabilities.getMaxAnisotropy();
  const turfTex = createTurfTexture(maxAniso, isMobile || isSoftwareGl);
  const fullTurfW = PITCH_LENGTH * (2048 / (2048 - 280));
  const fullTurfH = PITCH_WIDTH * (1280 / (1280 - 240));
  const pitchMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(fullTurfW, fullTurfH),
    new THREE.MeshStandardMaterial({
      map: turfTex,
      roughness: 0.88,
      metalness: 0.02,
    })
  );
  pitchMesh.rotation.x = -Math.PI / 2;
  pitchMesh.position.y = 0;
  pitchMesh.receiveShadow = true;
  scene.add(pitchMesh);

  // Goals (Home on -X, Away on +X) with woven double-sided nets & A-frame stanchions
  const netTex = createGoalNetTexture(maxAniso);
  const netMat = new THREE.MeshStandardMaterial({
    map: netTex,
    transparent: true,
    alphaTest: 0.14,
    opacity: 0.94,
    roughness: 0.85,
    metalness: 0.05,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const homeGoal = createGoalStructure(-1, netMat);
  const awayGoal = createGoalStructure(1, netMat);
  scene.add(homeGoal.group);
  scene.add(awayGoal.group);
  const goalNetGroups: Array<{ side: -1 | 1; panels: NetPanelEntry[] }> = [
    { side: -1, panels: homeGoal.panels },
    { side: 1, panels: awayGoal.panels },
  ];

  // Corner flags
  const flagPoleGeo = new THREE.CylinderGeometry(0.025, 0.025, 1.15, 8);
  const flagPoleMat = new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.4 });
  const flagClothGeo = new THREE.PlaneGeometry(0.32, 0.22);
  const flagClothMat = new THREE.MeshStandardMaterial({ color: 0xef4444, side: THREE.DoubleSide, roughness: 0.7 });
  [
    [-HALF_L, -HALF_W],
    [HALF_L, -HALF_W],
    [-HALF_L, HALF_W],
    [HALF_L, HALF_W],
  ].forEach(([cx, cz]) => {
    const fg = new THREE.Group();
    const pole = new THREE.Mesh(flagPoleGeo, flagPoleMat);
    pole.position.y = 0.575;
    const cloth = new THREE.Mesh(flagClothGeo, flagClothMat);
    cloth.position.set(0.16, 1.02, 0);
    fg.add(pole, cloth);
    fg.position.set(cx, 0, cz);
    scene.add(fg);
  });

  // Low Perimeter Ad Boards & Stadium Bleachers (keeps sidelines visually grounded without blocking camera)
  const boardMatHome = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.6, metalness: 0.2 });
  const boardTrimMat = new THREE.MeshStandardMaterial({ color: 0x0ea5e9, roughness: 0.4, metalness: 0.3 });
  const northBoard = new THREE.Mesh(new THREE.BoxGeometry(PITCH_LENGTH + 4, 0.65, 0.25), boardMatHome);
  northBoard.position.set(0, 0.325, -HALF_W - 2.3);
  const southBoard = new THREE.Mesh(new THREE.BoxGeometry(PITCH_LENGTH + 4, 0.65, 0.25), boardMatHome);
  southBoard.position.set(0, 0.325, HALF_W + 2.3);
  const northTrim = new THREE.Mesh(new THREE.BoxGeometry(PITCH_LENGTH + 4, 0.1, 0.27), boardTrimMat);
  northTrim.position.set(0, 0.65, -HALF_W - 2.3);
  scene.add(northBoard, southBoard, northTrim);

  // Stadium Stands (North & Ends) using InstancedMesh for tiered seating blocks
  const tierGeo = new THREE.BoxGeometry(3.8, 0.75, 1.6);
  const tierMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85, metalness: 0.1 });
  const seatCount = 30;
  const stands = new THREE.InstancedMesh(tierGeo, tierMat, seatCount);
  const dummy = new THREE.Object3D();
  const c = new THREE.Color();
  let idx = 0;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 10; col++) {
      dummy.position.set(-18 + col * 4, 0.6 + row * 0.85, -HALF_W - 4.8 - row * 1.8);
      dummy.updateMatrix();
      stands.setMatrixAt(idx, dummy.matrix);
      c.setHSL(0.58, 0.22, 0.28 + row * 0.05);
      stands.setColorAt(idx, c);
      idx++;
    }
  }
  stands.instanceMatrix.needsUpdate = true;
  if (stands.instanceColor) stands.instanceColor.needsUpdate = true;
  stands.computeBoundingSphere();
  scene.add(stands);

  // 4 Floodlight Towers (subtle daytime glass panels)
  const towerPoleGeo = new THREE.CylinderGeometry(0.22, 0.36, 17, 8);
  const towerPoleMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.55, roughness: 0.35 });
  const lightPanelGeo = new THREE.BoxGeometry(2.6, 1.1, 0.35);
  const lightPanelMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    emissive: 0xbae6fd,
    emissiveIntensity: 0.25,
    roughness: 0.25,
  });
  [
    [-HALF_L - 4.5, -HALF_W - 4.5],
    [HALF_L + 4.5, -HALF_W - 4.5],
    [-HALF_L - 4.5, HALF_W + 4.5],
    [HALF_L + 4.5, HALF_W + 4.5],
  ].forEach(([tx, tz]) => {
    const tower = new THREE.Group();
    const pole = new THREE.Mesh(towerPoleGeo, towerPoleMat);
    pole.position.y = 8.5;
    const panel = new THREE.Mesh(lightPanelGeo, lightPanelMat);
    panel.position.y = 17.2;
    panel.lookAt(-tx, 0, -tz);
    tower.add(pole, panel);
    tower.position.set(tx, 0, tz);
    scene.add(tower);
  });

  // 3D Soccer Ball (realistic 0.13m radius)
  const ballGeo = new THREE.SphereGeometry(0.13, 24, 20);
  const ballTex = createBallTexture();
  const ballMat = new THREE.MeshStandardMaterial({
    map: ballTex,
    roughness: 0.38,
    metalness: 0.06,
  });
  const ballMesh = new THREE.Mesh(ballGeo, ballMat);
  ballMesh.castShadow = true;
  ballMesh.position.set(0, 0.13, 0);
  scene.add(ballMesh);

  const ballShadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.15, 16),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.38, depthWrite: false })
  );
  ballShadow.rotation.x = -Math.PI / 2;
  ballShadow.position.y = 0.025;
  scene.add(ballShadow);

  const updateGoalNets = (ballX: number, ballY: number, ballZ: number, ballSpeed: number, dt: number) => {
    const springRelax = 1 - Math.exp(-8.5 * dt);
    const maxPush = Math.min(0.28, 0.06 + ballSpeed * 0.015);
    for (const g of goalNetGroups) {
      const localBallX = ballX - g.side * HALF_L;
      const nearThisGoal = Math.abs(localBallX) < GOAL_DEPTH + 1.2 && Math.abs(ballZ) < GOAL_WIDTH / 2 + 1.2 && ballY < GOAL_HEIGHT + 1.0;

      for (const panel of g.panels) {
        const attr = panel.geometry.attributes.position as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        const base = panel.basePos;
        const pin = panel.pinWeight;
        let changed = false;

        for (let i = 0; i < pin.length; i++) {
          const w = pin[i];
          if (w <= 0.001) continue;
          const idx = i * 3;
          let targetX = base[idx];
          let targetY = base[idx + 1];
          let targetZ = base[idx + 2];

          if (nearThisGoal) {
            const dx = base[idx] - localBallX;
            const dy = base[idx + 1] - ballY;
            const dz = base[idx + 2] - ballZ;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq < 0.72) {
              const sideDot = dx * panel.outwardNormal.x + dy * panel.outwardNormal.y + dz * panel.outwardNormal.z;
              const dirSign = sideDot >= 0 ? 1 : -1;
              const push = Math.exp(-distSq * 4.5) * maxPush * w * dirSign;
              targetX += panel.outwardNormal.x * push;
              targetY += panel.outwardNormal.y * push;
              targetZ += panel.outwardNormal.z * push;
            }
          }

          const nx = arr[idx] + (targetX - arr[idx]) * springRelax;
          const ny = arr[idx + 1] + (targetY - arr[idx + 1]) * springRelax;
          const nz = arr[idx + 2] + (targetZ - arr[idx + 2]) * springRelax;
          if (
            Math.abs(nx - arr[idx]) > 1e-4 ||
            Math.abs(ny - arr[idx + 1]) > 1e-4 ||
            Math.abs(nz - arr[idx + 2]) > 1e-4
          ) {
            arr[idx] = nx;
            arr[idx + 1] = ny;
            arr[idx + 2] = nz;
            changed = true;
          }
        }
        if (changed) {
          attr.needsUpdate = true;
        }
      }
    }
  };

  const dispose = () => {
    const textures = new Set<THREE.Texture>([skyTex, turfTex, netTex, ballTex]);
    const collectMaterialTextures = (mat: THREE.Material | undefined) => {
      if (!mat) return;
      const texMat = mat as unknown as Record<string, unknown>;
      for (const key of ['map', 'alphaMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'normalMap', 'aoMap', 'bumpMap']) {
        const val = texMat[key];
        if (val instanceof THREE.Texture) {
          textures.add(val);
        }
      }
    };

    scene.environment?.dispose();
    scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry?.dispose();
        if (Array.isArray(m.material)) {
          m.material.forEach((mat) => {
            collectMaterialTextures(mat);
            mat.dispose();
          });
        } else if (m.material) {
          collectMaterialTextures(m.material);
          m.material.dispose();
        }
      }
    });
    textures.forEach((tex) => tex.dispose());
    renderer.dispose();
    if (renderer.domElement.parentNode === container) {
      container.removeChild(renderer.domElement);
    }
  };

  return { scene, renderer, camera, ballMesh, ballShadow, isSoftwareGl, updateGoalNets, dispose };
}
