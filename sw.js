/* Taruh di root domain: https://domainmu.com/sw.js */
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const u=(e.notification.data&&e.notification.data.url)||'/mutasi';
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>{
    const c=l.find(x=>new URL(x.url).pathname===u)||l[0];
    return c?c.focus():self.clients.openWindow(u);
  }));
});