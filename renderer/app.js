// renderer/app.js — Three.js scene, VRM character, chat UI, voice input, lipsync
// All Groq/VOICEVOX calls go through window.nyra (preload contextBridge)

import * as THREE from 'three';
import { GLTFLoader } from '../node_modules/three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, VRMHumanBoneName } from '@pixiv/three-vrm';
import { marked } from '../node_modules/marked/lib/marked.esm.js';

// ─── Scene setup ─────────────────────────────────────────────────────────────

const canvas = document.getElementById('vrm-canvas');

// ─── DOM cache ───────────────────────────────────────────────────────────────
// Query the DOM once instead of on every state change / message render.
const $ = (id) => document.getElementById(id);
const dom = {
  statusIndicator: $('status-indicator'),
  statusText: $('status-text'),
  btnMic: $('btn-mic'),
  chatHistory: $('chat-history'),
  textInput: $('text-input'),
  btnSend: $('btn-send'),
  btnThinking: $('btn-thinking'),
  thinkingLabel: $('thinking-label'),
  thinkingMenu: $('thinking-menu'),
  btnClose: $('btn-close'),
  btnMinimize: $('btn-minimize'),
};

const renderer = new THREE.WebGLRenderer({
  canvas,
  alpha: true,
  antialias: true,
  // Keep the WebGL context on the integrated GPU path and avoid retaining
  // the drawing buffer after present — both cut VRAM/RAM usage.
  powerPreference: 'default',
  preserveDrawingBuffer: false,
  stencil: false,
  depth: true,
});

renderer.setSize(550, 400);
// Cap the device pixel ratio: a 3x retina framebuffer is 9x the pixels (and
// VRAM) of a 1x one, which is the single biggest cost of the 3D view.
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(30, 550 / 400, 0.1, 20);
camera.position.set(0, 1.25, 2.2);
camera.lookAt(0, 1.2, 0);

const ambientLight = new THREE.AmbientLight(0xffffff, 0.7);
scene.add(ambientLight);

const dirLight = new THREE.DirectionalLight(0xfff0f8, 1.2);
dirLight.position.set(1, 2, 2);
scene.add(dirLight);

// ─── App state ───────────────────────────────────────────────────────────────

let appState = 'idle';
let thinkingStep = null;

// ─── VRM loading ─────────────────────────────────────────────────────────────

let vrm = null;

let boneHips = null;
let boneSpine = null;
let boneChest = null;
let boneUpperChest = null;
let boneNeck = null;
let boneHead = null;
let boneLeftArm = null;
let boneRightArm = null;
let boneLeftLowerArm = null;
let boneRightLowerArm = null;

function cacheBones(vrmObj) {
  const h = vrmObj.humanoid;

  boneHips = h.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  boneSpine = h.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  boneChest = h.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  boneUpperChest = h.getNormalizedBoneNode(VRMHumanBoneName.UpperChest);
  boneNeck = h.getNormalizedBoneNode(VRMHumanBoneName.Neck);
  boneHead = h.getNormalizedBoneNode(VRMHumanBoneName.Head);
  boneLeftArm = h.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);
  boneRightArm = h.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
  boneLeftLowerArm = h.getNormalizedBoneNode(VRMHumanBoneName.LeftLowerArm);
  boneRightLowerArm = h.getNormalizedBoneNode(VRMHumanBoneName.RightLowerArm);
}

const gazeTarget = new THREE.Object3D();
scene.add(gazeTarget);

let hasLookAt = false;
let hasLookExpressions = false;

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));

loader.load(
  '../anime.vrm',
  (gltf) => {
    vrm = gltf.userData.vrm;

    // Standard VRM optimization: drop vertices that no face references. This
    // shrinks the morph-target textures and per-mesh buffers, which is a large
    // VRAM/RAM win on models that ship redundant vertices.
    try {
      VRMUtils.removeUnnecessaryVertices(vrm.scene);
    } catch (err) {
      console.warn('[VRM] removeUnnecessaryVertices skipped:', err.message);
    }

    VRMUtils.rotateVRM0(vrm);
    vrm.scene.scale.setScalar(1.2);
    scene.add(vrm.scene);

    cacheBones(vrm);

    const lookAt = vrm.lookAt;

    if (lookAt && typeof lookAt.target === 'object') {
      lookAt.target = gazeTarget;
      hasLookAt = true;

      if ('autoUpdate' in lookAt) {
        lookAt.autoUpdate = false;
      }
    }

    detectLookExpressions(vrm);
    detectEars(vrm);

    console.log(
      `[VRM] Model loaded (lookAt=${hasLookAt}, lookExpressions=${hasLookExpressions}):`,
      vrm,
    );
  },
  (progress) => {
    const pct = (
      (progress.loaded / (progress.total || 1)) * 100
    ).toFixed(0);

    console.log(`[VRM] Loading… ${pct}%`);
  },
  (err) => console.error('[VRM] Failed to load model:', err),
);

// ─── Idle animation: eye blinking ────────────────────────────────────────────
// Blink is driven by the main animation loop (time-based) instead of a chain
// of setTimeout()s — no timers created per blink, no drift, and it pauses
// automatically when the window is hidden (background throttling).

let blinkPhase = -1; // -1 = idle, else seconds since blink started
let nextBlinkAt = 3.0;

function updateBlink(elapsed, delta) {
  const exp = vrm?.expressionManager;
  if (!exp) return;

  if (blinkPhase < 0) {
    if (elapsed >= nextBlinkAt) {
      blinkPhase = 0;
    } else {
      return;
    }
  }

  blinkPhase += delta;

  if (blinkPhase < 0.09) {
    exp.setValue('blink', 1);
  } else if (blinkPhase < 0.16) {
    exp.setValue('blink', 0.4);
  } else {
    exp.setValue('blink', 0);
    blinkPhase = -1;
    nextBlinkAt = elapsed + 3.0 + Math.random() * 1.5;
  }
}

// ─── Cat ear twitch: telinga kucing bergerak setiap beberapa detik ──────────

let earNodes = [];
let earExpressionName = null;

function detectEars(vrmObj) {
  earNodes = [];
  earExpressionName = null;

  if (!vrmObj) return;

  // 1) Jika model punya expression telinga (VRM custom), pakai itu.
  const exp = vrmObj.expressionManager;

  if (exp && typeof exp.getExpression === 'function') {
    try {
      const names = (exp.expressions || [])
        .map((e) => e.expressionName)
        .filter(Boolean);

      const earExpName = names.find((name) => /ear/i.test(name));

      if (earExpName && exp.getExpression(earExpName) != null) {
        earExpressionName = earExpName;
      }
    } catch {
      earExpressionName = null;
    }
  }

  // 2) Jika tidak ada expression, cari bone/mesh telinga berdasarkan nama.
  if (!earExpressionName) {
    vrmObj.scene.traverse((obj) => {
      if (obj.name && /ear/i.test(obj.name)) {
        earNodes.push(obj);
      }
    });
  }

  console.log(
    `[Ears] Twitch mode: ${earExpressionName ? `expression "${earExpressionName}"` : earNodes.length ? `${earNodes.length} node(s): ${earNodes.map((n) => n.name).join(', ')}` : 'none found'}`,
  );
}

// ── Ear twitch berbasis frame: selalu berjalan di semua state ──

let earTwitch = null;           // twitch yang sedang berjalan
let nextEarTwitchAt = 2.0;      // detik ke-berapa twitch berikutnya (elapsed)

const EAR_TWITCH_MIN_DELAY = 3.5;   // jeda minimal antar twitch (detik)
const EAR_TWITCH_MAX_DELAY = 8.0;   // jeda maksimal antar twitch (detik)
const EAR_TWITCH_DURATION = 0.52;   // durasi satu twitch (detik)

function startEarTwitch(elapsed) {
  // Mode expression: pulse telinga via blendshape.
  if (earExpressionName && vrm?.expressionManager) {
    earTwitch = { mode: 'expression', start: elapsed };
    return;
  }

  // Mode node: pilih SATU telinga acak (kucing menggerakkan satu telinga).
  if (!earNodes.length) return;

  const node =
    earNodes.length > 1
      ? earNodes[Math.floor(Math.random() * earNodes.length)]
      : earNodes[0];

  earTwitch = {
    mode: 'node',
    start: elapsed,
    node,
    baseRot: node.rotation.clone(),
  };
}

function updateEarTwitch(elapsed) {
  // Belum waktunya twitch berikutnya.
  if (!earTwitch && elapsed < nextEarTwitchAt) return;

  // Mulai twitch baru.
  if (!earTwitch) {
    startEarTwitch(elapsed);
    if (!earTwitch) return;
  }

  const t = (elapsed - earTwitch.start) / EAR_TWITCH_DURATION;

  // Twitch selesai → pulihkan & jadwalkan berikutnya.
  if (t >= 1) {
    if (earTwitch.mode === 'expression') {
      vrm?.expressionManager?.setValue(earExpressionName, 0);
    } else if (earTwitch.node) {
      earTwitch.node.rotation.copy(earTwitch.baseRot);
    }

    earTwitch = null;
    nextEarTwitchAt =
      elapsed + EAR_TWITCH_MIN_DELAY +
      Math.random() * (EAR_TWITCH_MAX_DELAY - EAR_TWITCH_MIN_DELAY);

    return;
  }

  // Envelope sin² → mulai & berakhir mulus di 0.
  const envelope = Math.sin(t * Math.PI) ** 2;
  // Dua getaran cepat seperti telinga kucing yang berkedip.
  const wiggle = Math.sin(t * Math.PI * 5);

  if (earTwitch.mode === 'expression') {
    vrm?.expressionManager?.setValue(
      earExpressionName,
      wiggle * envelope,
    );
  } else if (earTwitch.node) {
    earTwitch.node.rotation.x =
      earTwitch.baseRot.x + wiggle * 0.14 * envelope;
    earTwitch.node.rotation.z =
      earTwitch.baseRot.z + wiggle * 0.1 * envelope;
  }
}

// Blink scheduling is handled inside the animation loop (updateBlink).

// ─── Gesture poses ───────────────────────────────────────────────────────────

const GESTURE_POSES = {
  idle: {
    leftArm: { x: 0.15, y: 0, z: -1.1 },
    rightArm: { x: 0.15, y: 0, z: 1.1 },
    leftLowerArm: { x: 0, y: 0, z: -0.3 },
    rightLowerArm: { x: 0, y: 0, z: 0.3 },
  },

  natural: {
    leftArm: { x: 0.10, y: 0.03, z: -1.05 },
    rightArm: { x: 0.13, y: -0.02, z: 1.08 },
    leftLowerArm: { x: 0.05, y: 0.02, z: -0.25 },
    rightLowerArm: { x: 0.02, y: -0.01, z: 0.27 },
  },

  handsOnHip: {
    leftArm: { x: 0.35, y: 0.15, z: -0.75 },
    rightArm: { x: 0.32, y: -0.18, z: 0.78 },
    leftLowerArm: { x: 0.1, y: 0.35, z: -1.05 },
    rightLowerArm: { x: 0.08, y: -0.4, z: 1.1 },
  },

  touchHair: {
    leftArm: { x: 0.12, y: 0, z: -1.0 },
    rightArm: { x: 0.95, y: -0.25, z: 0.55 },
    leftLowerArm: { x: 0, y: 0.05, z: -0.35 },
    rightLowerArm: { x: 0.15, y: -0.55, z: 1.25 },
  },

  scratchHead: {
    leftArm: { x: 0.12, y: 0, z: -1.0 },
    rightArm: { x: 1.05, y: -0.3, z: 0.45 },
    leftLowerArm: { x: 0, y: 0.05, z: -0.35 },
    rightLowerArm: { x: 0.35, y: -0.6, z: 1.35 },
  },

  idleS: [
    {
      leftArm: { x: 0.18, y: 0.06, z: -1.02 },
      rightArm: { x: 0.12, y: -0.05, z: 1.12 },
      leftLowerArm: { x: 0.04, y: 0.02, z: -0.38 },
      rightLowerArm: { x: -0.02, y: -0.02, z: 0.32 },
    },
    {
      leftArm: { x: 0.16, y: 0.03, z: -1.06 },
      rightArm: { x: 0.10, y: -0.02, z: 1.09 },
      leftLowerArm: { x: 0.07, y: 0.01, z: -0.34 },
      rightLowerArm: { x: 0.01, y: -0.01, z: 0.35 },
    },
    {
      leftArm: { x: 0.20, y: 0.01, z: -0.98 },
      rightArm: { x: 0.14, y: -0.06, z: 1.14 },
      leftLowerArm: { x: 0.02, y: 0.03, z: -0.41 },
      rightLowerArm: { x: -0.04, y: -0.02, z: 0.29 },
    },
    {
      leftArm: { x: 0.17, y: 0.05, z: -1.04 },
      rightArm: { x: 0.11, y: -0.03, z: 1.10 },
      leftLowerArm: { x: 0.05, y: 0.01, z: -0.36 },
      rightLowerArm: { x: 0.00, y: -0.02, z: 0.33 },
    },
  ],
};

