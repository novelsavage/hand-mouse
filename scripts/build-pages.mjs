import {copyFile, mkdir, rm, stat, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const modelUrl = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const webFiles = ['index.html', 'app.js', 'gesture.js', 'style.css', 'tracking-worker.js'];
const wasmFiles = [
  'vision_wasm_internal.js',
  'vision_wasm_internal.wasm',
  'vision_wasm_nosimd_internal.js',
  'vision_wasm_nosimd_internal.wasm',
];

async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

await rm(dist, {recursive: true, force: true});
await mkdir(join(dist, 'vendor', 'wasm'), {recursive: true});

for (const file of webFiles) {
  await copyFile(join(root, 'web', file), join(dist, file));
}
for (const file of wasmFiles) {
  await copyFile(
    join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm', file),
    join(dist, 'vendor', 'wasm', file),
  );
}

const localModel = join(root, 'models', 'hand_landmarker.task');
const targetModel = join(dist, 'model.task');
if (await fileExists(localModel)) {
  await copyFile(localModel, targetModel);
} else {
  console.log('Downloading MediaPipe hand_landmarker.task for static bundle...');
  const response = await fetch(modelUrl);
  if (!response.ok) throw new Error(`Failed to download model: ${response.status} ${response.statusText}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  await writeFile(targetModel, buffer);
}

await writeFile(join(dist, '.nojekyll'), '');
console.log(`Built static site in ${dist}`);
