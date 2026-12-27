import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trackVideo} from '../public/workshop-video.mjs';

function browser(t, {duration = 1, pose, block = false} = {}) {
  const state = {closed: 0, timestamps: []};
  const video = new class extends EventTarget {
    duration = duration;
    videoWidth = 1920;
    videoHeight = 1080;
    set src(value) { state.url = value; queueMicrotask(() => this.dispatchEvent(new Event('loadeddata'))); }
    set currentTime(value) {state.time = value; queueMicrotask(() => this.dispatchEvent(new Event('seeked'))); }
    pause() {}
    removeAttribute(name) { state.removed = name; }
    load() {}
  }();
  class Canvas {
    constructor(width, height) {state.size = [width, height];}
    getContext() { return {drawImage() {}}; }
    transferToImageBitmap() { return {close() {state.closed++;}}; }
  }
  class Worker extends EventTarget {
    constructor(url) {super(); state.worker = url.pathname;}
    postMessage({frame, timestamp}) {
      if (frame) state.timestamps.push(timestamp);
      if (block && frame) return;
      const data = frame ? {points: pose(timestamp)} : {ready: true};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data})));
    }
    terminate() {state.terminated = true;}
  }
  for (const [key, value] of Object.entries({document: {createElement: () => video}, Worker, OffscreenCanvas: Canvas})) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable: true});
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  return state;
}

const clip = new Blob(['clip'], {type: 'video/webm'});
const pose = () => Array.from({length: 33}, (_, i) => ({x: -i * 0.01, y: 0.6, z: -1.1, visibility: 0.92}));

test('local video uses bounded samples, monotonic time, no invented poses and releases all resources', async t => {
  const state = browser(t, {duration: 91, pose: stamp => stamp === 0 ? null : pose()});
  const progress = [];
  const frames = await trackVideo(clip, {progress: value => progress.push(value)});
  assert.equal(frames.length, 449);
  assert.deepEqual(frames[0], {time: 1 / 15, points: pose()});
  assert.equal(frames.at(-1).time, 449 / 15);
  assert.deepEqual(state.size, [640, 360]);
  assert.ok(state.timestamps.every((ms, i) => ms === Math.round(i / 15 * 1000)));
  assert.equal(progress[0], 0);
  assert.equal(progress.at(-1), 100);
  assert.ok(progress.every((v, i) => !i || v >= progress[i - 1]));
  assert.equal(state.closed, 450);
  assert.equal(state.removed, 'src');
  assert.equal(state.terminated, true);
  assert.match(state.worker, /workshop-video-worker\.mjs$/);
  await assert.rejects(fetch(state.url));
});

test('aborting a pending inference stops the worker and decoder', async t => {
  const state = browser(t, {block: true});
  const controller = new AbortController();
  const result = trackVideo(clip, {signal: controller.signal});
  setImmediate(() => controller.abort());
  await assert.rejects(result, {name: 'AbortError'});
  assert.equal(state.terminated, true);
  assert.equal(state.closed, 1);
  assert.equal(state.removed, 'src');
  await assert.rejects(trackVideo(clip, {signal: controller.signal}), {name: 'AbortError'});
});

test('rejects non-file input and clips with malformed or insufficient poses', async t => {
  await assert.rejects(trackVideo('https://invalid.example/clip'));
  const state = browser(t, {pose: stamp => stamp < 100 ? pose() : pose().slice(1)});
  await assert.rejects(trackVideo(clip), /姿势帧不足|Too few usable poses/);
  assert.equal(state.terminated, true);
});

