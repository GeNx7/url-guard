'use strict';

const Settings = require('../config/settings');
const Whitelist = require('../db/schemas/Whitelist');
const VanityState = require('../db/schemas/VanityState');
const logger = require('../logs/logger');
const KeyedLock = require('../utils/lock');
const { findVanityExecutor } = require('./auditLog');
const { restoreVanity } = require('./restore');
const { generateTotp, isValidSecret } = require('../auth/totp');

// ---- state ----
const knownVanity = new Map();         // guildId -> code | null
const changeLock = new KeyedLock();
const pendingSelfRestores = new Map(); // guildId -> { code, expiresAt }
const dryRunSeen = new Map();          // guildId -> { code, expiresAt }
const pendingQueue = new Map();        // guildId -> queued change (bekleyen 1 değişiklik)

let cachedWhitelist = null;
let cachedWhitelistExpiresAt = 0;

let pollTimer = null;
let pollBusy = false;

const SELF_RESTORE_TTL_MS = 30_000;
const DRY_RUN_SEEN_TTL_MS = 60_000;

// ---- dryRunSeen ----

function markDryRunSeen(guildId, code) {
    dryRunSeen.set(guildId, { code: code ?? null, expiresAt: Date.now() + DRY_RUN_SEEN_TTL_MS });
}

function isDryRunSeen(guildId, code) {
    const entry = dryRunSeen.get(guildId);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
        dryRunSeen.delete(guildId);
        return false;
    }
    return entry.code === (code ?? null);
}

function clearDryRunSeen(guildId) {
    dryRunSeen.delete(guildId);
}

// ---- selfRestore ----

function markSelfRestore(guildId, code) {
    pendingSelfRestores.set(guildId, {
        code: code ?? null,
        expiresAt: Date.now() + SELF_RESTORE_TTL_MS,
    });
}

function clearSelfRestore(guildId) {
    pendingSelfRestores.delete(guildId);
}

function consumeSelfRestore(guildId, code) {
    const pending = pendingSelfRestores.get(guildId);
    if (!pending) return false;

    if (Date.now() > pending.expiresAt) {
        pendingSelfRestores.delete(guildId);
        return false;
    }

    if ((pending.code ?? null) !== (code ?? null)) return false;

    pendingSelfRestores.delete(guildId);
    return true;
}

// ---- cache ----

function getCached(guildId) {
    return knownVanity.has(guildId) ? knownVanity.get(guildId) : undefined;
}

function setCached(guildId, code) {
    knownVanity.set(guildId, code ?? null);
}

// ---- DB ----

async function fetchVanityCode(guild) {
    const data = await guild.fetchVanityData();
    return data?.code ?? null;
}

async function loadState(guildId) {
    return VanityState.findOne({ guildID: guildId }).lean().catch(() => null);
}

async function saveState(guildId, code) {
    try {
        await VanityState.updateOne(
            { guildID: guildId },
            { $set: { code: code ?? null, updatedAt: new Date() } },
            { upsert: true },
        );
    } catch (error) {
        logger.warn(`Vanity state kaydedilemedi: ${error.message}`);
    }
}

/**
 * Bellekte bilinen kod yoksa MongoDB'deki son iyi koddan yükler.
 */
async function ensureKnown(guild) {
    if (knownVanity.has(guild.id)) return knownVanity.get(guild.id);

    const state = await loadState(guild.id);
    if (state) {
        const code = state.code ?? null;
        setCached(guild.id, code);
        return code;
    }

    const current = await fetchVanityCode(guild);
    setCached(guild.id, current);
    await saveState(guild.id, current);
    return current;
}

// ---- whitelist / ban ----

async function getGuildWhitelist(guildId) {
    if (cachedWhitelist && Date.now() < cachedWhitelistExpiresAt) {
        return cachedWhitelist;
    }
    const doc = await Whitelist.findOne({ guildID: guildId }).lean().catch(() => null);
    cachedWhitelist = doc;
    cachedWhitelistExpiresAt = Date.now() + 30_000;
    return doc;
}

