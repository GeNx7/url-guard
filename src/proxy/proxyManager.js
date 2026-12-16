const axios = require('axios');
const WebSocket = require('ws');
const Settings = require('../config/settings');
const logger = require('../logs/logger');
const { fetchProxies } = require('./proxyApi');
const { createAgent, createWsAgent, createAxiosAgents, isSocks } = require('./agents');
const { evaluateProxyRisk, normalizeAsn, normalizeCountry } = require('./proxyRisk');
const proxyStore = require('./proxyStore');
const mapLimit = require('../utils/mapLimit');
const sleep = require('../utils/sleep');

const GATEWAY_WS = 'wss://gateway.discord.gg/?v=9&encoding=json';

function firstIp(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const match = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    return match ? match[0] : text.split(/[\s,;]+/)[0];
}

function parseIpInfo(data) {
    if (!data || typeof data !== 'object') return null;
    if (data.success === false) return null;

    const connection = data.connection || {};
    const rawAsn = data.asn || connection.asn || data.as || '';
    const org =
        data.org ||
        connection.org ||
        connection.isp ||
        data.isp ||
        (typeof data.as === 'string' ? data.as : '') ||
        '';

    return {
        ip: firstIp(data.ip || data.query || data.origin || data.ip_address || ''),
        country: normalizeCountry(
            data.country_code || data.countryCode || connection.country_code || '',
        ),
        asn: normalizeAsn(rawAsn),
        org: String(org || '').trim(),
        isp: String(data.isp || connection.isp || '').trim(),
        hosting: typeof data.hosting === 'boolean' ? data.hosting : undefined,
        proxyFlag: data.proxy === true,
    };
}


function isDiscordGatewayUrl(url) {
    return /discord\.com\/api\/v\d+\/gateway/i.test(String(url || ''));
}

class ProxyManager {
    constructor() {
        this.proxies = [];
        this.current = null;
        this.agents = {};
        this.lastRefresh = 0;
        this.lastInspection = null;
        this.refreshTimer = null;
    }

    get enabled() {
        return Settings.Proxy.Enabled;
    }

    async init() {
        if (!this.enabled) {
            logger.info('Proxy devre dışı; doğrudan bağlantı kullanılacak.');
            return;
        }

        await this.refresh();

        if (this.proxies.length === 0) {
            if (Settings.Proxy.Strict) {
                throw new Error(
                    'Proxy açık ama liste boş. PROXY_SOURCES / PROXY_LIST ayarlarını kontrol et.',
                );
            }
            logger.warn('Proxy listesi boş; doğrudan bağlantı kullanılacak.');
            return;
        }

        // Sticky: önce diskte kayıtlı proxy'yi dene. QR/token alma ile bot
        // aynı çıkış IP'sini kullansın diye seçim süreçler arasında saklanır.
        if (Settings.Proxy.Sticky) {
            const saved = proxyStore.load();
            if (saved && !Settings.Proxy.AllowSocks && isSocks(saved)) {
                proxyStore.clear();
                logger.warn('Kayıtlı SOCKS proxy atlandı; HTTP/HTTPS proxy aranacak.');
            } else if (saved) {
                const check = await this.test(saved);
                if (!check.ok) {
                    proxyStore.clear();
                    logger.warn(`Kayıtlı proxy öldü: ${this.mask(saved)} (${check.error})`);
                } else {
                    const safety = await this.checkSafety(saved, 'kayıtlı proxy');
                    if (safety.allowed) {
                        this.current = saved;
                        this.agents = createAxiosAgents(saved);
                        const detail = safety.inspection?.ip
                            ? `, çıkış ${this.describeInspection(safety.inspection)}`
                            : '';
                        logger.info(
                            `Kayıtlı proxy korunuyor: ${this.mask(saved)} (${check.ms}ms${detail})`,
                        );
                    } else {
                        proxyStore.clear();
                    }
                }
            }
        }

        if (!this.current) {
            this.current = await this.pickHealthy();
            if (this.current && Settings.Proxy.Sticky) {
                proxyStore.save(this.current);
            }
        }

        if (this.current) {
            this.agents = createAxiosAgents(this.current);
            logger.info(`Proxy seçildi: ${this.mask(this.current)}`);
            if (isSocks(this.current)) {
                logger.warn(
                    'Seçilen proxy SOCKS. Discord.js-selfbot REST tarafı SOCKS desteklemiyor; ' +
                    'REST doğrudan gider, gateway proxy üzerinden bağlanır.',
                );
            }
        } else if (Settings.Proxy.Strict) {
            throw new Error(
                'Güvenli ve sağlıklı proxy bulunamadı. Ücretsiz datacenter proxy\'leri ' +
                'hesabı riske attığı için strict modda reddedilir. Ev IP\'si kullan ' +
                '(PROXY_ENABLED=false) veya statik residential/ISP proxy tanımla. ' +
                'Adayları görmek için `npm run proxy:check` çalıştır.',
            );
        } else {
            logger.warn('Sağlıklı proxy bulunamadı; doğrudan bağlantı kullanılacak.');
        }

        this.refreshTimer = setInterval(() => {
            this.refresh()
                .then(async () => {
                    if (!this.current) return;
                    const check = await this.test(this.current);
                    if (!check.ok) {
                        logger.error(
                            `Aktif proxy öldü: ${this.mask(this.current)} (${check.error}). ` +
                            'Yeni proxy için süreç yeniden başlatılmalı.',
                        );
                        proxyStore.clear();
                        if (Settings.Proxy.RestartOnDead) {
                            setTimeout(() => process.exit(3), 1000);
                        }
                        return;
                    }

                    const safety = await this.checkSafety(this.current, 'aktif proxy');
                    if (safety.allowed) return;

                    proxyStore.clear();
                    if (Settings.Proxy.RestartOnDead) {
                        logger.error('Aktif proxy güvenlik kontrolünü kaybetti; süreç yeniden başlatılıyor.');
                        setTimeout(() => process.exit(3), 1000);
                    }
                })
                .catch(error => logger.warn(`Proxy listesi yenilenemedi: ${error.message}`));
        }, Settings.Proxy.RefreshIntervalMs);
        if (typeof this.refreshTimer.unref === 'function') this.refreshTimer.unref();
    }

