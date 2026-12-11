const express = require('express');
const router = express.Router();
const axios = require('axios');
const dinoAcs = require('../helpers/dino_acs');

let pool;
router.setPool = (dbPool) => { pool = dbPool; };

// Helper to get ACS settings
async function getACSSettings() {
    const [rows] = await pool.query(
        "SELECT * FROM settings WHERE setting_key IN ('acs_mode', 'acs_url', 'acs_user', 'acs_pass', 'acs_vparams', 'acs_path_pppoe', 'acs_path_ip', 'acs_cwmp_port', 'acs_cwmp_user', 'acs_cwmp_pass', 'acs_cr_user', 'acs_cr_pass')"
    );
    const s = {};
    rows.forEach(r => s[r.setting_key] = r.setting_value);
    return s;
}

function getAxiosConfig(s) {
    return {
        timeout: 15000,
        auth: s.acs_user ? { username: s.acs_user, password: s.acs_pass } : undefined
    };
}

// GET /acs
router.get('/', async (req, res) => {
    try {
        const s = await getACSSettings();
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        const vParams = s.acs_vparams ? s.acs_vparams.split(/\r?\n/).filter(p => p.trim()) : [];

        if (acsMode === 'builtin') {
            await dinoAcs.ensureAcsTables(pool);
            const runtime = dinoAcs.getAcsRuntimeStatus();
            const devices = await dinoAcs.listDevices(pool);
            const [customers] = await pool.query(
                "SELECT id, name, pppoe_username, pppoe_password FROM customers WHERE pppoe_username IS NOT NULL AND pppoe_username != '' ORDER BY name ASC"
            );
            const hostHeader = req.get('host') || 'IP_SERVER';
            const serverIp = hostHeader.split(':')[0];
            const cwmpPort = parseInt(s.acs_cwmp_port, 10) || runtime.port || 7547;

            return res.render('acs', {
                user: req.session,
                acsMode: 'builtin',
                devices,
                customers,
                acsOnline: runtime.running,
                acsUrl: `http://${serverIp}:${cwmpPort}`,
                cwmpPort,
                vParams: ['OpticalPower', 'Temperature', 'SSID'],
                currentPage: 'acs'
            });
        }

        // External GenieACS Mode
        let devices = [];
        let acsOnline = false;
        if (s.acs_url) {
            try {
                let projection = '_id,_lastInform,_deviceId._Manufacturer,_deviceId._ProductClass,_deviceId._SerialNumber';
                const commonPaths = [
                    s.acs_path_pppoe || 'VirtualParameters.PPPoEUser',
                    s.acs_path_ip || 'VirtualParameters.IPAddress',
                    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Username',
                    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress'
                ];
                projection += ',' + [...new Set(commonPaths)].join(',');
                if (vParams.length > 0) projection += ',' + vParams.join(',');

                const response = await axios.get(`${s.acs_url}/devices`, {
                    ...getAxiosConfig(s),
                    params: { projection }
                });
                acsOnline = true;
                if (Array.isArray(response.data)) {
                    devices = response.data.map(d => {
                        const getVal = (path) => {
                            if (!path) return null;
                            const parts = path.split('.');
                            let val = d;
                            for (const part of parts) val = (val && val[part]) ? val[part] : undefined;
                            return (val && typeof val === 'object' && '_value' in val) ? val._value : val;
                        };
                        const device = {
                            id: d._id,
                            sn: (d._deviceId && d._deviceId._SerialNumber) ? d._deviceId._SerialNumber : d._id,
                            manufacturer: (d._deviceId && d._deviceId._Manufacturer) ? d._deviceId._Manufacturer : 'Unknown',
                            product_class: (d._deviceId && d._deviceId._ProductClass) ? d._deviceId._ProductClass : 'ONT',
                            last_inform: d._lastInform || null,
                            isOnline: d._lastInform ? (Date.now() - new Date(d._lastInform).getTime() < 300000) : false,
                            pppoe_user: getVal(s.acs_path_pppoe) || getVal('VirtualParameters.PPPoEUser') || getVal('InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Username') || '-',
                            ip_address: getVal(s.acs_path_ip) || getVal('VirtualParameters.IPAddress') || getVal('InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress') || '-',
                            wanConnections: [],
                            vparams: {}
                        };
                        vParams.forEach(p => { device.vparams[p] = getVal(p); });
                        return device;
                    });
                }
            } catch (err) {
                console.error('ACS API unreachable:', err.message);
            }
        }

        res.render('acs', {
            user: req.session,
            acsMode: 'external',
            devices,
            customers: [],
            acsOnline,
            acsUrl: s.acs_url || '',
            cwmpPort: 7547,
            vParams,
            currentPage: 'acs'
        });
    } catch (err) {
        console.error(err);
        res.render('acs', {
            user: req.session,
            acsMode: 'builtin',
            devices: [],
            customers: [],
            acsOnline: false,
            acsUrl: '',
            cwmpPort: 7547,
            vParams: [],
            currentPage: 'acs'
        });
    }
});

