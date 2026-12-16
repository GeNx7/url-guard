'use strict';

const { authenticator } = require('otplib');

function normalizeSecret(secret) {
    return String(secret || '').replace(/\s+/g, '').toUpperCase();
}

function isValidSecret(secret) {
    const normalized = normalizeSecret(secret);
    if (!normalized) return false;
    if (!/^[A-Z2-7]+=*$/.test(normalized)) return false;
    try {
        authenticator.generate(normalized);
        return true;
    } catch {
        return false;
    }
}

/**
 * TOTP kodu üretir.
 * @param {string} secret  Base32 formatında TOTP secret
 * @returns {string}  6 haneli kod
 */
function generateTotp(secret) {
    const normalized = normalizeSecret(secret);
    if (!normalized) throw new Error('TOTP secret boş.');
    if (!isValidSecret(normalized)) throw new Error('TOTP secret geçersiz (Base32 olmalı).');
    return authenticator.generate(normalized);
}

module.exports = { generateTotp, isValidSecret, normalizeSecret };
