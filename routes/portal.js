const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const tripay = require('../helpers/tripay');
const midtrans = require('../helpers/midtrans');
const flip = require('../helpers/flip');
const xendit = require('../helpers/xendit');
const duitku = require('../helpers/duitku');
const axios = require('axios');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { notifyPaymentProofUploaded, sendWhatsApp } = require('../helpers/notification');
const { logActivity } = require('../helpers/logger');
let pool;

// Configure multer for payment proof uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, '../public/uploads/proofs');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'payment_proof-' + uniqueSuffix + ext);
    }
});

const upload = multer({
    storage: storage,
    fileFilter: (req, file, cb) => {
        const filetypes = /jpeg|jpg|png|gif|webp|pdf/;
        const mimetype = filetypes.test(file.mimetype);
        const extname = filetypes.test(path.extname(file.originalname).toLowerCase());
        if (mimetype && extname) {
            return cb(null, true);
        }
        cb(new Error('Hanya file gambar atau PDF yang diperbolehkan!'));
    },
    limits: { fileSize: 3 * 1024 * 1024 } // limit 3MB
});

router.setPool = (dbPool) => { pool = dbPool; };

// Helpers
async function loadPortalSettings() {
    const [rows] = await pool.query("SELECT setting_key, setting_value FROM settings");
    const settings = {};
    rows.forEach(r => settings[r.setting_key] = r.setting_value);
    return settings;
}

function buildPhoneVariants(raw) {
    const cleaned = String(raw || '').trim();
    const digits = cleaned.replace(/\D/g, '');
    const textVariants = new Set();
    const digitVariants = new Set();

    if (cleaned) textVariants.add(cleaned);
    if (digits.length >= 8) {
        digitVariants.add(digits);
        textVariants.add(digits);
        if (digits.startsWith('0')) {
            const noZero = digits.slice(1);
            digitVariants.add('62' + noZero);
            textVariants.add('62' + noZero);
            textVariants.add('+62' + noZero);
        } else if (digits.startsWith('62')) {
            const local = '0' + digits.slice(2);
            digitVariants.add(local);
            textVariants.add(local);
            textVariants.add('+' + digits);
        } else if (digits.startsWith('8')) {
            digitVariants.add('0' + digits);
            digitVariants.add('62' + digits);
            textVariants.add('0' + digits);
            textVariants.add('62' + digits);
            textVariants.add('+62' + digits);
        }
    }

    return {
        cleaned,
        textVariants: Array.from(textVariants),
        digitVariants: Array.from(digitVariants)
    };
}

async function findCustomerByIdentifier(identifier, { phoneOnly = false } = {}) {
    const { cleaned, textVariants, digitVariants } = buildPhoneVariants(identifier);
    if (!cleaned) return null;
    if (phoneOnly && digitVariants.length === 0) return null;

    const conditions = [];
    const params = [];

    if (!phoneOnly) {
        conditions.push('pppoe_username = ?');
        params.push(cleaned);
    }

    if (textVariants.length > 0) {
        conditions.push(`phone IN (${textVariants.map(() => '?').join(',')})`);
        params.push(...textVariants);
    }

    if (digitVariants.length > 0) {
        conditions.push(`REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '-', ''), ' ', ''), '+', ''), '.', '') IN (${digitVariants.map(() => '?').join(',')})`);
        params.push(...digitVariants);
    }

    if (conditions.length === 0) return null;
    const [rows] = await pool.query(`SELECT * FROM customers WHERE ${conditions.join(' OR ')} LIMIT 1`, params);
    return rows.length > 0 ? rows[0] : null;
}

function maskPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 7) return phone || '';
    return digits.slice(0, 4) + '****' + digits.slice(-3);
}

async function completePortalLogin(req, customer, methodLabel = 'Password') {
    req.session.customerId = customer.id;
    req.session.customerName = customer.name;
    delete req.session.portalOtp;
    await logActivity(pool, 'customer', customer.id, customer.name, 'Login', req.ip, `Customer logged into portal (${methodLabel})`);
}

