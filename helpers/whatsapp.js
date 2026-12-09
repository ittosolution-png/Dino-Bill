const nodeCrypto = require('crypto');
if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    try {
        globalThis.crypto = nodeCrypto.webcrypto || nodeCrypto;
    } catch (e) {
        console.error('[WA-LOCAL] Crypto polyfill error:', e.message);
    }
}

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers,
    delay
} = require('@whiskeysockets/baileys');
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
        const swRes = await axios.get('https://web.whatsapp.com/sw.js', {
            responseType: 'text',
            timeout: 5000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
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
        await delay(500); // Give OS socket a moment to release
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
 * Send local WhatsApp message via active socket
 */
async function sendLocalWhatsApp(phone, message) {
    // If socket is reconnecting, give it up to 3 seconds grace period before failing
    if (connectionStatus !== 'READY' || !sock) {
        if (connectionStatus === 'RECONNECTING' || connectionStatus === 'INITIALIZING') {
            for (let i = 0; i < 6; i++) {
                await delay(500);
                if (connectionStatus === 'READY' && sock) break;
            }
        }
        if (connectionStatus !== 'READY' || !sock) {
            return { success: false, message: `WhatsApp tidak terhubung (status: ${connectionStatus})` };
        }
    }
    try {
        let formatted = String(phone || '').replace(/\D/g, '');
        if (!formatted) {
            return { success: false, message: 'Nomor WhatsApp tidak valid' };
        }
        if (formatted.startsWith('0')) formatted = '62' + formatted.slice(1);
        const chatId = formatted + '@s.whatsapp.net';
        let timerId;
        await Promise.race([
            sock.sendMessage(chatId, { text: message }),
            new Promise((_, reject) => {
                timerId = setTimeout(() => reject(new Error('Timeout mengirim pesan WhatsApp (15 detik)')), 15000);
            })
        ]).finally(() => {
            if (timerId) clearTimeout(timerId);
        });
        return { success: true };
    } catch (e) {
        console.error('[WA-LOCAL] Error sending message:', e);
        return { success: false, message: e.message };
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
