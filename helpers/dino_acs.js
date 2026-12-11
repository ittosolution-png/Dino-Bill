const http = require('http');
const crypto = require('crypto');

let cwmpServer = null;
let cwmpPool = null;
let cwmpRunningPort = null;

// Ephemeral in-memory CWMP session store (by cookie ID and keep-alive socket key)
const activeSessions = new Map();

function escapeXml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function decodeXml(str) {
    if (!str) return '';
    return str
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function getTagText(xml, tagName) {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'i');
    const m = re.exec(xml);
    return m ? decodeXml(m[1].trim()) : '';
}

function getAllBlocks(xml, tagName) {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'gi');
    const list = [];
    let m;
    while ((m = re.exec(xml)) !== null) {
        list.push(m[1]);
    }
    return list;
}

function detectCwmpUrn(xml) {
    const m = /urn:dslforum-org:cwmp-\d+-\d+/i.exec(xml || '');
    return m ? m[0] : 'urn:dslforum-org:cwmp-1-0';
}

function detectRpcName(xml) {
    const body = getTagText(xml, 'Body') || xml;
    const m = /<(?:[a-zA-Z0-9_-]+:)?(Inform|GetParameterValuesResponse|SetParameterValuesResponse|AddObjectResponse|DeleteObjectResponse|GetParameterNamesResponse|RebootResponse|FactoryResetResponse|TransferComplete|Fault)\b/i.exec(body);
    return m ? m[1] : null;
}

function parseParameterValueList(xml) {
    const params = {};
    const structs = getAllBlocks(xml, 'ParameterValueStruct');
    for (const st of structs) {
        const name = getTagText(st, 'Name');
        const value = getTagText(st, 'Value');
        if (name) params[name] = value;
    }
    return params;
}

function parseParameterInfoList(xml) {
    const list = [];
    const structs = getAllBlocks(xml, 'ParameterInfoStruct');
    for (const st of structs) {
        const name = getTagText(st, 'Name');
        const writableRaw = getTagText(st, 'Writable');
        if (name) {
            list.push({ name, writable: writableRaw === '1' || writableRaw.toLowerCase() === 'true' });
        }
    }
    return list;
}

function convertRawRxToDbm(val) {
    if (val === null || val === undefined || val === '') return null;
    const s = String(val).trim();
    if (!s || s === 'N/A' || s === '-') return null;
    const num = Number(s.replace(/dBm/i, '').trim());
    if (!Number.isFinite(num)) return null;
    if (num >= -45 && num <= 5) return num.toFixed(2);
    if (num < -100 && num >= -4500) return (num / 100).toFixed(2);
    if (num > 5 && num < 50000) {
        // 0.1 uW unit (e.g. 125 => 0.0125 mW => -19.03 dBm)
        const mw = num / 10000;
        if (mw > 0) return (10 * Math.log10(mw)).toFixed(2);
    }
    return null;
}

