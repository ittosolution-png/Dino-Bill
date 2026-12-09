const nodeCrypto = require('crypto');
if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    try {
        globalThis.crypto = nodeCrypto.webcrypto || nodeCrypto;
    } catch (e) {
        console.error('[WA-LOCAL] Crypto polyfill error:', e.message);
    }
}

let _baileysCache = null;
async function loadBaileys() {
    if (_baileysCache) return _baileysCache;
    let mod;
    try {
        mod = require('@whiskeysockets/baileys');
    } catch (err) {
        if (err && (err.code === 'ERR_REQUIRE_ESM' || /ES Module/i.test(err.message || ''))) {
            mod = await import('@whiskeysockets/baileys');
        } else {
            throw err;
        }
    }
    const makeWASocket = mod.default?.default || mod.default || mod.makeWASocket;
    _baileysCache = { ...mod, makeWASocket };
    return _baileysCache;
}
const waitMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const axios = require('axios');
const pino = require('pino');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');

const AUTH_DIR = path.join(__dirname, '..', '.baileys_auth');

let sock = null;
let qrData = null;
let connectionStatus = 'DISCONNECTED'; // DISCONNECTED, INITIALIZING, WAITING_QR, READY, RECONNECTING
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_DELAY = 30000;
let cachedVersion = null;
let lastUser = null;
let lastError = null;
let isInitializing = false;
let initMutex = Promise.resolve(); // Mutex to prevent concurrent initWhatsApp calls

/**
 * Check if a valid session exists in .baileys_auth
 */
function hasSession() {
    try {
        if (!fs.existsSync(AUTH_DIR)) return false;
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (!fs.existsSync(credsPath)) return false;
        const stat = fs.statSync(credsPath);
        return stat.size > 50;
    } catch (e) {
        return false;
    }
}

/**
 * Fetch latest WhatsApp Web version directly from web.whatsapp.com/sw.js (preferred),
 * falling back to Baileys GitHub manifest and tested static version.
 */
async function getBaileysVersion() {
    if (cachedVersion) return cachedVersion;
    const fallbackVersion = [2, 3000, 1043857760];

    try {
        const baileys = await loadBaileys();
        if (typeof baileys.requestWaWebVersion === 'function') {
            const webRes = await Promise.race([
                baileys.requestWaWebVersion(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
            ]);
            if (webRes && Array.isArray(webRes.version)) {
                cachedVersion = webRes.version;
                console.log('[WA-LOCAL] Using Baileys requestWaWebVersion:', cachedVersion);
                return cachedVersion;
            }
        }
    } catch (e) {}

    try {
        const swRes = await axios.get('https://web.whatsapp.com/sw.js', {
            responseType: 'text',
            timeout: 5000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
            }
        });
        const match = String(swRes.data || '').match(/\\?"client_revision\\?":\s*(\d+)/);
        if (match && match[1]) {
            cachedVersion = [2, 3000, Number(match[1])];
            console.log('[WA-LOCAL] Using live WA Web version:', cachedVersion);
            return cachedVersion;
        }
    } catch (e) {
        console.log('[WA-LOCAL] Live WA Web version fetch failed, trying Baileys manifest:', e.message);
    }

    try {
        const { fetchLatestBaileysVersion } = await loadBaileys();
        const vRes = await Promise.race([
            fetchLatestBaileysVersion(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
        ]);
        if (vRes && vRes.version) {
            cachedVersion = vRes.version;
            return cachedVersion;
        }
    } catch (e) {
        console.log('[WA-LOCAL] Could not fetch Baileys version, using fallback:', fallbackVersion);
    }

    return fallbackVersion;
}

/**
 * Safely tear down existing socket and clean up event listeners
 */
async function cleanSocket() {
    if (sock) {
        try {
            console.log('[WA-LOCAL] Closing existing socket connection...');
            sock.ev.removeAllListeners('connection.update');
            sock.ev.removeAllListeners('creds.update');
            sock.ev.removeAllListeners('messages.upsert');
            sock.end(undefined);
        } catch (e) {}
        sock = null;
        await waitMs(500); // Give OS socket a moment to release
    }
}

/**
 * Schedule reconnection with backoff
 */
function scheduleReconnect(pool, delayMs) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    connectionStatus = 'RECONNECTING';
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        initWhatsApp(pool).catch(e => console.error('[WA-LOCAL] Reconnect error:', e.message));
    }, delayMs);
}