// CSRF token generation & validation middleware
function generateCsrfToken(req) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    return req.session.csrfToken;
}

async function validateCsrfToken(req, res, next) {
    // Skip for GET requests
    if (req.method === 'GET') return next();

    try {
        const token = (req.body && req.body._csrf) || req.headers['x-csrf-token'] || req.query._csrf;
        const sessionToken = req.session && req.session.csrfToken;
        if (!token || !sessionToken || token !== sessionToken) {
            const isJsonRequest = req.xhr || (req.headers['content-type'] && req.headers['content-type'].includes('application/json')) || (req.headers.accept && req.headers.accept.includes('application/json'));
            if (req.path === '/login' && !isJsonRequest) {
                let settings = {};
                try { settings = await loadPortalSettings(); } catch (e) {}
                return res.status(403).render('portal_login', {
                    error: 'Sesi halaman kedaluwarsa, silakan coba masuk kembali.',
                    settings,
                    csrfToken: generateCsrfToken(req)
                });
            }
            return res.status(403).json({ success: false, message: 'Sesi kedaluwarsa (Invalid CSRF token). Muat ulang halaman.' });
        }
        next();
    } catch (err) {
        console.error('[Portal CSRF] Error:', err);
        return res.status(500).json({ success: false, message: 'Gagal memvalidasi sesi halaman. Muat ulang halaman.' });
    }
}

// Apply CSRF validation to all POST/PUT/DELETE routes
router.use((req, res, next) => {
    res.locals.csrfToken = generateCsrfToken(req);
    next();
});

// Middleware for Portal Auth
const requirePortalAuth = (req, res, next) => {
    if (!req.session.customerId) {
        return res.redirect('/portal/login');
    }
    next();
};

// GET /portal/login
router.get('/login', async (req, res) => {
    if (req.session.customerId) return res.redirect('/portal');
    try {
        const settings = await loadPortalSettings();
        res.render('portal_login', { error: null, settings, csrfToken: generateCsrfToken(req) });
    } catch (e) {
        res.render('portal_login', { error: null, settings: {}, csrfToken: generateCsrfToken(req) });
    }
});

// POST /portal/login
router.post('/login', validateCsrfToken, async (req, res) => {
    const { username, password } = req.body;
    let settings = {};
    try {
        settings = await loadPortalSettings();
        const loginMode = settings.portal_login_mode || 'password';

        // Mode 1: Hanya Nomor WhatsApp (tanpa password & tanpa OTP)
        if (loginMode === 'wa_only') {
            if (!username || !String(username).trim()) {
                return res.render('portal_login', { error: 'Nomor WhatsApp wajib diisi', settings, csrfToken: generateCsrfToken(req) });
            }
            const customer = await findCustomerByIdentifier(username, { phoneOnly: true });
            if (customer) {
                await completePortalLogin(req, customer, 'Nomor WA');
                return res.redirect('/portal');
            }
            return res.render('portal_login', { error: 'Nomor WhatsApp tidak terdaftar di sistem kami', settings, csrfToken: generateCsrfToken(req) });
        }

        // Mode 2: OTP via WhatsApp (harusnya lewat /send-otp & /verify-otp)
        if (loginMode === 'wa_otp') {
            return res.render('portal_login', { error: 'Silakan masuk menggunakan kode OTP yang dikirim ke WhatsApp Anda.', settings, csrfToken: generateCsrfToken(req) });
        }

        // Mode 3: Normal (Username / Nomor HP + PIN/Password)
        if (!username || !password) {
            return res.render('portal_login', { error: 'Username/Nomor HP dan password wajib diisi', settings, csrfToken: generateCsrfToken(req) });
        }

        const customer = await findCustomerByIdentifier(username, { phoneOnly: false });
        if (customer) {
            const allowDefaultPin = settings.portal_allow_default_pin !== '0';
            const defaultPin = settings.portal_default_pin || '1234';

            if (!customer.portal_password) {
                if (!allowDefaultPin) {
                    return res.render('portal_login', {
                        error: 'Password portal belum diatur. Silakan hubungi admin untuk mengatur password pertama kali.',
                        settings,
                        csrfToken: generateCsrfToken(req)
                    });
                }
                if (String(password) === String(defaultPin)) {
                    await completePortalLogin(req, customer, 'PIN Default');
                    return res.redirect('/portal');
                }
            } else {
                const validPass = await bcrypt.compare(password, customer.portal_password);
                if (validPass) {
                    await completePortalLogin(req, customer, 'Password');
                    return res.redirect('/portal');
                }
            }
        }

        res.render('portal_login', { error: 'Username/Nomor HP atau Password salah', settings, csrfToken: generateCsrfToken(req) });
    } catch (err) {
        console.error('[Portal Login] Error:', err);
        res.render('portal_login', { error: 'Terjadi kesalahan sistem', settings, csrfToken: generateCsrfToken(req) });
    }
});

