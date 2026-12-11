const express = require('express');
const router = express.Router();
const { sendWhatsApp, sendTelegram, sendTelegramPppoe } = require('../helpers/notification');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
let pool;

// Configure multer for uploads with strict validation
function createUploadStorage(subDir, allowedTypes, maxSize) {
    return multer.diskStorage({
        destination: (req, file, cb) => {
            const uploadDir = path.join(__dirname, '../public/uploads', subDir);
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }
            cb(null, uploadDir);
        },
        filename: (req, file, cb) => {
            const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
            const ext = path.extname(file.originalname).toLowerCase();
            cb(null, `${subDir}-${uniqueSuffix}${ext}`);
        }
    });
}

function createFileFilter(allowedMimes) {
    return (req, file, cb) => {
        if (allowedMimes.includes(file.mimetype)) {
            return cb(null, true);
        }
        cb(new Error(`Tipe file tidak diperbolehkan: ${file.mimetype}`));
    };
}

const uploadLogo = multer({
    storage: createUploadStorage('logos', ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml'], 2 * 1024 * 1024),
    fileFilter: createFileFilter(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']),
    limits: { fileSize: 2 * 1024 * 1024 }
});

const uploadQris = multer({
    storage: createUploadStorage('qris', ['image/jpeg', 'image/png', 'image/webp'], 2 * 1024 * 1024),
    fileFilter: createFileFilter(['image/jpeg', 'image/png', 'image/webp']),
    limits: { fileSize: 2 * 1024 * 1024 }
});

const uploadPwaIcon = multer({
    storage: createUploadStorage('pwa', ['image/png'], 512 * 1024),
    fileFilter: createFileFilter(['image/png']),
    limits: { fileSize: 512 * 1024 }
});

const uploadProof = multer({
    storage: createUploadStorage('proofs', ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'], 3 * 1024 * 1024),
    fileFilter: createFileFilter(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']),
    limits: { fileSize: 3 * 1024 * 1024 }
});

router.setPool = (dbPool) => { pool = dbPool; };

router.get('/', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM settings');
        const settings = {};
        rows.forEach(s => settings[s.setting_key] = s.setting_value);
        res.render('settings', { user: req.session, settings, currentPage: 'settings' });
    } catch (err) {
        res.status(500).send("Database error: " + err.message);
    }
});

router.get('/whatsapp-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const { getStatus, initWhatsApp } = require('../helpers/whatsapp');
    const st = getStatus();
    if (req.query.auto === '1' && st.status === 'DISCONNECTED' && !st.qr) {
        initWhatsApp(pool).catch(e => console.error('[WA-AUTO-INIT] Error:', e.message));
        return res.json({ ...st, status: st.hasSession ? 'RECONNECTING' : 'INITIALIZING' });
    }
    res.json(st);
});

router.post('/whatsapp-restart', async (req, res) => {
    const { restartWhatsApp } = require('../helpers/whatsapp');
    restartWhatsApp(pool).catch(e => console.error('[WA-RESTART] Error:', e.message));
    res.json({ success: true, message: 'Menghubungkan ulang WhatsApp...' });
});

router.post('/whatsapp-logout', async (req, res) => {
    const { logoutWhatsApp } = require('../helpers/whatsapp');
    logoutWhatsApp(pool).catch(e => console.error('[WA-LOGOUT] Error:', e.message));
    res.json({ success: true, message: 'Sesi WhatsApp berhasil dihapus. Silakan scan QR baru.' });
});

router.post('/api/save', async (req, res) => {
    try {
        const entries = req.body;
        for (const [key, value] of Object.entries(entries)) {
            await pool.query(
                'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
                [key, value, value]
            );
        }
        // Invalidate in-memory settings cache so next request loads fresh data
        if (req.app.locals.invalidateSettingsCache) {
            req.app.locals.invalidateSettingsCache();
        }
        if (entries.wa_provider === 'local') {
            const { initWhatsApp } = require('../helpers/whatsapp');
            initWhatsApp(pool).catch(e => console.error('[WA-INIT-SAVE] Error:', e.message));
        }
        if ('acs_mode' in entries || 'acs_cwmp_port' in entries || 'acs_url' in entries) {
            const { startBuiltinAcs } = require('../helpers/dino_acs');
            await startBuiltinAcs(pool).catch(e => console.error('[Dino-ACS SAVE] Error:', e.message));
        }
        res.json({ success: true, message: 'Pengaturan berhasil disimpan' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/upload-logo', uploadLogo.single('logo'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Tidak ada file yang diunggah' });
        }
        const logoUrl = '/uploads/logos/' + req.file.filename;
        // Simpan ke database settings
        await pool.query(
            'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
            ['customer_portal_logo', logoUrl, logoUrl]
        );
        res.json({ success: true, message: 'Logo berhasil diunggah', logoUrl });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/clear-logo', async (req, res) => {
    try {
        await pool.query(
            'DELETE FROM settings WHERE setting_key = ?',
            ['customer_portal_logo']
        );
        res.json({ success: true, message: 'Logo berhasil dihapus' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/upload-qris', uploadQris.single('qris'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Tidak ada file yang diunggah' });
        }
        const qrisUrl = '/uploads/qris/' + req.file.filename;
        // Simpan ke database settings
        await pool.query(
            'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
            ['manual_payment_qris', qrisUrl, qrisUrl]
        );
        res.json({ success: true, message: 'QRIS berhasil diunggah', qrisUrl });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/clear-qris', async (req, res) => {
    try {
        await pool.query(
            'DELETE FROM settings WHERE setting_key = ?',
            ['manual_payment_qris']
        );
        res.json({ success: true, message: 'QRIS berhasil dihapus' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/upload-pwa-icon', uploadPwaIcon.single('pwa_icon'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Tidak ada file yang diunggah' });
        }
        const iconUrl = '/uploads/pwa/' + req.file.filename;
        await pool.query(
            'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
            ['pwa_icon_url', iconUrl, iconUrl]
        );
        res.json({ success: true, message: 'Ikon PWA berhasil diunggah', iconUrl });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// PWA Manifest generation with atomic write to prevent race conditions
router.post('/api/generate-pwa', async (req, res) => {
    try {
        const { pwa_app_name, pwa_short_name, pwa_theme_color, pwa_app_url } = req.body;

        // Validate inputs
        if (!pwa_app_name || !pwa_short_name || !pwa_theme_color) {
            return res.status(400).json({ success: false, message: 'Parameter wajib: pwa_app_name, pwa_short_name, pwa_theme_color' });
        }

        // Sanitize inputs
        const safeAppName = pwa_app_name.replace(/[<>'"&]/g, '').slice(0, 50);
        const safeShortName = pwa_short_name.replace(/[<>'"&]/g, '').slice(0, 12);
        const safeThemeColor = pwa_theme_color.replace(/[^#0-9a-fA-F]/g, '').slice(0, 7);
        const safeAppUrl = pwa_app_url ? pwa_app_url.replace(/[<>'"&]/g, '').slice(0, 200) : '/portal';

        // Save to DB
        const entries = {
            pwa_app_name: safeAppName,
            pwa_short_name: safeShortName,
            pwa_theme_color: safeThemeColor,
            pwa_app_url: safeAppUrl
        };
        for (const [key, value] of Object.entries(entries)) {
            await pool.query(
                'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
                [key, value, value]
            );
        }

        // Get Icon
        const [iconRow] = await pool.query('SELECT setting_value FROM settings WHERE setting_key = "pwa_icon_url"');
        const iconUrl = iconRow.length > 0 ? iconRow[0].setting_value : '/img/logo.png';

        // Generate manifest.json
        const manifest = {
            name: safeAppName,
            short_name: safeShortName,
            start_url: safeAppUrl,
            display: "standalone",
            background_color: safeThemeColor,
            theme_color: safeThemeColor,
            icons: [
                {
                    src: iconUrl,
                    sizes: "192x192",
                    type: "image/png"
                },
                {
                    src: iconUrl,
                    sizes: "512x512",
                    type: "image/png"
                }
            ]
        };

        const publicDir = path.join(__dirname, '../public');
        if (!fs.existsSync(publicDir)) {
            fs.mkdirSync(publicDir, { recursive: true });
        }

        const manifestPath = path.join(publicDir, 'manifest.json');
        const tempPath = manifestPath + '.tmp.' + crypto.randomBytes(8).toString('hex');

        // Atomic write: write to temp file then rename
        fs.writeFileSync(tempPath, JSON.stringify(manifest, null, 2));
        fs.renameSync(tempPath, manifestPath);

        res.json({ success: true, message: 'PWA Manifest berhasil digenerate' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.get('/api/download-android-source', async (req, res) => {
    try {
        const { app_name, url, color } = req.query;
        if (!app_name || !url) return res.status(400).send('Missing app_name or url');

        // Sanitize inputs to prevent injection
        const safeAppName = app_name.replace(/[^a-zA-Z0-9\s\-_]/g, '').slice(0, 50);
        const safeUrl = url.replace(/[<>'"&]/g, '').slice(0, 200);
        const safeColor = color ? color.replace(/[^#0-9a-fA-F]/g, '').slice(0, 7) : '#3B82F6';

        const archiverModule = await import('archiver');
        res.attachment('Android_Source_Code.zip');
        const archive = new archiverModule.ZipArchive({ zlib: { level: 9 } });

        archive.on('error', function(err) {
            throw err;
        });

        archive.pipe(res);

        // Generate minimal Android project structure
        const safeName = safeAppName.replace(/[^a-zA-Z0-9]/g, '');
        const packageName = 'com.dinobill.' + safeName.toLowerCase();
        const packagePath = 'com/dinobill/' + safeName.toLowerCase();

        archive.append(`
buildscript {
    repositories { google(); mavenCentral() }
    dependencies { classpath 'com.android.tools.build:gradle:8.1.0' }
}
allprojects {
    repositories { google(); mavenCentral() }
}
        `.trim(), { name: 'build.gradle' });

        archive.append(`
pluginManagement {
    repositories { gradlePluginPortal(); google(); mavenCentral() }
}
rootProject.name = "${safeAppName}"
include ':app'
        `.trim(), { name: 'settings.gradle' });

        archive.append(`
plugins {
    id 'com.android.application'
}
android {
    namespace '${packageName}'
    compileSdk 34
    defaultConfig {
        applicationId "${packageName}"
        minSdk 24
        targetSdk 34
        versionCode 1
        versionName "1.0"
    }
    buildTypes {
        release {
            minifyEnabled false
            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'
        }
    }
}
        `.trim(), { name: 'app/build.gradle' });

        archive.append(`
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${packageName}">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:supportsRtl="true"
        android:theme="@style/Theme.AppCompat.Light.NoActionBar">
        <activity android:name=".MainActivity" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
        `.trim(), { name: 'app/src/main/AndroidManifest.xml' });

        archive.append(`
package ${packageName};

import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.appcompat.app.AppCompatActivity;

public class MainActivity extends AppCompatActivity {
    private WebView webView;
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        setContentView(webView);

        WebSettings webSettings = webView.getSettings();
        webSettings.setJavaScriptEnabled(true);
        webSettings.setDomStorageEnabled(true);

        webView.setWebViewClient(new WebViewClient());
        webView.loadUrl("${safeUrl}");
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
        `.trim(), { name: `app/src/main/java/${packagePath}/MainActivity.java` });

        archive.append(`
<resources>
    <string name="app_name">${safeAppName}</string>
</resources>
        `.trim(), { name: 'app/src/main/res/values/strings.xml' });

        archive.finalize();
    } catch (e) {
        console.error(e);
        if (!res.headersSent) res.status(500).send(e.message);
    }
});

router.post('/api/test-wa', async (req, res) => {
    const { phone, message } = req.body;
    try {
        const result = await sendWhatsApp(pool, phone, message || 'Test dari Dino-Bill ✅');
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/test-telegram', async (req, res) => {
    const { message } = req.body;
    try {
        const result = await sendTelegram(pool, message || '✅ Test Telegram umum dari Dino-Bill');
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/test-telegram-pppoe', async (req, res) => {
    const { message } = req.body;
    try {
        const result = await sendTelegramPppoe(
            pool,
            message || '✅ Test Bot Telegram PPPoE dari Dino-Bill'
        );
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/test-pppoe-monitor', async (req, res) => {
    try {
        const { runPppoeMonitor } = require('../helpers/pppoe_monitor');
        const result = await runPppoeMonitor(pool);
        if (result.skipped) {
            const reasons = {
                disabled: 'Monitor PPPoE nonaktif. Aktifkan di tab Telegram.',
                pppoe_telegram_not_configured: 'Isi Bot Token dan Chat ID khusus PPPoE (bot kedua) terlebih dahulu.',
                no_routers: 'Tidak ada router MikroTik aktif.'
            };
            return res.json({ success: false, message: reasons[result.reason] || 'Monitor dilewati.' });
        }
        res.json({
            success: true,
            message: `Monitor selesai. ${result.checked} pelanggan dicek, ${result.notified} notifikasi dikirim (hanya jika status berubah).`
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

router.post('/api/test-acs', async (req, res) => {
    const { url, mode } = req.body;
    try {
        if (mode === 'builtin' || (!url && !mode)) {
            const { getAcsRuntimeStatus } = require('../helpers/dino_acs');
            const st = getAcsRuntimeStatus();
            const [[cnt]] = await pool.query('SELECT COUNT(*) as total FROM acs_devices');
            if (st.running) {
                return res.json({ success: true, message: `Built-in Dino-ACS aktif di port CWMP ${st.port} (${cnt ? cnt.total : 0} ONT terdaftar).` });
            }
            return res.json({ success: false, message: `Built-in Dino-ACS belum aktif pada port ${st.port}. Simpan pengaturan untuk memulai.` });
        }
        const axios = require('axios');
        const response = await axios.get(`${url}/devices`, { timeout: 10000 });
        res.json({ success: true, message: `Berhasil! Terhubung ke GenieACS. HTTP ${response.status}` });
    } catch (e) {
        res.json({ success: false, message: `Gagal terhubung ke ACS: ${e.message}` });
    }
});


router.post('/api/test-tripay', async (req, res) => {
    try {
        const tripay = require('../helpers/tripay');
        const channels = await tripay.getPaymentChannels(pool);
        if (channels.success) {
            const names = channels.data.slice(0, 5).map(c => c.name).join(', ');
            res.json({ success: true, message: `Berhasil! ${channels.data.length} channel tersedia: ${names}...`, channels: channels.data });
        } else {
            res.json({ success: false, message: channels.message });
        }
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// GET - List users
router.get('/api/users', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT id, username, role, telegram_id, created_at FROM users ORDER BY created_at DESC');
        res.json({ success: true, data: rows });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Add user
router.post('/api/users', async (req, res) => {
    const { username, password, role, telegram_id } = req.body;

    // Validate inputs
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Username dan password wajib diisi' });
    }
    if (username.length < 3 || username.length > 30) {
        return res.status(400).json({ success: false, message: 'Username 3-30 karakter' });
    }
    if (password.length < 8) {
        return res.status(400).json({ success: false, message: 'Password minimal 8 karakter' });
    }
    if (!['admin', 'technician', 'sales'].includes(role)) {
        return res.status(400).json({ success: false, message: 'Role tidak valid' });
    }

    try {
        const bcrypt = require('bcryptjs');
        const hashed = await bcrypt.hash(password, 10);
        await pool.query('INSERT INTO users (username, password, role, telegram_id) VALUES (?, ?, ?, ?)', [username, hashed, role || 'admin', telegram_id || null]);
        res.json({ success: true, message: 'User berhasil ditambahkan' });
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ success: false, message: 'Username sudah digunakan' });
        }
        res.status(500).json({ success: false, message: e.message });
    }
});

// DELETE - Remove user
router.delete('/api/users/:id', async (req, res) => {
    try {
        if (req.params.id == req.session.userId) {
            return res.status(400).json({ success: false, message: 'Tidak bisa menghapus diri sendiri' });
        }

        const [userCheck] = await pool.query('SELECT username FROM users WHERE id = ?', [req.params.id]);
        if (userCheck.length > 0 && userCheck[0].username === 'admin') {
            return res.status(400).json({ success: false, message: 'Akun admin utama tidak boleh dihapus' });
        }

        await pool.query('DELETE FROM users WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'User berhasil dihapus' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

module.exports = router;