function wrapSoap(cwmpId, cwmpUrn, bodyXml) {
    const idHeader = cwmpId
        ? `<SOAP-ENV:Header><cwmp:ID SOAP-ENV:mustUnderstand="1">${escapeXml(cwmpId)}</cwmp:ID></SOAP-ENV:Header>`
        : '<SOAP-ENV:Header/>';
    return `<?xml version="1.0" encoding="UTF-8"?>` +
        `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" ` +
        `xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" ` +
        `xmlns:xsd="http://www.w3.org/2001/XMLSchema" ` +
        `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
        `xmlns:cwmp="${escapeXml(cwmpUrn || 'urn:dslforum-org:cwmp-1-0')}">` +
        idHeader +
        `<SOAP-ENV:Body>${bodyXml}</SOAP-ENV:Body>` +
        `</SOAP-ENV:Envelope>`;
}

function buildInformResponse(cwmpId, cwmpUrn) {
    return wrapSoap(cwmpId, cwmpUrn, `<cwmp:InformResponse><MaxEnvelopes>1</MaxEnvelopes></cwmp:InformResponse>`);
}

function buildGetParameterValues(cwmpId, cwmpUrn, names) {
    const items = names.map(n => `<string>${escapeXml(n)}</string>`).join('');
    return wrapSoap(cwmpId, cwmpUrn,
        `<cwmp:GetParameterValues><ParameterNames SOAP-ENC:arrayType="xsd:string[${names.length}]">${items}</ParameterNames></cwmp:GetParameterValues>`
    );
}

function buildGetParameterNames(cwmpId, cwmpUrn, path, nextLevel = true) {
    return wrapSoap(cwmpId, cwmpUrn,
        `<cwmp:GetParameterNames><ParameterPath>${escapeXml(path)}</ParameterPath><NextLevel>${nextLevel ? '1' : '0'}</NextLevel></cwmp:GetParameterNames>`
    );
}

function buildSetParameterValues(cwmpId, cwmpUrn, entries, paramKey = 'dinoacs') {
    const structs = entries.map(([name, val, type]) => {
        const xsdType = type || 'xsd:string';
        let strVal = val === null || val === undefined ? '' : String(val);
        if (xsdType === 'xsd:boolean') {
            strVal = (val === true || val === 1 || strVal === '1' || strVal.toLowerCase() === 'true') ? '1' : '0';
        }
        return `<ParameterValueStruct><Name>${escapeXml(name)}</Name><Value xsi:type="${escapeXml(xsdType)}">${escapeXml(strVal)}</Value></ParameterValueStruct>`;
    }).join('');
    return wrapSoap(cwmpId, cwmpUrn,
        `<cwmp:SetParameterValues><ParameterList SOAP-ENC:arrayType="cwmp:ParameterValueStruct[${entries.length}]">${structs}</ParameterList><ParameterKey>${escapeXml(paramKey)}</ParameterKey></cwmp:SetParameterValues>`
    );
}

function buildAddObject(cwmpId, cwmpUrn, objectName, paramKey = 'dinoacs_add') {
    return wrapSoap(cwmpId, cwmpUrn,
        `<cwmp:AddObject><ObjectName>${escapeXml(objectName)}</ObjectName><ParameterKey>${escapeXml(paramKey)}</ParameterKey></cwmp:AddObject>`
    );
}

function buildDeleteObject(cwmpId, cwmpUrn, objectName, paramKey = 'dinoacs_del') {
    return wrapSoap(cwmpId, cwmpUrn,
        `<cwmp:DeleteObject><ObjectName>${escapeXml(objectName)}</ObjectName><ParameterKey>${escapeXml(paramKey)}</ParameterKey></cwmp:DeleteObject>`
    );
}

function buildReboot(cwmpId, cwmpUrn) {
    return wrapSoap(cwmpId, cwmpUrn, `<cwmp:Reboot><CommandKey>dino_reboot</CommandKey></cwmp:Reboot>`);
}

function buildFactoryReset(cwmpId, cwmpUrn) {
    return wrapSoap(cwmpId, cwmpUrn, `<cwmp:FactoryReset/>`);
}

/**
 * Initialize lightweight MySQL tables for Built-in Dino-ACS.
 */
async function ensureAcsTables(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS acs_devices (
            id VARCHAR(191) PRIMARY KEY,
            oui VARCHAR(32) DEFAULT '',
            product_class VARCHAR(100) DEFAULT '',
            serial_number VARCHAR(100) DEFAULT '',
            manufacturer VARCHAR(100) DEFAULT '',
            software_version VARCHAR(120) DEFAULT '',
            hardware_version VARCHAR(120) DEFAULT '',
            connection_request_url VARCHAR(255) DEFAULT '',
            connection_request_user VARCHAR(100) DEFAULT '',
            connection_request_pass VARCHAR(100) DEFAULT '',
            pppoe_username VARCHAR(120) DEFAULT '',
            wan_ip VARCHAR(64) DEFAULT '',
            rx_power VARCHAR(32) DEFAULT '',
            temperature VARCHAR(32) DEFAULT '',
            ssid VARCHAR(100) DEFAULT '',
            wifi_password VARCHAR(100) DEFAULT '',
            uptime INT DEFAULT 0,
            inform_interval INT DEFAULT 300,
            last_boot_event VARCHAR(120) DEFAULT '',
            wan_connections_json LONGTEXT,
            params_json LONGTEXT,
            last_inform DATETIME NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_acs_pppoe (pppoe_username),
            INDEX idx_acs_inform (last_inform)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS acs_tasks (
            id INT AUTO_INCREMENT PRIMARY KEY,
            device_id VARCHAR(191) NOT NULL,
            task_type VARCHAR(40) NOT NULL,
            payload_json TEXT,
            status VARCHAR(20) DEFAULT 'pending',
            result_message TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            completed_at TIMESTAMP NULL,
            INDEX idx_acs_tasks_dev (device_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
}

function parseWanConnections(params) {
    const map = new Map();
    const rxPath = /^(?:InternetGatewayDevice|Device)\.WANDevice\.(\d+)\.WANConnectionDevice\.(\d+)\.(WANPPPConnection|WANIPConnection)\.(\d+)\.(.+)$/;
    const linkRx = /^(?:InternetGatewayDevice|Device)\.WANDevice\.(\d+)\.WANConnectionDevice\.(\d+)\.(X_CT-COM_WANGponLinkConfig|X_CT-COM_WANEponLinkConfig|WANGponLinkConfig|WANEponLinkConfig|WANEthernetLinkConfig|X_ZTE-COM_WANEponLinkConfig|X_ZTE-COM_WANGponLinkConfig|X_HW_VLAN)\.(.+)$/i;

    const linkMeta = {};
    for (const [k, v] of Object.entries(params || {})) {
        const lm = linkRx.exec(k);
        if (lm) {
            const wcdKey = `${lm[1]}.${lm[2]}`;
            if (!linkMeta[wcdKey]) linkMeta[wcdKey] = { linkObj: lm[3], raw: {} };
            linkMeta[wcdKey].raw[lm[4]] = v;
            if (/vlanid|vlan_id|vlanmark/i.test(lm[4]) && Number(v) > 0 && Number(v) < 4096) {
                linkMeta[wcdKey].vlan = String(v);
            }
        }
    }

    for (const [k, v] of Object.entries(params || {})) {
        const m = rxPath.exec(k);
        if (!m) continue;
        const [, wd, wcd, connObj, idx, field] = m;
        const key = `${wd}.${wcd}.${connObj}.${idx}`;
        if (!map.has(key)) {
            const basePath = `${k.split('.WANDevice.')[0]}.WANDevice.${wd}.WANConnectionDevice.${wcd}.${connObj}.${idx}`;
            const wcdPath = `${k.split('.WANDevice.')[0]}.WANDevice.${wd}.WANConnectionDevice.${wcd}`;
            map.set(key, {
                key,
                path: basePath,
                wcdPath,
                wcdIdx: wcd,
                wanIdx: idx,
                protoType: connObj === 'WANPPPConnection' ? 'PPPoE' : 'IPoE',
                name: '',
                enable: false,
                connectionType: '',
                addressingType: '',
                serviceList: '',
                username: '',
                password: '',
                externalIp: '',
                subnetMask: '',
                gateway: '',
                dnsServers: '',
                status: '',
                natEnabled: false,
                vlanId: '',
                lanInterface: ''
            });
        }
        const entry = map.get(key);
        const fLower = field.toLowerCase();
        if (fLower === 'name') entry.name = v;
        else if (fLower === 'enable') entry.enable = (v === '1' || v.toLowerCase() === 'true');
        else if (fLower === 'connectiontype') entry.connectionType = v;
        else if (fLower === 'addressingtype') entry.addressingType = v;
        else if (fLower === 'username') entry.username = v;
        else if (fLower === 'password') entry.password = v;
        else if (fLower === 'externalipaddress') entry.externalIp = v;
        else if (fLower === 'subnetmask') entry.subnetMask = v;
        else if (fLower === 'defaultgateway') entry.gateway = v;
        else if (fLower === 'dnsservers') entry.dnsServers = v;
        else if (fLower === 'connectionstatus') entry.status = v;
        else if (fLower === 'natenabled') entry.natEnabled = (v === '1' || v.toLowerCase() === 'true');
        else if (/servicelist/i.test(field)) entry.serviceList = v;
        else if (/laninterface|bindinterface/i.test(field)) entry.lanInterface = v;
        else if (/vlanid|vlan_id/i.test(field) && Number(v) > 0 && Number(v) < 4096) entry.vlanId = String(v);
    }

    const list = [];
    for (const entry of map.values()) {
        const wcdKey = `1.${entry.wcdIdx}`;
        if (!entry.vlanId && linkMeta[wcdKey] && linkMeta[wcdKey].vlan) {
            entry.vlanId = linkMeta[wcdKey].vlan;
        }
        if (/bridge/i.test(entry.connectionType)) {
            entry.modeLabel = 'Bridge';
        } else if (entry.protoType === 'PPPoE') {
            entry.modeLabel = 'PPPoE';
        } else if (entry.addressingType === 'Static') {
            entry.modeLabel = 'Static IP';
        } else {
            entry.modeLabel = 'DHCP / IPoE';
        }
        list.push(entry);
    }
    list.sort((a, b) => Number(a.wcdIdx) - Number(b.wcdIdx) || Number(a.wanIdx) - Number(b.wanIdx));
    return list;
}

function extractSummaryFromParams(mergedParams, currentDevice = {}) {
    const getAny = (patterns) => {
        for (const p of patterns) {
            for (const [k, v] of Object.entries(mergedParams)) {
                if (typeof p === 'string' ? k === p : p.test(k)) {
                    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
                }
            }
        }
        return '';
    };

    const wanList = parseWanConnections(mergedParams);
    const internetWan = wanList.find(w => w.username) ||
        wanList.find(w => /internet/i.test(w.serviceList || w.name) && w.externalIp && w.externalIp !== '0.0.0.0') ||
        wanList.find(w => w.externalIp && w.externalIp !== '0.0.0.0') ||
        wanList[0];

    const pppoeUser = (internetWan && internetWan.username) ||
        getAny([/\.WANPPPConnection\.\d+\.Username$/i, /\.WANIPConnection\.\d+\.Username$/i]) ||
        currentDevice.pppoe_username || '';

    const wanIp = (internetWan && internetWan.externalIp && internetWan.externalIp !== '0.0.0.0' ? internetWan.externalIp : '') ||
        getAny([/\.ExternalIPAddress$/i]) ||
        currentDevice.wan_ip || '';

    let rxRaw = getAny([
        /RXPower$/i,
        /OpticalPower$/i,
        /TransceiverReceivePower$/i,
        /\.Optical\.Interface\.\d+\.RxPower$/i
    ]);
    const rxDbm = convertRawRxToDbm(rxRaw) || currentDevice.rx_power || '';

    let tempRaw = getAny([/TransceiverTemperature$/i, /Optical.*Temperature$/i, /\.Temperature$/i]);
    if (tempRaw && Number(tempRaw) > 200) tempRaw = (Number(tempRaw) / 256).toFixed(1);

    const ssid = getAny([
        /WLANConfiguration\.1\.SSID$/i,
        /WiFi\.SSID\.1\.SSID$/i,
        /WLANConfiguration\.\d+\.SSID$/i
    ]) || currentDevice.ssid || '';

    const wifiPass = getAny([
        /WLANConfiguration\.1\.PreSharedKey\.1\.KeyPassphrase$/i,
        /WLANConfiguration\.1\.PreSharedKey\.1\.PreSharedKey$/i,
        /WLANConfiguration\.1\.KeyPassphrase$/i,
        /WiFi\.AccessPoint\.1\.Security\.KeyPassphrase$/i
    ]) || currentDevice.wifi_password || '';

    const crUrl = getAny([/\.ManagementServer\.ConnectionRequestURL$/i]) || currentDevice.connection_request_url || '';
    const crUser = getAny([/\.ManagementServer\.ConnectionRequestUsername$/i]) || currentDevice.connection_request_user || '';
    const crPass = getAny([/\.ManagementServer\.ConnectionRequestPassword$/i]) || currentDevice.connection_request_pass || '';
    const swVer = getAny([/\.DeviceInfo\.SoftwareVersion$/i]) || currentDevice.software_version || '';
    const hwVer = getAny([/\.DeviceInfo\.HardwareVersion$/i]) || currentDevice.hardware_version || '';
    const uptimeStr = getAny([/\.DeviceInfo\.UpTime$/i]);
    const intervalStr = getAny([/\.ManagementServer\.PeriodicInformInterval$/i]);

    return {
        wanList,
        pppoe_username: pppoeUser,
        wan_ip: wanIp,
        rx_power: rxDbm,
        temperature: tempRaw || currentDevice.temperature || '',
        ssid,
        wifi_password: wifiPass,
        connection_request_url: crUrl,
        connection_request_user: crUser,
        connection_request_pass: crPass,
        software_version: swVer,
        hardware_version: hwVer,
        uptime: uptimeStr ? (parseInt(uptimeStr, 10) || 0) : (currentDevice.uptime || 0),
        inform_interval: intervalStr ? (parseInt(intervalStr, 10) || 300) : (currentDevice.inform_interval || 300)
    };
}

async function mergeDeviceParams(pool, deviceId, newParams) {
    const [[dev]] = await pool.query('SELECT * FROM acs_devices WHERE id = ?', [deviceId]);
    if (!dev) return;

    let existing = {};
    try {
        existing = dev.params_json ? JSON.parse(dev.params_json) : {};
    } catch (_) { existing = {}; }

    const merged = { ...existing, ...newParams };
    const summary = extractSummaryFromParams(merged, dev);

    await pool.query(
        `UPDATE acs_devices SET
            software_version = ?, hardware_version = ?,
            connection_request_url = ?, connection_request_user = ?, connection_request_pass = ?,
            pppoe_username = ?, wan_ip = ?, rx_power = ?, temperature = ?,
            ssid = ?, wifi_password = ?, uptime = ?, inform_interval = ?,
            wan_connections_json = ?, params_json = ?, updated_at = NOW()
         WHERE id = ?`,
        [
            summary.software_version, summary.hardware_version,
            summary.connection_request_url, summary.connection_request_user, summary.connection_request_pass,
            summary.pppoe_username, summary.wan_ip, summary.rx_power, summary.temperature,
            summary.ssid, summary.wifi_password, summary.uptime, summary.inform_interval,
            JSON.stringify(summary.wanList), JSON.stringify(merged), deviceId
        ]
    );
}

/**
 * Determine which optional/vendor-specific TR-069 parameter names exist for WAN / LinkConfig / WiFi.
 */
function buildWanSetEntries(knownNames, wanBasePath, wcdPath, cfg) {
    const nameSet = new Set(knownNames || []);
    const hasExact = (p) => nameSet.has(p);
    const findSuffix = (regex) => {
        for (const n of nameSet) {
            if (regex.test(n)) return n;
        }
        return null;
    };

    const entries = [];
    const enablePath = `${wanBasePath}.Enable`;
    const isBridge = cfg.mode === 'bridge';
    const isPppoe = cfg.mode === 'pppoe';
    const connTypePath = `${wanBasePath}.ConnectionType`;

    if (nameSet.size === 0 || hasExact(enablePath)) {
        entries.push([enablePath, cfg.enable !== false, 'xsd:boolean']);
    }

    const namePath = `${wanBasePath}.Name`;
    if (cfg.name && (nameSet.size === 0 || hasExact(namePath))) {
        entries.push([namePath, cfg.name, 'xsd:string']);
    }

    if (nameSet.size === 0 || hasExact(connTypePath)) {
        const connType = isBridge
            ? (wanBasePath.includes('WANPPPConnection') ? 'PPPoE_Bridged' : 'IP_Bridged')
            : 'IP_Routed';
        entries.push([connTypePath, connType, 'xsd:string']);
    }

    if (!isBridge && isPppoe) {
        if (cfg.username !== undefined && (nameSet.size === 0 || hasExact(`${wanBasePath}.Username`))) {
            entries.push([`${wanBasePath}.Username`, cfg.username, 'xsd:string']);
        }
        if (cfg.password !== undefined && (nameSet.size === 0 || hasExact(`${wanBasePath}.Password`))) {
            entries.push([`${wanBasePath}.Password`, cfg.password, 'xsd:string']);
        }
    } else if (!isBridge && !isPppoe) {
        const addrPath = `${wanBasePath}.AddressingType`;
        if (nameSet.size === 0 || hasExact(addrPath)) {
            entries.push([addrPath, cfg.mode === 'static' ? 'Static' : 'DHCP', 'xsd:string']);
        }
        if (cfg.mode === 'static') {
            if (cfg.externalIp && (nameSet.size === 0 || hasExact(`${wanBasePath}.ExternalIPAddress`))) {
                entries.push([`${wanBasePath}.ExternalIPAddress`, cfg.externalIp, 'xsd:string']);
            }
            if (cfg.subnetMask && (nameSet.size === 0 || hasExact(`${wanBasePath}.SubnetMask`))) {
                entries.push([`${wanBasePath}.SubnetMask`, cfg.subnetMask, 'xsd:string']);
            }
            if (cfg.gateway && (nameSet.size === 0 || hasExact(`${wanBasePath}.DefaultGateway`))) {
                entries.push([`${wanBasePath}.DefaultGateway`, cfg.gateway, 'xsd:string']);
            }
            if (cfg.dnsServers && (nameSet.size === 0 || hasExact(`${wanBasePath}.DNSServers`))) {
                entries.push([`${wanBasePath}.DNSServers`, cfg.dnsServers, 'xsd:string']);
            }
        }
    }

    const natPath = `${wanBasePath}.NATEnabled`;
    if (hasExact(natPath) || (!isBridge && nameSet.size === 0)) {
        entries.push([natPath, isBridge ? false : (cfg.natEnabled !== false), 'xsd:boolean']);
    }

    // Vendor ServiceList
    if (cfg.serviceList) {
        const svcPath = findSuffix(/ServiceList$/i) || `${wanBasePath}.X_CT-COM_ServiceList`;
        if (hasExact(svcPath) || nameSet.size === 0) {
            entries.push([svcPath, cfg.serviceList, 'xsd:string']);
        }
    }

    // Vendor LAN Binding
    if (cfg.lanInterface) {
        const lanPath = findSuffix(/LanInterface|BindInterface/i);
        if (lanPath) {
            entries.push([lanPath, cfg.lanInterface, 'xsd:string']);
        }
    }

    // VLAN ID configuration (at WAN connection level OR WCD LinkConfig level)
    const vlanVal = parseInt(cfg.vlanId, 10);
    if (vlanVal > 0 && vlanVal < 4096) {
        const vlanModePath = findSuffix(/VLANMode$/i);
        if (vlanModePath) entries.push([vlanModePath, 'TAG', 'xsd:string']);
        const vlanEnabledPath = findSuffix(/X_CT-COM_VLANEnabled|VLANEnable|VlanEnabled$/i);
        if (vlanEnabledPath) entries.push([vlanEnabledPath, true, 'xsd:boolean']);
        const vlanIdPath = findSuffix(/WANGponLinkConfig\.VLANIDMark$/i)
            || findSuffix(/WANEponLinkConfig\.VLANIDMark$/i)
            || findSuffix(/VLANIDMark|X_ZTE-COM_VLANID|X_HW_VLAN|VLANID$/i)
            || (nameSet.size === 0 ? `${wcdPath}.X_CT-COM_WANGponLinkConfig.VLANIDMark` : null);
        if (vlanIdPath) entries.push([vlanIdPath, vlanVal, 'xsd:unsignedInt']);
        const modePath = findSuffix(/\.WANGponLinkConfig\.Mode$|\.WANEponLinkConfig\.Mode$/i);
        if (modePath) entries.push([modePath, 2, 'xsd:unsignedInt']);
    } else if (cfg.vlanId === '0' || cfg.vlanId === 0) {
        const vlanModePath = findSuffix(/VLANMode$/i);
        if (vlanModePath) entries.push([vlanModePath, 'UNTAG', 'xsd:string']);
        const vlanEnabledPath = findSuffix(/X_CT-COM_VLANEnabled|VLANEnable|VlanEnabled$/i);
        if (vlanEnabledPath) entries.push([vlanEnabledPath, false, 'xsd:boolean']);
    }

    return entries;
}

/**
 * Multi-step CWMP task orchestrator per session.
 */
async function buildNextRpcForSession(pool, session, cwmpId, cwmpUrn) {
    if (!session.currentTask) {
        const [tasks] = await pool.query(
            "SELECT * FROM acs_tasks WHERE device_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1",
            [session.deviceId]
        );
        if (!tasks.length) return null;

        const t = tasks[0];
        await pool.query("UPDATE acs_tasks SET status = 'in_progress' WHERE id = ?", [t.id]);
        let payload = {};
        try { payload = t.payload_json ? JSON.parse(t.payload_json) : {}; } catch (_) {}

        session.currentTask = {
            id: t.id,
            type: t.task_type,
            payload,
            step: 'init',
            state: {}
        };
    }

    const task = session.currentTask;
    const prefix = session.rootPrefix || 'InternetGatewayDevice';

    if (task.type === 'refresh') {
        if (task.step === 'init') {
            task.step = 'get_wan';
            return buildGetParameterValues(cwmpId, cwmpUrn, [
                `${prefix}.DeviceInfo.`,
                `${prefix}.ManagementServer.`,
                `${prefix}.LANDevice.1.WLANConfiguration.`
            ]);
        }
        if (task.step === 'get_wan') {
            task.step = 'probe_pon';
            return buildGetParameterValues(cwmpId, cwmpUrn, [
                `${prefix}.WANDevice.1.WANConnectionDevice.`
            ]);
        }
        if (task.step === 'probe_pon') {
            task.step = 'get_pon_rx';
            return buildGetParameterNames(cwmpId, cwmpUrn, `${prefix}.WANDevice.1.`, true);
        }
        if (task.step === 'get_pon_rx') {
            const ponBranches = (task.state.ponBranches || [])
                .filter(n => /Epon|Gpon|Optical|PonInterface/i.test(n));
            if (ponBranches.length > 0) {
                task.step = 'done_after_pon';
                return buildGetParameterValues(cwmpId, cwmpUrn, ponBranches);
            }
            return await finishTask(pool, session, 'done', 'Sinkronisasi parameter ONT berhasil');
        }
    }

    if (task.type === 'setWifi') {
        const [[dev]] = await pool.query('SELECT params_json FROM acs_devices WHERE id = ?', [session.deviceId]);
        let known = {};
        try { known = dev && dev.params_json ? JSON.parse(dev.params_json) : {}; } catch (_) {}
        const wlanIdx = task.payload.wlanIndex || 1;
        const wlanPrefix = `${prefix}.LANDevice.1.WLANConfiguration.${wlanIdx}`;

        if (task.step === 'init') {
            // Probe exact key parameter name on first run if unknown
            const hasPassKey = Object.keys(known).some(k => k.startsWith(wlanPrefix) && /KeyPassphrase|PreSharedKey/i.test(k));
            if (!hasPassKey && !task.state.probedWlan) {
                task.step = 'probe_wlan';
                return buildGetParameterNames(cwmpId, cwmpUrn, `${wlanPrefix}.`, false);
            }
            task.step = 'apply_wifi';
        }

        if (task.step === 'apply_wifi') {
            const paramNames = task.state.wlanNames || Object.keys(known);
            const entries = [
                [`${wlanPrefix}.SSID`, task.payload.ssid, 'xsd:string']
            ];
            if (task.payload.password !== undefined && task.payload.password !== '') {
                const candidates = [
                    `${wlanPrefix}.PreSharedKey.1.KeyPassphrase`,
                    `${wlanPrefix}.KeyPassphrase`,
                    `${wlanPrefix}.PreSharedKey.1.PreSharedKey`
                ];
                const match = candidates.find(c => paramNames.includes(c)) || candidates[0];
                entries.push([match, task.payload.password, 'xsd:string']);
            }
            task.step = 'refresh_after_wifi';
            return buildSetParameterValues(cwmpId, cwmpUrn, entries, 'dino_wifi');
        }
        if (task.step === 'refresh_after_wifi') {
            task.step = 'done_after_refresh';
            return buildGetParameterValues(cwmpId, cwmpUrn, [`${wlanPrefix}.`]);
        }
    }

    if (task.type === 'addWan') {
        const p = task.payload;
        const wanObj = p.mode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection';

        if (task.step === 'init') {
            if (p.existingWcdIdx) {
                task.state.wcdIdx = p.existingWcdIdx;
                task.step = 'add_wan_conn';
            } else {
                task.step = 'wait_add_wcd';
                return buildAddObject(cwmpId, cwmpUrn, `${prefix}.WANDevice.1.WANConnectionDevice.`, 'add_wcd');
            }
        }
        if (task.step === 'add_wan_conn') {
            task.step = 'wait_add_wan_conn';
            const target = `${prefix}.WANDevice.1.WANConnectionDevice.${task.state.wcdIdx}.${wanObj}.`;
            return buildAddObject(cwmpId, cwmpUrn, target, 'add_wan');
        }
        if (task.step === 'probe_wcd_names') {
            task.step = 'wait_probe_wcd_names';
            return buildGetParameterNames(cwmpId, cwmpUrn, `${prefix}.WANDevice.1.WANConnectionDevice.${task.state.wcdIdx}.`, false);
        }
        if (task.step === 'set_wan_values') {
            const wcdPath = `${prefix}.WANDevice.1.WANConnectionDevice.${task.state.wcdIdx}`;
            const wanPath = `${wcdPath}.${wanObj}.${task.state.wanIdx}`;
            const entries = buildWanSetEntries(task.state.discoveredNames || [], wanPath, wcdPath, p);
            task.step = 'refresh_after_wan';
            return buildSetParameterValues(cwmpId, cwmpUrn, entries, 'dino_add_wan');
        }
        if (task.step === 'refresh_after_wan') {
            task.step = 'done_after_refresh';
            return buildGetParameterValues(cwmpId, cwmpUrn, [`${prefix}.WANDevice.1.WANConnectionDevice.`]);
        }
    }

    if (task.type === 'editWan') {
        const p = task.payload;
        if (task.step === 'init') {
            task.step = 'probe_edit_names';
            return buildGetParameterNames(cwmpId, cwmpUrn, `${p.wcdPath}.`, false);
        }
        if (task.step === 'apply_edit_wan') {
            const entries = buildWanSetEntries(task.state.discoveredNames || [], p.wanPath, p.wcdPath, p);
            if (entries.length === 0) {
                return await finishTask(pool, session, 'done', 'Tidak ada parameter WAN yang diubah');
            }
            task.step = 'refresh_after_wan';
            return buildSetParameterValues(cwmpId, cwmpUrn, entries, 'dino_edit_wan');
        }
        if (task.step === 'refresh_after_wan') {
            task.step = 'done_after_refresh';
            return buildGetParameterValues(cwmpId, cwmpUrn, [`${prefix}.WANDevice.1.WANConnectionDevice.`]);
        }
    }

    if (task.type === 'deleteWan') {
        const p = task.payload;
        if (task.step === 'init') {
            task.step = 'refresh_after_wan';
            const delTarget = p.deleteContainer && p.wcdPath ? `${p.wcdPath}.` : `${p.wanPath}.`;
            return buildDeleteObject(cwmpId, cwmpUrn, delTarget, 'dino_del_wan');
        }
        if (task.step === 'refresh_after_wan') {
            // Clear stale deleted keys from cached params_json
            await pruneDevicePathPrefix(pool, session.deviceId, p.deleteContainer && p.wcdPath ? `${p.wcdPath}.` : `${p.wanPath}.`);
            task.step = 'done_after_refresh';
            return buildGetParameterValues(cwmpId, cwmpUrn, [`${prefix}.WANDevice.1.WANConnectionDevice.`]);
        }
    }

    if (task.type === 'setValues') {
        if (task.step === 'init') {
            const entries = Array.isArray(task.payload.entries) ? task.payload.entries : [];
            task.step = 'done_after_set';
            return buildSetParameterValues(cwmpId, cwmpUrn, entries, 'dino_set');
        }
    }

    if (task.type === 'reboot') {
        if (task.step === 'init') {
            task.step = 'done_after_reboot';
            return buildReboot(cwmpId, cwmpUrn);
        }
    }

    if (task.type === 'factoryReset') {
        if (task.step === 'init') {
            task.step = 'done_after_reset';
            return buildFactoryReset(cwmpId, cwmpUrn);
        }
    }

    return null;
}

async function pruneDevicePathPrefix(pool, deviceId, pathPrefix) {
    try {
        const [[dev]] = await pool.query('SELECT params_json FROM acs_devices WHERE id = ?', [deviceId]);
        if (!dev || !dev.params_json) return;
        const obj = JSON.parse(dev.params_json);
        for (const k of Object.keys(obj)) {
            if (k.startsWith(pathPrefix)) delete obj[k];
        }
        const wanList = parseWanConnections(obj);
        await pool.query('UPDATE acs_devices SET params_json = ?, wan_connections_json = ? WHERE id = ?', [
            JSON.stringify(obj), JSON.stringify(wanList), deviceId
        ]);
    } catch (_) {}
}

async function finishTask(pool, session, status, message) {
    if (session.currentTask) {
        await pool.query(
            "UPDATE acs_tasks SET status = ?, result_message = ?, completed_at = NOW() WHERE id = ?",
            [status, message || '', session.currentTask.id]
        );
        session.currentTask = null;
    }
    return null;
}

async function handleCpeResponse(pool, session, xml, rpcName) {
    const task = session.currentTask;
    if (!task) return;

    if (rpcName === 'Fault') {
        const faultStr = getTagText(xml, 'FaultString') || getTagText(xml, 'faultstring') || 'TR-069 Fault';
        const faultCode = getTagText(xml, 'FaultCode');
        const msg = faultCode ? `[${faultCode}] ${faultStr}` : faultStr;

        // Graceful fallback if ONT does not support partial object GetParameterValues on WANConnectionDevice.
        if (task.type === 'refresh' && task.step === 'get_pon_rx') {
            task.step = 'probe_pon';
            return;
        }
        if (task.type === 'refresh' && task.step === 'done_after_pon') {
            await finishTask(pool, session, 'done', 'Sinkronisasi selesai (sebagian path PON tidak didukung)');
            return;
        }
        await finishTask(pool, session, 'failed', msg);
        return;
    }

    if (rpcName === 'GetParameterValuesResponse') {
        const parsed = parseParameterValueList(xml);
        if (Object.keys(parsed).length > 0) {
            await mergeDeviceParams(pool, session.deviceId, parsed);
        }
        if (task.step === 'done_after_pon' || task.step === 'done_after_refresh') {
            await finishTask(pool, session, 'done', 'Berhasil dijalankan');
        }
        return;
    }

    if (rpcName === 'GetParameterNamesResponse') {
        const infos = parseParameterInfoList(xml);
        if (task.type === 'refresh' && task.step === 'get_pon_rx') {
            task.state.ponBranches = infos.map(i => i.name);
        } else if (task.type === 'setWifi' && task.step === 'probe_wlan') {
            task.state.wlanNames = infos.map(i => i.name);
            task.state.probedWlan = true;
            task.step = 'apply_wifi';
        } else if (task.type === 'addWan' && task.step === 'wait_probe_wcd_names') {
            task.state.discoveredNames = infos.map(i => i.name);
            task.step = 'set_wan_values';
        } else if (task.type === 'editWan' && task.step === 'probe_edit_names') {
            task.state.discoveredNames = infos.map(i => i.name);
            task.step = 'apply_edit_wan';
        }
        return;
    }

    if (rpcName === 'AddObjectResponse') {
        const inst = getTagText(xml, 'InstanceNumber');
        if (!inst) {
            await finishTask(pool, session, 'failed', 'ONT tidak mengembalikan InstanceNumber');
            return;
        }
        if (task.step === 'wait_add_wcd') {
            task.state.wcdIdx = inst;
            task.step = 'add_wan_conn';
        } else if (task.step === 'wait_add_wan_conn') {
            task.state.wanIdx = inst;
            task.step = 'probe_wcd_names';
        }
        return;
    }

    if (rpcName === 'SetParameterValuesResponse') {
        if (task.type === 'setValues' && task.step === 'done_after_set') {
            const merged = {};
            for (const [k, v] of (task.payload.entries || [])) merged[k] = v;
            await mergeDeviceParams(pool, session.deviceId, merged);
            await finishTask(pool, session, 'done', 'Parameter berhasil diterapkan');
        }
        return;
    }

    if (rpcName === 'DeleteObjectResponse') {
        return; // proceeds to refresh_after_wan
    }

    if (rpcName === 'RebootResponse') {
        await finishTask(pool, session, 'done', 'Perintah Reboot diterima ONT');
        return;
    }

    if (rpcName === 'FactoryResetResponse') {
        await finishTask(pool, session, 'done', 'Perintah Factory Reset diterima ONT');
        return;
    }
}

async function handleInform(pool, session, xml) {
    const devBlock = getAllBlocks(xml, 'DeviceId')[0] || xml;
    const manufacturer = getTagText(devBlock, 'Manufacturer') || 'Unknown';
    const oui = getTagText(devBlock, 'OUI') || '000000';
    const productClass = getTagText(devBlock, 'ProductClass') || 'ONT';
    const serial = getTagText(devBlock, 'SerialNumber') || 'UNKNOWN';

    const deviceId = `${oui}-${productClass.replace(/[^a-zA-Z0-9._-]/g, '_')}-${serial}`;
    session.deviceId = deviceId;

    const eventCodes = getAllBlocks(xml, 'EventStruct')
        .map(es => getTagText(es, 'EventCode'))
        .filter(Boolean);
    const bootEvent = eventCodes.join(', ');

    const informParams = parseParameterValueList(xml);
    const firstKey = Object.keys(informParams)[0] || '';
    session.rootPrefix = firstKey.startsWith('Device.') ? 'Device' : 'InternetGatewayDevice';

    await pool.query(
        `INSERT INTO acs_devices (id, oui, product_class, serial_number, manufacturer, last_boot_event, last_inform)
         VALUES (?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
           manufacturer = VALUES(manufacturer),
           product_class = VALUES(product_class),
           last_boot_event = VALUES(last_boot_event),
           last_inform = NOW()`,
        [deviceId, oui, productClass, serial, manufacturer, bootEvent]
    );

    if (Object.keys(informParams).length > 0) {
        await mergeDeviceParams(pool, deviceId, informParams);
    }

    // Queue lightweight sync automatically on first discovery / bootstrap / boot if missing data
    const [[devRow]] = await pool.query('SELECT rx_power, wan_connections_json FROM acs_devices WHERE id = ?', [deviceId]);
    const isBootstrap = eventCodes.some(c => c.startsWith('0 ') || c.startsWith('1 '));
    const needsSync = !devRow || !devRow.rx_power || !devRow.wan_connections_json;
    if (isBootstrap || needsSync) {
        const [[existingRefresh]] = await pool.query(
            "SELECT id FROM acs_tasks WHERE device_id = ? AND task_type = 'refresh' AND status IN ('pending', 'in_progress') LIMIT 1",
            [deviceId]
        );
        if (!existingRefresh) {
            await pool.query(
                "INSERT INTO acs_tasks (device_id, task_type, payload_json, status) VALUES (?, 'refresh', '{}', 'pending')",
                [deviceId]
            );
        }
    }
}

function parseAuthHeader(req) {
    const auth = req.headers.authorization || '';
    if (!auth.toLowerCase().startsWith('basic ')) return null;
    try {
        const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        return idx >= 0 ? { user: decoded.slice(0, idx), pass: decoded.slice(idx + 1) } : null;
    } catch (_) {
        return null;
    }
}

async function processCwmpHttp(req, res, bodyStr, pool) {
    const [cfgRows] = await pool.query(
        "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('acs_cwmp_user', 'acs_cwmp_pass')"
    );
    const cfg = {};
    cfgRows.forEach(r => cfg[r.setting_key] = r.setting_value);

    if (cfg.acs_cwmp_user) {
        const cred = parseAuthHeader(req);
        if (!cred || cred.user !== cfg.acs_cwmp_user || cred.pass !== (cfg.acs_cwmp_pass || '')) {
            res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Dino-ACS CWMP"', 'Content-Length': 0 });
            return res.end();
        }
    }

    // Session resolution via Cookie OR remote TCP socket fallback
    const cookieHeader = req.headers.cookie || '';
    const cm = /DINOACS=([a-f0-9]+)/i.exec(cookieHeader);
    const sockKey = req.socket ? `${req.socket.remoteAddress}:${req.socket.remotePort}` : '';
    let sid = cm ? cm[1] : null;
    let session = sid ? activeSessions.get(sid) : null;
    if (!session && sockKey) {
        for (const s of activeSessions.values()) {
            if (s.sockKey === sockKey) { session = s; sid = s.sid; break; }
        }
    }
    if (!session) {
        sid = crypto.randomBytes(12).toString('hex');
        session = { sid, sockKey, deviceId: null, currentTask: null, rootPrefix: 'InternetGatewayDevice', lastUsed: Date.now() };
        activeSessions.set(sid, session);
    }
    session.lastUsed = Date.now();
    session.sockKey = sockKey;

    // Periodic prune of expired sessions (> 3 mins)
    if (activeSessions.size > 500) {
        const cutoff = Date.now() - 180000;
        for (const [k, v] of activeSessions.entries()) {
            if (v.lastUsed < cutoff) activeSessions.delete(k);
        }
    }

    const trimmed = (bodyStr || '').trim();
    const setCookie = `DINOACS=${sid}; Path=/`;

    if (!trimmed) {
        if (!session.deviceId) {
            res.writeHead(204, { 'Content-Length': 0 });
            return res.end();
        }
        const cwmpId = `dino_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const rpcXml = await buildNextRpcForSession(pool, session, cwmpId, session.cwmpUrn || 'urn:dslforum-org:cwmp-1-0');
        if (!rpcXml) {
            activeSessions.delete(sid);
            res.writeHead(204, { 'Content-Length': 0 });
            return res.end();
        }
        const buf = Buffer.from(rpcXml, 'utf8');
        res.writeHead(200, {
            'Content-Type': 'text/xml; charset="utf-8"',
            'Content-Length': buf.length,
            'Set-Cookie': setCookie
        });
        return res.end(buf);
    }

    const cwmpId = getTagText(trimmed, 'ID');
    const cwmpUrn = detectCwmpUrn(trimmed);
    session.cwmpUrn = cwmpUrn;
    const rpcName = detectRpcName(trimmed);

    if (rpcName === 'Inform') {
        await handleInform(pool, session, trimmed);
        const respXml = buildInformResponse(cwmpId, cwmpUrn);
        const buf = Buffer.from(respXml, 'utf8');
        res.writeHead(200, {
            'Content-Type': 'text/xml; charset="utf-8"',
            'Content-Length': buf.length,
            'Set-Cookie': setCookie
        });
        return res.end(buf);
    }

    if (rpcName === 'TransferComplete') {
        const respXml = wrapSoap(cwmpId, cwmpUrn, `<cwmp:TransferCompleteResponse/>`);
        const buf = Buffer.from(respXml, 'utf8');
        res.writeHead(200, {
            'Content-Type': 'text/xml; charset="utf-8"',
            'Content-Length': buf.length,
            'Set-Cookie': setCookie
        });
        return res.end(buf);
    }

    if (session.deviceId) {
        await handleCpeResponse(pool, session, trimmed, rpcName);
        const nextCwmpId = `dino_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const rpcXml = await buildNextRpcForSession(pool, session, nextCwmpId, cwmpUrn);
        if (rpcXml) {
            const buf = Buffer.from(rpcXml, 'utf8');
            res.writeHead(200, {
                'Content-Type': 'text/xml; charset="utf-8"',
                'Content-Length': buf.length,
                'Set-Cookie': setCookie
            });
            return res.end(buf);
        }
    }

    activeSessions.delete(sid);
    res.writeHead(204, { 'Content-Length': 0 });
    return res.end();
}

function buildDigestHeader(method, uri, authHeader, username, password) {
    const parseAttrs = (hdr) => {
        const out = {};
        const re = /(\w+)=(?:"([^"]*)"|([^,\s]*))/g;
        let m;
        while ((m = re.exec(hdr)) !== null) {
            out[m[1]] = m[2] !== undefined ? m[2] : m[3];
        }
        return out;
    };
    const attrs = parseAttrs(authHeader);
    const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
    const ha1 = md5(`${username}:${attrs.realm || ''}:${password}`);
    const ha2 = md5(`${method}:${uri}`);
    const nc = '00000001';
    const cnonce = crypto.randomBytes(4).toString('hex');
    let response;
    if (attrs.qop) {
        const qopVal = attrs.qop.split(',')[0].trim();
        response = md5(`${ha1}:${attrs.nonce || ''}:${nc}:${cnonce}:${qopVal}:${ha2}`);
        return `Digest username="${username}", realm="${attrs.realm || ''}", nonce="${attrs.nonce || ''}", uri="${uri}", qop=${qopVal}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
    }
    response = md5(`${ha1}:${attrs.nonce || ''}:${ha2}`);
    return `Digest username="${username}", realm="${attrs.realm || ''}", nonce="${attrs.nonce || ''}", uri="${uri}", response="${response}"`;
}

