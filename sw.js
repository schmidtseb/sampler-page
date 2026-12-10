// Offline support: network-first for the page, cache-first for hashed assets.
const CACHE = 's16-v9';
const CORE = ['./', './index.html', './manifest.webmanifest', './worklets.js', './engine-worklet.js', './engine.wasm', './render-host.js', './chimera-worker.js', './chimera.wasm', './cmudict.txt.gz', './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png'];

const CREDITS = [
  './credits.html', './CHIMERA-LICENSE.txt', './CMUDICT-LICENSE.txt',
  './licenses/chimera-dependencies.txt', './licenses/chromium-web-audio.txt',
  './licenses/javascript.txt', './licenses/material-symbols.txt', './licenses/rust-wasm.txt',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...CORE, ...CREDITS])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // the files public/ serves unhashed (the audio engine above all: its worklet and module must match)
  const plain = ['worklets.js', 'engine-worklet.js', 'engine.wasm', 'render-host.js', 'chimera-worker.js', 'chimera.wasm', 'cmudict.txt.gz'];
  // and the 3D models (public/device3d/*.glb): new code needs the model built with it
  const path = new URL(req.url).pathname;
  if (req.mode === 'navigate' || plain.some((f) => path.endsWith('/' + f)) || /\/device3d\/[^/]+\.glb$/.test(path)) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('./index.html'))),
    );
    return;
  }
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