/**
 * Initialize WhatsApp Baileys Client
 * Uses a mutex to prevent concurrent initialization calls
 */
async function initWhatsApp(pool) {
    // Use mutex to serialize initWhatsApp calls
    const currentInit = initMutex.then(async () => {
        if (isInitializing) {
            console.log('[WA-LOCAL] Connection setup already in progress, skipping duplicate call.');
            return;
        }
        isInitializing = true;

        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        try {
            await cleanSocket();

            console.log('[WA-LOCAL] Initializing local WhatsApp client (Baileys)...');
            lastError = null;
            connectionStatus = hasSession() ? 'RECONNECTING' : 'INITIALIZING';

            if (!fs.existsSync(AUTH_DIR)) {
                fs.mkdirSync(AUTH_DIR, { recursive: true });
            }

            const { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = await loadBaileys();
            const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
            const version = await getBaileysVersion();

            sock = makeWASocket({
                version,
                auth: state,
                printQRInTerminal: false,
                logger: pino({ level: 'silent' }),
                browser: Browsers.ubuntu('Chrome'),
                connectTimeoutMs: 30000,
                qrTimeout: 60000,
                defaultQueryTimeoutMs: 60000,
                keepAliveIntervalMs: 25000,
                syncFullHistory: false,
                shouldSyncHistoryMessage: () => false,
                maxMsgRetryCount: 3,
                markOnlineOnConnect: true,
                getMessage: async () => ({ conversation: '' })
            });

            sock.ev.on('creds.update', async () => {
                try {
                    await saveCreds();
                } catch (err) {
                    console.error('[WA-LOCAL] Error saving credentials:', err.message);
                }
            });

            sock.ev.on('connection.update', async (update) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    console.log('[WA-LOCAL] QR RECEIVED! Generating DataURL...');
                    try {
                        qrData = await qrcode.toDataURL(qr);
                        connectionStatus = 'WAITING_QR';
                        lastError = null;
                        reconnectAttempts = 0;
                        console.log('[WA-LOCAL] QR DataURL ready.');
                    } catch (err) {
                        lastError = 'QR render error: ' + err.message;
                        console.error('[WA-LOCAL] QR DataURL Error:', err.message);
                    }
                }

                if (connection === 'close') {
                    const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
                    const errMessage = lastDisconnect?.error?.message || lastDisconnect?.error || 'Unknown';
                    console.log(`[WA-LOCAL] Connection closed. Status: ${statusCode || 'none'} (${errMessage})`);

                    const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
                    const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
                    const isConnectionReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

                    // 1. Explicitly logged out by user from WhatsApp app or revoked by WhatsApp server
                    // Only clear credentials on CONFIRMED logout (statusCode 401 or DisconnectReason.loggedOut)
                    if (isLoggedOut) {
                        console.log('[WA-LOCAL] Logged out by server/user. Clearing credentials folder...');
                        connectionStatus = 'DISCONNECTED';
                        qrData = null;
                        lastUser = null;
                        reconnectAttempts = 0;
                        try {
                            if (fs.existsSync(AUTH_DIR)) {
                                fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                            }
                        } catch (e) {}
                        return;
                    }

                    // 2. Connection replaced (another active socket)
                    if (isConnectionReplaced) {
                        console.log('[WA-LOCAL] Connection replaced by another session. Will not reconnect immediately.');
                        connectionStatus = 'DISCONNECTED';
                        return;
                    }

                    // 3. Status 515: pairing restart required (occurs right after QR scan)
                    if (isRestartRequired) {
                        console.log('[WA-LOCAL] QR scanned! Restarting connection to finalize session...');
                        qrData = null;
                        lastError = null;
                        reconnectAttempts = 0;
                        scheduleReconnect(pool, 1000);
                        return;
                    }

                    // 4. Any other disconnect (network glitch, socket timeout, 428, 503, 408)
                    // If a session exists, AUTOMATICALLY RECONNECT with backoff!
                    // IMPORTANT: Only delete auth dir on explicit logout (401/loggedOut), NOT on network errors
                    if (hasSession()) {
                        reconnectAttempts++;
                        lastError = `Terputus (${statusCode || errMessage})`;
                        const delayMs = Math.min(3000 * Math.pow(1.5, Math.min(reconnectAttempts - 1, 6)), MAX_RECONNECT_DELAY);
                        console.log(`[WA-LOCAL] Session disconnected. Auto-reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempts})...`);
                        scheduleReconnect(pool, delayMs);
                        return;
                    }

                    // 5. No saved session: if failed before generating QR (e.g. 405 outdated version / handshake failure),
                    // refresh version and retry up to 3 times; otherwise stop gracefully and surface error/timeout.
                    if (!qrData && reconnectAttempts < 3) {
                        reconnectAttempts++;
                        if (statusCode === 405 || /outdated|connection failure/i.test(String(errMessage))) {
                            cachedVersion = null;
                        }
                        lastError = `Gagal membuat QR (${statusCode || errMessage}), mencoba ulang...`;
                        console.log(`[WA-LOCAL] Handshake failed before QR (status=${statusCode}). Retrying (${reconnectAttempts}/3)...`);
                        scheduleReconnect(pool, 2000);
                        return;
                    }

                    console.log('[WA-LOCAL] Client disconnected/idle (no active session). Stopping to save CPU.');
                    lastError = qrData ? 'QR kedaluwarsa (belum di-scan). Klik Hubungkan Ulang untuk membuat QR baru.' : `Gagal terhubung ke WhatsApp Web (${statusCode || errMessage})`;
                    connectionStatus = 'DISCONNECTED';
                    qrData = null;

                } else if (connection === 'connecting') {
                    if (!qrData && connectionStatus !== 'READY') {
                        connectionStatus = hasSession() ? 'RECONNECTING' : 'INITIALIZING';
                    }
                } else if (connection === 'open') {
                    console.log('[WA-LOCAL] CLIENT IS READY AND CONNECTED! ✅');
                    connectionStatus = 'READY';
                    qrData = null;
                    lastError = null;
                    reconnectAttempts = 0;
                    if (sock?.user) {
                        const rawId = sock.user.id ? sock.user.id.split(':')[0] : '';
                        lastUser = {
                            id: rawId,
                            name: sock.user.name || sock.user.notify || rawId
                        };
                        console.log(`[WA-LOCAL] Connected account: ${lastUser.name} (+${lastUser.id})`);
                    }
                }
            });
        } catch (err) {
            console.error('[WA-LOCAL] Init Exception:', err.message);
            lastError = 'Init error: ' + err.message;
            connectionStatus = 'DISCONNECTED';
        } finally {
            isInitializing = false;
        }
    });

    // Update mutex to wait for this initialization to complete without propagating rejections
    initMutex = currentInit.catch(() => {});
    return currentInit;
}

