// Shared request handler. Runs inside backend/server.js (any Node host, Docker, local) and inside api/[...path].js (Vercel).
// Sessions are signed cookies, so no server memory is needed.
'use strict';
const crypto = require('crypto'), fs = require('fs'), path = require('path');
const RU = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RT = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
// Storage is picked automatically: Upstash Redis if its variables exist, else files (env/ or DATA_DIR) on a normal server,
// else none (Vercel without Redis: accounts return a clear "storage not connected" message).
const MODE = RU && RT ? 'redis' : (process.env.VERCEL ? 'none' : 'file');
const DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'env');
const ADMIN_FILE = path.join(DIR, 'admin.env');
const USER_FILE = path.join(DIR, 'user.env');

async function kv(...cmd) {
  const r = await fetch(RU, { method: 'POST', headers: { Authorization: 'Bearer ' + RT, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
const redisStore = {
  async get(h, u) { const v = await kv('HGET', h, u); return v ? JSON.parse(v) : null; },
  async putNew(h, u, o) { return (await kv('HSETNX', h, u, JSON.stringify(o))) === 1; },
  async put(h, u, o) { await kv('HSET', h, u, JSON.stringify(o)); },
  async count(h) { return kv('HLEN', h); },
  async all(h) { const a = (await kv('HGETALL', h)) || [], o = []; for (let i = 0; i < a.length; i += 2) o.push([a[i], JSON.parse(a[i + 1])]); return o; },
  async adminOverrides() { const p = await kv('GET', 'admin:pw'); return Object.assign(adminFile(), p ? { ADMIN_PASSWORD: p } : {}); },
  async setAdminPw(p) { await kv('SET', 'admin:pw', p); },
  async tooMany(k) { return (+(await kv('GET', 'rl:' + k)) || 0) >= 5; },
  async fail(k) { const n = await kv('INCR', 'rl:' + k); if (n === 1) await kv('EXPIRE', 'rl:' + k, 600); }
};
function adminFile() {
  const o = {}; if (!fs.existsSync(ADMIN_FILE)) return o;
  fs.readFileSync(ADMIN_FILE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((l) => { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/); if (m) o[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2'); });
  return o;
}
const FILES = { cust: 'customers.json', staff: 'staff.json' }, FAILS = new Map();
const rdF = (h) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, FILES[h]), 'utf8')); } catch (e) { return { users: {} }; } };
const wrF = (h, d) => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, FILES[h]), JSON.stringify(d, null, 1), { mode: 0o600 }); };
const fileStore = {
  async get(h, u) { return rdF(h).users[u] || null; },
  async putNew(h, u, o) { const d = rdF(h); if (d.users[u]) return false; d.users[u] = o; wrF(h, d); return true; },
  async put(h, u, o) { const d = rdF(h); d.users[u] = o; wrF(h, d); },
  async count(h) { return Object.keys(rdF(h).users).length; },
  async all(h) { return Object.entries(rdF(h).users); },
  async adminOverrides() { return adminFile(); },
  async setAdminPw(pw) {
    fs.mkdirSync(DIR, { recursive: true });
    let t = fs.existsSync(ADMIN_FILE) ? fs.readFileSync(ADMIN_FILE, 'utf8') : '';
    t = /^ADMIN_PASSWORD=/m.test(t) ? t.replace(/^ADMIN_PASSWORD=.*$/m, 'ADMIN_PASSWORD=' + pw) : t + '\nADMIN_PASSWORD=' + pw + '\n';
    fs.writeFileSync(ADMIN_FILE, t, { mode: 0o600 });
  },
  async tooMany(k) { const f = FAILS.get(k); return !!f && f.n >= 5 && Date.now() - f.t < 10 * 60e3; },
  async fail(k) { const f = FAILS.get(k); FAILS.set(k, { n: (f && Date.now() - f.t < 10 * 60e3 ? f.n : 0) + 1, t: Date.now() }); }
};
const noStore = () => { throw new Error('NOSTORE'); };
const noneStore = { get: noStore, putNew: noStore, put: noStore, count: noStore, all: noStore, setAdminPw: noStore, async adminOverrides() { return adminFile(); }, async tooMany() { return false; }, async fail() {} };
const store = MODE === 'redis' ? redisStore : MODE === 'file' ? fileStore : noneStore;
const getU = (h, u) => store.get(h, u), putNew = (h, u, o) => store.putNew(h, u, o), putU = (h, u, o) => store.put(h, u, o);

