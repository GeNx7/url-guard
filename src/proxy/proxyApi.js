const axios = require('axios');
const Settings = require('../config/settings');
const logger = require('../logs/logger');

const ALLOWED_PROTOCOLS = new Set(['http', 'https', 'socks4', 'socks5']);
const HOST_RE = /^[a-zA-Z0-9._:[\]-]+$/;

function normalizeProtocol(value) {
    let protocol = String(value || 'http').toLowerCase().trim();
    protocol = protocol.replace(/:$/, '');
    if (protocol === 'socks5h') protocol = 'socks5';
    if (protocol === 'socks4a') protocol = 'socks4';
    return ALLOWED_PROTOCOLS.has(protocol) ? protocol : 'http';
}

function buildProxyUrl({ protocol, host, port, username, password }) {
    const auth = username
        ? `${encodeURIComponent(username)}:${encodeURIComponent(password || '')}@`
        : '';
    const safeHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return `${protocol}://${auth}${safeHost}:${port}`;
}

function normalizeProxy({ protocol, host, port, username, password }) {
    if (!host) return null;
    const cleanHost = String(host).trim().replace(/^\[|\]$/g, '');
    const cleanPort = parseInt(port, 10);
    if (!cleanHost || !HOST_RE.test(cleanHost)) return null;
    if (!Number.isFinite(cleanPort) || cleanPort < 1 || cleanPort > 65535) return null;

    const normalized = {
        protocol: normalizeProtocol(protocol),
        host: cleanHost,
        port: cleanPort,
        username: username ? String(username) : '',
        password: password ? String(password) : '',
    };

    normalized.url = buildProxyUrl(normalized);
    return normalized;
}

