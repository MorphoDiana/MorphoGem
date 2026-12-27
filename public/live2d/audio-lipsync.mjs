// MorphoGem Real-Time Audio LipSync Engine (pure ESM, zero external deps)
// Combines LPC vocal-tract formant (F1/F2) AEIOU analysis (Keshin2D-inspired) with
// fast multi-band envelope tracking (Kinetic2D-inspired) + built-in Demo Speech mode.

import { clamp } from './rig-evaluator.mjs';

const VOWELS = ['a', 'i', 'u', 'e', 'o'];
// Reference vocal-tract formant centers [F1, F2] in Hz (scaled slightly upward for anime/neutral voice)
const BASE_FORMANTS = {
  a: [780, 1250],
  i: [290, 2300],
  u: [330, 1350],
  e: [480, 1900],
  o: [480, 850],
};

const NOISE_GATE = 0.012;
const GAIN = 7.5;
const BAND_FLOOR = 0.16;

export const SILENCE_LIP_SAMPLE = Object.freeze({
  mouthOpenY: 0,
  mouthForm: 0,
  vowelE: 0,
  vowelO: 0,
  vowels: { a: 0, i: 0, u: 0, e: 0, o: 0 },
  rms: 0,
});

// Demo speech syllables: [durationSec, a, i, u, e, o]
const DEMO_SYLLABLES = [
  [0.24, 0.92, 0.00, 0.00, 0.05, 0.00], // A
  [0.20, 0.10, 0.85, 0.00, 0.25, 0.00], // I
  [0.24, 0.10, 0.00, 0.15, 0.00, 0.90], // O
  [0.14, 0.00, 0.00, 0.00, 0.00, 0.00], // breath pause
  [0.22, 0.45, 0.00, 0.00, 0.78, 0.00], // E
  [0.21, 0.08, 0.00, 0.82, 0.00, 0.35], // U
  [0.23, 0.88, 0.00, 0.00, 0.12, 0.00], // A
  [0.19, 0.15, 0.30, 0.00, 0.80, 0.00], // E
  [0.24, 0.12, 0.00, 0.10, 0.00, 0.85], // O
  [0.42, 0.00, 0.00, 0.00, 0.00, 0.00], // rest pause
];
const DEMO_TOTAL_SEC = DEMO_SYLLABLES.reduce((s, row) => s + row[0], 0);

/** Autocorrelation + Levinson-Durbin Linear Predictive Coding (LPC) */
export function computeLpc(signal, order) {
  const n = signal.length;
  const R = new Float64Array(order + 1);
  for (let k = 0; k <= order; k++) {
    let s = 0;
    for (let i = k; i < n; i++) s += signal[i] * signal[i - k];
    R[k] = s;
  }
  if (R[0] < 1e-9) return null;
  R[0] *= 1.0001; // white-noise ridge for numerical stability

  const a = new Float64Array(order + 1);
  const tmp = new Float64Array(order + 1);
  a[0] = 1;
  let E = R[0];
  for (let i = 1; i <= order; i++) {
    let acc = R[i];
    for (let j = 1; j < i; j++) acc += a[j] * R[i - j];
    const k = -acc / E;
    tmp.set(a);
    for (let j = 1; j < i; j++) a[j] = tmp[j] + k * tmp[i - j];
    a[i] = k;
    E *= 1 - k * k;
    if (E <= 1e-12) return null;
  }
  return a;
}

/** Extract formant spectral peaks (F1, F2) from LPC coefficients */
export function extractFormantPeaks(a, sampleRate) {
  const order = a.length - 1;
  const peaks = [];
  let p2 = 0;
  let p1 = 0;
  for (let f = 160; f <= 3500; f += 25) {
    const w = (2 * Math.PI * f) / sampleRate;
    let re = 1;
    let im = 0;
    for (let k = 1; k <= order; k++) {
      re += a[k] * Math.cos(k * w);
      im -= a[k] * Math.sin(k * w);
    }
    const power = 1 / Math.max(1e-12, re * re + im * im);
    if (p1 > p2 && p1 >= power && f > 210) {
      peaks.push([f - 25, p1]);
    }
    p2 = p1;
    p1 = power;
  }
  let f1 = 0;
  let f2 = 0;
  const c1 = peaks.find(p => p[0] >= 220 && p[0] <= 1150);
  if (c1) {
    f1 = c1[0];
    let best = null;
    for (const q of peaks) {
      if (q[0] >= Math.max(f1 + 250, 680) && q[0] <= 3000 && (!best || q[1] > best[1])) {
        best = q;
      }
    }
    if (best) f2 = best[0];
  }
  return { f1, f2 };
}

export class AudioLipSync {
  constructor() {
    this.mode = 'off'; // 'off' | 'mic' | 'demo'
    this._stream = null;
    this._context = null;
    this._raf = 0;
    this._session = 0;
    this._listener = null;
    this._current = {
      mouthOpenY: 0,
      mouthForm: 0,
      vowelE: 0,
      vowelO: 0,
      vowels: { a: 0, i: 0, u: 0, e: 0, o: 0 },
      rms: 0,
    };
  }

