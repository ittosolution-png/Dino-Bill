const snmp = require('net-snmp');
const axios = require('axios');
const qs = require('qs');

/** C-Data OLT — hanya OID yang dipakai di monitor */
const CDATA_OIDS = {
    description: '1.3.6.1.4.1.17409.2.8.4.1.1.2',
    serialNumber: '1.3.6.1.4.1.17409.2.8.4.1.1.3',
    runState: '1.3.6.1.4.1.17409.2.8.4.1.1.7',
    rxPower: '1.3.6.1.4.1.17409.2.8.4.4.1.4'
};

/**
 * Hioso OLT Engine - Optimized for Fast Parallel Polling
 */
class HiosoOLT {
    constructor(host, community = 'public', port = 161) {
        this.host = host.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
        this.community = community;
        this.port = port;
        this.session = null;

        this.oid_profiles = {
            'HIOSO_C': { 
                'name': '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
                'status': '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
                'tx': '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
                'rx': '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
                'mac': '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
                'vlan_pvid': '1.3.6.1.4.1.25355.3.2.6.5.1.1.2',
                'divider': 1
            },
            'HIOSO_B': { 
                'name': '1.3.6.1.4.1.3320.101.10.1.1.79',
                'status': '1.3.6.1.4.1.3320.101.10.1.1.26',
                'tx': '1.3.6.1.4.1.3320.101.10.5.1.5',
                'rx': '1.3.6.1.4.1.3320.101.10.5.1.6',
                'mac': '1.3.6.1.4.1.3320.101.10.1.1.3',
                'divider': 10
            },
            'HIOSO_GPON': { 
                'name': '1.3.6.1.4.1.25355.3.3.1.1.1.2',
                'status': '1.3.6.1.4.1.25355.3.3.1.1.1.11',
                'tx': '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
                'rx': '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
                'mac': '1.3.6.1.4.1.25355.3.3.1.1.1.5',
                'vlan_pvid': '1.3.6.1.4.1.25355.3.3.1.2.2.1.2',
                'divider': 100
            },
            'ZTE': { 
                'name': '1.3.6.1.4.1.3902.1012.3.28.1.1.2',
                'sn': '1.3.6.1.4.1.3902.1012.3.28.1.1.5',
                'status': '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
                'tx': '1.3.6.1.4.1.3902.1012.3.50.12.1.1.9',
                'rx': '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10',
                'mac': '1.3.6.1.4.1.3902.1012.3.28.1.1.5',
                'divider': 'zte'
            },
            'HIOSO_HA73': {
                'name': '1.3.6.1.4.1.34592.1.3.100.12.1.1.2',
                'status': '1.3.6.1.4.1.34592.1.3.100.12.1.1.5',
                'tx': '1.3.6.1.4.1.34592.1.3.100.12.1.1.13',
                'rx': '1.3.6.1.4.1.34592.1.3.100.12.1.1.14',
                'mac': '1.3.6.1.4.1.34592.1.3.100.12.1.1.12',
                'divider': 10
            },
            'Huawei': {
                'name': '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9',
                'status': '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.10',
                'tx': '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.3',
                'rx': '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.4',
                'mac': '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.1',
                'sn': '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3',
                'divider': 100
            },
            'HSGQ': {
                'name': '1.3.6.1.4.1.50224.3.3.2.1.2',
                'status': '1.3.6.1.4.1.50224.3.3.2.1.5',
                'tx': '1.3.6.1.4.1.50224.3.3.2.1.13',
                'rx': '1.3.6.1.4.1.50224.3.3.2.1.14',
                'mac': '1.3.6.1.4.1.50224.3.3.2.1.12',
                'sn': '1.3.6.1.4.1.50224.3.3.2.1.28',
                'divider': 10
            },
            'HSGQ_GPON': {
                'name': '1.3.6.1.4.1.55047.1.3.2.1.2.1.5',
                'status': '1.3.6.1.4.1.55047.1.3.2.1.2.1.13',
                'tx': '1.3.6.1.4.1.55047.1.3.2.1.2.1.19',
                'rx': '1.3.6.1.4.1.55047.1.3.2.1.2.1.20',
                'mac': '1.3.6.1.4.1.55047.1.3.2.1.2.1.2',
                'divider': 100
            }
        };
    }

    _normalizeOid(oid) {
        return oid.replace(/^\./, '').replace(/^iso\./, '1.');
    }

    _extractIdx(rawOid, baseOid) {
        const r = this._normalizeOid(rawOid);
        const b = this._normalizeOid(baseOid);
        if (r.startsWith(b)) return r.substring(b.length).replace(/^\./, '');
        return r.split('.').slice(-2).join('.');
    }