/**
 * Reconnect WhatsApp WITHOUT deleting session credentials
 */
async function restartWhatsApp(pool) {
    console.log('[WA-LOCAL] Manual reconnect triggered. Preserving credentials & re-establishing connection...');
    reconnectAttempts = 0;
    cachedVersion = null;
    lastError = null;
    qrData = null;
    return await initWhatsApp(pool);
}

/**
 * Explicit logout & wipe credentials to allow pairing with a new WhatsApp number
 */
async function logoutWhatsApp(pool) {
    console.log('[WA-LOCAL] Manual logout requested. Clearing credentials & resetting session...');
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    connectionStatus = 'DISCONNECTED';
    qrData = null;
    lastUser = null;
    lastError = null;
    cachedVersion = null;
    reconnectAttempts = 0;

    await cleanSocket();

    try {
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
    } catch (e) {
        console.error('[WA-LOCAL] Error removing auth dir:', e.message);
    }

    // Re-initialize to generate a fresh QR code
    return await initWhatsApp(pool);
}

/**
 * Normalize Indonesian WhatsApp phone number digits (08xx / 8xx / 6208xx -> 628xx)
 */
function formatWhatsAppNumber(phone) {
    let formatted = String(phone || '').replace(/\D/g, '');
    if (!formatted) return '';
    if (formatted.startsWith('620')) formatted = '62' + formatted.slice(3);
    else if (formatted.startsWith('0')) formatted = '62' + formatted.slice(1);
    else if (formatted.startsWith('8')) formatted = '62' + formatted;
    return formatted;
}

function withTimeout(promise, ms, label) {
    let timerId;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timerId = setTimeout(() => reject(new Error(label)), ms);
        })
    ]).finally(() => {
        if (timerId) clearTimeout(timerId);
    });
}

/**
 * Send local WhatsApp message via active socket
 */
