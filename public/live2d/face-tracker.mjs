// MorphoGem Offline MediaPipe Face Landmarker Tracker (pure ESM, zero network calls)
// Loads bundled local vendor/mediapipe/tasks-vision/0.10.14 & face_landmarker.task.
// Gracefully falls back from GPU delegate -> CPU delegate -> lightweight skin-centroid tracker.

import { clamp } from './rig-evaluator.mjs';

const DEG = Math.PI / 180;
const MP_VER = '0.10.14';
const MP_VISION_DIR = new URL(`../vendor/mediapipe/tasks-vision/${MP_VER}/`, import.meta.url).href.replace(/\?.*$/, '');
const MP_MODEL_PATH = new URL('../vendor/mediapipe/face_landmarker/float16/1/face_landmarker.task', import.meta.url).href.replace(/\?.*$/, '');

export const DEFAULT_FACE_SAMPLE = Object.freeze({
  ParamAngleX: 0,
  ParamAngleY: 0,
  ParamAngleZ: 0,
  ParamBodyAngleX: 0,
  ParamEyeLOpen: 1,
  ParamEyeROpen: 1,
  ParamEyeBallX: 0,
  ParamEyeBallY: 0,
  ParamBrowLY: 0,
  ParamBrowRY: 0,
  ParamMouthOpenY: 0,
  ParamMouthForm: 0,
  ParamMouthVowelE: 0,
  ParamMouthVowelO: 0,
  faceDetected: false,
  backend: 'idle', // 'mediapipe-gpu' | 'mediapipe-cpu' | 'fallback-skin' | 'idle'
});

/**
 * Pure helper to map MediaPipe 4x4 column-major facialTransformationMatrix + 52 ARKit blendshapes
 * into standard Live2D / Kinetic2D parameters. Exported for testing.
 */
export function solveFaceParamsFromMediaPipe(matrixData, blendshapes, { mirror = true } = {}) {
  const b = {};
  if (Array.isArray(blendshapes)) {
    for (const c of blendshapes) {
      if (c && c.categoryName) b[c.categoryName] = c.score || 0;
    }
  } else if (blendshapes && typeof blendshapes === 'object') {
    Object.assign(b, blendshapes);
  }

  const s = mirror ? 1 : -1;
  let yaw = 0;
  let pitch = 0;
  let roll = 0;
  if (matrixData && matrixData.length >= 16) {
    // Column-major 4x4 matrix from MediaPipe Face Landmarker
    yaw = clamp((Math.atan2(matrixData[8], matrixData[10]) / DEG) * -s * 1.15, -30, 30);
    pitch = clamp((Math.asin(clamp(-matrixData[9], -1, 1)) / DEG) * -1.15, -30, 30);
    roll = clamp((Math.atan2(matrixData[1], matrixData[5]) / DEG) * s, -30, 30);
  }

  // Independent eye blink with deadzone so natural eyelids don't droop at rest
  const eyeOpen = blinkScore => 1 - clamp((blinkScore - 0.14) / 0.48, 0, 1);
  const leftSide = mirror ? 'Right' : 'Left';
  const rightSide = mirror ? 'Left' : 'Right';
  const eyeLOpen = eyeOpen(b[`eyeBlink${leftSide}`] || 0);
  const eyeROpen = eyeOpen(b[`eyeBlink${rightSide}`] || 0);

  // Eye gaze X/Y
  const lookLeft = (b.eyeLookOutLeft || 0) + (b.eyeLookInRight || 0);
  const lookRight = (b.eyeLookInLeft || 0) + (b.eyeLookOutRight || 0);
  const gazeX = clamp((lookRight - lookLeft) * 0.9 * s, -1, 1);
  const lookUp = (b.eyeLookUpLeft || 0) + (b.eyeLookUpRight || 0);
  const lookDown = (b.eyeLookDownLeft || 0) + (b.eyeLookDownRight || 0);
  const gazeY = clamp((lookUp - lookDown) * 0.85, -1, 1);

  // Independent brows
  const innerUp = b.browInnerUp || 0;
  const browLY = clamp(
    innerUp * 0.95 + (b[`browOuterUp${leftSide}`] || 0) * 0.75 - (b[`browDown${leftSide}`] || 0) * 1.15,
    -1,
    1
  );
  const browRY = clamp(
    innerUp * 0.95 + (b[`browOuterUp${rightSide}`] || 0) * 0.75 - (b[`browDown${rightSide}`] || 0) * 1.15,
    -1,
    1
  );

  // Mouth open, smile/frown form, and vowel cues
  const smile = ((b.mouthSmileLeft || 0) + (b.mouthSmileRight || 0)) * 0.5;
  const frown = ((b.mouthFrownLeft || 0) + (b.mouthFrownRight || 0)) * 0.5;
  const stretch = ((b.mouthStretchLeft || 0) + (b.mouthStretchRight || 0)) * 0.5;
  const pucker = b.mouthPucker || 0;
  const funnel = b.mouthFunnel || 0;
  const mouthOpenY = clamp((b.jawOpen || 0) * 1.65, 0, 1);
  const mouthForm = clamp(smile * 1.35 - frown * 0.9 - pucker * 0.35, -1, 1);
  const vowelE = clamp((smile * 0.65 + stretch * 0.9) * clamp(mouthOpenY * 1.6 + 0.25, 0, 1), 0, 1);
  const vowelO = clamp((pucker * 0.85 + funnel * 1.1) * clamp(mouthOpenY * 1.5 + 0.2, 0, 1), 0, 1);

  return {
    ParamAngleX: yaw,
    ParamAngleY: pitch,
    ParamAngleZ: roll,
    ParamBodyAngleX: clamp(yaw * 0.35, -10, 10),
    ParamEyeLOpen: eyeLOpen,
    ParamEyeROpen: eyeROpen,
    ParamEyeBallX: gazeX,
    ParamEyeBallY: gazeY,
    ParamBrowLY: browLY,
    ParamBrowRY: browRY,
    ParamMouthOpenY: mouthOpenY,
    ParamMouthForm: mouthForm,
    ParamMouthVowelE: vowelE,
    ParamMouthVowelO: vowelO,
    faceDetected: true,
  };
}