    async _snmpWalkTable(categories, oidMap) {
        const activeOIDs = {};
        categories.forEach(k => { activeOIDs[k] = this._normalizeOid(oidMap[k]); });

        const dataStore = {};
        categories.forEach(c => { dataStore[c] = {}; });

        let currentPointers = categories.map(c => activeOIDs[c]);
        let finished = new Array(categories.length).fill(false);

        let iterations = 0;
        while (finished.includes(false) && iterations < 5000) {
            iterations++;
            const toFetch = currentPointers.filter((_, i) => !finished[i]);
            const fetchIndices = categories.map((_, i) => i).filter(i => !finished[i]);
            if (toFetch.length === 0) break;

            const vbs = await new Promise((resolve, reject) => {
                this.session.getNext(toFetch, (err, vbs) => {
                    if (err) return reject(err);
                    resolve(vbs);
                });
            });

            for (let i = 0; i < fetchIndices.length; i++) {
                const catIdx = fetchIndices[i];
                const vb = vbs[i];
                if (!vb || !vb.oid || snmp.isVarbindError(vb)) {
                    finished[catIdx] = true;
                    continue;
                }

                const cleanOid = this._normalizeOid(vb.oid);
                const baseOid = activeOIDs[categories[catIdx]];

                if (cleanOid.startsWith(baseOid) && cleanOid !== currentPointers[catIdx]) {
                    const idx = this._extractIdx(cleanOid, baseOid);
                    dataStore[categories[catIdx]][idx] = vb.value;
                    currentPointers[catIdx] = cleanOid;
                } else {
                    finished[catIdx] = true;
                }
            }
        }

        return dataStore;
    }

    /** Sinkron ONU C-Data — hanya description, SN, status, RX */
    async getCdataOnuList() {
        this.session = snmp.createSession(this.host, this.community, {
            port: this.port,
            version: snmp.Version2c,
            timeout: 10000,
            retries: 3,
            maxRepetitions: 20
        });

        try {
            console.log('[OLT SYNC] CData profile — walking required OIDs only');
            const categories = ['description', 'serialNumber', 'runState', 'rxPower'];
            const dataStore = await this._snmpWalkTable(categories, CDATA_OIDS);

            const parseCdataRx = (val) => {
                let num = parseFloat(val);
                if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return '0.00';
                if (Math.abs(num) > 500) return (num / 100).toFixed(2);
                if (Math.abs(num) > 50) return (num / 10).toFixed(2);
                return num.toFixed(2);
            };

            const onus = [];
            for (const [idx, rawName] of Object.entries(dataStore.description)) {
                const name = rawName.toString().replace(/[^\x20-\x7E]/g, '').trim();
                if (!name) continue;

                let status = 'Down';
                const sVal = dataStore.runState[idx];
                if (sVal !== undefined) {
                    const v = parseInt(sVal);
                    status = (v === 1 || v === 3) ? 'Up' : 'Down';
                }

                onus.push({
                    index: idx,
                    name,
                    status,
                    sn: dataStore.serialNumber[idx] ? dataStore.serialNumber[idx].toString().trim() : '',
                    mac: '',
                    tx_power: '-',
                    rx_power: parseCdataRx(dataStore.rxPower[idx])
                });
            }

            return { onus, detectedProfile: 'CDATA' };
        } finally {
            if (this.session) this.session.close();
        }
    }

