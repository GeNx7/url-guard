'use strict';

const fs = require('fs');
const path = require('path');
const { encrypt, decrypt } = require('../auth/crypto');

const FILE = path.join(__dirname, '..', '..', 'data', 'proxy-state.json');

/**
 * URL'yi şifresi çözülmüş kimlik bilgileriyle güvenle oluşturur.
 */
function _buildUrl(proxy) {
    const auth = proxy.username
        ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password || '')}@`
        : '';
    return `${proxy.protocol}://${auth}${proxy.host}:${proxy.port}`;
}

/**
 * Şifreli veya eski düz metin değeri çözer.
 */
function _safeDecrypt(value) {
    if (!value) return '';
    try {
        return decrypt(value);
    } catch {
        return value; // şifresiz eski kayıt uyumluluğu
    }
}

/**
 * Seçilen proxy'yi süreçler arasında korur.
 * Proxy kullanıcı adı ve şifresi diskte ASLA düz metin saklanmaz;
 * AES-256-GCM ile şifrelenir.
 */
function load() {
    try {
        const raw = fs.readFileSync(FILE, 'utf8');
        const data = JSON.parse(raw);
        if (!data?.host || !data?.port) return null;

        const username = data.username ? _safeDecrypt(data.username) : '';
        const password = data.password ? _safeDecrypt(data.password) : '';
        const protocol = data.protocol || 'http';
        const port = Number(data.port);
        const host = String(data.host);

        const proxy = {
            protocol,
            host,
            port,
            username,
            password,
            savedAt: data.savedAt,
        };
        proxy.url = _buildUrl(proxy);
        return proxy;
    } catch {
        return null;
    }
}

function save(proxy) {
    if (!proxy?.host || !proxy?.port) return;
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });

        const payload = {
            protocol: proxy.protocol || 'http',
            host: proxy.host,
            port: proxy.port,
            // Credentials şifrelenmiş olarak saklanır
            username: proxy.username ? encrypt(proxy.username) : '',
            password: proxy.password ? encrypt(proxy.password) : '',
            savedAt: new Date().toISOString(),
        };

        fs.writeFileSync(FILE, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
        // disk hatası botu durdurmasın
    }
}

function clear() {
    try {
        fs.unlinkSync(FILE);
    } catch {
        // dosya yoksa yoksay
    }
}

module.exports = { load, save, clear, FILE };
