'use strict';

const logger = require('../logs/logger');
const sleep = require('../utils/sleep');

function normalize(value) {
    if (value === undefined || value === null || value === '') return null;
    return String(value);
}

function vanityChange(entry) {
    return entry?.changes?.find(change => change.key === 'vanity_url_code') || null;
}

function matchesStrict(entry, oldCode, newCode) {
    const change = vanityChange(entry);
    if (!change) return false;
    return normalize(change.old) === normalize(oldCode) && normalize(change.new) === normalize(newCode);
}

function matchesNew(entry, newCode) {
    const change = vanityChange(entry);
    if (!change) return false;
    return normalize(change.new) === normalize(newCode);
}

/**
 * Audit log'dan vanity URL'yi değiştiren kullanıcıyı bulur.
 *
 * Discord audit log'u bazen 1-2 saniye gecikmeli düşer, bu yüzden
 * birkaç kez denenir.  Her denemede log tazedir (fetch yapılır).
 *
 * @param {import('discord.js-selfbot-v13').Guild} guild
 * @param {string|null} oldCode
 * @param {string|null} newCode
 * @param {{ attempts?: number, delay?: number, maxAgeMs?: number }} options
 * @returns {Promise<import('discord.js-selfbot-v13').User|null>}
 */
async function findVanityExecutor(
    guild,
    oldCode,
    newCode,
    { attempts = 5, delay = 700, maxAgeMs = 120_000 } = {},
) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            // type 1 = GUILD_UPDATE
            const logs = await guild.fetchAuditLogs({ limit: 100, type: 1 });
            const since = Date.now() - maxAgeMs;

            const entries = [...logs.entries.values()]
                .filter(e => e.executor && e.createdTimestamp >= since)
                .sort((a, b) => b.createdTimestamp - a.createdTimestamp);

            // Önce hem eski hem yeni kod eşleşen kesin eşlemeyi ara
            let found = entries.find(e => matchesStrict(e, oldCode, newCode));
            // Bulamazsan sadece yeni koda göre dene
            if (!found) found = entries.find(e => matchesNew(e, newCode));

            if (!found) {
                if (attempt < attempts) await sleep(delay);
                continue;
            }

            if (found.executor) return found.executor;

            if (found.executorId) {
                const user = guild.client?.users?.cache?.get(found.executorId)
                    ?? await guild.client?.users?.fetch(found.executorId).catch(() => null);
                return user ?? { id: found.executorId };
            }
        } catch (error) {
            logger.warn(`Audit log okunamadı (deneme ${attempt}/${attempts}): ${error.message}`);
        }

        if (attempt < attempts) await sleep(delay);
    }

    return null;
}

module.exports = { findVanityExecutor };