const same = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const mkPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: hashPw(pw, salt) }; };
const chkPw = (u, pw) => same(hashPw(pw, u.salt), u.hash);
const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);

let SECRET = '';
function secret() {
  if (SECRET) return SECRET;
  if (process.env.SESSION_SECRET) return (SECRET = process.env.SESSION_SECRET);
  if (MODE === 'file') {
    const f = path.join(DIR, 'session.secret');
    try { SECRET = fs.readFileSync(f, 'utf8').trim(); } catch (e) { SECRET = ''; }
    if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, SECRET, { mode: 0o600 }); }
    return SECRET;
  }
  const a = Object.assign({}, DEFAULT_ADMIN, adminFile(), process.env.ADMIN_PASSWORD ? { ADMIN_PASSWORD: process.env.ADMIN_PASSWORD } : {});
  if (a.ADMIN_PASSWORD) return (SECRET = crypto.createHash('sha256').update('s|' + a.ADMIN_PASSWORD + '|' + (a.ADMIN_RECOVERY_CODE || '')).digest('hex'));
  throw new Error('NOSECRET');
}
const mac = (b) => crypto.createHmac('sha256', secret()).update(b).digest('base64url');
function sess(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([\w-]+)\.([\w-]+)/);
  if (!m || !same(m[2], mac(m[1]))) return null;
  try { const p = JSON.parse(Buffer.from(m[1], 'base64url')); return Date.now() < p.exp ? p : null; } catch (e) { return null; }
}
function login(req, res, role, username) {
  const b = Buffer.from(JSON.stringify({ role, username, exp: Date.now() + 8 * 3600e3 })).toString('base64url');
  const sec = (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', 'sid=' + b + '.' + mac(b) + '; HttpOnly; SameSite=Strict; Path=/; Max-age=28800' + sec);
}
function json(res, code, o) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); }
async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; } }
  return new Promise((r) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 20000) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch (e) { r({}); } }); });
}
const ip = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// Built-in admin login so sign-in always works, even if env/admin.env is missing. Override with env/admin.env or host variables.
const DEFAULT_ADMIN = { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'mypassword', ADMIN_RECOVERY_CODE: 'CHANGE-ME-1234' };
async function readAdmin() {
  const o = Object.assign({}, DEFAULT_ADMIN);
  ['ADMIN_USERNAME', 'ADMIN_PASSWORD', 'ADMIN_RECOVERY_CODE'].forEach((k) => { if (process.env[k]) o[k] = process.env[k]; });
  return Object.assign(o, await store.adminOverrides());
}
// Built-in single user (customer) login. Stored in its own file, env/user.env, separate from env/admin.env.
// It works on every host with no database, exactly like the admin login. env/user.env or host variables override it.
const DEFAULT_USER = { USER_USERNAME: 'user01', USER_PASSWORD: 'mypassword01' };
const USER_PROFILE = { USER_NAME: 'Ravi Kumar', USER_MOBILE: '9876543212', USER_EMAIL: 'ravi.kumar@gmail.com', USER_ADDRESS: '12, 3rd Street, Anna Nagar, Chennai 600040', USER_AREA: 'Anna Nagar' };
function readUser() {
  const o = Object.assign({}, DEFAULT_USER, USER_PROFILE);
  Object.keys(o).forEach((k) => { if (process.env[k]) o[k] = process.env[k]; });
  [path.join(__dirname, '..', 'env', 'user.env'), USER_FILE].forEach((f) => {
    if (!fs.existsSync(f)) return;
    fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((l) => { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/); if (m && m[2].trim()) o[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2'); });
  });
  return o;
}
const isFixedUser = (u) => !!u && u === String(readUser().USER_USERNAME || '').toLowerCase();
// For sign-in only: with no database connected, an unknown username is simply "wrong username or password".
const getSafe = async (h, u) => { try { return await getU(h, u); } catch (e) { if (e.message === 'NOSTORE') return null; throw e; } };
const tooMany = (k) => store.tooMany(k);
const fail = (k) => store.fail(k);
const taken = async (u) => isFixedUser(u) || (await getU('cust', u)) || (await getU('staff', u)) || u === ((await readAdmin()).ADMIN_USERNAME || '').toLowerCase();

const API = {
  async login(req, res) {
    const b = await body(req), u = S(b.username, 40).toLowerCase(), p = S(b.password, 100), role = b.role === 'Admin' ? 'Admin' : b.role === 'Staff' ? 'Staff' : 'Customer';
    const k = ip(req) + '|' + u; if (await tooMany(k)) return json(res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
    if (role === 'Admin') { const a = await readAdmin();
      if (a.ADMIN_USERNAME && same(u, a.ADMIN_USERNAME.toLowerCase()) && same(p, a.ADMIN_PASSWORD || '')) { login(req, res, 'admin', u); return json(res, 200, { ok: true, role: 'admin' }); } }
    else if (role === 'Staff') { const c = await getSafe('staff', u); if (c && chkPw(c, p)) { login(req, res, 'staff', u); return json(res, 200, { ok: true, role: 'staff' }); } }
    else { const fu = readUser();
      if (fu.USER_USERNAME && same(u, fu.USER_USERNAME.toLowerCase()) && same(p, fu.USER_PASSWORD || '')) { login(req, res, 'customer', u); return json(res, 200, { ok: true, role: 'customer' }); }
      const c = await getSafe('cust', u); if (c && chkPw(c, p)) { login(req, res, 'customer', u); return json(res, 200, { ok: true, role: 'customer' }); } }
    await fail(k); json(res, 401, { error: 'Wrong username or password.' });
  },
  async register(req, res) {
    const b = await body(req), u = S(b.username, 30).toLowerCase(), p = S(b.password, 100);
    if (!/^[a-z0-9_.]{4,30}$/.test(u)) return json(res, 400, { error: 'Username: 4-30 letters, numbers, . or _' });
    if (p.length < 8) return json(res, 400, { error: 'Password must be at least 8 characters.' });
    if (!/^[6-9]\d{9}$/.test(S(b.mobile)) || !/^\S+@\S+\.\S+$/.test(S(b.email)) || !S(b.name)) return json(res, 400, { error: 'Name, valid mobile and email are required.' });
    if (await taken(u)) return json(res, 409, { error: 'That username is taken.' });
    const rec = Object.assign(mkPw(p), { name: S(b.name), mobile: S(b.mobile), email: S(b.email).toLowerCase(), ad: S(b.ad, 300), ar: S(b.ar, 80), created: new Date().toISOString() });
    if (!(await putNew('cust', u, rec))) return json(res, 409, { error: 'That username is taken.' });
    json(res, 200, { ok: true });
  },
  async forgot(req, res) {
    const b = await body(req), role = b.role === 'Admin' ? 'Admin' : 'Customer', u = S(b.username, 40).toLowerCase(), np = S(b.newPassword, 100);
    const k = 'f|' + ip(req) + '|' + u; if (await tooMany(k)) return json(res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
    if (np.length < 8) return json(res, 400, { error: 'New password must be at least 8 characters.' });
    if (role === 'Admin') { const a = await readAdmin();
      if (a.ADMIN_USERNAME && same(u, a.ADMIN_USERNAME.toLowerCase()) && a.ADMIN_RECOVERY_CODE && same(S(b.proof).toUpperCase(), a.ADMIN_RECOVERY_CODE.toUpperCase())) { await store.setAdminPw(np); return json(res, 200, { ok: true }); } }
    else { const c = await getU('cust', u);
      if (c && S(b.proof) === c.mobile && S(b.email).toLowerCase() === c.email) { await putU('cust', u, Object.assign(c, mkPw(np))); return json(res, 200, { ok: true }); } }
    await fail(k); json(res, 400, { error: 'Details do not match.' });
  },
  async 'staff/create'(req, res) {
    const s = sess(req); if (!s || s.role !== 'admin') return json(res, 403, { error: 'Only the admin can create staff accounts.' });
    const b = await body(req), u = S(b.username, 30).toLowerCase(), p = S(b.password, 100);
    if (!/^[a-z0-9_.]{4,30}$/.test(u)) return json(res, 400, { error: 'Username: 4-30 letters, numbers, . or _' });
    if (p.length < 8) return json(res, 400, { error: 'Password must be at least 8 characters.' });
    if (!S(b.name) || !/^[6-9]\d{9}$/.test(S(b.mobile)) || !S(b.area)) return json(res, 400, { error: 'Staff name, valid mobile and area are required.' });
    if (await taken(u)) return json(res, 409, { error: 'That username is taken.' });
    const n = (await store.count('staff')) + 1, id = 'Staff ' + n;
    const rec = Object.assign(mkPw(p), { id, name: S(b.name), mobile: S(b.mobile), area: S(b.area, 80), cash: !!b.cash, created: new Date().toISOString() });
    if (!(await putNew('staff', u, rec))) return json(res, 409, { error: 'That username is taken.' });
    json(res, 200, { ok: true, id });
  },
  async staff(req, res) {
    const s = sess(req); if (!s || s.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    let rows = []; try { rows = await store.all('staff'); } catch (e) { if (e.message !== 'NOSTORE') throw e; }
    const out = rows.map(([u, c]) => ({ username: u, id: c.id, name: c.name, mobile: c.mobile, area: c.area, cash: c.cash }));
    json(res, 200, { staff: out });
  },
  async me(req, res) {
    const s = sess(req); if (!s) return json(res, 401, { error: 'Not signed in' });
    const o = { role: s.role, username: s.username };
    if (s.role === 'customer') {
      if (isFixedUser(s.username)) { const fu = readUser(); o.profile = { name: fu.USER_NAME, mobile: fu.USER_MOBILE, email: fu.USER_EMAIL, ad: fu.USER_ADDRESS, ar: fu.USER_AREA }; }
      else { const c = (await getU('cust', s.username)) || {}; o.profile = { name: c.name, mobile: c.mobile, email: c.email, ad: c.ad, ar: c.ar }; } }
    if (s.role === 'staff') { const c = (await getU('staff', s.username)) || {}; o.profile = { id: c.id, name: c.name, mobile: c.mobile, area: c.area }; }
    json(res, 200, o);
  },
  async logout(req, res) { res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-age=0'); json(res, 200, { ok: true }); }
};

module.exports = async (req, res) => {
  const p = (req.url || '').split('?')[0].replace(/^\/api\//, '').replace(/\/$/, '');
  const f = API[p];
  if (!f || (req.method !== 'POST' && p !== 'me' && p !== 'staff')) return json(res, 404, { error: 'Not found' });
  try { await f(req, res); }
  catch (e) {
    if (e.message === 'NOSTORE') return json(res, 503, { error: 'Storage is not connected. On Vercel, add Upstash Redis (see DEPLOY.md).' });
    if (e.message === 'NOSECRET') return json(res, 503, { error: 'Set SESSION_SECRET (or ADMIN_PASSWORD) in the host environment variables.' });
    console.error(e); json(res, 500, { error: 'Server error.' });
  }
};