const ENABLE_SPEAKING_GESTURES = true;

let currentGesture = 'idle';
let gestureBlend = 0;
let gestureInterval = null;

let idlePoseIndex = 0;
let idleVariationTimer = null;

function startIdleVariation() {
  if (idleVariationTimer) return;

  idleVariationTimer = setInterval(() => {
    idlePoseIndex = (idlePoseIndex + 1) % GESTURE_POSES.idleS.length;
  }, 5000);
}

function stopIdleVariation() {
  if (idleVariationTimer) {
    clearInterval(idleVariationTimer);
    idleVariationTimer = null;
  }
}

function setGesture(gestureName) {
  if (!GESTURE_POSES[gestureName]) return;

  currentGesture = gestureName;
  gestureBlend = 0;
}

// ─── Contextual gestures: driven by speech content, not randomness ──────────
//
// Gesture selection reads the actual sentence Nyra is about to say:
//   agreement   → nod (mengangguk)
//   disagreement→ head shake (menggeleng)
//   else        → subtle posture shifts only (natural/idle)

function planContextualGestures(text) {
  if (!text) return;

  // Tidak ada konteks khusus → postur halus, bukan gerakan acak.
  setGesture('natural');
}

function scheduleSubtleShift() {
  if (gestureInterval) {
    clearInterval(gestureInterval);
  }

  gestureInterval = setInterval(() => {
    if (appState !== 'speaking') return;

    // Hanya ganti antara postur natural dan idle saat masih bicara panjang.
    const next = currentGesture === 'natural' ? 'idle' : 'natural';

    setGesture(next);
  }, 4500);
}

function startSpeakingGestures(text = null) {
  if (!ENABLE_SPEAKING_GESTURES) return;

  stopIdleVariation();

  if (gestureInterval) {
    clearInterval(gestureInterval);
    gestureInterval = null;
  }

  // Pilih gesture dari isi pembicaraan, bukan acak.
  planContextualGestures(text);

  scheduleSubtleShift();
}

function stopSpeakingGestures() {
  if (gestureInterval) {
    clearInterval(gestureInterval);
    gestureInterval = null;
  }

  setGesture('idleS');
  startIdleVariation();
}

function applyGesturePose(poseName, lerpFactor = 0.08) {
  let pose = GESTURE_POSES[poseName];

  if (!pose) return;

  if (Array.isArray(pose)) {
    pose = pose[idlePoseIndex % pose.length];
  }

  gestureBlend = Math.min(1, gestureBlend + lerpFactor);

  const transitionFactor = THREE.MathUtils.lerp(
    lerpFactor * 0.5,
    lerpFactor,
    gestureBlend,
  );

  // Blend directly from the pose objects — no per-frame spread clones and no
  // closure allocation (this runs 60x/second in the render loop).
  blendBoneRotation(boneLeftArm, pose.leftArm, transitionFactor);
  blendBoneRotation(boneRightArm, pose.rightArm, transitionFactor);
  blendBoneRotation(boneLeftLowerArm, pose.leftLowerArm, transitionFactor);
  blendBoneRotation(boneRightLowerArm, pose.rightLowerArm, transitionFactor);
}

function blendBoneRotation(bone, rotation, factor) {
  if (!bone) return;

  bone.rotation.x = THREE.MathUtils.lerp(bone.rotation.x, rotation.x, factor);
  bone.rotation.y = THREE.MathUtils.lerp(bone.rotation.y, rotation.y, factor);
  bone.rotation.z = THREE.MathUtils.lerp(bone.rotation.z, rotation.z, factor);
}

// ─── Head actions: nod & shake ───────────────────────────────────────────────

let headAction = null;
const HEAD_ACTION_DURATION = 1200;

function startHeadAction(type) {
  if (type !== 'nod' && type !== 'shake') return;

  headAction = {
    type,
    start: performance.now(),
    duration: HEAD_ACTION_DURATION,
  };
}

function headActionCurve(t) {
  return Math.sin(t * Math.PI) ** 1.4;
}

function updateHeadAction() {
  if (!headAction) return { x: 0, y: 0 };

  const t =
    (performance.now() - headAction.start) /
    headAction.duration;

  if (t >= 1) {
    headAction = null;
    return { x: 0, y: 0 };
  }

  const cycle = Math.sin(t * Math.PI * 4);
  const amp = headActionCurve(t);

  if (headAction.type === 'nod') {
    return { x: cycle * 0.22 * amp, y: 0 };
  }

  return { x: 0, y: cycle * 0.3 * amp };
}

const NOD_WORDS =
  /(うん|はい|そうだよ|そうそう|いいよ|もちろん|もちろん!|当然|わかった|了解|賛成|トップ|バッチリ|その通り|本当に|ほんとに|すごい|えらい|大丈夫|だいじょうぶ)/;

