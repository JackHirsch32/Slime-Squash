import html from './index.html';

const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h } });
const ID_OK = /^[a-z0-9]{8,40}$/;
const USER_OK = /^[A-Za-z0-9_.-]{3,16}$/;

const SESSION_DAYS = 90;
const PBKDF2_ITERS = 100000;   // Cloudflare Workers caps PBKDF2 at 100,000 iterations
const MAX_SAVE_BYTES = 60000;
const MAX_FAILS = 8;           // wrong passwords before a temporary lock
const LOCK_MS = 5 * 60 * 1000;

// Leaderboard anti-cheat (unchanged from before). A score is capped by how much REAL time has
// passed since the account's leaderboard row was created.
const START_CAP = 20000;
const HOURLY_GROWTH = 1.12;
const MAX_MINUTES = 240;

// ---------- helpers ----------
const enc = new TextEncoder();
const randHex = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map(x => x.toString(16).padStart(2, '0')).join(''); };
const fromHex = s => Uint8Array.from(s.match(/../g).map(h => parseInt(h, 16)));
const toHex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha256 = async s => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

async function hashPw(pw, salt, iters) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iters }, key, 256));
}

async function readJson(request) {
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) return null;
  try { return await request.json(); } catch { return null; }
}

const getCookie = (request, name) => {
  const m = (request.headers.get('Cookie') || '').split(/;\s*/).find(x => x.startsWith(name + '='));
  return m ? m.slice(name.length + 1) : null;
};
const sessionCookie = (token, url, maxAge) =>
  `ss_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`;

async function currentUser(request, env) {
  const token = getCookie(request, 'ss_session');
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return await env.DB.prepare(
    'SELECT u.id, u.username, u.score_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1 AND s.expires > ?2'
  ).bind(await sha256(token), Date.now()).first();
}

async function startSession(env, url, userId) {
  const token = randHex(32), now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created, expires) VALUES (?1, ?2, ?3, ?4)').bind(await sha256(token), userId, now, now + SESSION_DAYS * 864e5),
    env.DB.prepare('DELETE FROM sessions WHERE expires < ?1').bind(now),
  ]);
  return sessionCookie(token, url, SESSION_DAYS * 86400);
}

const publicUser = u => ({ id: u.id, name: u.username });

// ---------- accounts ----------
async function signup(request, env, url) {
  const b = await readJson(request);
  if (!b) return json({ error: 'Bad request' }, 400);
  const username = String(b.username || '').trim(), password = String(b.password || '');
  if (!USER_OK.test(username)) return json({ error: 'Username must be 3-16 characters: letters, numbers, _ . or -' }, 400);
  if (password.length < 8 || password.length > 128) return json({ error: 'Password must be 8-128 characters' }, 400);
  const lc = username.toLowerCase();
  if (await env.DB.prepare('SELECT 1 FROM users WHERE username_lc = ?').bind(lc).first()) return json({ error: 'That username is taken' }, 409);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPw(password, salt, PBKDF2_ITERS);
  const id = randHex(12), now = Date.now();

  // Let an existing guest keep their leaderboard entry: if they send their old guest ID and it
  // hasn't been claimed by another account, link it to this account.
  let scoreId = randHex(12), claimed = false;
  const legacy = String(b.legacyId || '');
  if (ID_OK.test(legacy)) {
    const row = await env.DB.prepare('SELECT id FROM scores WHERE id = ?').bind(legacy).first();
    const taken = await env.DB.prepare('SELECT 1 FROM users WHERE score_id = ?').bind(legacy).first();
    if (row && !taken) { scoreId = legacy; claimed = true; }
  }
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (id, username, username_lc, pass_hash, salt, iters, score_id, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
        .bind(id, username, lc, hash, toHex(salt), PBKDF2_ITERS, scoreId, now),
      claimed
        ? env.DB.prepare('UPDATE scores SET name = ?1 WHERE id = ?2').bind(username, scoreId)
        : env.DB.prepare("INSERT INTO scores (id, name, score, day, updated, created) VALUES (?1, ?2, 0, 1, ?3, ?3)").bind(scoreId, username, now),
    ]);
  } catch {
    return json({ error: 'That username is taken' }, 409);
  }
  const cookie = await startSession(env, url, id);
  return json({ user: { id, name: username } }, 200, { 'Set-Cookie': cookie });
}

