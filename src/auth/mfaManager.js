'use strict';

const Settings = require('../config/settings');
const logger = require('../logs/logger');
const { generateTotp, isValidSecret } = require('./totp');

let cachedMfaToken = null;
let cachedMfaExpiresAt = 0;

/**
 * Discord'un döndüğü X-Discord-Mfa-Authorization token'ını saklar.
 * Discord MFA token'ları 5 dakika (300sn) geçerlidir.
 * Biz güvenlik payı bırakarak 4.5 dakika (270sn) kabul ediyoruz.
 */
function setMfaToken(token, ttlMs = 270_000) {
    if (!token || typeof token !== 'string') return;
    cachedMfaToken = token;
    cachedMfaExpiresAt = Date.now() + ttlMs;
    logger.debug('MFA yetkilendirme tokenı hafızaya alındı (geçerlilik: 4.5 dk).');
}

/**
 * Geçerli bir MFA tokenı varsa döndürür, yoksa null.
 */
function getMfaToken() {
    if (cachedMfaToken && Date.now() < cachedMfaExpiresAt) {
        return cachedMfaToken;
    }
    cachedMfaToken = null;
    return null;
}

function clearMfaToken() {
    cachedMfaToken = null;
    cachedMfaExpiresAt = 0;
}

/**
 * Discord 60003 bileti aldığında (mfa.ticket),
 * anında TOTP kodu üreterek POST /api/v9/mfa/finish yapar ve token'ı kaydeder.
 * @param {import('discord.js-selfbot-v13').Client} client
 * @param {string} ticket
 * @returns {Promise<string|null>}
 */
async function exchangeTicket(client, ticket) {
    const secret = Settings.TotpSecret;
    if (!secret || !isValidSecret(secret)) {
        throw new Error('TOTP secret ayarlı veya geçerli değil.');
    }

    const otp = generateTotp(secret);
    const response = await client.api.mfa.finish.post({
        data: {
            ticket,
            data: otp,
            mfa_type: 'totp',
        },
    });

    if (response?.token) {
        setMfaToken(response.token);
        return response.token;
    }

    return null;
}

/**
 * Client REST API'sini dinleyerek tüm mfa/finish çağrılarından otomatik token yakalar.
 * @param {import('discord.js-selfbot-v13').Client} client
 */
function hookClientMfa(client) {
    if (!client?.api?.mfa?.finish?.post) return;

    const originalPost = client.api.mfa.finish.post;
    client.api.mfa.finish.post = async function (...args) {
        const result = await originalPost.apply(this, args);
        if (result?.token) {
            setMfaToken(result.token);
        }
        return result;
    };
}

module.exports = {
    setMfaToken,
    getMfaToken,
    clearMfaToken,
    exchangeTicket,
    hookClientMfa,
};