const NOD_WORDS_ID_EN =
  /(^|[\s,.!?'"])(iya|iya+|yoi|yap|yups|betul|benar|setuju|boleh|silakan|mantap|bagus|keren|ok|oke|okeh|okey|sip|siap|baik|tentu|pasti|jelas|banget|yes|yeah|sure|of\s+course|right|exactly|correct|great|nice|awesome|agreed)(?=$|[\s,.!?'"])/i;

const SHAKE_WORDS =
  /(ううん|うううん|いや|だめ|ダメ|違う|ちがう|無理|むり|できない|ちょっと違う|断る|拒否|やだ|嫌だ)/;

const SHAKE_WORDS_ID_EN =
  /(^|[\s,.!?'"])(nggak|ngga|gak|ga|nggak\s+boleh|tidak|tak\s+bisa|gak\s+bisa|gak\s+mau|jangan|gak\s+usah|tidak\s+setuju|belum|salah|keliru|no|nope|never|wrong|can't|cannot|don't)(?=$|[\s,.!?'"])/i;

function detectHeadAction(text) {
  if (!text) return null;
  if (
    SHAKE_WORDS.test(text) ||
    SHAKE_WORDS_ID_EN.test(text)
  ) {
    return 'shake';
  }

  if (
    NOD_WORDS.test(text) ||
    NOD_WORDS_ID_EN.test(text)
  ) {
    return 'nod';
  }

  return null;
}

// ─── State reactions ─────────────────────────────────────────────────────────

const STATE_REACTIONS = {
  listening: { lean: 0.06, headTiltZ: 0.05, headUp: 0.0 },
  thinking: { lean: 0.0, headTiltZ: 0.08, headUp: 0.10 },
  speaking: { lean: 0.0, headTiltZ: 0.0, headUp: 0.0 },
  idle: { lean: 0.0, headTiltZ: 0.0, headUp: 0.0 },
};

const stateReaction = {
  lean: 0,
  headTiltZ: 0,
  headUp: 0,
};

// ─── Eye tracking ────────────────────────────────────────────────────────────

const chatPanelEl = dom.chatHistory;
const _gazePos = new THREE.Vector3();
const _gazeDir = new THREE.Vector3();
const _gazeFallback = new THREE.Vector3();

// getBoundingClientRect() forces a synchronous layout. During speaking this
// was called every frame; neither the canvas nor the chat panel moves, so
// cache them briefly.
let _chatRect = null;
let _canvasRect = null;
let _rectsAt = -Infinity;
const RECT_TTL_MS = 250;

function gazePosFromElement(el, out, depth = 1.2) {
  if (!el) {
    return out
      .copy(camera.position)
      .add(_gazeFallback.set(0, 0, -depth));
  }

  const now = performance.now();
  if (!_chatRect || !_canvasRect || now - _rectsAt > RECT_TTL_MS) {
    _chatRect = el.getBoundingClientRect();
    _canvasRect = canvas.getBoundingClientRect();
    _rectsAt = now;
  }
  const cr = _canvasRect;
  const r = _chatRect;

  const nx =
    (((r.left + r.width / 2) - cr.left) / cr.width) * 2 - 1;

  const ny =
    -(((r.top + r.height / 2) - cr.top) / cr.height) * 2 + 1;

  _gazeDir
    .set(nx, ny, 0.5)
    .unproject(camera)
    .sub(camera.position)
    .normalize();

  return out
    .copy(camera.position)
    .addScaledVector(_gazeDir, depth);
}

function updateGaze(elapsed, delta) {
  let desired;

  switch (appState) {
    case 'listening':
      desired = _gazePos.copy(camera.position);
      break;

    case 'thinking':
      desired = _gazePos.set(
        Math.sin(elapsed * 0.3) * 1.0,
        1.6,
        1.0,
      );
      break;

    case 'speaking': {
      const readingPanel = (elapsed % 6) < 4.2;

      desired = readingPanel
        ? gazePosFromElement(chatPanelEl, _gazePos)
        : _gazePos.copy(camera.position);

      break;
    }

    default:
      desired = _gazePos.set(0, 1.35, 4);
      break;
  }

  gazeTarget.position.lerp(
    desired,
    Math.min(1, delta * 4),
  );

  if (!hasLookAt && hasLookExpressions && vrm?.expressionManager) {
    if (appState === 'thinking') {
      vrm.expressionManager.setValue('lookUp', 0.35);

      vrm.expressionManager.setValue(
        'lookLeft',
        0.2 * (Math.sin(elapsed * 0.3) >= 0 ? 1 : -1),
      );
    } else {
      vrm.expressionManager.setValue('lookUp', 0);
      vrm.expressionManager.setValue('lookLeft', 0);
    }
  }
}

function detectLookExpressions(vrmObj) {
  const exp = vrmObj?.expressionManager;

  if (!exp || typeof exp.getExpression !== 'function') return;

  try {
    hasLookExpressions =
      exp.getExpression('lookUp') != null &&
      exp.getExpression('lookLeft') != null;
  } catch {
    hasLookExpressions = false;
  }
}

// ─── State management ─────────────────────────────────────────────────────────

function setThinkingStep(label = null) {
  thinkingStep = label;

  if (appState === 'thinking' && dom.statusText) {
    dom.statusText.textContent = label || 'berpikir…';
  }
}

function setState(state) {
  appState = state;

  const indicator = dom.statusIndicator;
  const statusText = dom.statusText;
  const btnMic = dom.btnMic;

  switch (state) {
    case 'listening':
      indicator?.classList.remove('hidden');

      if (statusText) {
        statusText.textContent = '🎙 mendengarkan…';
      }

      btnMic?.classList.toggle('recording', autoListeningEnabled);
      break;

    case 'thinking':
      indicator?.classList.remove('hidden');

      if (statusText) {
        statusText.textContent = thinkingStep || 'berpikir…';
      }

      btnMic?.classList.remove('recording');
      break;

    case 'speaking':
      indicator?.classList.remove('hidden');

      if (statusText) {
        statusText.textContent = 'berbicara…';
      }

      break;

    default:
      indicator?.classList.add('hidden');
      btnMic?.classList.remove('recording');
      stopSpeakingGestures();
      break;
  }
}

// ─── Chat history ─────────────────────────────────────────────────────────────

const MAX_HISTORY = 12;
// Cap visible chat bubbles; older ones are removed from the DOM (the capped
// conversationHistory array already limits what is sent to the LLM). The cap
// is higher now because each Claude Code tool call renders a trace bubble.
const MAX_CHAT_BUBBLES = 300;

// Hoisted so markdown rendering and sanitization don't rebuild regexes/options
// for every message.
const MARKED_OPTIONS = { gfm: true, breaks: true };
const ON_ATTR_RE = /^on/i;
const JS_URL_RE = /^\s*javascript:/i;
const conversationHistory = [];

function parseTranslation(text) {
  if (!text || typeof text !== 'string') {
    return { mainText: '', translation: null };
  }

  const match = text.match(
    /^(.*?)(?:\r?\n\s*Terjemahan\s*:\s*(.+))$/is,
  );

  if (!match) {
    return { mainText: text.trim(), translation: null };
  }

  const mainText = (match[1] || '').trim();
  const translation = (match[2] || '').trim();

  return {
    mainText: mainText || text.trim(),
    translation: translation || null,
  };
}

function addMessage(role, text, translation = null) {
  const parsed = parseTranslation(text);
  const mainText = parsed.mainText;
  const displayedTranslation = translation || parsed.translation;

  conversationHistory.push({ role, content: mainText });

  if (conversationHistory.length > MAX_HISTORY) {
    conversationHistory.shift();
  }

  const history = dom.chatHistory;
  const bubble = document.createElement('div');

  bubble.className = `msg ${role}`;

  const mainLine = document.createElement('div');
  mainLine.className = 'msg-main';

  if (role === 'assistant') {
    mainLine.classList.add('markdown');
    const template = document.createElement('template');
    template.innerHTML = marked.parse(mainText, MARKED_OPTIONS);

    // Sanitize rendered HTML before placing it in the Electron page.
    template.content.querySelectorAll('script, style, iframe, object, embed').forEach((node) => node.remove());
    // Iterate attributes without spreading to a new array on every node.
    template.content.querySelectorAll('*').forEach((node) => {
      const attrs = node.attributes;
      for (let i = attrs.length - 1; i >= 0; i--) {
        const attr = attrs[i];
        if (ON_ATTR_RE.test(attr.name)) node.removeAttribute(attr.name);
        else if (
          (attr.name === 'href' || attr.name === 'src') &&
          JS_URL_RE.test(attr.value)
        ) {
          node.removeAttribute(attr.name);
        }
      }
    });
    mainLine.appendChild(template.content);
  } else {
    mainLine.textContent = mainText;
  }

  bubble.appendChild(mainLine);

  if (displayedTranslation) {
    const translationLine = document.createElement('div');

    translationLine.className = 'msg-translation';
    translationLine.textContent = `Terjemahan: ${displayedTranslation}`;

    bubble.appendChild(translationLine);
  }

  const anchor = getProgressAnchorEl(history);
  if (anchor) {
    history.insertBefore(bubble, anchor);
  } else {
    history.appendChild(bubble);
  }

  // Trim old bubbles so the chat DOM doesn't grow without bound over a long
  // session (every node kept is retained memory + layout cost).
  trimChatBubbles();

  history.scrollTop = history.scrollHeight;
}

// Remove the oldest bubbles while preserving the live progress/usage/approval
// anchors and any bubble currently being streamed into.
function trimChatBubbles() {
  const history = dom.chatHistory;
  while (history.childElementCount > MAX_CHAT_BUBBLES) {
    const first = history.firstElementChild;
    if (
      !first ||
      first === progressBubbleEl ||
      first === tokenUsageBubbleEl ||
      first === approvalBubbleEl ||
      first === liveTextEl ||
      first === liveThinkingEl
    ) {
      break;
    }
    first.remove();
  }
}

// ─── Claude Code trace bubbles ───────────────────────────────────────────────
// Tool calls, tool output, thinking blocks and system frames are rendered as
// compact trace bubbles so the chat shows exactly what Claude Code is doing.

const toolNameByUseId = new Map();
const MAX_TOOL_TRACE_CHARS = 20000;

// Live streaming state (declared here so trimChatBubbles, defined above, can
// reference them without hitting the temporal dead zone during module init).
let liveTextEl = null;
let liveTextBuffer = '';
let liveTextRaf = null;
let liveThinkingEl = null;
let liveThinkingBuffer = '';
let liveThinkingRaf = null;
// Text/thinking promoted from a live bubble, so the matching full-block event
// can be recognized and skipped instead of rendering the same block twice.
let lastStreamedText = null;
let lastStreamedThinking = null;

function truncateTrace(text, max = MAX_TOOL_TRACE_CHARS) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} karakter dipotong)`;
}

function addTraceBubble(kind, title, body = '', { isError = false } = {}) {
  const history = dom.chatHistory;
  if (!history) return null;

  // A live thinking bubble that is still open when any new trace bubble arrives
  // is closed in place so its streamed text is kept, not lost. The live text
  // bubble is left alone: its own full-message event finalizes it, and the
  // stream protocol never interleaves text deltas with a tool block.
  closeLiveThinking();

  const bubble = document.createElement('div');
  bubble.className = `msg trace trace-${kind || 'info'}${isError ? ' trace-error' : ''}`;

  const header = document.createElement('div');
  header.className = 'trace-header';
  header.textContent = title;
  bubble.appendChild(header);

  if (body) {
    const pre = document.createElement('pre');
    pre.className = 'trace-body';
    pre.textContent = truncateTrace(body);
    bubble.appendChild(pre);
  }

  const anchor = getProgressAnchorEl(history);
  if (anchor) history.insertBefore(bubble, anchor);
  else history.appendChild(bubble);

  trimChatBubbles();
  history.scrollTop = history.scrollHeight;
  return bubble;
}

function formatTraceInput(input, preview) {
  if (preview) return preview;
  if (!input) return '';
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function formatSystemTrace(data = {}) {
  switch (data.subtype) {
    case 'init': {
      const tools = Array.isArray(data.tools) && data.tools.length
        ? `\nTools: ${data.tools.join(', ')}`
        : '';
      const mcp = Array.isArray(data.mcpServers) && data.mcpServers.length
        ? `\nMCP: ${data.mcpServers.map((s) => `${s.name} (${s.status})`).join(', ')}`
        : '';
      return `model: ${data.model || '?'} · mode: ${data.permissionMode || '?'} · v${data.claudeCodeVersion || '?'}${tools}${mcp}`;
    }
    case 'status':
      if (data.status) return `status: ${data.status}`;
      if (data.compactResult) {
        return `compaction ${data.compactResult}${data.compactError ? `: ${data.compactError}` : ''}`;
      }
      return 'status update';
    case 'api_retry':
      return `retry ${data.attempt ?? '?'}/${data.maxRetries ?? '?'} in ${data.retryDelayMs ?? '?'}ms` +
        `${data.errorStatus ? ` (HTTP ${data.errorStatus})` : ''}${data.error ? ` — ${data.error}` : ''}`;
    case 'hook_started':
      return `${data.hookEvent || 'hook'}: ${data.hookName || ''}`;
    case 'hook_progress':
    case 'hook_response':
      return [
        `${data.hookEvent || 'hook'}: ${data.hookName || ''}${data.outcome ? ` → ${data.outcome}` : ''}`,
        data.output || '',
        data.stderr ? `stderr: ${data.stderr}` : '',
      ].filter(Boolean).join('\n');
    case 'compact_boundary':
      return `compaction (${data.trigger || 'auto'}): ${data.preTokens ?? '?'} → ${data.postTokens ?? '?'} tokens` +
        (data.durationMs ? ` in ${data.durationMs}ms` : '');
    case 'informational':
    case 'local_command_output':
      return data.content || '';
    case 'notification':
      return data.text || '';
    case 'permission_denied':
      return `${data.toolName || 'tool'} ditolak: ${data.message || data.decisionReason || ''}`;
    case 'task_started':
      return `${data.subagentType || data.taskType || 'task'}: ${data.description || ''}`;
    case 'task_progress':
      return `${data.description || 'task'}${data.summary ? ` — ${data.summary}` : ''}` +
        (data.lastToolName ? `\nlast tool: ${data.lastToolName}` : '');
    case 'task_notification':
      return `task ${data.status || ''}${data.summary ? `: ${data.summary}` : ''}`;
    case 'session_state_changed':
      return `session: ${data.state || '?'}`;
    case 'model_refusal_fallback':
      return `${data.originalModel || '?'} → ${data.fallbackModel || '?'}${data.explanation ? `\n${data.explanation}` : ''}`;
    case 'model_refusal_no_fallback':
      return data.content || `${data.originalModel || 'model'} refused`;
    case 'session_writes_lost':
      return `penulisan gagal (${data.errorCode || '?'}): ${(data.lost || []).join(', ')}`;
    default:
      return data.subtype || 'system event';
  }
}

function traceTitleForSystem(data = {}) {
  switch (data.subtype) {
    case 'init': return '⚙ Claude Code siap';
    case 'status': return `⚙ Status${data.status ? `: ${data.status}` : ''}`;
    case 'api_retry': return '⟳ API retry';
    case 'hook_started': return '🪝 Hook mulai';
    case 'hook_progress': return '🪝 Hook berjalan';
    case 'hook_response': return '🪝 Hook selesai';
    case 'compact_boundary': return '🗜 Compaction';
    case 'informational': return 'ℹ Info';
    case 'local_command_output': return '⌘ Command output';
    case 'notification': return '🔔 Notifikasi';
    case 'permission_denied': return '⛔ Izin ditolak';
    case 'task_started': return '🧩 Subagent mulai';
    case 'task_progress': return '🧩 Subagent progress';
    case 'task_notification': return '🧩 Subagent selesai';
    case 'session_state_changed': return '⚙ Session state';
    case 'model_refusal_fallback': return '↪ Model fallback';
    case 'model_refusal_no_fallback': return '⛔ Model menolak';
    case 'session_writes_lost': return '⚠ Penyimpanan gagal';
    default: return `⚙ ${data.subtype || 'system'}`;
  }
}

function toolOperationLabel(input = {}) {
  const value =
    input.command || input.file_path || input.path || input.notebook_path ||
    input.query || input.pattern || input.glob || input.url ||
    input.description || input.prompt || input.target || '';
  return String(value).replace(/\s+/g, ' ').slice(0, 160);
}

// Prefix a trace title when the event came from a subagent (Task tool).
function subagentPrefix(data = {}) {
  if (!data || (!data.parentToolUseId && !data.subagentType)) return '';
  const label = data.subagentType || 'subagent';
  return `↳ [${label}] `;
}

// ─── Live streaming trace ────────────────────────────────────────────────────
// Text/thinking deltas are streamed into a single live bubble per block, then
// finalized when the full block arrives so the chat mirrors the CLI's output
// without one bubble per token. (State vars are declared with the trace helpers
// above so trimChatBubbles can see them.)

function ensureLiveBubble(kind) {
  const history = dom.chatHistory;
  if (!history) return null;
  const bubble = document.createElement('div');
  bubble.className = `msg trace trace-${kind} trace-live`;
  const header = document.createElement('div');
  header.className = 'trace-header';
  header.textContent = kind === 'thinking' ? '✻ Thinking…' : 'Claude';
  const body = document.createElement('pre');
  body.className = 'trace-body';
  bubble.append(header, body);
  const anchor = getProgressAnchorEl(history);
  if (anchor) history.insertBefore(bubble, anchor);
  else history.appendChild(bubble);
  trimChatBubbles();
  return bubble;
}

function scheduleLiveRender(which) {
  if (which === 'thinking' && !liveThinkingRaf) {
    liveThinkingRaf = requestAnimationFrame(() => {
      liveThinkingRaf = null;
      if (!liveThinkingEl) return;
      const body = liveThinkingEl.querySelector('.trace-body');
      if (body) body.textContent = truncateTrace(liveThinkingBuffer);
      dom.chatHistory.scrollTop = dom.chatHistory.scrollHeight;
    });
  }
  if (which === 'text' && !liveTextRaf) {
    liveTextRaf = requestAnimationFrame(() => {
      liveTextRaf = null;
      if (!liveTextEl) return;
      const body = liveTextEl.querySelector('.trace-body');
      if (body) body.textContent = liveTextBuffer;
      dom.chatHistory.scrollTop = dom.chatHistory.scrollHeight;
    });
  }
}

// Close the open thinking bubble in place (keeping whatever streamed into it)
// without discarding the text that hasn't been painted by the pending RAF yet.
function closeLiveThinking() {
  if (!liveThinkingEl) return;
  if (liveThinkingRaf) {
    cancelAnimationFrame(liveThinkingRaf);
    liveThinkingRaf = null;
  }
  liveThinkingEl.classList.remove('trace-live');
  const header = liveThinkingEl.querySelector('.trace-header');
  if (header) header.textContent = '✻ Thinking';
  const body = liveThinkingEl.querySelector('.trace-body');
  if (body && liveThinkingBuffer) body.textContent = truncateTrace(liveThinkingBuffer);
  lastStreamedThinking = liveThinkingBuffer || null;
  liveThinkingEl = null;
  liveThinkingBuffer = '';
}

function appendThinkingDelta(chunk) {
  if (!chunk) return;
  if (!liveThinkingEl) {
    liveThinkingEl = ensureLiveBubble('thinking');
    liveThinkingBuffer = '';
    // A new thinking block is starting; any stale dedupe marker is irrelevant.
    lastStreamedThinking = null;
  }
  liveThinkingBuffer += chunk;
  scheduleLiveRender('thinking');
}

function finalizeThinking(fullText) {
  const text = fullText || liveThinkingBuffer;
  if (!text) {
    closeLiveThinking();
    return;
  }
  // If a streamed thinking bubble was already closed elsewhere (e.g. a tool
  // event arrived first), skip re-rendering the same block.
  if (!liveThinkingEl && lastStreamedThinking === text) {
    lastStreamedThinking = null;
    return;
  }
  if (liveThinkingEl) {
    if (liveThinkingRaf) {
      cancelAnimationFrame(liveThinkingRaf);
      liveThinkingRaf = null;
    }
    liveThinkingEl.classList.remove('trace-live');
    const header = liveThinkingEl.querySelector('.trace-header');
    if (header) header.textContent = '✻ Thinking';
    const body = liveThinkingEl.querySelector('.trace-body');
    if (body) body.textContent = truncateTrace(text);
    liveThinkingEl = null;
    lastStreamedThinking = text;
  } else {
    addTraceBubble('thinking', '✻ Thinking', text);
    lastStreamedThinking = text;
  }
  liveThinkingBuffer = '';
}

function appendTextDelta(chunk) {
  if (!chunk) return;
  // Assistant text only starts after any thinking block; close the live
  // thinking bubble so it doesn't sit "live" while text streams below it.
  closeLiveThinking();
  if (!liveTextEl) {
    liveTextEl = ensureLiveBubble('text');
    liveTextBuffer = '';
    // A new text block is starting; any stale dedupe marker is irrelevant.
    lastStreamedText = null;
  }
  liveTextBuffer += chunk;
  scheduleLiveRender('text');
}

// Finalize the live text bubble into a normal assistant message. Returns true
// when a live bubble existed (so the caller should not add a duplicate).
function finalizeStreamedText(fullText) {
  const text = fullText || liveTextBuffer;
  if (liveTextEl) {
    liveTextEl.remove();
    liveTextEl = null;
    liveTextBuffer = '';
    if (liveTextRaf) {
      cancelAnimationFrame(liveTextRaf);
      liveTextRaf = null;
    }
    if (text) {
      addMessage('assistant', text);
      lastStreamedText = text;
    }
    return true;
  }
  return false;
}

// True when `text` is the block we already promoted from a live bubble, so the
// later full-message event for the same block must not render twice.
function consumeStreamedTextDuplicate(text) {
  if (!text || lastStreamedText == null) return false;
  if (text === lastStreamedText) {
    lastStreamedText = null;
    return true;
  }
  return false;
}

function resetLiveTrace() {
  // Flush anything still streaming so the transcript keeps the last tokens.
  if (liveTextEl && liveTextBuffer.trim()) {
    finalizeStreamedText(liveTextBuffer);
  }
  liveTextEl?.remove();
  liveTextEl = null;
  liveTextBuffer = '';
  if (liveTextRaf) {
    cancelAnimationFrame(liveTextRaf);
    liveTextRaf = null;
  }
  closeLiveThinking();
  if (liveThinkingRaf) {
    cancelAnimationFrame(liveThinkingRaf);
    liveThinkingRaf = null;
  }
  lastStreamedText = null;
  lastStreamedThinking = null;
}

// ─── Progress bubble ──────────────────────────────────────────────────────────

let progressBubbleEl = null;
let tokenUsageBubbleEl = null;
let _lastProgressLabel = null;
let _lastTokenUsageText = null;
let _baseProgressLabel = '';

let claudeRunStartedAt = null;
let claudeRunTimer = null;
let claudeLatestUsage = null;

function getProgressAnchorEl(history) {
  if (tokenUsageBubbleEl?.parentNode === history) return tokenUsageBubbleEl;
  if (progressBubbleEl?.parentNode === history) return progressBubbleEl;
  return null;
}

function formatRealtimeTokenUsage(usage) {
  const inTok = Number(usage?.inputTokens) || 0;
  const outTok = Number(usage?.outputTokens) || 0;
  return `( ↓ ${outTok.toLocaleString('id-ID')} tokens )`;
}

function showTokenUsage(usage) {
  const history = dom.chatHistory;
  if (!history) return;
  const text = formatRealtimeTokenUsage(usage);

  if (!tokenUsageBubbleEl) {
    tokenUsageBubbleEl = document.createElement('div');
    tokenUsageBubbleEl.className = 'msg token-usage';
    _lastTokenUsageText = null;
  }

  if (text !== _lastTokenUsageText) {
    tokenUsageBubbleEl.textContent = text;
    _lastTokenUsageText = text;
  }

  if (progressBubbleEl?.parentNode === history) {
    if (tokenUsageBubbleEl.nextSibling !== progressBubbleEl) {
      history.insertBefore(tokenUsageBubbleEl, progressBubbleEl);
    }
  } else if (tokenUsageBubbleEl.parentNode !== history) {
    history.appendChild(tokenUsageBubbleEl);
  }
}

function hideTokenUsage() {
  tokenUsageBubbleEl?.remove();
  tokenUsageBubbleEl = null;
  _lastTokenUsageText = null;
}

function formatClaudeElapsedClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatClaudeDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h ${remMin}m ${remSec}s`;
}

function formatClaudeUsageSummary(usage, durationMs) {
  const parts = [];
  const dur = formatClaudeDuration(durationMs);
  if (dur) parts.push(`${dur}`);

  if (usage && typeof usage === 'object' && usage.totalTokens > 0) {
    const inTok = Number(usage.inputTokens) || 0;
    const outTok = Number(usage.outputTokens) || 0;
    const cacheTok = (Number(usage.cacheReadInputTokens) || 0) + (Number(usage.cacheCreationInputTokens) || 0);
    const detail = [`in: ${inTok.toLocaleString('id-ID')}`, `out: ${outTok.toLocaleString('id-ID')}`];
    if (cacheTok > 0) detail.push(`cache: ${cacheTok.toLocaleString('id-ID')}`);
    parts.push(`${usage.totalTokens.toLocaleString('id-ID')} token (${detail.join(', ')})`);
  }

  return parts.join(' · ');
}

function buildProgressDisplayLabel(baseLabel) {
  if (!claudeRunStartedAt) return baseLabel;
  const clockText = formatClaudeElapsedClock(Date.now() - claudeRunStartedAt);
  return baseLabel ? `${baseLabel} · ${clockText}` : clockText;
}

function startClaudeRunTimer(reset = false) {
  if (reset || !claudeRunStartedAt) {
    claudeRunStartedAt = Date.now();
    claudeLatestUsage = null;
    showTokenUsage(null);
  } else if (!tokenUsageBubbleEl) {
    showTokenUsage(claudeLatestUsage);
  }
  if (!claudeRunTimer) {
    claudeRunTimer = setInterval(() => {
      if (!claudeRunStartedAt) return;
      if (progressBubbleEl && progressBubbleEl.parentNode === dom.chatHistory) {
        const displayLabel = buildProgressDisplayLabel(_baseProgressLabel);
        if (displayLabel !== _lastProgressLabel) {
          progressBubbleEl.textContent = displayLabel;
          _lastProgressLabel = displayLabel;
        }
      }
    }, 1000);
  }
}

function stopClaudeRunTimer() {
  if (claudeRunTimer) {
    clearInterval(claudeRunTimer);
    claudeRunTimer = null;
  }
  const elapsedMs = claudeRunStartedAt ? Date.now() - claudeRunStartedAt : null;
  claudeRunStartedAt = null;
  _baseProgressLabel = '';
  return elapsedMs;
}

function showProgress(label) {
  const history = dom.chatHistory;
  _baseProgressLabel = label || '';
  const displayLabel = buildProgressDisplayLabel(_baseProgressLabel);

  if (!progressBubbleEl) {
    progressBubbleEl = document.createElement('div');
    progressBubbleEl.className = 'msg progress';
    _lastProgressLabel = null;
  }

  // Thinking/tool events stream in rapidly; skip redundant DOM writes and
  // forced scrolls when the label hasn't actually changed.
  if (displayLabel !== _lastProgressLabel) {
    progressBubbleEl.textContent = displayLabel;
    _lastProgressLabel = displayLabel;
    history.scrollTop = history.scrollHeight;
  }

  // Always keep the live thinking status as the final item. Messages inserted
  // while Claude is working go above it instead of pushing it up/down.
  if (progressBubbleEl.parentNode !== history) {
    history.appendChild(progressBubbleEl);
  }
}

function hideProgress() {
  progressBubbleEl?.remove();
  progressBubbleEl = null;
  _lastProgressLabel = null;
  const history = dom.chatHistory;
  history.scrollTop = history.scrollHeight;
}

let approvalBubbleEl = null;
function hideInlineApproval() {
  approvalBubbleEl?.remove();
  approvalBubbleEl = null;
}
function showInlineApproval(data) {
  hideInlineApproval();
  const history = dom.chatHistory;
  const bubble = document.createElement('div');
  bubble.className = 'msg approval-request';
  const title = document.createElement('div');
  title.className = 'approval-request-title';
  title.textContent = 'Claude membutuhkan izin';
  const tool = document.createElement('div');
  tool.className = 'approval-request-tool';
  tool.textContent = data.toolName || 'Tool';
  const operation = document.createElement('pre');
  operation.className = 'approval-request-operation';
  operation.textContent = data.operation || data.targetPath || data.description || 'Operation details unavailable';
  const risk = document.createElement('div');
  risk.className = 'approval-request-risk';
  risk.textContent = `${data.decisionReason || 'A risky operation requires approval.'} ${data.risk || ''}`;
  const actions = document.createElement('div');
  actions.className = 'approval-request-actions';
  const approve = document.createElement('button');
  approve.className = 'approve';
  approve.textContent = 'APPROVE';
  approve.onclick = () => resolveClaudePermission('APPROVE');
  const decline = document.createElement('button');
  decline.className = 'decline';
  decline.textContent = 'DECLINE';
  decline.onclick = () => resolveClaudePermission('DECLINE');
  const cancel = document.createElement('button');
  cancel.textContent = 'CANCEL TASK';
  cancel.onclick = () => resolveClaudePermission('CANCEL');
  actions.append(approve, decline, cancel);
  bubble.append(title, tool, operation, risk, actions);
  const anchor = getProgressAnchorEl(history);
  if (anchor) {
    history.insertBefore(bubble, anchor);
  } else {
    history.appendChild(bubble);
  }
  history.scrollTop = history.scrollHeight;
  approvalBubbleEl = bubble;
}

// ─── Vision intent detection ─────────────────────────────────────────────────

const SCREEN_WORDS =
  /(layar|screen|screenshot|tangkapan\s+layar|tampilan|display|monitor|desktop|apa\s+yang\s+(?:ada\s+)?di\s+(?:layar|screen))/i;

const VISION_VERBS =
  /(lihat|liat|lihatin|baca|bacain|cek|cekin|periksa|analisa|analisis|analisasikan|tengok|tinjau|scan|identifikasi|jelaskan|jelasin|kenapa|kok|gimana|bagaimana|error|salah|masalah|bantu|tolong|apa\s+(?:itu|ini)|itu\s+apa|ini\s+apa)/i;

const VISION_ANALYZE_THIS =
  /(analisa|analisis|periksa|cek|lihat|liat|baca|jelaskan|jelasin|bantu)\s+(?:isi\s+|soal\s+|tentang\s+)?(?:ini|yang\s+ini|itu)/i;
const VISION_ANALYZE_THING =
  /(analisa|analisis|periksa|cek|lihat|liat|baca|jelaskan|jelasin)\s+(?:isi\s+)?(?:tampilan|aplikasi|app|game|web(?:ite)?|halaman|dokumen|kode|code)/i;
const VISION_SCREEN_ERROR =
  /(layar|screen)\s+(?:aku|saya|ku|ini)\s+(?:error|salah|kenapa|kok)/i;
const VISION_WHAT_IS_THIS = /(apa\s+itu|itu\s+apa|ini\s+apa)/i;
const VISION_SCREENSHOT = /screenshot|tangkapan\s+layar/i;

function getVisionCommand(text) {
  const t = text.trim();

  if (!t) return null;

  if (SCREEN_WORDS.test(t) && VISION_VERBS.test(t)) {
    return t;
  }

  if (VISION_ANALYZE_THIS.test(t)) {
    return t;
  }

  if (VISION_ANALYZE_THING.test(t)) {
    return t;
  }

  if (VISION_SCREEN_ERROR.test(t)) {
    return t;
  }

  if (VISION_WHAT_IS_THIS.test(t) && SCREEN_WORDS.test(t)) {
    return t;
  }

  if (VISION_SCREENSHOT.test(t)) {
    return t;
  }

  return null;
}

// ─── Open-app intent detection ───────────────────────────────────────────────

const APP_NAME_ALIASES = {
  'vs code': 'vscode',
  'visual studio code': 'vscode',
  vsc: 'vscode',
  coding: 'vscode',
  ide: 'vscode',
  'windows terminal': 'terminal',
  cmd: 'cmd',
  'command prompt': 'cmd',
  'task manager': 'task manager',
  'manajer tugas': 'task manager',
  pengaturan: 'settings',
  setting: 'settings',
};

function getOpenAppCommand(text) {
  const raw = text.trim().match(
    /^\s*(?:(?:tolong\s+)?nyra[\s,]*)?(?:tolong\s+)?buka(?:kan)?\s+(.+?)\s*$/i,
  )?.[1];

  if (!raw) return null;

  const appName = raw.trim().replace(
    /^(?:aplikasi|app)\s+/i,
    '',
  );

  return APP_NAME_ALIASES[appName.toLowerCase()] || appName;
}

// ─── Vision pipeline ─────────────────────────────────────────────────────────

async function runVisionFlow(userPrompt) {
  setState('thinking');
  setThinkingStep('Sedang mengambil gambar...');

  const patienceLine = '少し待ってね、確認するから〜';
  const patienceTranslation = 'Sabar ya, aku cek dulu~';

  await playTTSAndLipsync(
    patienceLine,
    'happy',
    () => addMessage('assistant', patienceLine, patienceTranslation),
  );

  showProgress('Sedang mengambil gambar layar…');
  setThinkingStep('Sedang menganalisis dengan AI…');

  const visionResult = await window.nyra.readScreen(userPrompt);

  if (visionResult.ok) {
    showProgress('📦 Sedang menganalisis dengan AI…');
    setThinkingStep('🗣 menyiapkan jawaban…');
    hideProgress();

    await playTTSAndLipsync(
      visionResult.text,
      'neutral',
      () => addMessage(
        'assistant',
        visionResult.text,
        visionResult.translation,
      ),
    );
  } else {
    console.error('[Pipeline] Vision failed:', visionResult.error);

    showProgress('📦 menganalisis dengan AI…');
    setThinkingStep('🗣 menyiapkan jawaban…');
    hideProgress();

    const fallback =
      visionResult.fallbackText ||
      'すみません、今はまだそれを見ることができません。';

    const fallbackTr =
      visionResult.fallbackTranslation ||
      'Maaf, saat ini Nyra belum bisa melihatnya.';

    await playTTSAndLipsync(
      fallback,
      'sad',
      () => addMessage('assistant', fallback, fallbackTr),
    );
  }

  setThinkingStep(null);
  setState('listening');
}

// ─── Main input pipeline ──────────────────────────────────────────────────────

async function handleUserInput(text) {
  if (/^\s*\/auto\s*$/i.test(text)) {
    addMessage('user', text);
    try {
      await setClaudeApprovalMode('AUTO');
      addMessage('assistant', '自動承認モードに切り替えたよ。', 'Mode AUTO: semua permission Claude akan disetujui otomatis.');
    } catch (err) {
      addMessage('assistant', 'モードを切り替えできなかったよ。', `Gagal mengaktifkan mode AUTO: ${err.message}`);
    }
    return;
  }
  if (/^\s*\/manual\s*$/i.test(text)) {
    addMessage('user', text);
    try {
      await setClaudeApprovalMode('MANUAL');
      addMessage('assistant', '手動承認モードに切り替えたよ。', 'Mode MANUAL: permission Claude akan menunggu persetujuanmu.');
    } catch (err) {
      addMessage('assistant', 'モードを切り替えできなかったよ。', `Gagal mengaktifkan mode MANUAL: ${err.message}`);
    }
    return;
  }
  if (/^\s*(?:\/cancel|\/stop)\s*$/i.test(text)) {
    addMessage('user', text);
    await cancelClaudeFromChat();
    return;
  }
  if (/^\s*\/workspace\s*$/i.test(text)) {
    addMessage('user', text);
    await chooseClaudeWorkspace();
    return;
  }

  if (
    !text.trim() ||
    appState === 'thinking' ||
    appState === 'speaking'
  ) {
    return;
  }

  const claudePrompt = text.match(/^\s*(?:\/claude|@claude|claude)\s*[:]?\s*(.+)$/i)?.[1];
  if (/^\s*\/workspace\s*$/i.test(text)) {
    addMessage('user', text);
    await chooseClaudeWorkspace();
    return;
  }
  if (/^\s*(?:\/cancel|\/stop)\s*$/i.test(text)) {
    addMessage('user', text);
    await cancelClaudeFromChat();
    return;
  }
  if (claudePrompt) {
    addMessage('user', claudePrompt);
    await runClaudeFromChat(claudePrompt);
    return;
  }

  if (claudeExternalActive && claudeExternalProjectId === claudeProjectId) {
    addMessage('user', text);
    await runClaudeFromChat(text);
    return;
  }

  const visionRequest = getVisionCommand(text);

  if (visionRequest) {
    addMessage('user', text);
    await runVisionFlow(visionRequest);
    return;
  }

  const requestedApp = getOpenAppCommand(text);

  if (requestedApp) {
    addMessage('user', text);
    setState('thinking');

    const result = await window.nyra.openApp(requestedApp);

    const response = result.ok
      ? `「${requestedApp}」を開いたよ。`
      : `ごめん、「${requestedApp}」を開けなかったよ。`;

    const translation = result.ok
      ? `${requestedApp} sudah dibuka.`
      : `Maaf, aku belum bisa membuka ${requestedApp}.`;

    addMessage('assistant', response, translation);
    setState('listening');
    return;
  }

  console.log('[Pipeline] Sending transcript to LLM');

  addMessage('user', text);
  setState('thinking');

  let llmResult;

  try {
    llmResult = await window.nyra.chat(
      conversationHistory.filter((m) => m.role !== 'system'),
      thinkingEffort,
    );
  } catch (err) {
    console.error('[Pipeline] LLM IPC failed:', err);
    setState('listening');
    return;
  }

  if (!llmResult.ok) {
    console.error('[Pipeline] LLM failed:', llmResult.error);

    addMessage('assistant', 'Claudeを開始できなかったよ。', `Claude gagal dimulai: ${result.error}`);

    setState('listening');
    return;
  }

  if (/^\s*\[vision\]\s*$/i.test(llmResult.text || '')) {
    console.log('[Pipeline] LLM flagged [vision] → running vision pipeline');

    await runVisionFlow(text);
    return;
  }

  const parsedReply = parseTranslation(llmResult.text);
  const reply = parsedReply.mainText;

  console.log('[Pipeline] LLM response received, sending to VOICEVOX');

  try {
    await playTTSAndLipsync(
      reply,
      llmResult.emotion,
      () => addMessage(
        'assistant',
        reply,
        parsedReply.translation,
      ),
    );
  } catch (err) {
    console.error('[Pipeline] TTS playback failed:', err);
  }

  setState('listening');
}

// ─── TTS + lipsync ────────────────────────────────────────────────────────────

let audioCtx = null;

function getAudioContext() {
  if (!audioCtx || audioCtx.state === 'closed') {
    // 'interactive' keeps the audio buffer small (lower latency + less RAM)
    // which is all we need for VAD and short TTS clips.
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    lipsyncAnalyser = null;
    lipsyncData = null;
  }

  return audioCtx;
}

let lipsyncVolume = 0;
let lipsyncActive = false;

const supportedEmotions = new Set([
  'happy',
  'sad',
  'surprised',
  'neutral',
  'angry',
]);

const emotionBlendMap = {
  jealous: { angry: 0.4, sad: 0.3, neutral: 0.3 },
  lonely: { sad: 0.6, neutral: 0.4 },
  worried: { sad: 0.5, neutral: 0.5 },
  playful: { happy: 0.7, surprised: 0.3 },
  sulky: { sad: 0.4, angry: 0.2, neutral: 0.4 },
};

let activeEmotion = 'neutral';
let activeEmotionWeights = { neutral: 1.0 };

const EMOTION_FADE_SPEED = 3.0;

// Resolve the weight map only when the emotion changes — this used to build a
// fresh object (and a spread copy) on every animation frame.
function setActiveEmotion(emotion) {
  activeEmotion = emotion || 'neutral';
  activeEmotionWeights = getEmotionWeights(activeEmotion);
}

function getEmotionWeights(emotion) {
  if (supportedEmotions.has(emotion)) {
    return { [emotion]: 1.0 };
  }

  const blend = emotionBlendMap[emotion];

  if (blend) {
    return blend;
  }

  return { neutral: 1.0 };
}

function updateEmotions(delta) {
  if (!vrm?.expressionManager) return;

  const exp = vrm.expressionManager;
  const targets = activeEmotionWeights;
  const factor = Math.min(1, EMOTION_FADE_SPEED * delta);

  for (const base of supportedEmotions) {
    const target = targets[base] ?? 0;
    const current = exp.getValue(base) ?? 0;

    const next = Math.abs(target - current) < 0.01
      ? target
      : THREE.MathUtils.lerp(current, target, factor);

    exp.setValue(base, next);
  }
}

async function playTTSAndLipsync(
  text,
  emotion = 'neutral',
  onSpeechStart = null,
) {
  setState('speaking');

  const ttsResult = await window.nyra.synthesize(text);

  if (!ttsResult.ok) {
    console.error('[Pipeline] VOICEVOX failed:', ttsResult.error);

    if (ttsResult.error === 'voicevox_offline') {
      console.warn('[TTS] VOICEVOX offline — skipping audio');
    }

    applySpeechExpression(text, emotion);
    onSpeechStart?.();
    setState('listening');

    return;
  }

  const ctx = getAudioContext();
  let audioBuf;

  try {
    audioBuf = await ctx.decodeAudioData(ttsResult.audio);
  } catch (err) {
    applySpeechExpression(text, emotion);
    onSpeechStart?.();
    throw err;
  }

  const source = ctx.createBufferSource();
  // Reuse a single analyser + data buffer for every utterance instead of
  // allocating a new node graph and Uint8Array each time Nyra speaks.
  const analyser = getLipsyncAnalyser(ctx);

  source.buffer = audioBuf;
  source.connect(analyser);

  const dataArray = lipsyncData;
  lipsyncActive = true;

  // Drive lipsync from the shared animation loop (no separate rAF chain).
  updateLipsyncSample(analyser, dataArray);

  applySpeechExpression(text, emotion);
  onSpeechStart?.();
  source.start();

  await new Promise((resolve) => {
    source.onended = () => {
      lipsyncActive = false;
      lipsyncVolume = 0;
      setActiveEmotion('neutral');
      // Drop the decoded PCM immediately so the buffer can be garbage-collected
      // instead of lingering until the next utterance.
      source.disconnect();
      source.buffer = null;
      resolve();
    };
  });
}

let lipsyncAnalyser = null;
let lipsyncData = null;

function getLipsyncAnalyser(ctx) {
  if (!lipsyncAnalyser || lipsyncAnalyser.context !== ctx) {
    lipsyncAnalyser = ctx.createAnalyser();
    lipsyncAnalyser.fftSize = 256;
    lipsyncAnalyser.connect(ctx.destination);
    lipsyncData = new Uint8Array(lipsyncAnalyser.frequencyBinCount);
  }
  return lipsyncAnalyser;
}

function updateLipsyncSample(analyser, dataArray) {
  analyser.getByteFrequencyData(dataArray);

  let sum = 0;
  for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];

  lipsyncVolume = Math.min(sum / dataArray.length / 128, 1);
}

