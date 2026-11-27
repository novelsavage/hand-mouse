import {GrabGesture, EasySwipe} from './gesture.js';

const $ = id => document.getElementById(id);
const page = $('page'), stage = $('stage'), video = $('video'), art = $('art');
const underImage = $('under-image'), emptyEl = $('empty'), titleEl = $('title'), countEl = $('count');
const prevBtn = $('previous'), nextBtn = $('next'), cameraBtn = $('camera');
const cameraStateEl = $('camera-state'), cameraDeviceEl = $('camera-device');
const messageEl = $('message'), stepEl = $('step'), stepsEl = document.querySelector('.steps');
const dragHintEl = $('drag-hint'), handCursor = $('hand-cursor'), handCursorIcon = handCursor.querySelector('span');
const modeEl = $('mode'), sensitivityEl = $('sensitivity'), filesEl = $('files');
const skeleton = $('skeleton'), ctx = skeleton.getContext('2d');

let images = [], index = 0, urls = [], gesture = new GrabGesture();
let running = false, starting = false, stream = null, busy = false, userSelectedImages = false;
let lastVideoTime = -1, animation = null, videoCallbackId = null;
let session = 0, frameCount = 0, lastResult = 0, avgInferMs = 0;
let trackingTimer = null, pointer = null, turning = false, turnTimer = null;

// Worker is kept warm across camera stop/start cycles to avoid reloading WASM and model weights.
let worker = null, workerReady = false, workerReadyPromise = null, workerDelegate = null;

// Cached layout and DOM state to avoid forced synchronous layouts and redundant DOM mutations.
let stageWidth = stage.clientWidth || 1, stageHeight = stage.clientHeight || 1;
let lastMessage = '', lastMessageError = false, lastHint = '', lastUnderUrl = '';
let lastCursorVisible = false, lastCursorIcon = '✋', handDrawn = null;
const preloadCache = new Map();
const MAX_PRELOAD = 8;

const connections = [
  [0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],
  [5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],
  [13,17],[17,18],[18,19],[19,20],[0,17],
];

const updateStageSize = () => {
  stageWidth = stage.clientWidth || 1;
  stageHeight = stage.clientHeight || 1;
};
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateStageSize).observe(stage);
window.addEventListener('resize', updateStageSize, {passive: true});

function message(text, error = false) {
  if (text !== lastMessage) {
    messageEl.textContent = text;
    lastMessage = text;
  }
  if (error !== lastMessageError) {
    messageEl.classList.toggle('error', error);
    lastMessageError = error;
  }
}

function setUnderImage(url) {
  if (!url || url === lastUnderUrl) return;
  underImage.src = url;
  lastUnderUrl = url;
}

function preloadUrl(url) {
  if (!url) return;
  if (preloadCache.has(url)) {
    const existing = preloadCache.get(url);
    preloadCache.delete(url);
    preloadCache.set(url, existing);
    return;
  }
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  if (typeof img.decode === 'function') img.decode().catch(() => {});
  preloadCache.set(url, img);
  if (preloadCache.size > MAX_PRELOAD) {
    const oldest = preloadCache.keys().next().value;
    preloadCache.delete(oldest);
  }
}

function preloadAround(current) {
  if (images.length < 2) return;
  for (const offset of [1, -1, 2, -2]) {
    const target = (current + offset + images.length) % images.length;
    preloadUrl(images[target].url);
  }
}

function drawHand(hand, gripped = false) {
  if (!hand) {
    if (handDrawn === false) return;
    handDrawn = false;
    ctx.clearRect(0, 0, 160, 100);
    ctx.fillStyle = '#9b9284';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ここに手の骨格を表示', 80, 55);
    return;
  }
  handDrawn = true;
  ctx.clearRect(0, 0, 160, 100);
  ctx.strokeStyle = gripped ? '#bc8351' : '#286957';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [a, b] of connections) {
    ctx.moveTo(hand[a].x * 160, hand[a].y * 100);
    ctx.lineTo(hand[b].x * 160, hand[b].y * 100);
  }
  ctx.stroke();

  ctx.fillStyle = '#286957';
  ctx.beginPath();
  for (const p of hand) {
    const px = p.x * 160, py = p.y * 100;
    ctx.moveTo(px + 2.1, py);
    ctx.arc(px, py, 2.1, 0, Math.PI * 2);
  }
  ctx.fill();
}