// POST /portal/send-otp — Kirim OTP ke WhatsApp Pelanggan
router.post('/send-otp', validateCsrfToken, async (req, res) => {
    try {
        const settings = await loadPortalSettings();
        if ((settings.portal_login_mode || 'password') !== 'wa_otp') {
            return res.status(400).json({ success: false, message: 'Login OTP WhatsApp sedang tidak aktif' });
        }

        const phone = req.body ? req.body.phone : '';
        if (!phone || !String(phone).trim()) {
            return res.status(400).json({ success: false, message: 'Masukkan nomor WhatsApp Anda terlebih dahulu' });
        }

        const customer = await findCustomerByIdentifier(phone, { phoneOnly: true });
        if (!customer || !customer.phone) {
            return res.status(404).json({ success: false, message: 'Nomor WhatsApp tidak terdaftar di sistem kami' });
        }

        // Cooldown 60 detik antar pengiriman OTP
        const existingOtp = req.session.portalOtp;
        if (existingOtp && existingOtp.lastSentAt && (Date.now() - existingOtp.lastSentAt) < 60000) {
            const waitSec = Math.ceil((60000 - (Date.now() - existingOtp.lastSentAt)) / 1000);
            return res.status(429).json({
                success: false,
                message: `Tunggu ${waitSec} detik sebelum meminta kode OTP baru`,
                cooldown: waitSec
            });
        }

        const otpCode = crypto.randomInt(100000, 1000000).toString();
        const expiryMinutes = Math.max(1, Math.min(30, parseInt(settings.portal_otp_expiry, 10) || 5));
        const companyName = settings.company_name || 'Dino-Net';

        const defaultTemplate = `🔐 *Kode OTP Portal Pelanggan*\n\nHalo {name},\nKode OTP login Anda adalah: *{otp}*\n\nKode berlaku selama {expiry} menit. Jangan bagikan kode ini kepada siapapun.\n\n{company}`;
        const rawTemplate = (settings.portal_otp_template && settings.portal_otp_template.trim()) ? settings.portal_otp_template : defaultTemplate;
        const otpMessage = rawTemplate
            .replace(/{name}/g, customer.name || 'Pelanggan')
            .replace(/{otp}/g, otpCode)
            .replace(/{expiry}/g, String(expiryMinutes))
            .replace(/{company}/g, companyName);

        const waResult = await sendWhatsApp(pool, customer.phone, otpMessage);
        if (!waResult || !waResult.success) {
            return res.json({
                success: false,
                message: `Gagal mengirim OTP ke WhatsApp: ${(waResult && waResult.message) || 'Gateway WhatsApp belum terhubung'}`
            });
        }

        req.session.portalOtp = {
            customerId: customer.id,
            customerName: customer.name,
            phone: customer.phone,
            otp: otpCode,
            expiresAt: Date.now() + expiryMinutes * 60 * 1000,
            lastSentAt: Date.now(),
            attempts: 0
        };

        res.json({
            success: true,
            message: `Kode OTP berhasil dikirim ke WhatsApp ${maskPhone(customer.phone)}`,
            maskedPhone: maskPhone(customer.phone),
            cooldown: 60
        });
    } catch (e) {
        console.error('[Portal Send OTP] Error:', e);
        res.status(500).json({ success: false, message: 'Gagal memproses permintaan OTP: ' + e.message });
    }
});