/**
 * Trigger TR-069 Connection Request on ONT (with Basic & Digest auth support).
 */
async function triggerConnectionRequest(pool, deviceId) {
    const axios = require('axios');
    const [[dev]] = await pool.query('SELECT * FROM acs_devices WHERE id = ?', [deviceId]);
    if (!dev || !dev.connection_request_url) {
        return { success: false, message: 'ConnectionRequestURL ONT belum tersedia' };
    }

    const [cfgRows] = await pool.query(
        "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('acs_cr_user', 'acs_cr_pass')"
    );
    const cfg = {};
    cfgRows.forEach(r => cfg[r.setting_key] = r.setting_value);

    const url = dev.connection_request_url;
    const uObj = new URL(url);
    const uri = uObj.pathname + uObj.search;
    const user = dev.connection_request_user || cfg.acs_cr_user || '';
    const pass = dev.connection_request_pass || cfg.acs_cr_pass || '';

    try {
        const res1 = await axios.get(url, { timeout: 6000, validateStatus: () => true });
        if (res1.status >= 200 && res1.status < 300) {
            return { success: true };
        }
        if (res1.status === 401 && res1.headers['www-authenticate']) {
            const www = res1.headers['www-authenticate'];
            const headers = {};
            if (www.toLowerCase().startsWith('digest')) {
                headers.Authorization = buildDigestHeader('GET', uri, www, user, pass);
            } else {
                headers.Authorization = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
            }
            const res2 = await axios.get(url, { headers, timeout: 6000, validateStatus: () => true });
            if (res2.status >= 200 && res2.status < 300) return { success: true };
            return { success: false, message: `Connection Request ditolak ONT (HTTP ${res2.status})` };
        }
        return { success: false, message: `ONT merespons HTTP ${res1.status}` };
    } catch (e) {
        return { success: false, message: `ONT tidak dapat dihubungi (${e.message})` };
    }
}