    async getOnuList(cachedProfileName = null) {
        this.session = snmp.createSession(this.host, this.community, { 
            port: this.port, 
            version: snmp.Version2c, 
            timeout: 10000, 
            retries: 3,
            maxRepetitions: 20
        });

        try {
            let activeProfile = this.oid_profiles[cachedProfileName] || null;
            
            if (cachedProfileName === 'CDATA') {
                return this.getCdataOnuList();
            }

            if (!activeProfile || cachedProfileName === 'HSGQ') {
                console.log(`[OLT SYNC] Probing OLT Brand...`);
                for (const [pName, pMap] of Object.entries(this.oid_profiles)) {
                    try {
                        const isMatch = await new Promise(resolve => {
                            this.session.getNext([pMap.name], (err, vbs) => {
                                if (!err && vbs[0]) {
                                    const cleanVbOid = vbs[0].oid.replace(/^\./, '').replace(/^iso\./, '1.');
                                    const cleanPMapName = pMap.name.replace(/^\./, '').replace(/^iso\./, '1.');
                                    if (cleanVbOid.startsWith(cleanPMapName)) resolve(true);
                                    else resolve(false);
                                } else resolve(false);
                            });
                        });
                        if (isMatch) { activeProfile = { ...pMap, pName }; break; }
                    } catch (e) {}
                }
            }

            if (!activeProfile) throw new Error("Gagal mendeteksi profil OLT.");

            console.log(`[OLT SYNC] Detected Profile: ${activeProfile.pName || activeProfile.name}`);
            console.log(`[OLT SYNC] Starting FAST MULTI-WALK for profile: ${activeProfile.pName}`);
            
            const activeOIDs = {};
            ['name', 'status', 'tx', 'rx', 'mac', 'sn'].forEach(k => { 
                if (activeProfile[k]) activeOIDs[k] = activeProfile[k].replace(/^\./, '').replace(/^iso\./, '1.'); 
            });

            const extractIdx = (rawOid, baseOid) => {
                if (!rawOid || !baseOid) return '';
                const r = rawOid.replace(/^\./, '').replace(/^iso\./, '1.');
                const b = baseOid.replace(/^\./, '').replace(/^iso\./, '1.');
                if (r.startsWith(b)) return r.substring(b.length).replace(/^\./, '');
                const parts = r.split('.');
                return parts.slice(-2).join('.');
            };

            const parseSignal = (val) => {
                let num = parseFloat(val);
                if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return "0.00";
                if (activeProfile.divider === 'zte') return ((num - 15000) / 500).toFixed(2);
                const div = activeProfile.divider || 1;
                if (Math.abs(num) > 500 && div === 1) return (num / 100).toFixed(2);
                return (num / div).toFixed(2);
            };

            const formatMac = (val) => {
                if (!val) return '';
                if (Buffer.isBuffer(val)) {
                    if (val.length === 6) return Array.from(val).map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
                    const s = val.toString().trim();
                    if (/^[0-9A-Fa-f]{12}$/.test(s)) return s.match(/.{2}/g).join(':').toUpperCase();
                    return s.toUpperCase();
                }
                return val.toString().trim().toUpperCase();
            };

            const categories = Object.keys(activeOIDs);
            const dataStore = {};
            categories.forEach(c => dataStore[c] = {});

            const runMultiWalk = async () => {
                let currentPointers = categories.map(c => activeOIDs[c]);
                let finished = new Array(categories.length).fill(false);

                let iterations = 0;
                while (finished.includes(false) && iterations < 5000) {
                    iterations++;
                    const toFetch = currentPointers.filter((_, i) => !finished[i]);
                    const fetchIndices = categories.map((_, i) => i).filter(i => !finished[i]);
                    if (toFetch.length === 0) break;

                    const vbs = await new Promise((resolve, reject) => {
                        this.session.getNext(toFetch, (err, vbs) => {
                            if (err) return reject(err);
                            resolve(vbs);
                        });
                    });

                    for (let i = 0; i < fetchIndices.length; i++) {
                        const catIdx = fetchIndices[i];
                        const vb = vbs[i];
                        if (!vb || !vb.oid || snmp.isVarbindError(vb)) { finished[catIdx] = true; continue; }
                        
                        const cleanOid = vb.oid.replace(/^\./, '').replace(/^iso\./, '1.');
                        const baseOid = activeOIDs[categories[catIdx]];
                        
                        if (cleanOid.startsWith(baseOid) && cleanOid !== currentPointers[catIdx]) {
                            const idx = extractIdx(cleanOid, baseOid);
                            dataStore[categories[catIdx]][idx] = vb.value;
                            currentPointers[catIdx] = cleanOid;
                        } else {
                            finished[catIdx] = true;
                        }
                    }
                }
            };

            await runMultiWalk();

            const onus = [];

            for (const [idx, rawName] of Object.entries(dataStore.name)) {
                const name = rawName.toString().replace(/[^\x20-\x7E]/g, '').trim();
                if (!name || ['public', 'internal', 'private'].some(s => name.toLowerCase().includes(s))) continue;

                let status = 'Down';
                const isGPON = activeProfile.pName === 'HIOSO_GPON' || activeProfile.pName === 'HSGQ_GPON' || activeProfile.name.includes('.25355.3.3') || activeProfile.name.includes('.55047.1.3');
                const sVal = dataStore.status[idx];
                if (sVal !== undefined) {
                    const v = parseInt(sVal);
                    if (activeProfile.pName === 'ZTE') status = (v === 3) ? 'Up' : 'Down';
                    else if (activeProfile.pName === 'HSGQ_GPON') status = (v === 1) ? 'Up' : 'Down';
                    else if (isGPON) status = (v >= 2 && v <= 4) ? 'Up' : 'Down';
                    else status = (v === 1 || v === 3 || v === 4) ? 'Up' : 'Down';
                }

                onus.push({
                    index: idx, name, status,
                    tx_power: parseSignal(dataStore.tx[idx]),
                    rx_power: parseSignal(dataStore.rx[idx]),
                    sn: dataStore.sn ? (dataStore.sn[idx] || '').toString() : '',
                    mac: dataStore.mac ? formatMac(dataStore.mac[idx]) : ''
                });
            }
            return { onus, detectedProfile: activeProfile.pName };
        } finally {
            if (this.session) this.session.close();
        }
    }

