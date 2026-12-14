"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const base=(process.env.SMOKE_BASE_URL||"https://myprime.up.railway.app").replace(/\/$/,"");
test("production health endpoint responds",async()=>{const r=await fetch(base+"/health",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200)});
test("production serves clean learning app",async()=>{const r=await fetch(base+"/",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const h=await r.text();for(const s of ['id="authForm"','id="app"','/api/lesson/finish','МОЙ ПРАЙМ'])assert.ok(h.includes(s),s)});
test("production serves independent offline shell",async()=>{const r=await fetch(base+"/sw.js",{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200);const w=await r.text();assert.ok(w.includes("my-prime-clean-v1"));assert.ok(w.includes("/offline"))});
