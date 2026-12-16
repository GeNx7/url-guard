'use strict';

const axios = require('axios');
const crypto = require('crypto');
const proxyManager = require('../proxy/proxyManager');
const logger = require('../logs/logger');
const sleep = require('../utils/sleep');
const { generateTotp } = require('./totp');
const { AuthError, CaptchaRequiredError, MfaRequiredError } = require('./errors');

const API_BASE = 'https://discord.com/api/v9';
const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/**
 * Her login denemesinde taze super-properties üretir.
 * client_launch_id ve launch_signature oturum başına benzersiz olmalı.
 */
function buildSuperProperties() {
    return Buffer.from(
        JSON.stringify({
            os: 'Windows',
            browser: 'Chrome',
            device: '',
            system_locale: 'tr-TR',
            browser_user_agent: USER_AGENT,
            browser_version: '134.0.0.0',
            os_version: '10.0.19045',
            referrer: '',
            referring_domain: '',
            referrer_current: '',
            referring_domain_current: '',
            release_channel: 'stable',
            client_build_number: 455964,
            client_event_source: null,
            client_launch_id: crypto.randomUUID(),
            launch_signature: crypto.randomUUID(),
        }),
    ).toString('base64');
}

function baseHeaders() {
    return {
        Accept: '*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'X-Super-Properties': buildSuperProperties(),
        'X-Discord-Locale': 'tr-TR',
        'X-Discord-Timezone': 'Europe/Istanbul',
        'X-Debug-Options': 'bugReporterEnabled',
        Origin: 'https://discord.com',
        Referer: 'https://discord.com/login',
    };
}

function createApi() {
    const agents = proxyManager.getAxiosAgents();
    return axios.create({
        baseURL: API_BASE,
        timeout: 15000,
        validateStatus: () => true,   // tüm HTTP kodlarını hata saymadan al
        ...(Object.keys(agents).length ? agents : {}),
    });
}

// ---- hata yardımcıları ----

function flattenErrors(errors, out = []) {
    if (!errors || typeof errors !== 'object') return out;
    for (const value of Object.values(errors)) {
        if (Array.isArray(value._errors)) {
            for (const item of value._errors) {
                if (item?.message) out.push(item.message);
                else if (item?.code) out.push(item.code);
            }
        }
        for (const [key, child] of Object.entries(value)) {
            if (key !== '_errors') flattenErrors(child, out);
        }
    }
    return out;
}

function readableError(response) {
    const data = response.data || {};
    const details = data.errors ? flattenErrors(data.errors).join('; ') : '';
    const message = data.message || 'Discord isteği başarısız oldu.';
    const retry = data.retry_after ? ` (tekrar deneme: ${data.retry_after}s)` : '';
    return `${message} (HTTP ${response.status})${details ? ` - ${details}` : ''}${retry}`;
}

function isCaptcha(response) {
    const data = response.data || {};
    return Boolean(data.captcha_key || data.captcha_sitekey || data.captcha_service);
}

async function getFingerprint(api) {
    try {
        const response = await api.get('/auth/fingerprint', { headers: baseHeaders() });
        if (response.status === 200 && response.data?.fingerprint) {
            return response.data.fingerprint;
        }
    } catch {
        // opsiyonel — başarısız olursa devam
    }
    return null;
}

/**
 * E-posta + şifre (+ TOTP) ile Discord'dan user token almayı dener.
 * Captcha çıkarsa CaptchaRequiredError fırlatır.
 *
 * @param {{ email: string, password: string, totpSecret?: string }} account
 * @returns {Promise<string>}
 */
async function loginWithCredentials(account) {
    if (!account?.email || !account?.password) {
        throw new AuthError('E-posta veya şifre kayıtlı değil.');
    }

    const api = createApi();
    const headers = baseHeaders();

    const fingerprint = await getFingerprint(api);
    if (fingerprint) headers['X-Fingerprint'] = fingerprint;

    logger.info(`Otomatik giriş denemesi: ${account.email}`);

    let response;
    try {
        response = await api.post(
            '/auth/login',
            {
                login: account.email,
                password: account.password,
                undelete: false,
                captcha_key: null,
                login_source: null,
                gift_code_sku_id: null,
            },
            { headers },
        );
    } catch (error) {
        throw new AuthError(`Discord API isteği başarısız: ${error.message}`);
    }

    if (response.data?.token) return response.data.token;

    if (response.data?.mfa && response.data?.ticket) {
        if (!account.totpSecret) {
            throw new MfaRequiredError('Hesapta 2FA açık ama TOTP secret kayıtlı değil.');
        }

        const code = generateTotp(account.totpSecret);
        let mfaResponse;
        try {
            mfaResponse = await api.post(
                '/auth/mfa/totp',
                { code, ticket: response.data.ticket, login_source: null, gift_code_sku_id: null },
                { headers },
            );
        } catch (error) {
            throw new AuthError(`2FA isteği başarısız: ${error.message}`);
        }

        if (mfaResponse.data?.token) return mfaResponse.data.token;
        if (isCaptcha(mfaResponse)) {
            throw new CaptchaRequiredError(
                `2FA sonrası captcha istendi. ${readableError(mfaResponse)}`,
                mfaResponse.data,
            );
        }
        throw new AuthError(
            `2FA doğrulaması başarısız: ${readableError(mfaResponse)}`,
            mfaResponse.data,
        );
    }

    if (isCaptcha(response)) {
        throw new CaptchaRequiredError(
            `Discord captcha istedi. ${readableError(response)}`,
            response.data,
        );
    }

    throw new AuthError(`Giriş başarısız: ${readableError(response)}`, response.data);
}

/**
 * Token geçerliyse Discord kullanıcı bilgisini döndürür, geçersizse null.
 * Axios'un validateStatus: () => true ayarıyla çalışır;
 * tüm HTTP yanıtları exception yerine response olarak gelir.
 *
 * @param {string} token
 * @returns {Promise<object|null>}
 */
async function validateToken(token) {
    if (!token) return null;

    const api = createApi();
    let lastError = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
        let response;
        try {
            response = await api.get('/users/@me', {
                headers: { ...baseHeaders(), Authorization: token },
            });
        } catch (networkError) {
            // Ağ hatası (timeout, connection refused, vb.) — geçici, tekrar dene
            lastError = new Error(`Ağ hatası: ${networkError.message}`);
            if (attempt < 3) {
                await sleep(2000 * attempt);
                continue;
            }
            break;
        }

        if (response.status === 200 && response.data?.id) {
            if (response.data.bot) {
                throw new AuthError('Bu bir bot tokenı. URL Guard için user token gerekir.');
            }
            return response.data;
        }

        if (response.status === 401) return null;

        if (response.status === 429) {
            const wait = Math.min(30, Number(response.data?.retry_after) || 3);
            logger.warn(`Token doğrulama rate limit: ${wait}s bekleniyor.`);
            await sleep(wait * 1000);
            continue;
        }

        if (response.status >= 500) {
            lastError = new AuthError(readableError(response));
            await sleep(2000 * attempt);
            continue;
        }

        throw new AuthError(
            `Token doğrulama başarısız: ${readableError(response)}`,
            response.data,
        );
    }

    throw lastError || new AuthError('Token doğrulama tamamlanamadı.');
}

module.exports = { loginWithCredentials, validateToken, USER_AGENT };