async function isWhitelisted(guild, executor) {
    if (!executor) return false;
    if (executor.id === guild.ownerId) return true;
    if (Settings.OwnerID.includes(executor.id)) return true;

    const whitelist = await getGuildWhitelist(guild.id);
    if (!whitelist) return false;

    return [whitelist.FullAccess, whitelist.ServerAccess].some(
        list => Array.isArray(list) && list.map(String).includes(executor.id),
    );
}

async function banOffender(guild, executor) {
    if (!executor || executor.id === guild.ownerId) return false;
    if (executor.id === guild.client?.user?.id) return false;

    const reason = 'URL Guard - İzinsiz vanity URL değişikliği';

    try {
        const me =
            guild.members.me ||
            (await guild.members.fetch(guild.client.user.id).catch(() => null));
        const target = await guild.members.fetch(executor.id).catch(() => null);

        if (me && target && me.roles.highest.position <= target.roles.highest.position) {
            logger.warn(
                `Ban atlanamadı: ${executor.tag || executor.id} rol hiyerarşisi guard hesabından yüksek.`,
            );
            return false;
        }

        if (target) {
            await guild.members.ban(executor.id, { reason });
        } else {
            await guild.bans.create(executor.id, { reason });
        }

        logger.info(`Ban atıldı: ${executor.tag || executor.id} (${executor.id})`);
        return true;
    } catch (error) {
        // 60003 = Sunucu ban için 2FA gerektiriyorsa TOTP ile tekrar dene
        if (error?.code === 60003 || error?.rawError?.code === 60003 || /two factor/i.test(error?.message || '')) {
            const secret = Settings.TotpSecret;
            if (secret && isValidSecret(secret)) {
                try {
                    const code = generateTotp(secret);
                    await guild.client.api.guilds(guild.id).bans(executor.id).put({
                        data: { delete_message_seconds: 0 },
                        reason,
                        headers: { 'X-Discord-MFA': code },
                    });
                    logger.info(`2FA ile ban atıldı: ${executor.tag || executor.id} (${executor.id})`);
                    return true;
                } catch (retryBanErr) {
                    logger.warn(`2FA ile ban da başarısız (${executor.id}): ${retryBanErr.message}`);
                }
            }
        }

        logger.warn(`Ban başarısız (${executor.id}): ${error.message}`);
        return false;
    }
}

// ---- core işlem ----

/**
 * Vanity değişikliğini işler.
 * Sniper modu: Kilit süresi sadece 1500ms'dir, böylece arka arkaya gelen ataklarda tıkanmaz.
 */
async function processChange(guild, oldCode, newCode, client, source = 'event', inFlightRestore = null) {
    const key = guild.id;

    if (!changeLock.acquire(key)) {
        // Zaten işleniyor — kuyruğa ekle (mevcut bekleyenin üzerine yaz, en güncel kalsın)
        const existing = pendingQueue.get(key);
        if (!existing) {
            logger.debug(`Vanity değişikliği kuyruğa alındı (${source}): ${oldCode ?? 'yok'} -> ${newCode ?? 'yok'}`);
        }
        pendingQueue.set(key, { guild, oldCode, newCode, client, source });
        return;
    }

    try {
        await _doProcessChange(guild, oldCode, newCode, client, source, inFlightRestore);
    } finally {
        // Hızlı sniper: Kilidi 1.5 saniye sonra serbest bırak
        changeLock.releaseLater(key, 1500);

        // Kuyrukta bekleyen varsa hemen ardından çalıştır
        const queued = pendingQueue.get(key);
        if (queued) {
            pendingQueue.delete(key);
            setTimeout(() => {
                processChange(queued.guild, queued.oldCode, queued.newCode, queued.client, queued.source);
            }, 1600);
        }
    }
}

