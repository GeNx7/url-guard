'use strict';

const Settings = require('../config/settings');
const { handleGuildUpdate, getCached, setCached, markSelfRestore } = require('../guard/vanityGuard');
const { restoreVanity } = require('../guard/restore');

module.exports = {
    name: 'raw',

    /**
     * WebSocket paketini discord.js nesneleştirmeden önce anında yakalar (Sniper seviyesi hız).
     * @param {object} packet
     * @param {import('discord.js-selfbot-v13').Client} client
     */
    async execute(packet, client) {
        if (!packet || packet.t !== 'GUILD_UPDATE') return;
        if (!packet.d || packet.d.id !== Settings.ServerID) return;

        const newCode = packet.d.vanity_url_code ?? null;
        const known = getCached(Settings.ServerID);
        const targetCode = Settings.Vanity.AllowedCodes[0] || known || '';

        // Eğer yeni kod zaten koruduğumuz hedef vanity ise bir şey yapma
        if (targetCode && newCode && newCode.toLowerCase() === targetCode.toLowerCase()) {
            setCached(Settings.ServerID, newCode);
            return;
        }

        // Eğer bilinen kodla aynıysa (zaten işlenmişse) işlem yapma
        if (known !== undefined && known === newCode) return;

        let guild = client.guilds.cache.get(Settings.ServerID);
        if (!guild) {
            guild = { id: Settings.ServerID, client };
        }

        // Hedef kod bilinmiyorsa (izinli kod ve kayıtlı kod yok) normal akışa bırak
        if (!targetCode) {
            await handleGuildUpdate(guild, client, 'raw_ws', newCode);
            return;
        }

        // ⚡ ULTRA SNIPER FAST-PATH:
        // Hiçbir fonksiyon, lock, DB ya da işlem beklemeden REST isteğini HEMEN O ANDA GÖNDER!
        markSelfRestore(Settings.ServerID, targetCode);
        const inFlightRestore = restoreVanity(guild, targetCode);

        // Arka plan işlerini (denetim kaydı, banlama, loglama) yürütmek için devret
        await handleGuildUpdate(guild, client, 'raw_ws', newCode, inFlightRestore);
    },
};
