// Met l'appli en cache pour qu'elle s'ouvre même sans réseau.
// Réseau d'abord pour les fichiers de l'appli (les mises à jour arrivent tout de suite), cache en secours.
const CACHE = "controle-v10";
const FICHIERS = ["./", "index.html", "app.js?v=1.5.1", "marked.min.js?v=1.5.1", "style.css?v=1.5.1", "manifest.webmanifest",
  "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FICHIERS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return; // GitHub / Claude : jamais en cache
  e.respondWith(
    // "no-cache" : toujours redemander au serveur (GitHub Pages met sinon les fichiers en cache 10 minutes)
    fetch(e.request, { cache: "no-cache" }).then((r) => {
      const copie = r.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copie));
      return r;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match("index.html")))
  );
});