/**
 * Queue a task and trigger Connection Request (waiting briefly if ONT responds fast).
 */
async function queueDeviceTask(pool, deviceId, taskType, payload = {}, summon = true, waitMs = 3500) {
    const [ins] = await pool.query(
        "INSERT INTO acs_tasks (device_id, task_type, payload_json, status) VALUES (?, ?, ?, 'pending')",
        [deviceId, taskType, JSON.stringify(payload || {})]
    );
    const taskId = ins.insertId;

    let crResult = null;
    if (summon) {
        crResult = await triggerConnectionRequest(pool, deviceId);
    }

    if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
            const [[row]] = await pool.query('SELECT status, result_message FROM acs_tasks WHERE id = ?', [taskId]);
            if (row && (row.status === 'done' || row.status === 'failed')) {
                return {
                    taskId,
                    status: row.status,
                    completed: true,
                    success: row.status === 'done',
                    message: row.result_message || (row.status === 'done' ? 'Berhasil' : 'Gagal'),
                    crResult
                };
            }
            await new Promise(r => setTimeout(r, 250));
        }
    }

    return {
        taskId,
        status: 'pending',
        completed: false,
        success: true,
        message: crResult && !crResult.success
            ? `Task masuk antrean (${crResult.message}, akan dieksekusi saat Inform berikutnya)`
            : 'Perintah dikirim ke ONT & sedang diproses',
        crResult
    };
}