    async refresh() {
        this.proxies = await fetchProxies();
        this.lastRefresh = Date.now();
        logger.info(`Proxy listesi: ${this.proxies.length} adet.`);
    }

    async pickHealthy() {
        const usable = Settings.Proxy.AllowSocks
            ? this.proxies
            : this.proxies.filter(proxy => !isSocks(proxy));
        const limit = Math.min(usable.length, Settings.Proxy.MaxTest);
        const candidates = usable.slice(0, limit);

        if (!Settings.Proxy.AllowSocks) {
            logger.info('SOCKS proxy\'ler atlandı (REST tarafı desteklemiyor).');
        }
        logger.info(`Proxy taranıyor: ${candidates.length} aday...`);
        const results = await mapLimit(candidates, Settings.Proxy.Concurrency, async proxy => ({
            proxy,
            ...(await this.test(proxy)),
        }));

        const healthy = results
            .filter(result => result.ok)
            .sort((a, b) => a.ms - b.ms);

        logger.info(`Proxy taraması: ${healthy.length}/${candidates.length} REST sağlıklı.`);

        if (healthy.length === 0) return null;

        // En hızlı adaylardan gateway WebSocket ve güvenlik kontrolünü geçen
        // ilkini seç. Risk kontrolü kapalıysa yalnızca REST/WS yeterlidir.
        for (const result of healthy.slice(0, Math.min(8, healthy.length))) {
            let ws = null;
            if (Settings.Proxy.RequireWs) {
                ws = await this.testWebSocket(result.proxy);
                if (!ws.ok) {
                    logger.warn(
                        `Proxy WS başarısız: ${this.mask(result.proxy)} (${ws.error})`,
                    );
                    continue;
                }
            }

            const safety = await this.checkSafety(result.proxy, 'aday proxy');
            if (!safety.allowed) continue;

            const inspection = safety.inspection;
            const wsLabel = ws ? `, WS ${ws.ms}ms` : '';
            const exitLabel = inspection?.ip
                ? `, çıkış ${this.describeInspection(inspection)}`
                : '';
            logger.info(
                `Proxy sağlıklı: ${this.mask(result.proxy)} ` +
                `(REST ${result.ms}ms${wsLabel}${exitLabel})`,
            );
            return result.proxy;
        }

        return null;
    }

    describeInspection(info) {
        if (!info) return 'bilinmiyor';
        const parts = [info.ip, info.country, info.asn, info.org].filter(Boolean);
        if (info.stable === false && info.samples?.length > 1) parts.push('IP değişken');
        if (info.ok === false && info.reasons?.length) parts.push(info.reasons.join('; '));
        return parts.join(' / ');
    }

    /**
     * Proxy güvenlik kontrolünü uygular. PROXY_RISK_CHECK kapalıysa atlanır.
     * Strict modda riskli proxy reddedilir; non-strict modda yalnızca uyarı verilir.
     */
    async checkSafety(proxy, context = 'proxy') {
        if (!Settings.Proxy.RiskCheck) {
            return { allowed: true, inspection: null };
        }

        const inspection = await this.inspectProxy(proxy);
        this.lastInspection = inspection;

        if (inspection.ok) {
            logger.info(`Proxy güvenli (${context}): ${this.describeInspection(inspection)}`);
            return { allowed: true, inspection };
        }

        const detail = inspection.reasons.join('; ');
        if (Settings.Proxy.Strict) {
            logger.error(`Proxy güvenlik kontrolü başarısız (${context}): ${detail}`);
            return { allowed: false, inspection };
        }

        logger.warn(
            `Proxy güvenlik uyarısı (${context}): ${detail}. ` +
            'PROXY_STRICT=false olduğu için yine de kullanılıyor.',
        );
        return { allowed: true, inspection };
    }