function applySpeechExpression(text, emotion) {
  setActiveEmotion(emotion);

  const headActionType = detectHeadAction(text);

  if (headActionType) {
    startHeadAction(headActionType);
  }

  if (appState === 'speaking') {
    // Gesture dipilih berdasarkan isi kalimat yang sedang diucapkan.
    startSpeakingGestures(text);
  }
}

// ─── Always-on voice recording ────────────────────────────────────────────────

let mediaRecorder = null;
let audioChunks = [];
let micStream = null;
let micAnalyser = null;
let micData = null;
let vadFrame = null;
let micSource = null;
let silenceStartedAt = 0;
let speechStarted = false;
let autoListeningEnabled = false;
let approvalVoiceMode = false;
let approvalVoiceTimer = null;
let approvalMicWasDisabled = false;
let approvalVoicePromptedAt = 0;

const VAD_THRESHOLD = 0.065;
const SILENCE_DURATION_MS = 1800;
const MIN_SPEECH_DURATION_MS = 600;
const APPROVAL_PROMPT_COOLDOWN_MS = 4000;
const VAD_INTERVAL_MS = 50; // ~20 Hz speech detection
let lastVadAt = 0;

let speechStartTime = 0;

const btnMic = dom.btnMic;

let cachedMimeType = null;