function parseProxyString(input) {
    let raw = String(input || '').trim();
    if (!raw || raw.startsWith('#')) return null;
    raw = raw.replace(/^["'`]|["'`]$/g, '').trim();

    if (raw.includes('://')) {
        try {
            const url = new URL(raw);
            return normalizeProxy({
                protocol: url.protocol.replace(':', ''),
                host: url.hostname,
                port: url.port,
                username: decodeURIComponent(url.username || ''),
                password: decodeURIComponent(url.password || ''),
            });
        } catch {
            return null;
        }
    }

    if (raw.includes('@')) {
        const at = raw.lastIndexOf('@');
        const auth = raw.slice(0, at);
        const hostPort = raw.slice(at + 1);
        const [username, ...passwordParts] = auth.split(':');
        const [host, port] = hostPort.split(':');
        return normalizeProxy({ protocol: 'http', host, port, username, password: passwordParts.join(':') });
    }

    const parts = raw.split(':');
    if (parts.length === 2) {
        return normalizeProxy({ protocol: 'http', host: parts[0], port: parts[1] });
    }
    if (parts.length >= 3) {
        const host = parts[0];
        const port = parts[1];
        const username = parts[2];
        const password = parts.slice(3).join(':');
        return normalizeProxy({ protocol: 'http', host, port, username, password });
    }

    return null;
}

function parseProxyObject(value) {
    if (typeof value === 'string') return parseProxyString(value);
    if (!value || typeof value !== 'object') return null;

    const nestedAuth = value.auth || value.credentials || {};
    const protocol = value.protocol || value.proxy_type || value.type || value.scheme || 'http';
    let username = value.username || value.user || value.login || nestedAuth.username || nestedAuth.user || '';
    let password = value.password || value.pass || value.pwd || nestedAuth.password || nestedAuth.pass || '';
    let host = value.host || value.ip || value.hostname || value.server || value.address || value.host_ip || '';
    let port = value.port || value.port_int || value.server_port;

    const rawProxy = value.url || value.proxy || value.proxy_url;
    if (rawProxy && (typeof rawProxy === 'string')) {
        if (rawProxy.includes('://') || rawProxy.includes('@') || rawProxy.split(':').length === 2) {
            const parsed = parseProxyString(rawProxy);
            if (parsed) {
                if (username && !parsed.username) parsed.username = String(username);
                if (password && !parsed.password) parsed.password = String(password);
                if (parsed.username || parsed.password) parsed.url = buildProxyUrl(parsed);
                return parsed;
            }
        }
    }

    return normalizeProxy({ protocol, host, port, username, password });
}

function parseText(text) {
    return String(text || '')
        .split(/[\r\n,;]+/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .map(parseProxyString)
        .filter(Boolean);
}

function isJsonPayload(data, contentType = '') {
    if (data && typeof data === 'object') return true;
    return String(contentType).toLowerCase().includes('json');
}

function parseJson(data) {
    if (typeof data === 'string') return parseText(data);

    if (Array.isArray(data)) {
        return data.map(parseProxyObject).filter(Boolean);
    }

    const candidates =
        data?.proxies ||
        data?.data ||
        data?.results ||
        data?.list ||
        data?.items ||
        data?.rows ||
        data?.proxy_list;

    if (Array.isArray(candidates)) {
        return candidates.map(parseProxyObject).filter(Boolean);
    }
    if (typeof candidates === 'string') {
        return parseText(candidates);
    }
    if (candidates && typeof candidates === 'object') {
        return parseJson(candidates);
    }

    if (data.host || data.ip || data.hostname || data.proxy || data.proxy_url || data.url) {
        const single = parseProxyObject(data);
        return single ? [single] : [];
    }

    return [];
}

function dedupe(proxies) {
    const seen = new Set();
    return proxies.filter(proxy => {
        if (!proxy?.url || seen.has(proxy.url)) return false;
        seen.add(proxy.url);
        return true;
    });
}

function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
}

async function fetchRemoteList(url, { apiKey = '' } = {}) {
    const response = await axios.get(url, {
        timeout: Settings.Proxy.TimeoutMs,
        proxy: false,
        validateStatus: () => true,
        maxContentLength: 10 * 1024 * 1024,
        headers: {
            Accept: 'application/json, text/plain, */*',
            'User-Agent': 'URL-Guard/1.0',
            ...(apiKey
                ? {
                    Authorization: `Bearer ${apiKey}`,
                    'X-API-Key': apiKey,
                }
                : {}),
        },
    });

    if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status}`);
    }

    const format = Settings.Proxy.Format;
    const contentType = response.headers?.['content-type'] || '';
    const json = format === 'json' || (format === 'auto' && isJsonPayload(response.data, contentType));

    return json ? parseJson(response.data) : parseText(response.data);
}

async function fetchProxies() {
    const manual = Settings.Proxy.List ? parseText(Settings.Proxy.List) : [];
    const fetched = [];

    for (const source of Settings.Proxy.Sources || []) {
        try {
            const parsed = await fetchRemoteList(source);
            fetched.push(...parsed);
            logger.info(`Proxy kaynağı: ${parsed.length} adet (${source})`);
        } catch (error) {
            logger.warn(`Proxy kaynağı okunamadı (${source}): ${error.message}`);
        }
    }

    if (Settings.Proxy.ApiUrl) {
        try {
            const parsed = await fetchRemoteList(Settings.Proxy.ApiUrl, {
                apiKey: Settings.Proxy.ApiKey,
            });
            fetched.push(...parsed);
            logger.info(`Proxy API'den ${parsed.length} proxy alındı.`);
        } catch (error) {
            logger.warn(`Proxy API okunamadı: ${error.message}`);
        }
    }

    // Manuel liste her zaman önce denenir; geri kalanı her yenilemede karıştırılır.
    shuffle(fetched);
    return dedupe([...manual, ...fetched]);
}

module.exports = {
    fetchProxies,
    fetchRemoteList,
    parseProxyString,
    parseProxyObject,
    parseText,
    parseJson,
    normalizeProxy,
    buildProxyUrl,
};
