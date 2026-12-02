// Relance WhatsApp — serveur Render (Node + Postgres)
import http from 'node:http';
import fs from 'node:fs';
import pg from 'pg';
import { handleRelance, syncAll, ensureSchema } from './core.mjs';

const PAGE = fs.readFileSync(new URL('./page.html', import.meta.url), 'utf8');
const url = process.env.DATABASE_URL;
const pool = new pg.Pool({
  connectionString: url,
  ssl: /sslmode=require|\.render\.com|neon\.tech/.test(url || '') ? { rejectUnauthorized: false } : false,
  max: 5
});

// Petit adaptateur : même interface que la base D1 utilisée par core.mjs
const db = {
  prepare(sql) {
    let args = [];
    let i = 0;
    const text = sql.replace(/\?/g, () => '$' + (++i));
    const st = {
      bind(...a) { args = a; return st; },
      async run() { await pool.query(text, args); return {}; },
      async first() { const r = await pool.query(text, args); return r.rows[0] || null; },
      async all() { const r = await pool.query(text, args); return { results: r.rows }; }
    };
    return st;
  }
};

// Reprise unique des données de l'ancienne version (variable MIGRATION_JSON, supprimée ensuite)
async function migrate() {
  const raw = process.env.MIGRATION_JSON;
  if (!raw) return;
  const done = await db.prepare('SELECT v FROM rw_kv WHERE k = ?').bind('MIGRATED').first();
  if (done) return;
  const m = JSON.parse(raw);
  for (const [k, v] of Object.entries(m.kv || {})) {
    await db.prepare('INSERT INTO rw_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, typeof v === 'string' ? v : JSON.stringify(v)).run();
  }
  for (const r of m.relances || []) {
    await db.prepare('INSERT INTO rw_relances (cle, data) VALUES (?, ?) ON CONFLICT(cle) DO UPDATE SET data = excluded.data').bind(r.cle, JSON.stringify(r)).run();
  }
  await db.prepare('INSERT INTO rw_kv (k, v) VALUES (?, ?)').bind('MIGRATED', new Date().toISOString()).run();
  console.log('Reprise des données terminée');
}

let ready = ensureSchema(db).then(migrate).catch(e => console.error('schema/migration', e));

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') { res.writeHead(200); return res.end('ok'); }
    await ready;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const request = new Request(proto + '://' + req.headers.host + req.url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body
    });
    const out = await handleRelance(request, db, PAGE);
    if (!out) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Introuvable'); }
    const headers = {};
    out.headers.forEach((v, k) => { headers[k] = v; });
    res.writeHead(out.status, headers);
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Erreur serveur');
  }
});

server.listen(process.env.PORT || 3000, () => console.log('Relance WhatsApp en ligne'));

// Synchro automatique toutes les 10 minutes tant que le serveur est éveillé
setInterval(() => { syncAll(db).catch(e => console.error('sync', e)); }, 10 * 60 * 1000);
