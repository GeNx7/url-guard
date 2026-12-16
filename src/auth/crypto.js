'use strict';

const crypto = require('crypto');
const Settings = require('../config/settings');

const VERSION = 'v1';

function getKey() {
    const key = Settings.EncryptionKey;
    if (!/^[0-9a-f]{64}$/i.test(key)) {
        throw new Error(
            'ENCRYPTION_KEY geçersiz. 64 karakterlik hex (32 byte) olmalı. ' +
            'Üretmek için: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
        );
    }
    return Buffer.from(key, 'hex');
}

/**
 * AES-256-GCM ile metni şifreler.
 * Format: v1:<iv base64>:<auth tag base64>:<ciphertext base64>
 *
 * @param {string} value
 * @returns {string}  şifreli payload (boş/null input → '')
 */
function encrypt(value) {
    if (value === undefined || value === null || value === '') return '';

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
}

/**
 * Şifreli metni çözer.
 * Eski düz metin kayıtlarını da okur (migration uyumluluğu).
 *
 * @param {string} payload
 * @returns {string}
 */
function decrypt(payload) {
    if (payload === undefined || payload === null || payload === '') return '';
    if (typeof payload !== 'string') return String(payload);

    // Şifresiz eski kayıt
    if (!payload.startsWith(`${VERSION}:`)) return payload;

    const parts = payload.split(':');
    if (parts.length !== 4) throw new Error('Şifreli veri formatı bozuk.');

    const [, ivB64, tagB64, dataB64] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));

    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64')),
        decipher.final(),
    ]);

    return decrypted.toString('utf8');
}

// ---- maskeleme yardımcıları ----

function maskToken(token) {
    if (!token) return '(yok)';
    if (token.length <= 12) return '***';
    return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function maskSecret(secret) {
    if (!secret) return '(yok)';
    if (secret.length <= 8) return '***';
    return `${secret.slice(0, 4)}...${secret.slice(-2)}`;
}

function maskEmail(email) {
    if (!email) return '(yok)';
    const [name, domain] = email.split('@');
    if (!domain) return `${email.slice(0, 2)}***`;
    return `${name.slice(0, 2)}***@${domain}`;
}

module.exports = { encrypt, decrypt, maskToken, maskSecret, maskEmail };