async function resolveAcsMode(pool) {
    const [rows] = await pool.query(
        "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('acs_mode', 'acs_url')"
    );
    const s = {};
    rows.forEach(r => s[r.setting_key] = r.setting_value);
    if (s.acs_mode === 'builtin' || s.acs_mode === 'external') return { mode: s.acs_mode, acsUrl: s.acs_url || '' };
    if (s.acs_url && s.acs_url.trim()) return { mode: 'external', acsUrl: s.acs_url.trim() };
    return { mode: 'builtin', acsUrl: '' };
}

/**
 * Start/restart Built-in CWMP HTTP Server.
 */
async function startBuiltinAcs(pool) {
    cwmpPool = pool;
    await ensureAcsTables(pool);

    const [rows] = await pool.query(
        "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('acs_mode', 'acs_url', 'acs_cwmp_port')"
    );
    const s = {};
    rows.forEach(r => s[r.setting_key] = r.setting_value);

    const { mode } = await resolveAcsMode(pool);
    if (mode !== 'builtin') {
        stopBuiltinAcs();
        return { running: false, mode };
    }

    const port = parseInt(s.acs_cwmp_port, 10) || 7547;
    if (cwmpServer && cwmpRunningPort === port) {
        return { running: true, port, mode };
    }

    stopBuiltinAcs();

    cwmpServer = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, mode: 'builtin', port }));
        }
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 2 * 1024 * 1024) { // 2MB cap for safety
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            processCwmpHttp(req, res, body, cwmpPool).catch(err => {
                console.error('[Dino-ACS CWMP] Error:', err.message);
                if (!res.headersSent) res.writeHead(500);
                res.end();
            });
        });
    });

    cwmpServer.on('error', (err) => {
        console.error(`[Dino-ACS] Failed to bind CWMP port ${port}:`, err.message);
    });

    cwmpServer.listen(port, '0.0.0.0', () => {
        cwmpRunningPort = port;
        console.log(`[Dino-ACS] Built-in TR-069 CWMP Server listening on port ${port}`);
    });

    return { running: true, port, mode };
}

