'use strict';

const Settings = require('../config/settings');
const logger = require('../logs/logger');
const sleep = require('../utils/sleep');
const { generateTotp, isValidSecret } = require('../auth/totp');
const { getMfaToken, exchangeTicket, setMfaToken } = require('../auth/mfaManager');

let lastRestoreAt = 0;
let restoreHistory = [];

function pruneHistory(now) {
    restoreHistory = restoreHistory.filter(ts => now - ts < 60 * 60 * 1000);
}

/**
 * 2FA (TOTP) başlığı üretir (fallback).
 */
function getMfaHeaders() {
    const secret = Settings.TotpSecret;
    if (!secret || !isValidSecret(secret)) return {};
    try {
        const code = generateTotp(secret);
        return { 'X-Discord-MFA': code };
    } catch (err) {
        logger.warn(`TOTP 2FA kodu üretilemedi: ${err.message}`);
        return {};
    }
}

/**
 * Rate-limit ve saatlik kota kontrolü.
 * @returns {{ ok: boolean, error?: Error }}
 */
function checkRestoreLimit() {
    const now = Date.now();
    pruneHistory(now);

    const cooldown = Settings.Vanity.RestoreCooldownMs;
    if (cooldown > 0 && lastRestoreAt > 0 && now - lastRestoreAt < cooldown) {
        const remaining = Math.ceil((cooldown - (now - lastRestoreAt)) / 1000);
        return {
            ok: false,
            error: new Error(`Geri alma bekleme süresinde (${remaining} sn kaldı).`),
        };
    }

    const max = Settings.Vanity.MaxRestoresPerHour;
    if (max > 0 && restoreHistory.length >= max) {
        return {
            ok: false,
            error: new Error(`Saatlik geri alma sınırı aşıldı (${max}/saat).`),
        };
    }

    return { ok: true };
}

/** Başarılı restore sonrasında sayacı günceller. */
function noteRestore(now) {
    lastRestoreAt = now;
    restoreHistory.push(now);
}

function resetRestoreLimiter() {
    lastRestoreAt = 0;
    restoreHistory = [];
}

/**
 * Hedef vanity kodunu Discord'a geri yazar.
 *
 * Ultra-Hızlı Sniper Mimarisi:
 *  1. Önbellekte geçerli X-Discord-Mfa-Authorization varsa ilk istekte direkt gönderilir (0ms 2FA kaybı).
 *  2. 60003 ("Two factor required") gelirse anında /mfa/finish ile bilet çözülüp token kaydedilir ve tekrar denenir.
 *  3. Geri alma süresi milisaniye cinsinden ölçülür.
 *
 * @param {import('discord.js-selfbot-v13').Guild} guild
 * @param {string|null} codeToRestore
 * @returns {Promise<{ok: boolean, attempts?: number, skipped?: boolean, durationMs?: number, error?: Error}>}
 */
async function restoreVanity(guild, codeToRestore) {
    const limit = checkRestoreLimit();
    if (!limit.ok) {
        logger.warn(`Geri alma güvenlik sınırı: ${limit.error.message}`);
        return { ok: false, skipped: true, error: limit.error };
    }

    // Korunması gereken ana kod (boşsa AllowedCodes'un ilk elemanı, yoksa gelen kod)
    const target = (
        codeToRestore ||
        Settings.Vanity.AllowedCodes[0] ||
        ''
    ).trim();

    let lastError = null;
    const maxAttempts = Settings.Vanity.RestoreAttempts;
    const startTime = Date.now();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const headers = {};
            const cachedMfa = getMfaToken();
            if (cachedMfa) {
                headers['X-Discord-Mfa-Authorization'] = cachedMfa;
            }

            // Vanity PATCH isteği (Keep-Alive bağlantısı üzerinden anında iletilir)
            const response = await guild.client.api.guilds(guild.id, 'vanity-url').patch({
                data: { code: target },
                headers: Object.keys(headers).length > 0 ? headers : undefined,
            });

            // Discord PATCH başarılıysa doğrudan { code: "...", uses: 0 } döner
            let current = response?.code !== undefined ? response.code || null : null;

            if (current === target || (response && !current && target === '')) {
                const durationMs = Date.now() - startTime;
                noteRestore(Date.now());
                return { ok: true, attempts: attempt, durationMs };
            }

            // Yanıtta code yoksa hızlı doğrulama yap
            if (current === null) {
                const vanity = await guild.fetchVanityData().catch(() => null);
                current = vanity?.code || null;
                if (current === target) {
                    const durationMs = Date.now() - startTime;
                    noteRestore(Date.now());
                    return { ok: true, attempts: attempt, durationMs };
                }
            }

            lastError = new Error(
                `Geri alma doğrulanamadı. Beklenen: ${target || 'yok'}, mevcut: ${current || 'yok'}`,
            );
        } catch (error) {
            lastError = error;
            logger.warn(`Vanity geri alma denemesi ${attempt}/${maxAttempts} başarısız: ${error.message}`);

            // 60003 = Two factor is required for this operation (MFA biletini ışık hızında çöz)
            const rawMfa = error?.rawError?.mfa || error?.mfa;
            if (rawMfa?.ticket && Settings.TotpSecret) {
                logger.warn('Discord 2FA bileti (60003) sağladı. /mfa/finish ile anında onaylanıyor...');
                try {
                    const freshToken = await exchangeTicket(guild.client, rawMfa.ticket);
                    if (freshToken) {
                        // Taze yetki token'ı ile hemen tekrar dene
                        const retryRes = await guild.client.api.guilds(guild.id, 'vanity-url').patch({
                            data: { code: target },
                            headers: {
                                'X-Discord-Mfa-Authorization': freshToken,
                            },
                        });

                        const current = retryRes?.code !== undefined ? retryRes.code || null : target;
                        if (current === target) {
                            const durationMs = Date.now() - startTime;
                            noteRestore(Date.now());
                            return { ok: true, attempts: attempt, durationMs };
                        }
                    }
                } catch (mfaErr) {
                    lastError = mfaErr;
                    logger.error(`MFA finish ile 2FA tamamlama hatası: ${mfaErr.message}`);
                }
            }

            // 50013 = Eksik yetki — tekrar denemek işe yaramaz
            if (error?.code === 50013 || error?.httpStatus === 403) {
                logger.error('Vanity geri alma için yeterli izin yok (Missing Permissions).');
                break;
            }

            // 429 = Rate limit
            if (error?.httpStatus === 429 || error?.status === 429) {
                const retryAfter = Number(error?.rawError?.retry_after ?? error?.retryAfter ?? 0.5);
                const waitMs = Math.min(Math.round(retryAfter * 1000) + 50, 10000);
                logger.warn(`Discord rate limit: ${retryAfter}s (${waitMs}ms) bekleniyor.`);
                await sleep(waitMs);
                continue;
            }
        }

        if (attempt < maxAttempts) {
            // Hızlı sniper yeniden deneme (uzun beklemeleri önle)
            await sleep(150 * attempt);
        }
    }

    const durationMs = Date.now() - startTime;
    return { ok: false, durationMs, error: lastError };
}

module.exports = {
    restoreVanity,
    resetRestoreLimiter,
    checkRestoreLimit,
    getMfaHeaders,
};