    /**
     * Aynı proxy üzerinden birkaç kez çıkış IP'si ölçer; IP stabilitesi,
     * ülke, ASN ve datacenter/barındırma riskini değerlendirir.
     */
    async inspectProxy(proxy) {
        const checks = Settings.Proxy.IpStabilityChecks;
        const samples = [];
        let lastError = null;

        for (let index = 0; index < checks; index++) {
            if (index > 0) await sleep(Settings.Proxy.IpStabilityDelayMs);

            const info = await this.lookupExit(proxy);
            if (!info.ok) {
                lastError = info.error;
                break;
            }
            samples.push(info);
        }

        if (samples.length === 0) {
            const inspection = {
                ok: false,
                reliable: false,
                stable: false,
                reasons: [`Çıkış IP kontrolü başarısız: ${lastError || 'bilinmiyor'}`],
                samples: [],
            };
            this.lastInspection = inspection;
            return inspection;
        }

        const unique = [...new Set(samples.map(sample => sample.ip).filter(Boolean))];
        const stable = unique.length === 1;
        const primary = samples[0];
        const risk = evaluateProxyRisk(primary, {
            expectedCountry: Settings.Proxy.ExpectedCountry,
            blockedAsns: Settings.Proxy.BlockedAsns,
            blockHosting: Settings.Proxy.BlockHosting,
            requireInfo: Settings.Proxy.RiskRequireInfo,
        });

        const reasons = [...risk.reasons];
        if (!stable) reasons.push(`Çıkış IP değişken: ${unique.join(', ') || 'bilinmiyor'}`);
        if (samples.length < checks) {
            reasons.push(`IP kontrolü tamamlanamadı (${samples.length}/${checks})`);
        }

        const inspection = {
            ok: reasons.length === 0,
            reliable: true,
            stable,
            reasons,
            ip: primary.ip,
            country: primary.country,
            asn: primary.asn,
            org: primary.org,
            hosting: risk.hosting,
            samples: samples.map(sample => ({
                ip: sample.ip,
                country: sample.country,
                asn: sample.asn,
                org: sample.org,
            })),
        };

        this.lastInspection = inspection;
        return inspection;
    }

    /**
     * Proxy üzerinden çıkış IP'sini ve varsa ülke/ASN/organizasyon bilgisini
     * alır. İlk servis çalışmazsa ipify + ipwho.is / ip-api yedekleri denenir.
     */
    async lookupExit(proxy) {
        const first = await this.tryIpLookup(Settings.Proxy.IpCheckUrl, proxy);
        if (first.ok) return first;

        const ipify = await this.tryIpLookup('https://api.ipify.org?format=json', proxy);
        if (!ipify.ok || !ipify.ip) {
            return {
                ok: false,
                error: first.error || ipify.error || 'IP bilgi servisi yanıt vermedi',
            };
        }

        const who = await this.tryIpLookup(
            `https://ipwho.is/${encodeURIComponent(ipify.ip)}`,
            null,
        );
        if (who.ok) return who;

        const api = await this.tryIpLookup(
            `http://ip-api.com/json/${encodeURIComponent(ipify.ip)}` +
                '?fields=status,countryCode,as,org,hosting,proxy,mobile,query',
            null,
        );
        if (api.ok) return api;

        // En azından IP'yi döndür; eksik ülke/ASN risk kontrolünde yakalanır.
        return ipify;
    }

