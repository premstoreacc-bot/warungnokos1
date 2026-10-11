/*! WarungNokos - deteksi model perangkat & lokasi sesi login
 *
 *  Taruh di folder public, lalu pasang di halaman yang dibuka setelah login
 *  (mis. dashboard.html) dan di profile.html:
 *      <script src="/wn-device.js" defer></script>
 *  Skrip melapor otomatis satu kali per login, jadi perangkat lain yang login
 *  ke akun yang sama bisa melihat model dan lokasinya di halaman Profil.
 *
 *  Batas teknis browser (bukan batas kode):
 *   - Android (Chrome) : model asli dibaca lewat User-Agent Client Hints (wajib HTTPS).
 *   - iPhone / iPad    : Apple menyembunyikan model dari browser. Yang bisa dibaca hanya
 *                        ukuran layar, jadi hasilnya berupa kelompok model.
 *   - Windows / macOS  : browser tidak membuka merek/tipe laptop, hanya sistem operasinya.
 *   - Lokasi           : wajib izin dari pengguna dan HTTPS.
 */
(function () {
  'use strict';
  if (window.WNDevice) return;

  var ENDPOINT = '/api/user/sessions/device';
  var STATE_KEY = 'wn_dev_state';
  var GEO_FRESH_MS = 15 * 60 * 1000;

  /* Kode model Samsung -> nama pasar. Model yang belum terdaftar tampil sebagai "Samsung SM-xxxx". */
  var SAMSUNG = {
    A032: 'Galaxy A03 Core', A035: 'Galaxy A03', A037: 'Galaxy A03s',
    A042: 'Galaxy A04e', A045: 'Galaxy A04', A047: 'Galaxy A04s',
    A055: 'Galaxy A05', A057: 'Galaxy A05s', A065: 'Galaxy A06',
    A105: 'Galaxy A10', A107: 'Galaxy A10s', A115: 'Galaxy A11', A125: 'Galaxy A12', A127: 'Galaxy A12',
    A135: 'Galaxy A13', A136: 'Galaxy A13 5G', A145: 'Galaxy A14', A146: 'Galaxy A14 5G',
    A155: 'Galaxy A15', A156: 'Galaxy A15 5G', A165: 'Galaxy A16', A166: 'Galaxy A16 5G',
    A205: 'Galaxy A20', A207: 'Galaxy A20s', A217: 'Galaxy A21s',
    A225: 'Galaxy A22', A226: 'Galaxy A22 5G', A235: 'Galaxy A23', A236: 'Galaxy A23 5G',
    A245: 'Galaxy A24', A256: 'Galaxy A25 5G',
    A305: 'Galaxy A30', A307: 'Galaxy A30s', A315: 'Galaxy A31',
    A325: 'Galaxy A32', A326: 'Galaxy A32 5G', A336: 'Galaxy A33 5G', A346: 'Galaxy A34 5G', A356: 'Galaxy A35 5G',
    A505: 'Galaxy A50', A507: 'Galaxy A50s', A515: 'Galaxy A51', A516: 'Galaxy A51 5G',
    A525: 'Galaxy A52', A526: 'Galaxy A52 5G', A528: 'Galaxy A52s 5G', A536: 'Galaxy A53 5G',
    A546: 'Galaxy A54 5G', A556: 'Galaxy A55 5G',
    A705: 'Galaxy A70', A715: 'Galaxy A71', A725: 'Galaxy A72', A736: 'Galaxy A73 5G',
    M115: 'Galaxy M11', M127: 'Galaxy M12', M135: 'Galaxy M13', M146: 'Galaxy M14 5G',
    M215: 'Galaxy M21', M225: 'Galaxy M22', M236: 'Galaxy M23 5G', M315: 'Galaxy M31', M325: 'Galaxy M32',
    M336: 'Galaxy M33 5G', M346: 'Galaxy M34 5G', M515: 'Galaxy M51', M526: 'Galaxy M52 5G',
    M536: 'Galaxy M53 5G', M546: 'Galaxy M54 5G',
    G970: 'Galaxy S10e', G973: 'Galaxy S10', G975: 'Galaxy S10+',
    G980: 'Galaxy S20', G981: 'Galaxy S20 5G', G985: 'Galaxy S20+', G986: 'Galaxy S20+ 5G', G988: 'Galaxy S20 Ultra',
    G780: 'Galaxy S20 FE', G781: 'Galaxy S20 FE 5G',
    G990: 'Galaxy S21 FE 5G', G991: 'Galaxy S21 5G', G996: 'Galaxy S21+ 5G', G998: 'Galaxy S21 Ultra 5G',
    S901: 'Galaxy S22', S906: 'Galaxy S22+', S908: 'Galaxy S22 Ultra',
    S911: 'Galaxy S23', S916: 'Galaxy S23+', S918: 'Galaxy S23 Ultra', S711: 'Galaxy S23 FE',
    S921: 'Galaxy S24', S926: 'Galaxy S24+', S928: 'Galaxy S24 Ultra', S721: 'Galaxy S24 FE',
    S931: 'Galaxy S25', S936: 'Galaxy S25+', S938: 'Galaxy S25 Ultra',
    F711: 'Galaxy Z Flip3', F721: 'Galaxy Z Flip4', F731: 'Galaxy Z Flip5', F741: 'Galaxy Z Flip6',
    F926: 'Galaxy Z Fold3', F936: 'Galaxy Z Fold4', F946: 'Galaxy Z Fold5', F956: 'Galaxy Z Fold6',
    N960: 'Galaxy Note9', N970: 'Galaxy Note10', N975: 'Galaxy Note10+', N980: 'Galaxy Note20', N985: 'Galaxy Note20 Ultra'
  };

  /* iPhone: dikenali dari ukuran layar (lebar x tinggi dalam poin). Satu ukuran dipakai beberapa model. */
  var IPHONE = {
    '320x568': 'iPhone 5 / 5s / SE (generasi 1)',
    '375x667': 'iPhone 6 sampai 8 / SE (generasi 2 dan 3)',
    '414x736': 'iPhone 6 Plus sampai 8 Plus',
    '375x812': 'iPhone X / XS / 11 Pro / 12 mini / 13 mini',
    '414x896@2': 'iPhone XR / 11',
    '414x896@3': 'iPhone XS Max / 11 Pro Max',
    '390x844': 'iPhone 12 / 13 / 14 (non Plus, non Max) / 16e',
    '428x926': 'iPhone 12 Pro Max / 13 Pro Max / 14 Plus',
    '393x852': 'iPhone 14 Pro / 15 / 15 Pro / 16',
    '430x932': 'iPhone 14 Pro Max / 15 Plus / 15 Pro Max / 16 Plus',
    '402x874': 'iPhone 16 Pro / 17 / 17 Pro',
    '420x912': 'iPhone Air',
    '440x956': 'iPhone 16 Pro Max / 17 Pro Max'
  };

  function browserName(ua) {
    var rules = [
      [/(?:Edg|EdgA|EdgiOS)\/(\d+)/, 'Edge'],
      [/OPR\/(\d+)/, 'Opera'],
      [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
      [/UCBrowser\/(\d+)/, 'UC Browser'],
      [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
      [/(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
      [/Version\/(\d+)[\d.]*.*Safari/, 'Safari']
    ];
    for (var i = 0; i < rules.length; i++) {
      var m = ua.match(rules[i][0]);
      if (m) return rules[i][1] + ' ' + m[1];
    }
    return 'Browser';
  }

  function androidName(raw) {
    if (!raw) return 'Android';
    var m = raw.match(/^SM-([A-Z]\d{3})/i);
    if (m) {
      var k = m[1].toUpperCase();
      return 'Samsung ' + (SAMSUNG[k] || raw.toUpperCase());
    }
    if (/^Pixel/i.test(raw)) return 'Google ' + raw;
    if (/^(Redmi|POCO)/i.test(raw)) return raw;
    if (/^(Mi|MI)\s/.test(raw)) return 'Xiaomi ' + raw;
    if (/^Xiaomi/i.test(raw)) return raw;
    if (/^(M\d{4}[A-Z]\d+[A-Z]*|\d{6,8}[A-Z0-9]{1,4})$/.test(raw)) return 'Xiaomi ' + raw;
    if (/^CPH\d+/i.test(raw)) return 'OPPO ' + raw;
    if (/^RMX\d+/i.test(raw)) return 'realme ' + raw;
    if (/^vivo/i.test(raw)) return raw;
    if (/^V\d{4}[A-Z]*$/.test(raw)) return 'vivo ' + raw;
    if (/^XT\d{4}/i.test(raw)) return 'Motorola ' + raw;
    return raw;
  }

  function iphoneName() {
    var w = Math.min(screen.width, screen.height), h = Math.max(screen.width, screen.height);
    var key = w + 'x' + h;
    if (key === '414x896') key += '@' + Math.round(window.devicePixelRatio || 2);
    return IPHONE[key] || 'iPhone';
  }

  /* Hasil: { model, os, browser, kind: phone|tablet|desktop, raw } */
  async function detect() {
    var ua = navigator.userAgent || '';
    var uad = navigator.userAgentData, hv = {};
    try {
      if (uad && uad.getHighEntropyValues) hv = await uad.getHighEntropyValues(['model', 'platformVersion']);
    } catch (e) {}
    var plat = (uad && uad.platform) || '';
    var pv = parseInt(String(hv.platformVersion || '').split('.')[0], 10);
    var touch = navigator.maxTouchPoints || 0;
    var out = { model: '', os: '', browser: browserName(ua), kind: 'desktop', raw: '' };

    if (/Android/i.test(ua) || plat === 'Android') {
      var av = pv > 0 ? pv : parseInt((ua.match(/Android\s+(\d+)/) || [])[1], 10);
      out.os = 'Android' + (av > 0 ? ' ' + av : '');
      out.kind = (/Mobile/i.test(ua) || (uad && uad.mobile)) ? 'phone' : 'tablet';
      var raw = String(hv.model || '').trim();
      if (!raw) {
        var m = ua.match(/Android[^;)]*;\s*([^;)]+?)(?:\s+Build|\)|;)/);
        if (m) raw = m[1].trim();
      }
      if (/^(K|Mobile|Android)$/i.test(raw)) raw = '';
      out.raw = raw;
      out.model = androidName(raw);
    } else if (/iPhone|iPod|iPad/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) {
      var ipad = /iPad/.test(ua) || /Macintosh/.test(ua);
      var iv = (ua.match(/OS (\d+)[_.]/) || [])[1] || (ipad ? (ua.match(/Version\/(\d+)/) || [])[1] : '');
      out.os = (ipad ? 'iPadOS' : 'iOS') + (iv ? ' ' + iv : '');
      out.kind = ipad ? 'tablet' : 'phone';
      out.model = ipad ? 'iPad' : iphoneName();
    } else if (/CrOS/.test(ua)) {
      out.os = 'ChromeOS';
      out.model = 'Chromebook';
    } else if (/Windows/.test(ua) || plat === 'Windows') {
      out.os = 'Windows' + (pv >= 13 ? ' 11' : (pv > 0 ? ' 10' : ''));
      out.model = 'Laptop / PC Windows';
    } else if (/Macintosh|Mac OS X/.test(ua)) {
      out.os = 'macOS' + (pv > 0 ? ' ' + pv : '');
      out.model = 'Mac';
    } else if (/Linux|X11/.test(ua)) {
      out.os = 'Linux';
      out.model = 'Laptop / PC Linux';
    } else {
      out.model = 'Perangkat tidak dikenal';
    }
    return out;
  }

  function token() {
    try { return localStorage.getItem('wn_token') || ''; } catch (e) { return ''; }
  }

  function readState(t) {
    var sig = t.slice(-20);
    try {
      var s = JSON.parse(localStorage.getItem(STATE_KEY));
      if (s && s.sig === sig) return s;
    } catch (e) {}
    return { sig: sig, sent: 0, geoAt: 0, tried: false };
  }

  function writeState(s) {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch (e) {}
  }

  async function geoPerm() {
    try {
      if (navigator.permissions && navigator.permissions.query) {
        return (await navigator.permissions.query({ name: 'geolocation' })).state;
      }
    } catch (e) {}
    return 'unknown';
  }

  /* Hasil: { lat, lon, acc } atau null kalau ditolak / gagal / kehabisan waktu */
  function getPosition(waitMs, maxAgeMs) {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) return resolve(null);
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, waitMs);
      navigator.geolocation.getCurrentPosition(
        function (p) {
          if (done) return;
          done = true; clearTimeout(timer);
          resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy });
        },
        function () {
          if (done) return;
          done = true; clearTimeout(timer);
          resolve(null);
        },
        { enableHighAccuracy: false, timeout: 15000, maximumAge: maxAgeMs || 0 }
      );
    });
  }

  async function post(payload) {
    var t = token();
    if (!t) return false;
    try {
      var r = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
        body: JSON.stringify(payload),
        keepalive: true
      });
      if (!r.ok) return false;
      var j = await r.json().catch(function () { return {}; });
      return !!j.success;
    } catch (e) { return false; }
  }

  /* opsi: { force: kirim ulang info perangkat, geo: 'auto' | 'force' | 'none' }
     hasil: { device: boolean, geo: 'ok' | 'denied' | 'failed' | 'skipped' } */
  async function report(o) {
    o = o || {};
    var out = { device: false, geo: 'skipped' };
    var t = token();
    if (!t) return out;
    var st = readState(t);

    if (o.force || !st.sent) {
      var d = await detect();
      if (await post({ device: { model: d.model, os: d.os, browser: d.browser, kind: d.kind } })) {
        st.sent = Date.now();
        out.device = true;
      }
    }

    var mode = o.geo || 'auto';
    if (mode !== 'none') {
      var perm = await geoPerm();
      var go;
      if (mode === 'force') go = perm !== 'denied';
      else if (perm === 'granted') go = Date.now() - (st.geoAt || 0) > GEO_FRESH_MS;
      else if (perm === 'denied') go = false;
      else go = !st.tried;

      if (!go) {
        out.geo = perm === 'denied' ? 'denied' : 'skipped';
      } else {
        if (perm !== 'granted') { st.tried = true; writeState(st); }
        var pos = await getPosition(perm === 'granted' ? 15000 : 45000, mode === 'force' ? 0 : 5 * 60 * 1000);
        if (!pos) out.geo = (await geoPerm()) === 'denied' ? 'denied' : 'failed';
        else if (await post({ geo: pos })) { st.geoAt = Date.now(); out.geo = 'ok'; }
        else out.geo = 'failed';
      }
    }
    writeState(st);
    return out;
  }

  var autoP = null;
  function auto() {
    return autoP || (autoP = report({ geo: 'auto' }).catch(function () { return { device: false, geo: 'failed' }; }));
  }

  window.WNDevice = { detect: detect, position: getPosition, report: report, auto: auto };

  if (token()) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto);
    else auto();
  }
})();