function resetPage() {
  page.classList.remove('grabbed');
  page.classList.add('settling');
  page.style.removeProperty('--drag');
  page.style.removeProperty('--rotate');
  page.style.removeProperty('--tilt');
  page.style.opacity = '';
}

function dragPage(delta, grabbed) {
  if (turning) return;
  page.classList.remove('settling');
  page.classList.toggle('grabbed', !!grabbed);
  const px = delta * stageWidth * 0.95;
  page.style.setProperty('--drag', `${px.toFixed(1)}px`);
  page.style.setProperty('--rotate', `${(-delta * 22).toFixed(2)}deg`);
  page.style.setProperty('--tilt', `${(delta * 6).toFixed(2)}deg`);
  const hint = grabbed ? 'そのまま横に動かして、手を開くとめくれます' : 'マウスでも、ページをつかんでめくれます';
  if (hint !== lastHint) {
    dragHintEl.textContent = hint;
    lastHint = hint;
  }
  if (images.length) {
    const target = (index + (delta > 0 ? -1 : 1) + images.length) % images.length;
    setUnderImage(images[target].url);
  }
}

function render() {
  const item = images[index];
  emptyEl.hidden = !!item;
  emptyEl.style.display = item ? 'none' : 'flex';
  art.hidden = !item;
  if (item) {
    art.src = item.url;
    art.alt = item.title;
    titleEl.textContent = item.title;
  } else {
    art.removeAttribute('src');
    titleEl.textContent = '画像を選んでください';
  }
  countEl.textContent = item ? `${String(index + 1).padStart(3, '0')} / ${String(images.length).padStart(3, '0')}` : '画像未選択';
  prevBtn.disabled = nextBtn.disabled = images.length < 2;
  cameraBtn.disabled = !images.length || starting;
  if (item) {
    setUnderImage(images[(index + 1) % images.length].url);
    preloadAround(index);
  }
}

let turningDirection = 0;

function finishTurn() {
  if (!turning) return;
  clearTimeout(turnTimer);
  turnTimer = null;
  index = (index + turningDirection + images.length) % images.length;
  render();
  page.classList.remove('settling');
  page.style.transition = 'none';
  resetPage();
  // Restore transition after resetting the incoming sheet without a reverse animation.
  void page.offsetWidth;
  page.style.transition = '';
  turning = false;
  turningDirection = 0;
}

function turn(direction, {interrupt = false} = {}) {
  if (turning) {
    if (!interrupt) return;
    finishTurn();
  }
  if (images.length < 2) { resetPage(); return; }
  turning = true;
  turningDirection = direction;
  setUnderImage(images[(index + direction + images.length) % images.length].url);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  page.classList.remove('grabbed');
  page.classList.add('settling');
  page.style.setProperty('--drag', `${(-direction * stageWidth * 0.9).toFixed(1)}px`);
  page.style.setProperty('--rotate', `${direction * 15}deg`);
  page.style.opacity = '0';
  turnTimer = setTimeout(finishTurn, reduced ? 0 : 160);
}

function setImages(items) {
  clearTimeout(turnTimer);
  turning = false;
  turningDirection = 0;
  turnTimer = null;
  lastUnderUrl = '';
  preloadCache.clear();
  resetPage();
  for (const url of urls) URL.revokeObjectURL(url);
  urls = [];
  images = items;
  index = 0;
  gesture.reset();
  render();
}

function configureGesture() {
  gesture.reset();
  const isGrab = modeEl.value === 'grab';
  gesture = isGrab ? new GrabGesture({distance: +sensitivityEl.value}) : new EasySwipe({distance: +sensitivityEl.value});
  resetPage();
  stepEl.textContent = isGrab ? 'つかんでめくる' : '軽いスワイプ';
  stepsEl.hidden = !isGrab;
  message(isGrab ? '手を開く → つかむ → 横へ動かして離す' : '開いた手を横へ軽く動かすと、作品が切り替わります');
}

