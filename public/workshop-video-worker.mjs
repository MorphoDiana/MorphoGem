// Classic worker: the bundled MediaPipe 0.10.14 loader uses importScripts for WASM.
let tracker;
self.onmessage = async ({data: {frame, timestamp}}) => {
  try {
    if (!frame) {
      const dir = new URL('./vendor/mediapipe/tasks-vision/0.10.14/', self.location.href);
      const {FilesetResolver, PoseLandmarker} = await import(new URL('vision_bundle.mjs', dir).href);
      const wasm = await FilesetResolver.forVisionTasks(new URL('wasm', dir).href);
      const model = new URL('./vendor/mediapipe/pose_landmarker_lite/float16/1/pose_landmarker_lite.task', self.location.href);
      tracker = await PoseLandmarker.createFromOptions(wasm, {
        baseOptions: {modelAssetPath: model.href, delegate: 'CPU'},
        runningMode: 'VIDEO', numPoses: 1, outputSegmentationMasks: false,
      });
      self.postMessage({ready: true});
      return;
    }
    const result = tracker.detectForVideo(frame, timestamp);
    try {
      self.postMessage({points: result.worldLandmarks?.[0] || null});
    } finally {
      result.close?.();
    }
  } catch (error) {
    self.postMessage({error: error.message || String(error)});
  } finally {
    frame?.close();
  }
};