function getSupportedMimeType() {
  if (cachedMimeType !== null) return cachedMimeType;

  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];

  cachedMimeType = candidates.find(
    (type) => MediaRecorder.isTypeSupported(type),
  ) || '';

  return cachedMimeType;
}

function getMicVolume() {
  micAnalyser.getByteTimeDomainData(micData);

  let sum = 0;

  for (let i = 0; i < micData.length; i++) {
    const normalized = (micData[i] - 128) / 128;
    sum += normalized * normalized;
  }

  return Math.sqrt(sum / micData.length);
}

function beginSpeechCapture() {
  if (mediaRecorder || (!approvalVoiceMode && appState !== 'listening')) return;

  audioChunks = [];

  const mimeType = getSupportedMimeType();

  mediaRecorder = new MediaRecorder(
    micStream,
    mimeType ? { mimeType } : undefined,
  );

  mediaRecorder.ondataavailable = (event) => {
    if (event.data.size > 0) {
      audioChunks.push(event.data);
    }
  };

  mediaRecorder.onstop = finishSpeechCapture;
  mediaRecorder.start(250);

  speechStarted = true;
  speechStartTime = performance.now();
  silenceStartedAt = 0;

  console.log('[VAD] Speech detected, recording started');
}

async function finishSpeechCapture() {
  const recorder = mediaRecorder;
  const speechDuration = performance.now() - speechStartTime;

  mediaRecorder = null;
  speechStarted = false;
  silenceStartedAt = 0;
  speechStartTime = 0;

  if (speechDuration < MIN_SPEECH_DURATION_MS) {
    console.log(
      `[VAD] Speech too short (${speechDuration.toFixed(0)}ms), discarded`,
    );

    audioChunks = [];
    setState('listening');
    return;
  }

  if (!recorder || !audioChunks.length) {
    setState('listening');
    return;
  }

  setState('thinking');

  const blob = new Blob(audioChunks, {
    type: recorder.mimeType || 'audio/webm',
  });

  audioChunks = [];

  const arrayBuffer = await blob.arrayBuffer();
  const sttResult = await window.nyra.transcribe(arrayBuffer);

  if (!sttResult.ok || !sttResult.text) {
    console.warn('[STT] No transcript received');

    audioChunks = [];
    setState('listening');

    if (approvalVoiceMode) {
      return;
    }

    const cantHearLine =
      '何も聞こえません。もう一度お願いできますか？';
    const cantHearTranslation = 'Aku tidak mendengar sesuatu. Bisa diulang?';

    try {
      await playTTSAndLipsync(
        cantHearLine,
        'worried',
        () => addMessage('assistant', cantHearLine, cantHearTranslation),
      );
    } catch (err) {
      console.error('[Pipeline] Fallback TTS failed:', err);
    }

    return;
  }

  console.log('[STT] Transcript:', sttResult.text);

  setState('listening');

  if (approvalVoiceMode) {
    const text = sttResult.text.trim();
    const approve = /(^|\b)(ya|iya|yes|yep|oke|ok|silakan|izinkan|approve|allowed|jalankan|lanjutkan|setuju)(\b|$)/i.test(text);
    const cancel = /(^|\b)(batal|batalkan|cancel|stop|berhenti)(\b|$)/i.test(text);
    const decline = /(^|\b)(tidak|nggak|ga|gak|no|nope|tolak|jangan|decline|reject)(\b|$)/i.test(text);

    if (cancel) {
      addMessage('user', text);
      await resolveClaudePermission('CANCEL');
    } else if (approve && !decline) {
      addMessage('user', text);
      await resolveClaudePermission('APPROVE');
    } else if (decline) {
      addMessage('user', text);
      await resolveClaudePermission('DECLINE');
    } else {
      const now = performance.now();

      if (now - approvalVoicePromptedAt >= APPROVAL_PROMPT_COOLDOWN_MS) {
        approvalVoicePromptedAt = now;
        addMessage(
          'assistant',
          '答えがはっきりしないよ。「はい」「いいえ」「キャンセル」のどれかで答えてね。',
          'Jawabannya tidak jelas. Bilang ya, tidak, atau batalkan.',
        );
      }
    }
    return;
  }

  await handleUserInput(sttResult.text);
}