async function _doProcessChange(guild, oldCode, newCode, client, source, inFlightRestore = null) {
    try {
        // Kendi restore işlemimizden gelen event mi?
        if (consumeSelfRestore(guild.id, newCode)) {
            logger.debug(`Kendi restore'umuzdan gelen guildUpdate atlandı: ${newCode ?? 'yok'}`);
            setCached(guild.id, newCode);
            return;
        }

        // İzin verilen kod listesi
        if (
            newCode &&
            Settings.Vanity.AllowedCodes.includes(newCode.toLowerCase())
        ) {
            setCached(guild.id, newCode);
            await saveState(guild.id, newCode);
            logger.info(`İzin verilen vanity kodu: ${newCode} — müdahale edilmedi.`);
            await logger.sendGuardLog(guild, {
                executor: null,
                oldCode,
                newCode,
                action: 'allowed',
                success: true,
                source,
            });
            return;
        }

        // Dry-run modu
        if (Settings.Vanity.DryRun) {
            const executor = await findVanityExecutor(guild, oldCode, newCode);
            markDryRunSeen(guild.id, newCode);
            logger.warn(
                `[DRY-RUN] Vanity değişikliği tespit edildi: ${oldCode ?? 'yok'} -> ${newCode ?? 'yok'} ` +
                `(${executor?.tag || 'bilinmiyor'}) — kaynak: ${source}`,
            );
            await logger.sendGuardLog(guild, {
                executor,
                oldCode,
                newCode,
                action: 'dry-run',
                success: true,
                source,
            });
            return;
        }

        logger.warn(
            `⚡ İzinsiz vanity değişikliği (${source}): ${oldCode ?? 'yok'} -> ${newCode ?? 'yok'} — ANINDA GERİ ALINIYOR...`,
        );

        // Korumamız gereken ana URL: izinli kodların ilki, yoksa değişiklik öncesi kod
        const targetCode = Settings.Vanity.AllowedCodes[0] || oldCode;

        // 1. ADIM: HİÇ VAKİT KAYBETMEDEN URL'Yİ GERİ AL (Audit log bekleme YOK!)
        markSelfRestore(guild.id, targetCode);
        const result = inFlightRestore ? await inFlightRestore : await restoreVanity(guild, targetCode);

        if (result.ok) {
            setCached(guild.id, targetCode);
            saveState(guild.id, targetCode).catch(() => {});
            logger.info(`⚡ Vanity URL GERİ ALINDI: ${targetCode} (${result.durationMs}ms, ${result.attempts} denemede)`);
        } else {
            clearSelfRestore(guild.id);
            logger.error(`❌ Vanity URL geri alınamadı (${result.durationMs}ms): ${result.error?.message}`);
        }

        // 2. ADIM: URL ARTIK GÜVENDE! Şimdi kimin değiştirdiğini araştır ve gerekiyorsa banla:
        const executor = await findVanityExecutor(guild, oldCode, newCode);
        const whitelisted = await isWhitelisted(guild, executor);

        let banned = false;
        if (result.ok && executor && Settings.Vanity.BanOffender) {
            if (!whitelisted) {
                banned = await banOffender(guild, executor);
            } else {
                logger.info(`Kullanıcı güvenli listede olduğu için ban atlanıldı: ${executor.tag || executor.id}`);
            }
        }

        await logger.sendGuardLog(guild, {
            executor,
            oldCode,
            newCode,
            action: whitelisted ? 'safe' : 'guard',
            success: result.ok,
            banned,
            error: result.error,
            source,
        });

        if (!result.ok) {
            const reason = result.skipped
                ? `Güvenlik sınırı: ${result.error?.message || 'bilinmiyor'}`
                : result.error?.message || 'bilinmiyor';

            await logger.sendAlert(
                'Vanity URL geri alınamadı!',
                [
                    `Sunucu: ${guild.name} (${guild.id})`,
                    `Eski: ${oldCode ? `discord.gg/${oldCode}` : 'yok'}`,
                    `Yeni: ${newCode ? `discord.gg/${newCode}` : 'yok'}`,
                    `Kaynak: ${source}`,
                    `Hata: ${reason}`,
                    result.skipped ? 'Not: Hesap güvenliği için geri alma hızı sınırlandırıldı.' : '',
                ]
                    .filter(Boolean)
                    .join('\n'),
                `vanity-restore-fail-${guild.id}`,
            );
        }
    } catch (error) {
        logger.error('Vanity guard işlem hatası:', error);
        await logger.sendAlert('Vanity guard hatası', error.message, 'vanity-guard-error');
    }
}

