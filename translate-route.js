// translate-route.js
// Menambah POST /api/translate (dipakai fitur bahasa otomatis di index.html).
//   request : { q: ["teks 1", ...], source: "id", target: "en", format: "html" }
//   response: { translations: ["text 1", ...] }
//
// Pasang di index.js, setelah `const app = express();` dan SEBELUM route catch-all/404:
//   require('./translate-route')(app, express);
// Jika di belakang proxy/CDN (Nginx, Cloudflare): app.set('trust proxy', 1);
//
// Mesin terjemahan:
//   - Ada env GOOGLE_TRANSLATE_API_KEY -> Google Cloud Translation API (resmi, stabil).
//   - Tidak ada -> endpoint gratis Google (tidak resmi, bisa kena limit).
// Hasil di-cache di memori + file, jadi tiap bahasa cukup diterjemahkan sekali.
// Butuh Node.js 18+ (fetch bawaan).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_KEY = process.env.GOOGLE_TRANSLATE_API_KEY || '';
const CACHE_FILE = process.env.TRANSLATE_CACHE_FILE || path.join(__dirname, 'translate-cache.json');
const MAX_ITEMS = 300;        // maksimal jumlah teks per permintaan
const MAX_CHARS = 40000;      // maksimal total karakter per permintaan
const MAX_MISS_PER_MIN = 8;   // permintaan baru (bukan dari cache) per IP per menit
const BRANDS = /\b(WarungNokos|WhatsApp|Telegram|Instagram|Facebook|TikTok|QRIS|OTP|DANA|GoPay|OVO|ShopeePay|JWT|bcrypt|DDoS|API)\b/g;

// ---------- cache ----------
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) {}
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(CACHE_FILE, JSON.stringify(cache), () => {}), 2000);
}

// ---------- mesin 1: Google Cloud Translation API (resmi) ----------
async function officialAll(q, target) {
  const out = [];
  for (let i = 0; i < q.length; i += 100) {
    const r = await fetch('https://translation.googleapis.com/language/translate/v2?key=' + encodeURIComponent(API_KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        q: q.slice(i, i + 100).map(t => t.replace(BRANDS, '<span class="notranslate">$1</span>')),
        source: 'id', target, format: 'html'
      }),
      signal: AbortSignal.timeout(30000)
    });
    if (!r.ok) throw new Error('Google API ' + r.status);
    const j = await r.json();
    j.data.translations.forEach(t => out.push(
      t.translatedText.replace(/<span class=["']notranslate["']>([\s\S]*?)<\/span>/g, '$1')
    ));
  }
  return out;
}

// ---------- mesin 2: endpoint gratis Google (tanpa API key) ----------
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                     .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const encode = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function gtx(text, target) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=id&dt=t&tl=' + encodeURIComponent(target), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'q=' + encodeURIComponent(text),
      signal: AbortSignal.timeout(15000)
    });
    if (r.ok) { const j = await r.json(); return j[0].map(x => x[0]).join(''); }
    if (r.status !== 429 && r.status < 500) break;
    await new Promise(res => setTimeout(res, 800));
  }
  throw new Error('Terjemahan gratis gagal');
}

// terjemahkan hanya teksnya; tag HTML (<span class="...">) dibiarkan utuh
async function gtxHtml(html, target) {
  const parts = html.split(/(<[^>]+>)/);   // index ganjil = tag
  const out = await Promise.all(parts.map(async (p, i) => {
    if (i % 2) return p;
    const m = p.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m[2] || !/\p{L}/u.test(m[2])) return p;
    return m[1] + encode(await gtx(decode(m[2]), target)) + m[3];
  }));
  return out.join('');
}

async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; res[k] = await fn(items[k]); }
  }));
  return res;
}

// ---------- route ----------
module.exports = function registerTranslate(app, express) {
  const inflight = new Map();
  const misses = new Map();
  const limited = ip => {
    const now = Date.now();
    const a = (misses.get(ip) || []).filter(t => now - t < 60000);
    a.push(now);
    misses.set(ip, a);
    return a.length > MAX_MISS_PER_MIN;
  };

  app.post('/api/translate', express.json({ limit: '1mb' }), async (req, res) => {
    try {
      const { q, target } = req.body || {};
      const tl = String(target || '').trim();

      if (!Array.isArray(q) || !q.length || q.length > MAX_ITEMS || !q.every(t => typeof t === 'string'))
        return res.status(400).json({ error: 'q harus array teks (maks ' + MAX_ITEMS + ')' });
      if (q.reduce((n, t) => n + t.length, 0) > MAX_CHARS)
        return res.status(413).json({ error: 'Teks terlalu panjang' });
      if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(tl))
        return res.status(400).json({ error: 'Kode bahasa tidak valid' });
      if (tl === 'id') return res.json({ translations: q });

      const key = tl + '|' + crypto.createHash('sha1').update(JSON.stringify(q)).digest('hex');
      if (cache[key]) return res.json({ translations: cache[key], cached: true });

      if (!inflight.has(key)) {
        if (limited(req.ip)) return res.status(429).json({ error: 'Terlalu banyak permintaan, coba lagi sebentar' });
        const g = tl === 'zh' ? 'zh-CN' : tl;
        const job = (API_KEY ? officialAll(q, g) : pool(q, 4, t => gtxHtml(t, g)))
          .then(tr => {
            cache[key] = tr;
            const keys = Object.keys(cache);
            if (keys.length > 400) delete cache[keys[0]];
            persist();
            return tr;
          })
          .finally(() => inflight.delete(key));
        inflight.set(key, job);
      }
      res.json({ translations: await inflight.get(key) });
    } catch (e) {
      console.error('[translate]', e.message);
      res.status(502).json({ error: 'Layanan terjemahan sedang bermasalah' });
    }
  });
};
