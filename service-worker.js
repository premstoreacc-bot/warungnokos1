// Nama cache untuk penyimpanan offline dasar
const CACHE_NAME = 'warungnokos-v1';

// Event Install: Mendaftarkan service worker
self.addEventListener('install', (event) => {
    console.log('Service Worker WarungNokos terinstal.');
    self.skipWaiting();
});

// Event Activate: Membersihkan cache lama jika ada update
self.addEventListener('activate', (event) => {
    console.log('Service Worker WarungNokos aktif.');
    event.waitUntil(self.clients.claim());
});

// Event Fetch: Memastikan koneksi internet berjalan normal
self.addEventListener('fetch', (event) => {
    // Untuk saat ini, kita biarkan semua request ke internet berjalan normal (online-first)
    event.respondWith(fetch(event.request));
});