async function login(request, env, url) {
  const b = await readJson(request);
  if (!b) return json({ error: 'Bad request' }, 400);
  const username = String(b.username || '').trim(), password = String(b.password || '');
  const bad = () => json({ error: 'Wrong username or password' }, 401);
  if (!username || !password || password.length > 128) return bad();
  const u = await env.DB.prepare('SELECT * FROM users WHERE username_lc = ?').bind(username.toLowerCase()).first();
  if (!u) { await hashPw(password, new Uint8Array(16), PBKDF2_ITERS); return bad(); } // keep timing similar
  const now = Date.now();
  if (u.lock_until > now) return json({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
  const hash = await hashPw(password, fromHex(u.salt), u.iters);
  if (!same(hash, u.pass_hash)) {
    const fails = u.fails + 1;
    await env.DB.prepare('UPDATE users SET fails = ?1, lock_until = ?2 WHERE id = ?3').bind(fails >= MAX_FAILS ? 0 : fails, fails >= MAX_FAILS ? now + LOCK_MS : 0, u.id).run();
    return bad();
  }
  if (u.fails) await env.DB.prepare('UPDATE users SET fails = 0, lock_until = 0 WHERE id = ?').bind(u.id).run();
  const cookie = await startSession(env, url, u.id);
  return json({ user: publicUser({ id: u.id, username: u.username }) }, 200, { 'Set-Cookie': cookie });
}

async function logout(request, env, url) {
  const token = getCookie(request, 'ss_session');
  if (token && /^[a-f0-9]{64}$/.test(token)) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', url, 0) });
}

async function me(request, env) {
  const u = await currentUser(request, env);
  return json({ user: u ? publicUser(u) : null });
}

// ---------- cloud save ----------
async function getSave(user, env) {
  const row = await env.DB.prepare('SELECT data, version FROM saves WHERE user_id = ?').bind(user.id).first();
  return json(row ? { data: row.data, version: row.version } : { data: null, version: null });
}

async function putSave(request, user, env) {
  const b = await readJson(request);
  if (!b || typeof b.data !== 'string') return json({ error: 'Bad request' }, 400);
  if (enc.encode(b.data).length > MAX_SAVE_BYTES) return json({ error: 'Save too large' }, 413);
  try { const s = JSON.parse(b.data); if (!s || typeof s !== 'object' || !s.sk || typeof s.sk !== 'object') throw 0; } catch { return json({ error: 'Invalid save' }, 400); }
  const now = Date.now();
  const cur = await env.DB.prepare('SELECT data, version FROM saves WHERE user_id = ?').bind(user.id).first();
  if (!cur) {
    const r = await env.DB.prepare('INSERT OR IGNORE INTO saves (user_id, data, version, updated) VALUES (?1, ?2, 1, ?3)').bind(user.id, b.data, now).run();
    if (r.meta.changes) return json({ version: 1 });
    const again = await env.DB.prepare('SELECT data, version FROM saves WHERE user_id = ?').bind(user.id).first();
    return json({ conflict: true, data: again.data, version: again.version }, 409);
  }
  // Optimistic concurrency: only overwrite if the client saw the latest version (or forces it).
  const r = b.force
    ? await env.DB.prepare('UPDATE saves SET data = ?1, version = version + 1, updated = ?2 WHERE user_id = ?3').bind(b.data, now, user.id).run()
    : await env.DB.prepare('UPDATE saves SET data = ?1, version = version + 1, updated = ?2 WHERE user_id = ?3 AND version = ?4').bind(b.data, now, user.id, Number(b.base) || -1).run();
  if (!r.meta.changes) {
    const latest = await env.DB.prepare('SELECT data, version FROM saves WHERE user_id = ?').bind(user.id).first();
    return json({ conflict: true, data: latest.data, version: latest.version }, 409);
  }
  const v = await env.DB.prepare('SELECT version FROM saves WHERE user_id = ?').bind(user.id).first();
  return json({ version: v.version });
}

// ---------- leaderboard ----------
async function getBoard(request, env) {
  const u = await currentUser(request, env);
  const { results } = await env.DB.prepare("SELECT id, name, score, day FROM scores WHERE name != '' AND score > 0 ORDER BY score DESC LIMIT 25").all();
  return json(results.map(r => ({ name: r.name, score: r.score, day: r.day, me: !!u && r.id === u.score_id })));
}

async function postScore(request, user, env) {
  const b = await readJson(request);
  if (!b) return json({ error: 'bad json' }, 400);
  const id = user.score_id, name = user.username;
  const score = Math.floor(Number(b.score)), day = Math.floor(Number(b.day));
  if (!Number.isFinite(score) || score < 0 || score > 1e15 || !(day >= 1 && day <= 100000)) return json({ error: 'invalid' }, 400);
  const row = await env.DB.prepare('SELECT name, score, updated, created FROM scores WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'not registered' }, 400);
  const now = Date.now();
  if (row.name && row.score > 0 && now - row.updated < 10000) return json({ error: 'slow down' }, 429);
  if (row.created) {
    const mins = Math.min(MAX_MINUTES, (now - row.created) / 60000);
    if (score > START_CAP * Math.pow(HOURLY_GROWTH, mins)) return json({ error: 'implausible' }, 400);
  }
  if (row.score > 0) {
    const mins = Math.min(60, (now - row.updated) / 60000);
    if (score > row.score * (1 + 0.5 * mins) + 2000 * mins + 500) return json({ error: 'implausible' }, 400);
  }
  await env.DB.prepare('UPDATE scores SET name = ?1, score = MAX(score, ?2), day = ?3, updated = ?4 WHERE id = ?5').bind(name, score, day, now, id).run();
  return json({ ok: true });
}

// ---------- router ----------
const needLogin = () => json({ error: 'Not logged in' }, 401);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname, m = request.method;

    if (p.startsWith('/api/')) {
      // CSRF defence: state-changing requests must come from this site.
      if (m !== 'GET') {
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin) return json({ error: 'forbidden' }, 403);
      }
      if (p === '/api/signup' && m === 'POST') return signup(request, env, url);
      if (p === '/api/login' && m === 'POST') return login(request, env, url);
      if (p === '/api/logout' && m === 'POST') return logout(request, env, url);
      if (p === '/api/me' && m === 'GET') return me(request, env);

      if (p === '/api/leaderboard' && m === 'GET') return getBoard(request, env);
      if (p === '/api/leaderboard' && m === 'POST') { const u = await currentUser(request, env); return u ? postScore(request, u, env) : needLogin(); }

      if (p === '/api/save' && (m === 'GET' || m === 'PUT')) {
        const u = await currentUser(request, env);
        if (!u) return needLogin();
        return m === 'GET' ? getSave(u, env) : putSave(request, u, env);
      }
      return json({ error: 'not found' }, 404);
    }
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
  }
};
