// api/settings.js

module.exports = {
    // Pengaturan Informasi Website
    web: {
        name: "WarungNokos",
        logo_url: "https://upload-image-ten.vercel.app/1c0cce.jpg",
        cs_telegram: "https://t.me/junegege1008"
    },

    // Pengaturan Deposit (QRIS)
    deposit: {
        min_amount: 2000,   // Minimal deposit user
        admin_fee: 200,     // Keuntungan/Fee admin (ditambahkan ke tagihan user)
        expired_time: 12    // Waktu kedaluwarsa QRIS dalam menit
    },

    // Pengaturan Komisi Referral
    referral: {
        komisi_persen: 0.02 // 2% komisi dari deposit user yang diundang
    },

    // Pengaturan Provider API
    provider: {
        rumahotp_url: "https://www.rumahotp.io/api"
    },

    telegram: {
        bot_token: "8645226431:AAFJyyNk9QtBd3vbsqoXkblI6-LBZO1HBP0",
        channel_id: "-1003838950440" // Contoh: -100123456789
    },
    urls: {
        website: "https://warungnokos.web.id",
        cs: "https://t.me/cswarungnokos"
    }
};