let cachedLandmarkerPromise = null;

async function loadOfflineMediaPipeLandmarker() {
  if (cachedLandmarkerPromise) return cachedLandmarkerPromise;
  cachedLandmarkerPromise = (async () => {
    const mp = await import(MP_VISION_DIR + 'vision_bundle.mjs');
    const fileset = await mp.FilesetResolver.forVisionTasks(MP_VISION_DIR + 'wasm');
    try {
      const lm = await mp.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MP_MODEL_PATH,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
      return { landmarker: lm, backend: 'mediapipe-gpu' };
    } catch {
      const lm = await mp.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MP_MODEL_PATH,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
      return { landmarker: lm, backend: 'mediapipe-cpu' };
    }
  })().catch(err => {
    cachedLandmarkerPromise = null;
    throw err;
  });
  return cachedLandmarkerPromise;
}

export class FaceTracker {
  constructor() {
    this.active = false;
    this.mirror = true;
    this.backend = 'idle';
    this.statusMessage = '';
    this._session = 0;
    this._stream = null;
    this._video = null;
    this._landmarker = null;
    this._lastVideoTime = -1;
    this._raf = 0;

    // Fallback skin-centroid scratch canvas
    this._skinCanvas = null;
    this._skinCtx = null;
    this._skinBaseline = null;
    this._blinkClock = 0;

    // Smoothed output state
    this._current = { ...DEFAULT_FACE_SAMPLE };
  }

  /**
   * Start webcam face tracking.
   * Options: { videoEl?, mirror?, onStatus?, onSample? }
   */
  async start(options = {}) {
    this.stop();
    const session = this._session;
    try {
      return await this._startCamera(session, options);
    } catch (err) {
      // A late permission denial or play() rejection belongs to the old
      // preview. Never clear a new stream attached to the same video element.
      if (session !== this._session) return { backend: 'idle' };
      this.stop();
      throw err;
    }
  }

  async _startCamera(session, { videoEl = null, mirror = true, onStatus = null, onSample = null }) {
    this.mirror = mirror;
    this._lastVideoTime = -1;
    this._skinBaseline = null;
    this._current = { ...DEFAULT_FACE_SAMPLE };

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Webcam API (navigator.mediaDevices.getUserMedia) is unavailable in this browser.');
    }

