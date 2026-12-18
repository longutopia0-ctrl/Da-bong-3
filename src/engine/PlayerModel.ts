import * as THREE from 'three';
import { PlayerEntity, PreferredFoot, RefereeState, TacticalRole, TeamId } from '../types/game';

export interface ArticulatedPlayerRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  torsoPivot: THREE.Group;
  headPivot: THREE.Group;
  leftShoulder: THREE.Group;
  rightShoulder: THREE.Group;
  leftElbow: THREE.Group;
  rightElbow: THREE.Group;
  leftHip: THREE.Group;
  rightHip: THREE.Group;
  leftKnee: THREE.Group;
  rightKnee: THREE.Group;
  shadowDisc: THREE.Mesh;
  footMarkerRing: THREE.Mesh;
  staminaHolder?: THREE.Group;
  staminaBarMesh?: THREE.Mesh;
  staminaUniform?: { value: number };
  legPowerHolder?: THREE.Group;
  legPowerUniform?: { value: number };
  cardIndicator?: THREE.Mesh;
  stridePhase: number;
  smoothedSpeed: number;
}

function createJerseyTexture(
  primaryHex: string,
  stripeHex: string,
  numberStr: string
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = primaryHex;
  ctx.fillRect(0, 0, 256, 256);

  ctx.fillStyle = stripeHex;
  ctx.fillRect(0, 44, 256, 22);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 92px Chakra Petch, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(numberStr, 128, 148);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
  grad.addColorStop(0.65, 'rgba(0, 0, 0, 0.22)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createPlayerRig(opts: {
  team: TeamId | 'referee';
  role: TacticalRole | 'REF';
  number: number;
  preferredFoot: PreferredFoot;
  heightScale?: number;
  sharedShadowTex?: THREE.CanvasTexture;
}): ArticulatedPlayerRig {
  const { team, role, number, preferredFoot, heightScale = 1, sharedShadowTex } = opts;
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const isGK = role === 'GK';
  const isRef = team === 'referee';

  const jerseyColor = isRef
    ? '#facc15'
    : team === 'home'
      ? isGK
        ? '#059669'
        : '#1d4ed8'
      : isGK
        ? '#7c3aed'
        : '#dc2626';

  const stripeColor = isRef
    ? '#111827'
    : team === 'home'
      ? isGK
        ? '#34d399'
        : '#60a5fa'
      : isGK
        ? '#c4b5fd'
        : '#fca5a5';

  const shortsColor = isRef ? 0x111827 : team === 'home' ? 0x0f172a : 0xf8fafc;
  const sockColor = isRef ? 0x111827 : team === 'home' ? 0x1e40af : 0xb91c1c;
  const skinColors = [0xf1c27d, 0xe0ac69, 0xc68642, 0xffdbac, 0x8d5524];
  const skinHex = skinColors[number % skinColors.length];
  const hairColors = [0x1a1a1a, 0x3b2f2f, 0x713f12, 0x111827];
  const hairHex = hairColors[(number + 1) % hairColors.length];

  const jerseyTex = createJerseyTexture(jerseyColor, stripeColor, isRef ? 'R' : String(number));
  const jerseyMat = new THREE.MeshStandardMaterial({
    map: jerseyTex,
    roughness: 0.72,
    metalness: 0.05,
  });
  const shortsMat = new THREE.MeshStandardMaterial({
    color: shortsColor,
    roughness: 0.78,
    metalness: 0.04,
  });
  const skinMat = new THREE.MeshStandardMaterial({
    color: skinHex,
    roughness: 0.62,
    metalness: 0.02,
  });
  const hairMat = new THREE.MeshStandardMaterial({
    color: hairHex,
    roughness: 0.85,
    metalness: 0.04,
  });
  const sockMat = new THREE.MeshStandardMaterial({
    color: sockColor,
    roughness: 0.75,
    metalness: 0.05,
  });
  const bootMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    roughness: 0.35,
    metalness: 0.25,
  });
  const preferredBootMat = new THREE.MeshStandardMaterial({
    color: isRef ? 0x1f2937 : 0xf59e0b,
    roughness: 0.3,
    metalness: 0.35,
  });
  const gloveMat = new THREE.MeshStandardMaterial({
    color: 0xfef08a,
    roughness: 0.45,
    metalness: 0.08,
  });

  // Grounded contact shadow disc (always stays on turf y = 0.025)
  const shadowGeo = new THREE.PlaneGeometry(1.15, 1.15);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: sharedShadowTex ?? createContactShadowTexture(),
    transparent: true,
    depthWrite: false,
    opacity: 0.85,
  });
  const shadowDisc = new THREE.Mesh(shadowGeo, shadowMat);
  shadowDisc.rotation.x = -Math.PI / 2;
  shadowDisc.position.y = 0.025;
  root.add(shadowDisc);

  // Role/team ground ring
  const ringGeo = new THREE.RingGeometry(0.42, 0.5, 24);
  const ringMat = new THREE.MeshBasicMaterial({
    color: isRef ? 0xfacc15 : team === 'home' ? 0x38bdf8 : 0xf87171,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
  });
  const footMarkerRing = new THREE.Mesh(ringGeo, ringMat);
  footMarkerRing.rotation.x = -Math.PI / 2;
  footMarkerRing.position.y = 0.03;
  root.add(footMarkerRing);

  // Small pure-white circular stamina ring under outfield players' feet (drains left -> right, no text/numbers)
  const staminaHolder = new THREE.Group();
  const staminaOuterRadius = 0.305;
  const staminaGeo = new THREE.RingGeometry(0.26, staminaOuterRadius, 40);
  const staminaUniform = { value: 1.0 };
  const staminaMat = new THREE.ShaderMaterial({
    uniforms: {
      uStamina: staminaUniform,
      uRadius: { value: staminaOuterRadius },
    },
    vertexShader: `
      varying vec2 vRingPos;
      void main() {
        vRingPos = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uStamina;
      uniform float uRadius;
      varying vec2 vRingPos;
      void main() {
        float normX = clamp((vRingPos.x + uRadius) / max(0.001, 2.0 * uRadius), 0.0, 1.0);
        if (uStamina <= 0.005 || normX < (1.0 - uStamina)) discard;
        gl_FragColor = vec4(1.0, 1.0, 1.0, 0.92);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const staminaBarMesh = new THREE.Mesh(staminaGeo, staminaMat);
  staminaBarMesh.rotation.x = -Math.PI / 2;
  staminaBarMesh.position.y = 0.032;
  staminaHolder.add(staminaBarMesh);
  staminaHolder.visible = !isGK && !isRef;
  root.add(staminaHolder);

  // Mini 4-color overhead leg-power bar (White, Yellow, Green, Red) — visible ONLY during pass/shoot
  const legPowerHolder = new THREE.Group();
  const legPowerUniform = { value: 0.0 };
  const legPowerGeo = new THREE.PlaneGeometry(0.92, 0.13);
  const legPowerMat = new THREE.ShaderMaterial({
    uniforms: {
      uPower: legPowerUniform,
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uPower;
      varying vec2 vUv;
      void main() {
        // Outer dark border frame
        float bx = step(0.03, vUv.x) * (1.0 - step(0.97, vUv.x));
        float by = step(0.14, vUv.y) * (1.0 - step(0.86, vUv.y));
        if (bx * by < 0.5) {
          gl_FragColor = vec4(0.04, 0.07, 0.14, 0.92);
          return;
        }
        float x = clamp((vUv.x - 0.03) / 0.94, 0.0, 1.0);
        // Subtle 4-tube dividers at 0.25, 0.55, 0.80
        if (abs(x - 0.25) < 0.013 || abs(x - 0.55) < 0.013 || abs(x - 0.80) < 0.013) {
          gl_FragColor = vec4(0.04, 0.07, 0.14, 0.95);
          return;
        }
        vec3 segCol = x < 0.25
          ? vec3(0.97, 0.98, 0.99)   // White (Light)
          : x < 0.55
            ? vec3(0.98, 0.80, 0.08) // Yellow (Medium-Low)
            : x < 0.80
              ? vec3(0.13, 0.77, 0.37) // Green (Medium-High)
              : vec3(0.94, 0.27, 0.27); // Red (Max Power)
        if (x <= clamp(uPower, 0.0, 1.0)) {
          gl_FragColor = vec4(segCol, 0.98);
        } else {
          gl_FragColor = vec4(segCol * 0.18 + vec3(0.05, 0.08, 0.12), 0.72);
        }
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const legPowerMesh = new THREE.Mesh(legPowerGeo, legPowerMat);
  legPowerHolder.add(legPowerMesh);
  legPowerHolder.position.set(0, 2.22 * heightScale, 0);
  legPowerHolder.visible = false;
  root.add(legPowerHolder);

  // Pelvis / Shorts (hip height 0.86 when standing)
  const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.24, 0.26), shortsMat);
  pelvis.position.set(0, 0.86, 0);
  pelvis.castShadow = true;
  bodyGroup.add(pelvis);

  // Torso Pivot
  const torsoPivot = new THREE.Group();
  torsoPivot.position.set(0, 0.96, 0);
  bodyGroup.add(torsoPivot);

  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.56, 0.28), jerseyMat);
  torso.position.set(0, 0.28, 0);
  torso.castShadow = true;
  torsoPivot.add(torso);

  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.08, 12), skinMat);
  collar.position.set(0, 0.58, 0);
  torsoPivot.add(collar);

  // Head Pivot
  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.64, 0);
  torsoPivot.add(headPivot);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 14), skinMat);
  head.position.set(0, 0.14, 0);
  head.castShadow = true;
  headPivot.add(head);

  const hair = new THREE.Mesh(
    new THREE.SphereGeometry(0.166, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58),
    hairMat
  );
  hair.position.set(0, 0.155, -0.015);
  hair.rotation.x = -0.15;
  headPivot.add(hair);

  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.4 });
  const leftEye = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.025, 0.02), eyeMat);
  leftEye.position.set(0.055, 0.15, 0.148);
  const rightEye = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.025, 0.02), eyeMat);
  rightEye.position.set(-0.055, 0.15, 0.148);
  headPivot.add(leftEye, rightEye);

  // Arms
  const buildArm = (side: 1 | -1) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(side * 0.29, 0.5, 0);
    torsoPivot.add(shoulder);

    const sleeve = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.2, 0.15), jerseyMat);
    sleeve.position.set(0, -0.09, 0);
    sleeve.castShadow = true;
    shoulder.add(sleeve);

    const upperArm = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.05, 0.22, 8), skinMat);
    upperArm.position.set(0, -0.16, 0);
    upperArm.castShadow = true;
    shoulder.add(upperArm);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.27, 0);
    shoulder.add(elbow);

    const forearm = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.042, 0.24, 8), skinMat);
    forearm.position.set(0, -0.12, 0);
    forearm.castShadow = true;
    elbow.add(forearm);

    if (isGK) {
      const gloveCuff = new THREE.Mesh(new THREE.BoxGeometry(0.105, 0.045, 0.105), jerseyMat);
      gloveCuff.position.set(0, -0.21, 0);
      elbow.add(gloveCuff);

      const hand = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.115, 0.115), gloveMat);
      hand.position.set(0, -0.27, 0.012);
      hand.castShadow = true;
      elbow.add(hand);

      const thumbGuard = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.055, 0.055), gloveMat);
      thumbGuard.position.set(side * -0.052, -0.26, 0.048);
      elbow.add(thumbGuard);
    } else {
      const hand = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.09, 0.07), skinMat);
      hand.position.set(0, -0.26, 0.01);
      elbow.add(hand);
    }

    return { shoulder, elbow };
  };

  const leftArm = buildArm(1);
  const rightArm = buildArm(-1);

  // Legs (total leg length below hip 0.80: knee at -0.37, boot center at -0.385 with half-height 0.045 => bottom at 0.00!)
  const buildLeg = (side: 1 | -1, isPreferred: boolean) => {
    const hip = new THREE.Group();
    hip.position.set(side * 0.12, 0.8, 0);
    bodyGroup.add(hip);

    const shortLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.085, 0.22, 10), shortsMat);
    shortLeg.position.set(0, -0.1, 0);
    shortLeg.castShadow = true;
    hip.add(shortLeg);

    const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.065, 0.26, 10), skinMat);
    thigh.position.set(0, -0.24, 0);
    thigh.castShadow = true;
    hip.add(thigh);

    const knee = new THREE.Group();
    knee.position.set(0, -0.37, 0);
    hip.add(knee);

    const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.048, 0.34, 10), sockMat);
    shin.position.set(0, -0.17, 0);
    shin.castShadow = true;
    knee.add(shin);

    const boot = new THREE.Mesh(
      new THREE.BoxGeometry(0.11, 0.09, 0.22),
      isPreferred ? preferredBootMat : bootMat
    );
    boot.position.set(0, -0.385, 0.045);
    boot.castShadow = true;
    knee.add(boot);

    return { hip, knee };
  };

  const leftLeg = buildLeg(1, preferredFoot === 'left');
  const rightLeg = buildLeg(-1, preferredFoot === 'right');

  let cardIndicator: THREE.Mesh | undefined;
  if (isRef) {
    cardIndicator = new THREE.Mesh(
      new THREE.BoxGeometry(0.14, 0.2, 0.02),
      new THREE.MeshBasicMaterial({ color: 0xfacc15 })
    );
    cardIndicator.position.set(-0.34, 1.85, 0.12);
    cardIndicator.visible = false;
    bodyGroup.add(cardIndicator);
  }

  bodyGroup.scale.setScalar(heightScale);

  return {
    root,
    bodyGroup,
    torsoPivot,
    headPivot,
    leftShoulder: leftArm.shoulder,
    rightShoulder: rightArm.shoulder,
    leftElbow: leftArm.elbow,
    rightElbow: rightArm.elbow,
    leftHip: leftLeg.hip,
    rightHip: rightLeg.hip,
    leftKnee: leftLeg.knee,
    rightKnee: rightLeg.knee,
    shadowDisc,
    footMarkerRing,
    staminaHolder,
    staminaBarMesh,
    staminaUniform,
    legPowerHolder,
    legPowerUniform,
    cardIndicator,
    stridePhase: Math.random() * Math.PI * 2,
    smoothedSpeed: 0,
  };
}

function wrapAngle(a: number): number {
  if (!Number.isFinite(a)) return 0;
  const twoPi = Math.PI * 2;
  let r = (a + Math.PI) % twoPi;
  if (r < 0) r += twoPi;
  return r - Math.PI;
}

function dampAngle(current: number, target: number, factor: number): number {
  const diff = wrapAngle(target - current);
  return wrapAngle(current + diff * factor);
}

export function updatePlayerRigAnimation(
  rig: ArticulatedPlayerRig,
  entity: PlayerEntity,
  dt: number,
  cameraYaw = 0
) {
  const safeDt = Math.min(Math.max(dt, 0.001), 0.12);
  const speed = Math.hypot(entity.vx, entity.vz);
  rig.smoothedSpeed = THREE.MathUtils.lerp(
    rig.smoothedSpeed,
    speed,
    1 - Math.exp(-8.5 * safeDt)
  );

  const isActionPose =
    entity.animState === 'pass' ||
    entity.animState === 'shoot' ||
    entity.animState === 'header' ||
    entity.animState === 'tackle' ||
    entity.animState === 'slide' ||
    entity.animState.startsWith('gkDive') ||
    entity.animState === 'gkJumpParry' ||
    entity.animState === 'gkLegSave' ||
    entity.animState === 'gkFall' ||
    entity.animState === 'gkThrow' ||
    entity.animState === 'gkPunt';

  const isGKDivePose = entity.animState.startsWith('gkDive') || entity.animState === 'gkJumpParry';
  const lerpT = 1 - Math.exp((isGKDivePose ? -12.5 : isActionPose ? -18 : -12.0) * safeDt);
  // Keep root strictly grounded at y = 0; vertical elevation lives on entity.y only
  rig.root.position.set(entity.x, 0, entity.z);
  rig.root.rotation.y = dampAngle(
    rig.root.rotation.y,
    entity.yaw,
    1 - Math.exp(-9.8 * safeDt)
  );

  if (rig.staminaHolder && rig.staminaUniform) {
    const showStaminaRing = entity.role !== 'GK' && entity.number > 0 && !entity.isEjected;
    rig.staminaHolder.visible = showStaminaRing;
    if (showStaminaRing) {
      rig.staminaHolder.rotation.y = -rig.root.rotation.y;
      rig.staminaUniform.value = THREE.MathUtils.clamp(entity.stamina / 100, 0, 1);
    }
  }

  if (rig.legPowerHolder && rig.legPowerUniform) {
    const legTimer = entity.legPowerTimer ?? 0;
    const legPct = entity.legPowerPct ?? 0;
    const showLegBar = entity.number > 0 && !entity.isEjected && legTimer > 0 && legPct > 0;
    rig.legPowerHolder.visible = showLegBar;
    if (showLegBar) {
      rig.legPowerHolder.position.y = Math.max(0, entity.y) + 2.22 * entity.heightScale;
      rig.legPowerHolder.rotation.y = cameraYaw - rig.root.rotation.y;
      rig.legPowerUniform.value = THREE.MathUtils.clamp(legPct / 100, 0, 1);
    }
  }

  const baseY = Math.max(0, entity.y);

  // Target pose defaults (feet planted flush at ground y = 0)
  let bodyRotX = 0;
  let bodyRotZ = entity.lean;
  let bodyPosY = baseY;
  let torsoX = 0;
  let torsoY = 0;
  let torsoZ = 0;
  let headX = 0;
  let headY = 0;
  let headZ = 0;
  let lHipX = 0;
  let rHipX = 0;
  let lHipZ = 0;
  let rHipZ = 0;
  let lKneeX = 0.04;
  let rKneeX = 0.04;
  let lShoX = 0;
  let rShoX = 0;
  let lShoZ = 0.14;
  let rShoZ = -0.14;
  let lElbX = -0.25;
  let rElbX = -0.25;

  const t = entity.animTime;
  const p =
    entity.actionDuration > 0
      ? Math.min(1, Math.max(0, 1 - entity.actionTimer / entity.actionDuration))
      : 0;

  switch (entity.animState) {
    case 'idle': {
      const breathe = Math.sin(t * 2.1) * 0.022;
      torsoX = 0.04 + breathe;
      lShoZ = 0.12;
      rShoZ = -0.12;
      break;
    }
    case 'gkReady': {
      // Dynamic athletic split-step crouch ready stance with live glove poise
      const microBounce = Math.abs(Math.sin(t * 4.2)) * 0.016;
      const sway = Math.sin(t * 2.1) * 0.045;
      bodyPosY = baseY - 0.10 + microBounce;
      torsoX = 0.28;
      torsoY = sway;
      headX = -0.18;
      lHipX = -0.36;
      rHipX = -0.36;
      lHipZ = 0.19;
      rHipZ = -0.19;
      lKneeX = 0.62;
      rKneeX = 0.62;
      lShoX = -0.64;
      rShoX = -0.64;
      lShoZ = 0.46;
      rShoZ = -0.46;
      lElbX = -0.92 + Math.sin(t * 4.2) * 0.05;
      rElbX = -0.92 + Math.sin(t * 4.2) * 0.05;
      break;
    }
    case 'run':
    case 'sprint':
    case 'dribble': {
      const isSprint = entity.animState === 'sprint';
      const isDribble = entity.animState === 'dribble';
      const moveNorm = Math.min(1, rig.smoothedSpeed / 4.8);
      const freq = 3.6 + rig.smoothedSpeed * 1.18;
      rig.stridePhase = (rig.stridePhase + freq * safeDt) % (Math.PI * 200);
      const cycle = rig.stridePhase;
      const strideAmp =
        (isSprint ? 0.78 : isDribble ? 0.50 : 0.62) * (0.22 + 0.78 * moveNorm);
      const swing = Math.sin(cycle) * strideAmp;

      lHipX = swing;
      rHipX = -swing;
      lKneeX = Math.max(0.06, (-Math.cos(cycle) * 0.65 + 0.28) * (0.25 + 0.75 * moveNorm));
      rKneeX = Math.max(0.06, (Math.cos(cycle) * 0.65 + 0.28) * (0.25 + 0.75 * moveNorm));

      lShoX = -swing * 0.7;
      rShoX = swing * 0.7;
      lElbX = -0.72;
      rElbX = -0.72;

      torsoX = (isSprint ? 0.20 : isDribble ? 0.15 : 0.11) * (0.35 + 0.65 * moveNorm);
      torsoY = Math.cos(cycle) * 0.085 * moveNorm;
      // Realistic vertical stride bob centered around -0.022 (feet stay grounded on turf)
      bodyPosY =
        baseY -
        0.022 * moveNorm +
        Math.abs(Math.sin(cycle)) * (isSprint ? 0.038 : 0.026) * moveNorm;
      break;
    }
    case 'jockey': {
      // CB low-stance defensive jockey: lowered center of gravity, wide athletic knees, facing FW while backpedaling!
      const moveNorm = Math.min(1, rig.smoothedSpeed / 3.4);
      const stepFreq = 3.8 + rig.smoothedSpeed * 1.25;
      rig.stridePhase = (rig.stridePhase + stepFreq * safeDt) % (Math.PI * 200);
      const step = Math.sin(rig.stridePhase) * (0.25 + 0.75 * moveNorm);
      bodyPosY = baseY - 0.11 + Math.abs(step) * 0.02;
      torsoX = 0.28;
      torsoY = step * 0.11;
      lHipX = -0.34 + step * 0.24;
      rHipX = -0.34 - step * 0.24;
      lHipZ = 0.2;
      rHipZ = -0.2;
      lKneeX = 0.66 - step * 0.12;
      rKneeX = 0.66 + step * 0.12;
      lShoX = -0.38;
      rShoX = -0.38;
      lShoZ = 0.56;
      rShoZ = -0.56;
      lElbX = -0.78;
      rElbX = -0.78;
      headX = -0.14; // Eyes locked forward on attacker & ball
      break;
    }
    case 'pass':
    case 'shoot': {
      const isShoot = entity.animState === 'shoot';
      const powerAmp = isShoot ? 1.3 : 0.92;
      let kickAngle = 0;
      if (p < 0.32) {
        kickAngle = (p / 0.32) * 0.82 * powerAmp;
      } else if (p < 0.65) {
        const k = (p - 0.32) / 0.33;
        kickAngle = (0.82 - k * 2.0) * powerAmp;
      } else {
        const k = (p - 0.65) / 0.35;
        kickAngle = (-1.18 + k * 1.05) * powerAmp;
      }

      // Planted support leg lowers CG slightly for balanced hip/foot strike
      bodyPosY = baseY - (isShoot ? 0.055 : 0.03);
      if (entity.activeFoot === 'right') {
        rHipX = kickAngle;
        rKneeX = p < 0.42 ? 0.8 : 0.15;
        lHipX = isShoot ? -0.26 : -0.2;
        lKneeX = isShoot ? 0.36 : 0.28;
        lShoX = -0.55;
        lShoZ = 0.48;
        rShoX = 0.42;
      } else {
        lHipX = kickAngle;
        lKneeX = p < 0.42 ? 0.8 : 0.15;
        rHipX = isShoot ? -0.26 : -0.2;
        rKneeX = isShoot ? 0.36 : 0.28;
        rShoX = -0.55;
        rShoZ = -0.48;
        lShoX = 0.42;
      }
      torsoX = isShoot ? 0.20 : 0.14;
      torsoZ = entity.activeFoot === 'right' ? 0.14 : -0.14;
      break;
    }
    case 'jump': {
      torsoX = -0.1;
      lHipX = -0.4;
      rHipX = -0.3;
      lKneeX = 0.65;
      rKneeX = 0.6;
      lShoX = -1.1;
      rShoX = -1.1;
      lShoZ = 0.35;
      rShoZ = -0.35;
      break;
    }
    case 'header': {
      const snap = p < 0.45 ? -0.42 : 0.52;
      torsoX = snap;
      lShoX = -0.85;
      rShoX = -0.85;
      lShoZ = 0.5;
      rShoZ = -0.5;
      lHipX = 0.2;
      rHipX = 0.2;
      break;
    }
    case 'tackle': {
      // Standing lunge tackle: front foot pokes forward along ground!
      const lunge = Math.sin(Math.min(1, p) * Math.PI);
      bodyPosY = baseY - 0.08 * lunge;
      torsoX = 0.28 * lunge;
      if (entity.activeFoot === 'right') {
        rHipX = -1.05 * lunge;
        rKneeX = 0.12;
        lHipX = 0.42 * lunge;
        lKneeX = 0.55 * lunge;
      } else {
        lHipX = -1.05 * lunge;
        lKneeX = 0.12;
        rHipX = 0.42 * lunge;
        rKneeX = 0.55 * lunge;
      }
      lShoZ = 0.45;
      rShoZ = -0.45;
      break;
    }
    case 'slide': {
      // Ground slide: hip sits on turf (~0.18m) with front leg extended forward on grass
      bodyPosY = 0.16;
      bodyRotX = -1.18;
      torsoX = 0.24;
      rHipX = -0.88;
      rKneeX = 0.06;
      lHipX = 0.18;
      lKneeX = 1.08;
      lShoZ = 0.62;
      rShoZ = -0.62;
      lShoX = 0.35;
      break;
    }
    case 'nutmegged': {
      const wobble = Math.sin(t * 20) * 0.16;
      bodyPosY = baseY - 0.04;
      torsoX = 0.24;
      torsoZ = wobble;
      lHipZ = 0.44;
      rHipZ = -0.44;
      lKneeX = 0.4;
      rKneeX = 0.4;
      lShoZ = 0.8;
      rShoZ = -0.8;
      break;
    }
    case 'gkSpread1v1': {
      // Futsal K-block smother stance: one dropped inside knee + wide extended trail leg + fanned gloves
      bodyPosY = Math.max(0.02, baseY - 0.18);
      torsoX = 0.26;
      torsoZ = 0.08;
      headX = -0.22;
      lHipX = -0.28;
      lHipZ = 0.36;
      lKneeX = 0.92;
      rHipX = -0.12;
      rHipZ = -0.64;
      rKneeX = 0.22;
      lShoZ = 1.18;
      rShoZ = -1.18;
      lShoX = -0.45;
      rShoX = -0.45;
      lElbX = -0.28;
      rElbX = -0.28;
      break;
    }
    case 'gkLegSave': {
      // Quick low split-leg reaction block: drop hips low & sweep blocking leg + balanced arms
      const kickSign = entity.activeFoot === 'left' ? 1 : -1;
      const snap = Math.sin(Math.min(1, p * 1.35) * (Math.PI * 0.5));
      bodyPosY = Math.max(0.04, baseY - 0.16 * snap);
      torsoX = 0.20 * snap;
      torsoZ = -0.24 * kickSign * snap;
      headX = -0.18 * snap;
      if (kickSign > 0) {
        lHipX = -0.22 * snap;
        lHipZ = 0.98 * snap;
        lKneeX = 0.06;
        rHipX = -0.14 * snap;
        rHipZ = -0.34 * snap;
        rKneeX = 0.72 * snap;
      } else {
        rHipX = -0.22 * snap;
        rHipZ = -0.98 * snap;
        rKneeX = 0.06;
        lHipX = -0.14 * snap;
        lHipZ = 0.34 * snap;
        lKneeX = 0.72 * snap;
      }
      lShoZ = 1.05 * snap;
      rShoZ = -1.05 * snap;
      lShoX = -0.45 * snap;
      rShoX = -0.45 * snap;
      lElbX = -0.24;
      rElbX = -0.24;
      break;
    }
    case 'gkDiveLeftLow':
    case 'gkDiveLeftDiagLow':
    case 'gkDiveLeftMid':
    case 'gkDiveLeftDiagHigh':
    case 'gkDiveLeftHigh':
    case 'gkDiveRightLow':
    case 'gkDiveRightDiagLow':
    case 'gkDiveRightMid':
    case 'gkDiveRightDiagHigh':
    case 'gkDiveRightHigh': {
      // 5 distinct Left/Right elevation dives with slower airborne hang & gradual descent:
      // Low (dưới), DiagLow (xéo dưới), Mid (ngang), DiagHigh (xéo trên), High (cao góc A)
      const isLeft = entity.animState.includes('Left');
      const sideSign = isLeft ? -1 : 1; // -Z tilt leans GK to player's Left (+Z/+left screen), +Z tilt leans Right
      const elevTier =
        entity.animState.endsWith('High') && !entity.animState.includes('DiagHigh')
          ? 4
          : entity.animState.includes('DiagHigh')
            ? 3
            : entity.animState.endsWith('Mid')
              ? 2
              : entity.animState.includes('DiagLow')
                ? 1
                : 0;

      const pushPhase = Math.min(1, p / 0.13);
      const flightAlpha =
        p < 0.13
          ? pushPhase * 0.46
          : p < 0.54
            ? 0.46 + 0.54 * Math.sin(((p - 0.13) / 0.41) * (Math.PI * 0.5))
            : p < 0.76
              ? 1.0
              : Math.max(0, 1 - (p - 0.76) / 0.24);
      const airLift = p < 0.54 ? Math.sin((p / 0.54) * Math.PI) : 0;
      const slideRecoil = p >= 0.54 && p < 0.76 ? Math.sin(((p - 0.54) / 0.22) * Math.PI) : 0;
      const standPush = p >= 0.76 ? Math.sin(((p - 0.76) / 0.24) * Math.PI) : 0;
      const defaultTargetY = [0.35, 0.72, 1.12, 1.48, 1.80][elevTier];
      const targetNormY = Math.max(0, Math.min(1, ((entity.gkDiveTargetY ?? defaultTargetY) - 0.25) / 1.65));

      const tiltMag = [1.52, 1.42, 1.48, 1.18, 0.96][elevTier] - (elevTier >= 3 ? targetNormY * 0.14 : targetNormY * 0.18);
      const arcLiftAmp = [0.10, 0.24, 0.54, 0.72, 0.88][elevTier] + targetNormY * 0.24;
      const armReachBase = [-3.04, -2.96, -2.98, -2.92, -3.08][elevTier];

      bodyRotZ = sideSign * tiltMag * flightAlpha;
      bodyRotX = (elevTier >= 3 ? -0.15 : elevTier === 2 ? -0.04 : 0.12) * airLift;
      bodyPosY =
        elevTier === 0
          ? Math.max(0.14, arcLiftAmp * airLift + 0.14 * flightAlpha + 0.04 * slideRecoil)
          : elevTier === 1
            ? Math.max(0.16, arcLiftAmp * airLift + baseY * 0.35 + 0.16 * flightAlpha + 0.04 * slideRecoil)
            : Math.max(0.20, arcLiftAmp * airLift + baseY * 0.45 + 0.18 * (1 - airLift) + 0.04 * slideRecoil);

      torsoX = (elevTier >= 3 ? -0.14 : elevTier === 2 ? 0.04 : 0.24) * flightAlpha + 0.36 * standPush + 0.10 * slideRecoil;
      torsoZ = sideSign * (elevTier >= 3 ? 0.12 : 0.18) * flightAlpha;
      torsoY = -sideSign * (elevTier >= 3 ? 0.16 : 0.24) * flightAlpha;
      headZ = -sideSign * 0.46 * flightAlpha;
      headX = -0.26 * flightAlpha;
      headY = -sideSign * 0.28 * flightAlpha;

      const leadArm = armReachBase * flightAlpha - 0.45 * standPush;
      const trailArm = (armReachBase + 0.20) * flightAlpha - 0.90 * standPush;
      if (isLeft) {
        lShoX = leadArm;
        rShoX = trailArm;
        lShoZ = (elevTier >= 3 ? 0.28 : elevTier === 2 ? 0.20 : 0.14) * flightAlpha + 0.22 * standPush;
        rShoZ = (elevTier >= 3 ? 0.12 : 0.02) * flightAlpha - 0.32 * standPush;
        lElbX = standPush > 0.1 ? -0.45 : slideRecoil > 0.1 ? -0.24 : -0.04;
        rElbX = standPush > 0.1 ? -0.66 : slideRecoil > 0.1 ? -0.28 : -0.04;
        lHipX = (elevTier >= 3 ? -0.18 : 0.05) * flightAlpha - 0.22 * standPush;
        rHipX = (elevTier >= 3 ? 0.12 * (1 - pushPhase) : 0.08 * flightAlpha) - 0.72 * standPush;
        lHipZ = (elevTier >= 3 ? 0.28 : 0.14) * flightAlpha;
        rHipZ = (elevTier >= 3 ? 0.06 : -0.06) * flightAlpha;
        lKneeX = (elevTier >= 3 ? (p < 0.54 ? 0.38 : 0.54) : elevTier === 2 ? 0.16 : p < 0.54 ? 0.08 : 0.24) + 0.48 * standPush;
        rKneeX = (elevTier >= 3 ? (p < 0.54 ? 0.22 : 0.48) : elevTier === 2 ? 0.14 : p < 0.54 ? 0.06 : 0.22) + 0.88 * standPush;
      } else {
        rShoX = leadArm;
        lShoX = trailArm;
        rShoZ = -(elevTier >= 3 ? 0.28 : elevTier === 2 ? 0.20 : 0.14) * flightAlpha - 0.22 * standPush;
        lShoZ = -(elevTier >= 3 ? 0.12 : 0.02) * flightAlpha + 0.32 * standPush;
        lElbX = standPush > 0.1 ? -0.66 : slideRecoil > 0.1 ? -0.28 : -0.04;
        rElbX = standPush > 0.1 ? -0.45 : slideRecoil > 0.1 ? -0.24 : -0.04;
        rHipX = (elevTier >= 3 ? -0.18 : 0.05) * flightAlpha - 0.22 * standPush;
        lHipX = (elevTier >= 3 ? 0.12 * (1 - pushPhase) : 0.08 * flightAlpha) - 0.72 * standPush;
        rHipZ = -(elevTier >= 3 ? 0.28 : 0.14) * flightAlpha;
        lHipZ = -(elevTier >= 3 ? 0.06 : -0.06) * flightAlpha;
        rKneeX = (elevTier >= 3 ? (p < 0.54 ? 0.38 : 0.54) : elevTier === 2 ? 0.16 : p < 0.54 ? 0.08 : 0.24) + 0.48 * standPush;
        lKneeX = (elevTier >= 3 ? (p < 0.54 ? 0.22 : 0.48) : elevTier === 2 ? 0.14 : p < 0.54 ? 0.06 : 0.22) + 0.88 * standPush;
      }
      break;
    }
    case 'gkJumpParry': {
      // Quick dip load (0..0.16) -> arched fingertip tip-over leap (0.16..0.68) -> squat absorb (0.68..1.0)
      const dip = p < 0.16 ? Math.sin((p / 0.16) * Math.PI) : 0;
      const leap = p >= 0.16 && p <= 0.68 ? Math.sin(((p - 0.16) / 0.52) * Math.PI) : 0;
      const landAbsorb = p > 0.68 ? Math.sin(((p - 0.68) / 0.32) * Math.PI) : 0;
      bodyPosY = Math.max(0.02, baseY - 0.10 * dip + 0.38 * leap - 0.11 * landAbsorb);
      torsoX = 0.18 * dip - 0.32 * leap + 0.24 * landAbsorb;
      torsoY = 0.16 * leap;
      headX = -0.52 * leap;
      lHipX = -0.36 * dip - 0.45 * leap - 0.30 * landAbsorb;
      rHipX = -0.36 * dip - 0.16 * leap - 0.30 * landAbsorb;
      lKneeX = 0.58 * dip + 0.78 * leap + 0.68 * landAbsorb;
      rKneeX = 0.58 * dip + 0.32 * leap + 0.68 * landAbsorb;
      lShoX = -3.06 * leap - 0.45 * (1 - leap);
      rShoX = -2.55 * leap - 0.45 * (1 - leap);
      lShoZ = 0.16 + 0.18 * (1 - leap);
      rShoZ = -0.24 - 0.18 * (1 - leap);
      lElbX = -0.06 - 0.45 * dip;
      rElbX = -0.24 - 0.45 * dip;
      break;
    }
    case 'gkFall': {
      // Post-save turf fall after retreating overhead leap -> impact roll + late sit-up recovery
      const st = Math.min(0.65, entity.stumbleTimer);
      const settle = Math.min(1, (0.65 - st) / 0.20);
      const recovery = st < 0.22 ? 1 - st / 0.22 : 0;
      const fallEase = Math.sin(Math.max(0.25, settle) * (Math.PI * 0.5)) * (1 - recovery * 0.55);
      bodyPosY = Math.max(0.18, baseY * 0.42 + 0.19 + 0.08 * recovery);
      bodyRotX = 1.24 * fallEase;
      bodyRotZ = 0.32 * fallEase;
      torsoX = 0.16 + 0.28 * recovery;
      headX = -0.42;
      lHipX = -0.66 - 0.20 * recovery;
      rHipX = -0.48 - 0.15 * recovery;
      lKneeX = 0.92;
      rKneeX = 0.72;
      lShoX = -0.55 - 0.35 * recovery;
      rShoX = -0.72 - 0.35 * recovery;
      lShoZ = 0.78 * (1 - 0.35 * recovery);
      rShoZ = -0.65 * (1 - 0.35 * recovery);
      lElbX = -0.62;
      rElbX = -0.58;
      break;
    }
    case 'gkThrow': {
      // 3-stage sling/overarm throw: coil wind-up (0..0.38) -> whip release (0.38..0.68) -> follow-through
      const wind = p < 0.38 ? p / 0.38 : 1;
      const release = p >= 0.38 ? Math.min(1, (p - 0.38) / 0.30) : 0;
      const settle = p > 0.68 ? (p - 0.68) / 0.32 : 0;
      bodyPosY = baseY - 0.05 * Math.sin(p * Math.PI);
      torsoY = p < 0.38 ? -0.48 * wind : -0.48 + 0.90 * release - 0.32 * settle;
      torsoX = p < 0.38 ? -0.18 * wind : -0.18 + 0.50 * release - 0.20 * settle;
      rShoX = p < 0.38 ? -0.5 - 2.05 * wind : -2.55 + 3.10 * release - 0.45 * settle;
      rElbX = p < 0.38 ? -0.42 : -0.12;
      lShoX = p < 0.38 ? -0.95 * wind : -0.95 + 0.75 * release;
      lShoZ = 0.28;
      lHipX = -0.38 * Math.sin(p * Math.PI);
      rHipX = 0.28 * Math.sin(p * Math.PI);
      lKneeX = 0.38 * Math.sin(p * Math.PI);
      rKneeX = 0.24;
      break;
    }
    case 'gkPunt': {
      // Drop-kick punt: cock & ball drop (0..0.36) -> whip follow-through (0.36..0.72) -> land settle
      const cock = p < 0.36 ? p / 0.36 : 1;
      const strike = p >= 0.36 ? Math.min(1, (p - 0.36) / 0.36) : 0;
      const settle = p > 0.72 ? (p - 0.72) / 0.28 : 0;
      bodyPosY = baseY - 0.04;
      rHipX = p < 0.36 ? 0.78 * cock : 0.78 - 2.40 * strike + 1.25 * settle;
      rKneeX = p < 0.36 ? 0.85 * cock : 0.12;
      lHipX = -0.22;
      lKneeX = 0.34;
      torsoX = p < 0.36 ? -0.12 : -0.24 + 0.16 * settle;
      torsoY = p < 0.36 ? 0.16 * cock : 0.16 - 0.42 * strike + 0.20 * settle;
      torsoZ = 0.18 * strike * (1 - settle);
      lShoX = -0.82 + 0.35 * strike;
      rShoX = -0.42 + 0.85 * strike;
      lShoZ = 0.52;
      rShoZ = -0.44;
      break;
    }
  }

  // Clamp bodyPosY so boots never clip deeply below turf nor float permanently
  bodyPosY = Math.max(-0.14, bodyPosY);

  // Contact shadow shrinks based on real visual height above ground
  const visualAir = Math.max(0, bodyPosY);
  const heightFactor = Math.max(0.45, 1 - visualAir * 0.28);
  rig.shadowDisc.scale.setScalar(heightFactor);

  rig.bodyGroup.position.y = THREE.MathUtils.lerp(rig.bodyGroup.position.y, bodyPosY, lerpT);
  rig.bodyGroup.rotation.x = dampAngle(rig.bodyGroup.rotation.x, bodyRotX, lerpT);
  rig.bodyGroup.rotation.z = dampAngle(rig.bodyGroup.rotation.z, bodyRotZ, lerpT);

  rig.torsoPivot.rotation.x = dampAngle(rig.torsoPivot.rotation.x, torsoX, lerpT);
  rig.torsoPivot.rotation.y = dampAngle(rig.torsoPivot.rotation.y, torsoY, lerpT);
  rig.torsoPivot.rotation.z = dampAngle(rig.torsoPivot.rotation.z, torsoZ, lerpT);

  rig.headPivot.rotation.x = dampAngle(rig.headPivot.rotation.x, headX, lerpT);
  rig.headPivot.rotation.y = dampAngle(rig.headPivot.rotation.y, headY, lerpT);
  rig.headPivot.rotation.z = dampAngle(rig.headPivot.rotation.z, headZ, lerpT);

  rig.leftHip.rotation.x = dampAngle(rig.leftHip.rotation.x, lHipX, lerpT);
  rig.rightHip.rotation.x = dampAngle(rig.rightHip.rotation.x, rHipX, lerpT);
  rig.leftHip.rotation.z = dampAngle(rig.leftHip.rotation.z, lHipZ, lerpT);
  rig.rightHip.rotation.z = dampAngle(rig.rightHip.rotation.z, rHipZ, lerpT);
  rig.leftKnee.rotation.x = dampAngle(rig.leftKnee.rotation.x, lKneeX, lerpT);
  rig.rightKnee.rotation.x = dampAngle(rig.rightKnee.rotation.x, rKneeX, lerpT);

  // Anti-arm-clipping contact tuck when rubbing shoulders with another player
  const contactL = THREE.MathUtils.clamp(entity.armContactLeft ?? 0, 0, 1);
  const contactR = THREE.MathUtils.clamp(entity.armContactRight ?? 0, 0, 1);
  if (!isGKDivePose && entity.animState !== 'gkFall') {
    if (contactL > 0.05) {
      lShoZ = THREE.MathUtils.lerp(lShoZ, 0.06, contactL * 0.85);
      lShoX = THREE.MathUtils.lerp(lShoX, -0.35, contactL * 0.65);
      lElbX = Math.min(lElbX, -1.05 * contactL - 0.35);
    }
    if (contactR > 0.05) {
      rShoZ = THREE.MathUtils.lerp(rShoZ, -0.06, contactR * 0.85);
      rShoX = THREE.MathUtils.lerp(rShoX, -0.35, contactR * 0.65);
      rElbX = Math.min(rElbX, -1.05 * contactR - 0.35);
    }
  }

  rig.leftShoulder.rotation.x = dampAngle(rig.leftShoulder.rotation.x, lShoX, lerpT);
  rig.rightShoulder.rotation.x = dampAngle(rig.rightShoulder.rotation.x, rShoX, lerpT);
  rig.leftShoulder.rotation.z = dampAngle(rig.leftShoulder.rotation.z, lShoZ, lerpT);
  rig.rightShoulder.rotation.z = dampAngle(rig.rightShoulder.rotation.z, rShoZ, lerpT);
  rig.leftElbow.rotation.x = dampAngle(rig.leftElbow.rotation.x, lElbX, lerpT);
  rig.rightElbow.rotation.x = dampAngle(rig.rightElbow.rotation.x, rElbX, lerpT);
}

const _refereeEntityScratch: PlayerEntity = {
  id: 'ref',
  team: 'home',
  role: 'MF',
  number: 0,
  preferredFoot: 'right',
  heightScale: 1,
  x: 0,
  y: 0,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  yaw: 0,
  targetYaw: 0,
  lean: 0,
  animState: 'idle',
  animTime: 0,
  actionTimer: 0,
  actionDuration: 0,
  activeFoot: 'right',
  stamina: 100,
  cooldown: 0,
  headerCooldown: 0,
  diveCooldown: 0,
  stumbleTimer: 0,
  intentX: 0,
  intentZ: 0,
  intentTimer: 0,
  markingTargetId: null,
  visionFovRad: Math.PI * 0.8,
  lastActionLabel: '',
};

export function updateRefereeRigAnimation(
  rig: ArticulatedPlayerRig,
  referee: RefereeState,
  animDt: number,
  isPaused: boolean,
  animTimeSec: number
) {
  const refDx = referee.x - rig.root.position.x;
  const refDz = referee.z - rig.root.position.z;
  const invDt = 1 / Math.max(animDt, 0.001);
  const refVx = isPaused ? 0 : refDx * invDt;
  const refVz = isPaused ? 0 : refDz * invDt;
  const refSpeed = Math.hypot(refVx, refVz);

  _refereeEntityScratch.x = referee.x;
  _refereeEntityScratch.z = referee.z;
  _refereeEntityScratch.vx = refVx;
  _refereeEntityScratch.vz = refVz;
  _refereeEntityScratch.yaw = referee.yaw;
  _refereeEntityScratch.targetYaw = referee.yaw;
  _refereeEntityScratch.animState = refSpeed > 0.6 ? 'run' : 'idle';
  _refereeEntityScratch.animTime = animTimeSec;
  _refereeEntityScratch.intentX = referee.x;
  _refereeEntityScratch.intentZ = referee.z;

  updatePlayerRigAnimation(rig, _refereeEntityScratch, animDt);

  if (rig.cardIndicator) {
    rig.cardIndicator.visible = referee.lastCallType === 'foul' && referee.phase !== 'PLAY';
  }
}