// GET /acs/api/device/:deviceId — Detailed device info, WAN connections & recent tasks (Built-in)
router.get('/api/device/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode !== 'builtin') {
            return res.json({ success: false, message: 'Detail built-in hanya tersedia pada mode Built-in Dino-ACS' });
        }
        const [[dev]] = await pool.query('SELECT * FROM acs_devices WHERE id = ?', [deviceId]);
        if (!dev) return res.status(404).json({ success: false, message: 'ONT tidak ditemukan' });

        let wanConnections = [];
        try { wanConnections = dev.wan_connections_json ? JSON.parse(dev.wan_connections_json) : []; } catch (_) {}

        const [tasks] = await pool.query(
            'SELECT id, task_type, status, result_message, created_at, completed_at FROM acs_tasks WHERE device_id = ? ORDER BY id DESC LIMIT 12',
            [deviceId]
        );

        res.json({
            success: true,
            device: {
                id: dev.id,
                sn: dev.serial_number || dev.id,
                oui: dev.oui,
                manufacturer: dev.manufacturer,
                product_class: dev.product_class,
                software_version: dev.software_version,
                hardware_version: dev.hardware_version,
                connection_request_url: dev.connection_request_url,
                pppoe_username: dev.pppoe_username,
                wan_ip: dev.wan_ip,
                rx_power: dev.rx_power,
                temperature: dev.temperature,
                ssid: dev.ssid,
                wifi_password: dev.wifi_password,
                uptime: dev.uptime,
                inform_interval: dev.inform_interval,
                last_boot_event: dev.last_boot_event,
                last_inform: dev.last_inform,
                isOnline: dev.last_inform ? (Date.now() - new Date(dev.last_inform).getTime() < 600000) : false,
                wanConnections
            },
            tasks
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /acs/api/reboot/:deviceId
router.post('/api/reboot/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'reboot', {}, true, 3000);
            return res.json({ success: out.success, message: out.message });
        }

        const s = await getACSSettings();
        if (!s.acs_url) return res.json({ success: false, message: 'ACS URL belum dikonfigurasi' });
        await axios.post(`${s.acs_url}/devices/${encodeURIComponent(deviceId)}/tasks`, { name: 'reboot' }, { ...getAxiosConfig(s), params: { connection_request: '' } });
        res.json({ success: true, message: `Perintah reboot dikirim ke ${deviceId}` });
    } catch (e) {
        const errorData = (e.response && e.response.data) ? e.response.data : e.message;
        res.json({ success: false, message: `Gagal: ${errorData}` });
    }
});

// POST /acs/api/refresh/:deviceId — Summon / Refresh parameters
router.post('/api/refresh/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'refresh', {}, true, 4500);
            return res.json({ success: out.success, message: out.message, completed: out.completed });
        }

        const s = await getACSSettings();
        if (!s.acs_url) return res.json({ success: false, message: 'ACS URL belum dikonfigurasi' });
        await axios.post(`${s.acs_url}/devices/${encodeURIComponent(deviceId)}/tasks`, { name: 'refreshObject', objectName: '' }, { ...getAxiosConfig(s), params: { connection_request: '' } });
        res.json({ success: true, message: `Refresh parameter dikirim ke ${deviceId}` });
    } catch (e) {
        const errorData = (e.response && e.response.data) ? e.response.data : e.message;
        res.json({ success: false, message: `Gagal: ${errorData}` });
    }
});