    async getOnuData(index, cachedProfileName = null) {
        this.session = snmp.createSession(this.host, this.community, { 
            port: this.port, version: snmp.Version2c, timeout: 5000, retries: 0 
        });
        try {
            if (cachedProfileName === 'CDATA') {
                const oids = [CDATA_OIDS.runState + '.' + index, CDATA_OIDS.rxPower + '.' + index];
                return new Promise((resolve, reject) => {
                    this.session.get(oids, (error, varbinds) => {
                        if (error) return reject(error);
                        const data = { status: 'Down', tx_power: '-', rx_power: '0.00' };
                        const parseCdataRx = (val) => {
                            let num = parseFloat(val);
                            if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return '0.00';
                            if (Math.abs(num) > 500) return (num / 100).toFixed(2);
                            if (Math.abs(num) > 50) return (num / 10).toFixed(2);
                            return num.toFixed(2);
                        };
                        if (varbinds[0] && !snmp.isVarbindError(varbinds[0])) {
                            const v = parseInt(varbinds[0].value);
                            data.status = (v === 1 || v === 3) ? 'Up' : 'Down';
                        }
                        if (varbinds[1] && !snmp.isVarbindError(varbinds[1])) {
                            data.rx_power = parseCdataRx(varbinds[1].value);
                        }
                        resolve(data);
                    });
                });
            }

            let pMap = this.oid_profiles[cachedProfileName || 'HIOSO_C'];
            if (!pMap) throw new Error("Profil OLT tidak valid.");
            
            const oids = [pMap.status + '.' + index, pMap.tx + '.' + index, pMap.rx + '.' + index];

            return new Promise((resolve, reject) => {
                this.session.get(oids, (error, varbinds) => {
                    if (error) return reject(error);
                    const data = { status: 'Down', tx_power: '0.00', rx_power: '0.00' };
                    const parseSignal = (val) => {
                        let num = parseFloat(val);
                        if (isNaN(num) || num === 0 || num === 65535 || num === -65535) return "0.00";
                        if (pMap.divider === 'zte') return ((num - 15000) / 500).toFixed(2);
                        const div = pMap.divider || 1;
                        if (Math.abs(num) > 500 && div === 1) return (num / 100).toFixed(2);
                        return (num / div).toFixed(2);
                    };
                    if (varbinds[0] && !snmp.isVarbindError(varbinds[0])) {
                        const v = parseInt(varbinds[0].value);
                        if (cachedProfileName === 'ZTE') data.status = (v === 3) ? 'Up' : 'Down';
                        else if (cachedProfileName === 'HSGQ_GPON') data.status = (v === 1) ? 'Up' : 'Down';
                        else if (cachedProfileName === 'HIOSO_GPON') data.status = (v >= 2 && v <= 4) ? 'Up' : 'Down';
                        else data.status = (v === 1 || v === 3 || v === 4) ? 'Up' : 'Down';
                    }
                    if (varbinds[1] && !snmp.isVarbindError(varbinds[1])) data.tx_power = parseSignal(varbinds[1].value);
                    if (varbinds[2] && !snmp.isVarbindError(varbinds[2])) data.rx_power = parseSignal(varbinds[2].value);
                    resolve(data);
                });
            });
        } finally {
            if (this.session) this.session.close();
        }
    }

    async rebootOnu(index, user, pass) {
        const baseUrl = `http://${this.host}`;
        try {
            const login = await axios.post(`${baseUrl}/goform/login`, qs.stringify({
                user, pass, username: user, password: pass, submit: 'Login'
            }), { timeout: 5000, validateStatus: false });
            const cookie = (login.headers['set-cookie'] && login.headers['set-cookie'][0]) ? login.headers['set-cookie'][0] : '';
            const res = await axios.post(`${baseUrl}/goform/setOnu`, qs.stringify({
                index, action: 'reboot', terminal_id: index
            }), { headers: { Cookie: cookie }, timeout: 10000 });
            return res.status === 200;
        } catch (e) {
            return false;
        }
    }

    async setOnuVlan(index, vlanId, profileName) {
        this.session = snmp.createSession(this.host, this.community, { port: this.port, version: snmp.Version2c });
        try {
            let pMap = this.oid_profiles[profileName];
            if (!pMap || !pMap.vlan_pvid) throw new Error("Profil OLT ini tidak mendukung setting VLAN via SNMP.");

            // Standard HIOSO Indexing for VLAN is index.1 (for port 1)
            const oid = pMap.vlan_pvid + '.' + index + '.1';
            const varbinds = [{ oid: oid, type: snmp.Type.Integer, value: parseInt(vlanId) }];

            return new Promise((resolve, reject) => {
                this.session.set(varbinds, (error, varbinds) => {
                    if (error) return reject(error);
                    resolve(true);
                });
            });
        } finally {
            if (this.session) this.session.close();
        }
    }

    async walk(oid) {
        this.session = snmp.createSession(this.host, this.community, { port: this.port, version: snmp.Version2c, timeout: 5000, retries: 1 });
        return new Promise((resolve, reject) => {
            this.session.get([oid], (error, varbinds) => {
                this.session.close();
                if (error) return reject(error);
                resolve(varbinds);
            });
        });
    }
}

let _oltSyncPromise = null;
let _lastOltBgSync = 0;

function extractAcsVal(obj, dotPath) {
    if (!obj || !dotPath) return null;
    let curr = obj;
    for (const part of dotPath.split('.')) {
        curr = (curr && curr[part]) ? curr[part] : undefined;
    }
    if (curr === undefined || curr === null) return null;
    if (typeof curr === 'object' && '_value' in curr) return curr._value;
    return (typeof curr === 'object') ? null : curr;
}