  isActive() {
    return this.mode !== 'off';
  }

  getMode() {
    return this.mode;
  }

  getLatestSample() {
    return {
      ...this._current,
      vowels: { ...this._current.vowels },
    };
  }

  async startMic(onSample) {
    this.stop();
    const session = this._session;
    try {
      return await this._openMic(session, onSample);
    } catch (err) {
      if (session !== this._session) return false;
      this.stop();
      throw err;
    }
  }

  async _openMic(session, onSample) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API is unavailable in this browser or context.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });

    if (session !== this._session) {
      stream.getTracks().forEach(t => t.stop());
      return false;
    }

    // Own resources as soon as they exist so a failed setup or a mode
    // change during resume() can release both the device and the context.
    this._stream = stream;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const context = new AudioCtx();
    this._context = context;
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.35;
    context.createMediaStreamSource(stream).connect(analyser);
    await context.resume();
    if (session !== this._session) return false;

    this._listener = onSample;
    this.mode = 'mic';

    const wave = new Float32Array(analyser.fftSize);
    const spectrum = new Uint8Array(analyser.frequencyBinCount);
    const sampleRate = context.sampleRate || 48000;
    const hzPerBin = sampleRate / analyser.fftSize;

    // Decimation setup for ~11kHz LPC vocal-tract analysis
    const dec = Math.max(1, Math.round(sampleRate / 11025));
    const fsDec = sampleRate / dec;
    const lpcLen = Math.floor(wave.length / dec);
    const lpcBuf = new Float64Array(lpcLen);
    const lpcOrder = Math.round(fsDec / 1000) + 3;
    const voiceScale = 1.12;

    const bandAvg = (fromHz, toHz) => {
      const a = Math.max(0, Math.floor(fromHz / hzPerBin));
      const b = Math.min(spectrum.length - 1, Math.ceil(toHz / hzPerBin));
      let sum = 0;
      for (let i = a; i <= b; i++) sum += spectrum[i];
      return sum / Math.max(1, b - a + 1) / 255;
    };
    const bandLevel = (fromHz, toHz) => clamp((bandAvg(fromHz, toHz) - BAND_FLOOR) / (1 - BAND_FLOOR), 0, 1);
    const follow = (cur, target) => cur + (target - cur) * (target > cur ? 0.58 : 0.24);

    let smoothF1 = 0;
    let smoothF2 = 0;
    let lastTs = performance.now();

    const loop = now => {
      if (session !== this._session) return;
      const dt = clamp((now - lastTs) / 1000, 0.001, 0.1);
      lastTs = now;

      analyser.getFloatTimeDomainData(wave);
      analyser.getByteFrequencyData(spectrum);

      let sumSq = 0;
      let zeroCrossings = 0;
      for (let i = 0; i < wave.length; i++) {
        sumSq += wave[i] * wave[i];
        if (i > 0 && (wave[i] >= 0) !== (wave[i - 1] >= 0)) zeroCrossings++;
      }
      const rms = Math.sqrt(sumSq / wave.length);
      const zcr = (zeroCrossings * sampleRate) / (2 * wave.length);
      const loudness = clamp(Math.max(0, rms - NOISE_GATE) * GAIN, 0, 1);

      // 1. Multi-band energy cues (fast fallback & reinforcement)
      const low = bandLevel(180, 550);
      const mid = bandLevel(550, 1500) * 1.15;
      const high = bandLevel(1500, 3600) * 1.5;
      const bandSum = low + mid + high;
      let bandE = 0;
      let bandO = 0;
      if (loudness > 0.02 && bandSum > 0.02) {
        bandE = clamp((high / bandSum - 0.3) * 3.8, 0, 1);
        bandO = clamp((low / bandSum - 0.42) * 3.8, 0, 1) * (1 - bandE);
      }

      // 2. LPC formant vowel weights (a, i, u, e, o)
      const vw = this._current.vowels;
      let usedFormant = false;
      if (loudness > 0.04 && zcr < 3200) {
        let prev = 0;
        for (let i = 0; i < lpcLen; i++) {
          let avg = 0;
          for (let j = 0; j < dec; j++) avg += wave[i * dec + j];
          avg /= dec;
          // Pre-emphasis + Hamming window
          lpcBuf[i] = (avg - 0.97 * prev) * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / Math.max(1, lpcLen - 1)));
          prev = avg;
        }
        const coeffs = computeLpc(lpcBuf, lpcOrder);
        if (coeffs) {
          const { f1, f2 } = extractFormantPeaks(coeffs, fsDec);
          if (f1 > 0 && f2 > 0) {
            usedFormant = true;
            smoothF1 = smoothF1 ? smoothF1 + (f1 - smoothF1) * 0.45 : f1;
            smoothF2 = smoothF2 ? smoothF2 + (f2 - smoothF2) * 0.45 : f2;
            const rawW = {};
            let totalW = 0;
            for (const v of VOWELS) {
              const df1 = Math.log(smoothF1 / (BASE_FORMANTS[v][0] * voiceScale));
              const df2 = Math.log(smoothF2 / (BASE_FORMANTS[v][1] * voiceScale));
              rawW[v] = Math.exp(-(df1 * df1 + df2 * df2) / (2 * 0.22 * 0.22)) + 1e-6;
              totalW += rawW[v];
            }
            const kV = 1 - Math.exp(-dt / 0.055);
            for (const v of VOWELS) {
              vw[v] += (rawW[v] / totalW - vw[v]) * kV;
            }
          }
        }
      }

      if (!usedFormant) {
        const decay = 1 - Math.exp(-dt / 0.08);
        vw.a += (loudness * (1 - Math.max(bandE, bandO)) - vw.a) * decay;
        vw.e += (loudness * bandE - vw.e) * decay;
        vw.o += (loudness * bandO - vw.o) * decay;
        vw.i += (0 - vw.i) * decay;
        vw.u += (0 - vw.u) * decay;
      }

      const vowelE = clamp(usedFormant ? (vw.e + vw.i * 0.65) * 0.7 + bandE * 0.3 : bandE, 0, 1);
      const vowelO = clamp(usedFormant ? (vw.o + vw.u * 0.75) * 0.7 + bandO * 0.3 : bandO, 0, 1);
      const openWeight = usedFormant
        ? (vw.a * 1.0 + vw.o * 0.8 + vw.e * 0.55 + vw.i * 0.38 + vw.u * 0.42)
        : (1 - 0.55 * Math.max(bandE, bandO));

      this._current.mouthOpenY = follow(this._current.mouthOpenY, clamp(loudness * (0.35 + 0.75 * openWeight), 0, 1));
      this._current.vowelE = follow(this._current.vowelE, loudness * vowelE);
      this._current.vowelO = follow(this._current.vowelO, loudness * vowelO);
      const targetForm = clamp((this._current.vowelE - this._current.vowelO) * 0.85, -1, 1);
      this._current.mouthForm += (targetForm - this._current.mouthForm) * 0.25;
      this._current.rms = clamp(rms, 0, 1);

      onSample?.(this.getLatestSample());
      if (session === this._session) this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
    return true;
  }

  /** Built-in synthetic AEIOU speech demo (works without any microphone) */
  startDemo(onSample) {
    this.stop();
    const session = this._session;
    this._listener = onSample;
    this.mode = 'demo';

    const startTs = performance.now();
    let lastTs = startTs;

    const loop = now => {
      if (session !== this._session) return;
      const dt = clamp((now - lastTs) / 1000, 0.001, 0.1);
      lastTs = now;

      let t = ((now - startTs) / 1000) % DEMO_TOTAL_SEC;
      let idx = 0;
      while (idx < DEMO_SYLLABLES.length - 1 && t >= DEMO_SYLLABLES[idx][0]) {
        t -= DEMO_SYLLABLES[idx][0];
        idx++;
      }
      const [dur, a, i, u, e, o] = DEMO_SYLLABLES[idx];
      const env = 0.62 + 0.38 * Math.sin(Math.PI * clamp(t / dur, 0, 1));
      const k = 1 - Math.exp(-24 * dt);

      const vw = this._current.vowels;
      vw.a += (a * env - vw.a) * k;
      vw.i += (i * env - vw.i) * k;
      vw.u += (u * env - vw.u) * k;
      vw.e += (e * env - vw.e) * k;
      vw.o += (o * env - vw.o) * k;

      const targetOpen = clamp((a * 0.95 + o * 0.72 + e * 0.55 + i * 0.38 + u * 0.42) * env, 0, 1);
      const targetE = clamp((e + i * 0.7) * env, 0, 1);
      const targetO = clamp((o + u * 0.75) * env, 0, 1);

      this._current.mouthOpenY += (targetOpen - this._current.mouthOpenY) * k;
      this._current.vowelE += (targetE - this._current.vowelE) * k;
      this._current.vowelO += (targetO - this._current.vowelO) * k;
      this._current.mouthForm = clamp((this._current.vowelE - this._current.vowelO) * 0.65, -1, 1);
      this._current.rms = clamp(targetOpen * 0.25, 0, 1);

      onSample?.(this.getLatestSample());
      if (session === this._session) this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  stop() {
    this._session++;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    if (this._stream) {
      this._stream.getTracks().forEach(t => t.stop());
      this._stream = null;
    }
    if (this._context) {
      void this._context.close().catch(() => {});
      this._context = null;
    }
    this.mode = 'off';
    this._current = {
      mouthOpenY: 0,
      mouthForm: 0,
      vowelE: 0,
      vowelO: 0,
      vowels: { a: 0, i: 0, u: 0, e: 0, o: 0 },
      rms: 0,
    };
    const listener = this._listener;
    this._listener = null;
    listener?.({
      ...SILENCE_LIP_SAMPLE,
      vowels: { ...SILENCE_LIP_SAMPLE.vowels },
    });
  }
}
