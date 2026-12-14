"use strict";
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto"),net=require("net");
const {Pool}=require("pg"),bcrypt=require("bcryptjs");
const PORT=Number(process.env.PORT||8080);
if(!process.env.DATABASE_URL)throw new Error("DATABASE_URL is required");
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==="false"?false:{rejectUnauthorized:false},max:5,idleTimeoutMillis:30000,connectionTimeoutMillis:10000});
const COOKIE="my_level_session";let startupSmokePassed=false;
const DIRECTIONS=[
{id:"body",title:"Тело",emoji:"↗",description:"Энергия, движение и восстановление",action:"20 минут движения",detail:"Прогулка, тренировка или растяжка"},
{id:"career",title:"Карьера и деньги",emoji:"↗",description:"Навыки, работа и финансовая устойчивость",action:"30 минут на важный навык",detail:"Практика, обучение или работа над результатом"},
{id:"mind",title:"Голова",emoji:"↗",description:"Мышление, знания и внутреннее спокойствие",action:"15 минут чтения",detail:"Книга, полезный материал или осмысленное обучение"}
];
function hash(v){return crypto.createHash("sha256").update(v).digest("hex")}
function token(){return crypto.randomBytes(32).toString("base64url")}
function send(res,status,data,extra={}){res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...extra});res.end(JSON.stringify(data))}
function clean(v,n){return typeof v==="string"?v.trim().slice(0,n):""}
function validEmail(v){return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)&&v.length<=254}
function cookies(req){return Object.fromEntries((req.headers.cookie||"").split(";").map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf("=");return i<0?[x,""]:[x.slice(0,i),decodeURIComponent(x.slice(i+1))]}))}
function body(req){return new Promise((resolve,reject)=>{let raw="";req.on("data",c=>{raw+=c;if(raw.length>150000){reject(new Error("Body too large"));req.destroy()}});req.on("end",()=>{try{resolve(raw?JSON.parse(raw):{})}catch{reject(new Error("Invalid JSON"))}});req.on("error",reject)})}
function originOK(req){if(!req.headers.origin)return true;try{return new URL(req.headers.origin).host===req.headers.host}catch{return false}}
async function me(req){const s=cookies(req).my_level_session;if(!s)return null;const r=await pool.query("SELECT u.id,u.email,u.display_name,u.role,u.avatar_data FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true",[hash(s)]);return r.rows[0]||null}
async function needUser(req,res){const u=await me(req);if(!u)send(res,401,{error:"Войди в аккаунт."});return u}
async function session(u,res){const t=token();await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')",[hash(t),u.id]);res.setHeader("Set-Cookie",COOKIE+"="+encodeURIComponent(t)+"; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000")}
function clientIp(req){
 const candidate=clean(req.headers["x-real-ip"],100);
 if(candidate&&net.isIP(candidate))return candidate;
 const peer=req.socket&&req.socket.remoteAddress;
 return peer&&net.isIP(peer)?peer:"unknown";
}
function loginKeys(email,ip){return {pair:hash("login-pair:"+email+":"+ip),ip:hash("login-ip:"+ip)}}
async function checkLoginLimit(email,ip){
 const keys=loginKeys(email,ip),r=await pool.query("SELECT bucket_key,attempt_count,GREATEST(1,CEIL(EXTRACT(EPOCH FROM(window_started_at+interval '15 minutes'-now())))::int) AS retry_after FROM auth_rate_limits WHERE bucket_key=ANY($1::text[])",[[keys.pair,keys.ip]]);
 const pair=r.rows.find(x=>x.bucket_key===keys.pair),ipRow=r.rows.find(x=>x.bucket_key===keys.ip);
 const blocked=!!(pair&&pair.attempt_count>=10)||!!(ipRow&&ipRow.attempt_count>=60);
 return {blocked,retryAfter:Math.max(pair&&pair.attempt_count>=10?pair.retry_after:0,ipRow&&ipRow.attempt_count>=60?ipRow.retry_after:0)};
}
async function recordLoginFailure(email,ip){
 const keys=loginKeys(email,ip);
 await pool.query("INSERT INTO auth_rate_limits(bucket_key,window_started_at,attempt_count) SELECT bucket_key,now(),1 FROM unnest($1::text[]) AS t(bucket_key) ON CONFLICT(bucket_key) DO UPDATE SET window_started_at=CASE WHEN auth_rate_limits.window_started_at<now()-interval '15 minutes' THEN now() ELSE auth_rate_limits.window_started_at END,attempt_count=CASE WHEN auth_rate_limits.window_started_at<now()-interval '15 minutes' THEN 1 ELSE auth_rate_limits.attempt_count+1 END",[[keys.pair,keys.ip]]);
}
async function clearLoginPair(email,ip){const keys=loginKeys(email,ip);await pool.query("DELETE FROM auth_rate_limits WHERE bucket_key=$1",[keys.pair])}
async function checkBootstrapLimit(ip){
 const key=hash("bootstrap-ip:"+ip);
 const r=await pool.query("SELECT attempt_count,GREATEST(1,CEIL(EXTRACT(EPOCH FROM(window_started_at+interval '15 minutes'-now())))::int) AS retry_after FROM auth_rate_limits WHERE bucket_key=$1",[key]);
 const row=r.rows[0];
 return {blocked:!!row&&row.attempt_count>=5,retryAfter:row&&row.attempt_count>=5?row.retry_after:0};
}
async function recordBootstrapFailure(ip){
 const key=hash("bootstrap-ip:"+ip);
 await pool.query("INSERT INTO auth_rate_limits(bucket_key,window_started_at,attempt_count) VALUES($1,now(),1) ON CONFLICT(bucket_key) DO UPDATE SET window_started_at=CASE WHEN auth_rate_limits.window_started_at<now()-interval '15 minutes' THEN now() ELSE auth_rate_limits.window_started_at END,attempt_count=CASE WHEN auth_rate_limits.window_started_at<now()-interval '15 minutes' THEN 1 ELSE auth_rate_limits.attempt_count+1 END",[key]);
}
async function initDb(){
 await pool.query("CREATE TABLE IF NOT EXISTS users(id BIGSERIAL PRIMARY KEY,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),active BOOLEAN NOT NULL DEFAULT true,created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true");
 await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT");
 await pool.query("CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query("CREATE TABLE IF NOT EXISTS auth_rate_limits(bucket_key TEXT PRIMARY KEY,window_started_at TIMESTAMPTZ NOT NULL,attempt_count INTEGER NOT NULL DEFAULT 0)");
 await pool.query("DELETE FROM auth_rate_limits WHERE window_started_at<now()-interval '1 day'");
 await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query("CREATE TABLE IF NOT EXISTS invites(code_hash TEXT PRIMARY KEY,id BIGSERIAL UNIQUE,created_by BIGINT NOT NULL REFERENCES users(id),expires_at TIMESTAMPTZ NOT NULL,used_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
 await pool.query("ALTER TABLE invites ADD COLUMN IF NOT EXISTS id BIGSERIAL");
 await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS invites_id_idx ON invites(id)");
 const c=await pool.connect();try{await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(424245)");const v="vector-minimal-skeleton-v1",seen=await c.query("SELECT 1 FROM schema_migrations WHERE version=$1",[v]);if(!seen.rowCount){
  const keep=new Set(["users","sessions","auth_rate_limits","schema_migrations","invites"]);
  const tables=await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  for(const row of tables.rows){if(!keep.has(row.tablename))await c.query('DROP TABLE IF EXISTS "'+row.tablename.replace(/"/g,'""')+'" CASCADE')}
  await c.query("ALTER TABLE users DROP COLUMN IF EXISTS vip_until");
  await c.query("INSERT INTO schema_migrations(version) VALUES($1)",[v]);
 }await c.query("COMMIT")}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 await pool.query("CREATE TABLE IF NOT EXISTS daily_checkins(user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,day DATE NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('body','career','mind')),completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(user_id,day,direction))");
 await pool.query("CREATE INDEX IF NOT EXISTS daily_checkins_user_day_idx ON daily_checkins(user_id,day DESC)");
 await pool.query("CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at)");
}
async function dashboard(u){
 const [today,week,month]=await Promise.all([
  pool.query("SELECT direction FROM daily_checkins WHERE user_id=$1 AND day=CURRENT_DATE",[u.id]),
  pool.query("SELECT COUNT(*)::int AS done FROM daily_checkins WHERE user_id=$1 AND day>=CURRENT_DATE-6 AND day<=CURRENT_DATE",[u.id]),
  pool.query("SELECT COUNT(*)::int AS done FROM daily_checkins WHERE user_id=$1 AND day>=CURRENT_DATE-29 AND day<=CURRENT_DATE",[u.id])
 ]);
 const completed=new Set(today.rows.map(x=>x.direction));
 return {date:(await pool.query("SELECT CURRENT_DATE::text AS day")).rows[0].day,directions:DIRECTIONS.map(d=>({...d,done:completed.has(d.id)})),todayDone:completed.size,todayTotal:3,weekDone:week.rows[0].done,weekTotal:21,monthDone:month.rows[0].done,monthTotal:90};
}
async function handle(req,res){
 const url=new URL(req.url,"http://"+(req.headers.host||"localhost")),route=url.pathname;
 if(route==="/health")return send(res,startupSmokePassed?200:503,{ok:startupSmokePassed});
 if(route==="/sw.js"){const data=fs.readFileSync(path.join(__dirname,"sw.js"));res.writeHead(200,{"Content-Type":"application/javascript; charset=utf-8","Cache-Control":"no-cache"});return res.end(data)}
 if(route.startsWith("/api/")&&!originOK(req))return send(res,403,{error:"Недопустимый источник запроса."});
 if(route==="/api/setup-status"&&req.method==="GET"){const r=await pool.query("SELECT EXISTS(SELECT 1 FROM users WHERE role='owner') AS has_owner");return send(res,200,{needsSetup:!r.rows[0].has_owner})}
 if(route==="/api/setup"&&req.method==="POST"){const b=await body(req),code=clean(b.code,200),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"",ip=clientIp(req),limit=await checkBootstrapLimit(ip);if(limit.blocked)return send(res,429,{error:"Слишком много попыток настройки. Попробуй через 15 минут."},{"Retry-After":String(limit.retryAfter)});const expected=process.env.BOOTSTRAP_CODE||"",providedHash=Buffer.from(hash(code)),expectedHash=Buffer.from(hash(expected));if(!expected||!crypto.timingSafeEqual(providedHash,expectedHash)){await recordBootstrapFailure(ip);return send(res,403,{error:"Неверный код первого владельца."});}if(!validEmail(email)||pw.length<10||name.length<2)return send(res,400,{error:"Проверь данные. Пароль — не короче 10 символов."});const c=await pool.connect();try{await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(424242)");if((await c.query("SELECT id FROM users WHERE role='owner' LIMIT 1")).rowCount){await c.query("ROLLBACK");return send(res,409,{error:"Владелец уже существует."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name,role) VALUES($1,$2,$3,'owner') RETURNING id,email,display_name,role",[email,ph,name]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже занята."});throw e}finally{c.release()}}
 if(route==="/api/register"&&req.method==="POST"){const b=await body(req),code=clean(b.inviteCode,100).replace(/\s/g,"").toUpperCase(),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"";if(!code||!validEmail(email)||pw.length<10||name.length<2)return send(res,400,{error:"Проверь приглашение, почту, имя и пароль."});const c=await pool.connect();try{await c.query("BEGIN");const inv=await c.query("SELECT code_hash FROM invites WHERE code_hash=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE",[hash(code)]);if(!inv.rowCount){await c.query("ROLLBACK");return send(res,403,{error:"Приглашение недействительно или истекло."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name) VALUES($1,$2,$3) RETURNING id,email,display_name,role",[email,ph,name]);await c.query("UPDATE invites SET used_at=now() WHERE code_hash=$1",[hash(code)]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже зарегистрирована."});throw e}finally{c.release()}}
 if(route==="/api/login"&&req.method==="POST"){const b=await body(req),email=clean(b.email,254).toLowerCase(),pw=typeof b.password==="string"?b.password:"",ip=clientIp(req),limit=await checkLoginLimit(email,ip);if(limit.blocked)return send(res,429,{error:"Слишком много попыток входа. Попробуй через 15 минут."},{"Retry-After":String(limit.retryAfter)});const r=await pool.query("SELECT id,email,password_hash,display_name,role,avatar_data FROM users WHERE email=$1 AND active=true",[email]),u=r.rows[0];if(!u||!(await bcrypt.compare(pw,u.password_hash))){await recordLoginFailure(email,ip);return send(res,401,{error:"Неверная почта или пароль."})}await clearLoginPair(email,ip);delete u.password_hash;await session(u,res);return send(res,200,{user:u})}
 if(route==="/api/logout"&&req.method==="POST"){const s=cookies(req).my_level_session;if(s)await pool.query("DELETE FROM sessions WHERE token_hash=$1",[hash(s)]);res.setHeader("Set-Cookie",COOKIE+"=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");return send(res,200,{ok:true})}
 if(route==="/api/me"&&req.method==="GET"){const u=await me(req);return u?send(res,200,{user:u}):send(res,401,{error:"Не выполнен вход."})}
 if(route==="/api/invites"&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может приглашать участников."});const code=crypto.randomBytes(16).toString("hex").toUpperCase();await pool.query("INSERT INTO invites(code_hash,created_by,expires_at) VALUES($1,$2,now()+interval '24 hours')",[hash(code),u.id]);return send(res,201,{code,expiresInHours:24})}
 if(route==="/api/members"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;const r=await pool.query("SELECT id,display_name,role,created_at FROM users WHERE active=true ORDER BY display_name ASC");return send(res,200,{members:r.rows})}
 if(route==="/api/dashboard"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;return send(res,200,await dashboard(u))}
 if(route==="/api/checkin"&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;const b=await body(req),direction=clean(b.direction,20);if(!DIRECTIONS.some(d=>d.id===direction))return send(res,400,{error:"Неизвестное направление."});const exists=await pool.query("SELECT 1 FROM daily_checkins WHERE user_id=$1 AND day=CURRENT_DATE AND direction=$2",[u.id,direction]);if(exists.rowCount){await pool.query("DELETE FROM daily_checkins WHERE user_id=$1 AND day=CURRENT_DATE AND direction=$2",[u.id,direction])}else{await pool.query("INSERT INTO daily_checkins(user_id,day,direction) VALUES($1,CURRENT_DATE,$2) ON CONFLICT DO NOTHING",[u.id,direction])}return send(res,200,await dashboard(u))}
 if(route.startsWith("/api/"))return send(res,404,{error:"Не найдено."});
 if(route==="/favicon.ico"){res.writeHead(204);return res.end()}
 if(route==="/"){const data=fs.readFileSync(path.join(__dirname,"index.html"));res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});return res.end(data)}
 return send(res,404,{error:"Не найдено."})
}
async function startup(){await initDb();const server=http.createServer((req,res)=>handle(req,res).catch(e=>{console.error("Request failed:",e.message);if(!res.headersSent)send(res,500,{error:"Ошибка сервера."});else res.end()}));server.listen(PORT,"0.0.0.0",async()=>{try{const r=await fetch("http://127.0.0.1:"+PORT+"/");const html=await r.text();if(!r.ok||!html.includes('id="authForm"')||!html.includes('id="app"')||!html.includes('ВЕКТОР'))throw new Error("Vector app shell failed");startupSmokePassed=true;console.log("STARTUP_SMOKE ALL_CHECKS_PASSED")}catch(e){console.error("STARTUP_SMOKE CHECKS_FAILED",e.message)}})}
startup().catch(e=>{console.error("Database initialization failed:",e);process.exit(1)});
