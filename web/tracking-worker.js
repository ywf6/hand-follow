const vendor = "/vendor/node_modules/@mediapipe/tasks-vision";

const detector = (async () => {
  const { FilesetResolver, HandLandmarker } = await import(vendor + "/vision_bundle.mjs");
  const files = await FilesetResolver.forVisionTasks(new URL(vendor + "/wasm", self.location.href).href);
  return HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: "/vendor/hand_landmarker.task", delegate: "CPU" },
    canvas: new OffscreenCanvas(1, 1),
    runningMode: "VIDEO", numHands: 1, minHandDetectionConfidence: .6,
    minHandPresenceConfidence: .6, minTrackingConfidence: .6
  });
})();

detector.then(
  () => self.postMessage({ ready: true }),
  error => self.postMessage({ startupError: error.message })
);

self.onmessage = async ({ data: { bitmap, time, generation } }) => {
  try {
    const task = await detector;
    const result = task.detectForVideo(bitmap, time);
    self.postMessage({ time, generation, result });
  } catch (error) {
    self.postMessage({ time, generation, error: error.message });
  } finally {
    bitmap.close();
  }
};