async function sendLocalWhatsApp(phone, message) {
    // If socket is reconnecting, give it up to 3 seconds grace period before failing
    if (connectionStatus !== 'READY' || !sock) {
        if (connectionStatus === 'RECONNECTING' || connectionStatus === 'INITIALIZING') {
            for (let i = 0; i < 6; i++) {
                await waitMs(500);
                if (connectionStatus === 'READY' && sock) break;
            }
        }
        if (connectionStatus !== 'READY' || !sock) {
            return { success: false, message: `WhatsApp tidak terhubung (status: ${connectionStatus})` };
        }
    }

    const formatted = formatWhatsAppNumber(phone);
    if (!formatted) {
        return { success: false, message: 'Nomor WhatsApp tidak valid' };
    }

    const defaultJid = `${formatted}@s.whatsapp.net`;
    let targetJid = defaultJid;
    let altLidJid = null;

    // Resolve registered JID / LID via onWhatsApp if supported
    if (typeof sock.onWhatsApp === 'function') {
        try {
            const checkRes = await withTimeout(
                sock.onWhatsApp('+' + formatted),
                8000,
                'Timeout memeriksa nomor WhatsApp'
            );
            const info = Array.isArray(checkRes) ? checkRes[0] : null;
            if (info) {
                if (info.exists === false) {
                    return { success: false, message: `Nomor ${phone} tidak terdaftar di WhatsApp` };
                }
                if (info.jid) targetJid = info.jid;
                if (info.lid) altLidJid = info.lid;
            }
        } catch (checkErr) {
            console.warn('[WA-LOCAL] onWhatsApp lookup skipped:', checkErr.message);
        }
    }

    // Check Baileys 7 lidMapping store as optional alternate JID
    if (!altLidJid && sock.signalRepository?.lidMapping?.getLIDForPN) {
        try {
            const mapped = await sock.signalRepository.lidMapping.getLIDForPN(formatted);
            if (mapped) altLidJid = mapped.includes('@') ? mapped : `${mapped}@lid`;
        } catch (e) {}
    }

    const attemptSend = async (jid) => {
        return await withTimeout(
            sock.sendMessage(jid, { text: message }),
            15000,
            'Timeout mengirim pesan WhatsApp (15 detik)'
        );
    };

    try {
        await attemptSend(targetJid);
        return { success: true };
    } catch (e) {
        const errMsg = e?.message || 'Unknown error';
        console.error(`[WA-LOCAL] Error sending message to ${targetJid}:`, {
            message: errMsg,
            statusCode: e?.output?.statusCode || e?.data,
            stack: e?.stack
        });

        // If bad-request on PN JID and LID is safely supported, try sending via LID
        const canUseLid = Boolean(altLidJid && altLidJid !== targetJid && sock.authState?.creds?.me?.lid);
        if (/bad-request/i.test(errMsg) && canUseLid) {
            try {
                console.log(`[WA-LOCAL] Retrying send via LID ${altLidJid}...`);
                await attemptSend(altLidJid);
                return { success: true };
            } catch (lidErr) {
                console.error(`[WA-LOCAL] LID retry failed (${altLidJid}):`, lidErr.message);
            }
        }

        // Fallback: retry bypassing stale userDevicesCache via generateWAMessage + relayMessage
        if (/bad-request/i.test(errMsg) && typeof sock.relayMessage === 'function') {
            try {
                const baileys = await loadBaileys();
                if (typeof baileys.generateWAMessage === 'function' && sock.user?.id) {
                    const fullMsg = await baileys.generateWAMessage(targetJid, { text: message }, {
                        userJid: sock.user.id
                    });
                    await withTimeout(
                        sock.relayMessage(targetJid, fullMsg.message, {
                            messageId: fullMsg.key.id,
                            useUserDevicesCache: false
                        }),
                        15000,
                        'Timeout mengirim pesan WhatsApp (15 detik)'
                    );
                    return { success: true };
                }
            } catch (relayErr) {
                console.error('[WA-LOCAL] Fresh-device relay retry failed:', relayErr.message);
            }
        }

        if (/bad-request/i.test(errMsg)) {
            return {
                success: false,
                message: 'bad-request — Sesi WA atau library Baileys perlu diperbarui. Jalankan "npm install" di server lalu klik Putus Sesi & scan ulang QR di Pengaturan → WhatsApp.'
            };
        }
        return { success: false, message: errMsg };
    }
}

/**
 * Get current WhatsApp status
 */
function getStatus() {
    return { 
        status: connectionStatus, 
        qr: qrData,
        hasSession: hasSession(),
        user: lastUser,
        lastError
    };
}

module.exports = {
    initWhatsApp,
    restartWhatsApp,
    logoutWhatsApp,
    sendLocalWhatsApp,
    getStatus
};