function monitorVoiceActivity() {
  if (!autoListeningEnabled || !micAnalyser) return;

  // Pause VAD while the window is hidden — nothing to transcribe, and this
  // avoids waking the CPU 60x/second in the background.
  if (document.hidden) {
    vadFrame = requestAnimationFrame(monitorVoiceActivity);
    return;
  }

  const now = performance.now();

  // Speech detection at 60 Hz is wasteful; ~20 Hz is plenty and cuts the
  // analyser + loop cost by ~3x.
  if (now - lastVadAt < VAD_INTERVAL_MS) {
    vadFrame = requestAnimationFrame(monitorVoiceActivity);
    return;
  }
  lastVadAt = now;

  const volume = getMicVolume();
  const canListen = approvalVoiceMode || appState === 'listening';

  if (canListen && volume >= VAD_THRESHOLD) {
    if (!speechStarted) {
      beginSpeechCapture();
    }

    silenceStartedAt = 0;
  } else if (speechStarted && volume < VAD_THRESHOLD) {
    if (!silenceStartedAt) {
      silenceStartedAt = now;
    }

    if (
      now - silenceStartedAt >= SILENCE_DURATION_MS &&
      mediaRecorder?.state === 'recording'
    ) {
      mediaRecorder.stop();
    }
  } else if (!canListen) {
    silenceStartedAt = 0;
  }

  vadFrame = requestAnimationFrame(monitorVoiceActivity);
}

function stopAlwaysListening() {
  autoListeningEnabled = false;

  stopIdleVariation();

  if (vadFrame) {
    cancelAnimationFrame(vadFrame);
    vadFrame = null;
  }

  if (mediaRecorder) {
    mediaRecorder.onstop = null;

    if (mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }

    mediaRecorder = null;
  }

  audioChunks = [];
  speechStarted = false;
  speechStartTime = 0;
  silenceStartedAt = 0;

  micSource?.disconnect();
  micSource = null;
  micAnalyser?.disconnect();
  micAnalyser = null;
  micData = null;

  micStream?.getTracks().forEach((track) => track.stop());
  micStream = null;

  btnMic.classList.remove('recording');
  btnMic.title = 'Aktifkan mendengar otomatis';

  // Release the audio context once the mic is off so the audio thread and its
  // buffers are freed instead of idling for the whole app lifetime.
  if (audioCtx && audioCtx.state !== 'closed') {
    audioCtx.close().catch(() => {});
    audioCtx = null;
    lipsyncAnalyser = null;
    lipsyncData = null;
  }

  if (appState === 'listening') {
    setState('idle');
  }

  console.log('[VAD] Always-listening microphone stopped');
}

async function startAlwaysListening() {
  // Guard against double-start (initial call + preload message + approval
  // voice mode) which would otherwise open a second mic stream and leak it.
  if (micStream) {
    setState('listening');
    return;
  }

  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
    });

    const ctx = getAudioContext();
    await ctx.resume();

    micSource = ctx.createMediaStreamSource(micStream);
    micAnalyser = ctx.createAnalyser();
    // Only time-domain data is read for VAD; 256 samples is enough and halves
    // the per-frame analysis buffer vs. 512.
    micAnalyser.fftSize = 256;
    micData = new Uint8Array(micAnalyser.fftSize);

    micSource.connect(micAnalyser);

    btnMic.title = 'Mendengarkan otomatis';

    setState('listening');
    monitorVoiceActivity();

    console.log('[VAD] Always-listening microphone ready');
  } catch (err) {
    console.error('[Mic] Permission denied or unavailable:', err);

    autoListeningEnabled = false;
    btnMic.title = 'Mikrofon tidak tersedia';
  }
}

btnMic.addEventListener('click', async () => {
  if (autoListeningEnabled) {
    stopAlwaysListening();
    return;
  }

  autoListeningEnabled = true;
  btnMic.title = 'Mengaktifkan mikrofon...';

  await startAlwaysListening();
});

autoListeningEnabled = true;
startAlwaysListening();

// ─── Text input ───────────────────────────────────────────────────────────────

const textInput = dom.textInput;
const btnSend = dom.btnSend;

async function submitText() {
  const text = textInput.value.trim();

  if (!text) return;

  textInput.value = '';
  await handleUserInput(text);
}

btnSend.addEventListener('click', submitText);

textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitText();
  }
});

// ─── Thinking-effort picker ──────────────────────────────────────────────────

const btnThinking = dom.btnThinking;
const thinkingLabel = dom.thinkingLabel;
const thinkingMenu = dom.thinkingMenu;

const THINKING_EFFORTS = ['low', 'medium', 'high'];

let thinkingEffort = 'low';

try {
  const saved = localStorage.getItem('nyra_thinking_effort');

  if (THINKING_EFFORTS.includes(saved)) {
    thinkingEffort = saved;
  }
} catch {
  // Storage unavailable — keep default.
}

function applyThinkingEffortUI() {
  thinkingLabel.textContent =
    thinkingEffort === 'low'
      ? 'Low'
      : thinkingEffort === 'medium'
        ? 'Medium'
        : 'High';

  thinkingMenu.querySelectorAll('.thinking-option').forEach((opt) => {
    opt.classList.toggle(
      'active',
      opt.dataset.effort === thinkingEffort,
    );
  });
}

function setThinkingEffort(effort) {
  if (!THINKING_EFFORTS.includes(effort)) return;

  thinkingEffort = effort;

  try {
    localStorage.setItem('nyra_thinking_effort', effort);
  } catch {
    // Ignore unavailable storage.
  }

  applyThinkingEffortUI();
}

btnThinking.addEventListener('click', (e) => {
  e.stopPropagation();
  thinkingMenu.classList.toggle('hidden');
});

thinkingMenu.querySelectorAll('.thinking-option').forEach((opt) => {
  opt.addEventListener('click', (e) => {
    e.stopPropagation();

    setThinkingEffort(opt.dataset.effort);
    thinkingMenu.classList.add('hidden');
  });
});

document.addEventListener('click', (e) => {
  if (
    !thinkingMenu.classList.contains('hidden') &&
    !e.target.closest('#thinking-picker')
  ) {
    thinkingMenu.classList.add('hidden');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    thinkingMenu.classList.add('hidden');
  }
});

applyThinkingEffortUI();

// ─── Window controls ──────────────────────────────────────────────────────────

