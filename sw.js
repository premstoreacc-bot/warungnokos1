/* Taruh di root domain: https://domainmu.com/sw.js */
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const t=new URL((e.notification.data&&e.notification.data.url)||'/mutasi',self.location.origin);
  e.waitUntil((async()=>{
    const l=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const c=l.find(x=>new URL(x.url).pathname===t.pathname)||l[0];
    if(!c)return self.clients.openWindow(t.href);
    try{
      await c.focus();
      if(new URL(c.url).pathname!==t.pathname)await c.navigate(t.href);
    }catch(_){return self.clients.openWindow(t.href)}
  })());
});