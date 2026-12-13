const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const PORT = Number(process.env.PORT || 8080);
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
const htmlFile = path.join(__dirname, "index.html");
const COOKIE = "my_level_session";
const attempts = new Map();

function hash(v) { return crypto.createHash("sha256").update(v).digest("hex"); }
function token() { return crypto.randomBytes(32).toString("base64url"); }
function send(res, status, body, extra={}) { res.writeHead(status, {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...extra}); res.end(JSON.stringify(body)); }
function cookies(req) { return Object.fromEntries((req.headers.cookie||"").split(";").map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf("=");return i<0?[x,""]:[x.slice(0,i),decodeURIComponent(x.slice(i+1))]})); }
function clean(v,n) { return typeof v==="string"?v.trim().slice(0,n):""; }
function levelForXp(xp) { let level=1,remaining=xp;while(remaining>=Math.round(40+6*(level-1)+0.5*(level-1)*(level-1))){remaining-=Math.round(40+6*(level-1)+0.5*(level-1)*(level-1));level++;}return level; }
function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)&&v.length<=254; }
function originOK(req) { if(!req.headers.origin)return true;try{return new URL(req.headers.origin).host===req.headers.host}catch{return false} }
function body(req) { return new Promise((resolve,reject)=>{let raw="";req.on("data",c=>{raw+=c;if(raw.length>20000){reject(new Error("Body too large"));req.destroy()}});req.on("end",()=>{try{resolve(raw?JSON.parse(raw):{})}catch{reject(new Error("Invalid JSON"))}});req.on("error",reject)}); }
function limited(req,res,key) { const ip=req.headers["x-forwarded-for"]?.split(",")[0]?.trim()||req.socket.remoteAddress||"x", id=key+":"+ip, now=Date.now(), old=attempts.get(id);if(old&&now-old.start<900000&&old.count>=12){send(res,429,{error:"Слишком много попыток. Попробуй позже."});return false}if(!old||now-old.start>=900000)attempts.set(id,{start:now,count:1});else old.count++;return true; }
async function me(req) { const s=cookies(req).my_level_session;if(!s)return null;const r=await pool.query("SELECT u.id,u.email,u.display_name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true",[hash(s)]);return r.rows[0]||null; }
async function needUser(req,res) { const u=await me(req);if(!u)send(res,401,{error:"Нужно войти в аккаунт."});return u; }
async function session(u,res) { const t=token();await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')",[hash(t),u.id]);res.setHeader("Set-Cookie","my_level_session="+encodeURIComponent(t)+"; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000"); }
async function initDb() {
 await pool.query([
 "CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),active BOOLEAN NOT NULL DEFAULT true,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true",
 "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY,id BIGSERIAL UNIQUE,created_by BIGINT NOT NULL REFERENCES users(id),expires_at TIMESTAMPTZ NOT NULL,used_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE TABLE IF NOT EXISTS progress (user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,state JSONB NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "ALTER TABLE invites ADD COLUMN IF NOT EXISTS id BIGSERIAL",
 "CREATE UNIQUE INDEX IF NOT EXISTS invites_id_idx ON invites(id)",
 "CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at)"
 ].join(";"));
}
async function handle(req,res) {
 const url=new URL(req.url,"http://"+(req.headers.host||"localhost")), route=url.pathname;
 if(route==="/health")return send(res,200,{ok:true});
 if(route.startsWith("/api/")&&!originOK(req))return send(res,403,{error:"Недопустимый источник запроса."});
 if(route==="/api/setup-status"&&req.method==="GET"){const r=await pool.query("SELECT EXISTS(SELECT 1 FROM users) AS has_users");return send(res,200,{needsSetup:!r.rows[0].has_users})}
 if(route==="/api/setup"&&req.method==="POST"){
  if(!limited(req,res,"setup"))return;const b=await body(req),code=clean(b.code,200),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"";
  const supplied=hash(code),expected=hash(process.env.BOOTSTRAP_CODE||"");
  if(!process.env.BOOTSTRAP_CODE||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))return send(res,403,{error:"Неверный код первого владельца."});
  if(!validEmail(email)||pw.length<10||pw.length>200||name.length<2)return send(res,400,{error:"Проверь почту, имя и пароль (не менее 10 символов)."});
  const c=await pool.connect();try{await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(424242)");if((await c.query("SELECT id FROM users LIMIT 1")).rowCount){await c.query("ROLLBACK");return send(res,409,{error:"Первый аккаунт уже создан."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name,role) VALUES($1,$2,$3,'owner') RETURNING id,email,display_name,role",[email,ph,name]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже зарегистрирована."});throw e}finally{c.release()}
 }
 if(route==="/api/register"&&req.method==="POST"){
  if(!limited(req,res,"register"))return;const b=await body(req),code=clean(b.inviteCode,100).replace(/\s/g,"").toUpperCase(),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"";
  if(!code||!validEmail(email)||pw.length<10||pw.length>200||name.length<2)return send(res,400,{error:"Проверь приглашение, почту, имя и пароль (не менее 10 символов)."});
  const c=await pool.connect();try{await c.query("BEGIN");const inv=await c.query("SELECT code_hash FROM invites WHERE code_hash=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE",[hash(code)]);if(!inv.rowCount){await c.query("ROLLBACK");return send(res,403,{error:"Приглашение недействительно или уже использовано."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name) VALUES($1,$2,$3) RETURNING id,email,display_name,role",[email,ph,name]);await c.query("UPDATE invites SET used_at=now() WHERE code_hash=$1",[hash(code)]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже зарегистрирована."});throw e}finally{c.release()}
 }
 if(route==="/api/login"&&req.method==="POST"){
  if(!limited(req,res,"login"))return;const b=await body(req),email=clean(b.email,254).toLowerCase(),pw=typeof b.password==="string"?b.password:"",r=await pool.query("SELECT id,email,password_hash,display_name,role FROM users WHERE email=$1",[email]),u=r.rows[0];if(!u||!(await bcrypt.compare(pw,u.password_hash)))return send(res,401,{error:"Неверная почта или пароль."});delete u.password_hash;await session(u,res);return send(res,200,{user:u})
 }
 if(route==="/api/logout"&&req.method==="POST"){const s=cookies(req).my_level_session;if(s)await pool.query("DELETE FROM sessions WHERE token_hash=$1",[hash(s)]);res.setHeader("Set-Cookie","my_level_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");return send(res,200,{ok:true})}
 if(route==="/api/me"&&req.method==="GET"){const u=await me(req);return u?send(res,200,{user:u}):send(res,401,{error:"Не выполнен вход."})}
 if(route==="/api/state"&&(req.method==="GET"||req.method==="PUT")){const u=await needUser(req,res);if(!u)return;if(req.method==="GET"){const r=await pool.query("SELECT state FROM progress WHERE user_id=$1",[u.id]);return send(res,200,{state:r.rows[0]?.state||null})}const b=await body(req),s=b.state,names=["Тело","Психология","Самооценка","Дисциплина","Интеллект","Общение"];if(!s||!Number.isInteger(s.xp)||s.xp<0||s.xp>100000000||!s.stats||typeof s.stats!=="object"||!Array.isArray(s.log)||s.log.length>500)return send(res,400,{error:"Некорректные данные прогресса."});const stats={};for(const n of names){const v=Number(s.stats[n]);if(!Number.isFinite(v))return send(res,400,{error:"Некорректные характеристики."});stats[n]=Math.max(0,Math.min(100,Math.round(v)))}const log=s.log.slice(0,500).map(x=>({name:clean(x.name,100),stat:names.includes(x.stat)?x.stat:"Тело",delta:Math.max(-100,Math.min(100,Number(x.delta)||0)),xp:Math.max(0,Math.min(1000,Number(x.xp)||0)),date:clean(x.date,40)}));const actions=Array.isArray(s.actions)?s.actions.slice(0,20).map(x=>({name:clean(x.name,80),stat:names.includes(x.stat)?x.stat:"Тело"})).filter(x=>x.name.length>=1):[];await pool.query("INSERT INTO progress(user_id,state,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET state=EXCLUDED.state,updated_at=now()",[u.id,JSON.stringify({xp:s.xp,stats,log,actions})]);return send(res,200,{ok:true})}
 if(route==="/api/leaderboard"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;const r=await pool.query("SELECT u.id,u.display_name,COALESCE((p.state->>'xp')::int,0) AS xp FROM users u LEFT JOIN progress p ON p.user_id=u.id WHERE u.active=true ORDER BY xp DESC,u.created_at ASC LIMIT 100");return send(res,200,{items:r.rows.map(x=>({id:x.id,displayName:x.display_name,xp:x.xp,level:levelForXp(x.xp)}))})}
 if(route==="/api/invites"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может управлять приглашениями."});const r=await pool.query("SELECT id,expires_at,created_at FROM invites WHERE used_at IS NULL AND expires_at>now() ORDER BY created_at DESC");return send(res,200,{items:r.rows})}
 if(route.startsWith("/api/invites/")&&req.method==="DELETE"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может отзывать приглашения."});const id=Number(route.split("/").pop());if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректное приглашение."});const r=await pool.query("UPDATE invites SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id",[id]);return r.rowCount?send(res,200,{ok:true}):send(res,404,{error:"Приглашение уже использовано или отозвано."})}
 if(route==="/api/members"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может управлять участниками."});const r=await pool.query("SELECT id,email,display_name,role,created_at FROM users WHERE active=true ORDER BY created_at");return send(res,200,{items:r.rows})}
 if(route.startsWith("/api/members/")&&req.method==="DELETE"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может отзывать доступ."});const id=Number(route.split("/").pop());if(!Number.isSafeInteger(id)||id<1||String(id)===String(u.id))return send(res,400,{error:"Нельзя отозвать доступ этому аккаунту."});const c=await pool.connect();try{await c.query("BEGIN");const r=await c.query("UPDATE users SET active=false WHERE id=$1 AND role='member' AND active=true RETURNING id",[id]);if(!r.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Участник не найден или уже отключён."})}await c.query("DELETE FROM sessions WHERE user_id=$1",[id]);await c.query("COMMIT");return send(res,200,{ok:true})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}}
 if(route==="/api/invites"&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Создавать приглашения может только владелец."});const code=crypto.randomBytes(16).toString("hex").toUpperCase();const r=await pool.query("INSERT INTO invites(code_hash,created_by,expires_at) VALUES($1,$2,now()+interval '10 minutes') RETURNING id",[hash(code),u.id]);return send(res,201,{code,inviteId:r.rows[0].id,expiresInMinutes:10})}
 if(route.startsWith("/api/"))return send(res,404,{error:"Не найдено."});
 fs.readFile(htmlFile,(err,data)=>{if(err)return send(res,500,{error:"Файл приложения недоступен."});res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});res.end(data)});
}
initDb().then(()=>http.createServer((req,res)=>handle(req,res).catch(e=>{console.error("Request failed:",e.message);if(!res.headersSent)send(res,500,{error:"Внутренняя ошибка сервера."});else res.end()})).listen(PORT,"0.0.0.0",()=>console.log("MY-LEVEL listening on "+PORT))).catch(e=>{console.error("Database initialization failed:",e);process.exit(1)});