function collectWcdUsernames(dev) {
    const names = [];
    const wcds = dev?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice;
    if (!wcds || typeof wcds !== 'object') return names;
    for (const [k, wcd] of Object.entries(wcds)) {
        if (k.startsWith('_') || !wcd) continue;
        for (const groupKey of ['WANPPPConnection', 'WANIPConnection']) {
            const conns = wcd[groupKey];
            if (!conns || typeof conns !== 'object') continue;
            for (const [ck, conn] of Object.entries(conns)) {
                if (ck.startsWith('_')) continue;
                const u = conn?.Username?._value ?? conn?.Username;
                if (u && typeof u === 'string') names.push(u.trim());
            }
        }
    }
    return names;
}

const RAW_ACS_RX_PATHS = [
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CU_WANEPONInterfaceConfig.OpticalTransceiver.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.X_ALU_OntOpticalParam.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_VSOL_PON_Interface.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_VSOL_Optical.RxPower',
    'InternetGatewayDevice.X_Tenda_PON.OpticalRxPower',
    'InternetGatewayDevice.WANDevice.1.X_Tenda_Optical.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_C-Data_PON_Interface.RxPower'
];

function convertRawRxToDbm(rawVal) {
    if (rawVal === null || rawVal === undefined || rawVal === '' || rawVal === 'N/A') return null;
    const raw = Number(rawVal);
    if (isNaN(raw) || raw === 0) return null;
    if (raw > 0) return (10 * Math.log10(raw / 10000)).toFixed(2);
    return raw.toFixed(2);
}

function findDevRawRx(dev) {
    for (const p of RAW_ACS_RX_PATHS) {
        const val = extractAcsVal(dev, p);
        const dbm = convertRawRxToDbm(val);
        if (dbm !== null) return { path: p, dbm };
    }
    return null;
}

function extractAcsRxPower(dev, customVParams = []) {
    const rawHit = findDevRawRx(dev);
    const vpCandidates = [
        'VirtualParameters.OpticalRXPower',
        ...customVParams.filter(p => /rx|optical|power|redaman/i.test(p) && !/temp/i.test(p))
    ];
    let vpDbm = null;
    let vpTs = 0;
    for (const path of vpCandidates) {
        const val = extractAcsVal(dev, path);
        if (val !== null && val !== undefined && val !== '' && val !== 'N/A' && !isNaN(Number(val))) {
            vpDbm = String(Number(val));
            const parts = path.split('.');
            let node = dev;
            for (const pt of parts) node = node && node[pt] ? node[pt] : null;
            if (node && node._timestamp) vpTs = new Date(node._timestamp).getTime();
            break;
        }
    }
    if (rawHit) {
        const parts = rawHit.path.split('.');
        let node = dev;
        for (const pt of parts) node = node && node[pt] ? node[pt] : null;
        const rawTs = (node && node._timestamp) ? new Date(node._timestamp).getTime() : 0;
        if (!vpDbm || rawTs >= vpTs) return rawHit.dbm;
    }
    return vpDbm;
}

async function getAcsSettings(pool) {
    const [rows] = await pool.query(
        "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('acs_url', 'acs_user', 'acs_pass', 'acs_path_pppoe', 'acs_vparams')"
    );
    const s = {};
    rows.forEach(r => { s[r.setting_key] = r.setting_value; });
    return s;
}