// POST /portal/verify-otp — Verifikasi OTP WhatsApp
router.post('/verify-otp', validateCsrfToken, async (req, res) => {
    try {
        const settings = await loadPortalSettings();
        if ((settings.portal_login_mode || 'password') !== 'wa_otp') {
            return res.status(400).json({ success: false, message: 'Login OTP WhatsApp sedang tidak aktif' });
        }

        const otp = req.body ? req.body.otp : '';
        const sessionOtp = req.session.portalOtp;

        if (!sessionOtp) {
            return res.status(400).json({ success: false, message: 'Sesi OTP tidak ditemukan. Silakan minta kode OTP baru.' });
        }

        if (Date.now() > sessionOtp.expiresAt) {
            delete req.session.portalOtp;
            return res.status(400).json({ success: false, message: 'Kode OTP sudah kedaluwarsa. Silakan minta kode baru.' });
        }

        if (!otp || String(otp).trim() !== String(sessionOtp.otp)) {
            sessionOtp.attempts = (sessionOtp.attempts || 0) + 1;
            if (sessionOtp.attempts >= 5) {
                delete req.session.portalOtp;
                return res.status(400).json({ success: false, message: 'Terlalu banyak percobaan salah. Silakan minta kode OTP baru.' });
            }
            return res.status(400).json({ success: false, message: `Kode OTP salah (sisa percobaan: ${5 - sessionOtp.attempts})` });
        }

        const [[customer]] = await pool.query('SELECT * FROM customers WHERE id = ?', [sessionOtp.customerId]);
        if (!customer) {
            delete req.session.portalOtp;
            return res.status(404).json({ success: false, message: 'Data pelanggan tidak ditemukan' });
        }

        await completePortalLogin(req, customer, 'OTP WhatsApp');
        res.json({ success: true, redirect: '/portal' });
    } catch (e) {
        console.error('[Portal Verify OTP] Error:', e);
        res.status(500).json({ success: false, message: 'Gagal memverifikasi OTP: ' + e.message });
    }
});