dom.btnClose.addEventListener('click', () => window.nyra.closeWindow());
dom.btnMinimize.addEventListener('click', () => window.nyra.minimizeWindow());

// ─── Right-click hold drag ───────────────────────────────────────────────────

const DRAG_EXCLUDE_SELECTOR =
  '#input-row, #chat-history, #drag-bar, button, input, textarea';

let dragging = false;
let dragLastX = 0;
let dragLastY = 0;

document.addEventListener('contextmenu', (e) => {
  if (
    dragging ||
    !e.target.closest(DRAG_EXCLUDE_SELECTOR)
  ) {
    e.preventDefault();
  }
});

document.addEventListener('mousedown', (e) => {
  if (e.button !== 2 || e.target.closest(DRAG_EXCLUDE_SELECTOR)) {
    return;
  }

  dragging = true;
  dragLastX = e.screenX;
  dragLastY = e.screenY;

  e.preventDefault();
});

document.addEventListener('mousemove', (e) => {
  if (!dragging) return;

  const dx = e.screenX - dragLastX;
  const dy = e.screenY - dragLastY;

  dragLastX = e.screenX;
  dragLastY = e.screenY;

  if (dx !== 0 || dy !== 0) {
    window.nyra.dragWindow({
      deltaX: dx,
      deltaY: dy,
    });
  }
});

document.addEventListener('mouseup', (e) => {
  if (e.button === 2) {
    dragging = false;
  }
});

window.addEventListener('blur', () => {
  dragging = false;
});

// ─── Claude Agent Chat Integration ─────────────────────────────────────────

let claudeProjectId = null;
let claudeSessionId = null;
let claudeCurrentTaskId = null;
let claudePermissionRequestId = null;
let claudeExternalActive = false;
let claudeExternalSessionId = null;
let claudeExternalProjectId = null;
let claudeExternalBoundSessionId = null;
let claudeApprovalMode = 'MANUAL';

async function setClaudeApprovalMode(mode) {
  const normalized = String(mode).toUpperCase() === 'AUTO' ? 'AUTO' : 'MANUAL';
  const result = await window.nyra.setAgentApprovalMode(normalized);
  if (!result.ok) throw new Error(result.error);
  claudeApprovalMode = normalized;
  try { localStorage.setItem('nyra_claude_approval_mode', normalized); } catch {}
  return normalized;
}

async function initializeClaudeApprovalMode() {
  try {
    await setClaudeApprovalMode(claudeApprovalMode);
  } catch (err) {
    console.warn('[Claude approval mode]', err.message);
  }
}

async function ensureClaudeChatSession() {
  if (
    claudeExternalActive &&
    claudeExternalSessionId &&
    claudeExternalProjectId === claudeProjectId &&
    claudeExternalBoundSessionId === claudeExternalSessionId &&
    claudeSessionId
  ) {
    return claudeSessionId;
  }

  if (claudeExternalActive && claudeExternalSessionId && claudeExternalProjectId === claudeProjectId) {
    const created = await window.nyra.createAgentSession({
      projectId: claudeProjectId,
      resumeClaudeSessionId: claudeExternalSessionId,
    });
    if (!created.ok) throw new Error(created.error);
    claudeSessionId = created.session.id;
    claudeExternalBoundSessionId = claudeExternalSessionId;
    return claudeSessionId;
  }

  const sessions = await window.nyra.listAgentSessions(claudeProjectId);
  if (sessions.ok && sessions.sessions?.length) {
    claudeSessionId = sessions.sessions[0].id;
  } else {
    const claudeSessions = await window.nyra.listClaudeSessions(claudeProjectId);
    const resumeId = claudeSessions.ok
      ? claudeSessions.sessions.find((session) => !session.archived)?.sessionId || null
      : null;
    const created = await window.nyra.createAgentSession({
      projectId: claudeProjectId,
      resumeClaudeSessionId: resumeId,
    });
    if (!created.ok) throw new Error(created.error);
    claudeSessionId = created.session.id;
  }
  return claudeSessionId;
}

async function chooseClaudeWorkspace() {
  const chosen = await window.nyra.chooseAgentWorkspace();
  if (!chosen.ok) return;
  const name = chosen.path.split(/[\\/]/).filter(Boolean).pop() || 'Project';
  const added = await window.nyra.addAgentProject({ name, workspacePath: chosen.path });
  if (!added.ok) {
    addMessage('assistant', 'ワークスペースを追加できなかったよ。', `Workspace gagal ditambahkan: ${added.error}`);
    return;
  }
  claudeProjectId = added.project.id;
  claudeSessionId = null;
  claudeCurrentTaskId = null;
  try { localStorage.setItem('nyra_claude_project_id', claudeProjectId); } catch {}
  await ensureClaudeChatSession();
  addMessage('assistant', 'ワークスペースを切り替えたよ。', `Workspace aktif: ${chosen.path}`);
}

async function runClaudeFromChat(prompt = '') {
  try {
    await ensureClaudeChatSession();
    startClaudeRunTimer(true);
    addMessage('assistant', 'これから作業を始めるね。', 'Saya akan mulai mengerjakannya.');
    setThinkingStep('❋ Working Coginit');
    setState('❋ Thinking Claude Code');
    showProgress('');
    const result = await window.nyra.startAgentTask({
      projectId: claudeProjectId,
      sessionId: claudeSessionId,
      prompt,
    });
    if (!result.ok) {
      stopClaudeRunTimer();
      hideProgress();
      hideTokenUsage();
      setThinkingStep(null);
      setState('listening');
      addMessage('assistant', `Claude gagal dimulai: ${result.error}`);
      return;
    }
    claudeCurrentTaskId = result.task.id;
  } catch (err) {
    stopClaudeRunTimer();
    hideProgress();
    hideTokenUsage();
    setThinkingStep(null);
    setState('listening');
    addMessage('assistant', 'エラーが発生したよ。', err.message);
  }
}

async function cancelClaudeFromChat() {
  if (!claudeCurrentTaskId) {
    addMessage(
      'assistant',
      '実行中のClaudeタスクはないよ。',
      'Tidak ada task Claude yang sedang berjalan.',
    );
    return;
  }
  await window.nyra.cancelAgentTask(claudeCurrentTaskId);
}

async function resolveClaudePermission(decision) {
  if (decision === 'CANCEL') {
    deactivateClaudeApprovalVoice();
    hideInlineApproval();
    await cancelClaudeFromChat();
    return;
  }
  if (!claudePermissionRequestId) return;
  const result = await window.nyra.resolveAgentPermission({
    requestId: claudePermissionRequestId,
    decision,
  });
  if (decision === 'APPROVE') {
    addMessage('user', 'APPROVE');
  } else if (decision === 'DECLINE') {
    addMessage('user', 'DECLINE');
  }

  claudePermissionRequestId = null;

  if (result.ok) {
    addMessage('assistant', '処理を続行するね。', 'Melanjutkan proses.');
    setThinkingStep('❋ Working Coginit');
    setState('❋ Thinking Claude Code');
    showProgress('');

    await runClaudeFromChat();
  } else {
    addMessage('assistant', 'エラーが発生したよ。', result.error);
  }
}

// ─── Preload handler: auto-listen toggle ─────────────────────────────────────

window.addEventListener('message', (e) => {
  if (e.data?.type === 'nyra:preloadReady') {
    if (autoListeningEnabled !== false) {
      startAlwaysListening();
    }
  }
});

async function activateClaudeApprovalVoice() {
  approvalVoicePromptedAt = 0;
  approvalMicWasDisabled = !autoListeningEnabled;
  if (approvalMicWasDisabled) {
    autoListeningEnabled = true;
    await startAlwaysListening();
  }
  approvalVoiceMode = true;
  setState('listening');
  btnMic.classList.add('recording');
  btnMic.title = 'Menunggu jawaban: ya, tidak, atau batalkan';
  if (approvalVoiceTimer) clearTimeout(approvalVoiceTimer);
  approvalVoiceTimer = setTimeout(() => {
    if (approvalVoiceMode) resolveClaudePermission('DECLINE');
  }, 55000);
}

function deactivateClaudeApprovalVoice() {
  approvalVoiceMode = false;
  if (approvalVoiceTimer) {
    clearTimeout(approvalVoiceTimer);
    approvalVoiceTimer = null;
  }
  if (approvalMicWasDisabled && autoListeningEnabled) {
    stopAlwaysListening();
  } else {
    btnMic.classList.remove('recording');
    btnMic.title = autoListeningEnabled ? 'Mendengarkan otomatis' : 'Aktifkan mendengar otomatis';
  }
  approvalMicWasDisabled = false;
}

async function speakAgentNotice(text) {
  try { await playTTSAndLipsync(text, 'neutral'); } catch (err) {
    console.warn('[Agent voice]', err.message);
  }
}