// POST /acs/api/factory-reset/:deviceId
router.post('/api/factory-reset/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'factoryReset', {}, true, 3000);
            return res.json({ success: out.success, message: out.message });
        }

        const s = await getACSSettings();
        if (!s.acs_url) return res.json({ success: false, message: 'ACS URL belum dikonfigurasi' });
        await axios.post(`${s.acs_url}/devices/${encodeURIComponent(deviceId)}/tasks`, { name: 'factoryReset' }, { ...getAxiosConfig(s), params: { connection_request: '' } });
        res.json({ success: true, message: `Factory reset dikirim ke ${deviceId}` });
    } catch (e) {
        const errorData = (e.response && e.response.data) ? e.response.data : e.message;
        res.json({ success: false, message: `Gagal: ${errorData}` });
    }
});

// POST /acs/api/wan/add/:deviceId — Add new WAN connection (PPPoE / DHCP / Static / Bridge)
router.post('/api/wan/add/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode !== 'builtin') {
            return res.json({ success: false, message: 'Fitur Add WAN hanya tersedia di Mode Built-in Dino-ACS' });
        }

        const {
            mode = 'pppoe',
            name = '',
            vlanId = '',
            serviceList = 'INTERNET',
            username = '',
            password = '',
            natEnabled = true,
            enable = true,
            lanInterface = '',
            externalIp = '',
            subnetMask = '',
            gateway = '',
            dnsServers = '',
            existingWcdIdx = ''
        } = req.body;

        if (mode === 'pppoe' && !username) {
            return res.json({ success: false, message: 'Username PPPoE wajib diisi' });
        }

        const payload = {
            mode,
            name: name || (vlanId ? `${serviceList}_${mode.toUpperCase()}_VID${vlanId}` : `${serviceList}_${mode.toUpperCase()}`),
            vlanId: vlanId ? String(vlanId).trim() : '',
            serviceList: serviceList || 'INTERNET',
            username: username.trim(),
            password,
            natEnabled: natEnabled === true || natEnabled === 'true' || natEnabled === '1',
            enable: enable !== false && enable !== 'false' && enable !== '0',
            lanInterface: lanInterface ? String(lanInterface).trim() : '',
            externalIp: externalIp.trim(),
            subnetMask: subnetMask.trim(),
            gateway: gateway.trim(),
            dnsServers: dnsServers.trim(),
            existingWcdIdx: existingWcdIdx ? String(existingWcdIdx).trim() : ''
        };

        const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'addWan', payload, true, 5000);
        res.json({ success: out.success, message: out.message, completed: out.completed });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /acs/api/wan/edit/:deviceId — Edit existing WAN connection
router.post('/api/wan/edit/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode !== 'builtin') {
            return res.json({ success: false, message: 'Fitur Edit WAN hanya tersedia di Mode Built-in Dino-ACS' });
        }
        const { wcdPath, wanPath, mode = 'pppoe', name, vlanId, serviceList, username, password, natEnabled, enable, lanInterface } = req.body;
        if (!wanPath || !wcdPath) return res.json({ success: false, message: 'Path WAN tidak valid' });

        const payload = {
            wcdPath,
            wanPath,
            mode,
            name,
            vlanId: vlanId !== undefined ? String(vlanId).trim() : undefined,
            serviceList,
            username,
            password,
            natEnabled: natEnabled === true || natEnabled === 'true' || natEnabled === '1',
            enable: enable !== false && enable !== 'false' && enable !== '0',
            lanInterface
        };
        const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'editWan', payload, true, 4500);
        res.json({ success: out.success, message: out.message, completed: out.completed });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /acs/api/wan/delete/:deviceId — Delete WAN connection
