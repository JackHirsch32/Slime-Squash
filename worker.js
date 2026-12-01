import html from '../index.html';

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const ID_OK = /^[a-z0-9]{8,40}$/;

// Players must register first. Their score is then capped by how much REAL time has passed since
// they registered, so a faked request like {score: 999999} right after registering is rejected.
// Tune these if honest players get rejected:
const START_CAP = 20000;      // max score at the moment of registering
const HOURLY_GROWTH = 1.12;   // cap grows 12% per minute of real time (about 1.4e13 after 3 hours)
const MAX_MINUTES = 240;

async function getBoard(request, env) {
  const me = new URL(request.url).searchParams.get('id') || '';
  const { results } = await env.DB.prepare("SELECT id, name, score, day FROM scores WHERE name != '' AND score > 0 ORDER BY score DESC LIMIT 25").all();
  return json(results.map(r => ({ name: r.name, score: r.score, day: r.day, me: !!me && r.id === me })));
}

async function register(request, env) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
  const id = String(b.id || '');
  if (!ID_OK.test(id)) return json({ error: 'invalid' }, 400);
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO scores (id, name, score, day, updated, created) VALUES (?1, '', 0, 1, ?2, ?2)").bind(id, now).run();
  return json({ ok: true });
}

async function postScore(request, env) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
  const name = String(b.name || '').replace(/[^\w \-.!]/g, '').trim().slice(0, 16);
  const id = String(b.id || '');
  const score = Math.floor(Number(b.score)), day = Math.floor(Number(b.day));
  if (!name || !ID_OK.test(id) || !Number.isFinite(score) || score < 0 || score > 1e15 || !(day >= 1 && day <= 100000)) return json({ error: 'invalid' }, 400);
  const row = await env.DB.prepare('SELECT name, score, updated, created FROM scores WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'not registered' }, 400);
  const now = Date.now();
  if (row.name && now - row.updated < 10000) return json({ error: 'slow down' }, 429);
  // time-since-registration cap (rows without "created" are older entries and skip this)
  if (row.created) {
    const mins = Math.min(MAX_MINUTES, (now - row.created) / 60000);
    if (score > START_CAP * Math.pow(HOURLY_GROWTH, mins)) return json({ error: 'implausible' }, 400);
  }
  // growth-per-submission cap
  if (row.score > 0) {
    const mins = Math.min(60, (now - row.updated) / 60000);
    if (score > row.score * (1 + 0.5 * mins) + 2000 * mins + 500) return json({ error: 'implausible' }, 400);
  }
  await env.DB.prepare('UPDATE scores SET name = ?1, score = MAX(score, ?2), day = ?3, updated = ?4 WHERE id = ?5').bind(name, score, day, now, id).run();
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/leaderboard') {
      if (request.method === 'GET') return getBoard(request, env);
      if (request.method === 'POST') return postScore(request, env);
      return json({ error: 'method not allowed' }, 405);
    }
    if (url.pathname === '/api/register' && request.method === 'POST') return register(request, env);
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
  }
};