async function fetchGenieAcsSignalMap(pool) {
    const map = {};
    try {
        const { resolveAcsMode } = require('./dino_acs');
        const { mode: acsMode } = await resolveAcsMode(pool);
        if (acsMode === 'builtin') {
            const [rows] = await pool.query(
                'SELECT id, pppoe_username, rx_power, last_inform, wan_connections_json FROM acs_devices WHERE rx_power IS NOT NULL AND rx_power != ""'
            );
            const now = Date.now();
            for (const dev of rows) {
                const lastInformMs = dev.last_inform ? new Date(dev.last_inform).getTime() : 0;
                const status = (lastInformMs && (now - lastInformMs < 600000)) ? 'Up' : 'Down';
                const entry = { deviceId: dev.id, rx_power: dev.rx_power, status, lastInformMs };
                const usernames = new Set();
                if (dev.pppoe_username) usernames.add(dev.pppoe_username.trim());
                try {
                    const wans = JSON.parse(dev.wan_connections_json || '[]');
                    wans.forEach(w => { if (w && w.username) usernames.add(String(w.username).trim()); });
                } catch (_) {}
                for (const u of usernames) {
                    const key = u.toLowerCase();
                    if (!map[key] || entry.lastInformMs > map[key].lastInformMs) map[key] = entry;
                }
            }
            return map;
        }

        const s = await getAcsSettings(pool);
        if (!s.acs_url) return map;

        const customVParams = s.acs_vparams ? s.acs_vparams.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : [];
        const baseUrl = s.acs_url.replace(/\/+$/, '');
        const auth = s.acs_user ? { username: s.acs_user, password: s.acs_pass } : undefined;
        const pppoePath = (s.acs_path_pppoe || '').trim();
        const projSet = new Set([
            '_id', '_lastInform',
            'VirtualParameters.OpticalRXPower',
            'VirtualParameters.PPPUsername',
            'InternetGatewayDevice.WANDevice.1.WANConnectionDevice',
            ...customVParams
        ]);
        if (pppoePath) projSet.add(pppoePath);

        const res = await axios.get(`${baseUrl}/devices`, {
            params: { projection: [...projSet].join(',') },
            auth,
            timeout: 2500
        });
        if (!Array.isArray(res.data)) return map;

        const now = Date.now();
        for (const dev of res.data) {
            const rx = extractAcsRxPower(dev, customVParams);
            if (!rx) continue;

            const lastInformMs = dev._lastInform ? new Date(dev._lastInform).getTime() : 0;
            const status = (lastInformMs && (now - lastInformMs < 600000)) ? 'Up' : 'Down';
            const entry = { deviceId: dev._id, rx_power: rx, status, lastInformMs };

            const usernames = new Set();
            if (pppoePath) {
                const u = extractAcsVal(dev, pppoePath);
                if (u && typeof u === 'string') usernames.add(u.trim());
            }
            const vpUser = extractAcsVal(dev, 'VirtualParameters.PPPUsername');
            if (vpUser && typeof vpUser === 'string' && vpUser !== 'N/A') usernames.add(vpUser.trim());
            collectWcdUsernames(dev).forEach(u => usernames.add(u));

            for (const u of usernames) {
                const key = u.toLowerCase();
                if (!map[key] || entry.lastInformMs > map[key].lastInformMs) {
                    map[key] = entry;
                }
            }
        }
    } catch (e) {
        // Non-fatal: fallback cleanly
    }
    return map;
}

/**
 * Syncs a single OLT row via SNMP into hioso_onus.
 */
async function syncSingleOlt(pool, olt) {
    const helper = new HiosoOLT(olt.host, olt.community, olt.port);
    const brand = (olt.brand || 'HIOSO').toUpperCase().trim();
    const isCdata = brand === 'CDATA' || brand === 'C-DATA';
    const { onus, detectedProfile } = isCdata
        ? await helper.getCdataOnuList()
        : await helper.getOnuList(brand === 'HIOSO' ? (olt.last_profile || 'HIOSO_C') : olt.brand);

    if (detectedProfile && detectedProfile !== olt.last_profile && !isCdata) {
        await pool.query('UPDATE hioso_olts SET last_profile = ? WHERE id = ?', [detectedProfile, olt.id]);
    }

    await pool.query('DELETE FROM hioso_onus WHERE olt_id = ?', [olt.id]);
    if (onus.length > 0) {
        const values = onus.map(o => [olt.id, o.index, o.name, o.sn || 'Unknown', o.mac || '', o.tx_power, o.rx_power, o.status]);
        await pool.query(
            'INSERT INTO hioso_onus (olt_id, onu_index, name, sn, mac, tx_power, rx_power, status) VALUES ?',
            [values]
        );
    }
    return onus.length;
}

/**
 * Syncs one OLT by ID into hioso_onus.
 */
async function syncOltById(pool, oltId) {
    const [[olt]] = await pool.query('SELECT * FROM hioso_olts WHERE id = ? AND status = "active"', [oltId]);
    if (!olt) throw new Error('OLT tidak ditemukan atau nonaktif');
    return await syncSingleOlt(pool, olt);
}

/**
 * Syncs all active OLTs into hioso_onus (deduplicated if already running).
 */
async function syncActiveOlts(pool) {
    if (_oltSyncPromise) return await _oltSyncPromise;
    _lastOltBgSync = Date.now();
    _oltSyncPromise = (async () => {
        const [olts] = await pool.query('SELECT * FROM hioso_olts WHERE status = "active"');
        let totalOnus = 0;
        let successCount = 0;
        for (const olt of olts) {
            try {
                totalOnus += await syncSingleOlt(pool, olt);
                successCount++;
            } catch (err) {
                console.error(`[OLT SYNC HELPER] Error for ${olt.name}:`, err.message);
            }
        }
        return { successCount, totalOlts: olts.length, totalOnus };
    })();
    try {
        return await _oltSyncPromise;
    } finally {
        _oltSyncPromise = null;
    }
}

function matchOnuFromMap(onuMap, pppoe, name) {
    if (pppoe) {
        const p = pppoe.trim().toLowerCase();
        if (onuMap[p]) return onuMap[p];
        const shortUser = p.split('@')[0];
        if (shortUser && onuMap[shortUser]) return onuMap[shortUser];
    }
    if (name && onuMap[name.trim().toLowerCase()]) {
        return onuMap[name.trim().toLowerCase()];
    }
    return null;
}

/**
 * Enriches map/search customer rows with signal prioritizing OLT (hioso_onus),
 * falling back to GenieACS only if OLT has no matching ONU.
 * Triggers non-blocking background OLT sync when cache is >5 minutes old.
 */