// Real decoder, model and worker. Record the built-in animated mannequin so no
// remote footage or personal data is needed for the end-to-end test.
async function exercise() {
  const {trackVideo} = await import('./workshop-video.mjs');
  async function record(canvas, draw, count) {
    // Request a frame for each completed draw. Under load an independent
    // capture timer can miss the paints and produce a header-only WebM.
    const stream = canvas.captureStream(0);
    const [track] = stream.getVideoTracks();
    try {
      const recorder = new MediaRecorder(stream, {mimeType: 'video/webm;codecs=vp8'});
      const chunks = [];
      let failure;
      recorder.onerror = e => {failure = e.error || Error('WebM recording failed');};
      recorder.ondataavailable = e => {if (e.data.size) chunks.push(e.data);};
      const stopped = new Promise(resolve => {recorder.onstop = resolve;});
      recorder.start();
      for (let i = 0; i < count; i++) {
        if (failure) throw failure;
        draw(i);
        track.requestFrame();
        await Promise.all([
          new Promise(resolve => requestAnimationFrame(resolve)),
          new Promise(resolve => setTimeout(resolve, 68)),
        ]);
      }
      if (failure) throw failure;
      recorder.stop();
      await stopped;
      if (failure) throw failure;
      if (!chunks.length) throw Error('No WebM frames recorded');
      return new Blob(chunks, {type: 'video/webm'});
    } finally {
      track.stop();
    }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', {alpha: false});
  const blank = await record(canvas, i => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#111111';
    ctx.fillRect(i * 9, 15, 40, 40);
  }, 18);
  let progress = 0;
  try {
    await trackVideo(blank, {progress: p => {progress = p;}});
    throw Error('A blank video unexpectedly produced a character.');
  } catch (error) {
    if (!/姿势帧不足|Too few usable poses/.test(error.message) || progress !== 99) throw error;
  }

  const {referenceFigure, jointTestMotion, compileVideo} = await import('./workshop-motion.mjs');
  const THREE = await import('./vendor/three.module.js');
  const {GLTFLoader} = await import('./vendor/GLTFLoader.js');
  const loader = new GLTFLoader();
  const {scene} = await loader.parseAsync(referenceFigure().buffer, '');
  const {animations} = await loader.parseAsync(jointTestMotion().buffer, '');
  const mixer = new THREE.AnimationMixer(scene);
  mixer.clipAction(animations[0]).play();
  const renderer = new THREE.WebGLRenderer({preserveDrawingBuffer: true});
  renderer.setSize(480, 480);
  renderer.setClearColor(0xfdfdfd);
  const camera = new THREE.OrthographicCamera(-1.08, 1.08, 1.08, -1.08, .03, 10);
  camera.position.set(0, .9, 4);
  camera.lookAt(0, .9, 0);
  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(.8, 1.8, 2);
  scene.add(key, new THREE.AmbientLight(0xffffff, 1));
  const video = await record(renderer.domElement, i => {
    mixer.setTime(i / 15);
    renderer.render(scene, camera);
  }, 27);
  renderer.dispose();
  const frames = await trackVideo(video);
  if (frames.some(f => f.points.length !== 33) || frames.length < 6) throw Error('Missing tracked joints');
  const result = await loader.parseAsync(compileVideo(frames).buffer, '');
  if (!result.animations[0]?.duration) throw Error('No animation clip survived the round trip');
  return 'ok';
}

const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('bundled MediaPipe runs in a Chromium worker on local WebM', {skip: !chrome, timeout: 60000}, async t => {
  const result = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (req.url === '/') return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(
      `<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>
       <script type="module">(${exercise})().catch(e=>e.stack).then(body=>fetch('/result',{method:'POST',body}))</script>`);
    if (req.url === '/result') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.end();
      result.resolve(body);
      return;
    }
    if (!/^\/(?:workshop-(?:video(?:-worker)?|motion|joints)\.mjs|i18n\.mjs|vendor\/[\w./-]+)$/.test(req.url) || req.url.includes('..')) {
      res.writeHead(404).end();
      return;
    }
    const mime = req.url.endsWith('.wasm') ? 'application/wasm' : req.url.endsWith('.task') ? 'application/octet-stream' : 'text/javascript';
    res.writeHead(200, {'Content-Type': mime}).end(readFileSync(new URL('../public' + req.url, import.meta.url)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'mg-video-test-'));
  const child = spawn(chrome, ['--headless', '--no-first-run', '--disable-background-networking', '--enable-unsafe-swiftshader',
    '--user-data-dir=' + dir, 'http://127.0.0.1:' + server.address().port], {windowsHide: true, stdio: 'ignore'});
  child.on('error', result.reject);
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    server.closeAllConnections();
    server.close();
    rmSync(dir, {recursive: true, force: true, maxRetries: 5});
  });
  assert.equal(await result.promise, 'ok');
});