router.post('/api/wan/delete/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode !== 'builtin') {
            return res.json({ success: false, message: 'Fitur Hapus WAN hanya tersedia di Mode Built-in Dino-ACS' });
        }
        const { wanPath, wcdPath, deleteContainer = true } = req.body;
        if (!wanPath) return res.json({ success: false, message: 'Path WAN tidak valid' });

        const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'deleteWan', { wanPath, wcdPath, deleteContainer: Boolean(deleteContainer) }, true, 4500);
        res.json({ success: out.success, message: out.message, completed: out.completed });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /acs/api/wifi/:deviceId — Update WiFi SSID & Password
router.post('/api/wifi/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { ssid, password, wlanIndex = 1 } = req.body;
        if (!ssid || ssid.length > 32) return res.json({ success: false, message: 'SSID wajib diisi (maks 32 karakter)' });
        if (password && (password.length < 8 || password.length > 63)) {
            return res.json({ success: false, message: 'Password WiFi minimal 8 karakter, maksimal 63 karakter' });
        }

        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'setWifi', { ssid, password: password || '', wlanIndex: Number(wlanIndex) || 1 }, true, 4500);
            return res.json({ success: out.success, message: out.message, completed: out.completed });
        }

        const s = await getACSSettings();
        if (!s.acs_url) return res.json({ success: false, message: 'ACS URL belum dikonfigurasi' });
        await axios.post(`${s.acs_url}/devices/${encodeURIComponent(deviceId)}/tasks`, {
            name: 'setParameterValues',
            parameterValues: [
                [`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${Number(wlanIndex) || 1}.SSID`, ssid, 'xsd:string'],
                [`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${Number(wlanIndex) || 1}.PreSharedKey.1.PreSharedKey`, password || '', 'xsd:string']
            ]
        }, { ...getAxiosConfig(s), params: { connection_request: '' } });
        res.json({ success: true, message: 'Pengaturan WiFi dikirim ke GenieACS' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /acs/api/custom-set/:deviceId — Set Periodic Inform Interval or custom TR-069 parameter
router.post('/api/custom-set/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode !== 'builtin') {
            return res.json({ success: false, message: 'Hanya tersedia pada mode Built-in Dino-ACS' });
        }

        const { informInterval, entries } = req.body;
        const setEntries = [];
        if (informInterval && parseInt(informInterval, 10) >= 30) {
            setEntries.push([
                'InternetGatewayDevice.ManagementServer.PeriodicInformEnable',
                true,
                'xsd:boolean'
            ]);
            setEntries.push([
                'InternetGatewayDevice.ManagementServer.PeriodicInformInterval',
                parseInt(informInterval, 10),
                'xsd:unsignedInt'
            ]);
        }
        if (Array.isArray(entries)) {
            for (const item of entries) {
                if (item && item.path) {
                    setEntries.push([item.path.trim(), item.value ?? '', item.type || 'xsd:string']);
                }
            }
        }
        if (setEntries.length === 0) {
            return res.json({ success: false, message: 'Tidak ada parameter yang dikirim' });
        }

        const out = await dinoAcs.queueDeviceTask(pool, deviceId, 'setValues', { entries: setEntries }, true, 4000);
        res.json({ success: out.success, message: out.message, completed: out.completed });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// DELETE /acs/api/device/:deviceId — Delete device from ACS
router.delete('/api/device/:deviceId', async (req, res) => {
    try {
        const deviceId = decodeURIComponent(req.params.deviceId);
        const { mode: acsMode } = await dinoAcs.resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            await pool.query('DELETE FROM acs_tasks WHERE device_id = ?', [deviceId]);
            await pool.query('DELETE FROM acs_devices WHERE id = ?', [deviceId]);
            return res.json({ success: true, message: `Device ${deviceId} dihapus dari Built-in ACS` });
        }

        const s = await getACSSettings();
        if (!s.acs_url) return res.json({ success: false, message: 'ACS URL belum dikonfigurasi' });
        await axios.delete(`${s.acs_url}/devices/${encodeURIComponent(deviceId)}`, getAxiosConfig(s));
        res.json({ success: true, message: `Device ${deviceId} dihapus dari ACS` });
    } catch (e) {
        const errorData = (e.response && e.response.data) ? e.response.data : e.message;
        res.json({ success: false, message: `Gagal: ${errorData}` });
    }
});

module.exports = router;