    async tryIpLookup(url, proxy) {
        const agents = proxy ? createAxiosAgents(proxy) : {};
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), Settings.Proxy.TimeoutMs);

        try {
            const response = await axios.get(url, {
                timeout: Settings.Proxy.TimeoutMs,
                signal: controller.signal,
                proxy: false,
                ...agents,
                validateStatus: status => status >= 200 && status < 400,
                headers: {
                    Accept: 'application/json, text/plain, */*',
                    'User-Agent': 'URL-Guard/1.0',
                },
            });

            let data = response.data;
            if (typeof data === 'string') {
                try {
                    data = JSON.parse(data);
                } catch {
                    data = { ip: data };
                }
            }

            const info = parseIpInfo(data);
            if (!info?.ip) return { ok: false, error: 'IP alanı bulunamadı' };
            return { ok: true, ...info };
        } catch (error) {
            return { ok: false, error: error.message };
        } finally {
            clearTimeout(abortTimer);
        }
    }

    async test(proxy) {
        const started = Date.now();
        const agents = createAxiosAgents(proxy);
        const controller = new AbortController();
        // Bazı proxy'lerde TCP/TLS bağlantısı axios timeout'unu aşabiliyor;
        // abort ile kesin süre sınırı uygula.
        const abortTimer = setTimeout(() => controller.abort(), Settings.Proxy.TimeoutMs);
        try {
            const response = await axios.get(Settings.Proxy.HealthcheckUrl, {
                timeout: Settings.Proxy.TimeoutMs,
                signal: controller.signal,
                proxy: false,
                ...agents,
                validateStatus: status => status >= 200 && status < 400,
                headers: {
                    Accept: '*/*',
                    'User-Agent': 'URL-Guard/1.0',
                },
            });

            const ms = Date.now() - started;

            if (isDiscordGatewayUrl(Settings.Proxy.HealthcheckUrl)) {
                const gateway = response.data?.url;
                if (typeof gateway !== 'string' || !gateway.startsWith('wss://')) {
                    return {
                        ok: false,
                        ms,
                        error: 'Discord gateway yanıtı geçersiz',
                    };
                }
                return { ok: true, ms, target: new URL(gateway).host, gateway };
            }

            return {
                ok: true,
                ms,
                ip: this.extractIp(response.data),
            };
        } catch (error) {
            return {
                ok: false,
                ms: Date.now() - started,
                error: error.message,
            };
        } finally {
            clearTimeout(abortTimer);
        }
    }

    /**
     * Proxy üzerinden Discord gateway'ye bağlanıp HELLO (op 10) bekler.
     * Token göndermez; sadece WS yolunun çalıştığını doğrular.
     *
     * @param {object} proxy
     * @returns {Promise<{ok: boolean, ms: number, error?: string, heartbeat?: number}>}
     */
    testWebSocket(proxy) {
        return new Promise(resolve => {
            const started = Date.now();
            let settled = false;
            let timer = null;
            let ws = null;

            const finish = result => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                try {
                    // close() el sıkışması beklerse süreç asılı kalabilir.
                    ws?.terminate();
                } catch {
                    // yoksay
                }
                resolve({ ...result, ms: Date.now() - started });
            };

            try {
                ws = new WebSocket(GATEWAY_WS, {
                    agent: createAgent(proxy),
                    handshakeTimeout: Settings.Proxy.TimeoutMs,
                });
            } catch (error) {
                resolve({ ok: false, ms: 0, error: error.message });
                return;
            }

            timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), Settings.Proxy.TimeoutMs + 4000);

            ws.on('message', data => {
                try {
                    const message = JSON.parse(data.toString());
                    if (message.op === 10) {
                        finish({ ok: true, heartbeat: message.d?.heartbeat_interval });
                    }
                } catch {
                    // yoksay
                }
            });

            ws.on('error', error => finish({ ok: false, error: error.message }));
            ws.on('close', code => {
                if (!settled) finish({ ok: false, error: `close ${code}` });
            });
        });
    }

    async testAll({ websocket = false, limit = null } = {}) {
        if (!this.enabled) return [];
        if (this.proxies.length === 0) await this.refresh();

        const usable = Settings.Proxy.AllowSocks
            ? this.proxies
            : this.proxies.filter(proxy => !isSocks(proxy));
        const max = Number.isFinite(limit) ? limit : Settings.Proxy.MaxTest;
        const items = usable.slice(0, max);

        return mapLimit(items, Settings.Proxy.Concurrency, async proxy => {
            const rest = await this.test(proxy);
            if (!websocket || !rest.ok) return { proxy, ...rest, wsOk: false };

            const ws = await this.testWebSocket(proxy);
            return {
                proxy,
                ...rest,
                wsOk: ws.ok,
                wsMs: ws.ms,
                wsError: ws.error,
            };
        });
    }

    extractIp(data) {
        if (typeof data === 'string') return data.trim().slice(0, 120);
        if (data?.ip) return data.ip;
        if (data?.origin) return data.origin;
        if (data?.query) return data.query;
        try {
            return JSON.stringify(data).slice(0, 120);
        } catch {
            return '?';
        }
    }

    mask(proxy) {
        if (!proxy) return '(yok)';
        return `${proxy.protocol}://${proxy.username ? '***@' : ''}${proxy.host}:${proxy.port}`;
    }

    getHttpAgentOption() {
        if (!this.current) return undefined;
        if (isSocks(this.current)) return undefined;
        return { uri: this.current.url };
    }

    getWsAgent() {
        return this.current ? createWsAgent(this.current) : undefined;
    }

    getAxiosAgents() {
        return this.current ? this.agents : {};
    }

    getInfo() {
        return this.current;
    }

    getLastInspection() {
        return this.lastInspection;
    }
}

module.exports = new ProxyManager();
