// Stock Lab Flux : garde l'appli en cache pour qu'elle s'ouvre vite.
// Les données du marché ne sont jamais mises en cache : elles viennent toujours en direct.
const V='stocklab-flux-v15';
const SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png','icon-maskable-512.png'];
const LIBS=['unpkg.com','fonts.googleapis.com','fonts.gstatic.com','www.gstatic.com'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(SHELL)));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))));self.clients.claim()});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);if(e.request.method!=='GET')return;
  if(u.origin===location.origin){ // l'appli : réseau d'abord (mises à jour), cache si hors ligne
    e.respondWith(fetch(e.request,{cache:'no-cache'}).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request).then(r=>r||caches.match('index.html'))));return}
  if(LIBS.includes(u.hostname)){ // bibliothèque du graphique et polices : cache d'abord
    e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request).then(n=>{const c=n.clone();caches.open(V).then(x=>x.put(e.request,c));return n})));}
});

// Notifications du robot Stock Lab (même quand l'appli est fermée)
self.addEventListener('push',e=>{let d={};try{d=e.data.json()}catch(x){d={title:'Stock Lab',body:e.data?e.data.text():''}}
  if(!d.title&&d.data&&d.data.title)d=d.data;
  if(d.notification){const n=d.notification,x=d.data||{};d={title:n.title,body:n.body,tag:n.tag||x.tag,url:x.url||(d.fcmOptions&&d.fcmOptions.link)}}
  e.waitUntil(self.registration.showNotification(d.title||'Stock Lab',{body:d.body||'',icon:'icon-192.png',badge:'icon-192.png',data:{url:d.url||'./'},vibrate:[200,100,200],tag:d.tag||undefined}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const u=new URL(e.notification.data&&e.notification.data.url||'./',self.registration.scope).href;
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>{for(const c of l){if(c.url.startsWith(self.registration.scope)&&'focus'in c){if(c.url!==u&&'navigate'in c)return c.navigate(u).then(w=>(w||c).focus()).catch(()=>c.focus());return c.focus()}}return clients.openWindow(u)}))});
