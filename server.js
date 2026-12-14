const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const PORT = Number(process.env.PORT || 8080);
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
const htmlFile = path.join(__dirname, "index.html");
const COOKIE = "my_level_session";
let startupSmokePassed = false;

function hash(v) { return crypto.createHash("sha256").update(v).digest("hex"); }
function token() { return crypto.randomBytes(32).toString("base64url"); }
function send(res, status, body, extra={}) { res.writeHead(status, {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...extra}); res.end(JSON.stringify(body)); }
function cookies(req) { return Object.fromEntries((req.headers.cookie||"").split(";").map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf("=");return i<0?[x,""]:[x.slice(0,i),decodeURIComponent(x.slice(i+1))]})); }
function clean(v,n) { return typeof v==="string"?v.trim().slice(0,n):""; }
function levelForXp(xp) { let level=1,remaining=xp;while(remaining>=Math.round(40+6*(level-1)+0.5*(level-1)*(level-1))){remaining-=Math.round(40+6*(level-1)+0.5*(level-1)*(level-1));level++;}return level; }
function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)&&v.length<=254; }
function originOK(req) { if(!req.headers.origin)return true;try{return new URL(req.headers.origin).host===req.headers.host}catch{return false} }
function body(req) { return new Promise((resolve,reject)=>{let raw="";req.on("data",c=>{raw+=c;if(raw.length>150000){reject(new Error("Body too large"));req.destroy()}});req.on("end",()=>{try{resolve(raw?JSON.parse(raw):{})}catch{reject(new Error("Invalid JSON"))}});req.on("error",reject)}); }
async function limited(req,res,key) { const ip=req.headers["x-forwarded-for"]?.split(",")[0]?.trim()||req.socket.remoteAddress||"x", bucket=key+":"+hash(ip); const r=await pool.query("INSERT INTO auth_rate_limits(bucket_key,window_started_at,attempt_count) VALUES($1,now(),1) ON CONFLICT(bucket_key) DO UPDATE SET window_started_at=CASE WHEN auth_rate_limits.window_started_at<=now()-interval '15 minutes' THEN now() ELSE auth_rate_limits.window_started_at END,attempt_count=CASE WHEN auth_rate_limits.window_started_at<=now()-interval '15 minutes' THEN 1 ELSE auth_rate_limits.attempt_count+1 END RETURNING attempt_count",[bucket]); if(Number(r.rows[0].attempt_count)>12){send(res,429,{error:"Слишком много попыток. Попробуй позже."});return false} return true; }
async function me(req) { const s=cookies(req).my_level_session;if(!s)return null;const r=await pool.query("SELECT u.id,u.email,u.display_name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true",[hash(s)]);return r.rows[0]||null; }
async function needUser(req,res) { const u=await me(req);if(!u)send(res,401,{error:"Нужно войти в аккаунт."});return u; }
async function session(u,res) { const t=token();await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')",[hash(t),u.id]);res.setHeader("Set-Cookie","my_level_session="+encodeURIComponent(t)+"; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000"); }
async function initDb() {
 await pool.query([
 "CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),active BOOLEAN NOT NULL DEFAULT true,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true",
 "ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT",
 "ALTER TABLE users ADD COLUMN IF NOT EXISTS vip_until TIMESTAMPTZ",
 "CREATE TABLE IF NOT EXISTS member_events (id BIGSERIAL PRIMARY KEY,target_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,actor_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,event_type TEXT NOT NULL CHECK(event_type='vip'),payload JSONB NOT NULL DEFAULT '{}'::jsonb,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),seen_at TIMESTAMPTZ)",
 "CREATE INDEX IF NOT EXISTS member_events_unseen_idx ON member_events(target_user_id,seen_at,id)",
 "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE TABLE IF NOT EXISTS auth_rate_limits (bucket_key TEXT PRIMARY KEY,window_started_at TIMESTAMPTZ NOT NULL,attempt_count INTEGER NOT NULL DEFAULT 0)",
 "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY,applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE INDEX IF NOT EXISTS auth_rate_limits_window_idx ON auth_rate_limits(window_started_at)",
 "CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY,id BIGSERIAL UNIQUE,created_by BIGINT NOT NULL REFERENCES users(id),expires_at TIMESTAMPTZ NOT NULL,used_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "ALTER TABLE invites ADD COLUMN IF NOT EXISTS id BIGSERIAL",
 "CREATE UNIQUE INDEX IF NOT EXISTS invites_id_idx ON invites(id)",
 "CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at)",

 "CREATE TABLE IF NOT EXISTS goals (id BIGSERIAL PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',direction TEXT NOT NULL CHECK(direction IN ('body','career_money','mind','development')),status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','paused','archived')),deadline DATE,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),completed_at TIMESTAMPTZ)",
 "CREATE INDEX IF NOT EXISTS goals_user_status_idx ON goals(user_id,status,created_at DESC)",
 "CREATE TABLE IF NOT EXISTS goal_steps (id BIGSERIAL PRIMARY KEY,goal_id BIGINT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,title TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),completed_at TIMESTAMPTZ)",
 "CREATE INDEX IF NOT EXISTS goal_steps_goal_order_idx ON goal_steps(goal_id,sort_order,id)",
 "CREATE TABLE IF NOT EXISTS activity_events (id BIGSERIAL PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,goal_id BIGINT REFERENCES goals(id) ON DELETE SET NULL,step_id BIGINT REFERENCES goal_steps(id) ON DELETE SET NULL,goal_title TEXT NOT NULL DEFAULT '',source_type TEXT NOT NULL CHECK(source_type IN ('action','goal_step')),title TEXT NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('body','career_money','mind','development')),note TEXT NOT NULL DEFAULT '',duration_minutes INTEGER CHECK(duration_minutes BETWEEN 0 AND 1440),occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),xp_awarded INTEGER NOT NULL DEFAULT 8 CHECK(xp_awarded>=0),idempotency_key TEXT,reversed_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(user_id,idempotency_key))",
 "CREATE INDEX IF NOT EXISTS activity_events_user_date_idx ON activity_events(user_id,occurred_at DESC) WHERE reversed_at IS NULL",
 "CREATE INDEX IF NOT EXISTS activity_events_user_direction_idx ON activity_events(user_id,direction,occurred_at DESC) WHERE reversed_at IS NULL",
 "CREATE TABLE IF NOT EXISTS action_templates (id BIGSERIAL PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('body','career_money','mind','development')),goal_id BIGINT REFERENCES goals(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE INDEX IF NOT EXISTS action_templates_user_idx ON action_templates(user_id,created_at DESC)",
 "CREATE TABLE IF NOT EXISTS habits (id BIGSERIAL PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('body','career_money','mind','development')),target_per_week INTEGER NOT NULL DEFAULT 7 CHECK(target_per_week BETWEEN 1 AND 7),status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
 "CREATE INDEX IF NOT EXISTS habits_user_status_idx ON habits(user_id,status,created_at DESC)",
 "CREATE TABLE IF NOT EXISTS habit_logs (id BIGSERIAL PRIMARY KEY,habit_id BIGINT NOT NULL REFERENCES habits(id) ON DELETE CASCADE,user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,completed_on DATE NOT NULL DEFAULT CURRENT_DATE,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(habit_id,user_id,completed_on))",
 "CREATE INDEX IF NOT EXISTS habit_logs_user_date_idx ON habit_logs(user_id,completed_on DESC)",
 ].join(";"));
 const c=await pool.connect();
 try {
  await c.query("BEGIN");
  await c.query("SELECT pg_advisory_xact_lock(424243)");
  const applied=await c.query("SELECT 1 FROM schema_migrations WHERE version=$1",["four-life-spheres-v1"]);
  if(!applied.rowCount){
   await c.query("ALTER TABLE goals DROP CONSTRAINT IF EXISTS goals_direction_check");
   await c.query("ALTER TABLE goals ADD CONSTRAINT goals_direction_check CHECK(direction IN ('body','career_money','mind','development'))");
   await c.query("ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_direction_check");
   await c.query("ALTER TABLE activity_events ADD CONSTRAINT activity_events_direction_check CHECK(direction IN ('body','career_money','mind','development'))");
   await c.query("ALTER TABLE action_templates DROP CONSTRAINT IF EXISTS action_templates_direction_check");
   await c.query("ALTER TABLE action_templates ADD CONSTRAINT action_templates_direction_check CHECK(direction IN ('body','career_money','mind','development'))");
   await c.query("INSERT INTO schema_migrations(version) VALUES($1)",["four-life-spheres-v1"]);
  }
  await c.query("COMMIT");
 } catch(e) { await c.query("ROLLBACK"); throw e; }
 finally { c.release(); }
 const cleanup=await pool.connect();
 try {
  await cleanup.query("BEGIN");
  await cleanup.query("SELECT pg_advisory_xact_lock(424244)");
  const version="remove-legacy-social-features-v1";
  const applied=await cleanup.query("SELECT 1 FROM schema_migrations WHERE version=$1",[version]);
  if(!applied.rowCount){
   await cleanup.query("DELETE FROM member_events WHERE event_type='snowball'");
   await cleanup.query("ALTER TABLE member_events DROP CONSTRAINT IF EXISTS member_events_event_type_check");
   await cleanup.query("ALTER TABLE member_events ADD CONSTRAINT member_events_event_type_check CHECK(event_type='vip')");
   await cleanup.query("DO $$ BEGIN IF to_regclass('public.appeals') IS NOT NULL THEN DROP TABLE public.appeals; END IF; END $$");
   await cleanup.query("INSERT INTO schema_migrations(version) VALUES($1)",[version]);
  }
  await cleanup.query("COMMIT");
 } catch(e) { await cleanup.query("ROLLBACK"); throw e; }
 finally { cleanup.release(); }
}
async function handle(req,res) {
 const url=new URL(req.url,"http://"+(req.headers.host||"localhost")), route=url.pathname;
 if(route==="/health"){if(!startupSmokePassed)return send(res,503,{ok:false,reason:"Startup checks are still running or failed."});await pool.query("SELECT 1");return send(res,200,{ok:true});}
 if(route==="/sw.js"){fs.readFile(path.join(__dirname,"sw.js"),(err,data)=>{if(err){res.writeHead(404,{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"});return res.end("Not found")}res.writeHead(200,{"Content-Type":"application/javascript; charset=utf-8","Cache-Control":"no-cache"});res.end(data)});return;}
 if(route.startsWith("/api/")&&!originOK(req))return send(res,403,{error:"Недопустимый источник запроса."});
 if(route==="/api/client-diagnostic"&&req.method==="POST"){const b=await body(req);console.error("CLIENT_DIAGNOSTIC",JSON.stringify({type:clean(b.type,30),message:clean(b.message,300),source:clean(b.source,120),line:Number.isFinite(Number(b.line))?Number(b.line):0}));res.writeHead(204,{"Cache-Control":"no-store"});res.end();return;}

 if(route==="/api/setup-status"&&req.method==="GET"){const r=await pool.query("SELECT EXISTS(SELECT 1 FROM users) AS has_users");return send(res,200,{needsSetup:!r.rows[0].has_users})}
 if(route==="/api/setup"&&req.method==="POST"){
  if(!(await limited(req,res,"setup")))return;const b=await body(req),code=clean(b.code,200),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"";
  const supplied=hash(code),expected=hash(process.env.BOOTSTRAP_CODE||"");
  if(!process.env.BOOTSTRAP_CODE||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))return send(res,403,{error:"Неверный код первого владельца."});
  if(!validEmail(email)||pw.length<10||pw.length>200||name.length<2)return send(res,400,{error:"Проверь почту, имя и пароль (не менее 10 символов)."});
  const c=await pool.connect();try{await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(424242)");if((await c.query("SELECT id FROM users LIMIT 1")).rowCount){await c.query("ROLLBACK");return send(res,409,{error:"Первый аккаунт уже создан."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name,role) VALUES($1,$2,$3,'owner') RETURNING id,email,display_name,role",[email,ph,name]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже зарегистрирована."});throw e}finally{c.release()}
 }
 if(route==="/api/register"&&req.method==="POST"){
  if(!(await limited(req,res,"register")))return;const b=await body(req),code=clean(b.inviteCode,100).replace(/\s/g,"").toUpperCase(),email=clean(b.email,254).toLowerCase(),name=clean(b.displayName,40),pw=typeof b.password==="string"?b.password:"";
  if(!code||!validEmail(email)||pw.length<10||pw.length>200||name.length<2)return send(res,400,{error:"Проверь приглашение, почту, имя и пароль (не менее 10 символов)."});
  const c=await pool.connect();try{await c.query("BEGIN");const inv=await c.query("SELECT code_hash FROM invites WHERE code_hash=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE",[hash(code)]);if(!inv.rowCount){await c.query("ROLLBACK");return send(res,403,{error:"Приглашение недействительно или уже использовано."})}const ph=await bcrypt.hash(pw,12),r=await c.query("INSERT INTO users(email,password_hash,display_name) VALUES($1,$2,$3) RETURNING id,email,display_name,role",[email,ph,name]);await c.query("UPDATE invites SET used_at=now() WHERE code_hash=$1",[hash(code)]);await c.query("COMMIT");await session(r.rows[0],res);return send(res,201,{user:r.rows[0]})}catch(e){await c.query("ROLLBACK");if(e.code==="23505")return send(res,409,{error:"Такая почта уже зарегистрирована."});throw e}finally{c.release()}
 }
 if(route==="/api/login"&&req.method==="POST"){
const b=await body(req),email=clean(b.email,254).toLowerCase(),pw=typeof b.password==="string"?b.password:"",r=await pool.query("SELECT id,email,password_hash,display_name,role,avatar_data FROM users WHERE email=$1 AND active=true",[email]),u=r.rows[0];if(!u||!(await bcrypt.compare(pw,u.password_hash)))return send(res,401,{error:"Неверная почта или пароль."});delete u.password_hash;await session(u,res);return send(res,200,{user:u})
 }
 if(route==="/api/logout"&&req.method==="POST"){const s=cookies(req).my_level_session;if(s)await pool.query("DELETE FROM sessions WHERE token_hash=$1",[hash(s)]);res.setHeader("Set-Cookie","my_level_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");return send(res,200,{ok:true})}
 if(route==="/api/me"&&req.method==="GET"){const u=await me(req);if(!u)return send(res,401,{error:"Не выполнен вход."});const r=await pool.query("SELECT avatar_data,vip_until FROM users WHERE id=$1",[u.id]);u.avatar_data=r.rows[0]?.avatar_data||null;u.vip_until=r.rows[0]?.vip_until||null;return send(res,200,{user:u})}
 if(route==="/api/me/events"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;const r=await pool.query("SELECT e.id,e.event_type,e.payload,e.created_at,COALESCE(a.display_name,'Управляющий') AS actor_name FROM member_events e LEFT JOIN users a ON a.id=e.actor_user_id WHERE e.target_user_id=$1 AND e.seen_at IS NULL ORDER BY e.id LIMIT 20",[u.id]);if(r.rowCount)await pool.query("UPDATE member_events SET seen_at=now() WHERE id=ANY($1::bigint[])",[r.rows.map(x=>x.id)]);return send(res,200,{items:r.rows})}
 if(route==="/api/profile/avatar"&&req.method==="PUT"){const u=await needUser(req,res);if(!u)return;const b=await body(req),avatar=typeof b.avatarData==="string"?b.avatarData:"";if(!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(avatar)||avatar.length>60000)return send(res,400,{error:"Изображение не подходит. Загрузи JPG или другое фото ещё раз."});await pool.query("UPDATE users SET avatar_data=$1 WHERE id=$2",[avatar,u.id]);return send(res,200,{ok:true,avatarData:avatar})}
 if(route==="/api/profile/name"&&req.method==="PUT"){const u=await needUser(req,res);if(!u)return;const b=await body(req),name=clean(b.displayName,40);if(name.length<2)return send(res,400,{error:"Имя должно содержать хотя бы 2 символа."});await pool.query("UPDATE users SET display_name=$1 WHERE id=$2",[name,u.id]);return send(res,200,{ok:true,displayName:name})}


 // New normalized workspace API. Legacy routes remain temporarily for a no-downtime UI switch.
 if(route==="/api/workspace"&&req.method==="GET"){
  const u=await needUser(req,res);if(!u)return;
  const [goals,steps,actions,events,habits]=await Promise.all([
   pool.query("SELECT id,title,description,direction,status,deadline,created_at,updated_at,completed_at FROM goals WHERE user_id=$1 AND status<>'archived' ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,created_at DESC",[u.id]),
   pool.query("SELECT s.id,s.goal_id,s.title,s.sort_order,s.created_at,s.completed_at FROM goal_steps s JOIN goals g ON g.id=s.goal_id WHERE g.user_id=$1 ORDER BY s.goal_id,s.sort_order,s.id",[u.id]),
   pool.query("SELECT id,title,direction,goal_id,created_at FROM action_templates WHERE user_id=$1 ORDER BY created_at DESC LIMIT 40",[u.id]),
   pool.query("SELECT e.id,e.goal_id,e.step_id,e.goal_title,e.source_type,e.title,e.direction,e.note,e.duration_minutes,e.occurred_at,e.xp_awarded,e.reversed_at FROM activity_events e WHERE e.user_id=$1 ORDER BY e.occurred_at DESC,e.id DESC LIMIT 300",[u.id]),
   pool.query("SELECT h.id,h.title,h.direction,h.target_per_week,h.status,h.created_at,EXISTS(SELECT 1 FROM habit_logs hl WHERE hl.habit_id=h.id AND hl.user_id=h.user_id AND hl.completed_on=CURRENT_DATE) AS completed_today,(SELECT count(*)::int FROM habit_logs hl WHERE hl.habit_id=h.id AND hl.user_id=h.user_id AND hl.completed_on>=CURRENT_DATE-6) AS week_count FROM habits h WHERE h.user_id=$1 ORDER BY CASE h.status WHEN 'active' THEN 0 ELSE 1 END,h.created_at DESC",[u.id])
  ]);
  const byGoal=new Map();for(const step of steps.rows){const key=String(step.goal_id);if(!byGoal.has(key))byGoal.set(key,[]);byGoal.get(key).push(step)}
  return send(res,200,{goals:goals.rows.map(g=>({...g,steps:byGoal.get(String(g.id))||[]})),actions:actions.rows,events:events.rows,habits:habits.rows});
 }

 if(route==="/api/habits"&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;
  const b=await body(req),title=clean(b.title,120),direction=clean(b.direction,30),target=Number(b.targetPerWeek||7);
  if(title.length<2)return send(res,400,{error:"Название привычки должно содержать хотя бы два символа."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери одну из четырёх сфер."});
  if(!Number.isInteger(target)||target<1||target>7)return send(res,400,{error:"Частота должна быть от 1 до 7 раз в неделю."});
  const r=await pool.query("INSERT INTO habits(user_id,title,direction,target_per_week) VALUES($1,$2,$3,$4) RETURNING id,title,direction,target_per_week,status,created_at",[u.id,title,direction,target]);
  return send(res,201,{habit:r.rows[0]});
 }
 const habitEditMatch=route.match(new RegExp("^/api/habits/(\\d+)$"));
 if(habitEditMatch&&req.method==="PATCH"){
  const u=await needUser(req,res);if(!u)return;
  const id=Number(habitEditMatch[1]),b=await body(req),title=clean(b.title,120),direction=clean(b.direction,30),target=Number(b.targetPerWeek);
  if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная привычка."});
  if(title.length<2)return send(res,400,{error:"Название привычки должно содержать хотя бы два символа."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери одну из четырёх сфер."});
  if(!Number.isInteger(target)||target<1||target>7)return send(res,400,{error:"Частота должна быть от 1 до 7 раз в неделю."});
  const r=await pool.query("UPDATE habits SET title=$1,direction=$2,target_per_week=$3,updated_at=now() WHERE id=$4 AND user_id=$5 RETURNING id,title,direction,target_per_week,status",[title,direction,target,id,u.id]);
  if(!r.rowCount)return send(res,404,{error:"Привычка не найдена."});
  return send(res,200,{habit:r.rows[0]});
 }
 const habitPauseMatch=route.match(new RegExp("^/api/habits/(\\d+)/pause$"));
 if(habitPauseMatch&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const id=Number(habitPauseMatch[1]);
  if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная привычка."});
  const r=await pool.query("UPDATE habits SET status=CASE WHEN status='active' THEN 'paused' ELSE 'active' END,updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING status",[id,u.id]);
  if(!r.rowCount)return send(res,404,{error:"Привычка не найдена."});
  return send(res,200,{ok:true,status:r.rows[0].status});
 }
 const habitCheckMatch=route.match(new RegExp("^/api/habits/(\\d+)/check$"));
 if(habitCheckMatch&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const id=Number(habitCheckMatch[1]);
  if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная привычка."});
  const c=await pool.connect();try{
   await c.query("BEGIN");
   const found=await c.query("SELECT id,title,direction,status FROM habits WHERE id=$1 AND user_id=$2 FOR UPDATE",[id,u.id]);
   if(!found.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Привычка не найдена."})}
   const habit=found.rows[0];if(habit.status!=="active"){await c.query("ROLLBACK");return send(res,409,{error:"Сначала возобнови привычку."})}
   const logged=await c.query("INSERT INTO habit_logs(habit_id,user_id,completed_on) VALUES($1,$2,CURRENT_DATE) ON CONFLICT(habit_id,user_id,completed_on) DO NOTHING RETURNING id",[id,u.id]);
   if(!logged.rowCount){await c.query("ROLLBACK");return send(res,409,{error:"Сегодня эта привычка уже отмечена."})}
   const day=(await c.query("SELECT CURRENT_DATE::text AS day")).rows[0].day;
   await c.query("INSERT INTO activity_events(user_id,source_type,title,direction,note,xp_awarded,idempotency_key) VALUES($1,'action',$2,$3,'Привычка: выполнено за день',8,$4)",[u.id,habit.title,habit.direction,"habit:"+id+":"+day]);
   await c.query("COMMIT");return send(res,200,{ok:true,xp:8});
  }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 if(route==="/api/goals"&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const b=await body(req),title=clean(b.title,120),description=clean(b.description,1000),direction=clean(b.direction,30),deadline=clean(b.deadline,10);
  if(title.length<2)return send(res,400,{error:"Название цели должно содержать хотя бы два символа."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери одну из четырёх сфер."});
  if(deadline&&!/^\d{4}-\d{2}-\d{2}$/.test(deadline))return send(res,400,{error:"Проверь дату цели."});
  const r=await pool.query("INSERT INTO goals(user_id,title,description,direction,deadline) VALUES($1,$2,$3,$4,$5) RETURNING id,title,description,direction,status,deadline,created_at,updated_at,completed_at",[u.id,title,description,direction,deadline||null]);
  return send(res,201,{goal:{...r.rows[0],steps:[]}});
 }
 const goalEditMatch=route.match(new RegExp("^/api/goals/(\\d+)$"));
 if(goalEditMatch&&req.method==="PATCH"){
  const u=await needUser(req,res);if(!u)return;
  const id=Number(goalEditMatch[1]),b=await body(req),title=clean(b.title,120),description=clean(b.description,1000),direction=clean(b.direction,30),deadline=clean(b.deadline,10);
  if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная цель."});
  if(title.length<2)return send(res,400,{error:"Название цели должно содержать хотя бы два символа."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери одну из четырёх сфер."});
  if(deadline&&!/^\\d{4}-\\d{2}-\\d{2}$/.test(deadline))return send(res,400,{error:"Проверь дату цели."});
  const c=await pool.connect();try{
   await c.query("BEGIN");
   const updated=await c.query("UPDATE goals SET title=$1,description=$2,direction=$3,deadline=$4,updated_at=now() WHERE id=$5 AND user_id=$6 AND status<>'archived' RETURNING id,title,description,direction,status,deadline,created_at,updated_at,completed_at",[title,description,direction,deadline||null,id,u.id]);
   if(!updated.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Цель не найдена."})}
   await c.query("UPDATE action_templates SET direction=$1 WHERE goal_id=$2 AND user_id=$3",[direction,id,u.id]);
   await c.query("COMMIT");return send(res,200,{goal:updated.rows[0]});
  }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 const goalPauseMatch=route.match(new RegExp("^/api/goals/(\\d+)/pause$"));
 if(goalPauseMatch&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;
  const id=Number(goalPauseMatch[1]);if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная цель."});
  const c=await pool.connect();try{
   await c.query("BEGIN");
   const found=await c.query("SELECT id,status FROM goals WHERE id=$1 AND user_id=$2 FOR UPDATE",[id,u.id]);
   if(!found.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Цель не найдена."})}
   const current=found.rows[0].status;
   if(current==="completed"||current==="archived"){await c.query("ROLLBACK");return send(res,409,{error:"Завершённую или архивную цель нельзя поставить на паузу."})}
   const next=current==="paused"?"active":"paused";
   const updated=await c.query("UPDATE goals SET status=$1,updated_at=now() WHERE id=$2 RETURNING id,status",[next,id]);
   await c.query("COMMIT");return send(res,200,{ok:true,status:updated.rows[0].status});
  }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 const goalStepsMatch=route.match(new RegExp("^/api/goals/(\\d+)/steps$"));
 if(goalStepsMatch&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const goalId=Number(goalStepsMatch[1]),b=await body(req),title=clean(b.title,140);
  if(!Number.isSafeInteger(goalId)||goalId<1)return send(res,400,{error:"Некорректная цель."});
  if(title.length<2)return send(res,400,{error:"Опиши конкретный шаг чуть подробнее."});
  const c=await pool.connect();try{await c.query("BEGIN");const goal=await c.query("SELECT id,status FROM goals WHERE id=$1 AND user_id=$2 FOR UPDATE",[goalId,u.id]);if(!goal.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Цель не найдена."})}if(goal.rows[0].status==="archived"){await c.query("ROLLBACK");return send(res,409,{error:"В архивную цель нельзя добавлять шаги."})}const count=await c.query("SELECT count(*)::int AS n FROM goal_steps WHERE goal_id=$1",[goalId]);if(count.rows[0].n>=50){await c.query("ROLLBACK");return send(res,409,{error:"У цели уже 50 шагов. Разбей её на более понятные части."})}const step=await c.query("INSERT INTO goal_steps(goal_id,title,sort_order) VALUES($1,$2,$3) RETURNING id,goal_id,title,sort_order,created_at,completed_at",[goalId,title,count.rows[0].n]);await c.query("UPDATE goals SET status='active',completed_at=NULL,updated_at=now() WHERE id=$1",[goalId]);await c.query("COMMIT");return send(res,201,{step:step.rows[0]})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 const stepToggleMatch=route.match(new RegExp("^/api/steps/(\\d+)/toggle$"));
 if(stepToggleMatch&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const stepId=Number(stepToggleMatch[1]);if(!Number.isSafeInteger(stepId)||stepId<1)return send(res,400,{error:"Некорректный шаг."});
  const requestBody=await body(req),c=await pool.connect();
  try{
   await c.query("BEGIN");
   const found=await c.query("SELECT s.id,s.goal_id,s.title,s.completed_at,g.user_id,g.direction,g.title AS goal_title FROM goal_steps s JOIN goals g ON g.id=s.goal_id WHERE s.id=$1 AND g.user_id=$2 FOR UPDATE OF s,g",[stepId,u.id]);
   if(!found.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Шаг не найден."})}
   const step=found.rows[0],current=Boolean(step.completed_at),desired=typeof requestBody.completed==="boolean"?requestBody.completed:!current;
   if(desired===current){await c.query("COMMIT");return send(res,200,{ok:true,completed:current,unchanged:true})}
   if(!desired){
    await c.query("UPDATE goal_steps SET completed_at=NULL,updated_at=now() WHERE id=$1",[stepId]);
    await c.query("UPDATE activity_events SET reversed_at=now() WHERE id=(SELECT id FROM activity_events WHERE step_id=$1 AND user_id=$2 AND source_type='goal_step' AND reversed_at IS NULL ORDER BY occurred_at DESC,id DESC LIMIT 1)",[stepId,u.id]);
    await c.query("UPDATE goals SET status='active',completed_at=NULL,updated_at=now() WHERE id=$1",[step.goal_id]);
   }else{
    await c.query("INSERT INTO activity_events(user_id,goal_id,step_id,goal_title,source_type,title,direction,xp_awarded) VALUES($1,$2,$3,$4,'goal_step',$5,$6,8)",[u.id,step.goal_id,stepId,step.goal_title,step.title,step.direction]);
    await c.query("UPDATE goal_steps SET completed_at=now(),updated_at=now() WHERE id=$1",[stepId]);
    const totals=await c.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE completed_at IS NOT NULL)::int AS done FROM goal_steps WHERE goal_id=$1",[step.goal_id]);
    if(totals.rows[0].total>0&&totals.rows[0].total===totals.rows[0].done)await c.query("UPDATE goals SET status='completed',completed_at=now(),updated_at=now() WHERE id=$1",[step.goal_id]);
    else await c.query("UPDATE goals SET status='active',completed_at=NULL,updated_at=now() WHERE id=$1",[step.goal_id]);
   }
   await c.query("COMMIT");return send(res,200,{ok:true,completed:desired});
  }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 const stepDeleteMatch=route.match(new RegExp("^/api/steps/(\\d+)$"));
 if(stepDeleteMatch&&req.method==="DELETE"){
  const u=await needUser(req,res);if(!u)return;const id=Number(stepDeleteMatch[1]);if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректный шаг."});
  const c=await pool.connect();try{await c.query("BEGIN");const found=await c.query("SELECT s.id,s.goal_id FROM goal_steps s JOIN goals g ON g.id=s.goal_id WHERE s.id=$1 AND g.user_id=$2 FOR UPDATE OF s,g",[id,u.id]);if(!found.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Шаг не найден."})}const goalId=found.rows[0].goal_id;await c.query("DELETE FROM goal_steps WHERE id=$1",[id]);const totals=await c.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE completed_at IS NOT NULL)::int AS done FROM goal_steps WHERE goal_id=$1",[goalId]);if(totals.rows[0].total>0&&totals.rows[0].total===totals.rows[0].done)await c.query("UPDATE goals SET status='completed',completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE id=$1",[goalId]);else await c.query("UPDATE goals SET status='active',completed_at=NULL,updated_at=now() WHERE id=$1",[goalId]);await c.query("COMMIT");return send(res,200,{ok:true})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
 }
 const goalDeleteMatch=route.match(new RegExp("^/api/goals/(\\d+)$"));
 if(goalDeleteMatch&&req.method==="DELETE"){
  const u=await needUser(req,res);if(!u)return;const id=Number(goalDeleteMatch[1]);if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректная цель."});const r=await pool.query("DELETE FROM goals WHERE id=$1 AND user_id=$2 RETURNING id",[id,u.id]);return r.rowCount?send(res,200,{ok:true}):send(res,404,{error:"Цель не найдена."});
 }
 const actionDeleteMatch=route.match(new RegExp("^/api/action-templates/(\\d+)$"));
 if(actionDeleteMatch&&req.method==="DELETE"){
  const u=await needUser(req,res);if(!u)return;const id=Number(actionDeleteMatch[1]);if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректное действие."});const r=await pool.query("DELETE FROM action_templates WHERE id=$1 AND user_id=$2 RETURNING id",[id,u.id]);return r.rowCount?send(res,200,{ok:true}):send(res,404,{error:"Быстрое действие не найдено."});
 }
 if(route==="/api/action-templates"&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const b=await body(req),title=clean(b.title,100),direction=clean(b.direction,30),goalId=b.goalId?Number(b.goalId):null;
  if(title.length<2)return send(res,400,{error:"Название действия должно содержать хотя бы два символа."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери сферу действия."});
  if(goalId!==null&&(!Number.isSafeInteger(goalId)||goalId<1))return send(res,400,{error:"Некорректная цель."});
  if(goalId!==null){const g=await pool.query("SELECT id FROM goals WHERE id=$1 AND user_id=$2 AND status IN ('active','paused')",[goalId,u.id]);if(!g.rowCount)return send(res,404,{error:"Связанная цель не найдена."})}
  const count=await pool.query("SELECT count(*)::int AS n FROM action_templates WHERE user_id=$1",[u.id]);if(count.rows[0].n>=40)return send(res,409,{error:"Слишком много быстрых действий. Удали те, которыми больше не пользуешься."});
  const duplicate=await pool.query("SELECT id FROM action_templates WHERE user_id=$1 AND lower(title)=lower($2) LIMIT 1",[u.id,title]);if(duplicate.rowCount)return send(res,409,{error:"Такое быстрое действие уже есть."});
  const r=await pool.query("INSERT INTO action_templates(user_id,title,direction,goal_id) VALUES($1,$2,$3,$4) RETURNING id,title,direction,goal_id,created_at",[u.id,title,direction,goalId]);return send(res,201,{action:r.rows[0]});
 }
 if(route==="/api/activity"&&req.method==="POST"){
  const u=await needUser(req,res);if(!u)return;const b=await body(req),title=clean(b.title,120),direction=clean(b.direction,30),note=clean(b.note,1000),goalId=b.goalId?Number(b.goalId):null,duration=b.durationMinutes===null||b.durationMinutes===undefined?null:Number(b.durationMinutes),idempotencyKey=clean(b.idempotencyKey,100);
  if(title.length<2)return send(res,400,{error:"Название выполненного действия слишком короткое."});
  if(!["body","career_money","mind","development"].includes(direction))return send(res,400,{error:"Выбери одну из четырёх сфер."});
  if(duration!==null&&(!Number.isInteger(duration)||duration<0||duration>1440))return send(res,400,{error:"Продолжительность должна быть от 0 до 1440 минут."});
  if(goalId!==null&&(!Number.isSafeInteger(goalId)||goalId<1))return send(res,400,{error:"Некорректная цель."});
  let goalTitle="";if(goalId!==null){const g=await pool.query("SELECT title,direction FROM goals WHERE id=$1 AND user_id=$2 AND status IN ('active','paused')",[goalId,u.id]);if(!g.rowCount)return send(res,404,{error:"Связанная цель не найдена или уже завершена."});goalTitle=g.rows[0].title;if(g.rows[0].direction!==direction)return send(res,400,{error:"Действие и цель должны относиться к одному направлению."})}
  const rawWhen=clean(b.happenedAt,40),parsed=rawWhen?new Date(rawWhen):new Date();if(Number.isNaN(parsed.getTime())||parsed.getTime()>Date.now()+86400000)return send(res,400,{error:"Проверь дату и время выполнения."});
  const key=idempotencyKey||crypto.randomUUID();
  const r=await pool.query("INSERT INTO activity_events(user_id,goal_id,goal_title,source_type,title,direction,note,duration_minutes,occurred_at,xp_awarded,idempotency_key) VALUES($1,$2,$3,'action',$4,$5,$6,$7,$8,8,$9) ON CONFLICT(user_id,idempotency_key) DO NOTHING RETURNING id,title,direction,goal_id,goal_title,note,duration_minutes,occurred_at,xp_awarded,reversed_at",[u.id,goalId,goalTitle,title,direction,note,duration,parsed.toISOString(),key]);
  if(!r.rowCount){const existing=await pool.query("SELECT id,title,direction,goal_id,goal_title,note,duration_minutes,occurred_at,xp_awarded,reversed_at FROM activity_events WHERE user_id=$1 AND idempotency_key=$2",[u.id,key]);return send(res,200,{event:existing.rows[0],duplicate:true})}
  return send(res,201,{event:r.rows[0]});
 }
 if(route==="/api/analytics"&&req.method==="GET"){
  const u=await needUser(req,res);if(!u)return;let tz=clean(url.searchParams.get("tz"),80)||"UTC";try{new Intl.DateTimeFormat("en-US",{timeZone:tz}).format()}catch{tz="UTC"}
  const [summary,byDirection,steps,goals,days,recentDates]=await Promise.all([
   pool.query("SELECT count(*) FILTER(WHERE occurred_at>=now()-interval '7 days')::int AS actions7d,count(*) FILTER(WHERE occurred_at>=now()-interval '30 days')::int AS actions30d,count(*)::int AS \"actionsAllTime\",count(DISTINCT (occurred_at AT TIME ZONE $2)::date) FILTER(WHERE occurred_at>=now()-interval '7 days')::int AS \"activeDays7d\",coalesce(sum(xp_awarded),0)::int AS xp,count(*) FILTER(WHERE source_type='goal_step')::int AS \"completedSteps\" FROM activity_events WHERE user_id=$1 AND reversed_at IS NULL",[u.id,tz]),
   pool.query("SELECT direction,count(*) FILTER(WHERE occurred_at>=now()-interval '7 days')::int AS actions7d,coalesce(sum(duration_minutes) FILTER(WHERE occurred_at>=now()-interval '7 days'),0)::int AS minutes7d,count(*) FILTER(WHERE source_type='goal_step' AND occurred_at>=now()-interval '7 days')::int AS steps7d FROM activity_events WHERE user_id=$1 AND reversed_at IS NULL GROUP BY direction",[u.id]),
   pool.query("SELECT g.direction,count(s.id)::int AS total,count(s.id) FILTER(WHERE s.completed_at IS NOT NULL)::int AS completed FROM goals g LEFT JOIN goal_steps s ON s.goal_id=g.id WHERE g.user_id=$1 AND g.status<>'archived' GROUP BY g.direction",[u.id]),
   pool.query("SELECT count(*) FILTER(WHERE status IN ('active','paused'))::int AS active,count(*) FILTER(WHERE status='completed')::int AS completed FROM goals WHERE user_id=$1 AND status<>'archived'",[u.id]),
   pool.query("SELECT d.day::date AS day,count(e.id)::int AS total FROM generate_series((now() AT TIME ZONE $2)::date-6,(now() AT TIME ZONE $2)::date,interval '1 day') AS d(day) LEFT JOIN activity_events e ON e.user_id=$1 AND e.reversed_at IS NULL AND (e.occurred_at AT TIME ZONE $2)::date=d.day::date GROUP BY d.day ORDER BY d.day",[u.id,tz]),
   pool.query("SELECT DISTINCT (occurred_at AT TIME ZONE $2)::date AS day FROM activity_events WHERE user_id=$1 AND reversed_at IS NULL AND occurred_at>=now()-interval '60 days' ORDER BY day DESC",[u.id,tz])
  ]);
  const base=summary.rows[0]||{},directionRows=byDirection.rows,stepRows=steps.rows,goalCounts=goals.rows[0]||{};
  const directions=["body","career_money","mind","development"].map(key=>{const a=directionRows.find(x=>x.direction===key)||{},s=stepRows.find(x=>x.direction===key)||{};return {key,actions7d:a.actions7d||0,minutes7d:a.minutes7d||0,steps7d:a.steps7d||0,totalSteps:s.total||0,completedSteps:s.completed||0}});
  const activeDates=new Set(recentDates.rows.map(x=>String(x.day).slice(0,10)));
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:tz,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const today=parts.find(x=>x.type==="year").value+"-"+parts.find(x=>x.type==="month").value+"-"+parts.find(x=>x.type==="day").value;
  let streak=0;for(let n=0;n<60;n++){const d=new Date(Date.parse(today+"T00:00:00Z")-n*86400000).toISOString().slice(0,10);if(activeDates.has(d))streak++;else if(n>0)break}
  const totalEvents=Number(base.actionsAllTime||0),completedSteps=Number(base.completedSteps||0);
  const achievements={firstAction:totalEvents>0,threeActions:Number(base.actions7d||0)>=3,threeDays:Number(base.activeDays7d||0)>=3,firstGoal:Number(goalCounts.completed||0)>0,fiveSteps:completedSteps>=5,allDirections:directions.every(x=>x.actions7d>0)};
  return send(res,200,{actions7d:base.actions7d||0,actions30d:base.actions30d||0,activeDays7d:base.activeDays7d||0,xp:base.xp||0,level:levelForXp(Number(base.xp||0)),completedSteps,activeGoals:goalCounts.active||0,completedGoals:goalCounts.completed||0,streak,directions,days:days.rows.map(x=>({day:String(x.day).slice(0,10),count:x.total})),achievements});
 }


 if(route==="/api/leaderboard"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;const r=await pool.query("SELECT u.id,u.display_name,u.avatar_data,COALESCE((SELECT SUM(e.xp_awarded)::int FROM activity_events e WHERE e.user_id=u.id AND e.reversed_at IS NULL),0) AS xp FROM users u WHERE u.active=true ORDER BY xp DESC,u.created_at ASC LIMIT 100");return send(res,200,{items:r.rows.map(x=>({id:x.id,displayName:x.display_name,avatarData:x.avatar_data||null,xp:x.xp,level:levelForXp(x.xp)}))})}
 if(route==="/api/invites"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может управлять приглашениями."});const r=await pool.query("SELECT id,expires_at,created_at FROM invites WHERE used_at IS NULL AND expires_at>now() ORDER BY created_at DESC");return send(res,200,{items:r.rows})}
 if(route.startsWith("/api/invites/")&&req.method==="DELETE"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может отзывать приглашения."});const id=Number(route.split("/").pop());if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректное приглашение."});const r=await pool.query("UPDATE invites SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id",[id]);return r.rowCount?send(res,200,{ok:true}):send(res,404,{error:"Приглашение уже использовано или отозвано."})}
 if(route==="/api/members"&&req.method==="GET"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может управлять участниками."});const r=await pool.query("SELECT u.id,u.email,u.display_name,u.role,u.created_at,u.avatar_data,u.vip_until,COALESCE((SELECT SUM(e.xp_awarded)::int FROM activity_events e WHERE e.user_id=u.id AND e.reversed_at IS NULL),0) AS xp FROM users u WHERE u.active=true ORDER BY u.created_at");return send(res,200,{items:r.rows})}
 if(route.startsWith("/api/members/")&&route.endsWith("/vip")&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может выдавать VIP."});const id=Number(route.split("/")[3]);if(!Number.isSafeInteger(id)||id<1)return send(res,400,{error:"Некорректный аккаунт."});const c=await pool.connect();try{await c.query("BEGIN");const target=await c.query("SELECT id,vip_until FROM users WHERE id=$1 AND active=true FOR UPDATE",[id]);if(!target.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Активный аккаунт не найден."})}if(target.rows[0].vip_until){await c.query("ROLLBACK");return send(res,409,{error:"VIP этому аккаунту уже выдавался. Повторная выдача невозможна."})}const updated=await c.query("UPDATE users SET vip_until=now()+interval '30 days' WHERE id=$1 AND vip_until IS NULL RETURNING vip_until",[id]);if(!updated.rowCount){await c.query("ROLLBACK");return send(res,409,{error:"VIP этому аккаунту уже выдавался. Повторная выдача невозможна."})}await c.query("INSERT INTO member_events(target_user_id,actor_user_id,event_type,payload) VALUES($1,$2,'vip',$3)",[id,u.id,JSON.stringify({vipUntil:updated.rows[0].vip_until})]);await c.query("COMMIT");return send(res,200,{ok:true,vipUntil:updated.rows[0].vip_until})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}}
 if(route.startsWith("/api/members/")&&route.endsWith("/reset-password")&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может сбрасывать пароли."});const parts=route.split("/"),id=Number(parts[3]);if(!Number.isSafeInteger(id)||id<1||String(id)===String(u.id))return send(res,400,{error:"Нельзя сбросить пароль этого аккаунта."});const b=await body(req),confirmEmail=clean(b.confirmEmail,254).toLowerCase();if(!validEmail(confirmEmail))return send(res,400,{error:"Для подтверждения введи почту аккаунта."});const temporaryPassword=crypto.randomBytes(12).toString("base64url"),passwordHash=await bcrypt.hash(temporaryPassword,12),c=await pool.connect();try{await c.query("BEGIN");const target=await c.query("SELECT id,email FROM users WHERE id=$1 AND role='member' AND active=true FOR UPDATE",[id]);if(!target.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Аккаунт не найден или отключён."})}if(target.rows[0].email.toLowerCase()!==confirmEmail){await c.query("ROLLBACK");return send(res,400,{error:"Почта не совпадает. Пароль не изменён."})}await c.query("UPDATE users SET password_hash=$2 WHERE id=$1",[id,passwordHash]);await c.query("DELETE FROM sessions WHERE user_id=$1",[id]);await c.query("COMMIT");return send(res,200,{ok:true,temporaryPassword})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}}
 if(route.startsWith("/api/members/")&&route.endsWith("/permanent")&&req.method==="DELETE"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может удалять аккаунты."});const id=Number(route.split("/")[3]);if(!Number.isSafeInteger(id)||id<1||id===Number(u.id))return send(res,400,{error:"Нельзя удалить этот аккаунт."});const b=await body(req),confirmEmail=clean(b.confirmEmail,254).toLowerCase();if(!validEmail(confirmEmail))return send(res,400,{error:"Для подтверждения введи почту аккаунта."});const c=await pool.connect();try{await c.query("BEGIN");const target=await c.query("SELECT id,email FROM users WHERE id=$1 AND role='member' AND active=true FOR UPDATE",[id]);if(!target.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Активный аккаунт участника не найден."})}if(target.rows[0].email.toLowerCase()!==confirmEmail){await c.query("ROLLBACK");return send(res,400,{error:"Почта не совпадает. Аккаунт не удалён."})}await c.query("DELETE FROM invites WHERE created_by=$1",[id]);await c.query("DELETE FROM users WHERE id=$1 AND role='member'",[id]);await c.query("COMMIT");return send(res,200,{ok:true,deleted:true})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}}
 if(route.startsWith("/api/members/")&&req.method==="DELETE"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Только владелец может отзывать доступ."});const id=Number(route.split("/").pop());if(!Number.isSafeInteger(id)||id<1||id===Number(u.id))return send(res,400,{error:"Нельзя отозвать доступ этому аккаунту."});const b=await body(req),confirmEmail=clean(b.confirmEmail,254).toLowerCase();if(!validEmail(confirmEmail))return send(res,400,{error:"Для подтверждения введи почту аккаунта."});const c=await pool.connect();try{await c.query("BEGIN");const target=await c.query("SELECT id,email FROM users WHERE id=$1 AND role='member' AND active=true FOR UPDATE",[id]);if(!target.rowCount){await c.query("ROLLBACK");return send(res,404,{error:"Участник не найден или уже отключён."})}if(target.rows[0].email.toLowerCase()!==confirmEmail){await c.query("ROLLBACK");return send(res,400,{error:"Почта не совпадает. Доступ не отключён."})}await c.query("UPDATE users SET active=false WHERE id=$1",[id]);await c.query("DELETE FROM sessions WHERE user_id=$1",[id]);await c.query("COMMIT");return send(res,200,{ok:true})}catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}}
 if(route==="/api/invites"&&req.method==="POST"){const u=await needUser(req,res);if(!u)return;if(u.role!=="owner")return send(res,403,{error:"Создавать приглашения может только владелец."});const code=crypto.randomBytes(16).toString("hex").toUpperCase();const r=await pool.query("INSERT INTO invites(code_hash,created_by,expires_at) VALUES($1,$2,now()+interval '10 minutes') RETURNING id",[hash(code),u.id]);return send(res,201,{code,inviteId:r.rows[0].id,expiresInMinutes:10})}
 if(route==="/prime-visual-foundation.css"&&req.method==="GET"){const cssPath=path.join(__dirname,"public","prime-visual-foundation.css");fs.readFile(cssPath,(err,data)=>{if(err){res.writeHead(404,{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"});return res.end("Visual foundation stylesheet not found.")}res.writeHead(200,{"Content-Type":"text/css; charset=utf-8","Cache-Control":"public, max-age=3600"});res.end(data)});return}
 if(route==="/storybook-room.svg"&&req.method==="GET"){const artPath=path.join(__dirname,"public","storybook-room.svg");fs.readFile(artPath,(err,data)=>{if(err)return send(res,404,{error:"Иллюстрация не найдена."});res.writeHead(200,{"Content-Type":"image/svg+xml; charset=utf-8","Cache-Control":"public, max-age=86400"});res.end(data)});return}
 if(route.startsWith("/api/"))return send(res,404,{error:"Не найдено."});
 fs.readFile(htmlFile,(err,data)=>{if(err)return send(res,500,{error:"Файл приложения недоступен."});res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});res.end(data)});
}
async function runStartupSmokeChecks() {
 const checks=[
  {path:"/",type:"text/html",contains:"id=\"authForm\""},
  {path:"/prime-visual-foundation.css",type:"text/css",contains:"--prime-blue"},
  {path:"/storybook-room.svg",type:"image/svg+xml",starts:"<svg",ends:"</svg>"}
 ];
 let failed=false;
 for(const check of checks){
  try{
   const response=await fetch("http://127.0.0.1:"+PORT+check.path,{signal:AbortSignal.timeout(5000)});
   const contentType=response.headers.get("content-type")||"";
   const content=await response.text();
   const validType=contentType.includes(check.type);
   const validContent=check.contains?content.includes(check.contains):content.trimStart().startsWith(check.starts)&&content.trimEnd().endsWith(check.ends);
   if(!response.ok||!validType||!validContent)throw new Error("HTTP "+response.status+", Content-Type "+contentType+", expected content missing");
   console.log("STARTUP_SMOKE PASS "+check.path);
  }catch(error){failed=true;console.error("STARTUP_SMOKE FAIL "+check.path+": "+error.message)}
 }
 try {
  const { runBrowserSmokeChecks } = require("./tests/browser-smoke");
  await runBrowserSmokeChecks();
 } catch(error) {
  failed=true;
  console.error("STARTUP_SMOKE browser failure: "+error.message);
 }
 startupSmokePassed=!failed;
 console.log("STARTUP_SMOKE "+(startupSmokePassed?"ALL_CHECKS_PASSED":"CHECKS_FAILED"));
}
initDb().then(()=>{
 const server=http.createServer((req,res)=>handle(req,res).catch(e=>{console.error("Request failed:",e.message);if(!res.headersSent)send(res,500,{error:"Внутренняя ошибка сервера."});else res.end()}));
 server.listen(PORT,"0.0.0.0",()=>{console.log("MY-LEVEL listening on "+PORT);runStartupSmokeChecks().catch(e=>{startupSmokePassed=false;console.error("STARTUP_SMOKE fatal:",e.message)})});
}).catch(e=>{console.error("Database initialization failed:",e);process.exit(1)});
