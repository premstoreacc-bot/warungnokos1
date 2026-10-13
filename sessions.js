/**
 * sessions.js - sesi login per perangkat (WarungNokos)
 * Pasangan dari profile.html dan wn-device.js.
 *
 * Asumsi: Express + MongoDB (Mongoose), CommonJS, token lewat header "Authorization: Bearer <token>".
 *
 * Pasang di server (setelah express.json()):
 *   const sessions = require('./sessions');
 *   app.use('/api', sessions.guard);
 *   app.use('/api/user/sessions', auth, sessions.router);
 *   - ganti `auth` dengan middleware login Anda
 *   - taruh SEBELUM app.use('/api/user', ...) supaya tidak tertelan router lain
 *
 * Isi:
 *   guard  : menolak token yang sudah dicabut, lalu mencatat/memperbarui sesi perangkat setelah
 *            request lolos middleware auth. Inilah yang membuat sesi yang dihapus benar-benar keluar.
 *   router : GET /          daftar sesi
 *            POST /device   laporan model HP dan lokasi dari wn-device.js
 *            POST /revoke   hapus satu sesi {sessionId} atau semua perangkat lain {revokeAllOthers:true}
 *   revokeCurrent(req) dan revokeAll(userId): panggil dari route logout dan reset sandi (opsional).
 *
 * Token tidak disimpan, hanya hash SHA-256-nya.
 * Lokasi dilaporkan sendiri oleh perangkat, jadi hanya untuk tampilan, bukan untuk keputusan keamanan.
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');

const SESSION_DAYS = 30;     // sesi tanpa aktivitas lebih lama dari ini tidak ditampilkan (samakan dengan masa berlaku token)
const TOUCH_MS = 60 * 1000;  // lastActive diperbarui paling cepat tiap 1 menit

/* SESUAIKAN: tempat middleware auth Anda menaruh data user di req */
const getUid = req =>
  String((req.user && (req.user._id || req.user.id || req.user.userId)) || req.userId || '');

const Session = mongoose.models.LoginSession || mongoose.model('LoginSession', new mongoose.Schema({
  userId:           { type: String, required: true, index: true },
  tokenHash:        { type: String, required: true, unique: true },
  ip:               String,
  userAgent:        String,
  deviceName:       String,   // tebakan kasar dari User-Agent (cadangan)
  deviceModel:      String,   // dari wn-device.js
  deviceKind:       String,   // phone | tablet | desktop
  osName:           String,
  browser:          String,
  latitude:         Number,
  longitude:        Number,
  locationAccuracy: Number,
  lastActive:       { type: Date, default: Date.now },
  revokedAt:        Date
}, { timestamps: true }), 'login_sessions');

/* ---------- helper ---------- */
const tokenHash = req => {
  const m = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || '');
  return m ? crypto.createHash('sha256').update(m[1]).digest('hex') : null;
};
const clientIp = req =>   // hanya untuk tampilan
  req.headers['cf-connecting-ip'] ||
  String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
  req.socket.remoteAddress || '';
const uaName = ua =>
  /iPad/.test(ua) ? 'iPad' : /iPhone|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' :
  /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' :
  /Linux|X11/.test(ua) ? 'Linux' : 'Perangkat tidak dikenal';
const clean = (v, max = 80) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max) : '';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const create = (req, uid, th) => {
  const ua = String(req.headers['user-agent'] || '');
  return Session.create({
    userId: uid, tokenHash: th, ip: clientIp(req), userAgent: ua.slice(0, 300), deviceName: uaName(ua)
  });
};

/* Sesi perangkat ini; dibuat otomatis kalau belum tercatat */
async function current(req) {
  const th = tokenHash(req), uid = getUid(req);
  if (!th || !uid) return null;
  let s = await Session.findOne({ tokenHash: th });
  if (!s) {
    try { s = await create(req, uid, th); }
    catch (e) { s = await Session.findOne({ tokenHash: th }); }  // sudah dibuat request lain
  }
  if (!s || s.userId !== uid || s.revokedAt) return null;
  req._ses = s;
  return s;
}

/* Kalau id user tidak ketemu, balas 500 (bukan 401) supaya halaman tidak terlempar ke /login */
async function need(req, res) {
  if (!getUid(req)) {
    res.status(500).json({ success: false, message: 'Server: getUid() belum cocok dengan middleware auth' });
    return null;
  }
  const s = await current(req);
  if (!s) res.status(401).json({ success: false, message: 'Sesi tidak valid' });
  return s;
}