async function enrichCustomersWithOnuSignal(pool, customers) {
    if (!Array.isArray(customers) || customers.length === 0) return;

    const [onusResult, acsMap] = await Promise.all([
        pool.query('SELECT name, rx_power, status, olt_id, onu_index, last_updated FROM hioso_onus'),
        fetchGenieAcsSignalMap(pool)
    ]);
    const onus = onusResult[0] || [];

    const onuMap = {};
    let newestOltTs = 0;
    for (const o of onus) {
        if (o.name) onuMap[o.name.trim().toLowerCase()] = o;
        const ts = o.last_updated ? new Date(o.last_updated).getTime() : 0;
        if (ts > newestOltTs) newestOltTs = ts;
    }

    const now = Date.now();
    if ((!newestOltTs || (now - newestOltTs > 300000)) && (now - _lastOltBgSync > 180000)) {
        syncActiveOlts(pool).catch(err => console.error('[BG OLT SYNC]', err.message));
    }

    for (const c of customers) {
        const onu = matchOnuFromMap(onuMap, c.pppoe_username, c.name);
        const acs = matchOnuFromMap(acsMap, c.pppoe_username, c.name);

        c.olt_id = onu ? onu.olt_id : null;
        c.onu_index = onu ? onu.onu_index : null;

        let redaman = onu ? onu.rx_power : 'N/A';
        let onuStatus = onu ? onu.status : 'N/A';

        if (!onu && acs) {
            redaman = acs.rx_power;
            onuStatus = acs.status;
        }

        c.redaman = redaman;
        c.rx_power = redaman !== 'N/A' ? redaman : (c.rx_power || null);
        c.onu_status = onuStatus;
    }
}

async function findOnuRowInDb(pool, { olt_id, index, pppoe, customer_name }) {
    const candidates = [];
    if (pppoe) {
        const p = pppoe.trim();
        candidates.push(p);
        const shortUser = p.split('@')[0];
        if (shortUser && shortUser !== p) candidates.push(shortUser);
    }
    if (customer_name) candidates.push(customer_name.trim());

    if (candidates.length > 0) {
        const placeholders = candidates.map(() => '?').join(',');
        const params = olt_id ? [olt_id, ...candidates] : candidates;
        const sql = olt_id
            ? `SELECT olt_id, onu_index, name, rx_power, status FROM hioso_onus WHERE olt_id = ? AND LOWER(TRIM(name)) IN (${placeholders.replace(/\?/g, 'LOWER(?)')}) ORDER BY status DESC, last_updated DESC LIMIT 1`
            : `SELECT olt_id, onu_index, name, rx_power, status FROM hioso_onus WHERE LOWER(TRIM(name)) IN (${placeholders.replace(/\?/g, 'LOWER(?)')}) ORDER BY status DESC, last_updated DESC LIMIT 1`;
        const [[byName]] = await pool.query(sql, params);
        if (byName) return byName;
    }

    if (olt_id && index) {
        const [[byIdx]] = await pool.query(
            'SELECT olt_id, onu_index, name, rx_power, status FROM hioso_onus WHERE olt_id = ? AND onu_index = ?',
            [olt_id, index]
        );
        if (byIdx) return byIdx;
    }
    return null;
}

/**
 * Fetches live RX power & status directly from OLT (walking 1 OLT on force=1 or when single-get fails),
 * with GenieACS fallback only if no OLT data is available.
 */