// GET /portal (Dashboard)
router.get('/', requirePortalAuth, async (req, res) => {
    try {
        const [[customer]] = await pool.query(`
            SELECT c.*, p.name as package_name, p.price as package_price
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
            WHERE c.id = ?`, [req.session.customerId]);

        if (!customer) {
            req.session.customerId = null;
            return res.redirect('/portal/login');
        }

        const [invoiceRows] = await pool.query('SELECT * FROM invoices WHERE customer_id = ? ORDER BY created_at DESC LIMIT 10', [req.session.customerId]);
        const invoices = invoiceRows;

        const [countRows] = await pool.query('SELECT COUNT(*) as unpaidCount FROM invoices WHERE customer_id = ? AND status = "unpaid"', [req.session.customerId]);
        const unpaidCount = countRows[0] ? countRows[0].unpaidCount : 0;

        const [totalRows] = await pool.query('SELECT COALESCE(SUM(amount),0) as unpaidTotal FROM invoices WHERE customer_id = ? AND status = "unpaid"', [req.session.customerId]);
        const unpaidTotal = totalRows[0] ? totalRows[0].unpaidTotal : 0;

        // Get payment gateway setting
        const [settingsRows] = await pool.query("SELECT setting_key, setting_value FROM settings");
        const settings = {};
        settingsRows.forEach(r => settings[r.setting_key] = r.setting_value);

        const paymentGateway = settings.payment_gateway || 'manual';
        const portalLoginMode = settings.portal_login_mode || 'password';
        const company = {
            company_name: settings.company_name || 'Dino-Net',
            company_phone: settings.company_phone || '',
            company_address: settings.company_address || '',
            bank_name: settings.bank_name || 'BANK BCA',
            bank_account: settings.bank_account || '1234567890',
            bank_holder: settings.bank_holder || settings.company_name || 'Dino-Net'
        };

        // Get active ads if the portal_ads plugin is active
        let activeAds = [];
        if (res.locals.plugins?.portal_ads?.is_active) {
            const [ads] = await pool.query("SELECT * FROM portal_ads WHERE is_active = 1 ORDER BY id DESC");
            activeAds = ads;
        }

        res.render('portal_dashboard', {
            user: req.session, customer, invoices, unpaidCount, unpaidTotal,
            paymentGateway, portalLoginMode, company, activeAds, csrfToken: generateCsrfToken(req)
        });
    } catch (err) {
        console.error("PORTAL ERROR:", err);
        res.status(500).send("Gagal memuat portal");
    }
});