/**
 * guildUpdate, raw ve poll tarafından çağrılır.
 */
async function handleGuildUpdate(guild, client, source = 'event', explicitCode = undefined, inFlightRestore = null) {
    if (!guild || guild.id !== Settings.ServerID) return;

    try {
        const known = await ensureKnown(guild);
        // Event/raw'dan gelmişse hafızadaki kodu kullan; gereksiz HTTP GET fetchVanityData() çağrısı yapma!
        const current = explicitCode !== undefined ? (explicitCode || null) : await fetchVanityCode(guild);

        if (known === current) {
            clearDryRunSeen(guild.id);
            return;
        }

        if (Settings.Vanity.DryRun && isDryRunSeen(guild.id, current)) {
            return;
        }

        logger.warn(
            `Vanity değişikliği tespit edildi (${source}): ${known ?? 'yok'} -> ${current ?? 'yok'}`,
        );
        await processChange(guild, known, current, client, source, inFlightRestore);
    } catch (error) {
        logger.warn(`Vanity kontrolü başarısız: ${error.message}`);
    }
}

/**
 * Bot açılırken MongoDB'deki son iyi kod ile mevcut kodu karşılaştırır.
 * Bot kapalıyken URL değiştirilmişse yakalar.
 */
async function initialize(guild, client) {
    const state = await loadState(guild.id);
    const current = await fetchVanityCode(guild);
    let known = state ? (state.code ?? null) : current;

    // Eğer mevcut kod izin verilen listedeyse korunan kod olarak sabitle
    if (current && Settings.Vanity.AllowedCodes.includes(current.toLowerCase()) && known !== current) {
        logger.info(`Mevcut URL (${current}) izin verilen kod, korunan kod olarak güncellendi.`);
        known = current;
        await saveState(guild.id, current);
    }

    setCached(guild.id, known);
    if (!state) await saveState(guild.id, known);

    if (known !== current) {
        logger.warn(
            `Başlangıçta vanity farkı: bilinen=${known ?? 'yok'}, mevcut=${current ?? 'yok'}`,
        );
        await processChange(guild, known, current, client, 'startup');
    }

    return { known, current };
}

function startPolling(client) {
    if (pollTimer) clearInterval(pollTimer);

    pollTimer = setInterval(async () => {
        if (pollBusy) return;
        pollBusy = true;
        try {
            let guild = client.guilds.cache.get(Settings.ServerID);
            if (!guild) guild = await client.guilds.fetch(Settings.ServerID).catch(() => null);
            if (guild) await handleGuildUpdate(guild, client, 'poll');
        } catch (error) {
            logger.warn(`Poll hatası: ${error.message}`);
        } finally {
            pollBusy = false;
        }
    }, Settings.Vanity.PollIntervalMs);

    if (typeof pollTimer.unref === 'function') pollTimer.unref();
}

function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    pollBusy = false;
}

module.exports = {
    handleGuildUpdate,
    initialize,
    processChange,
    fetchVanityCode,
    getCached,
    setCached,
    markSelfRestore,
    clearSelfRestore,
    consumeSelfRestore,
    startPolling,
    stopPolling,
};
