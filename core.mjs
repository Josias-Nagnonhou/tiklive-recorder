/**
 * RELANCE WHATSAPP — cœur de l'outil (Cloudflare Worker + D1)
 * Détecte les paiements abandonnés / échoués sur les boutiques Chariow
 * et prépare les relances WhatsApp (1 clic).
 */

const API_BASE = 'https://api.chariow.com/v1';
const COLS = ['cle', 'saleId', 'type', 'boutique', 'storeUrl', 'client', 'prenom', 'telephone', 'email',
  'produitId', 'produit', 'prix', 'lienPaiement', 'detecteLe', 'etape', 'dernierEnvoi', 'etat',
  'recupereLe', 'montantRecupere', 'drapeau', 'pays'];

export const DEFAULT_SETTINGS = {
  boutiques: [],
  paysMF: 'BJ,CI,TG,SN',
  delai1Min: 15,
  delai2H: 24,
  delai3H: 48,
  joursHistorique: 3,
  msgAbandon: "{salutation} {prenom} 👋\n\nJ'ai vu que vous vous intéressiez à « {produit} », mais votre commande n'a pas été finalisée.\n\nAvez-vous rencontré un souci ? Je suis là pour vous aider 🙏\n\nVous pouvez la finaliser ici en 1 minute 👇\n{lien}",
  msgEchec: "{salutation} {prenom} 👋\n\nVotre paiement pour « {produit} » n'est pas passé (cela arrive souvent avec le Mobile Money).\n\nVous pouvez réessayer ici 👇\n{lien}\n\nSi cela bloque encore, répondez-moi simplement ici et je vous aide directement 🙏",
  msg2: "{salutation} {prenom} 😊\n\nPetit rappel : « {produit} » vous attend toujours.\n\nBeaucoup de lecteurs me disent qu'il a changé leur façon de voir les choses. Ne passez pas à côté 👇\n{lien}",
  msgCarte: "{salutation} {prenom} 👋\n\nJ'ai vu que vous vouliez « {produit} », mais le paiement n'a pas pu aboutir. En ce moment, le paiement par carte bancaire rencontre un souci sur notre boutique habituelle.\n\nBonne nouvelle : vous pouvez payer par carte en toute sécurité ici 👇\n{lien}\n\nVous y retrouverez « {produit} » et tous nos autres livres. Si vous avez la moindre question, répondez-moi simplement ici 🙏",
  msg3: "{prenom}, ceci est mon dernier message 🙏\n\nSi « {produit} » vous intéresse toujours, le lien est ici 👇\n{lien}\n\nSi vous avez une question ou un souci de paiement, répondez simplement à ce message, je m'en occupe personnellement."
};

