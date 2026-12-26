import {tr} from './i18n.mjs';

const fps = 15;
const maxSeconds = 30;
const maxEdge = 640;

function checkAbort(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
}

// A single outstanding request at a time bounds memory and keeps inference timestamps
// ordered. Always drop listeners, even if the decoder never delivers its next event.
function waitFor(target, event, start, signal) {
  return new Promise((resolve, reject) => {
    checkAbort(signal);
    const done = (error, value) => {
      clearTimeout(timer);
      target.removeEventListener(event, success);
      target.removeEventListener('error', failed);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve(value);
    };
    const success = e => done(null, e.data);
    const failed = e => done(Error(event === 'message'
      ? tr('动作识别组件无法启动。', 'The pose tracker failed to start.') + (e.message || '')
      : tr('无法解码视频，请使用可播放的 MP4 或 WebM。', 'Cannot decode the video. Try a playable MP4 or WebM.')));
    const aborted = () => done(signal.reason || new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => done(Error(tr('视频处理超时，请检查视频及本地动捕组件。', 'Video processing timed out. Check the file and local tracker.'))), 45000);
    target.addEventListener(event, success);
    target.addEventListener('error', failed);
    signal?.addEventListener('abort', aborted, {once: true});
    try { start(); } catch (error) { done(error); }
  });
}

function worldPoints(points) {
  if (!Array.isArray(points) || points.length !== 33) return null;
  if (!points.every(p => p && [p.x, p.y, p.z].every(Number.isFinite))) return null;
  const clean = points.map(({x, y, z, visibility}) => ({
    x, y, z, visibility: Number.isFinite(visibility) ? Math.max(0, Math.min(1, visibility)) : 0,
  }));
  // Shoulder and hip landmarks orient the entire character.
  return [11, 12, 23, 24].filter(i => clean[i].visibility >= 0.35).length >= 3 ? clean : null;
}

/**
 * Decode a local file without playing audio, uploading bytes or reading a remote URL.
 * Returns only observed poses, in hip-relative meters, at their source times (seconds).
 */
export async function trackVideo(file, {signal, progress = () => {}} = {}) {
  checkAbort(signal);
  if (!(file instanceof Blob) || !file.size) throw Error(tr('请选择本地视频文件。', 'Choose a local video file.'));
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  const url = URL.createObjectURL(file);
  let worker, canvas;
  try {
    progress(0);
    const seek = time => waitFor(video, 'seeked', () => { video.currentTime = time; }, signal);
    await waitFor(video, 'loadeddata', () => { video.src = url; }, signal);
    if (video.duration === Infinity) {
      // MediaRecorder WebM files may have no duration in their header. Seek no
      // farther than the end of our sample window, then rewind for the first frame.
      await seek(maxSeconds);
      await seek(0);
    }
    const duration = Math.min(video.duration, maxSeconds);
    const edge = Math.max(video.videoWidth, video.videoHeight);
    if (!(duration > 0) || !edge) throw Error(tr('没有可读取的视频帧。', 'No video frames could be decoded.'));
    const scale = Math.min(1, maxEdge / edge);
    canvas = new OffscreenCanvas(Math.max(1, Math.round(video.videoWidth * scale)), Math.max(1, Math.round(video.videoHeight * scale)));
    const ctx = canvas.getContext('2d', {alpha: false});
    if (!ctx) throw Error(tr('视频画布不可用。', 'Video canvas unavailable.'));
    worker = new Worker(new URL('./workshop-video-worker.mjs', import.meta.url), {name: 'MorphoGem Pose'});
    async function infer(frame, timestamp) {
      const reply = await waitFor(worker, 'message', () => worker.postMessage({frame, timestamp}, frame ? [frame] : []), signal);
      if (reply?.error) throw Error(tr('本地动捕失败。', 'Local pose tracking failed. ') + reply.error);
      return worldPoints(reply?.points);
    }
    await infer();
    const frames = [];
    const count = Math.ceil(duration * fps);
    for (let i = 0; i < count; i++) {
      checkAbort(signal);
      const time = i / fps;
      if (i) await seek(time);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = canvas.transferToImageBitmap();
      try {
        const points = await infer(frame, Math.round(time * 1000));
        if (points) frames.push({time, points});
      } finally {
        // Transferred frames are closed in the worker. Also close any frame
        // left behind here if dispatch failed or was aborted before transfer.
        frame.close();
      }
      progress(Math.floor(99 * (i + 1) / count));
    }
    checkAbort(signal);
    if (frames.length < Math.max(4, Math.ceil(count * 0.15))) {
      throw Error(tr('有效姿势帧不足，请选择光线充足、单人全身可见的视频。', 'Too few usable poses. Try a well-lit video with one person visible head to toe.'));
    }
    progress(100);
    return frames;
  } finally {
    worker?.terminate();
    if (canvas) canvas.width = canvas.height = 0;
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