async function getRealtimeOnuInfo(pool, { olt_id, index, pppoe, customer_name, refresh = false, force = false }) {
    // 1. Fast single-ONU SNMP query first when not force-walking (e.g. map popup)
    if (olt_id && index && !force) {
        try {
            const [[olt]] = await pool.query('SELECT * FROM hioso_olts WHERE id = ?', [olt_id]);
            if (olt && olt.status === 'active') {
                const brand = (olt.brand || 'HIOSO').toUpperCase().trim();
                const isCdata = brand === 'CDATA' || brand === 'C-DATA';
                const profileName = isCdata ? 'CDATA' : (olt.last_profile || (brand !== 'HIOSO' ? brand : 'HIOSO_C'));
                const helper = new HiosoOLT(olt.host, olt.community, olt.port);
                const live = await helper.getOnuData(index, profileName);
                if (live && live.rx_power !== undefined && live.rx_power !== '0.00') {
                    await pool.query(
                        'UPDATE hioso_onus SET rx_power = ?, status = ?, last_updated = NOW() WHERE olt_id = ? AND onu_index = ?',
                        [live.rx_power, live.status, olt_id, index]
                    );
                    return { success: true, rx_power: live.rx_power, status: live.status, olt_id, onu_index: index, source: 'olt', live: true };
                }
            }
        } catch (e) {
            console.warn('[LIVE ONU INFO] Single OLT get failed, falling back to full OLT sync:', e.message);
        }
    }

    // 2. Full OLT SNMP walk (1 OLT if olt_id known, else active OLTs) when force=1 or single-get failed/missing
    try {
        if (olt_id) {
            await syncOltById(pool, olt_id);
        } else {
            await syncActiveOlts(pool);
        }
        const syncedOnu = await findOnuRowInDb(pool, { olt_id, index, pppoe, customer_name });
        if (syncedOnu) {
            return {
                success: true,
                rx_power: syncedOnu.rx_power,
                status: syncedOnu.status,
                olt_id: syncedOnu.olt_id,
                onu_index: syncedOnu.onu_index,
                source: 'olt-sync',
                live: true
            };
        }
    } catch (e) {
        console.warn('[LIVE ONU INFO] OLT sync failed:', e.message);
    }

    // 3. Fallback to Built-in Dino-ACS or GenieACS if OLT did not return this ONU
    if (pppoe) {
        try {
            const { resolveAcsMode, getDeviceByPppoe, queueDeviceTask } = require('./dino_acs');
            const { mode: acsMode } = await resolveAcsMode(pool);
            if (acsMode === 'builtin') {
                let dev = await getDeviceByPppoe(pool, pppoe);
                let gotLiveAcs = false;
                if (dev && (refresh || force)) {
                    const taskRes = await queueDeviceTask(pool, dev.id, 'refresh', {}, true, 2500);
                    gotLiveAcs = Boolean(taskRes && taskRes.completed && taskRes.success);
                    dev = await getDeviceByPppoe(pool, pppoe);
                }
                if (dev && dev.rx_power) {
                    const lastInformMs = dev.last_inform ? new Date(dev.last_inform).getTime() : 0;
                    const status = (lastInformMs && (Date.now() - lastInformMs < 600000)) ? 'Up' : 'Down';
                    return { success: true, rx_power: dev.rx_power, status, source: 'dino_acs', live: gotLiveAcs };
                }
            } else {
                const s = await getAcsSettings(pool);
                if (s.acs_url) {
                const baseUrl = s.acs_url.replace(/\/+$/, '');
                const auth = s.acs_user ? { username: s.acs_user, password: s.acs_pass } : undefined;
                const customVParams = s.acs_vparams ? s.acs_vparams.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : [];
                const pppoePath = (s.acs_path_pppoe || '').trim();

                const orConds = [
                    { 'VirtualParameters.PPPUsername': pppoe },
                    { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username': pppoe },
                    { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username': pppoe },
                    { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username': pppoe },
                    { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Username': pppoe }
                ];
                if (pppoePath) orConds.unshift({ [pppoePath]: pppoe });

                const findRes = await axios.get(`${baseUrl}/devices`, {
                    params: { query: JSON.stringify({ $or: orConds }) },
                    auth,
                    timeout: 4000
                });

                let dev = Array.isArray(findRes.data) ? findRes.data[0] : null;
                let gotLiveAcs = false;
                if (dev && (refresh || force)) {
                    const rawHit = findDevRawRx(dev);
                    const targetObj = rawHit ? rawHit.path : 'VirtualParameters.OpticalRXPower';
                    try {
                        const taskRes = await axios.post(
                            `${baseUrl}/devices/${encodeURIComponent(dev._id)}/tasks`,
                            { name: 'refreshObject', objectName: targetObj },
                            { params: { connection_request: '' }, auth, timeout: 6000 }
                        );
                        if (taskRes.status === 200) gotLiveAcs = true;
                        const reRes = await axios.get(`${baseUrl}/devices`, {
                            params: { query: JSON.stringify({ _id: dev._id }) },
                            auth,
                            timeout: 3000
                        });
                        if (Array.isArray(reRes.data) && reRes.data[0]) dev = reRes.data[0];
                    } catch (_) {
                        // Ignore connection_request cooldown/timeout; use latest ACS value
                    }
                }

                if (dev) {
                    const rx = extractAcsRxPower(dev, customVParams);
                    const lastInformMs = dev._lastInform ? new Date(dev._lastInform).getTime() : 0;
                    const status = (lastInformMs && (Date.now() - lastInformMs < 600000)) ? 'Up' : 'Down';
                    if (rx) {
                        return { success: true, rx_power: rx, status, source: 'genieacs', live: gotLiveAcs };
                    }
                }
                }
            }
        } catch (e) {
            console.warn('[LIVE ONU INFO] GenieACS lookup failed:', e.message);
        }
    }

    // 4. Last fallback: cached hioso_onus row
    const cached = await findOnuRowInDb(pool, { olt_id, index, pppoe, customer_name });
    if (cached) {
        return {
            success: true,
            rx_power: cached.rx_power,
            status: cached.status,
            olt_id: cached.olt_id,
            onu_index: cached.onu_index,
            source: 'cache',
            live: false
        };
    }

    return { success: false, message: 'Data redaman ONT tidak ditemukan di OLT' };
}

module.exports = HiosoOLT;
module.exports.CDATA_OIDS = CDATA_OIDS;
module.exports.syncOltById = syncOltById;
module.exports.syncActiveOlts = syncActiveOlts;
module.exports.enrichCustomersWithOnuSignal = enrichCustomersWithOnuSignal;
module.exports.getRealtimeOnuInfo = getRealtimeOnuInfo;