function stopBuiltinAcs() {
    if (cwmpServer) {
        try { cwmpServer.close(); } catch (_) {}
        cwmpServer = null;
        cwmpRunningPort = null;
    }
}

function getAcsRuntimeStatus() {
    return {
        running: Boolean(cwmpServer && cwmpServer.listening),
        port: cwmpRunningPort || 7547,
        activeSessions: activeSessions.size
    };
}

/**
 * Query devices formatted for Dino-Bill views & APIs.
 */
async function listDevices(pool) {
    const [rows] = await pool.query('SELECT * FROM acs_devices ORDER BY last_inform DESC');
    const now = Date.now();
    return rows.map(r => {
        let wanConnections = [];
        try { wanConnections = r.wan_connections_json ? JSON.parse(r.wan_connections_json) : []; } catch (_) {}
        return {
            id: r.id,
            oui: r.oui,
            sn: r.serial_number || r.id,
            manufacturer: r.manufacturer || 'Unknown',
            product_class: r.product_class || 'ONT',
            software_version: r.software_version || '-',
            hardware_version: r.hardware_version || '-',
            pppoe_user: r.pppoe_username || '-',
            ip_address: r.wan_ip || '-',
            rx_power: r.rx_power || '-',
            temperature: r.temperature || '-',
            ssid: r.ssid || '',
            wifi_password: r.wifi_password || '',
            uptime: r.uptime || 0,
            inform_interval: r.inform_interval || 300,
            connection_request_url: r.connection_request_url || '',
            last_inform: r.last_inform,
            isOnline: r.last_inform ? (now - new Date(r.last_inform).getTime() < 600000) : false,
            wanConnections,
            vparams: {
                OpticalPower: r.rx_power || '-',
                Temperature: r.temperature ? `${r.temperature}°C` : '-',
                SSID: r.ssid || '-'
            }
        };
    });
}

async function getDeviceByPppoe(pool, pppoe) {
    if (!pppoe) return null;
    const [[row]] = await pool.query(
        'SELECT * FROM acs_devices WHERE pppoe_username = ? ORDER BY last_inform DESC LIMIT 1',
        [pppoe]
    );
    if (row) return row;

    // Fallback check inside wan_connections_json in case secondary WAN has that username
    const [all] = await pool.query('SELECT * FROM acs_devices WHERE wan_connections_json LIKE ?', [`%${pppoe}%`]);
    for (const dev of all) {
        try {
            const wans = JSON.parse(dev.wan_connections_json || '[]');
            if (wans.some(w => w.username === pppoe)) return dev;
        } catch (_) {}
    }
    return null;
}

module.exports = {
    ensureAcsTables,
    resolveAcsMode,
    startBuiltinAcs,
    stopBuiltinAcs,
    getAcsRuntimeStatus,
    listDevices,
    getDeviceByPppoe,
    queueDeviceTask,
    triggerConnectionRequest,
    processCwmpHttp,
    parseWanConnections,
    convertRawRxToDbm
};
