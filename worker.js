import html from '../index.html';

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function getBoard(request, env) {
  const me = new URL(request.url).searchParams.get('id') || '';
  const { results } = await env.DB.prepare('SELECT id, name, score, day FROM scores ORDER BY score DESC LIMIT 25').all();
  return json(results.map(r => ({ name: r.name, score: r.score, day: r.day, me: !!me && r.id === me })));
}

async function postScore(request, env) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
  const name = String(b.name || '').replace(/[^\w \-.!]/g, '').trim().slice(0, 16);
  const id = String(b.id || '').slice(0, 40);
  const score = Math.floor(Number(b.score)), day = Math.floor(Number(b.day));
  if (!name || id.length < 8 || !Number.isFinite(score) || score < 0 || score > 1e12 || !(day >= 1 && day <= 100000)) return json({ error: 'invalid' }, 400);
  const row = await env.DB.prepare('SELECT score, updated FROM scores WHERE id = ?').bind(id).first();
  const now = Date.now();
  if (row && now - row.updated < 3000) return json({ error: 'slow down' }, 429);
  if (row ? score > row.score * 20 + 20000 : score > 50000) return json({ error: 'implausible' }, 400);
  await env.DB.prepare(
    'INSERT INTO scores (id, name, score, day, updated) VALUES (?1, ?2, ?3, ?4, ?5) ' +
    'ON CONFLICT(id) DO UPDATE SET name = excluded.name, score = MAX(score, excluded.score), day = excluded.day, updated = excluded.updated'
  ).bind(id, name, score, day, now).run();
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
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
  }
};
