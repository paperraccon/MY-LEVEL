"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const target=process.env.SMOKE_BASE_URL;
const base=target?(target.endsWith("/")?target.slice(0,-1):target):null;
const options={skip:!base};
test("explicit smoke target health endpoint responds",options,async()=>{const r=await fetch(base+"/health",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true})});
test("explicit smoke target serves the current Vector app",options,async()=>{const r=await fetch(base+"/",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const h=await r.text();for(const s of ['id="authForm"','id="app"','id="view-home"','id="view-progress"','id="view-directions"','id="view-members"','id="view-profile"','Сделай сегодняшний шаг.','ВЕКТОР'])assert.ok(h.includes(s),s);for(const s of ['/api/lesson/finish','МОЙ ПРАЙМ','XP','Duolingo'])assert.ok(!h.includes(s),s)});
test("explicit smoke target serves independent offline fallback and does not cache API",options,async()=>{const r=await fetch(base+"/sw.js",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const w=await r.text();assert.ok(w.includes('vector-offline-v1'));assert.ok(w.includes('/offline'));assert.ok(w.includes('url.pathname.startsWith("/api/")'))});
test("explicit smoke target protected endpoints reject anonymous requests",options,async()=>{for(const route of ["/api/me","/api/dashboard","/api/checkin","/api/members"]){const r=await fetch(base+route,{method:route==="/api/checkin"?"POST":"GET",headers:route==="/api/checkin"?{"content-type":"application/json"}:{},body:route==="/api/checkin"?JSON.stringify({direction:"body"}):undefined,signal:AbortSignal.timeout(15000)});assert.equal(r.status,401,route)}});
