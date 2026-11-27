import {FilesetResolver, HandLandmarker} from '@mediapipe/tasks-vision';

let detector = null;
let delegate = 'CPU';
let lastTimestamp = 0;
let initPromise = null;

function hasHardwareWebGL() {
  if (typeof OffscreenCanvas === 'undefined') return false;
  try {
    const canvas = new OffscreenCanvas(16, 16);
    const gl = canvas.getContext('webgl2', {failIfMajorPerformanceCaveat: true});
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(
      ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    );
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return !/swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen/i.test(renderer);
  } catch {
    return false;
  }
}

const WASM_BASE = new URL('./vendor/wasm', self.location.href).href;
const MODEL_PATH = new URL('./model.task', self.location.href).href;

async function createDetector(files, targetDelegate) {
  const instance = await HandLandmarker.createFromOptions(files, {
    baseOptions: {modelAssetPath: MODEL_PATH, delegate: targetDelegate},
    runningMode: 'VIDEO',
    numHands: 1,
    minHandDetectionConfidence: 0.4,
    minHandPresenceConfidence: 0.3,
    minTrackingConfidence: 0.3,
  });
  // Warm up shaders / WASM pipeline and confirm the delegate works before live frames arrive.
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(64, 64);
    const ctx = canvas.getContext('2d');
    ctx?.fillRect(0, 0, 64, 64);
    const warmup = canvas.transferToImageBitmap();
    try {
      lastTimestamp += 1;
      instance.detectForVideo(warmup, lastTimestamp);
    } catch (error) {
      instance.close();
      throw error;
    } finally {
      warmup.close();
    }
  }
  return instance;
}

async function ensureReady() {
  if (detector) return;
  if (!initPromise) {
    initPromise = (async () => {
      const files = await FilesetResolver.forVisionTasks(WASM_BASE);
      if (hasHardwareWebGL()) {
        try {
          detector = await createDetector(files, 'GPU');
          delegate = 'GPU';
          return;
        } catch {
          // Fall back to CPU WASM SIMD when hardware WebGL initialization fails.
        }
      }
      detector = await createDetector(files, 'CPU');
      delegate = 'CPU';
    })();
  }
  try {
    await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

self.onmessage = async ({data}) => {
  try {
    if (data.type === 'init') {
      await ensureReady();
      self.postMessage({type: 'ready', delegate});
    } else if (data.type === 'frame') {
      try {
        if (!detector) return;
        const ts = Math.max(lastTimestamp + 1, Math.round(data.timestamp));
        lastTimestamp = ts;
        const t0 = performance.now();
        const result = detector.detectForVideo(data.bitmap, ts);
        const inferMs = performance.now() - t0;
        self.postMessage({
          type: 'result',
          session: data.session,
          landmarks: result.landmarks[0] || null,
          timestamp: data.timestamp,
          inferMs,
        });
      } finally {
        data.bitmap.close();
      }
    }
  } catch (error) {
    self.postMessage({type: 'error', message: error.message || String(error)});
  }
};