/* ============================ STOCKAGE (D1) ============================ */

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS rw_kv (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS rw_relances (cle TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rw_produits (produitId TEXT PRIMARY KEY, data TEXT NOT NULL)'
];

export async function ensureSchema(db) {
  for (const s of SCHEMA) await db.prepare(s).run();
}

async function kvGet(db, k) {
  const r = await db.prepare('SELECT v FROM rw_kv WHERE k = ?').bind(k).first();
  return r ? r.v : null;
}
async function kvSet(db, k, v) {
  await db.prepare('INSERT INTO rw_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, String(v)).run();
}

async function loadRelances(db) {
  const res = await db.prepare('SELECT data FROM rw_relances').all();
  const rows = [], byKey = {};
  for (const x of res.results || []) {
    const r = JSON.parse(x.data);
    r.etape = Number(r.etape || 0);
    rows.push(r); byKey[r.cle] = r;
  }
  return { rows, byKey };
}
async function saveRow(db, r) {
  const clean = {};
  COLS.forEach(c => { clean[c] = r[c] === undefined || r[c] === null ? '' : r[c]; });
  await db.prepare('INSERT INTO rw_relances (cle, data) VALUES (?, ?) ON CONFLICT(cle) DO UPDATE SET data = excluded.data')
    .bind(clean.cle, JSON.stringify(clean)).run();
}

async function loadProduits(db) {
  const res = await db.prepare('SELECT data FROM rw_produits').all();
  return (res.results || []).map(x => JSON.parse(x.data));
}
async function saveProduit(db, p) {
  await db.prepare('INSERT INTO rw_produits (produitId, data) VALUES (?, ?) ON CONFLICT(produitId) DO UPDATE SET data = excluded.data')
    .bind(String(p.produitId), JSON.stringify(p)).run();
}
async function rememberProduct(db, id, nom, boutique, lien) {
  const r = await db.prepare('SELECT data FROM rw_produits WHERE produitId = ?').bind(String(id)).first();
  const p = r ? JSON.parse(r.data) : { produitId: String(id), produit: '', boutique: '', lien: '' };
  if (nom && !p.produit) p.produit = nom;
  if (boutique && !p.boutique) p.boutique = boutique;
  if (lien && !p.lien) p.lien = lien;
  await saveProduit(db, p);
}

async function getSettings(db) {
  const raw = await kvGet(db, 'SETTINGS');
  const s = raw ? JSON.parse(raw) : {};
  Object.keys(DEFAULT_SETTINGS).forEach(k => { if (s[k] === undefined) s[k] = DEFAULT_SETTINGS[k]; });
  if (!Array.isArray(s.boutiques)) s.boutiques = [];
  s.boutiques.forEach(b => {
    if (b.lienCarte === undefined && /powerful\s*faith/i.test(b.nom)) b.lienCarte = 'https://selar.com/m/powerfulfaith';
  });
  return s;
}
async function saveSettings(db, s) { await kvSet(db, 'SETTINGS', JSON.stringify(s)); }

function publicSettings(s) {
  const c = JSON.parse(JSON.stringify(s));
  c.boutiques = c.boutiques.map(b => ({ nom: b.nom, lienCarte: b.lienCarte || '', cleMasquee: String(b.cle).slice(0, 8) + '••••' + String(b.cle).slice(-4) }));
  return c;
}

async function webhookToken(db) {
  let t = await kvGet(db, 'WEBHOOK_TOKEN');
  if (!t) { t = crypto.randomUUID().replace(/-/g, ''); await kvSet(db, 'WEBHOOK_TOKEN', t); }
  return t;
}

/* ============================ SÉCURITÉ ============================ */

async function hash(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('relance-wa::' + s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function checkPin(db, pin) {
  const stored = await kvGet(db, 'PIN');
  if (!stored) throw new Error('NO_PIN');
  if ((await hash(String(pin || '').trim())) !== stored) throw new Error('BAD_PIN');
}

/* ============================ LOGIQUE ============================ */

export function waNumber(number, dialCode) {
  const raw = String(number || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.charAt(0) === '+') return digits;
  if (raw.indexOf('00') === 0) return digits.replace(/^00/, '');
  const dial = String(dialCode || '').replace(/\D/g, '');
  if (!dial) return digits;
  if (digits.indexOf(dial) === 0 && digits.length > dial.length + 7) return digits;
  const garderZero = (dial === '229' || dial === '225');
  if (!garderZero) digits = digits.replace(/^0+/, '');
  return dial + digits;
}

export function dueAt(r, s) {
  if (r.etat !== 'actif') return null;
  const etape = Number(r.etape || 0);
  if (etape === 0) return (Date.parse(r.detecteLe) || Date.now()) + Number(s.delai1Min) * 60000;
  const last = Date.parse(r.dernierEnvoi) || Date.parse(r.detecteLe) || Date.now();
  if (etape === 1) return last + Number(s.delai2H) * 3600000;
  if (etape === 2) return last + Number(s.delai3H) * 3600000;
  return null;
}

function saleKey(sale) {
  const c = sale.customer || {};
  const tel = c.phone ? waNumber(c.phone.number, c.phone.country && c.phone.country.dial_code) : '';
  return (c.id || tel || c.email || '') + '|' + (sale.product ? sale.product.id : '');
}

function blankRow() { const r = {}; COLS.forEach(c => { r[c] = ''; }); return r; }

function amountText(a) {
  if (!a) return '';
  if (typeof a === 'string' || typeof a === 'number') return String(a);
  if (a.formatted) return a.formatted;
  if (a.value !== undefined) return a.value + (a.currency ? ' ' + a.currency : '');
  return '';
}

function resetRow(r, sale, boutique) {
  const c = sale.customer || {};
  const ph = c.phone || {};
  const country = ph.country || {};
  r.cle = saleKey(sale);
  r.saleId = sale.id || '';
  r.type = String(sale.status) === 'failed' ? 'echec' : 'abandon';
  r.boutique = boutique;
  r.storeUrl = sale.store && sale.store.url ? sale.store.url : '';
  r.client = c.name || ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || 'Client';
  r.prenom = c.first_name || String(r.client).split(' ')[0];
  r.telephone = waNumber(ph.number, country.dial_code);
  r.email = c.email || '';
  r.produitId = sale.product.id;
  r.produit = sale.product.name || '';
  r.prix = amountText(sale.amount) || amountText(sale.original_amount);
  r.detecteLe = sale.created_at || new Date().toISOString();
  r.etape = 0;
  r.dernierEnvoi = '';
  r.etat = r.telephone ? 'actif' : 'sans_numero';
  r.recupereLe = '';
  r.montantRecupere = '';
  r.drapeau = country.flag || '';
  r.pays = country.name || '';
  return r;
}

function resolveLink(r, produits) {
  // Toujours le lien précis du livre que la personne voulait (jamais la boutique entière)
  const p = produits.find(x => String(x.produitId) === String(r.produitId));
  if (p && p.lienManuel) return p.lienManuel;
  const base = String(r.storeUrl || '').replace(/\/+$/, '');
  if (base && /^prd_/.test(String(r.produitId || ''))) return base + '/' + r.produitId;
  if (p && p.lien) return p.lien;
  if (r.lienPaiement) return r.lienPaiement;
  return r.storeUrl || '';
}

function ymd(d) { return d.toISOString().slice(0, 10); }

/* ============================ CHARIOW ============================ */

async function chariowGet(apiKey, path, params) {
  const qs = Object.keys(params || {}).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  const res = await fetch(API_BASE + path + (qs ? '?' + qs : ''), {
    headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }
  });
  return { code: res.status, text: await res.text() };
}

async function fetchSales(apiKey, status, from) {
  let all = [], cursor = null, pages = 0, retries = 0;
  do {
    const params = { status, per_page: 100, from, to: ymd(new Date(Date.now() + 86400000)) };
    if (cursor) params.cursor = cursor;
    const res = await chariowGet(apiKey, '/sales', params);
    if (res.code === 401) throw new Error('clé API refusée (401)');
    if (res.code === 403) throw new Error('la clé n’a pas la permission de lire les ventes (403)');
    if (res.code === 429 && retries++ < 3) { await new Promise(r => setTimeout(r, 2500)); continue; }
    if (res.code >= 400) throw new Error('erreur Chariow ' + res.code);
    const json = JSON.parse(res.text);
    const data = (json.data && json.data.data) ? json.data.data : (Array.isArray(json.data) ? json.data : []);
    const pag = json.pagination || (json.data && json.data.pagination) || {};
    all = all.concat(data);
    cursor = pag.next_cursor || null;
    pages++;
  } while (cursor && pages < 10);
  return all;
}

export async function syncAll(db) {
  await ensureSchema(db);
  // verrou simple pour éviter deux synchros en même temps
  const lockAt = Number(await kvGet(db, 'SYNC_LOCK') || 0);
  if (Date.now() - lockAt < 60000) return { ok: false, message: 'Une synchro est déjà en cours.' };
  await kvSet(db, 'SYNC_LOCK', Date.now());
  const log = [];
  let nouveaux = 0, recuperes = 0;
  try {
    const s = await getSettings(db);
    if (!s.boutiques.length) return { ok: false, message: 'Ajoute d’abord une boutique Chariow dans Réglages.' };
    const db0 = await loadRelances(db);
    const changed = new Set();
    let from = ymd(new Date(Date.now() - Math.max(1, Number(s.joursHistorique) || 3) * 86400000));
    if (await kvGet(db, 'LAST_SYNC')) from = ymd(new Date(Date.now() - 7 * 86400000));

    for (const b of s.boutiques) {
      try {
        const [ab, fa, co, se] = await Promise.all([
          fetchSales(b.cle, 'abandoned', from), fetchSales(b.cle, 'failed', from),
          fetchSales(b.cle, 'completed', from), fetchSales(b.cle, 'settled', from)
        ]);
        const perdus = ab.concat(fa);
        const payes = co.concat(se);
        const achats = {};
        payes.forEach(sale => {
          const k = saleKey(sale);
          const t = Date.parse(sale.completed_at || sale.created_at || 0) || 0;
          if (!achats[k] || achats[k].t < t) achats[k] = { t, montant: amountText(sale.amount) };
        });
        perdus.sort((a, c) => Date.parse(a.created_at) - Date.parse(c.created_at));
        for (const sale of perdus) {
          if (!sale.product || !sale.product.id) continue;
          const k = saleKey(sale);
          const t = Date.parse(sale.created_at) || Date.now();
          const achat = achats[k];
          const row = db0.byKey[k];
          if (achat && achat.t >= t - 60000) {
            if (row && row.etat !== 'recupere' && row.etat !== 'achete_seul') {
              row.etat = Number(row.etape) > 0 ? 'recupere' : 'achete_seul';
              row.recupereLe = new Date(achat.t).toISOString();
              row.montantRecupere = achat.montant;
              if (row.etat === 'recupere') recuperes++;
              changed.add(k);
            }
            continue;
          }
          if (row) {
            if (!row.boutique) { row.boutique = b.nom; changed.add(k); }
            // Nouvelle tentative (plus d'1 h après la dernière) : le client remonte en haut, comme un nouveau
            const dernier = Math.max(Date.parse(row.detecteLe) || 0, Date.parse(row.dernierEnvoi) || 0, Date.parse(row.recupereLe) || 0);
            if (t > dernier + 3600000) {
              resetRow(row, sale, b.nom); nouveaux++; changed.add(k);
            }
            continue;
          }
          const r = resetRow(blankRow(), sale, b.nom);
          db0.rows.push(r); db0.byKey[k] = r; changed.add(k);
          await rememberProduct(db, sale.product.id, sale.product.name, b.nom, '');
          nouveaux++;
        }
        for (const row of db0.rows) {
          if (row.boutique !== b.nom || row.etat === 'recupere' || row.etat === 'achete_seul') continue;
          const a = achats[row.cle];
          if (a && a.t >= (Date.parse(row.detecteLe) || 0) - 60000) {
            row.etat = Number(row.etape) > 0 ? 'recupere' : 'achete_seul';
            row.recupereLe = new Date(a.t).toISOString();
            row.montantRecupere = a.montant;
            if (row.etat === 'recupere') recuperes++;
            changed.add(row.cle);
          }
        }
        log.push('✅ ' + b.nom + ' : ' + perdus.length + ' paiements ratés vus, ' + payes.length + ' ventes payées');
      } catch (err) {
        log.push('⚠️ ' + b.nom + ' : ' + err.message);
      }
    }
    for (const k of changed) await saveRow(db, db0.byKey[k]);
    await kvSet(db, 'LAST_SYNC', new Date().toISOString());
    const msg = nouveaux + ' nouvelle(s) relance(s), ' + recuperes + ' vente(s) récupérée(s)';
    await kvSet(db, 'LAST_SYNC_LOG', msg + ' — ' + log.join(' · '));
    return { ok: true, message: msg, details: log };
  } finally {
    await kvSet(db, 'SYNC_LOCK', 0);
  }
}

/* ============================ WEBHOOK (Pulse Chariow) ============================ */

export async function handlePulse(db, body, boutiqueNom) {
  await ensureSchema(db);
  const d = body.data && (body.data.sale || body.data.customer) ? body.data : body;
  const evt = String(body.event || body.type || body.name || (body.data && body.data.event) || '').toLowerCase();
  const sale = d.sale || {};
  const customer = d.customer || {};
  const product = d.product || {};
  const store = d.store || {};
  if (!product.id) return;
  const phoneRaw = typeof customer.phone === 'string' ? customer.phone : (customer.phone && customer.phone.number) || '';
  const dial = customer.phone && customer.phone.country ? customer.phone.country.dial_code : '';
  const tel = waNumber(phoneRaw, dial);
  const cle = (customer.id || tel || customer.email || '') + '|' + product.id;
  const db0 = await loadRelances(db);
  const row = db0.byKey[cle];
  const nowIso = new Date().toISOString();
  const status = String(sale.status || '').toLowerCase();

  if (evt.indexOf('success') >= 0 || status === 'completed') {
    if (row && row.etat !== 'recupere' && row.etat !== 'achete_seul') {
      row.etat = Number(row.etape) > 0 ? 'recupere' : 'achete_seul';
      row.recupereLe = nowIso;
      row.montantRecupere = amountText(sale.amount);
      await saveRow(db, row);
    }
    return;
  }
  if (evt.indexOf('abandon') < 0 && evt.indexOf('fail') < 0 && ['abandoned', 'failed'].indexOf(status) < 0) return;
  const checkoutUrl = (d.checkout && d.checkout.url) || (body.checkout && body.checkout.url) || '';
  const type = (evt.indexOf('fail') >= 0 || status === 'failed') ? 'echec' : 'abandon';
  if (row) {
    const t = Date.parse(sale.created_at) || Date.now();
    const dernier = Math.max(Date.parse(row.detecteLe) || 0, Date.parse(row.dernierEnvoi) || 0, Date.parse(row.recupereLe) || 0);
    if (t > dernier + 3600000) {
      row.type = type; row.detecteLe = sale.created_at || nowIso; row.etape = 0; row.dernierEnvoi = '';
      row.recupereLe = ''; row.montantRecupere = ''; row.etat = row.telephone ? 'actif' : 'sans_numero';
      row.prix = amountText(sale.amount) || row.prix;
    }
    if (checkoutUrl) row.lienPaiement = checkoutUrl;
    await saveRow(db, row);
    return;
  }
  const r = blankRow();
  r.cle = cle; r.saleId = sale.id || ''; r.type = type;
  r.boutique = boutiqueNom || store.name || ''; r.storeUrl = store.url || '';
  r.client = customer.name || ((customer.first_name || '') + ' ' + (customer.last_name || '')).trim() || 'Client';
  r.prenom = customer.first_name || String(r.client).split(' ')[0] || '';
  r.telephone = tel; r.email = customer.email || '';
  r.produitId = product.id; r.produit = product.name || '';
  r.prix = amountText(sale.amount) || amountText(product.price);
  r.lienPaiement = checkoutUrl; r.detecteLe = sale.created_at || nowIso;
  r.etape = 0; r.etat = tel ? 'actif' : 'sans_numero';
  r.pays = customer.country && customer.country.name ? customer.country.name : (typeof customer.country === 'string' ? customer.country : '');
  await saveRow(db, r);
  await rememberProduct(db, product.id, product.name, r.boutique, product.url || '');
}

/* ============================ API (appelée par la page) ============================ */

async function mutate(db, cle, fn) {
  const r0 = await db.prepare('SELECT data FROM rw_relances WHERE cle = ?').bind(cle).first();
  if (!r0) throw new Error('Relance introuvable (rafraîchis la page).');
  const r = JSON.parse(r0.data);
  r.etape = Number(r.etape || 0);
  fn(r);
  await saveRow(db, r);
  return r;
}

export function makeApi(db, origin) {
  return {
    async api_status() {
      return { installe: true, pinDefini: !!(await kvGet(db, 'PIN')) };
    },
    async api_setPin(newPin) {
      if (await kvGet(db, 'PIN')) throw new Error('Le code est déjà défini.');
      newPin = String(newPin || '').trim();
      if (newPin.length < 4) throw new Error('Choisis un code d’au moins 4 caractères.');
      await kvSet(db, 'PIN', await hash(newPin));
      return true;
    },
    async api_state(pin) {
      await checkPin(db, pin);
      const s = await getSettings(db);
      // synchro légère si la dernière date de plus de 5 min
      const last = Date.parse(await kvGet(db, 'LAST_SYNC') || 0) || 0;
      if (s.boutiques.length && Date.now() - last > 5 * 60000) { try { await syncAll(db); } catch (e) { /* on affiche quand même */ } }
      const db0 = await loadRelances(db);
      const produits = await loadProduits(db);
      const now = Date.now();
      db0.rows.forEach(r => {
        r.du = dueAt(r, s);
        r.aRelancer = r.etat === 'actif' && r.du !== null && r.du <= now;
        r.lien = resolveLink(r, produits);
      });
      return {
        relances: db0.rows,
        produits,
        settings: publicSettings(s),
        webhookUrl: origin + '/api/webhook?k=' + (await webhookToken(db)),
        derniereSync: (await kvGet(db, 'LAST_SYNC')) || '',
        dernierLog: (await kvGet(db, 'LAST_SYNC_LOG')) || '',
        now
      };
    },
    async api_sync(pin) { await checkPin(db, pin); await kvSet(db, 'SYNC_LOCK', 0); return syncAll(db); },
    async api_markSent(pin, cle) {
      await checkPin(db, pin);
      return mutate(db, cle, r => {
        r.etape = Number(r.etape || 0) + 1;
        r.dernierEnvoi = new Date().toISOString();
        if (r.etape >= 3) r.etat = 'termine';
      });
    },
    async api_undoSent(pin, cle) {
      await checkPin(db, pin);
      return mutate(db, cle, r => {
        r.etape = Math.max(0, Number(r.etape || 0) - 1);
        r.etat = 'actif';
        if (r.etape === 0) r.dernierEnvoi = '';
      });
    },
    async api_setEtat(pin, cle, etat) {
      await checkPin(db, pin);
      if (['actif', 'ignore', 'recupere', 'termine'].indexOf(etat) < 0) throw new Error('État inconnu');
      return mutate(db, cle, r => {
        r.etat = etat;
        if (etat === 'recupere' && !r.recupereLe) { r.recupereLe = new Date().toISOString(); r.montantRecupere = r.montantRecupere || r.prix; }
      });
    },
    async api_saveSettings(pin, incoming) {
      await checkPin(db, pin);
      incoming = incoming || {};
      const s = await getSettings(db);
      ['delai1Min', 'delai2H', 'delai3H', 'joursHistorique'].forEach(k => {
        if (incoming[k] !== undefined && incoming[k] !== '' && !isNaN(Number(incoming[k]))) s[k] = Math.max(0, Number(incoming[k]));
      });
      if (typeof incoming.paysMF === 'string') s.paysMF = (incoming.paysMF.toUpperCase().match(/\b[A-Z]{2}\b/g) || []).join(',');
      ['msgAbandon', 'msgEchec', 'msgCarte', 'msg2', 'msg3'].forEach(k => {
        if (typeof incoming[k] === 'string' && incoming[k].trim()) s[k] = incoming[k].slice(0, 2000);
      });
      await saveSettings(db, s);
      return publicSettings(s);
    },
    async api_addBoutique(pin, nom, cle) {
      await checkPin(db, pin);
      nom = String(nom || '').trim().slice(0, 60); cle = String(cle || '').trim();
      if (!nom || !cle) throw new Error('Donne un nom et une clé API.');
      const test = await chariowGet(cle, '/sales', { per_page: 1 });
      if (test.code === 401) throw new Error('Clé refusée par Chariow (401). Vérifie que tu as bien copié toute la clé.');
      if (test.code === 403) throw new Error('Clé valide mais sans permission de lire les ventes. Recrée une clé en cochant l’accès aux ventes (sales).');
      if (test.code >= 400) throw new Error('Chariow a répondu ' + test.code + ' : ' + String(test.text).slice(0, 150));
      const s = await getSettings(db);
      const ancien = s.boutiques.find(b => b.nom === nom);
      s.boutiques = s.boutiques.filter(b => b.nom !== nom);
      s.boutiques.push({ nom, cle, lienCarte: ancien ? ancien.lienCarte : undefined });
      await saveSettings(db, s);
      return publicSettings(s);
    },
    async api_setLienCarte(pin, nom, lien) {
      await checkPin(db, pin);
      lien = String(lien || '').trim().slice(0, 500);
      if (lien && !/^https?:\/\//.test(lien)) throw new Error('Le lien doit commencer par https://');
      const s = await getSettings(db);
      const b = s.boutiques.find(x => x.nom === nom);
      if (!b) throw new Error('Boutique introuvable');
      b.lienCarte = lien;
      await saveSettings(db, s);
      return publicSettings(s);
    },
    async api_removeBoutique(pin, nom) {
      await checkPin(db, pin);
      const s = await getSettings(db);
      s.boutiques = s.boutiques.filter(b => b.nom !== nom);
      await saveSettings(db, s);
      return publicSettings(s);
    },
    async api_saveProductMF(pin, produitId, lien) {
      await checkPin(db, pin);
      lien = String(lien || '').trim().slice(0, 500);
      if (lien && !/^https:\/\//.test(lien)) throw new Error('Le lien doit commencer par https://');
      const r = await db.prepare('SELECT data FROM rw_produits WHERE produitId = ?').bind(String(produitId)).first();
      const p = r ? JSON.parse(r.data) : { produitId: String(produitId), produit: '', boutique: '', lien: '' };
      p.lienMF = lien;
      await saveProduit(db, p);
      return true;
    },
    async api_saveProductLink(pin, produitId, lien) {
      await checkPin(db, pin);
      const r = await db.prepare('SELECT data FROM rw_produits WHERE produitId = ?').bind(String(produitId)).first();
      const p = r ? JSON.parse(r.data) : { produitId: String(produitId), produit: '', boutique: '', lien: '' };
      p.lien = String(lien || '').trim().slice(0, 500);
      p.lienManuel = p.lien;
      await saveProduit(db, p);
      return true;
    }
  };
}

/* ============================ ROUTEUR HTTP ============================ */

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
};

export async function handleRelance(request, db, pageHtml) {
  const url = new URL(request.url);
  const p = url.pathname;
  if (request.method === 'GET' && (p === '/' || p === '/index.html')) {
    return new Response(pageHtml, { headers: { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS } });
  }
  if (p === '/api/rpc' && request.method === 'POST') {
    if (!db) return Response.json({ error: 'Base de données non disponible.' }, { status: 500 });
    await ensureSchema(db);
    let body;
    try { body = await request.json(); } catch (e) { return Response.json({ error: 'Requête invalide' }, { status: 400 }); }
    const api = makeApi(db, url.origin);
    const fn = body && body.fn;
    if (typeof fn !== 'string' || !/^api_[a-zA-Z]+$/.test(fn) || typeof api[fn] !== 'function') {
      return Response.json({ error: 'Fonction inconnue' }, { status: 400 });
    }
    const args = Array.isArray(body.args) ? body.args : [];
    try {
      const result = await api[fn](...args);
      return Response.json({ result }, { headers: SEC_HEADERS });
    } catch (e) {
      return Response.json({ error: String(e && e.message || e) }, { status: 200, headers: SEC_HEADERS });
    }
  }
  if (p === '/api/webhook' && request.method === 'POST') {
    if (!db) return new Response('no db', { status: 500 });
    await ensureSchema(db);
    const token = await webhookToken(db);
    if (url.searchParams.get('k') !== token) return new Response('forbidden', { status: 403 });
    try {
      const body = await request.json();
      await handlePulse(db, body, url.searchParams.get('b') || '');
    } catch (e) { console.error('webhook', e); }
    return new Response('ok');
  }
  return null;
}
