"use strict";
const CACHE="my-prime-clean-v1";
const FALLBACK="<!doctype html><html lang=\"ru\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#58cc02\"><title>Мой Прайм</title><style>body{font:16px system-ui;text-align:center;padding:15vh 24px;color:#444}b{color:#58a700}</style><h1>Сейчас нет соединения</h1><p>Твой прогресс сохранён. <b>Вернись, когда интернет появится.</b></p></html>";
self.addEventListener("install",event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.put("/offline",new Response(FALLBACK,{headers:{"Content-Type":"text/html; charset=utf-8"}}))).then(()=>self.skipWaiting())));
self.addEventListener("activate",event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener("fetch",event=>{const request=event.request,url=new URL(request.url);if(request.method!=="GET"||url.origin!==self.location.origin||url.pathname.startsWith("/api/"))return;if(request.mode==="navigate")event.respondWith(fetch(request).catch(()=>caches.match("/offline")));});
