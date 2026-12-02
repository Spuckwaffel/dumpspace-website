const TARGET_WIDTH = 640;
const PASSTHROUGH_BYTES = 150000;
const PARALLEL_DOWNLOADS = 6;
const CACHE_NAME = 'dumpspace-thumbs-v4';
const CACHE_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;

const downloadQueue = [];
const downloads = new Map();
const lookups = new Set();
const cancelledLookups = new Set();

if (self.caches) {
  caches
    .keys()
    .then((names) => Promise.all(names.filter((name) => name.startsWith('dumpspace-thumbs-') && name !== CACHE_NAME).map((name) => caches.delete(name))))
    .catch(() => {});
}

async function cachedThumb(url) {
  if (!self.caches) return null;

  try {
    const cache = await caches.open(CACHE_NAME);
    const response = await cache.match(url);
    if (!response) return null;

    const created = Number(response.headers.get('x-thumb-created'));
    if (!(Date.now() - created < CACHE_LIFETIME_MS)) return null;

    return response.blob();
  } catch {
    return null;
  }
}

async function storeThumb(url, blob) {
  if (!self.caches) return;

  try {
    const cache = await caches.open(CACHE_NAME);
    const headers = { 'content-type': blob.type || 'image/jpeg', 'x-thumb-created': String(Date.now()) };

    await cache.put(url, new Response(blob, { headers }));
  } catch {}
}

async function makeThumb(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status);

  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  if (bitmap.width <= TARGET_WIDTH * 1.5 && blob.size <= PASSTHROUGH_BYTES) {
    bitmap.close();
    return blob;
  }

  const width = Math.min(TARGET_WIDTH, bitmap.width);
  const height = Math.round((bitmap.height * width) / bitmap.width);
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');

  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 });
}

async function download(url) {
  const controller = new AbortController();
  downloads.set(url, controller);

  try {
    const blob = await makeThumb(url, controller.signal);

    await storeThumb(url, blob);

    self.postMessage({ url, blob });
  } catch {
    self.postMessage(controller.signal.aborted ? { url, cancelled: true } : { url, blob: null });
  } finally {
    downloads.delete(url);
    pumpDownloads();
  }
}

function pumpDownloads() {
  while (downloads.size < PARALLEL_DOWNLOADS && downloadQueue.length) download(downloadQueue.pop());
}

async function loadThumb(url) {
  lookups.add(url);

  const cached = await cachedThumb(url);

  lookups.delete(url);

  if (cached) {
    cancelledLookups.delete(url);
    self.postMessage({ url, blob: cached });
    return;
  }

  if (cancelledLookups.delete(url)) {
    self.postMessage({ url, cancelled: true });
    return;
  }

  downloadQueue.push(url);
  pumpDownloads();
}

function cancelThumb(url) {
  const queuedIndex = downloadQueue.indexOf(url);

  if (queuedIndex !== -1) {
    downloadQueue.splice(queuedIndex, 1);
    self.postMessage({ url, cancelled: true });
    return;
  }

  if (lookups.has(url)) {
    cancelledLookups.add(url);
    return;
  }

  const download = downloads.get(url);
  if (download) download.abort();
}

self.onmessage = ({ data }) => {
  if (data.type === 'cancel') {
    cancelThumb(data.url);
    return;
  }

  loadThumb(data.url);
};