// POST /portal/pay/:invoiceId — Create gateway payment
router.post('/pay/:invoiceId', requirePortalAuth, validateCsrfToken, async (req, res) => {
    try {
        const [[inv]] = await pool.query('SELECT * FROM invoices WHERE id = ? AND customer_id = ?', [req.params.invoiceId, req.session.customerId]);
        if (!inv) return res.json({ success: false, message: 'Invoice tidak ditemukan' });
        if (inv.status === 'paid') return res.json({ success: false, message: 'Invoice sudah lunas' });

        const [[customer]] = await pool.query('SELECT * FROM customers WHERE id = ?', [req.session.customerId]);
        const [settingsRows] = await pool.query("SELECT setting_value FROM settings WHERE setting_key = 'payment_gateway'");
        const gateway = settingsRows[0] ? settingsRows[0].setting_value : 'manual';

        // Validate amount
        const amount = parseInt(inv.amount);
        if (isNaN(amount) || amount <= 0) {
            return res.json({ success: false, message: 'Jumlah tagihan tidak valid' });
        }

        // Validate method
        const method = req.body.method || '';
        if (method && typeof method !== 'string') {
            return res.json({ success: false, message: 'Metode pembayaran tidak valid' });
        }

        const merchantRef = `INV-${inv.id}-${Date.now()}`;
        const host = req.get('host');
        const protocol = req.protocol;
        const returnUrl = `${protocol}://${host}/portal`;

        let result;
        if (gateway === 'tripay') {
            result = await tripay.createTransaction(pool, {
                method: method || 'QRIS',
                merchantRef,
                amount,
                customerName: customer.name,
                customerPhone: customer.phone || '',
                customerEmail: customer.email || 'customer@dino.net',
                callbackUrl: req.body.callbackUrl || `${protocol}://${host}/api/tripay/callback`,
                returnUrl
            });
        } else if (gateway === 'midtrans') {
            result = await midtrans.createTransaction(pool, {
                merchantRef,
                amount,
                customerName: customer.name,
                customerPhone: customer.phone || '',
                customerEmail: customer.email || 'customer@dino.net'
            });
        } else if (gateway === 'flip') {
            result = await flip.createTransaction(pool, {
                merchantRef,
                amount,
                customerName: customer.name,
                customerPhone: customer.phone || '',
                customerEmail: customer.email || 'customer@dino.net',
                returnUrl
            });
        } else if (gateway === 'xendit') {
            result = await xendit.createTransaction(pool, {
                merchantRef,
                amount,
                customerName: customer.name,
                customerPhone: customer.phone || '',
                customerEmail: customer.email || 'customer@dino.net',
                returnUrl
            });
        } else if (gateway === 'duitku') {
            result = await duitku.createTransaction(pool, {
                merchantRef,
                amount,
                customerName: customer.name,
                customerPhone: customer.phone || '',
                customerEmail: customer.email || 'customer@dino.net',
                callbackUrl: `${protocol}://${host}/api/duitku/callback`,
                returnUrl
            });
        } else {
            return res.json({ success: false, message: 'Metode pembayaran online tidak aktif' });
        }

        if (result && result.success) {
            res.json({ success: true, data: result.data });
        } else {
            res.json({ success: false, message: (result && result.message) || 'Gagal membuat pembayaran' });
        }
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /portal/change-password
router.post('/change-password', requirePortalAuth, validateCsrfToken, async (req, res) => {
    const { current_password, new_password } = req.body;

    try {
        const settings = await loadPortalSettings();
        if ((settings.portal_login_mode || 'password') !== 'password') {
            return res.json({ success: false, message: 'Fitur ganti password tidak aktif pada mode login saat ini' });
        }

        // Input validation
        if (!current_password || !new_password) {
            return res.json({ success: false, message: 'Password lama dan baru wajib diisi' });
        }
        if (new_password.length < 6) {
            return res.json({ success: false, message: 'Password baru minimal 6 karakter' });
        }

        const [[customer]] = await pool.query('SELECT * FROM customers WHERE id=?', [req.session.customerId]);

        let validPass = false;
        if (!customer.portal_password) {
            if (settings.portal_allow_default_pin === '0') {
                return res.json({ success: false, message: 'Password portal belum diatur. Hubungi admin.' });
            }
            const defaultPin = settings.portal_default_pin || '1234';
            validPass = String(current_password) === String(defaultPin);
        } else {
            validPass = await bcrypt.compare(current_password, customer.portal_password);
        }

        if (!validPass) return res.json({ success: false, message: 'Password lama salah' });

        const hashed = await bcrypt.hash(new_password, 10);
        await pool.query('UPDATE customers SET portal_password = ? WHERE id = ?', [hashed, req.session.customerId]);
        await logActivity(pool, 'customer', customer.id, customer.name, 'Change Password', req.ip, 'Customer changed portal password');
        res.json({ success: true, message: 'Password berhasil diperbarui' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /portal/update-profile
router.post('/update-profile', requirePortalAuth, validateCsrfToken, async (req, res) => {
    const { phone, email } = req.body;

    // Basic validation
    if (phone && !/^[0-9+\-\s]{8,15}$/.test(phone)) {
        return res.json({ success: false, message: 'Format nomor telepon tidak valid' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.json({ success: false, message: 'Format email tidak valid' });
    }

    try {
        await pool.query('UPDATE customers SET phone = ?, email = ? WHERE id = ?', [phone, email, req.session.customerId]);
        res.json({ success: true, message: 'Profil berhasil diperbarui' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /portal/ticket — Create trouble ticket
router.post('/ticket', requirePortalAuth, validateCsrfToken, async (req, res) => {
    const { title, description } = req.body;

    // Input validation
    if (!title || !description) {
        return res.json({ success: false, message: 'Judul dan deskripsi wajib diisi' });
    }
    if (title.length > 100 || description.length > 2000) {
        return res.json({ success: false, message: 'Judul maksimal 100 karakter, deskripsi maksimal 2000 karakter' });
    }

    try {
        await pool.query(
            'INSERT INTO trouble_tickets (customer_id, title, description, status, priority) VALUES (?, ?, ?, "open", "normal")',
            [req.session.customerId, title, description]
        );
        res.json({ success: true, message: 'Laporan berhasil dikirim, tim kami akan segera memprosesnya.' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// GET /portal/tickets — Fetch customer's own tickets
router.get('/tickets', requirePortalAuth, async (req, res) => {
    try {
        const [tickets] = await pool.query('SELECT * FROM trouble_tickets WHERE customer_id = ? ORDER BY created_at DESC', [req.session.customerId]);
        res.json({ success: true, tickets });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// GET /portal/wifi — Fetch SSID & Password from Built-in Dino-ACS or GenieACS
router.get('/wifi', requirePortalAuth, async (req, res) => {
    try {
        const [[customer]] = await pool.query('SELECT pppoe_username FROM customers WHERE id = ?', [req.session.customerId]);
        if (!customer || !customer.pppoe_username) return res.json({ success: false, message: 'PPPoE Username tidak ditemukan' });

        const { resolveAcsMode, getDeviceByPppoe, queueDeviceTask } = require('../helpers/dino_acs');
        const { mode: acsMode } = await resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            let dev = await getDeviceByPppoe(pool, customer.pppoe_username);
            if (!dev) return res.json({ success: false, message: 'ONT tidak terdeteksi online di ACS' });
            if (!dev.ssid) {
                await queueDeviceTask(pool, dev.id, 'refresh', {}, true, 2500);
                dev = await getDeviceByPppoe(pool, customer.pppoe_username);
            }
            return res.json({ success: true, ssid: (dev && dev.ssid) || '', password: (dev && dev.wifi_password) || '' });
        }

        const [settingsRows] = await pool.query("SELECT * FROM settings WHERE setting_key IN ('acs_url', 'acs_user', 'acs_pass', 'acs_path_pppoe')");
        const s = {}; settingsRows.forEach(r => s[r.setting_key] = r.setting_value);
        if (!s.acs_url) return res.json({ success: false, message: 'ACS belum dikonfigurasi' });

        const pppoePath = s.acs_path_pppoe || 'VirtualParameters.PPPoEUser';
        const config = { auth: s.acs_user ? { username: s.acs_user, password: s.acs_pass } : undefined, timeout: 15000 };

        // 1. Find device by PPPoE Username
        const findRes = await axios.get(`${s.acs_url}/devices`, {
            ...config,
            params: {
                query: JSON.stringify({ [pppoePath]: customer.pppoe_username }),
                projection: '_id,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey'
            }
        });

        const device = findRes.data ? findRes.data[0] : null;
        if (!device) return res.json({ success: false, message: 'ONT tidak terdeteksi online di ACS' });

        const getVal = (obj, path) => {
            const parts = path.split('.');
            let curr = obj;
            for (const p of parts) {
                curr = (curr && curr[p]) ? curr[p] : undefined;
            }
            return (curr && curr._value) ? curr._value : curr;
        };

        const ssid = getVal(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID');
        const pass = getVal(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey');

        res.json({ success: true, ssid: ssid || '', password: pass || '' });
    } catch (e) {
        res.json({ success: false, message: 'Gagal mengambil data WiFi: ' + e.message });
    }
});

// POST /portal/wifi — Update SSID & Password
router.post('/wifi', requirePortalAuth, validateCsrfToken, async (req, res) => {
    const { ssid, password } = req.body;

    // Input validation
    if (!ssid || ssid.length > 32) {
        return res.json({ success: false, message: 'SSID wajib diisi dan maksimal 32 karakter' });
    }
    if (password && (password.length < 8 || password.length > 63)) {
        return res.json({ success: false, message: 'Password WiFi minimal 8 karakter, maksimal 63 karakter' });
    }

    try {
        const [[customer]] = await pool.query('SELECT pppoe_username FROM customers WHERE id = ?', [req.session.customerId]);
        if (!customer || !customer.pppoe_username) return res.json({ success: false, message: 'PPPoE Username tidak ditemukan' });

        const { resolveAcsMode, getDeviceByPppoe, queueDeviceTask } = require('../helpers/dino_acs');
        const { mode: acsMode } = await resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const dev = await getDeviceByPppoe(pool, customer.pppoe_username);
            if (!dev) return res.json({ success: false, message: 'ONT tidak ditemukan di Built-in ACS' });
            const tRes = await queueDeviceTask(pool, dev.id, 'setWifi', { ssid, password: password || '', wlanIndex: 1 }, true, 3000);
            if (tRes.completed && !tRes.success) {
                return res.json({ success: false, message: 'Gagal update WiFi: ' + tRes.message });
            }
            return res.json({ success: true, message: 'Pengaturan WiFi sedang dikirim ke ONT. WiFi akan segera berubah.' });
        }

        const [settingsRows] = await pool.query("SELECT * FROM settings WHERE setting_key IN ('acs_url', 'acs_user', 'acs_pass', 'acs_path_pppoe')");
        const s = {}; settingsRows.forEach(r => s[r.setting_key] = r.setting_value);
        if (!s.acs_url) return res.json({ success: false, message: 'ACS belum dikonfigurasi' });

        const pppoePath = s.acs_path_pppoe || 'VirtualParameters.PPPoEUser';
        const config = { auth: s.acs_user ? { username: s.acs_user, password: s.acs_pass } : undefined, timeout: 5000 };

        // 1. Find device
        const findRes = await axios.get(`${s.acs_url}/devices`, {
            ...config,
            params: { query: JSON.stringify({ [pppoePath]: customer.pppoe_username }), projection: '_id' }
        });

        const device = findRes.data ? findRes.data[0] : null;
        if (!device) return res.json({ success: false, message: 'ONT tidak ditemukan' });

        // 2. Push a single task to update both SSID and Password
        const deviceId = encodeURIComponent(device._id);
        const task = {
            name: 'setParameterValues',
            parameterValues: [
                ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', ssid, 'xsd:string'],
                ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey', password || '', 'xsd:string']
            ]
        };

        await axios.post(`${s.acs_url}/devices/${deviceId}/tasks`, task, { ...config, params: { connection_request: '' } });

        res.json({ success: true, message: 'Pengaturan WiFi sedang dikirim ke ONT. WiFi akan segera berubah.' });
    } catch (e) {
        res.json({ success: false, message: 'Gagal update WiFi: ' + e.message });
    }
});

// GET /portal/payment-channels
router.get('/payment-channels', requirePortalAuth, async (req, res) => {
    try {
        const result = await tripay.getPaymentChannels(pool);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /portal/upload-proof/:invoiceId
router.post('/upload-proof/:invoiceId', requirePortalAuth, validateCsrfToken, upload.single('proof'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Tidak ada file bukti yang diunggah' });
        }

        // Validate file
        const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
        if (!allowedMimes.includes(req.file.mimetype)) {
            return res.status(400).json({ success: false, message: 'Tipe file tidak diperbolehkan' });
        }

        // Pastikan invoice milik customer ini
        const [[invoice]] = await pool.query('SELECT * FROM invoices WHERE id = ? AND customer_id = ?', [req.params.invoiceId, req.session.customerId]);
        if (!invoice) {
            return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
        }

        const proofUrl = '/uploads/proofs/' + req.file.filename;
        await pool.query('UPDATE invoices SET payment_proof = ? WHERE id = ?', [proofUrl, req.params.invoiceId]);

        // Kirim notifikasi Telegram ke Admin
        const [[customer]] = await pool.query('SELECT * FROM customers WHERE id = ?', [req.session.customerId]);
        if (customer) {
            notifyPaymentProofUploaded(pool, customer, invoice).catch(err => {
                console.error('Error sending Telegram notification for payment proof:', err.message);
            });
        }

        res.json({ success: true, message: 'Bukti pembayaran berhasil diunggah', proofUrl });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// GET /portal/logout
router.get('/logout', (req, res) => {
    req.session.customerId = null;
    req.session.customerName = null;
    res.redirect('/portal/login');
});

module.exports = router;