window.nyra.onAgentEvent((event) => {
  if (event.data?.external && claudeProjectId && event.data.projectId !== claudeProjectId) return;
  if (!event.data?.external && event.sessionId && claudeSessionId && event.sessionId !== claudeSessionId) return;

  switch (event.type) {
    case 'claude_external:running':
      claudeExternalActive = true;
      claudeExternalProjectId = event.data.projectId;
      claudeExternalSessionId = event.sessionId;
      if (claudeExternalProjectId === claudeProjectId) {
        claudeSessionId = null;
        claudeExternalBoundSessionId = null;
        ensureClaudeChatSession().catch((err) => console.warn('[Claude resume]', err.message));
      }
      break;
    case 'claude_external:started':
      startClaudeRunTimer(true);
      addMessage('assistant', 'これから作業を始めるね。', 'Saya akan mulai mengerjakannya.');
      setThinkingStep('❋ Claude Code still Work');
      setState('thinking');
      showProgress('❋ Thinking Claude Code');
      break;
    case 'claude_external:thinking':
      startClaudeRunTimer(false);
      hideProgress();
      if (event.data.thinking) {
        addTraceBubble('thinking', '✻ Thinking (CLI)', event.data.thinking);
      }
      break;
    case 'claude_external:user':
      addMessage('user', event.data.text || '');
      break;
    case 'claude_external:message':
      hideProgress();
      if (event.data.text) addMessage('assistant', event.data.text);
      break;
    case 'claude_external:tool_start': {
      startClaudeRunTimer(false);
      const input = event.data.input || {};
      const toolName = event.data.toolName || 'tool';
      if (event.data.toolUseId) toolNameByUseId.set(event.data.toolUseId, toolName);
      const operation = toolOperationLabel(input);
      addTraceBubble(
        'tool',
        `🔧 ${toolName}${operation ? `: ${operation}` : ''}`,
        formatTraceInput(input, event.data.inputPreview),
      );
      break;
    }
    case 'claude_external:tool_result': {
      const toolName = event.data.toolUseId ? toolNameByUseId.get(event.data.toolUseId) : null;
      const isError = Boolean(event.data.isError);
      addTraceBubble(
        'result',
        `${isError ? '✖' : '✔'} ${toolName ? `${toolName} ` : ''}${isError ? 'gagal' : 'selesai'}`,
        event.data.output || '(tanpa output)',
        { isError },
      );
      if (event.data.toolUseId) toolNameByUseId.delete(event.data.toolUseId);
      break;
    }
    case 'claude_external:progress':
      if (event.data?.usage) {
        claudeLatestUsage = event.data.usage;
        showTokenUsage(claudeLatestUsage);
      }
      break;
    case 'claude_external:completed': {
      if (event.data.projectId === claudeExternalProjectId) {
        claudeExternalActive = false;
        claudeExternalSessionId = null;
        claudeExternalProjectId = null;
        claudeExternalBoundSessionId = null;
      }
      const fallbackMs = stopClaudeRunTimer();
      const durationMs = typeof event.data?.durationMs === 'number' ? event.data.durationMs : fallbackMs;
      const summary = formatClaudeUsageSummary(event.data?.usage || claudeLatestUsage, durationMs);
      claudeLatestUsage = null;
      hideProgress();
      hideTokenUsage();
      setThinkingStep(null);
      setState('listening');
      addMessage(
        'assistant',
        'このセッションのClaude CLIは終了したよ。',
        summary
          ? `Claude CLI sudah selesai (${summary})`
          : 'Claude CLI sudah selesai untuk session ini',
      );
      break;
    }
    case 'agent:started':
      resetLiveTrace();
      startClaudeRunTimer(false);
      break;
    case 'agent:progress':
      if (event.data?.usage) {
        claudeLatestUsage = event.data.usage;
        showTokenUsage(claudeLatestUsage);
      }
      if (event.data?.text) {
        if (progressBubbleEl) hideProgress();
        appendTextDelta(event.data.text);
      }
      break;
    case 'agent:thinking_delta':
      startClaudeRunTimer(false);
      if (progressBubbleEl) hideProgress();
      appendThinkingDelta(event.data?.text || '');
      break;
    case 'agent:thinking':
      startClaudeRunTimer(false);
      if (progressBubbleEl) hideProgress();
      finalizeThinking(event.data?.text || '');
      break;
    case 'agent:thinking_tokens':
      // Only surface the running estimate while no thinking text is streaming;
      // otherwise it fights the live bubble for the progress slot.
      if (event.data?.estimatedTokens != null && !liveThinkingEl) {
        showProgress(`✻ Thinking… ~${Number(event.data.estimatedTokens).toLocaleString('id-ID')} tokens`);
      }
      break;
    case 'agent:message': {
      hideProgress();
      const text = event.data.text || '';
      // If deltas already streamed this block, promote the live bubble instead
      // of adding a duplicate message; if it was already promoted (e.g. a tool
      // call arrived mid-block), skip the duplicate full-message event.
      if (finalizeStreamedText(text)) break;
      if (consumeStreamedTextDuplicate(text)) break;
      if (text) addMessage('assistant', text);
      break;
    }
    case 'agent:tool_start': {
      startClaudeRunTimer(false);
      hideProgress();
      const toolName = event.data.toolName || 'tool';
      if (event.data.toolUseId) toolNameByUseId.set(event.data.toolUseId, toolName);
      const operation = toolOperationLabel(event.data.input || {});
      addTraceBubble(
        'tool',
        `${subagentPrefix(event.data)}🔧 ${toolName}${operation ? `: ${operation}` : ''}`,
        formatTraceInput(event.data.input, event.data.inputPreview),
      );
      break;
    }
    case 'agent:tool_result': {
      startClaudeRunTimer(false);
      const toolName = event.data.toolUseId ? toolNameByUseId.get(event.data.toolUseId) : null;
      const isError = Boolean(event.data.isError);
      addTraceBubble(
        'result',
        `${subagentPrefix(event.data)}${isError ? '✖' : '✔'} ${toolName ? `${toolName} ` : ''}${isError ? 'gagal' : 'selesai'}`,
        event.data.output || '(tanpa output)',
        { isError },
      );
      if (event.data.toolUseId) toolNameByUseId.delete(event.data.toolUseId);
      break;
    }
    case 'agent:tool_progress': {
      const secs = Number(event.data?.elapsedSeconds) || 0;
      const retry = event.data?.retry;
      if (retry) {
        showProgress(`⟳ ${event.data.toolName || 'tool'} retry ${retry.attempt}/${retry.max_retries} (${secs}s)`);
      } else if (event.data?.heartbeat) {
        showProgress(`⏳ ${event.data.toolName || 'tool'} berjalan… (${secs}s)`);
      }
      break;
    }
    case 'agent:tool_summary':
      if (event.data?.summary) {
        addTraceBubble('summary', '📋 Ringkasan tool', event.data.summary);
      }
      break;
    case 'agent:system': {
      const data = event.data || {};
      const body = formatSystemTrace(data);
      addTraceBubble('system', traceTitleForSystem(data), body);
      break;
    }
    case 'agent:permission_request':
      claudePermissionRequestId = event.data.requestId;
      showInlineApproval({
        toolName: event.data.toolName,
        operation: event.data.operation || event.data.targetPath || event.data.description,
        targetPath: event.data.targetPath,
        decisionReason: event.data.decisionReason,
        risk: event.data.risk,
      });
      activateClaudeApprovalVoice();
      speakAgentNotice('アクセスが必要だよ');
      break;
    case 'agent:permission_resolved':
      deactivateClaudeApprovalVoice();
      hideInlineApproval();
      claudePermissionRequestId = null;
      break;
    case 'agent:completed': {
      const fallbackMs = stopClaudeRunTimer();
      const durationMs = typeof event.data?.durationMs === 'number' ? event.data.durationMs : fallbackMs;
      const summary = formatClaudeUsageSummary(event.data?.usage || claudeLatestUsage, durationMs);
      claudeLatestUsage = null;
      hideProgress();
      hideTokenUsage();
      setThinkingStep(null);
      setState('listening');
      claudeCurrentTaskId = null;
      resetLiveTrace();
      addMessage('assistant', '完了したよ。', summary ? `DONE (${summary})` : 'DONE');
      speakAgentNotice('作業が終わったよ');
      break;
    }
    case 'agent:failed': {
      const fallbackMs = stopClaudeRunTimer();
      const durationMs = typeof event.data?.durationMs === 'number' ? event.data.durationMs : fallbackMs;
      const summary = formatClaudeUsageSummary(event.data?.usage || claudeLatestUsage, durationMs);
      claudeLatestUsage = null;
      hideProgress();
      hideTokenUsage();
      setThinkingStep(null);
      setState('listening');
      claudeCurrentTaskId = null;
      resetLiveTrace();
      if (event.data?.error) {
        addTraceBubble('error', '✖ Task gagal', event.data.error, { isError: true });
      }
      addMessage('assistant', '失敗したよ。', summary ? `FAILED (${summary})` : 'FAILED');
      break;
    }
    case 'agent:cancelled': {
      const fallbackMs = stopClaudeRunTimer();
      const durationMs = typeof event.data?.durationMs === 'number' ? event.data.durationMs : fallbackMs;
      const summary = formatClaudeUsageSummary(event.data?.usage || claudeLatestUsage, durationMs);
      claudeLatestUsage = null;
      deactivateClaudeApprovalVoice();
      hideInlineApproval();
      hideProgress();
      hideTokenUsage();
      setThinkingStep(null);
      setState('listening');
      claudeCurrentTaskId = null;
      resetLiveTrace();
      if (summary) {
        addMessage('assistant', 'キャンセルしたよ。', `Dibatalkan (${summary})`);
      }
      break;
    }
  }
});

initializeClaudeApprovalMode();
ensureClaudeChatSession().catch((err) => console.warn('[Claude workspace]', err.message));

// ─── Animation loop ──────────────────────────────────────────────────────────

const clock = new THREE.Clock();
let restPoseApplied = false;

// Idle poses only need ~30 fps — running the full 3D scene at 60 fps forever
// is the main continuous GPU/CPU drain. Speaking/lipsync still renders at the
// display rate. When the window is hidden, the loop fully parks itself.
const IDLE_FRAME_INTERVAL = 1 / 30;
let renderAccumulator = 0;
let animationPaused = false;

function animate() {
  if (animationPaused) return;

  requestAnimationFrame(animate);

  // Accumulate real elapsed time across skipped frames so animations still run
  // at the correct speed (previously skipped deltas were dropped, halving the
  // animation speed while idle).
  const rawDelta = clock.getDelta();
  renderAccumulator += rawDelta;

  // Skip frames while idle to halve the render cost.
  if (appState !== 'speaking' && renderAccumulator < IDLE_FRAME_INTERVAL) return;

  const delta = Math.min(renderAccumulator, 0.1);
  renderAccumulator = 0;
  const elapsed = clock.elapsedTime;

  if (vrm) {
    if (!restPoseApplied && boneLeftArm) {
      setGesture('idleS');
      startIdleVariation();
      restPoseApplied = true;
    }

    updateBlink(elapsed, delta);
    updateEarTwitch(elapsed);

    const breathe = Math.sin(elapsed * 1.6) * 0.012;

    if (boneSpine) boneSpine.rotation.x = breathe * 0.6;
    if (boneChest) boneChest.rotation.x = breathe;
    if (boneUpperChest) boneUpperChest.rotation.x = breathe * 0.8;

    const speaking = appState === 'speaking';
    const swayAmplitude = speaking ? 0.027 : 0.018;
    const sway = Math.sin(elapsed * (speaking ? 1.35 : 1.05)) * swayAmplitude;

    if (boneHips) boneHips.rotation.z = THREE.MathUtils.lerp(boneHips.rotation.z, sway, 0.08);
    if (boneSpine) boneSpine.rotation.z = THREE.MathUtils.lerp(boneSpine.rotation.z, sway * 0.5, 0.08);

    const emotionHeadMod =
      activeEmotion === 'happy' || activeEmotion === 'playful' ? 1.15
        : activeEmotion === 'sad' || activeEmotion === 'lonely' ? 0.7
          : 1.0;

    const headY = (
      Math.sin(elapsed * (speaking ? 1.1 : 0.7) + 1.2) * (speaking ? 0.075 : 0.06) +
      Math.sin(elapsed * (speaking ? 2.0 : 1.4) + 0.3) * (speaking ? 0.035 : 0.025)
    ) * emotionHeadMod;

    const headX = (
      Math.sin(elapsed * (speaking ? 1.0 : 0.55) + 2.1) * (speaking ? 0.065 : 0.04) +
      breathe * 0.4
    ) * emotionHeadMod;

    const headZ =
      Math.sin(elapsed * (speaking ? 0.85 : 0.5) + 0.8) *
      (speaking ? 0.025 : 0.015) * emotionHeadMod;

    const action = updateHeadAction();
    const reactionTarget = STATE_REACTIONS[appState] || STATE_REACTIONS.idle;
    const reactEase = Math.min(1, 4.0 * delta);

    stateReaction.lean = THREE.MathUtils.lerp(stateReaction.lean, reactionTarget.lean, reactEase);
    stateReaction.headTiltZ = THREE.MathUtils.lerp(stateReaction.headTiltZ, reactionTarget.headTiltZ, reactEase);
    stateReaction.headUp = THREE.MathUtils.lerp(stateReaction.headUp, reactionTarget.headUp, reactEase);

    const leanPulse = Math.sin(elapsed * 0.9) * 0.008;

    if (boneUpperChest) boneUpperChest.rotation.x += stateReaction.lean + leanPulse;
    if (boneChest) boneChest.rotation.x += (stateReaction.lean + leanPulse) * 0.5;

    updateGaze(elapsed, delta);

    if (boneHead) {
      boneHead.rotation.y = THREE.MathUtils.lerp(boneHead.rotation.y, headY + action.y, 0.14);
      boneHead.rotation.x = THREE.MathUtils.lerp(boneHead.rotation.x, headX + action.x + stateReaction.headUp, 0.14);
      boneHead.rotation.z = THREE.MathUtils.lerp(boneHead.rotation.z, headZ + stateReaction.headTiltZ, 0.08);
    }

    if (boneNeck) {
      boneNeck.rotation.y = THREE.MathUtils.lerp(boneNeck.rotation.y, (headY + action.y) * 0.4, 0.08);
      boneNeck.rotation.x = THREE.MathUtils.lerp(boneNeck.rotation.x, (headX + action.x + stateReaction.headUp) * 0.3, 0.08);
      boneNeck.rotation.z = THREE.MathUtils.lerp(boneNeck.rotation.z, stateReaction.headTiltZ * 0.6, 0.08);
    }

    applyGesturePose(currentGesture, 0.08);
    updateEmotions(delta);

    if (vrm.expressionManager) {
      if (lipsyncActive && lipsyncAnalyser) {
        updateLipsyncSample(lipsyncAnalyser, lipsyncData);
        const mouthCycle = Math.sin(elapsed * 12) * 0.15 + 0.85;
        vrm.expressionManager.setValue('aa', lipsyncVolume * 0.9 * mouthCycle);
      } else {
        const cur = vrm.expressionManager.getValue('aa') ?? 0;
        vrm.expressionManager.setValue('aa', cur * 0.75);
      }
    }

    vrm.update(delta);
  }

  renderer.render(scene, camera);
}

animate();

// Park the render loop entirely while the window is hidden/minimized so the
// GPU and CPU go idle; resume cleanly on return (reset the clock so the pose
// doesn't jump by the time spent hidden).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    animationPaused = true;
  } else if (animationPaused) {
    animationPaused = false;
    clock.getDelta(); // discard the elapsed hidden time
    renderAccumulator = 0;
    animate();
  }
});