function updateHandCursor(point, grabbed) {
  const visible = !!point;
  if (visible !== lastCursorVisible) {
    handCursor.classList.toggle('visible', visible);
    lastCursorVisible = visible;
  }
  if (!point) return;
  const cx = point.x * stageWidth;
  const cy = Math.max(0.12, Math.min(0.85, point.y)) * stageHeight;
  handCursor.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0)`;
  const icon = grabbed ? '✊' : '✋';
  if (icon !== lastCursorIcon) {
    handCursorIcon.textContent = icon;
    lastCursorIcon = icon;
  }
}

function processLandmarks(hand, now) {
  const result = gesture.update(hand, now);
  drawHand(hand, result.grabbed);
  if (!pointer) {
    if (result.page) turn(result.page);
    else if (result.released || result.cancel) resetPage();
    else dragPage(result.drag || 0, result.grabbed);
  }
  message(result.message);
  updateHandCursor(result.point, result.grabbed);
  return result;
}

async function cameraList() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const selected = cameraDeviceEl.value;
    cameraDeviceEl.replaceChildren(new Option('標準のカメラ', ''));
    for (const d of devices.filter(d => d.kind === 'videoinput')) {
      cameraDeviceEl.add(new Option(d.label || 'カメラ', d.deviceId));
    }
    if ([...cameraDeviceEl.options].some(o => o.value === selected)) cameraDeviceEl.value = selected;
  } catch { /* The browser may hide device labels before camera permission is granted. */ }
}

function destroyWorker() {
  worker?.terminate();
  worker = null;
  workerReady = false;
  workerReadyPromise = null;
  workerDelegate = null;
}

function ensureWorkerReady() {
  if (worker && workerReady) return Promise.resolve(workerDelegate);
  if (worker && workerReadyPromise) return workerReadyPromise;
  const tracker = new Worker('/tracking-worker.js');
  worker = tracker;
  workerReady = false;
  workerReadyPromise = new Promise((resolve, reject) => {
    let settled = false;
    tracker.onerror = event => {
      const err = new Error(event.message || 'Worker error');
      if (worker === tracker) destroyWorker();
      if (!settled) {
        settled = true;
        reject(err);
      } else if (running || starting) {
        stopCamera();
        message(`認識処理を開始できません: ${err.message}`, true);
      }
    };
    tracker.onmessage = ({data}) => {
      if (worker !== tracker) return;
      if (data.type === 'ready') {
        workerReady = true;
        workerDelegate = data.delegate || 'CPU';
        if (!settled) {
          settled = true;
          resolve(workerDelegate);
        }
      } else if (data.type === 'result') {
        if (data.session !== session) return;
        busy = false;
        if (!running) return;
        frameCount++;
        lastResult = performance.now();
        if (typeof data.inferMs === 'number') {
          avgInferMs = avgInferMs ? avgInferMs * 0.8 + data.inferMs * 0.2 : data.inferMs;
        }
        const hand = data.landmarks?.map(p => ({...p, x: 1 - p.x}));
        processLandmarks(hand, lastResult / 1000);
      } else if (data.type === 'error') {
        const err = new Error(data.message || 'Tracking error');
        if (worker === tracker) destroyWorker();
        if (!settled) {
          settled = true;
          reject(err);
        } else if (running || starting) {
          stopCamera();
          message(`手の認識を開始できません: ${err.message}`, true);
        }
      }
    };
    tracker.postMessage({type: 'init'});
  });
  return workerReadyPromise;
}

function cancelFrameLoop() {
  if (animation !== null) {
    cancelAnimationFrame(animation);
    animation = null;
  }
  if (videoCallbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
    video.cancelVideoFrameCallback(videoCallbackId);
    videoCallbackId = null;
  }
}

function stopCamera(text = 'カメラを停止しました。マウスや矢印キーでもめくれます。') {
  session++;
  running = starting = false;
  busy = false;
  cancelFrameLoop();
  clearInterval(trackingTimer);
  trackingTimer = null;
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
  gesture.reset();
  resetPage();
  drawHand(null);
  updateHandCursor(null, false);
  cameraStateEl.textContent = 'カメラ停止中';
  cameraBtn.textContent = 'カメラを使う';
  cameraBtn.classList.remove('running');
  cameraDeviceEl.disabled = false;
  render();
  message(text);
}

function sendFrame(id) {
  if (id !== session || !running || busy || !worker || !workerReady || video.readyState < 2) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  busy = true;
  const maxWidth = 256;
  const bitmapPromise = vw > maxWidth
    ? createImageBitmap(video, {resizeWidth: maxWidth, resizeHeight: Math.max(1, Math.round(maxWidth * vh / vw)), resizeQuality: 'low'})
    : createImageBitmap(video);
  bitmapPromise.then(bitmap => {
    if (id !== session || !running || !worker) {
      bitmap.close();
      busy = false;
      return;
    }
    worker.postMessage({type: 'frame', session: id, bitmap, timestamp: performance.now()}, [bitmap]);
  }).catch(() => { busy = false; });
}

function startFrameLoop(id) {
  cancelFrameLoop();
  sendFrame(id);
  if (typeof video.requestVideoFrameCallback === 'function') {
    const onVideoFrame = () => {
      if (id !== session || !running) return;
      sendFrame(id);
      videoCallbackId = video.requestVideoFrameCallback(onVideoFrame);
    };
    videoCallbackId = video.requestVideoFrameCallback(onVideoFrame);
    return;
  }
  const onAnimationFrame = () => {
    if (id !== session || !running) return;
    if (video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      sendFrame(id);
    }
    animation = requestAnimationFrame(onAnimationFrame);
  };
  animation = requestAnimationFrame(onAnimationFrame);
}

async function startCamera() {
  if (starting || running) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    message('カメラは localhost または HTTPS で開いてください。', true);
    return;
  }
  const id = ++session;
  starting = true;
  render();
  cameraBtn.textContent = 'カメラを準備中…';
  message('カメラの利用を許可してください。');

  // Start camera acquisition and MediaPipe worker initialization in parallel.
  const workerPromise = ensureWorkerReady();
  let timeoutId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('TIMEOUT')), 30000);
  });

  try {
    const device = cameraDeviceEl.value;
    const pending = await navigator.mediaDevices.getUserMedia({
      video: {
        width: {ideal: 320},
        height: {ideal: 240},
        frameRate: {ideal: 30},
        ...(device ? {deviceId: {exact: device}} : {facingMode: 'user'}),
      },
      audio: false,
    });
    if (id !== session) {
      pending.getTracks().forEach(t => t.stop());
      return;
    }
    stream = pending;
    video.srcObject = stream;
    await video.play();
    if (id !== session) return;
    cameraList();
    if (!workerReady) message('手の認識を準備しています…');
    await Promise.race([workerPromise, timeoutPromise]);
    if (id !== session) return;
    running = true;
    starting = false;
    busy = false;
    lastResult = performance.now();
    lastVideoTime = -1;
    cameraBtn.textContent = 'カメラ停止';
    cameraBtn.classList.add('running');
    cameraDeviceEl.disabled = true;
    cameraStateEl.textContent = '認識中';
    render();
    startFrameLoop(id);
    trackingTimer = setInterval(() => {
      if (running && performance.now() - lastResult > 1200) {
        gesture.reset();
        resetPage();
        drawHand(null);
        updateHandCursor(null, false);
        message('映像を待っています。カメラに手を向けてください。');
      }
    }, 300);
  } catch (error) {
    if (id !== session) return;
    if (error.message === 'TIMEOUT') {
      destroyWorker();
      stopCamera();
      message('認識の準備がタイムアウトしました。再度開始してください。', true);
    } else {
      stopCamera();
      message(
        error.name === 'NotAllowedError'
          ? 'カメラが許可されていません。アドレスバーのサイト設定から許可してください。'
          : `カメラを開けません: ${error.message}`,
        true,
      );
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

cameraBtn.onclick = () => running ? stopCamera() : startCamera();
prevBtn.onclick = () => { gesture.reset(); turn(-1, {interrupt: true}); };
nextBtn.onclick = () => { gesture.reset(); turn(1, {interrupt: true}); };
modeEl.onchange = sensitivityEl.onchange = configureGesture;
$('select-folder').onclick = $('empty-select').onclick = () => {
  if (running || starting) stopCamera();
  filesEl.click();
};
filesEl.onchange = event => {
  const chosen = [...event.target.files]
    .filter(f => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja', {numeric: true}));
  if (!chosen.length) {
    message('PNG・JPEGなどの画像が入ったフォルダーを選んでください。', true);
    return;
  }
  userSelectedImages = true;
  setImages([]);
  urls = chosen.map(file => URL.createObjectURL(file));
  images = chosen.map((file, i) => ({url: urls[i], title: file.name.replace(/\.[^.]+$/, '')}));
  index = 0;
  render();
  message(`${images.length}枚の作品を読み込みました。`);
};
$('fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    message('全画面にするにはブラウザーの F11 を使ってください。');
  }
};
page.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !images.length || turning || event.target.closest('button')) return;
  pointer = {id: event.pointerId, start: event.clientX, dx: 0};
  gesture.reset();
  page.setPointerCapture(event.pointerId);
  dragPage(0, true);
});
page.addEventListener('pointermove', event => {
  if (!pointer || event.pointerId !== pointer.id) return;
  pointer.dx = (event.clientX - pointer.start) / stageWidth;
  dragPage(pointer.dx, true);
});
function releasePointer(event, cancel = false) {
  if (!pointer || event.pointerId !== pointer.id) return;
  const delta = pointer.dx;
  pointer = null;
  gesture.reset();
  if (!cancel && Math.abs(delta) >= +sensitivityEl.value) turn(delta < 0 ? 1 : -1);
  else resetPage();
}
page.addEventListener('pointerup', e => releasePointer(e));
page.addEventListener('pointercancel', e => releasePointer(e, true));
window.addEventListener('keydown', event => {
  if (event.target.matches('input,select,summary,button') && event.key !== 'Escape') return;
  if (event.key === 'ArrowRight') { event.preventDefault(); gesture.reset(); turn(1, {interrupt: true}); }
  if (event.key === 'ArrowLeft') { event.preventDefault(); gesture.reset(); turn(-1, {interrupt: true}); }
  if (event.key === 'Escape') stopCamera();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (running || starting)) stopCamera('展示画面から離れたため、カメラを停止しました。');
});
window.addEventListener('pagehide', () => {
  stopCamera();
  destroyWorker();
});
art.onerror = () => message('この画像を表示できませんでした。矢印ボタンで次の作品へ進めます。', true);

drawHand(null);
render();
try {
  const response = await fetch('/api/images');
  if (!response.ok) throw Error('画像一覧を取得できません');
  const data = await response.json();
  if (!userSelectedImages) setImages(data.images || []);
} catch {
  if (!userSelectedImages) message('画像フォルダーを選んで、展示を始めてください。');
}

// Pre-warm MediaPipe WASM and local model in the background (without touching the camera).
const schedulePrewarm = window.requestIdleCallback || (fn => setTimeout(fn, 250));
schedulePrewarm(() => { ensureWorkerReady().catch(() => {}); });

// Read-only diagnostics and a development-only landmark replay for integration tests.
Object.defineProperty(window, 'galleryState', {
  get: () => ({
    index,
    count: images.length,
    running,
    starting,
    frameCount,
    grabbed: gesture.grabbed || false,
    delegate: workerDelegate,
    avgInferMs: Math.round(avgInferMs * 10) / 10,
  }),
});
if (new URLSearchParams(location.search).has('test')) {
  window.galleryReplay = (hand, now) => processLandmarks(hand, now);
}