    onStatus?.({ state: 'loading', backend: 'loading', message: 'Initializing webcam & offline MediaPipe model...' });
    if (session !== this._session) return { backend: 'idle' };

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false,
    });

    if (session !== this._session) {
      stream.getTracks().forEach(t => t.stop());
      return { backend: 'idle' };
    }

    // stop() must be able to release the device while playback is pending.
    this._stream = stream;
    const video = videoEl || document.createElement('video');
    this._video = video;
    video.playsInline = true;
    video.muted = true;
    video.autoplay = true;
    video.srcObject = stream;
    await video.play();

    if (session !== this._session) return { backend: 'idle' };

    // Try offline MediaPipe Face Landmarker first; degrade gracefully if WASM/WebGL fails
    let model, loadError;
    try { model = await loadOfflineMediaPipeLandmarker(); }
    catch (err) { loadError = err; }
    if (session !== this._session) return { backend: 'idle' };
    if (model) {
      const { landmarker, backend } = model;
      this._landmarker = landmarker;
      this.backend = backend;
      this.statusMessage = backend === 'mediapipe-gpu'
        ? 'Offline MediaPipe Face Landmarker (GPU)'
        : 'Offline MediaPipe Face Landmarker (CPU)';
      onStatus?.({ state: 'ready', backend, message: this.statusMessage });
    } else {
      console.warn('[MorphoGem FaceTracker] Offline MediaPipe load failed, using lightweight skin-centroid fallback:', loadError);
      this._landmarker = null;
      this.backend = 'fallback-skin';
      this._skinCanvas = document.createElement('canvas');
      this._skinCanvas.width = 96;
      this._skinCanvas.height = 72;
      this._skinCtx = this._skinCanvas.getContext('2d', { willReadFrequently: true });
      this.statusMessage = 'Fallback skin-centroid tracker (WASM unavailable)';
      onStatus?.({ state: 'fallback', backend: 'fallback-skin', message: this.statusMessage, error: loadError });
    }

    if (session !== this._session) return { backend: 'idle' };
    this.active = true;
    let lastTs = performance.now();

    const loop = now => {
      if (session !== this._session || !this.active) return;
      const dt = Math.min(0.1, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      if (this._video && this._video.readyState >= 2 && this._video.currentTime !== this._lastVideoTime) {
        this._lastVideoTime = this._video.currentTime;
        let raw = null;
        if (this._landmarker) {
          raw = this._detectMediaPipe(now);
        } else {
          raw = this._detectSkinFallback(dt);
        }
        if (raw) {
          this._smoothIntoCurrent(raw, dt);
          onSample?.({ ...this._current });
        }
      }

      if (session === this._session) this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);

    return { backend: this.backend, message: this.statusMessage };
  }

  _detectMediaPipe(timestampMs) {
    try {
      const res = this._landmarker.detectForVideo(this._video, timestampMs);
      if (!res?.faceBlendshapes?.length) {
        return { ...this._current, faceDetected: false };
      }
      const cats = res.faceBlendshapes[0].categories;
      const mat = res.facialTransformationMatrixes?.[0]?.data || null;
      return solveFaceParamsFromMediaPipe(mat, cats, { mirror: this.mirror });
    } catch {
      return null;
    }
  }

  _detectSkinFallback(dt) {
    if (!this._skinCtx || !this._video) return null;
    const w = this._skinCanvas.width;
    const h = this._skinCanvas.height;
    this._skinCtx.drawImage(this._video, 0, 0, w, h);
    const img = this._skinCtx.getImageData(0, 0, w, h).data;

    let sumX = 0;
    let sumY = 0;
    let sumXX = 0;
    let sumXY = 0;
    let count = 0;
    for (let y = 4; y < h - 4; y++) {
      for (let x = 4; x < w - 4; x++) {
        const i = (y * w + x) * 4;
        const r = img[i];
        const g = img[i + 1];
        const b = img[i + 2];
        // Simple YCbCr skin-tone heuristic
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
        if (cr >= 133 && cr <= 173 && cb >= 77 && cb <= 127 && r > 60) {
          sumX += x;
          sumY += y;
          sumXX += x * x;
          sumXY += x * y;
          count++;
        }
      }
    }

    if (count < 40) {
      return { ...this._current, faceDetected: false };
    }

    const cx = sumX / count / w; // 0..1
    const cy = sumY / count / h; // 0..1
    if (!this._skinBaseline) {
      this._skinBaseline = { cx, cy };
    } else {
      // Slow drift calibration
      this._skinBaseline.cx += (cx - this._skinBaseline.cx) * 0.008;
      this._skinBaseline.cy += (cy - this._skinBaseline.cy) * 0.008;
    }

    const s = this.mirror ? -1 : 1;
    const dx = (cx - this._skinBaseline.cx) * s;
    const dy = -(cy - this._skinBaseline.cy);
    const yaw = clamp(dx * 110, -28, 28);
    const pitch = clamp(dy * 95, -24, 24);
    const covXY = sumXY / count - (sumX / count) * (sumY / count);
    const varX = Math.max(1, sumXX / count - (sumX / count) * (sumX / count));
    const roll = clamp((covXY / varX) * 14 * s, -18, 18);

    // Gentle periodic auto-blink in fallback mode
    this._blinkClock += dt;
    const phase = this._blinkClock % 3.8;
    const blink = phase > 3.62 ? Math.sin(((phase - 3.62) / 0.18) * Math.PI) : 0;
    const open = clamp(1 - blink, 0, 1);

    return {
      ParamAngleX: yaw,
      ParamAngleY: pitch,
      ParamAngleZ: roll,
      ParamBodyAngleX: clamp(yaw * 0.3, -10, 10),
      ParamEyeLOpen: open,
      ParamEyeROpen: open,
      ParamEyeBallX: clamp(yaw / 32, -0.8, 0.8),
      ParamEyeBallY: clamp(pitch / 32, -0.8, 0.8),
      ParamBrowLY: clamp(pitch / 45, -0.5, 0.5),
      ParamBrowRY: clamp(pitch / 45, -0.5, 0.5),
      ParamMouthOpenY: 0,
      ParamMouthForm: 0.15,
      ParamMouthVowelE: 0,
      ParamMouthVowelO: 0,
      faceDetected: true,
    };
  }

  _smoothIntoCurrent(raw, dt) {
    const kHead = 1 - Math.exp(-16 * dt);
    const kEye = 1 - Math.exp(-38 * dt);
    const kMouth = 1 - Math.exp(-26 * dt);
    const lerpKey = (key, k) => {
      this._current[key] += ((raw[key] ?? 0) - this._current[key]) * k;
    };

    lerpKey('ParamAngleX', kHead);
    lerpKey('ParamAngleY', kHead);
    lerpKey('ParamAngleZ', kHead);
    lerpKey('ParamBodyAngleX', kHead * 0.65);
    lerpKey('ParamEyeLOpen', kEye);
    lerpKey('ParamEyeROpen', kEye);
    lerpKey('ParamEyeBallX', kMouth);
    lerpKey('ParamEyeBallY', kMouth);
    lerpKey('ParamBrowLY', kHead);
    lerpKey('ParamBrowRY', kHead);
    lerpKey('ParamMouthOpenY', kMouth);
    lerpKey('ParamMouthForm', kHead);
    lerpKey('ParamMouthVowelE', kMouth);
    lerpKey('ParamMouthVowelO', kMouth);
    this._current.faceDetected = Boolean(raw.faceDetected);
    this._current.backend = this.backend;
  }

  getLatestSample() {
    return { ...this._current };
  }

  setMirror(mirror) {
    this.mirror = Boolean(mirror);
  }

  stop() {
    this._session++;
    this.active = false;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    const stream = this._stream, video = this._video;
    this._stream = this._video = this._landmarker = null;
    this._skinCanvas = this._skinCtx = null;
    stream?.getTracks().forEach(t => t.stop());
    if (video && video.srcObject === stream) {
      try { video.pause(); } catch { /* already detached */ }
      video.srcObject = null;
    }
    this.backend = 'idle';
    this.statusMessage = '';
    this._current = { ...DEFAULT_FACE_SAMPLE };
  }
}