/* ---------- guard: dipasang global di /api ---------- */
async function guard(req, res, next) {
  const th = tokenHash(req);
  if (!th) return next();
  try {
    req._ses = await Session.findOne({ tokenHash: th }).select('revokedAt lastActive').lean();
  } catch (e) {
    return next();   // jangan blokir request kalau database sesi bermasalah
  }
  if (req._ses && req._ses.revokedAt) {
    return res.status(401).json({ success: false, message: 'Sesi sudah berakhir. Silakan masuk lagi.' });
  }
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    const uid = getUid(req);
    if (!uid) return;
    if (!req._ses) { create(req, uid, th).catch(() => {}); return; }
    if (Date.now() - new Date(req._ses.lastActive).getTime() > TOUCH_MS) {
      Session.updateOne({ tokenHash: th }, { $set: { lastActive: new Date() } }).catch(() => {});
    }
  });
  next();
}

/* ---------- router: /api/user/sessions ---------- */
const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const cur = await need(req, res);
    if (!cur) return;
    const since = new Date(Date.now() - SESSION_DAYS * 864e5);
    const rows = await Session.find({
      userId: cur.userId,
      revokedAt: null,
      $or: [{ lastActive: { $gte: since } }, { tokenHash: cur.tokenHash }]
    }).sort({ lastActive: -1 }).lean();
    const n = v => (typeof v === 'number' ? v : null);   // koordinat selalu angka, bukan string
    res.json({
      success: true,
      data: rows.map(r => ({
        id: String(r._id),
        isCurrent: r.tokenHash === cur.tokenHash,
        deviceName: r.deviceName || '',
        deviceModel: r.deviceModel || '',
        deviceKind: r.deviceKind || '',
        osName: r.osName || '',
        browser: r.browser || '',
        ip: r.ip || '',
        latitude: n(r.latitude),
        longitude: n(r.longitude),
        locationAccuracy: n(r.locationAccuracy),
        createdAt: r.createdAt,
        lastActive: r.lastActive
      }))
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memuat sesi login' });
  }
});

/* Dipanggil wn-device.js: { device:{model,os,browser,kind} } dan/atau { geo:{lat,lon,acc} } */
router.post('/device', async (req, res) => {
  try {
    const cur = await need(req, res);
    if (!cur) return;
    const { device, geo } = req.body || {};
    const set = {};
    if (device && typeof device === 'object') {
      const model = clean(device.model), os = clean(device.os), browser = clean(device.browser, 40);
      if (model) set.deviceModel = model;
      if (os) set.osName = os;
      if (browser) set.browser = browser;
      if (['phone', 'tablet', 'desktop'].includes(device.kind)) set.deviceKind = device.kind;
    }
    if (geo && typeof geo === 'object') {
      const lat = num(geo.lat), lon = num(geo.lon), acc = num(geo.acc);
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        set.latitude = lat;
        set.longitude = lon;
        if (acc !== null && acc >= 0) set.locationAccuracy = Math.round(acc);
      }
    }
    if (!Object.keys(set).length) {
      return res.status(400).json({ success: false, message: 'Data perangkat tidak valid' });
    }
    await Session.updateOne({ _id: cur._id }, { $set: set });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal menyimpan data perangkat' });
  }
});

/* { sessionId } atau { revokeAllOthers: true }; perangkat ini tidak bisa dicabut lewat sini */
router.post('/revoke', async (req, res) => {
  try {
    const cur = await need(req, res);
    if (!cur) return;
    const { sessionId, revokeAllOthers } = req.body || {};
    const now = new Date();
    if (revokeAllOthers === true) {
      await Session.updateMany(
        { userId: cur.userId, revokedAt: null, tokenHash: { $ne: cur.tokenHash } },
        { $set: { revokedAt: now } }
      );
      return res.json({ success: true });
    }
    if (typeof sessionId !== 'string' || !mongoose.isValidObjectId(sessionId)) {
      return res.status(400).json({ success: false, message: 'Sesi tidak valid' });
    }
    const r = await Session.updateOne(
      { _id: sessionId, userId: cur.userId, revokedAt: null, tokenHash: { $ne: cur.tokenHash } },
      { $set: { revokedAt: now } }
    );
    if (!(r.matchedCount ?? r.n)) {
      return res.status(404).json({ success: false, message: 'Sesi tidak ditemukan' });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal menghapus sesi' });
  }
});

/* ---------- untuk dipanggil dari route lain (opsional) ---------- */
const revokeCurrent = req => {
  const th = tokenHash(req);
  return th ? Session.updateOne({ tokenHash: th }, { $set: { revokedAt: new Date() } }) : Promise.resolve();
};
const revokeAll = userId =>
  Session.updateMany({ userId: String(userId), revokedAt: null }, { $set: { revokedAt: new Date() } });

module.exports = { router, guard, revokeCurrent, revokeAll };
